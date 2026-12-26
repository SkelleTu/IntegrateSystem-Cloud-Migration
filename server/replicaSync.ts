// server/replicaSync.ts — snapshot SQLite -> Supabase/Neon (contingência)
// + heartbeat aura_replica_status (25/12/2026, correção Supabase/Neon).
//
// Quem publica snapshot é SÓ a frente canônica (Render). A chave
// privilegiada do Supabase não desce ao aparelho (correto): o aparelho
// lê o estado do Supabase do heartbeat que a canônica grava no Neon e o
// estado do Neon da própria durability — badge local nunca mais mede o
// env do processo nem fica "pending" eterno de snapshot que ele não faz.
//
// Snapshot total não é mais periódico cego: a verificação (intervalMs)
// só publica com geração durável/hash do plano mudados, manual
// (formatar/restaurar) ou diário. Lotes de 500, erro de provedor aborta
// aquele provedor na hora (finalize parcial nunca apaga linha alheia),
// cota/timeout abrem circuit-breaker com backoff e last success nunca é
// zerado por tentativa nova.
import { createHash, randomUUID } from "node:crypto";
import { localSqlite, persistLocalSqlite, tryAcquireMaintenanceLock, releaseMaintenanceLock } from "./db.js";
import { neonPool } from "./neon-db.js";
import { isLocalMode } from "./local-mode.js";
import { getDurabilityStatus } from "./durability.js";
import { readReplicaHeartbeat, writeReplicaHeartbeat } from "./replicaHeartbeat.js";
import {
  canonicalProviderDisplay,
  classifyReplicaError,
  decideProviderSnapshot,
  neonDisplayFromDurability,
  replicaBackoffMs,
  sanitizeReplicaError,
  supabaseDisplayFromHeartbeat,
  type ReplicaHeartbeat,
  type ReplicaProvider,
  type ReplicaProviderDisplay,
  type SnapshotDecision,
} from "./replicaStatusLogic.js";

const supabaseProject = process.env.SUPABASE_PROJECT_REF?.trim() || "iporgioruideqodqzxjo";
const supabaseKey =
  process.env.SUPABASE_SECRET_KEY?.trim() ||
  process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() ||
  "";
const supabaseUrl = (process.env.SUPABASE_URL?.trim() || "https://" + supabaseProject + ".supabase.co").replace(/\/$/, "");
const intervalMs = Math.max(15000, Number(process.env.AURA_REPLICA_SYNC_INTERVAL_MS || 600000));
const heartbeatIntervalMs = Math.min(300_000, Math.max(60_000, Math.floor(intervalMs / 2)));
const heartbeatFreshMs = Math.max(15 * 60_000, 3 * heartbeatIntervalMs);
const BATCH_SIZE = 500; // 25/12: menos queries/cota Neon+Supabase

interface ProviderState {
  lastSuccessAt: number | null;
  lastError: string | null;
  failures: number;
  circuitOpenUntil: number | null;
  syncedGeneration: number | null;
  syncedHash: string | null;
  pending: boolean;
  rowCount: number | null;
  tableCount: number | null;
}
const freshState = (): ProviderState => ({
  lastSuccessAt: null,
  lastError: null,
  failures: 0,
  circuitOpenUntil: null,
  syncedGeneration: null,
  syncedHash: null,
  pending: false,
  rowCount: null,
  tableCount: null,
});
const providers: Record<ReplicaProvider, ProviderState> = {
  supabase: freshState(),
  neon: freshState(),
};
let running = false;
let participating = new Set<ReplicaProvider>();
let lastSnapshotAt: number | null = null;
let neonReplicaPrepared = false;
let heartbeatSeeded = false;
let heartbeatFailures = 0;
let heartbeatCircuitOpenUntil: number | null = null;
let lastHeartbeatErrorLogged: string | null = null;
let retryScheduled = false;

localSqlite.exec(`
  CREATE TABLE IF NOT EXISTS aura_replica_outbox (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    payload TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    supabase_synced_at INTEGER,
    neon_synced_at INTEGER
  )
`);

