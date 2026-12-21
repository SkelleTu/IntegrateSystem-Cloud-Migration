import fs from "fs";
import { createHash } from "node:crypto";
import path from "path";
import { localSqlite, lastRestoredDriveCheckpointAt, tryAcquireMaintenanceLock, releaseMaintenanceLock, isMaintenanceLocked } from "./db";
import { assertDurableCheckpointWriter } from "./durability.js";

const DEFAULT_BACKUP_DIR = "G:\\Meu Drive\\Aura System - Backups\\Banco de Dados\\sqlite";
const BACKUP_DIR = process.env.AURA_GOOGLE_DRIVE_BACKUP_DIR || (process.platform === "win32" ? DEFAULT_BACKUP_DIR : "");
// v2 = fencing contra escritor legado (split-brain Nataly 20/12/2026):
// instância antiga sem este código segue gravando sqlite-backup.db, que o
// restore novo só usa como fallback inicial; o canônico vivo é o v2.
const BACKUP_FILENAME = "sqlite-backup-v2.db";
const RETRY_UNAVAILABLE_MS = 60 * 1000;
const BACKUP_INTERVAL_MS = 5 * 60 * 1000;
const DAILY_ARCHIVE_LIMIT = 30;

const driveConfig = {
  clientId: process.env.GOOGLE_DRIVE_CLIENT_ID?.trim() || "",
  clientSecret: process.env.GOOGLE_DRIVE_CLIENT_SECRET?.trim() || "",
  refreshToken: process.env.GOOGLE_DRIVE_REFRESH_TOKEN?.trim() || "",
  folderId: process.env.GOOGLE_DRIVE_BACKUP_FOLDER_ID?.trim() || "",
};

let timer: ReturnType<typeof setInterval> | null = null;
let nextBackupNotBefore = 0;
let running = false;
let lastSuccessfulBackupAt: number | null = null;
let lastAttemptAt: number | null = null;
let lastErrorMessage: string | null = null;
let lastDriveFileId: string | null = null;
let lastDriveFileModifiedTime: string | null = null;
let lastDriveFileSize: string | null = null;
let driveWasUnavailable = false;
// AUDITORIA 18/12 durabilidade: sql.js vive em RAM e persistLocalSqlite() e
// no-op em producao; sem isto caixa/venda/platform_state so chegavam ao Drive
// no checkpoint de 5min e deploy/restart nesse intervalo fazia rollback.
let durableWriteGeneration = 0;
let checkpointedGeneration = 0;
let lastDurableWriteAt: number | null = null;
let lastDurableWriteReason: string | null = null;
let durableCheckpointTimer: ReturnType<typeof setTimeout> | null = null;
let durableCheckpointInFlight: Promise<string | null> | null = null;
export function requestDurableCheckpoint(reason = "write"): void {
  durableWriteGeneration++;
  lastDurableWriteAt = Date.now();
  lastDurableWriteReason = reason;
  if (durableCheckpointTimer) clearTimeout(durableCheckpointTimer);
  // Coalesce rajadas (venda = varias escritas) sem esperar os 5min do scheduler.
  durableCheckpointTimer = setTimeout(() => { void flushDurableCheckpoint(); }, 1500);
}
export async function flushDurableCheckpoint(): Promise<string | null> {
  if (durableCheckpointTimer) { clearTimeout(durableCheckpointTimer); durableCheckpointTimer = null; }
  if (durableCheckpointInFlight) {
    await durableCheckpointInFlight.catch(() => null);
    if (checkpointedGeneration >= durableWriteGeneration) return null;
  }
  const generationAtStart = durableWriteGeneration;
  durableCheckpointInFlight = backupSqliteToGoogleDrive();
  try {
    const id = await durableCheckpointInFlight;
    if (id) checkpointedGeneration = Math.max(checkpointedGeneration, generationAtStart);
    return id;
  } finally {
    durableCheckpointInFlight = null;
    // Escrita durante o export nao estava no snapshot: checkpoint de novo ja.
    if (durableWriteGeneration > generationAtStart) requestDurableCheckpoint("write-during-checkpoint"); // falha sem escrita nova: retry so pelo scheduler 60s
  }
}
let lastDailyArchiveDate: string | null = null;
let lastDailyArchiveAt: number | null = null;
let dailyArchiveCount = 0;

