// server/durability.ts — write-through Neon das linhas críticas (18/12/2026).
// Causa do rollback caixa#9/venda#11: SQLite sql.js em RAM, dualWrite só
// escrevia no local (getAllDatabases=[dbLocal]) e o checkpoint Drive de
// 1,5s era assíncrono/unref — resposta saía antes de gravar e o deploy
// matava a revisão antiga. Aqui a resposta crítica só sai DEPOIS do commit
// no Neon (transação verificada), e o boot faz merge das gerações mais
// novas que o checkpoint restaurado — sem rollback.
import { localSqlite, persistLocalSqlite } from "./db.js";
import { neonPool } from "./neon-db.js";

export const DURABLE_TABLES = new Set([
  "sales","sale_items","payments","cash_register","platform_state",
  "transactions","batches","inventory",
  "cashier_terminals","cashier_settings","cashier_movements",
  "cashier_summaries","suspended_sales","sale_reversals","cashier_audit",
]);
const revision = () => process.env.K_REVISION || process.env.AURA_REVISION || "local";
let epoch: number | null = null;
let generation = 0;
let lastWriteAt: number | null = null;
let lastError: string | null = null;
let restoredGeneration = 0;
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
}
/** Fencing: revisão nova assume epoch novo; escrita de epoch velho falha. */
export async function claimDurableWriter(): Promise<void> {
  if (!neonPool) {
    if (process.env.NODE_ENV === "production" || process.env.K_SERVICE)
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
function sqliteRow(table: string, key: string): any | null {
  const where = table === "platform_state" ? "enterprise_id=? AND user_id=?" : "id=?";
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
    const q = localSqlite.exec(`SELECT ${table === "platform_state" ? "enterprise_id,user_id" : "id"} FROM "${table}" WHERE ${whereSql}`, params);
    for (const v of q[0]?.values || [])
      queueDurableRow(table, table === "platform_state" ? `${v[0]}:${v[1]}` : v[0]);
  } catch (e: any) { lastError = e?.message || String(e); }
}
/** Commit Neon verificado de tudo pendente; lança se não gravar (fail-closed). */
export async function flushDurableRows(): Promise<number> {
  if (!pending.size) return generation;
  if (!neonPool) {
    if (process.env.NODE_ENV === "production" || process.env.K_SERVICE)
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
export async function writeThroughRow(table: string, key: string | number) {
  queueDurableRow(table, key); return flushDurableRows();
}
/** Boot: merge Neon -> SQLite das gerações > checkpoint. Nunca rollback. */
export async function restoreDurableMerge(): Promise<{ merged: number; generation: number }> {
  const local = localGeneration(); generation = Math.max(generation, local);
  await claimDurableWriter();
  if (!neonPool) return { merged: 0, generation };
  const r = await neonPool.query(
    "SELECT table_name,row_key,payload,generation FROM public.aura_durable_rows WHERE generation>$1 ORDER BY generation", [local]);
  let merged = 0;
  localSqlite.exec("BEGIN TRANSACTION");
  try {
    for (const row of r.rows) {
      const table = String(row.table_name);
      if (!DURABLE_TABLES.has(table)) continue;
      const cols = new Set((localSqlite.exec(`PRAGMA table_info("${table}")`)[0]?.values || []).map((c: any[]) => String(c[1])));
      if (!cols.size) continue;
      if (row.payload === null) {
        if (table === "platform_state") {
          const [e,u] = String(row.row_key).split(":").map(Number);
          localSqlite.run(`DELETE FROM "${table}" WHERE enterprise_id=? AND user_id=?`, [e,u]);
        } else localSqlite.run(`DELETE FROM "${table}" WHERE id=?`, [Number(row.row_key)]);
      } else {
        const entries = Object.entries(row.payload).filter(([c]) => cols.has(c));
        if (!entries.length) continue;
        const names = entries.map(([c]) => `"${c}"`).join(",");
        const marks = entries.map(() => "?").join(",");
        const pk = table === "platform_state" ? "enterprise_id,user_id" : "id";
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
  };
}
