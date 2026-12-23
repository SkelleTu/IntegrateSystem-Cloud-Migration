// server/durability.ts — write-through Neon das linhas críticas (18/12/2026).
// Causa do rollback caixa#9/venda#11: SQLite sql.js em RAM, dualWrite só
// escrevia no local (getAllDatabases=[dbLocal]) e o checkpoint Drive de
// 1,5s era assíncrono/unref — resposta saía antes de gravar e o deploy
// matava a revisão antiga. Aqui a resposta crítica só sai DEPOIS do commit
// no Neon (transação verificada), e o boot faz merge das gerações mais
// novas que o checkpoint restaurado — sem rollback.
import { localSqlite, persistLocalSqlite } from "./db.js";
import { neonPool } from "./neon-db.js";
import { isLocalMode, localDeviceId } from "./local-mode.js";
import { writerRevision } from "./writer-revision.js";

export const DURABLE_TABLES = new Set([
  "sales","sale_items","payments","cash_register","platform_state",
  "transactions","batches","inventory",
  "financial_entries","financial_settlements", // financeiro: contas/baixas write-through igual caixa
  // Estoque completo (lote fiscal-estoque 18/12): produto/variante-lote,
  // histórico de movimentação, legado, reposições e snapshot de estoque.
  "products","batch_logs","inventory_logs","inventory_restocks","stock_snapshots",
  "cashier_terminals","cashier_settings","cashier_movements",
  "cashier_summaries","suspended_sales","sale_reversals","cashier_audit",
  // Fiscal (lote fiscal 18/12): documentos/eventos espelhados. Numeração
  // tem tabela Neon própria (aura_fiscal_numbering, fiscal-store).
  // fiscal_settings NÃO entra: contém PFX/senha/CSC (segredo não duplica).
  "nfce","fiscal_events",
  // Duzzy Mobility (19/12): corridas/combustível e snapshots do carro
  // write-through igual caixa/financeiro.
  "mobility_entries","mobility_vehicles","mobility_vehicle_snapshots",
  // Contas (19/12/2026, furo Nataly): Ramificação grava no SQLite em RAM e
  // persistLocalSqlite() é no-op em produção; sem write-through, conta criada
  // sumia se a instância morresse antes do checkpoint Drive de 5 min.
  "users","aura_account_controls","aura_account_audit",
  // Identidade completa (22/12/2026, divergência Nataly no EXE): usuário
  // sem a empresa não loga em frente nenhuma ("conta sem estabelecimento
  // vinculado"). Empresa+settings viajam junto com users no Neon; antes
  // só existiam no checkpoint Drive, que PC/tablet não têm provisionado.
  "enterprises","settings",
  // Funcionários + crédito mensal (21/12/2026): funcionário, descontos de
  // folha, auditoria e o crédito interno que o sustenta, write-through igual.
  "employees","employee_payroll_deductions","employee_audit",
  "employee_time_punches","employee_face_enrollments","employee_webauthn_credentials",
  "employee_day_schedule", // calendário de folgas do funcionário (21/12/2026)
  "credit_internal_customers","credit_internal_purchases",
  "credit_internal_payments","credit_internal_authorizations","credit_internal_audit",
]);
const DURABLE_PK: Record<string, string> = { aura_account_controls: "user_id" };
// MODO LOCAL: revisão escritora estável por aparelho (restart do mesmo app
// não bumpa epoch nem cerca a si mesmo; outro aparelho assumindo é o
// last-writer do fencing single-writer existente).
const revision = () => writerRevision(process.env, isLocalMode() ? localDeviceId() : null);
// Fail-closed de produção NÃO vale no aparelho: offline, a escrita fica no
// cache operacional e sincroniza quando a rede voltar.
const failClosedWithoutNeon = () =>
  !isLocalMode() && (process.env.NODE_ENV === "production" || Boolean(process.env.K_SERVICE));
let epoch: number | null = null;
let generation = 0;
let lastWriteAt: number | null = null;
let lastError: string | null = null;
let restoredGeneration = 0;
let stockGramsMigrated: boolean | null = null;
const pending = new Map<string, { table: string; key: string }>();