export type GoogleDriveBackupStatus = {
  available: boolean;
  configured: boolean;
  folderConfigured: boolean;
  lastSuccessfulBackupAt: number | null;
  lastErrorMessage: string | null;
  lastDriveFileId: string | null;
  lastDriveFileModifiedTime: string | null;
  lastDriveFileSize: string | null;
  dailyArchiveCount: number;
  dailyArchiveLimit: number;
  lastDailyArchiveDate: string | null;
  lastDailyArchiveAt: number | null;
  dailyArchives: Array<{id:string;name:string;modifiedTime?:string;size?:string}>;
  durableWriteGeneration: number;
  checkpointedGeneration: number;
  durableCheckpointPending: boolean;
  lastDurableWriteAt: number | null;
  lastDurableWriteReason: string | null;
};

function configured() {
  return Boolean(driveConfig.clientId && driveConfig.refreshToken && driveConfig.folderId);
}

async function accessToken(): Promise<string> {
  if (!driveConfig.clientId || !driveConfig.refreshToken) {
    throw new Error("Credenciais OAuth do Google Drive não configuradas no ambiente de produção.");
  }

  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: driveConfig.clientId,
      ...(driveConfig.clientSecret ? { client_secret: driveConfig.clientSecret } : {}),
      refresh_token: driveConfig.refreshToken,
      grant_type: "refresh_token",
    }),
  });

  const body: any = await response.json().catch(() => ({}));
  if (!response.ok || !body.access_token) {
    throw new Error(`OAuth Google Drive rejeitado (${response.status}).`);
  }
  return String(body.access_token);
}

