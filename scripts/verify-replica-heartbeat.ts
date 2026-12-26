// Prova 25/12/2026 (correção Supabase/Neon): badge local não mede env,
// heartbeat aura_replica_status é a verdade do Supabase no aparelho,
// Neon local vem da durability e snapshot total só com geração/hash
// mudados, manual ou diário — com circuit-breaker de cota/timeout.
// Simulado: pool fake em memória + modo local em cache temporário.
// Nenhum segredo/dado real é tocado (env de provedor apagado no processo).
import assert from "node:assert";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  canonicalProviderDisplay,
  classifyReplicaError,
  decideProviderSnapshot,
  neonDisplayFromDurability,
  replicaBackoffMs,
  sanitizeReplicaError,
  supabaseDisplayFromHeartbeat,
  type ReplicaHeartbeat,
} from "../server/replicaStatusLogic.js";
import {
  readReplicaHeartbeat,
  writeReplicaHeartbeat,
  type ReplicaPoolLike,
} from "../server/replicaHeartbeat.js";

const NOW = 1_767_000_000_000;
const FRESH = 15 * 60_000;
const hb = (patch: Partial<ReplicaHeartbeat>): ReplicaHeartbeat => ({
  provider: "supabase",
  configured: true,
  running: false,
  lastSuccessAt: NOW - 60_000,
  lastError: null,
  generation: 7,
  snapshotHash: "abc",
  rowCount: 123456,
  tableCount: 71,
  updatedAt: NOW - 60_000,
  ...patch,
});

// ── Sanitização/classificação/backoff ────────────────────────────────────
const dirty = sanitizeReplicaError(
  "falhou postgres://user:pass@host/db Bearer abc123 sb_secret_xyz apikey=zzz eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig",
)!;
assert(!dirty.includes("pass@") && !dirty.includes("abc123") && !dirty.includes("sb_secret_xyz")
  && !dirty.includes("zzz") && !dirty.includes("eyJ"), "segredo nunca vaza no erro: " + dirty);
assert.equal(classifyReplicaError("Supabase replica RPC HTTP 429: quota exceeded"), "quota");
assert.equal(classifyReplicaError("53300: too many connections"), "quota");
assert.equal(classifyReplicaError("TimeoutError: The operation was aborted due to timeout"), "timeout");
assert.equal(classifyReplicaError("57014: canceling statement due to statement timeout"), "timeout");
assert.equal(classifyReplicaError("HTTP 500: internal"), "other");
assert.equal(replicaBackoffMs("quota", 1), 30 * 60_000);
assert.equal(replicaBackoffMs("quota", 2), 60 * 60_000);
assert.equal(replicaBackoffMs("quota", 99), 6 * 60 * 60_000, "teto do backoff de cota");
assert.equal(replicaBackoffMs("timeout", 1), 15 * 60_000);
assert.equal(replicaBackoffMs("other", 99), 60 * 60_000, "teto do backoff comum");

// ── Gate do snapshot: sem mudança não publica ────────────────────────────
const gate = {
  now: NOW, manual: false, configured: true, generation: 7, hash: "abc",
  syncedGeneration: 7, syncedHash: "abc", lastSuccessAt: NOW - 60_000,
  circuitOpenUntil: null,
};
assert.deepEqual(decideProviderSnapshot(gate), { run: false, reason: "unchanged", retryAt: null },
  "periódico cego acabou: geração/hash iguais pulam");
assert.equal(decideProviderSnapshot({ ...gate, generation: 8 }).reason, "changed");
assert.equal(decideProviderSnapshot({ ...gate, hash: "def" }).reason, "changed");
assert.equal(decideProviderSnapshot({ ...gate, syncedGeneration: null }).reason, "changed",
  "primeiro snapshot roda");
assert.equal(decideProviderSnapshot({ ...gate, manual: true }).reason, "manual");
assert.equal(decideProviderSnapshot({ ...gate, lastSuccessAt: NOW - 25 * 3600_000 }).reason, "daily");
assert.equal(decideProviderSnapshot({ ...gate, configured: false }).reason, "not-configured");
const circuit = decideProviderSnapshot({ ...gate, manual: true, generation: 9, circuitOpenUntil: NOW + 60_000 });
assert.equal(circuit.run, false, "circuit-breaker segura até manual (cota)");
assert.equal(circuit.reason, "circuit-open");
assert.equal(circuit.retryAt, NOW + 60_000);