// Estado persistido no outbox (payload v2): last success/geração/hash/
// circuito sobrevivem a restart onde o SQLite persiste; na canônica em
// produção o heartbeat no Neon é a memória entre processos (seed abaixo).
(function loadPersistedState() {
  try {
    const row = localSqlite.exec(
      "SELECT payload,supabase_synced_at,neon_synced_at FROM aura_replica_outbox WHERE id=1",
    )[0]?.values?.[0];
    if (!row) return;
    if (row[1]) providers.supabase.lastSuccessAt = Number(row[1]);
    if (row[2]) providers.neon.lastSuccessAt = Number(row[2]);
    const payload = JSON.parse(String(row[0] || "{}"));
    for (const provider of ["supabase", "neon"] as ReplicaProvider[]) {
      const saved = payload?.providers?.[provider];
      if (!saved) continue;
      const state = providers[provider];
      state.lastSuccessAt = Math.max(state.lastSuccessAt ?? 0, Number(saved.lastSuccessAt) || 0) || null;
      state.lastError = sanitizeReplicaError(saved.lastError);
      state.failures = Number(saved.failures) || 0;
      state.circuitOpenUntil = Number(saved.circuitOpenUntil) || null;
      state.syncedGeneration = saved.syncedGeneration === null || saved.syncedGeneration === undefined
        ? null : Number(saved.syncedGeneration);
      state.syncedHash = saved.syncedHash ? String(saved.syncedHash) : null;
      state.pending = Boolean(saved.pending);
      state.rowCount = saved.rowCount === null || saved.rowCount === undefined ? null : Number(saved.rowCount);
      state.tableCount = saved.tableCount === null || saved.tableCount === undefined ? null : Number(saved.tableCount);
    }
  } catch { /* outbox ilegível: gate trata como nunca sincronizado */ }
})();

function persistState(snapshot?: { rowCount: number; tableCount: number }) {
  const payload = JSON.stringify({
    version: 2,
    rowCount: snapshot?.rowCount ?? null,
    tableCount: snapshot?.tableCount ?? null,
    generatedAt: Date.now(),
    providers,
  });
  // NUNCA zerar supabase_synced_at/neon_synced_at aqui: tentativa nova não
  // apaga o último sucesso confirmado (era o pending eterno).
  const statement = localSqlite.prepare(`INSERT INTO aura_replica_outbox (id,payload,updated_at,supabase_synced_at,neon_synced_at)
    VALUES (1,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at`);
  try {
    statement.run([payload, Date.now(), providers.supabase.lastSuccessAt, providers.neon.lastSuccessAt]);
  } finally { statement.free(); }
  persistLocalSqlite();
}

function markSynced(provider: ReplicaProvider, at: number) {
  const column = provider === "supabase" ? "supabase_synced_at" : "neon_synced_at";
  localSqlite.exec("UPDATE aura_replica_outbox SET " + column + " = " + at + " WHERE id = 1");
}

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
    // fiscal_settings tem PFX/senha/CSC: segredo nunca replica (mesma regra
    // do durability.ts). Sessões e tabelas internas de sync idem.
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'aura_durable_%' AND name NOT IN ('aura_replica_outbox','runtime_events','fiscal_settings','fiscal_numbering_local','aura_sessions','user_sessions') ORDER BY name"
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

/** Geração durável corrente (aura_durable_state): sobe a cada flush
 *  confirmado no Neon, venha a escrita do aparelho ou da canônica. */
function currentDurableGeneration(): number {
  try {
    const value = localSqlite.exec(
      "SELECT generation FROM aura_durable_state WHERE id=1",
    )[0]?.values?.[0]?.[0];
    return Number(value || 0);
  } catch { return 0; }
}

/** Fingerprint barato do plano (tabela/colunas/contagem): detecta
 *  inserção/remoção/schema sem escanear linha a linha nem gastar cota.
 *  Update no lugar sem geração durável é pego pelo snapshot diário. */
function planFingerprint(plan: ReplicaTable[]): string {
  const hash = createHash("sha256");
  for (const table of plan) {
    hash.update(table.name); hash.update("\0");
    hash.update(table.columns.join(",")); hash.update("\0");
    hash.update(String(table.rowCount)); hash.update("\n");
  }
  return hash.digest("hex");
}

function formatProviderError(error: any): string {
  const code = error?.code ? String(error.code) + ": " : "";
  return sanitizeReplicaError(code + (error?.message || String(error))) || "erro desconhecido";
}

/** Falha de provedor: aborta o provedor neste snapshot, preserva last
 *  success e abre o circuit-breaker (cota/timeout esperam muito). */
