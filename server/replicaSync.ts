import { randomUUID } from "node:crypto";
import { localSqlite, persistLocalSqlite, tryAcquireMaintenanceLock, releaseMaintenanceLock, getMaintenanceLockOwner } from "./db.js";
import { neonPool } from "./neon-db.js";

const supabaseProject = process.env.SUPABASE_PROJECT_REF?.trim() || "";
const supabaseKey =
  process.env.SUPABASE_SECRET_KEY?.trim() ||
  process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() ||
  "";
const supabaseUrl = (process.env.SUPABASE_URL?.trim() || (supabaseProject ? "https://" + supabaseProject + ".supabase.co" : "")).replace(/\/$/, "");
const supabaseConfigured = Boolean(supabaseProject && supabaseUrl && supabaseKey);
const intervalMs = Math.max(15000, Number(process.env.AURA_REPLICA_SYNC_INTERVAL_MS || 600000));
const BATCH_SIZE = 50;
let running = false;
let lastSnapshotAt: number | null = null;
let lastSupabaseSuccessAt: number | null = null;
let lastNeonSuccessAt: number | null = null;
let lastSupabaseError: string | null = null;
let lastNeonError: string | null = null;

localSqlite.exec(`
  CREATE TABLE IF NOT EXISTS aura_replica_outbox (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    payload TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    supabase_synced_at INTEGER,
    neon_synced_at INTEGER
  )
`);

type ReplicaRow = { table_name: string; row_id: string; payload: Record<string, any> };
type ReplicaTable = {
  name: string;
  quoted: string;
  columns: string[];
  primaryKey: string[];
  hasRowId: boolean;
  rowCount: number;
  orderBy: string;
};

