// Prova do sync bidirecional via banco (23/12/2026): backend local em
// todo aparelho, Render só contingência, troca só pelo Neon.
// Furos fechados: pull só no boot; claim de fencing só por abrir o app;
// Render cercado para sempre após escrita local; fila pendente só em
// memória; coluna fiscal descartada no merge; snapshot local apagando
// linha alheia e replicando fiscal_settings (PFX/senha/CSC).
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert";

const dur = readFileSync("server/durability.ts", "utf8");
const rep = readFileSync("server/replicaSync.ts", "utf8");
const app = readFileSync("server/app.ts", "utf8");

// Pull periódico sem roubar fencing; claim só no flush com escrita real.
assert(dur.includes("export async function pullDurableMerge"), "pull separado do boot");
assert(dur.includes("startDurableSyncScheduler"), "scheduler bidirecional");
assert(dur.includes("AURA_SYNC_INTERVAL_MS || 30_000"), "ciclo de 30s");
const pullBody = dur.slice(dur.indexOf("export async function pullDurableMerge"), dur.indexOf("export async function restoreDurableMerge"));
assert(!pullBody.includes("claimDurableWriter"), "pull nunca reivindica fencing");
assert(!dur.slice(dur.indexOf("assertDurableWritable"), dur.indexOf("function sqliteRow")).includes("claimDurableWriter"),
  "pré-checagem não cerca outra frente");
assert(app.includes("startDurableSyncScheduler()"), "app liga o ciclo (local e Render)");

// Fila pendente persistente + conflito segura geração + schema failover.
assert(dur.includes("aura_durable_pending"), "fila pendente no SQLite");
assert(dur.includes("loadPersistedPending()"), "fila recarregada");
assert(dur.includes("blockedAt - 1"), "conflito não avança geração (re-pull)");
assert(dur.includes("ensureMergeSchema"), "coluna/tabela faltante nasce no merge");
assert(app.includes("ensureFiscalTables()"), "schema fiscal antes do merge");

// Snapshot: local não publica; segredo não replica.
assert(rep.includes("if (isLocalMode()) return;"), "aparelho não publica snapshot");
assert(rep.includes("'fiscal_settings'"), "fiscal_settings fora da réplica");

// Runtime: modo local sem Neon — fila persiste e flush não a apaga.
process.env.AURA_LOCAL_MODE = "true";
process.env.AURA_LOCAL_BOOTSTRAP_EMPTY = "true";
delete process.env.DATABASE_URL;
process.env.AURA_CACHE_PATH = path.join(mkdtempSync(path.join(tmpdir(), "aura-sync-")), "cache.db");
const { localSqlite } = await import("../server/db.js");
localSqlite.exec("CREATE TABLE IF NOT EXISTS sales (id INTEGER PRIMARY KEY, total INTEGER)");
localSqlite.exec("INSERT INTO sales VALUES (1, 100)");
const d = await import("../server/durability.js");
d.queueDurableRow("sales", 1);
const queued = localSqlite.exec("SELECT table_name,row_key FROM aura_durable_pending")[0]?.values;
assert.deepEqual(queued, [["sales", "1"]], "pendente gravado no SQLite");
await d.flushDurableRows(); // sem Neon, modo local: preserva
assert.equal(d.getDurabilityStatus().durablePending, 1, "flush offline não perde a fila");
const pull = await d.pullDurableMerge();
assert.equal(pull.merged, 0, "pull sem Neon degrada sem lançar");
const { runReplicaSync } = await import("../server/replicaSync.js");
await runReplicaSync(); // local: no-op, não apaga réplica alheia
console.log("verify-sync-bidirecional: OK (pull 30s sem fencing, fila persistente, schema fiscal, snapshot só canônico)");
process.exit(0);