// ── Display Supabase local via heartbeat ─────────────────────────────────
let d = supabaseDisplayFromHeartbeat({ now: NOW, heartbeat: null, freshMs: FRESH });
assert.equal(d.state, "SERVIDOR SEM CONTATO");
assert.equal(d.configured, null, "sem contato nunca afirma não configurado");
d = supabaseDisplayFromHeartbeat({ now: NOW, heartbeat: hb({ configured: false, updatedAt: NOW - FRESH - 1 }), freshMs: FRESH });
assert.equal(d.state, "DESATUALIZADO", "heartbeat velho não afirma NÃO CONFIGURADO");
d = supabaseDisplayFromHeartbeat({ now: NOW, heartbeat: hb({ configured: false, lastSuccessAt: null }), freshMs: FRESH });
assert.equal(d.state, "NÃO CONFIGURADO", "só heartbeat fresco configured=false afirma");
d = supabaseDisplayFromHeartbeat({ now: NOW, heartbeat: hb({ running: true, lastError: "HTTP 429 quota" }), freshMs: FRESH });
assert.equal(d.state, "ERRO", "erro tem precedência sobre sincronizando");
d = supabaseDisplayFromHeartbeat({ now: NOW, heartbeat: hb({ running: true }), freshMs: FRESH });
assert.equal(d.state, "SINCRONIZANDO");
d = supabaseDisplayFromHeartbeat({ now: NOW, heartbeat: hb({}), freshMs: FRESH });
assert.equal(d.state, "SINCRONIZADO");
assert.equal(d.ok, true);
assert.equal(d.rowCount, 123456, "contagem de linhas vem do heartbeat");
assert.equal(d.tableCount, 71, "contagem de tabelas vem do heartbeat");
d = supabaseDisplayFromHeartbeat({ now: NOW, heartbeat: hb({ lastSuccessAt: null }), freshMs: FRESH });
assert.equal(d.state, "AGUARDANDO");

// ── Display Neon local via durability ────────────────────────────────────
let n = neonDisplayFromDurability({ now: NOW, configured: false, pending: 0, running: false, lastSyncAt: null, lastError: null });
assert.equal(n.state, "NÃO CONFIGURADO");
n = neonDisplayFromDurability({ now: NOW, configured: true, pending: 3, running: false, lastSyncAt: NOW - 1000, lastError: "rede caiu" });
assert.equal(n.state, "ERRO", "erro da durability tem precedência sobre pendência");
n = neonDisplayFromDurability({ now: NOW, configured: true, pending: 3, running: false, lastSyncAt: NOW - 1000, lastError: null });
assert.equal(n.state, "SINCRONIZANDO");
n = neonDisplayFromDurability({ now: NOW, configured: true, pending: 0, running: false, lastSyncAt: NOW - 1000, lastError: null });
assert.equal(n.state, "SINCRONIZADO");
n = neonDisplayFromDurability({ now: NOW, configured: true, pending: 0, running: false, lastSyncAt: null, lastError: null });
assert.equal(n.state, "AGUARDANDO");

// ── Display canônico ─────────────────────────────────────────────────────
const c = canonicalProviderDisplay({
  now: NOW, provider: "supabase", configured: false, running: false, pending: false,
  lastSuccessAt: null, lastError: null, circuitOpenUntil: null,
});
assert.equal(c.state, "NÃO CONFIGURADO", "na canônica o env é a verdade");

