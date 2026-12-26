// server/durability.ts — write-through Neon das linhas críticas (18/12/2026).
// Causa do rollback caixa#9/venda#11: SQLite sql.js em RAM, dualWrite só
// escrevia no local (getAllDatabases=[dbLocal]) e o checkpoint Drive de
// 1,5s era assíncrono/unref — resposta saía antes de gravar e o deploy
// matava a revisão antiga. Aqui a resposta crítica só sai DEPOIS do commit
// no Neon (transação verificada), e o boot faz merge das gerações mais
// novas que o checkpoint restaurado — sem rollback.
import { localSqlite, persistLocalSqlite } from "./db.js";
import { neonPool } from "./neon-db.js";
import { isLocalMode, localDeviceId, markLocalCacheNeonSynced } from "./local-mode.js";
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
let lastPullAt: number | null = null;
let lastPullMerged = 0;
let pullConflicts = 0;
let syncCycleRunning = false;
let stockGramsMigrated: boolean | null = null;
const pending = new Map<string, { table: string; key: string }>();
// Fila pendente PERSISTENTE (23/12/2026): antes vivia só em memória —
// escrita offline + fechar o app antes do retry de 30s = linha no cache
// nunca mais enfileirada, nunca subia ao Neon. Agora a fila mora no
// próprio SQLite operacional e é recarregada no boot e em cada ciclo.
function ensurePendingTable() {
  localSqlite.exec("CREATE TABLE IF NOT EXISTS aura_durable_pending (table_name TEXT NOT NULL, row_key TEXT NOT NULL, queued_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(table_name,row_key))");
}
function loadPersistedPending(): number {
  try {
    ensurePendingTable();
    const q = localSqlite.exec("SELECT table_name,row_key FROM aura_durable_pending");
    let loaded = 0;
    for (const v of q[0]?.values || []) {
      const table = String(v[0]), key = String(v[1]);
      if (!DURABLE_TABLES.has(table)) continue;
      if (!pending.has(`${table}:${key}`)) { pending.set(`${table}:${key}`, { table, key }); loaded++; }
    }
    return loaded;
  } catch (e: any) { lastError = e?.message || String(e); return 0; }
}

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
  await client.query("CREATE INDEX IF NOT EXISTS aura_durable_rows_generation_idx ON public.aura_durable_rows(generation)");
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
    // NÃO reivindica o fencing aqui (23/12/2026): abrir a tela de venda
    // cercava o outro aparelho/Render sem escrever nada. Claim só no
    // flush, quando há escrita real. Aqui só confere alcance (leitura).
    try {
      await neonPool.query("SELECT generation FROM public.aura_durable_meta WHERE id=1");
    } catch (e: any) {
      if (isLocalMode()) {
        // MODO LOCAL offline: Neon inalcançável não bloqueia a operação — a
        // escrita fica no cache e o flush sincroniza quando a rede voltar.
        lastError = e?.message || String(e);
        console.warn("[LOCAL] Neon inalcançável; operação segue no cache operacional:", lastError);
        return;
      }
      throw Object.assign(new Error("[DURABILITY] Neon inalcançável: operação de estoque não confirmada."), { status: 503, code: "DURABILITY_NOT_CONFIRMED" });
    }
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
  try {
    ensurePendingTable();
    localSqlite.run("INSERT OR IGNORE INTO aura_durable_pending(table_name,row_key,queued_at) VALUES(?,?,?)",
      [table, String(key), Date.now()]);
  } catch (e: any) { lastError = e?.message || String(e); }
}
/** Enfileira muitas chaves de uma tabela (formatar/restaurar banco):
 *  linha apagada vira tombstone (payload NULL) no flush — é o que impede o
 *  merge do Neon de ressuscitar dado formatado em outro aparelho. */