function recordProviderFailure(provider: ReplicaProvider, error: any): string {
  const state = providers[provider];
  const message = formatProviderError(error);
  state.lastError = message;
  state.failures += 1;
  state.pending = true;
  const kind = classifyReplicaError(message);
  state.circuitOpenUntil = Date.now() + replicaBackoffMs(kind, state.failures);
  console.warn(
    `[REPLICA] ${provider} falhou (${kind}, falha consecutiva ${state.failures}); ` +
    `circuit-breaker até ${new Date(state.circuitOpenUntil).toISOString()}:`,
    message,
  );
  return message;
}

async function publishSupabaseBatch(batch: ReplicaRow[], syncId: string) {
  if (!supabaseKey) throw new Error("SUPABASE_SECRET_KEY (ou SUPABASE_SERVICE_ROLE_KEY) não configurada no servidor.");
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
        const error: any = new Error("Supabase replica RPC HTTP " + response.status + ": " + detail);
        error.status = response.status;
        // Cota (429) e 4xx: retentar na hora só queima mais cota.
        if (response.status < 500) throw error;
        lastError = error;
      } else {
        return;
      }
    } catch (error: any) {
      // Timeout/cota abortam o provedor já; retry curto só p/ 5xx/rede.
      if (classifyReplicaError(error) !== "other" || (error?.status && error.status < 500)) throw error;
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
  if (neonReplicaPrepared) return; // DDL uma vez por processo, não por snapshot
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
  neonReplicaPrepared = true;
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

/** Seed pós-restart a partir do heartbeat: last success/geração/hash já
 *  confirmados não são re-publicados nem zerados pela memória vazia. */
async function seedFromHeartbeat(): Promise<void> {
  if (heartbeatSeeded || isLocalMode() || !neonPool) return;
  try {
    const heartbeat = await readReplicaHeartbeat(neonPool, "supabase");
    heartbeatSeeded = true;
    if (!heartbeat) return;
    const state = providers.supabase;
    if (heartbeat.lastSuccessAt !== null) {
      state.lastSuccessAt = Math.max(state.lastSuccessAt ?? 0, heartbeat.lastSuccessAt);
    }
    if (state.syncedGeneration === null) state.syncedGeneration = heartbeat.generation;
    if (state.syncedHash === null) state.syncedHash = heartbeat.snapshotHash;
    if (state.rowCount === null) state.rowCount = heartbeat.rowCount;
    if (state.tableCount === null) state.tableCount = heartbeat.tableCount;
    if (state.lastError === null) state.lastError = heartbeat.lastError;
  } catch (error: any) {
    // Sem seed não escrevemos heartbeat por cima (last_error alheio seria
    // apagado); o próximo ciclo tenta ler de novo.
    console.warn("[REPLICA] leitura do heartbeat p/ seed falhou:", formatProviderError(error));
  }
}

/** Heartbeat da frente canônica no Neon — inclusive configured=false sem
 *  chave, para o aparelho afirmar NÃO CONFIGURADO só com prova fresca.
 *  Falha de escrita também tem circuit-breaker (não martelar cota). */
export async function writeSupabaseHeartbeat(): Promise<void> {
  if (isLocalMode() || !neonPool) return;
  if (heartbeatCircuitOpenUntil !== null && Date.now() < heartbeatCircuitOpenUntil) return;
  await seedFromHeartbeat();
  if (!heartbeatSeeded) return;
  const state = providers.supabase;
  try {
    await writeReplicaHeartbeat(neonPool, {
      provider: "supabase",
      configured: Boolean(supabaseKey),
      running: running && participating.has("supabase"),
      lastSuccessAt: state.lastSuccessAt,
      lastError: supabaseKey ? state.lastError : null,
      generation: state.syncedGeneration,
      snapshotHash: state.syncedHash,
      rowCount: state.rowCount,
      tableCount: state.tableCount,
    });
    heartbeatFailures = 0;
    heartbeatCircuitOpenUntil = null;
    lastHeartbeatErrorLogged = null;
  } catch (error: any) {
    heartbeatFailures += 1;
    const message = formatProviderError(error);
    heartbeatCircuitOpenUntil = Date.now() +
      replicaBackoffMs(classifyReplicaError(message), heartbeatFailures);
    if (lastHeartbeatErrorLogged !== message) {
      lastHeartbeatErrorLogged = message;
      console.warn("[REPLICA] heartbeat aura_replica_status falhou; backoff aplicado:", message);
    }
  }
}

export interface ReplicaSyncSummary {
  ran: boolean;
  decisions: Partial<Record<ReplicaProvider, SnapshotDecision>>;
}

export async function runReplicaSync(
  opts: { manual?: boolean } = {},
): Promise<ReplicaSyncSummary | undefined> {
  // MODO LOCAL nunca publica snapshot (23/12/2026): o finalize apaga do
  // Neon/Supabase toda linha fora do snapshot — aparelho com cache velho
  // apagaria linha que outra frente acabou de gravar. Sync do aparelho é
  // bidirecional via aura_durable_rows (durability.ts); snapshot é só da
  // frente canônica/contingência (Render), que já puxa o durável a cada
  // ciclo antes de fotografar.
  if (isLocalMode()) return;
  if (running || !tryAcquireMaintenanceLock("replica-sync")) {
    console.warn("[REPLICA] ciclo adiado: lock ocupado");
    if (!retryScheduled) {
      retryScheduled = true;
      const timer = setTimeout(() => {
        retryScheduled = false;
        void runReplicaSync(opts);
      }, 60000);
      timer.unref?.();
    }
    return { ran: false, decisions: {} };
  }
  running = true;
  participating = new Set();
  let heartbeatWritten = false;
  const decisions: Partial<Record<ReplicaProvider, SnapshotDecision>> = {};
  try {
    await seedFromHeartbeat();
    const configured: Record<ReplicaProvider, boolean> = {
      supabase: Boolean(supabaseKey),
      neon: Boolean(neonPool),
    };
    // Sem provedor configurado ou todos em circuit-breaker: nem plano
    // local se monta; só o heartbeat (configured=false inclusive).
    const anyEligible = (["supabase", "neon"] as ReplicaProvider[]).some((provider) =>
      configured[provider] &&
      (providers[provider].circuitOpenUntil === null ||
        Date.now() >= providers[provider].circuitOpenUntil!));
    if (!anyEligible) {
      for (const provider of ["supabase", "neon"] as ReplicaProvider[]) {
        decisions[provider] = decideProviderSnapshot({
          now: Date.now(), manual: Boolean(opts.manual), configured: configured[provider],
          generation: 0, hash: "", syncedGeneration: null, syncedHash: null,
          lastSuccessAt: providers[provider].lastSuccessAt,
          circuitOpenUntil: providers[provider].circuitOpenUntil,
        });
        providers[provider].pending = decisions[provider]!.reason === "circuit-open";
        if (!configured[provider]) providers[provider].lastError = null;
      }
      persistState();
      await writeSupabaseHeartbeat();
      heartbeatWritten = true;
      return { ran: false, decisions };
    }

    const plan = getSnapshotPlan();
    const generation = currentDurableGeneration();
    const hash = planFingerprint(plan);
    const now = Date.now();
    for (const provider of ["supabase", "neon"] as ReplicaProvider[]) {
      const state = providers[provider];
      const decision = decideProviderSnapshot({
        now,
        manual: Boolean(opts.manual),
        configured: configured[provider],
        generation,
        hash,
        syncedGeneration: state.syncedGeneration,
        syncedHash: state.syncedHash,
        lastSuccessAt: state.lastSuccessAt,
        circuitOpenUntil: state.circuitOpenUntil,
      });
      decisions[provider] = decision;
      if (decision.run) {
        participating.add(provider);
        state.pending = true;
      } else if (decision.reason === "unchanged") {
        state.pending = false;
        // Snapshot já está na réplica nesta geração/hash: erro antigo de
        // tentativa anterior está aposentado, não pinta ERRO para sempre.
        if (state.lastError) {
          state.lastError = null;
          state.failures = 0;
          state.circuitOpenUntil = null;
        }
      } else if (decision.reason === "not-configured") {
        state.pending = false;
        state.lastError = null;
      } else {
        state.pending = true; // circuit-open com mudança esperando
      }
    }

    if (!participating.size) {
      persistState();
      await writeSupabaseHeartbeat();
      heartbeatWritten = true;
      console.log("[REPLICA] snapshot pulado (sem mudança/circuito):", {
        supabase: decisions.supabase?.reason,
        neon: decisions.neon?.reason,
        generation,
      });
      return { ran: false, decisions };
    }

    const rowCount = plan.reduce((sum, table) => sum + table.rowCount, 0);
    const syncId = randomUUID();
    lastSnapshotAt = Date.now();
    persistState({ rowCount, tableCount: plan.length });
    await writeSupabaseHeartbeat(); // running=true p/ quem participa

    const failed = new Set<ReplicaProvider>();
    if (participating.has("neon")) {
      try {
        await prepareNeonReplica();
      } catch (error: any) {
        failed.add("neon");
        recordProviderFailure("neon", error);
      }
    }

    // Um lote limitado por vez (memória) e só p/ provedor participante
    // ainda íntegro: erro aborta aquele provedor na hora, o outro segue.
    await forEachSnapshotBatch(plan, async (batch) => {
      if (participating.has("supabase") && !failed.has("supabase")) {
        try {
          await publishSupabaseBatch(batch, syncId);
        } catch (error: any) {
          failed.add("supabase");
          recordProviderFailure("supabase", error);
        }
      }
      if (participating.has("neon") && !failed.has("neon")) {
        try {
          await publishNeonBatch(batch, syncId);
        } catch (error: any) {
          failed.add("neon");
          recordProviderFailure("neon", error);
        }
      }
    });

    // Finalize (apaga obsoletos) só de snapshot completo sem erro.
    for (const provider of [...participating]) {
      if (failed.has(provider)) continue;
      try {
        if (provider === "supabase") await finalizeSupabase(syncId);
        else await finalizeNeon(syncId);
        const state = providers[provider];
        state.lastSuccessAt = Date.now();
        state.lastError = null;
        state.failures = 0;
        state.circuitOpenUntil = null;
        state.syncedGeneration = generation;
        state.syncedHash = hash;
        state.rowCount = rowCount;
        state.tableCount = plan.length;
        state.pending = false;
        markSynced(provider, state.lastSuccessAt);
      } catch (error: any) {
        failed.add(provider);
        recordProviderFailure(provider, error);
      }
    }
    persistState({ rowCount, tableCount: plan.length });
    console.log("[REPLICA] Snapshot SQLite processado em lotes:", {
      rowCount,
      tableCount: plan.length,
      syncId,
      generation,
      supabase: decisions.supabase?.reason,
      neon: decisions.neon?.reason,
      failed: [...failed],
    });
    return { ran: true, decisions };
  } catch (error: any) {
    // Erro local do ciclo (plano/SQLite) não derruba o scheduler nem vira
    // erro de provedor: loga sanitizado e o heartbeat segue honesto.
    console.warn("[REPLICA] ciclo de verificação falhou:", formatProviderError(error));
    try { persistState(); } catch { /* estado em memória segue */ }
    return { ran: false, decisions };
  } finally {
    running = false;
    participating = new Set();
    releaseMaintenanceLock("replica-sync");
    // Heartbeat final com running=false/erro/sucesso do ciclo.
    if (!heartbeatWritten) void writeSupabaseHeartbeat();
  }
}

let schedulerStarted = false;
export function startReplicaSyncScheduler() {
  if (schedulerStarted) return;
  schedulerStarted = true;
  // Aparelho não publica snapshot nem heartbeat: display lê sob demanda.
  if (isLocalMode()) return;
  // Heartbeat cedo (prova de vida/configuração p/ o aparelho), snapshot
  // só depois do checkpoint Drive do boot (nada pesado logo após ready).
  const heartbeatInitial = setTimeout(() => { void writeSupabaseHeartbeat(); }, 15_000);
  heartbeatInitial.unref?.();
  const heartbeatTimer = setInterval(() => { void writeSupabaseHeartbeat(); }, heartbeatIntervalMs);
  heartbeatTimer.unref?.();
  const initialTimer = setTimeout(() => { void runReplicaSync(); }, 180_000);
  initialTimer.unref?.();
  const timer = setInterval(() => { void runReplicaSync(); }, intervalMs);
  timer.unref?.();
}

function neonLocalDisplay(now: number): ReplicaProviderDisplay {
  const durability = getDurabilityStatus();
  return neonDisplayFromDurability({
    now,
    configured: durability.durableNeonConfigured,
    pending: durability.durablePending,
    running: durability.durableSyncCycleRunning,
    lastSyncAt: Math.max(durability.durableLastPullAt ?? 0, durability.durableLastWriteAt ?? 0) || null,
    lastError: durability.durableLastError,
  });
}

function canonicalDisplay(provider: ReplicaProvider, now: number): ReplicaProviderDisplay {
  const state = providers[provider];
  return canonicalProviderDisplay({
    now,
    provider,
    configured: provider === "supabase" ? Boolean(supabaseKey) : Boolean(neonPool),
    running: running && participating.has(provider),
    pending: state.pending,
    lastSuccessAt: state.lastSuccessAt,
    lastError: state.lastError,
    circuitOpenUntil: state.circuitOpenUntil,
    rowCount: state.rowCount,
    tableCount: state.tableCount,
  });
}

// Leitura do heartbeat no aparelho com cache curto/single-flight: o
// status é consultado a cada 30s e Neon em cota não pode virar martelo.
let heartbeatCache: { at: number; heartbeat: ReplicaHeartbeat | null; readError: string | null } | null = null;
let heartbeatReadInFlight: Promise<void> | null = null;
async function supabaseLocalDisplay(now: number): Promise<ReplicaProviderDisplay> {
  if (!neonPool) {
    return supabaseDisplayFromHeartbeat({
      now,
      heartbeat: null,
      readError: "Neon não configurado neste aparelho; sem canal para ler o heartbeat do servidor.",
      freshMs: heartbeatFreshMs,
    });
  }
  if (!heartbeatCache || now - heartbeatCache.at >= 30_000) {
    if (!heartbeatReadInFlight) {
      heartbeatReadInFlight = (async () => {
        try {
          const heartbeat = await readReplicaHeartbeat(neonPool, "supabase");
          heartbeatCache = { at: Date.now(), heartbeat, readError: null };
        } catch (error: any) {
          heartbeatCache = { at: Date.now(), heartbeat: null, readError: formatProviderError(error) };
        } finally {
          heartbeatReadInFlight = null;
        }
      })();
    }
    await heartbeatReadInFlight;
  }
  return supabaseDisplayFromHeartbeat({
    now,
    heartbeat: heartbeatCache?.heartbeat ?? null,
    readError: heartbeatCache?.readError ?? null,
    freshMs: heartbeatFreshMs,
  });
}

function assembleStatus(supabase: ReplicaProviderDisplay, neon: ReplicaProviderDisplay) {
  const now = Date.now();
  const age = (display: ReplicaProviderDisplay) =>
    display.lastSuccessAt === null ? null : Math.max(0, now - display.lastSuccessAt);
  const staleStates = new Set(["ERRO", "DESATUALIZADO", "SERVIDOR SEM CONTATO", "SINCRONIZANDO", "AGUARDANDO"]);
  return {
    intervalMs,
    heartbeatIntervalMs,
    heartbeatFreshMs,
    localMode: isLocalMode(),
    supabase,
    neon,
    // Campos legados derivados do display honesto (não do env local).
    supabaseConfigured: supabase.configured,
    neonConfigured: neon.configured,
    queuedSnapshotAt: lastSnapshotAt,
    supabaseSyncedAt: supabase.lastSuccessAt,
    neonSyncedAt: neon.lastSuccessAt,
    lastSnapshotAt,
    lastSupabaseSuccessAt: supabase.lastSuccessAt,
    lastNeonSuccessAt: neon.lastSuccessAt,
    lastSupabaseError: supabase.lastError,
    lastNeonError: neon.lastError,
    pendingSupabase: supabase.pending,
    pendingNeon: neon.pending,
    running,
    supabaseAgeMs: age(supabase),
    neonAgeMs: age(neon),
    stale: staleStates.has(supabase.state) || staleStates.has(neon.state),
  };
}

/** Status de display autoritativo: local lê heartbeat (Supabase) +
 *  durability (Neon); canônica lê o próprio estado. */
export async function getReplicaDisplayStatus() {
  const now = Date.now();
  if (isLocalMode()) {
    return assembleStatus(await supabaseLocalDisplay(now), neonLocalDisplay(now));
  }
  return assembleStatus(canonicalDisplay("supabase", now), canonicalDisplay("neon", now));
}

/** Status síncrono legado (sem leitura de heartbeat): no modo local o
 *  Supabase é desconhecido (null), nunca "não configurado" pelo env. */
export function getReplicaSyncStatus() {
  const now = Date.now();
  if (isLocalMode()) {
    const unknown: ReplicaProviderDisplay = {
      provider: "supabase",
      state: "SERVIDOR SEM CONTATO",
      ok: false,
      configured: null,
      running: false,
      pending: false,
      lastSuccessAt: null,
      lastError: null,
      updatedAt: null,
      source: "none",
      detail: "Use getReplicaDisplayStatus(): Supabase local vem do heartbeat no Neon.",
      circuitOpenUntil: null,
      rowCount: null,
      tableCount: null,
    };
    return assembleStatus(unknown, neonLocalDisplay(now));
  }
  return assembleStatus(canonicalDisplay("supabase", now), canonicalDisplay("neon", now));
}