function getSnapshotPlan(): ReplicaTable[] {
  const tables = localSqlite.exec(
    // Runtime telemetry is already dual-written to the dedicated runtime_events
    // table in Neon. Replicating its 100k+ historical rows as business data
    // needlessly holds the maintenance lock and delays durable Drive checkpoints.
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('aura_replica_outbox','runtime_events') ORDER BY name"
  );
  const quote = (value: string) => '"' + value.replace(/"/g, '""') + '"';
  const plan: ReplicaTable[] = [];

  for (const item of tables[0]?.values || []) {
    const name = String(item[0]);
    const quoted = quote(name);
    const info = localSqlite.exec("PRAGMA table_info(" + quoted + ")");
    const metadata: Array<{ name: string; primaryKeyOrder: number }> = (info[0]?.values || []).map((row: any[]) => ({
      name: String(row[1]),
      primaryKeyOrder: Number(row[5] || 0),
    }));
    if (!metadata.length) continue;

    const primaryKey = metadata
      .filter(column => column.primaryKeyOrder > 0)
      .sort((a, b) => a.primaryKeyOrder - b.primaryKeyOrder)
      .map(column => column.name);
    let hasRowId = true;
    try {
      localSqlite.exec("SELECT rowid FROM " + quoted + " LIMIT 0");
    } catch {
      hasRowId = false;
    }
    if (!primaryKey.length && !hasRowId) {
      throw new Error("Tabela SQLite sem chave primária nem rowid replicável: " + name);
    }
    const countResult = localSqlite.exec("SELECT COUNT(*) FROM " + quoted);
    const rowCount = Number(countResult[0]?.values?.[0]?.[0] || 0);
    const columns = metadata.map(column => column.name);
    const orderBy = (primaryKey.length ? primaryKey : ["rowid"]).map(quote).join(", ");
    plan.push({ name, quoted, columns, primaryKey, hasRowId, rowCount, orderBy });
  }
  return plan;
}

function persistOutbox(rowCount: number, tableCount: number, syncId: string) {
  const payload = JSON.stringify({ version: 1, rowCount, tableCount, syncId, generatedAt: Date.now() });
  const statement = localSqlite.prepare(`INSERT INTO aura_replica_outbox (id,payload,updated_at,supabase_synced_at,neon_synced_at)
    VALUES (1,?,?,NULL,NULL)
    ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at,supabase_synced_at=NULL,neon_synced_at=NULL`);
  try { statement.run([payload, Date.now()]); } finally { statement.free(); }
  persistLocalSqlite();
}

function markSynced(provider: "supabase" | "neon") {
  const column = provider === "supabase" ? "supabase_synced_at" : "neon_synced_at";
  localSqlite.exec("UPDATE aura_replica_outbox SET " + column + " = " + Date.now() + " WHERE id = 1");
  persistLocalSqlite();
}

async function forEachSnapshotBatch(
  plan: ReplicaTable[],
  onBatch: (batch: ReplicaRow[]) => Promise<void>,
) {
  let processed = 0;
  for (const table of plan) {
    for (let offset = 0; offset < table.rowCount; offset += BATCH_SIZE) {
      const selectRowId = table.hasRowId && table.primaryKey.length === 0
        ? "rowid AS __aura_replica_rowid__, "
        : "";
      const result = localSqlite.exec(
        "SELECT " + selectRowId + "* FROM " + table.quoted +
        " ORDER BY " + table.orderBy +
        " LIMIT " + BATCH_SIZE + " OFFSET " + offset
      );
      if (!result[0]?.values?.length) break;
      const columns: string[] = result[0].columns.map((column: unknown) => String(column));
      const batch: ReplicaRow[] = result[0].values.map((row: any[]) => {
        const payload: Record<string, any> = {};
        columns.forEach((column, index) => {
          if (column === "__aura_replica_rowid__") return;
          const value = row[index];
          payload[column] = value instanceof Uint8Array ? Array.from(value) : value;
        });
        const rowId = table.primaryKey.length
          ? JSON.stringify(table.primaryKey.map(column => payload[column] ?? null))
          : "rowid:" + String(row[0]);
        return { table_name: table.name, row_id: rowId, payload };
      });
      await onBatch(batch);
      processed += batch.length;
    }
  }
  return processed;
}

async function publishSupabaseBatch(batch: ReplicaRow[], syncId: string) {
  if (!supabaseConfigured) throw new Error("SUPABASE_PROJECT_REF, SUPABASE_URL e SUPABASE_SECRET_KEY (ou SUPABASE_SERVICE_ROLE_KEY) devem estar configuradas no servidor.");
  const endpoint = supabaseUrl + "/rest/v1/rpc/aura_system_upsert_replica";
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          apikey: supabaseKey,
          Authorization: "Bearer " + supabaseKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          p_rows: batch.map(row => ({ ...row, updated_at: new Date().toISOString() })),
          p_sync_id: syncId,
          p_finalize: false,
        }),
        signal: AbortSignal.timeout(120000),
      });
      if (!response.ok) {
        const detail = (await response.text()).slice(0, 500);
        const error = new Error("Supabase replica RPC HTTP " + response.status + ": " + detail);
        if (response.status < 500 && response.status !== 429) throw error;
        lastError = error;
      } else {
        return;
      }
    } catch (error) {
      lastError = error;
    }
    if (attempt < 3) await new Promise(resolve => setTimeout(resolve, attempt * 1500));
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function finalizeSupabase(syncId: string) {
  const endpoint = supabaseUrl + "/rest/v1/rpc/aura_system_upsert_replica";
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      apikey: supabaseKey,
      Authorization: "Bearer " + supabaseKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ p_rows: [], p_sync_id: syncId, p_finalize: true }),
    signal: AbortSignal.timeout(120000),
  });
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 500);
    throw new Error("Supabase replica finalize HTTP " + response.status + ": " + detail);
  }
}