export function queueDurableKeys(table: string, keys: Array<string | number>) {
  if (!DURABLE_TABLES.has(table) || !keys.length) return;
  try {
    ensurePendingTable();
    localSqlite.exec("BEGIN TRANSACTION");
    try {
      for (const key of keys) {
        pending.set(`${table}:${key}`, { table, key: String(key) });
        localSqlite.run("INSERT OR IGNORE INTO aura_durable_pending(table_name,row_key,queued_at) VALUES(?,?,?)",
          [table, String(key), Date.now()]);
      }
      localSqlite.exec("COMMIT");
    } catch (e) {
      try { localSqlite.exec("ROLLBACK"); } catch {}
      throw e;
    }
  } catch (e: any) { lastError = e?.message || String(e); }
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
    return generation; // sem Neon fora de produção: fila PERSISTE p/ o próximo ciclo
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
    // Lotes de 500 num INSERT só: formatar/restaurar enfileira milhares de
    // tombstones/upserts e um query por linha travaria a operação.
    for (let i = 0; i < entries.length; i += 500) {
      const batch = entries.slice(i, i + 500);
      const values: string[] = [];
      const params: any[] = [];
      batch.forEach((e, j) => {
        const row = sqliteRow(e.table, e.key);
        const base = j * 5;
        values.push(`($${base + 1},$${base + 2},$${base + 3}::jsonb,$${base + 4},$${base + 5})`);
        params.push(e.table, e.key, row ? JSON.stringify(row) : null, g, revision());
      });
      await client.query(
        `INSERT INTO public.aura_durable_rows(table_name,row_key,payload,generation,writer_revision)
         VALUES${values.join(",")}
         ON CONFLICT(table_name,row_key) DO UPDATE SET payload=EXCLUDED.payload,
           generation=EXCLUDED.generation, writer_revision=EXCLUDED.writer_revision, updated_at=now()
         WHERE aura_durable_rows.generation < EXCLUDED.generation`,
        params);
    }
    const check = await client.query("SELECT generation FROM public.aura_durable_meta WHERE id=1");
    if (Number(check.rows[0].generation) !== g) throw new Error("[DURABILITY] Verificação de geração falhou.");
    await client.query("COMMIT");
    for (const e of entries) {
      pending.delete(`${e.table}:${e.key}`);
      try { localSqlite.run("DELETE FROM aura_durable_pending WHERE table_name=? AND row_key=?", [e.table, e.key]); } catch {}
    }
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
  loadPersistedPending();
  if (!pending.size) return generation;
  try {
    // Merge-antes-de-escrever: se outra frente (PC/tablet/Render) avançou
    // a geração, puxa primeiro — a escrita local não apaga linha alheia
    // que ela nem viu. Pull é só leitura, nunca rouba o fencing.
    await pullDurableMerge().catch((e: any) => {
      if (!isLocalMode() && failClosedWithoutNeon()) throw e;
      lastError = e?.message || String(e);
    });
    return await flushDurableRowsStrict();
  } catch (firstError: any) {
    // Cercado por outra frente que escreveu de verdade: reivindica UMA vez
    // (só agora, com escrita real pendente) e retenta. Vale também no
    // Render — antes ele ficava cercado para sempre depois que um aparelho
    // local escrevia, e toda escrita da contingência falhava.
    try {
      epoch = null;
      await claimDurableWriter();
      return await flushDurableRowsStrict();
    } catch (secondError: any) {
      if (!isLocalMode()) throw secondError; // produção: fail-closed como sempre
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
/** Schema failover do merge (23/12/2026): payload de outra frente pode
 *  trazer coluna que este SQLite ainda não tem (ex.: colunas fiscais de
 *  products — cest/icms/pis/cofins — só nasciam no primeiro uso fiscal,
 *  DEPOIS do merge do boot; a coluna era descartada em silêncio e a
 *  geração avançava = perda permanente local). Agora coluna faltante é
 *  criada (tipo pelo valor) e tabela durável faltante nasce do payload. */
function ensureMergeSchema(table: string, payload: Record<string, any>): Set<string> {
  const cols = new Set<string>((localSqlite.exec(`PRAGMA table_info("${table}")`)[0]?.values || []).map((c: any[]) => String(c[1])));
  const pkCols = table === "platform_state" ? ["enterprise_id", "user_id"] : [DURABLE_PK[table] || "id"];
  const typeOf = (v: any) => typeof v === "number" ? (Number.isInteger(v) ? "INTEGER" : "REAL") : "TEXT";
  if (!cols.size) {
    const defs = Object.entries(payload).map(([c, v]) =>
      `"${c}" ${typeOf(v)}${pkCols.length === 1 && pkCols[0] === c ? " PRIMARY KEY" : ""}`);
    const pkDef = pkCols.length > 1 ? `, PRIMARY KEY(${pkCols.map(c => `"${c}"`).join(",")})` : "";
    localSqlite.exec(`CREATE TABLE IF NOT EXISTS "${table}" (${defs.join(",")}${pkDef})`);
    for (const c of Object.keys(payload)) cols.add(c);
    return cols;
  }
  for (const [c, v] of Object.entries(payload)) {
    if (cols.has(c) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(c)) continue;
    try { localSqlite.exec(`ALTER TABLE "${table}" ADD COLUMN "${c}" ${typeOf(v)}`); cols.add(c); }
    catch { /* corrida de schema: próxima leitura de PRAGMA resolve */ }
  }
  return cols;
}

/** Pull Neon -> SQLite das gerações > local. SÓ LEITURA: nunca reivindica
 *  o fencing (abrir o app / ciclo de sync não cerca quem está escrevendo).
 *  Linha com escrita local pendente não é sobrescrita: fica como conflito
 *  contado e a geração local não avança além dela, para re-puxar depois
 *  do flush (sem perda silenciosa dos dois lados). */
export async function pullDurableMerge(opts: { boot?: boolean } = {}): Promise<{ merged: number; generation: number; conflicts: number }> {
  const local = localGeneration(); generation = Math.max(generation, local);
  loadPersistedPending();
  if (!neonPool) {
    if (opts.boot && failClosedWithoutNeon())
      throw new Error("[DURABILITY] Neon ausente em produção: merge durável fail-closed.");
    return { merged: 0, generation, conflicts: 0 };
  }
  let r: any;
  try {
    // Identidade canônica sempre (boot e ciclo 30s, poucas linhas):
    // aparelho com cache velho recebe empresa/usuário/hash atualizados
    // sem reiniciar (divergência Nataly tablet 23/12: PC logava, tablet
    // "credenciais inválidas" com hash velho que nunca era corrigido).
    const identityFill =
      " OR table_name IN ('enterprises','settings','users','aura_account_controls','employees')";
    r = await neonPool.query(
      `SELECT table_name,row_key,payload,generation FROM public.aura_durable_rows WHERE generation>$1${identityFill} ORDER BY generation, CASE table_name WHEN 'enterprises' THEN 0 WHEN 'settings' THEN 1 WHEN 'users' THEN 2 WHEN 'aura_account_controls' THEN 3 WHEN 'products' THEN 4 WHEN 'inventory' THEN 5 WHEN 'batches' THEN 6 WHEN 'stock_snapshots' THEN 7 WHEN 'batch_logs' THEN 8 WHEN 'inventory_logs' THEN 9 WHEN 'inventory_restocks' THEN 10 ELSE 11 END, row_key`, [local]);
  } catch (e: any) {
    // Tabela durável ainda não existe no Neon (primeiro boot): nada a puxar.
    if (e?.code === "42P01") return { merged: 0, generation, conflicts: 0 };
    if (opts.boot && !isLocalMode()) throw e;
    lastError = e?.message || String(e);
    if (opts.boot) console.warn("[LOCAL] Merge durável do Neon adiado (rede indisponível):", lastError);
    return { merged: 0, generation, conflicts: 0 };
  }
  let merged = 0, conflicts = 0, blockedAt: number | null = null;
  localSqlite.exec("BEGIN TRANSACTION");
  try {
    for (const row of r.rows) {
      const table = String(row.table_name);
      if (!DURABLE_TABLES.has(table)) continue;
      const rowGen = Number(row.generation);
      if (pending.has(`${table}:${row.row_key}`)) {
        conflicts++;
        if (rowGen > local && (blockedAt === null || rowGen < blockedAt)) blockedAt = rowGen;
        continue;
      }
      if (row.payload === null) {
        const cols = new Set<string>((localSqlite.exec(`PRAGMA table_info("${table}")`)[0]?.values || []).map((c: any[]) => String(c[1])));
        if (!cols.size) continue;
        if (table === "platform_state") {
          const [e, u] = String(row.row_key).split(":").map(Number);
          localSqlite.run(`DELETE FROM "${table}" WHERE enterprise_id=? AND user_id=?`, [e, u]);
        } else localSqlite.run(`DELETE FROM "${table}" WHERE ${DURABLE_PK[table] || "id"}=?`, [Number(row.row_key)]);
        merged++;
        continue;
      }
      const cols = ensureMergeSchema(table, row.payload);
      // Linha comum de geração antiga só preenche FALTANTE. Identidade
      // (empresa/settings/usuário/controle/funcionário) é canônica do
      // Neon e sobrescreve cache velho existente — escrita local ainda
      // não subida está na fila pendente e já foi pulada acima como
      // conflito, então nada local pendente é perdido aqui.
      const IDENTITY_TABLES = new Set(["enterprises","settings","users","aura_account_controls","employees"]);
      if (rowGen <= local && !IDENTITY_TABLES.has(table)) {
        const pkCol = DURABLE_PK[table] || "id";
        const exists = localSqlite.exec(`SELECT 1 FROM "${table}" WHERE ${pkCol}=?`, [Number(row.row_key)])[0]?.values?.length;
        if (exists) continue;
      }
      const entries = Object.entries(row.payload).filter(([c]) => cols.has(c));
      if (!entries.length) continue;
      // Identidade idêntica ao cache não regrava (ciclo 30s sem churn).
      if (rowGen <= local && IDENTITY_TABLES.has(table)) {
        const pkCol = DURABLE_PK[table] || "id";
        const cur = localSqlite.exec(
          `SELECT ${entries.map(([c]) => `"${c}"`).join(",")} FROM "${table}" WHERE ${pkCol}=?`,
          [Number(row.row_key)])[0]?.values?.[0];
        if (cur && entries.every(([, v], i) => String(cur[i] ?? "") === String(v ?? ""))) continue;
      }
      const names = entries.map(([c]) => `"${c}"`).join(",");
      const marks = entries.map(() => "?").join(",");
      const pk = table === "platform_state" ? "enterprise_id,user_id" : (DURABLE_PK[table] || "id");
      const updates = entries.filter(([c]) => !pk.split(",").includes(c))
        .map(([c]) => `"${c}"=excluded."${c}"`).join(",");
      localSqlite.run(
        `INSERT INTO "${table}"(${names}) VALUES(${marks}) ON CONFLICT(${pk}) DO UPDATE SET ${updates || `"${pk.split(",")[0]}"=excluded."${pk.split(",")[0]}"`}`,
        entries.map(([, v]) => v as any));
      merged++;
    }
    const maxG = r.rows.length ? Math.max(...r.rows.map((x: any) => Number(x.generation))) : local;
    // Conflito pendente segura a geração: a linha remota é re-puxada no
    // próximo ciclo, depois que o flush local resolver o lado de cá.
    const target = blockedAt !== null ? Math.max(local, blockedAt - 1) : Math.max(local, maxG);
    setLocalGeneration(target);
    if (opts.boot) restoredGeneration = generation;
    localSqlite.exec("COMMIT");
  } catch (e) { try { localSqlite.exec("ROLLBACK"); } catch {} throw e; }
  if (merged > 0) persistLocalSqlite();
  lastPullAt = Date.now(); lastPullMerged = merged; pullConflicts = conflicts;
  if (merged > 0 || opts.boot)
    console.log(`[DURABILITY] merge Neon->SQLite: ${merged} linhas, geração ${generation} (local ${local}, conflitos pendentes ${conflicts})`);
  return { merged, generation, conflicts };
}

/** Boot: merge Neon -> SQLite das gerações > checkpoint. Nunca rollback,
 *  nunca reivindica fencing só por abrir (claim é do primeiro flush). */
export async function restoreDurableMerge(): Promise<{ merged: number; generation: number }> {
  loadPersistedPending();
  const r = await pullDurableMerge({ boot: true });
  return { merged: r.merged, generation: r.generation };
}

/** Ciclo bidirecional via banco (Victor 23/12/2026): backend continua
 *  local em todo aparelho e Render é só contingência; quem troca dado é
 *  o Neon. A cada ciclo: puxa o que as outras frentes gravaram e sobe a
 *  fila pendente local. Sem claim no pull; claim só com escrita real. */
export async function runDurableSyncCycle(): Promise<void> {
  if (syncCycleRunning || !neonPool) return;
  syncCycleRunning = true;
  try {
    const pullAtBefore = lastPullAt;
    await pullDurableMerge();
    loadPersistedPending();
    if (pending.size) await flushDurableRows();
    // Pull confirmado NESTE ciclo (lastPullAt avançou; pull que falhou
    // retorna sem avançar) + fila vazia aposenta erro antigo: sem isto o
    // badge do Neon no aparelho ficava ERRO para sempre mesmo
    // sincronizando (display local lê a durability, 25/12/2026).
    if (!pending.size && lastPullAt !== pullAtBefore) lastError = null;
    // Pull+flush confirmados e fila vazia = cache sincronizado via Neon;
    // agenda a limpeza do dirty depois do debounce de persistência (250ms)
    // para o flush do cache não remarcar dirty logo em seguida.
    if (!pending.size) {
      const t = setTimeout(() => { if (!pending.size) markLocalCacheNeonSynced(); }, 1_000);
      t.unref?.();
    }
  } catch (e: any) {
    lastError = e?.message || String(e);
    console.warn("[DURABILITY] ciclo de sync adiado:", lastError);
  } finally { syncCycleRunning = false; }
}

let syncSchedulerStarted = false;
export function startDurableSyncScheduler(): void {
  if (syncSchedulerStarted || !neonPool) return;
  syncSchedulerStarted = true;
  const intervalMs = Math.max(10_000, Number(process.env.AURA_SYNC_INTERVAL_MS || 30_000));
  const timer = setInterval(() => { void runDurableSyncCycle(); }, intervalMs);
  timer.unref?.();
  console.log(`[DURABILITY] sync bidirecional via Neon a cada ${intervalMs}ms (pull sem fencing + flush da fila)`);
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
    durableLastPullAt: lastPullAt,
    durableLastPullMerged: lastPullMerged,
    durablePullConflicts: pullConflicts,
    durableSyncCycleRunning: syncCycleRunning,
  };
}