async function driveRequest(urlPath: string, init: RequestInit, token: string) {
  const response = await fetch(`https://www.googleapis.com/drive/v3${urlPath}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init.headers || {}),
    },
  });

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`Google Drive HTTP ${response.status}: ${text.slice(0, 500)}`);
  }

  return response;
}

function dateKeySP(date = new Date()): string {
  const p = new Intl.DateTimeFormat("en-CA", {timeZone:"America/Sao_Paulo",year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(date).reduce<Record<string,string>>((a,x)=>{if(x.type!=="literal")a[x.type]=x.value;return a;},{});
  return p.year+"-"+p.month+"-"+p.day;
}
function archiveDateKey(name: string): string | null {
  const iso = /^sqlite-v2-(\d{4})-(\d{2})-(\d{2})\.db$/.exec(name);
  if (iso) return iso[1] + "-" + iso[2] + "-" + iso[3];
  const br = /^sqlite-v2-(\d{2})-(\d{2})-(\d{4})\.db$/.exec(name);
  if (br) return br[3] + "-" + br[2] + "-" + br[1];
  return null;
}
function archiveNameForDate(key: string): string {
  const [year, month, day] = key.split("-");
  return "sqlite-v2-" + day + "-" + month + "-" + year + ".db";
}
async function renameDriveFile(fileId: string, name: string, token: string) {
  await driveRequest("/files/" + encodeURIComponent(fileId) + "?fields=id,name", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  }, token);
}
async function listDailyArchives(token: string) {
  const q = "'" + driveConfig.folderId + "' in parents and name contains 'sqlite-' and trashed = false";
  const r = await driveRequest("/files?q="+encodeURIComponent(q)+"&pageSize=1000&fields=files(id,name,size,md5Checksum,modifiedTime)",{},token);
  const b:any = await r.json();
  return ((b.files||[]) as Array<{id:string;name:string;size?:string;md5Checksum?:string;modifiedTime?:string}>)
    .filter(f=>archiveDateKey(f.name) !== null)
    .sort((a,b)=>(archiveDateKey(b.name) || "").localeCompare(archiveDateKey(a.name) || "") || String(b.modifiedTime || "").localeCompare(String(a.modifiedTime || "")));
}
async function createDriveFile(name: string, token: string): Promise<string> {
  const r = await driveRequest("/files?fields=id", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, parents: [driveConfig.folderId], mimeType: "application/x-sqlite3" }),
  }, token);
  const b: any = await r.json();
  if (!b.id) throw new Error("Google Drive não criou arquivo " + name);
  return String(b.id);
}
async function saveDailyArchive(canonicalId: string, expectedSize: number, expectedMd5: string, token: string, key: string) {
  // Diario por copia server-side do canonico ja verificado (20/12/2026):
  // re-upload de ~177MiB do mesmo buffer derrubava/reiniciava a instancia
  // no meio (canonico 01:48 e 02:07 ok, diario v2 ficou 0 bytes e o
  // processo reiniciou as 02:08). files.copy nao move bytes pelo processo.
  const name = archiveNameForDate(key);
  const files = await listDailyArchives(token);
  const matches = files.filter(f => archiveDateKey(f.name) === key);
  const current = matches.find(f => f.name === name && Number(f.size) === expectedSize && String(f.md5Checksum || "").toLowerCase() === expectedMd5);
  if (current) return current;
  const r = await driveRequest("/files/" + encodeURIComponent(canonicalId) + "/copy?fields=id,name,size,md5Checksum,modifiedTime", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, parents: [driveConfig.folderId] }),
  }, token);
  const copied: any = await r.json();
  if (!copied?.id || Number(copied.size) !== expectedSize || String(copied.md5Checksum || "").toLowerCase() !== expectedMd5) {
    throw new Error("Google Drive nao confirmou a copia diaria " + name + " (size/md5 divergentes do canonico).");
  }
  // So remove diario velho/zerado depois da copia verificada.
  for (const stale of matches.filter(f => f.id !== copied.id)) {
    await driveRequest("/files/" + encodeURIComponent(stale.id), { method: "DELETE" }, token);
  }
  return copied as {id:string;name:string;size?:string;modifiedTime?:string};
}
async function enforceDailyRetention(token: string) {
  const files = await listDailyArchives(token);
  const unique: Array<{id:string;name:string;size?:string;modifiedTime?:string}> = [];
  const seenDates = new Set<string>();
  for (const file of files) {
    const key = archiveDateKey(file.name);
    if (!key) continue;
    if (seenDates.has(key)) {
      await driveRequest("/files/" + encodeURIComponent(file.id), { method: "DELETE" }, token);
      continue;
    }
    seenDates.add(key);
    const canonicalName = archiveNameForDate(key);
    if (file.name !== canonicalName) {
      await renameDriveFile(file.id, canonicalName, token);
      file.name = canonicalName;
    }
    unique.push(file);
  }
  unique.sort((a,b)=>(archiveDateKey(b.name) || "").localeCompare(archiveDateKey(a.name) || ""));
  for (const file of unique.slice(DAILY_ARCHIVE_LIMIT)) {
    await driveRequest("/files/" + encodeURIComponent(file.id), { method: "DELETE" }, token);
    console.log("[GOOGLE DRIVE RETENTION] Arquivo diário removido: " + file.name);
  }
  dailyArchiveCount = Math.min(unique.length, DAILY_ARCHIVE_LIMIT);
}

async function verifyUploadedSqlite(fileId: string, expected: Buffer, token: string, label: string) {
  // Drive exposes a server-computed MD5 for binary files. Compare metadata instead
  // of downloading the full database a second time into Node memory.
  const response = await driveRequest(
    "/files/" + encodeURIComponent(fileId) + "?fields=id,name,size,md5Checksum",
    {},
    token,
  );
  if (!response.ok) throw new Error(label + " não pôde ser consultado para validação (HTTP " + response.status + ").");
  const metadata: any = await response.json();
  const expectedHash = createHash("md5").update(expected).digest("hex");
  if (Number(metadata.size) !== expected.byteLength || String(metadata.md5Checksum || "").toLowerCase() !== expectedHash) {
    throw new Error(label + " foi enviado, mas a validação MD5 do Google Drive não corresponde ao conteúdo local.");
  }
  if (expected.subarray(0, 16).toString("binary") !== "SQLite format 3\u0000") {
    throw new Error(label + " não contém uma assinatura SQLite válida.");
  }
}

async function uploadSqliteBackup(buffer: Buffer, token: string) {
  if (!driveConfig.folderId) throw new Error("GOOGLE_DRIVE_BACKUP_FOLDER_ID não configurado.");

  const query = `'${driveConfig.folderId.replace(/'/g, "\\'")}' in parents and name = '${BACKUP_FILENAME}' and trashed = false`;
  const listResponse = await driveRequest(
    `/files?q=${encodeURIComponent(query)}&pageSize=10&fields=files(id,name,size,modifiedTime)`,
    {},
    token,
  );
  const files = ((await listResponse.json()) as any).files || [];

  if (files[0]?.id) {
    const response = await fetch(
      `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(files[0].id)}?uploadType=media&fields=id,name,size,modifiedTime`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/octet-stream",
          "Content-Length": String(buffer.byteLength),
        },
        body: buffer as unknown as BodyInit,
      },
    );
    if (!response.ok) {
      throw new Error(`Google Drive upload HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`);
    }
    return await response.json() as { id: string; name: string; size?: string };
  }

  const createdId = await createDriveFile(BACKUP_FILENAME, token);
  const response = await fetch(
    `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(createdId)}?uploadType=media&fields=id,name,size,modifiedTime`,
    {
      method: "PATCH",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/octet-stream",
        "Content-Length": String(buffer.byteLength),
      },
      body: buffer as unknown as BodyInit,
    },
  );
  if (!response.ok) {
    throw new Error(`Google Drive upload HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`);
  }
  return await response.json() as { id: string; name: string; size?: string };
}