function localGeneration(): number {
  try {
    localSqlite.exec("CREATE TABLE IF NOT EXISTS aura_durable_state (id INTEGER PRIMARY KEY CHECK(id=1), generation BIGINT NOT NULL DEFAULT 0)");
    const r = localSqlite.exec("SELECT generation FROM aura_durable_state WHERE id=1")[0]?.values?.[0]?.[0];
    return Number(r || 0);
  } catch { return 0; }
}
function setLocalGeneration(g: number) {
  localSqlite.exec("CREATE TABLE IF NOT EXISTS aura_durable_state (id INTEGER PRIMARY KEY CHECK(id=1), generation BIGINT NOT NULL DEFAULT 0)");
  localSqlite.run("INSERT INTO aura_durable_state(id,generation) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET generation=MAX(generation,excluded.generation)", [g]);
  generation = Math.max(generation, g);
}
async function ensurePg(client: any) {
  await client.query(`CREATE TABLE IF NOT EXISTS public.aura_durable_meta (
    id INTEGER PRIMARY KEY CHECK(id=1), generation BIGINT NOT NULL DEFAULT 0,
    epoch BIGINT NOT NULL DEFAULT 0, writer_revision TEXT,
    lease_until TIMESTAMPTZ, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  await client.query(`CREATE TABLE IF NOT EXISTS public.aura_durable_rows (
    table_name TEXT NOT NULL, row_key TEXT NOT NULL, payload JSONB,
    generation BIGINT NOT NULL, writer_revision TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY(table_name,row_key))`);
  await client.query("INSERT INTO public.aura_durable_meta(id) VALUES(1) ON CONFLICT(id) DO NOTHING");
  await client.query("ALTER TABLE public.aura_durable_meta ADD COLUMN IF NOT EXISTS stock_grams_migrated_at TIMESTAMPTZ");
}
/** Fencing: revisão nova assume epoch novo; escrita de epoch velho falha. */
export async function claimDurableWriter(): Promise<void> {
  if (!neonPool) {
    if (failClosedWithoutNeon())
      throw new Error("[DURABILITY] Neon ausente em produção: escrita crítica fail-closed.");
    return;
  }
  const client = await neonPool.connect();
  try {
    await client.query("BEGIN"); await ensurePg(client);
    const r = await client.query(
      `UPDATE public.aura_durable_meta SET
         epoch = epoch + CASE WHEN writer_revision IS DISTINCT FROM $1 THEN 1 ELSE 0 END,
         writer_revision=$1, lease_until=now()+interval '60 seconds', updated_at=now()
       WHERE id=1 RETURNING epoch,generation`, [revision()]);
    epoch = Number(r.rows[0].epoch); generation = Math.max(generation, Number(r.rows[0].generation));
    await client.query("COMMIT");
  } catch (e) { await client.query("ROLLBACK").catch(()=>{}); throw e; }
  finally { client.release(); }
}
/** Fencing do checkpoint Drive: só a revisão/epoch escritora atual grava o
 *  canônico. Revisão velha (split-brain Nataly) é recusada antes de exportar
 *  e de novo antes do upload; o arquivo v2 também a isola do legado. */
export async function assertDurableCheckpointWriter(): Promise<void> {
  if (!neonPool) {
    if (failClosedWithoutNeon())
      throw new Error("[DURABILITY] Neon ausente em produção: checkpoint sem fencing recusado.");
    return;
  }
  if (epoch === null) await claimDurableWriter();
  const client = await neonPool.connect();
  try {
    await client.query("BEGIN"); await ensurePg(client);
    const r = await client.query(
      `UPDATE public.aura_durable_meta
         SET lease_until=now()+interval '10 minutes', updated_at=now()
       WHERE id=1 AND epoch=$1 AND writer_revision=$2 RETURNING epoch`,
      [epoch, revision()]);
    if (!r.rows.length)
      throw new Error("[DURABILITY] Checkpoint recusado por fencing: outra revisão é a escritora atual.");
    await client.query("COMMIT");
  } catch (e) { await client.query("ROLLBACK").catch(()=>{}); throw e; }
  finally { client.release(); }
}
/** Pré-checagem fail-closed ANTES de mutar estoque: sem Neon/fencing em
 *  produção a rota nem começa (503), em vez de gravar local e falhar depois. */
export async function assertDurableWritable(): Promise<void> {
  if (!neonPool) {
    if (failClosedWithoutNeon())
      throw Object.assign(new Error("[DURABILITY] Neon ausente: operação de estoque não confirmada."), { status: 503, code: "DURABILITY_NOT_CONFIRMED" });
    return;
  }
  if (epoch === null) {
    // MODO LOCAL offline: Neon inalcançável não bloqueia a operação — a
    // escrita fica no cache e o flush sincroniza quando a rede voltar.
    if (isLocalMode()) {
      try { await claimDurableWriter(); }
      catch (e: any) { lastError = e?.message || String(e); console.warn("[LOCAL] Neon inalcançável; operação segue no cache operacional:", lastError); }
      return;
    }
    await claimDurableWriter();
  }
}
function sqliteRow(table: string, key: string): any | null {
  const where = table === "platform_state" ? "enterprise_id=? AND user_id=?" : `${DURABLE_PK[table] || "id"}=?`;
  const params = table === "platform_state" ? key.split(":").map(Number) : [Number(key)];
  const q = localSqlite.exec(`SELECT * FROM "${table}" WHERE ${where}`, params);
  if (!q[0]?.values?.[0]) return null;
  const o: any = {}; q[0].columns.forEach((c: string, i: number) => { o[c] = q[0].values[0][i]; });
  return o;
}
export function queueDurableRow(table: string, key: string | number) {
  if (!DURABLE_TABLES.has(table)) return;
  pending.set(`${table}:${key}`, { table, key: String(key) });
}
export function queueDurableRows(table: string, whereSql: string, params: any[] = []) {
  if (!DURABLE_TABLES.has(table)) return;
  try {
    const q = localSqlite.exec(`SELECT ${table === "platform_state" ? "enterprise_id,user_id" : (DURABLE_PK[table] || "id")} FROM "${table}" WHERE ${whereSql}`, params);
    for (const v of q[0]?.values || [])
      queueDurableRow(table, table === "platform_state" ? `${v[0]}:${v[1]}` : v[0]);
  } catch (e: any) { lastError = e?.message || String(e); }
}
/** Commit Neon verificado de tudo pendente; lança se não gravar (fail-closed). */
async function flushDurableRowsStrict(): Promise<number> {
  if (!pending.size) return generation;
  if (!neonPool) {
    if (failClosedWithoutNeon())
      throw new Error("[DURABILITY] Neon ausente: operação não confirmada.");
    pending.clear(); return generation;
  }
  if (epoch === null) await claimDurableWriter();
  const entries = [...pending.values()];
  const client = await neonPool.connect();
  try {
    await client.query("BEGIN"); await ensurePg(client);
    const meta = await client.query(
      `UPDATE public.aura_durable_meta SET generation=generation+1,
         lease_until=now()+interval '60 seconds', updated_at=now()
       WHERE id=1 AND epoch=$1 AND writer_revision=$2 RETURNING generation`,
      [epoch, revision()]);
    if (!meta.rows.length) throw new Error("[DURABILITY] Revisão cercada (fencing): outra revisão assumiu; operação não confirmada.");
    const g = Number(meta.rows[0].generation);
    for (const e of entries) {
      const row = sqliteRow(e.table, e.key);
      await client.query(
        `INSERT INTO public.aura_durable_rows(table_name,row_key,payload,generation,writer_revision)
         VALUES($1,$2,$3::jsonb,$4,$5)
         ON CONFLICT(table_name,row_key) DO UPDATE SET payload=EXCLUDED.payload,
           generation=EXCLUDED.generation, writer_revision=EXCLUDED.writer_revision, updated_at=now()
         WHERE aura_durable_rows.generation < EXCLUDED.generation`,
        [e.table, e.key, row ? JSON.stringify(row) : null, g, revision()]);
    }
    const check = await client.query("SELECT generation FROM public.aura_durable_meta WHERE id=1");
    if (Number(check.rows[0].generation) !== g) throw new Error("[DURABILITY] Verificação de geração falhou.");
    await client.query("COMMIT");
    for (const e of entries) pending.delete(`${e.table}:${e.key}`);
    setLocalGeneration(g); lastWriteAt = Date.now(); lastError = null;
    persistLocalSqlite();
    return g;
  } catch (e: any) {
    await client.query("ROLLBACK").catch(()=>{});
    lastError = e?.message || String(e);
    throw e;
  } finally { client.release(); }
}
let localFlushRetryTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleLocalFlushRetry() {
  if (localFlushRetryTimer) return;
  localFlushRetryTimer = setTimeout(() => {
    localFlushRetryTimer = null;
    if (pending.size) void flushDurableRows().catch(() => {});
  }, 30_000);
  localFlushRetryTimer.unref?.();
}
/** Fora do modo local: fail-closed como sempre. MODO LOCAL: escrita offline
 *  NÃO falha a operação — fica no cache operacional (dirty) com a fila
 *  pendente, re-tenta assumir o fencing uma vez (outro aparelho escreveu) e
 *  sincroniza ao Neon quando houver rede (retry de 30s). */
export async function flushDurableRows(): Promise<number> {
  if (!isLocalMode()) return flushDurableRowsStrict();
  try {
    return await flushDurableRowsStrict();
  } catch (firstError: any) {
    try {
      epoch = null;
      await claimDurableWriter();
      return await flushDurableRowsStrict();
    } catch {
      lastError = firstError?.message || String(firstError);
      persistLocalSqlite();
      scheduleLocalFlushRetry();
      console.warn(`[LOCAL] Sync Neon pendente (${pending.size} linhas); escrita preservada no cache:`, lastError);
      return generation;
    }
  }
}
export async function writeThroughRow(table: string, key: string | number) {
  queueDurableRow(table, key); return flushDurableRows();
}
/** Boot: merge Neon -> SQLite das gerações > checkpoint. Nunca rollback. */
export async function restoreDurableMerge(): Promise<{ merged: number; generation: number }> {
  const local = localGeneration(); generation = Math.max(generation, local);
  if (isLocalMode() && neonPool) {
    try { await claimDurableWriter(); }
    catch (e: any) {
      // Drive/cache já deram a base; Neon fora do ar no boot local degrada
      // o merge, nunca derruba o app. O flush pendente sincroniza depois.
      lastError = e?.message || String(e);
      console.warn("[LOCAL] Merge durável do Neon adiado (rede indisponível):", lastError);
      return { merged: 0, generation };
    }
  } else {
    await claimDurableWriter();
  }
  if (!neonPool) return { merged: 0, generation };
  const r = await neonPool.query(
    "SELECT table_name,row_key,payload,generation FROM public.aura_durable_rows WHERE generation>$1 OR table_name IN ('enterprises','settings','users','aura_account_controls','employees') ORDER BY generation, CASE table_name WHEN 'enterprises' THEN 0 WHEN 'settings' THEN 1 WHEN 'users' THEN 2 WHEN 'aura_account_controls' THEN 3 WHEN 'products' THEN 4 WHEN 'inventory' THEN 5 WHEN 'batches' THEN 6 WHEN 'stock_snapshots' THEN 7 WHEN 'batch_logs' THEN 8 WHEN 'inventory_logs' THEN 9 WHEN 'inventory_restocks' THEN 10 ELSE 11 END, row_key", [local]);
  let merged = 0;
  localSqlite.exec("BEGIN TRANSACTION");
  try {
    for (const row of r.rows) {
      const table = String(row.table_name);
      if (!DURABLE_TABLES.has(table)) continue;
      const cols = new Set((localSqlite.exec(`PRAGMA table_info("${table}")`)[0]?.values || []).map((c: any[]) => String(c[1])));
      if (!cols.size) continue;
      // Identidade de geração antiga só preenche linha FALTANTE (aparelho
      // que bootou código velho e avançou a geração sem a empresa);
      // linha local existente nunca é sobrescrita por payload velho.
      if (Number(row.generation) <= local && row.payload !== null) {
        const pkCol = DURABLE_PK[table] || "id";
        const exists = localSqlite.exec(`SELECT 1 FROM "${table}" WHERE ${pkCol}=?`, [Number(row.row_key)])[0]?.values?.length;
        if (exists) continue;
      }
      if (row.payload === null) {
        if (table === "platform_state") {
          const [e,u] = String(row.row_key).split(":").map(Number);
          localSqlite.run(`DELETE FROM "${table}" WHERE enterprise_id=? AND user_id=?`, [e,u]);
        } else localSqlite.run(`DELETE FROM "${table}" WHERE ${DURABLE_PK[table] || "id"}=?`, [Number(row.row_key)]);
      } else {
        const entries = Object.entries(row.payload).filter(([c]) => cols.has(c));
        if (!entries.length) continue;
        const names = entries.map(([c]) => `"${c}"`).join(",");
        const marks = entries.map(() => "?").join(",");
        const pk = table === "platform_state" ? "enterprise_id,user_id" : (DURABLE_PK[table] || "id");
        const updates = entries.filter(([c]) => !pk.split(",").includes(c))
          .map(([c]) => `"${c}"=excluded."${c}"`).join(",");
        localSqlite.run(
          `INSERT INTO "${table}"(${names}) VALUES(${marks}) ON CONFLICT(${pk}) DO UPDATE SET ${updates || `"${pk.split(",")[0]}"=excluded."${pk.split(",")[0]}"`}`,
          entries.map(([,v]) => v as any));
      }
      merged++;
    }
    const maxG = r.rows.length ? Number(r.rows[r.rows.length-1].generation) : local;
    setLocalGeneration(Math.max(local, maxG));
    restoredGeneration = generation;
    localSqlite.exec("COMMIT");
  } catch (e) { try { localSqlite.exec("ROLLBACK"); } catch {} throw e; }
  persistLocalSqlite();
  console.log(`[DURABILITY] merge Neon->SQLite: ${merged} linhas, geração ${generation} (checkpoint ${local})`);
  return { merged, generation };
}

/** Seed de identidade a partir da frente CANÔNICA (checkpoint Drive/web):
 *  empresas/settings/usuários que ainda NÃO existem no Neon entram como
 *  linhas duráveis; linha existente nunca é sobrescrita por aqui. É o que
 *  permite PC/tablet (sem Drive provisionado) enxergarem a mesma verdade
 *  via merge Neon. Chamar só com base canônica — cache velho de aparelho
 *  semeando por cima recriaria a divergência. */
export async function seedMissingIdentityRows(): Promise<{ seeded: number }> {
  if (!neonPool) return { seeded: 0 };
  const tables = ["enterprises", "settings", "users", "aura_account_controls", "employees"];
  const existing = new Set<string>();
  const r = await neonPool.query(
    "SELECT table_name,row_key FROM public.aura_durable_rows WHERE table_name = ANY($1)", [tables]);
  for (const row of r.rows) existing.add(`${row.table_name}:${row.row_key}`);
  let seeded = 0;
  for (const table of tables) {
    const pk = DURABLE_PK[table] || "id";
    let ids: any[] = [];
    try {
      ids = (localSqlite.exec(`SELECT ${pk} FROM "${table}"`)[0]?.values || []).map((v: any[]) => v[0]);
    } catch { continue; }
    for (const id of ids) {
      if (existing.has(`${table}:${id}`)) continue;
      queueDurableRow(table, id);
      seeded++;
    }
  }
  if (seeded > 0) {
    await flushDurableRows();
    console.log(`[DURABILITY] seed de identidade: ${seeded} linhas faltantes confirmadas no Neon`);
  }
  return { seeded };
}

const STOCK_TABLES = ["products","batches","batch_logs","inventory","inventory_logs","inventory_restocks","stock_snapshots"];
function tableExists(t: string): boolean {
  try { return Boolean(localSqlite.exec("SELECT name FROM sqlite_master WHERE type='table' AND name=?",[t])[0]?.values?.length); } catch { return false; }
}
function convertStockKgToGramsLocal(): void {
  // Unidade canônica do estoque: quantity/min_stock em unidade-base inteira
  // (unidade, ou GRAMAS p/ produto kg — igual ao item de venda do PDV).
  // Antes: lote kg gravava kg decimal (5.500) e a venda baixava gramas (500)
  // do mesmo campo. package_quantity continua na unidade do produto (kg/un).
  const run = (sql: string) => { try { localSqlite.exec(sql); } catch (e:any) { if (!/no such (table|column)/i.test(String(e?.message||e))) throw e; } };
  if (tableExists("products")) run("UPDATE products SET min_stock=CAST(ROUND(min_stock*1000) AS INTEGER) WHERE lower(unit)='kg'");
  if (tableExists("batches") && tableExists("products"))
    run("UPDATE batches SET quantity=CAST(ROUND(quantity*1000) AS INTEGER) WHERE product_id IN (SELECT id FROM products WHERE lower(unit)='kg')");
  if (tableExists("batch_logs") && tableExists("products"))
    // Log de venda/estorno já era gramas; entrada/baixa manual era kg.
    run(`UPDATE batch_logs SET quantity=CAST(ROUND(quantity*1000) AS INTEGER)
         WHERE product_id IN (SELECT id FROM products WHERE lower(unit)='kg')
           AND COALESCE(reason,'') NOT LIKE 'Venda #%' AND COALESCE(reason,'') NOT LIKE 'Estorno Venda%'`);
  if (tableExists("inventory"))
    run("UPDATE inventory SET quantity=CAST(ROUND(quantity*1000) AS INTEGER), min_stock=CAST(ROUND(min_stock*1000) AS INTEGER) WHERE lower(unit)='kg'");
  if (tableExists("inventory_logs") && tableExists("inventory"))
    run(`UPDATE inventory_logs SET quantity=CAST(ROUND(quantity*1000) AS INTEGER)
         WHERE inventory_id IN (SELECT id FROM inventory WHERE lower(unit)='kg')
           AND COALESCE(reason,'') NOT LIKE 'Venda #%' AND COALESCE(reason,'') NOT LIKE 'Estorno Venda%'`);
  if (tableExists("inventory_restocks") && tableExists("inventory"))
    run("UPDATE inventory_restocks SET quantity=CAST(ROUND(quantity*1000) AS INTEGER) WHERE inventory_id IN (SELECT id FROM inventory WHERE lower(unit)='kg')");
  if (tableExists("stock_snapshots")) {
    const q = localSqlite.exec("SELECT id,products_json,batches_json FROM stock_snapshots");
    for (const [id,pj,bj] of q[0]?.values || []) {
      try {
        const prods = JSON.parse(String(pj)); const kgIds = new Set(prods.filter((x:any)=>String(x.unit).toLowerCase()==="kg").map((x:any)=>x.id));
        for (const x of prods) if (kgIds.has(x.id)) x.minStock = Math.round(Number(x.minStock||0)*1000);
        const bats = JSON.parse(String(bj));
        for (const x of bats) if (kgIds.has(x.productId)) x.quantity = Math.round(Number(x.quantity||0)*1000);
        localSqlite.run("UPDATE stock_snapshots SET products_json=?,batches_json=? WHERE id=?",[JSON.stringify(prods),JSON.stringify(bats),id]);
      } catch { /* snapshot ilegível: restore dele já falharia; não travar boot */ }
    }
  }
}
/** Migração kg->gramas UMA vez, atômica com o Neon: flag+generation+seed de
 *  todo o estoque na mesma transação. Checkpoint velho (kg) + merge traz as
 *  linhas em gramas e a flag manda pular — nunca converte 2x. Chamar no boot
 *  DEPOIS de restoreDurableMerge(), antes das rotas. Falha = boot falha
 *  (fail-closed), nunca vender com unidade ambígua. */
function migrateStockUnitsLocalOnly(): { migrated: boolean; seeded: number } {
  try {
    const done = localSqlite.exec("SELECT value FROM aura_stock_unit_state WHERE key='grams'")[0]?.values?.[0]?.[0];
    if (done) { stockGramsMigrated = true; return { migrated: false, seeded: 0 }; }
  } catch { /* tabela ainda não existe */ }
  convertStockKgToGramsLocal();
  localSqlite.exec("CREATE TABLE IF NOT EXISTS aura_stock_unit_state (key TEXT PRIMARY KEY, value TEXT)");
  localSqlite.run("INSERT OR REPLACE INTO aura_stock_unit_state(key,value) VALUES('grams','1')");
  stockGramsMigrated = true; persistLocalSqlite();
  return { migrated: true, seeded: 0 };
}
export async function migrateStockUnitsToGramsOnce(): Promise<{ migrated: boolean; seeded: number }> {
  if (!neonPool) {
    if (failClosedWithoutNeon())
      throw new Error("[DURABILITY] Neon ausente em produção: migração de estoque fail-closed.");
    return migrateStockUnitsLocalOnly();
  }
  if (epoch === null) {
    // MODO LOCAL offline: converte no cache com a flag local (nunca 2x);
    // o seed durável no Neon acontece no próximo boot/sync com rede.
    if (isLocalMode()) {
      try { await claimDurableWriter(); }
      catch (e: any) {
        lastError = e?.message || String(e);
        console.warn("[LOCAL] Migração de estoque só no cache (Neon inalcançável):", lastError);
        return migrateStockUnitsLocalOnly();
      }
    } else {
      await claimDurableWriter();
    }
  }
  const client = await neonPool.connect();
  try {
    await client.query("BEGIN"); await ensurePg(client);
    const meta = await client.query("SELECT generation,epoch,writer_revision,stock_grams_migrated_at FROM public.aura_durable_meta WHERE id=1 FOR UPDATE");
    if (meta.rows[0].stock_grams_migrated_at) {
      stockGramsMigrated = true; await client.query("COMMIT");
      return { migrated: false, seeded: 0 };
    }
    if (Number(meta.rows[0].epoch) !== epoch || meta.rows[0].writer_revision !== revision())
      throw new Error("[DURABILITY] Revisão cercada (fencing) na migração de estoque.");
    convertStockKgToGramsLocal();
    const upd = await client.query(
      `UPDATE public.aura_durable_meta SET generation=generation+1, stock_grams_migrated_at=now(),
         lease_until=now()+interval '60 seconds', updated_at=now()
       WHERE id=1 AND epoch=$1 AND writer_revision=$2 RETURNING generation`, [epoch, revision()]);
    if (!upd.rows.length) throw new Error("[DURABILITY] Fencing na migração de estoque.");
    const g = Number(upd.rows[0].generation);
    let seeded = 0;
    for (const table of STOCK_TABLES) {
      if (!tableExists(table)) continue;
      const ids = (localSqlite.exec(`SELECT id FROM "${table}"`)[0]?.values || []).map((v:any[])=>String(v[0]));
      for (const key of ids) {
        const row = sqliteRow(table, key); if (!row) continue;
        await client.query(
          `INSERT INTO public.aura_durable_rows(table_name,row_key,payload,generation,writer_revision)
           VALUES($1,$2,$3::jsonb,$4,$5)
           ON CONFLICT(table_name,row_key) DO UPDATE SET payload=EXCLUDED.payload,
             generation=EXCLUDED.generation, writer_revision=EXCLUDED.writer_revision, updated_at=now()
           WHERE aura_durable_rows.generation < EXCLUDED.generation`,
          [table, key, JSON.stringify(row), g, revision()]);
        seeded++;
      }
    }
    await client.query("COMMIT");
    setLocalGeneration(g); stockGramsMigrated = true; lastWriteAt = Date.now(); lastError = null;
    localSqlite.exec("CREATE TABLE IF NOT EXISTS aura_stock_unit_state (key TEXT PRIMARY KEY, value TEXT)");
    localSqlite.run("INSERT OR REPLACE INTO aura_stock_unit_state(key,value) VALUES('grams','1')");
    persistLocalSqlite();
    console.log(`[DURABILITY] estoque kg->gramas migrado; seed durável ${seeded} linhas, geração ${g}`);
    return { migrated: true, seeded };
  } catch (e:any) {
    await client.query("ROLLBACK").catch(()=>{});
    lastError = e?.message || String(e); throw e;
  } finally { client.release(); }
}
export function getDurabilityStatus() {
  return {
    durablePending: pending.size,
    durableGeneration: generation,
    durableRestoredGeneration: restoredGeneration,
    durableEpoch: epoch,
    durableWriterRevision: revision(),
    durableLastWriteAt: lastWriteAt,
    durableLastError: lastError,
    durableNeonConfigured: Boolean(neonPool),
    durableStockGramsMigrated: stockGramsMigrated,
  };
}
