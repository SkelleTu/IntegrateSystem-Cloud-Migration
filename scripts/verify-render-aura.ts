/**
 * Regressão 22/12/2026 — Aura no Render Free:
 * 1) MCP/OAuth: env antiga (integrated-system-1c86.onrender.com ou
 *    run.app desativado) é ignorada; URL canônica vem da plataforma
 *    (RENDER_EXTERNAL_URL), mesmo antes de corrigir o dashboard.
 * 2) Backup: guarda de memória com limite real de 512MiB (antes o teto
 *    era 1400MiB e o export de ~179MiB derrubava o processo).
 */
import assert from "node:assert/strict";
import {
  canonicalPublicUrl,
  isStaleAuraUrl,
  mcpIssuerUrl,
  mcpResourceUrl,
  resolveAuraUrl,
} from "../server/cloud-run-url.js";
import { readFileSync } from "node:fs";
import { writerRevision } from "../server/writer-revision.js";
import {
  backupMemoryDecision,
  durableCheckpointDelayMs,
  firstExportDelayMs,
  memoryLimitMb,
} from "../server/backup-memory.js";

const CURRENT = "https://integratesystem-cloud-migration.onrender.com";
const OLD_RENDER = "https://integrated-system-1c86.onrender.com";
const OLD_CLOUD =
  "https://integratesystem-cloud-migration-2209374970.southamerica-east1.run.app";

// Render injeta RENDER_EXTERNAL_URL: é a verdade, env antiga perde.
const renderEnv = {
  RENDER: "true",
  RENDER_EXTERNAL_URL: CURRENT,
  AURA_MCP_RESOURCE_URL: OLD_RENDER,
  MCP_OAUTH_ISSUER: OLD_RENDER,
};
assert.equal(canonicalPublicUrl(renderEnv), CURRENT);
assert.equal(mcpResourceUrl(renderEnv), CURRENT);
assert.equal(mcpIssuerUrl(renderEnv), CURRENT);
assert.equal(resolveAuraUrl(OLD_CLOUD, renderEnv), CURRENT);
assert.equal(resolveAuraUrl("", renderEnv), CURRENT);
assert.equal(resolveAuraUrl(undefined, renderEnv), CURRENT);
assert.equal(isStaleAuraUrl(OLD_RENDER, renderEnv), true);
assert.equal(isStaleAuraUrl(OLD_CLOUD, renderEnv), true);
assert.equal(isStaleAuraUrl(CURRENT, renderEnv), false);

// Domínio próprio válido continua tendo precedência.
assert.equal(
  resolveAuraUrl("https://aura.exemplo.com.br", renderEnv),
  "https://aura.exemplo.com.br",
);
// Env já corrigida para o host atual é respeitada.
assert.equal(resolveAuraUrl(CURRENT + "/", renderEnv), CURRENT);

// Sem RENDER_EXTERNAL_URL, mas no Render: host atual conhecido.
assert.equal(canonicalPublicUrl({ RENDER_SERVICE_ID: "srv-x" }), CURRENT);
assert.equal(
  mcpIssuerUrl({ RENDER: "true", MCP_OAUTH_ISSUER: OLD_RENDER }),
  CURRENT,
);

// Cloud Run continua funcionando se um dia voltar: Render antigo perde.
const cloudEnv = { K_SERVICE: "integratesystem-cloud-migration" };
assert.equal(canonicalPublicUrl(cloudEnv), OLD_CLOUD);
assert.equal(resolveAuraUrl(OLD_RENDER, cloudEnv), OLD_CLOUD);

// Memória: limite por plataforma + override explícito.
assert.equal(memoryLimitMb(renderEnv), 512);
assert.equal(memoryLimitMb(cloudEnv), 2048);
assert.equal(memoryLimitMb({}), null);
assert.equal(memoryLimitMb({ AURA_MEMORY_LIMIT_MB: "768" }), 768);

// Caso real 22/12: RSS 287MiB + export 179MiB cabe (streaming, sem 2ª
// cópia); RSS alto adia em vez de derrubar o processo.
assert.equal(
  backupMemoryDecision({ rssMb: 287, exportMb: 179, limitMb: 512 }).allow,
  true,
);
const deferred = backupMemoryDecision({
  rssMb: 340,
  exportMb: 179,
  limitMb: 512,
});
assert.equal(deferred.allow, false);
assert.match(deferred.reason, /512MiB/);
// Sem limite conhecido: comportamento antigo preservado.
assert.equal(
  backupMemoryDecision({ rssMb: 1500, exportMb: 179, limitMb: null }).allow,
  false,
);
assert.equal(
  backupMemoryDecision({ rssMb: 800, exportMb: 179, limitMb: 2048 }).allow,
  true,
);

// Agrupamento/atraso maiores só no Free.
assert.equal(durableCheckpointDelayMs(renderEnv), 30_000);
assert.equal(durableCheckpointDelayMs(cloudEnv), 1_500);
assert.equal(firstExportDelayMs(renderEnv), 300_000);
assert.equal(firstExportDelayMs(cloudEnv), 120_000);

// Fencing: instancia Render nova nunca e a mesma revisao escritora.
assert.notEqual(
  writerRevision({ RENDER_GIT_COMMIT: "abc", RENDER_INSTANCE_ID: "i1" }, null),
  writerRevision({ RENDER_GIT_COMMIT: "abc", RENDER_INSTANCE_ID: "i2" }, null),
);
assert.equal(writerRevision({ K_REVISION: "rev-1" }, null), "rev-1");
assert.equal(writerRevision({}, "tablet-1"), "local-tablet-1");
assert.equal(writerRevision({}, null), "local");

// npm start passa pelo start.mjs (heap 256MiB + --expose-gc no Render);
// direto no dist/index.js a guarda de memoria do PR #116 nao valia.
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
assert.equal(pkg.scripts.start, "node scripts/start.mjs");

// GC antes de medir o RSS da guarda e copia do export solta antes do GC.
const backup = readFileSync("server/googleDriveBackup.ts", "utf8");
assert(
  backup.indexOf("gc?.()") < backup.indexOf("const rssMiB"),
  "GC antes da medicao de RSS do checkpoint",
);
assert(backup.includes("exportedBytes = null;"), "copia do export solta antes do GC");
const db = readFileSync("server/db.ts", "utf8");
assert(db.includes("neonOperational = true;"), "Neon verificado liga neonOperational");

console.log("verify-render-aura: OK");