async function prepareNeonReplica() {
  if (!neonPool) throw new Error("Neon não configurado.");
  await neonPool.query(`CREATE TABLE IF NOT EXISTS public.aura_sqlite_replica_rows (
    table_name TEXT NOT NULL,
    row_id TEXT NOT NULL,
    payload JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    sync_id TEXT,
    PRIMARY KEY(table_name,row_id)
  )`);
  await neonPool.query(`ALTER TABLE public.aura_sqlite_replica_rows ADD COLUMN IF NOT EXISTS sync_id TEXT`);
  await neonPool.query(`CREATE INDEX IF NOT EXISTS aura_sqlite_replica_rows_sync_id_idx ON public.aura_sqlite_replica_rows(sync_id)`);
}

async function publishNeonBatch(batch: ReplicaRow[], syncId: string) {
  if (!neonPool) throw new Error("Neon não configurado.");
  if (!batch.length) return;
  const values: string[] = [];
  const params: any[] = [];
  for (const row of batch) {
    const n = params.length;
    values.push("($" + (n + 1) + ",$" + (n + 2) + ",$" + (n + 3) + "::jsonb,NOW(),$" + (n + 4) + ")");
    params.push(row.table_name, row.row_id, JSON.stringify(row.payload), syncId);
  }
  await neonPool.query(`INSERT INTO public.aura_sqlite_replica_rows
    (table_name,row_id,payload,updated_at,sync_id)
    VALUES ${values.join(",")}
    ON CONFLICT(table_name,row_id) DO UPDATE
    SET payload=EXCLUDED.payload,updated_at=NOW(),sync_id=EXCLUDED.sync_id`, params);
}

async function finalizeNeon(syncId: string) {
  if (!neonPool) throw new Error("Neon não configurado.");
  await neonPool.query(
    `DELETE FROM public.aura_sqlite_replica_rows WHERE sync_id IS DISTINCT FROM $1`,
    [syncId],
  );
}

export async function runReplicaSync() {
  if (running) {
    console.warn("[REPLICA] Sync ignorada: já existe uma execução em andamento.");
    return;
  }
  if (!tryAcquireMaintenanceLock("replica-sync")) {
    console.warn("[REPLICA] Sync aguardando bloqueio:", getMaintenanceLockOwner() || "desconhecido");
    return;
  }
  running = true;
  console.log("[REPLICA] Iniciando snapshot SQLite:", { supabaseConfigured, neonConfigured: Boolean(neonPool) });
  try {
    const plan = getSnapshotPlan();
    const rowCount = plan.reduce((sum, table) => sum + table.rowCount, 0);
    const syncId = randomUUID();
    persistOutbox(rowCount, plan.length, syncId);
    lastSnapshotAt = Date.now();

    let supabaseError: string | null = null;
    let neonError: string | null = null;

    if (neonPool) {
      try {
        await prepareNeonReplica();
      } catch (error: any) {
        neonError = error?.message || String(error);
      }
    } else {
      neonError = "Neon não configurado.";
    }

    if (!supabaseConfigured) supabaseError = "Projeto, URL ou credencial privilegiada do Supabase ausente; sincronização desabilitada.";

    // Read and publish one bounded SQLite batch at a time. The previous
    // implementation materialized every table and row in a single JS array,
    // which could exceed the 512 MiB Render instance memory limit.
    await forEachSnapshotBatch(plan, async (batch) => {
      if (!supabaseError && supabaseConfigured) {
        try {
          await publishSupabaseBatch(batch, syncId);
        } catch (error: any) {
          supabaseError = error?.message || String(error);
        }
      }
      if (!neonError && neonPool) {
        try {
          await publishNeonBatch(batch, syncId);
        } catch (error: any) {
          neonError = error?.message || String(error);
        }
      }
    });

    if (!supabaseError && supabaseConfigured) {
      try {
        await finalizeSupabase(syncId);
        markSynced("supabase");
        lastSupabaseSuccessAt = Date.now();
        lastSupabaseError = null;
      } catch (error: any) {
        supabaseError = error?.message || String(error);
      }
    }
    if (supabaseError) {
      lastSupabaseError = supabaseError;
      console.warn("[REPLICA] Supabase pendente:", supabaseError);
    }

    if (!neonError && neonPool) {
      try {
        await finalizeNeon(syncId);
        markSynced("neon");
        lastNeonSuccessAt = Date.now();
        lastNeonError = null;
      } catch (error: any) {
        neonError = error?.message || String(error);
      }
    }
    if (neonError) {
      lastNeonError = neonError;
      console.warn("[REPLICA] Neon pendente; nova tentativa automática:", neonError);
    }
    console.log("[REPLICA] Snapshot SQLite processado em lotes:", { rowCount, tableCount: plan.length, syncId });
  } finally {
    running = false;
    releaseMaintenanceLock("replica-sync");
  }
}

