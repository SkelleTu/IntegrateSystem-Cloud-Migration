// Prova estática: status subordinada + fencing checkpoint (split-brain Nataly).
import { readFileSync } from "node:fs";
import assert from "node:assert";

const routes = readFileSync("server/routes.ts", "utf8");
assert(routes.includes('(m === "GET" && (p === "/api/db/status" || p === "/api/google-drive/status"))'),
  "GET status mínimo self-service");
assert(!routes.includes('(m === "POST" && (p === "/api/db/status"'), "status não libera escrita");
// Regra definitiva 21/12/2026: lógica pura compartilhada (dbStatusLogic).
assert(routes.includes('status: computed.online ? "online" : "unstable"')
  && routes.includes("computeDbStatus({"),
  "subordinada vê online/unstable real (fresco, saudável ou graça), não offline falso");
const subBlock = routes.slice(routes.indexOf("if (!fullStatus)"), routes.indexOf("if (!fullStatus)") + 700);
// errorStage (enum da etapa) é estado operacional intencional; o que não
// pode vazar é o objeto/mensagem do erro nem metadado administrativo.
for (const leak of ["replicas", "durableWriteGeneration", "fileId", "lastError:", "lastError?.message", "lastError.message"])
  assert(!subBlock.includes(leak), `status subordinada não vaza ${leak}`);
assert(routes.includes('p.startsWith("/api/database") || p.startsWith("/api/db")'),
  "admin/backup seguem master-only fora do GET exato");

const app = readFileSync("server/app.ts", "utf8");
assert(app.includes("aura_account_controls(user_id INTEGER PRIMARY KEY"), "controls antes do merge");
assert(app.indexOf("aura_account_controls(user_id") < app.indexOf("await restoreDurableMerge()"),
  "schema de contas antes do merge Neon");
assert(app.includes('available: status.available'), "drive status sanitizado subordinada");
const driveStart = app.indexOf("if (!fullStatus) {", app.indexOf("/api/google-drive/status"));
const driveSub = app.slice(driveStart, app.indexOf("timestamp: Date.now(),", driveStart));
for (const leak of ["lastDriveFileId", "dailyArchives", "replicas"])
  assert(!driveSub.includes(leak), `drive subordinada não vaza ${leak}`);

const dur = readFileSync("server/durability.ts", "utf8");
assert(dur.includes("export async function assertDurableCheckpointWriter"), "fencing checkpoint exportado");
assert(dur.includes("WHERE id=1 AND epoch=$1 AND writer_revision=$2"), "fencing epoch+revisão");
assert(dur.includes("Checkpoint recusado por fencing"), "escritor velho recusado");

const drive = readFileSync("server/googleDriveBackup.ts", "utf8");
assert(drive.includes('const BACKUP_FILENAME = "sqlite-backup-v2.db"'), "canônico v2");
assert.equal((drive.match(/await assertDurableCheckpointWriter\(\)/g) || []).length, 2,
  "fencing antes de exportar e antes de subir");
assert(drive.includes('"sqlite-v2-" + day'), "diário v2");
assert(drive.includes('"/copy?fields=id,name,size,md5Checksum,modifiedTime"'),
  "diário v2 por cópia server-side do canônico (sem re-upload de 177MiB)");
assert(!drive.includes("Google Drive archive HTTP"), "diário não re-sobe buffer");
assert(drive.includes("saveDailyArchive(uploaded.id,"), "diário copia do canônico verificado");

const db = readFileSync("server/db.ts", "utf8");
assert(db.includes("isV2Checkpoint"), "restore reconhece v2");
assert(db.includes("Number(isV2Checkpoint(b.name)) - Number(isV2Checkpoint(a.name))"),
  "v2 vence legado mais novo de instância velha");
console.log("verify-nataly-status-fencing: OK (status mínimo + fencing v2/epoch)");