export function getGoogleDriveBackupStatus(): GoogleDriveBackupStatus {
  return {
    available: configured(),
    configured: Boolean(driveConfig.clientId && driveConfig.refreshToken),
    folderConfigured: Boolean(driveConfig.folderId),
    lastSuccessfulBackupAt,
    lastErrorMessage,
    lastDriveFileId,
    lastDriveFileModifiedTime,
    lastDriveFileSize,
    dailyArchiveCount,
    dailyArchiveLimit: DAILY_ARCHIVE_LIMIT,
    lastDailyArchiveDate,
    lastDailyArchiveAt,
    dailyArchives: [],
    durableWriteGeneration,
    checkpointedGeneration,
    durableCheckpointPending: checkpointedGeneration < durableWriteGeneration,
    lastDurableWriteAt,
    lastDurableWriteReason,
  };
}

export async function getGoogleDriveBackupStatusDetailed(): Promise<GoogleDriveBackupStatus> {
  const status = getGoogleDriveBackupStatus();
  if (!configured()) return status;
  try {
    const archives = await listDailyArchives(await accessToken());
    dailyArchiveCount = archives.length;
    status.dailyArchiveCount = archives.length;
    status.dailyArchives = archives.slice(0, DAILY_ARCHIVE_LIMIT);
  } catch (error: any) { lastErrorMessage = error?.message || String(error); }
  return status;
}