let initialSyncRetryTimer: ReturnType<typeof setInterval> | null = null;

export function startReplicaSyncScheduler() {
  console.log("[REPLICA] Scheduler iniciado:", { supabaseConfigured, intervalMs });
  // The first attempt may collide with the canonical Google Drive checkpoint,
  // which has priority and holds the shared maintenance lock. Retry every 15s
  // until Supabase confirms a complete snapshot. A queued snapshot alone is not
  // success: transient RPC/network failures must not wait for the 10-minute interval.
  if (initialSyncRetryTimer) clearInterval(initialSyncRetryTimer);
  if (supabaseConfigured && lastSupabaseSuccessAt === null) {
    initialSyncRetryTimer = setInterval(() => {
      if (lastSupabaseSuccessAt !== null || !supabaseConfigured) {
        if (initialSyncRetryTimer) clearInterval(initialSyncRetryTimer);
        initialSyncRetryTimer = null;
        return;
      }
      void runReplicaSync().catch((error: any) => {
        console.warn("[REPLICA] Initial sync retry failed:", error?.message || String(error));
      });
    }, 15000);
    initialSyncRetryTimer.unref?.();
  }

  const timer = setInterval(() => {
    void runReplicaSync().catch((error: any) => {
      console.warn("[REPLICA] Scheduled sync failed:", error?.message || String(error));
    });
  }, intervalMs);
  timer.unref?.();
}

export function getReplicaSyncStatus() {
  const result = localSqlite.exec(
    "SELECT payload,updated_at,supabase_synced_at,neon_synced_at FROM aura_replica_outbox WHERE id=1"
  );
  const row = result[0]?.values?.[0] || [];
  let snapshotMetadata: any = null;
  try { snapshotMetadata = row[0] ? JSON.parse(String(row[0])) : null; } catch { snapshotMetadata = null; }
  return {
    intervalMs,
    snapshotRowCount: Number.isFinite(Number(snapshotMetadata?.rowCount)) ? Number(snapshotMetadata.rowCount) : null,
    snapshotTableCount: Number.isFinite(Number(snapshotMetadata?.tableCount)) ? Number(snapshotMetadata.tableCount) : null,
    snapshotSyncId: typeof snapshotMetadata?.syncId === "string" ? snapshotMetadata.syncId : null,
    snapshotGeneratedAt: Number.isFinite(Number(snapshotMetadata?.generatedAt)) ? Number(snapshotMetadata.generatedAt) : null,
    supabaseConfigured,
    neonConfigured: Boolean(neonPool),
    queuedSnapshotAt: row[1] ? Number(row[1]) : null,
    supabaseSyncedAt: row[2] ? Number(row[2]) : null,
    neonSyncedAt: row[3] ? Number(row[3]) : null,
    lastSnapshotAt,
    lastSupabaseSuccessAt,
    lastNeonSuccessAt,
    lastSupabaseError,
    lastNeonError,
    maintenanceLockOwner: getMaintenanceLockOwner(),
    pendingSupabase: Boolean(supabaseConfigured && !row[1]),
    pendingNeon: Boolean(neonPool && !row[2]),
  };
}
