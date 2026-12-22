// Prova 22/12/2026 (ordem Victor): backup Drive só consome com
// informação nova. Parado, sem escrita pendente, nenhum export do banco
// inteiro — nem por idade do checkpoint, nem a cada boot/wake.
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { shouldExportBackup } from "../server/backup-trigger.js";
import { computeDbStatus } from "../server/dbStatusLogic.js";

const HOUR = 60 * 60_000;
const NOW = Date.now();

// Parado com checkpoint confirmado (mesmo velho): NÃO exporta.
assert.equal(shouldExportBackup({ pendingWrites: 0, confirmedAt: NOW - 26 * HOUR }), false,
  "checkpoint velho sem escrita nova não exporta");
assert.equal(shouldExportBackup({ pendingWrites: 0, confirmedAt: NOW - 5 * 60_000 }), false,
  "boot/wake sem escrita nova não exporta");
// Informação nova: exporta.
assert.equal(shouldExportBackup({ pendingWrites: 1, confirmedAt: NOW - 5 * 60_000 }), true,
  "escrita durável pendente exporta");
// Nenhum checkpoint ainda: primeiro backup exporta.
assert.equal(shouldExportBackup({ pendingWrites: 0, confirmedAt: null }), true,
  "sem checkpoint nenhum, primeiro backup exporta");

// Bolinha: parado íntegro segue online mesmo com checkpoint velho.
const base = {
  now: NOW, driveAvailable: true, localConfirmedAt: NOW - 26 * HOUR,
  driveConfirmedAt: null, restoredAt: NOW - 26 * HOUR,
  schedulerStartedAt: NOW - 2 * HOUR, error: null,
};
let st = computeDbStatus({ ...base, durableCheckpointPending: false });
assert.equal(st.idleHealthy, true, "parado sem pendência é saudável");
assert.equal(st.online, true, "parado íntegro não amarela por idade");
st = computeDbStatus({ ...base, durableCheckpointPending: true });
assert.equal(st.idleHealthy, false, "com escrita pendente não é idle");
assert.equal(st.online, false, "escrita pendente sem export em andamento não finge online");

// Scheduler não tem mais gatilho por idade/boot com checkpoint restaurado.
const backup = readFileSync("server/googleDriveBackup.ts", "utf8");
assert(!backup.includes("CHECKPOINT_MAX_AGE_MS"), "sem re-export por idade do checkpoint");
assert(backup.includes("shouldExportBackup({ pendingWrites"), "tick decide pelo gatilho de mudança");
assert(backup.includes("restoredCheckpointAt === null"), "boot só exporta sem checkpoint nenhum");
const routes = readFileSync("server/routes.ts", "utf8");
assert(routes.includes("durableCheckpointPending: driveBackup.durableCheckpointPending"),
  "status informa pendência real à bolinha");

console.log("verify-backup-so-com-mudanca: OK — parado consome zero, escrita nova exporta");