export async function backupSqliteToGoogleDrive(): Promise<string | null> {
  if (!tryAcquireMaintenanceLock("google-drive-backup")) return null;
  lastAttemptAt = Date.now();

  try {
    if (!configured()) {
      lastErrorMessage = "Google Drive OAuth ou pasta de backup não configurados em produção.";
      return null;
    }

    await assertDurableCheckpointWriter();
    const rssMiB = Math.round(process.memoryUsage().rss / 1048576);
    if (rssMiB > 1400) {
      lastErrorMessage = `Export adiado: rss=${rssMiB}MiB acima do teto seguro de 1400MiB (limite 2Gi).`;
      console.warn("[GOOGLE DRIVE BACKUP] " + lastErrorMessage);
      return null;
    }
    try { localSqlite.exec("PRAGMA shrink_memory"); } catch {}
    const token = await accessToken();
    console.log(`[GOOGLE DRIVE BACKUP] Exportando SQLite; rss=${rssMiB}MiB uptime=${Math.floor(process.uptime())}s`);
    const exportedBytes = localSqlite.export();
    const exported = Buffer.from(exportedBytes.buffer as ArrayBuffer, exportedBytes.byteOffset, exportedBytes.byteLength);
    if (exported.byteLength < 100) throw new Error("SQLite exportado está vazio ou inválido.");
    // Nunca subir banco vazio por cima do checkpoint com dados (14/12/2026:
    // instância vazia fez backup, virou o mais novo e zerou as telas).
    let bizRows = 0;
    for (const t of ["sales","products","transactions","financial_transactions","inventory","batches","inventory_batches","customers"]) {
      try { const r = localSqlite.exec(`SELECT count(*) FROM "${t}"`); bizRows += Number(r[0]?.values?.[0]?.[0] || 0); } catch {}
    }
    if (bizRows === 0) throw new Error("Backup recusado: banco local sem registros de negócio; checkpoint do Drive preservado.");

    await assertDurableCheckpointWriter(); // fencing de novo: export demorou
    const uploaded = await uploadSqliteBackup(exported, token);
    if (!uploaded?.id || Number(uploaded.size || exported.byteLength) <= 0) {
      throw new Error("Google Drive não confirmou o arquivo SQLite.");
    }
    await verifyUploadedSqlite(uploaded.id, exported, token, BACKUP_FILENAME);

    const today = dateKeySP();
    if (lastDailyArchiveDate !== today) {
      const daily = await saveDailyArchive(uploaded.id, exported.byteLength, createHash("md5").update(exported).digest("hex"), token, today);
      if (!daily?.id || Number(daily.size || exported.byteLength) <= 0) throw new Error("Google Drive não confirmou o arquivo diário SQLite.");
      await enforceDailyRetention(token);
      lastDailyArchiveDate = today;
      lastDailyArchiveAt = Date.now();
      console.log("[GOOGLE DRIVE ARCHIVE] Arquivo diário " + daily.name + " atualizado.");
    }

    const metadata = await driveRequest(
      `/files/${encodeURIComponent(uploaded.id)}?fields=id,name,size,modifiedTime,parents`,
      {},
      token,
    );
    const meta: any = await metadata.json();
    lastDriveFileId = String(meta.id || uploaded.id);
    lastDriveFileModifiedTime = meta.modifiedTime ? String(meta.modifiedTime) : null;
    lastDriveFileSize = meta.size ? String(meta.size) : String(exported.byteLength);

    lastSuccessfulBackupAt = Date.now();
    lastErrorMessage = null;
    driveWasUnavailable = false;
    console.log(`[GOOGLE DRIVE BACKUP] SQLite sincronizado em ${BACKUP_FILENAME} (${exported.byteLength} bytes).`);
    return uploaded.id;
  } catch (error: any) {
    driveWasUnavailable = true;
    lastErrorMessage = error?.message || String(error);
    console.warn("[GOOGLE DRIVE BACKUP] Falha na sincronização:", lastErrorMessage);
    return null;
  } finally {
    releaseMaintenanceLock("google-drive-backup");
  }
}