// ── Heartbeat no Neon simulado (pool fake, sem dado real) ────────────────
class FakePool implements ReplicaPoolLike {
  row: any = null;
  async query(text: string, params: unknown[] = []) {
    if (text.includes("CREATE TABLE") || text.includes("ALTER TABLE")) return { rows: [] };
    if (text.includes("INSERT INTO public.aura_replica_status")) {
      const [provider, configured, running, lastSuccess, lastError, generation, snapshotHash, rowCount, tableCount] = params as any[];
      const prev = this.row;
      this.row = {
        provider, configured, running,
        // emula o upsert: last_success/generation/hash nunca zeram
        last_success: lastSuccess ?? prev?.last_success ?? null,
        last_error: lastError,
        generation: generation ?? prev?.generation ?? null,
        snapshot_hash: snapshotHash ?? prev?.snapshot_hash ?? null,
        row_count: rowCount ?? prev?.row_count ?? null,
        table_count: tableCount ?? prev?.table_count ?? null,
        updated_at: new Date(NOW),
      };
      return { rows: [] };
    }
    if (text.includes("SELECT") && text.includes("aura_replica_status")) {
      return { rows: this.row ? [this.row] : [] };
    }
    throw new Error("query inesperada no fake: " + text.slice(0, 60));
  }
}
const pool = new FakePool();
assert.equal(await readReplicaHeartbeat(pool, "supabase"), null, "sem linha = sem contato");
// Inclusive sem chave: canônica grava configured=false.
await writeReplicaHeartbeat(pool, {
  provider: "supabase", configured: false, running: false,
  lastSuccessAt: null, lastError: null, generation: null, snapshotHash: null, rowCount: null, tableCount: null,
});
let read = await readReplicaHeartbeat(pool, "supabase");
assert.equal(read?.configured, false);
assert.equal(
  supabaseDisplayFromHeartbeat({ now: NOW, heartbeat: read, freshMs: FRESH }).state,
  "NÃO CONFIGURADO",
);
// Sucesso grava; escrita posterior sem memória não zera last success.
await writeReplicaHeartbeat(pool, {
  provider: "supabase", configured: true, running: false,
  lastSuccessAt: NOW - 5000, lastError: null, generation: 7, snapshotHash: "abc", rowCount: 123456, tableCount: 71,
});
await writeReplicaHeartbeat(pool, {
  provider: "supabase", configured: true, running: true,
  lastSuccessAt: null, lastError: "HTTP 429 quota Bearer segredo", generation: null, snapshotHash: null, rowCount: null, tableCount: null,
});
read = await readReplicaHeartbeat(pool, "supabase");
assert.equal(read?.lastSuccessAt, NOW - 5000, "last success nunca zerado");
assert.equal(read?.generation, 7);
assert.equal(read?.snapshotHash, "abc");
assert.equal(read?.rowCount, 123456, "row_count nunca zerado por escrita sem memória");
assert.equal(read?.tableCount, 71);
assert(!String(read?.lastError).includes("segredo"), "last_error sanitizado na gravação");
assert.equal(
  supabaseDisplayFromHeartbeat({ now: NOW, heartbeat: read, freshMs: FRESH }).state,
  "ERRO",
);

// ── Integração modo local simulada (cache temporário, sem provedor) ─────
process.env.AURA_LOCAL_MODE = "true";
process.env.AURA_LOCAL_BOOTSTRAP_EMPTY = "true";
process.env.AURA_CACHE_PATH = path.join(mkdtempSync(path.join(tmpdir(), "aura-replica-")), "cache.db");
for (const key of [
  "DATABASE_URL", "SUPABASE_SECRET_KEY", "SUPABASE_SERVICE_ROLE_KEY",
  "SUPABASE_PUBLISHABLE_KEY", "GOOGLE_DRIVE_CLIENT_ID",
  "GOOGLE_DRIVE_REFRESH_TOKEN", "GOOGLE_DRIVE_BACKUP_FOLDER_ID",
]) delete process.env[key];
const replica = await import("../server/replicaSync.js");
const status = await replica.getReplicaDisplayStatus();
assert.equal(status.localMode, true);
assert.equal(status.supabase.state, "SERVIDOR SEM CONTATO",
  "aparelho sem chave/Neon não afirma NÃO CONFIGURADO do Supabase");
assert.equal(status.supabaseConfigured, null);
assert.equal(status.pendingSupabase, false, "pending eterno do aparelho acabou");
assert.equal(status.neon.state, "NÃO CONFIGURADO", "Neon local vem da durability/env do aparelho");
assert.equal(status.pendingNeon, false);
assert.equal(await replica.runReplicaSync(), undefined, "local nunca publica snapshot");
assert.equal(await replica.runReplicaSync({ manual: true }), undefined, "nem manual no aparelho");
const legacy = replica.getReplicaSyncStatus();
assert.equal(legacy.supabaseConfigured, null);
assert.equal(legacy.pendingSupabase, false);

console.log("verify-replica-heartbeat: OK (heartbeat, display honesto, gate geração/hash/manual/diário, circuit-breaker, local simulado)");
process.exit(0);
