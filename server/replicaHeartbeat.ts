// server/replicaHeartbeat.ts — heartbeat aura_replica_status no Neon
// (25/12/2026). A frente canônica (Render) grava aqui o estado do
// snapshot Supabase — inclusive configured=false quando falta a chave —
// e o aparelho (modo local, sem a chave por desenho) lê daqui em vez de
// medir o próprio env. Pool injetável p/ prova simulada sem Neon real.
import {
  sanitizeReplicaError,
  type ReplicaHeartbeat,
  type ReplicaProvider,
} from "./replicaStatusLogic.js";

export interface ReplicaPoolLike {
  query(text: string, params?: unknown[]): Promise<{ rows: any[] }>;
}

const ensured = new WeakMap<object, Promise<void>>();

export async function ensureReplicaStatusTable(pool: ReplicaPoolLike): Promise<void> {
  let pending = ensured.get(pool as object);
  if (!pending) {
    pending = (async () => {
      await pool.query(`CREATE TABLE IF NOT EXISTS public.aura_replica_status (
        provider TEXT PRIMARY KEY,
        configured BOOLEAN NOT NULL,
        running BOOLEAN NOT NULL DEFAULT FALSE,
        last_success TIMESTAMPTZ,
        last_error TEXT,
        generation BIGINT,
        snapshot_hash TEXT,
        row_count BIGINT,
        table_count BIGINT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
      // Tabela criada por versão anterior: colunas de contagem aditivas.
      await pool.query(`ALTER TABLE public.aura_replica_status ADD COLUMN IF NOT EXISTS row_count BIGINT`);
      await pool.query(`ALTER TABLE public.aura_replica_status ADD COLUMN IF NOT EXISTS table_count BIGINT`);
    })();
    ensured.set(pool as object, pending);
    // Falha de DDL não fica cacheada para sempre: próximo ciclo retenta.
    pending.catch(() => ensured.delete(pool as object));
  }
  return pending;
}

export interface ReplicaHeartbeatWrite {
  provider: ReplicaProvider;
  configured: boolean;
  running: boolean;
  lastSuccessAt: number | null;
  lastError: string | null;
  generation: number | null;
  snapshotHash: string | null;
  rowCount: number | null;
  tableCount: number | null;
}

/** Upsert do heartbeat. last_success/generation/snapshot_hash nunca são
 *  zerados por uma escrita que não os conhece (restart sem memória):
 *  preserva o maior/último conhecido. last_error é autoritativo de quem
 *  escreve (null limpa após sucesso) e sempre sanitizado. */
export async function writeReplicaHeartbeat(
  pool: ReplicaPoolLike,
  write: ReplicaHeartbeatWrite,
): Promise<void> {
  await ensureReplicaStatusTable(pool);
  await pool.query(
    `INSERT INTO public.aura_replica_status
       (provider, configured, running, last_success, last_error, generation, snapshot_hash, row_count, table_count, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,now())
     ON CONFLICT (provider) DO UPDATE SET
       configured = EXCLUDED.configured,
       running = EXCLUDED.running,
       last_success = CASE
         WHEN EXCLUDED.last_success IS NULL THEN aura_replica_status.last_success
         WHEN aura_replica_status.last_success IS NULL THEN EXCLUDED.last_success
         ELSE GREATEST(aura_replica_status.last_success, EXCLUDED.last_success)
       END,
       last_error = EXCLUDED.last_error,
       generation = COALESCE(EXCLUDED.generation, aura_replica_status.generation),
       snapshot_hash = COALESCE(EXCLUDED.snapshot_hash, aura_replica_status.snapshot_hash),
       row_count = COALESCE(EXCLUDED.row_count, aura_replica_status.row_count),
       table_count = COALESCE(EXCLUDED.table_count, aura_replica_status.table_count),
       updated_at = now()`,
    [
      write.provider,
      write.configured,
      write.running,
      write.lastSuccessAt === null ? null : new Date(write.lastSuccessAt).toISOString(),
      sanitizeReplicaError(write.lastError),
      write.generation,
      write.snapshotHash,
      write.rowCount,
      write.tableCount,
    ],
  );
}

function toMs(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const ms = value instanceof Date ? value.getTime() : new Date(String(value)).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/** Lê o heartbeat; tabela/linha ausente = null (SERVIDOR SEM CONTATO no
 *  display), erro de leitura propaga p/ o chamador classificar. */
export async function readReplicaHeartbeat(
  pool: ReplicaPoolLike,
  provider: ReplicaProvider,
): Promise<ReplicaHeartbeat | null> {
  let result: { rows: any[] };
  try {
    result = await pool.query(
      `SELECT provider, configured, running, last_success, last_error, generation, snapshot_hash, row_count, table_count, updated_at
         FROM public.aura_replica_status WHERE provider = $1`,
      [provider],
    );
  } catch (error: any) {
    if (error?.code === "42P01") return null; // canônica antiga ainda não criou
    throw error;
  }
  const row = result.rows?.[0];
  if (!row) return null;
  const updatedAt = toMs(row.updated_at);
  if (updatedAt === null) return null;
  return {
    provider,
    configured: Boolean(row.configured),
    running: Boolean(row.running),
    lastSuccessAt: toMs(row.last_success),
    lastError: sanitizeReplicaError(row.last_error),
    generation: row.generation === null || row.generation === undefined ? null : Number(row.generation),
    snapshotHash: row.snapshot_hash ? String(row.snapshot_hash) : null,
    rowCount: row.row_count === null || row.row_count === undefined ? null : Number(row.row_count),
    tableCount: row.table_count === null || row.table_count === undefined ? null : Number(row.table_count),
    updatedAt,
  };
}