export function startGoogleDriveBackupScheduler() {
  if (timer || process.env.VERCEL) return;

  // A restart restores the canonical Drive checkpoint before this scheduler starts.
  // Re-exporting the same 50+ MiB database immediately on every boot caused avoidable
  // memory spikes during Cloud Run rolling deployments. Reuse a fresh restored checkpoint
  // and only export immediately when no checkpoint exists or it is older than the
  // normal backup interval.
  const restoredCheckpointAt = lastRestoredDriveCheckpointAt;
  const restoredCheckpointAge = restoredCheckpointAt == null
    ? Number.POSITIVE_INFINITY
    : Math.max(0, Date.now() - restoredCheckpointAt);
  if (restoredCheckpointAt != null) {
    lastSuccessfulBackupAt = restoredCheckpointAt;
  }
  if (restoredCheckpointAge >= BACKUP_INTERVAL_MS) {
    // Correção 12/12/2026: nunca exportar o SQLite (50+ MiB) logo após o
    // ready. Medido em produção: a instância ficava pronta aos ~10s de
    // uptime e morria segundos depois, em ciclo de ~13s — o export+upload
    // imediato no boot (checkpoint velho porque o Drive estava
    // indisponível) é o pico de memória que derrubava o processo.
    // Primeira tentativa só após 120s de processo estável (21/12/2026:
    // 300s deixava a bolinha amarela pós-hibernação; 120s + graça de boot
    // de ~7min no /api/db/status cobre sem exportar no pico do boot).
    nextBackupNotBefore = Date.now() + 120_000;
    console.log("[GOOGLE DRIVE BACKUP] Checkpoint antigo; primeira exportação agendada para daqui a 120s (nunca no boot).");
    const firstTimer = setTimeout(() => {
      if (running || isMaintenanceLocked()) return;
      running = true;
      void backupSqliteToGoogleDrive().finally(() => { running = false; });
    }, 120_000);
    firstTimer.unref?.();
  } else {
    console.log(
      `[GOOGLE DRIVE BACKUP] Checkpoint restaurado há ${Math.round(restoredCheckpointAge / 1000)}s; exportação imediata dispensada.`
    );
  }

  timer = setInterval(() => {
    if (running || isMaintenanceLocked()) return;
    if (checkpointedGeneration < durableWriteGeneration) { if (!durableCheckpointInFlight) void flushDurableCheckpoint(); return; } // retry no tick de 5s
    if (Date.now() < nextBackupNotBefore) return;

    const now = Date.now();
    const retryDelay = driveWasUnavailable ? RETRY_UNAVAILABLE_MS : BACKUP_INTERVAL_MS;
    const referenceTime = driveWasUnavailable ? lastAttemptAt : lastSuccessfulBackupAt;

    if (!referenceTime || now - referenceTime >= retryDelay) {
      running = true;
      void backupSqliteToGoogleDrive().finally(() => {
        running = false;
      });
    }
  }, 5000);

  timer.unref?.();
}

export function getGoogleDriveBackupConfig() {
  return {
    filename: BACKUP_FILENAME,
    intervalMs: BACKUP_INTERVAL_MS,
    retryUnavailableMs: RETRY_UNAVAILABLE_MS,
    drive: {
      clientIdConfigured: Boolean(driveConfig.clientId),
      clientSecretConfigured: Boolean(driveConfig.clientSecret),
      refreshTokenConfigured: Boolean(driveConfig.refreshToken),
      folderIdConfigured: Boolean(driveConfig.folderId),
    },
  };
}

// Kept for compatibility with older callers.
export function persistLocalBackupCopy() {
  if (!BACKUP_DIR) return null;
  try {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const target = path.join(BACKUP_DIR, BACKUP_FILENAME);
    fs.writeFileSync(target, Buffer.from(localSqlite.export()));
    return target;
  } catch (error: any) {
    lastErrorMessage = error?.message || String(error);
    return null;
  }
}
