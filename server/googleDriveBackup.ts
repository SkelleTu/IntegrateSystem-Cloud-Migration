import fs from "fs";
import { createHash } from "node:crypto";
import os from "os";
import path from "path";
import {
  backupMemoryDecision,
  durableCheckpointDelayMs,
  firstExportDelayMs,
  memoryLimitMb,
} from "./backup-memory.js";
import { shouldExportBackup } from "./backup-trigger.js";
import { localSqlite, lastRestoredDriveCheckpointAt, tryAcquireMaintenanceLock, releaseMaintenanceLock, isMaintenanceLocked } from "./db";
import { assertDurableCheckpointWriter } from "./durability.js";
import { isLocalMode, markLocalCacheSynced, getLocalBootSource, readLocalCacheMeta, auraTmpDir } from "./local-mode.js";
import { antiClobberDecision } from "./backup-anti-clobber.js";
import { isCurrentBackupError, type BackupErrorInfo } from "./dbStatusLogic.js";

const DEFAULT_BACKUP_DIR = "G:\\Meu Drive\\Aura System - Backups\\Banco de Dados\\sqlite";
const BACKUP_DIR = process.env.AURA_GOOGLE_DRIVE_BACKUP_DIR || (process.platform === "win32" ? DEFAULT_BACKUP_DIR : "");
// v2 = fencing contra escritor legado (split-brain Nataly 20/12/2026):
// instância antiga sem este código segue gravando sqlite-backup.db, que o
// restore novo só usa como fallback inicial; o canônico vivo é o v2.
const BACKUP_FILENAME = "sqlite-backup-v2.db";
const RETRY_UNAVAILABLE_MS = 60 * 1000;
const BACKUP_INTERVAL_MS = 5 * 60 * 1000;
// 22/12/2026 (ordem Victor): sem escrita nova, NUNCA re-exportar o banco
// inteiro por idade do checkpoint. Parado = consumo zero; só troca
// informação quando há escrita durável pendente (backup-trigger.ts).
const DAILY_ARCHIVE_LIMIT = 30;

const driveConfig = {
  clientId: process.env.GOOGLE_DRIVE_CLIENT_ID?.trim() || "",
  clientSecret: process.env.GOOGLE_DRIVE_CLIENT_SECRET?.trim() || "",
  refreshToken: process.env.GOOGLE_DRIVE_REFRESH_TOKEN?.trim() || "",
  folderId: process.env.GOOGLE_DRIVE_BACKUP_FOLDER_ID?.trim() || "",
};

let timer: ReturnType<typeof setInterval> | null = null;
let firstExportTimer: ReturnType<typeof setTimeout> | null = null;
let nextBackupNotBefore = 0;
let running = false;
let lastSuccessfulBackupAt: number | null = null;
let lastAttemptAt: number | null = null;
// Erro COM timestamp/estágio (21/12/2026): erro sem relógio envenenava a
// bolinha para sempre — só limpava em export completo na mesma instância.
// Canônico, diário e listagem têm erros separados: listagem/diário nunca
// envenenam o canônico, e sucesso posterior aposenta qualquer um deles.
let lastError: BackupErrorInfo | null = null;
let dailyError: BackupErrorInfo | null = null;
let listingError: BackupErrorInfo | null = null;
// Adiamento (RSS/lock) NÃO é erro: é deferred, com retry curto.
let lastDeferred: { reason: string; at: number } | null = null;
// Cooldown do adiamento: sem ele o tick de 5s com escrita pendente
// chamava o backup (fencing Neon + token) sem parar enquanto adiado.
let deferredUntil = 0;
// Checkpoint confirmado aprendido do metadado do Drive (outra instância
// escreveu o canônico): sem isto a servidora em split-brain mostrava
// idade local velha e amarelo falso.
let driveConfirmedAt: number | null = null;
let driveMetadataCacheAt = 0;
let driveMetadataInFlight: Promise<number | null> | null = null;
const DRIVE_METADATA_CACHE_MS = 45_000;
// Relógio da graça de boot: quando o scheduler (re)iniciou (ready/wake),
// não o nascimento do processo.
let schedulerStartedAt: number | null = null;
let schedulerEverStarted = false;
let exportInFlight: Promise<string | null> | null = null;
// Gate de hibernação registrado por hibernation.ts (sem import circular).
let hibernatingProbe: (() => boolean) | null = null;
let schedulerWasPaused = false;
export function setBackupSchedulerGate(probe: () => boolean) { hibernatingProbe = probe; }
function isHibernatingNow(): boolean { try { return Boolean(hibernatingProbe?.()); } catch { return false; } }
export function isBackupExportInFlight(): boolean { return exportInFlight !== null; }
export async function waitForBackupExportIdle(timeoutMs = 180_000): Promise<boolean> {
  if (!exportInFlight) return true;
  const done = await Promise.race([
    exportInFlight.then(() => true, () => true),
    new Promise<boolean>((r) => setTimeout(() => r(false), timeoutMs)),
  ]);
  return done && exportInFlight === null;
}
function recordError(stage: string, error: any) {
  lastError = { message: error?.message || String(error), at: Date.now(), stage };
}
function confirmedAtLocal(): number | null {
  const c = [lastSuccessfulBackupAt, driveConfirmedAt].filter(
    (v): v is number => typeof v === "number" && Number.isFinite(v));
  return c.length ? Math.max(...c) : null;
}
let antiClobberBlocked = false;
let antiClobberReason: string | null = null;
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
  // No Render Free (512MiB) agrupa 30s: escrita critica ja esta duravel
  // no Neon; export de ~179MiB a cada venda e pico de memoria a toa.
  durableCheckpointTimer = setTimeout(() => { void flushDurableCheckpoint(); }, durableCheckpointDelayMs());
}
export async function flushDurableCheckpoint(): Promise<string | null> {
  if (durableCheckpointTimer) { clearTimeout(durableCheckpointTimer); durableCheckpointTimer = null; }
  // MODO LOCAL sem Drive: escrita já está no cache operacional (+ Neon via
  // flushDurableRows); checkpoint inexistente não é erro.
  if (isLocalMode() && !configured()) return null;
  // Hibernando: não exportar sem CPU (export preso sob throttling); a
  // pendência fica registrada e o wake retoma via scheduler.
  if (isHibernatingNow()) return null;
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
  /** Só o erro canônico VIGENTE (posterior ao último sucesso). */
  lastErrorMessage: string | null;
  lastError: BackupErrorInfo | null;
  lastErrorAt: number | null;
  lastErrorStage: string | null;
  errorCurrent: boolean;
  dailyError: BackupErrorInfo | null;
  listingError: BackupErrorInfo | null;
  deferred: { reason: string; at: number } | null;
  driveConfirmedAt: number | null;
  schedulerStartedAt: number | null;
  exportInFlight: boolean;
  lastAttemptAt: number | null;
  lastDriveFileId: string | null;
  lastDriveFileModifiedTime: string | null;
  lastDriveFileSize: string | null;
  dailyArchiveCount: number;
  dailyArchiveLimit: number;
  lastDailyArchiveDate: string | null;
  lastDailyArchiveAt: number | null;
  dailyArchives: Array<{id:string;name:string;modifiedTime?:string;size?:string}>;
  memoryLimitMb: number | null;
  deferredUntil: number | null;
  durableWriteGeneration: number;
  checkpointedGeneration: number;
  durableCheckpointPending: boolean;
  lastDurableWriteAt: number | null;
  lastDurableWriteReason: string | null;
  /** Guarda anti-clobber (23/12/2026): true = este aparelho NÃO pode
   *  subir checkpoint por cima do principal (subconjunto/sem linhagem). */
  antiClobberBlocked: boolean;
  antiClobberReason: string | null;
  /** Drive principal utilizável como fonte/checkpoint neste aparelho. */
  drivePrincipalAvailable: boolean;
};

function configured() {
  return Boolean(driveConfig.clientId && driveConfig.refreshToken && driveConfig.folderId);
}

async function accessToken(): Promise<string> {
  if (!driveConfig.clientId || !driveConfig.refreshToken) {
    throw new Error("Credenciais OAuth do Google Drive não configuradas no ambiente de produção.");
  }

  const response = await fetch("https://oauth2.googleapis.com/token", {
    signal: AbortSignal.timeout(10_000),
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
    // Só metadados passam por aqui (upload de mídia é outro fetch):
    // teto de 15s, nunca prender status/backup por minutos.
    signal: init.signal ?? AbortSignal.timeout(15_000),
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

async function verifyUploadedSqlite(
  fileId: string,
  expectedSize: number,
  expectedMd5: string,
  headerOk: boolean,
  token: string,
  label: string,
) {
  // Drive exposes a server-computed MD5 for binary files. Compare metadata instead
  // of downloading the full database a second time into Node memory.
  // MD5/tamanho/assinatura foram calculados em streaming na escrita do
  // arquivo temporario: nenhum Buffer do banco inteiro fica vivo aqui.
  const response = await driveRequest(
    "/files/" + encodeURIComponent(fileId) + "?fields=id,name,size,md5Checksum",
    {},
    token,
  );
  if (!response.ok) throw new Error(label + " não pôde ser consultado para validação (HTTP " + response.status + ").");
  const metadata: any = await response.json();
  if (Number(metadata.size) !== expectedSize || String(metadata.md5Checksum || "").toLowerCase() !== expectedMd5) {
    throw new Error(label + " foi enviado, mas a validação MD5 do Google Drive não corresponde ao conteúdo local.");
  }
  if (!headerOk) {
    throw new Error(label + " não contém uma assinatura SQLite válida.");
  }
}

type ExportedSqliteFile = {
  filePath: string;
  size: number;
  md5: string;
  headerOk: boolean;
};

/**
 * Exporta o SQLite para arquivo temporario em chunks de 8MiB (views do
 * Uint8Array, sem copia extra), calculando MD5 no caminho, e SOLTA a
 * copia do export antes do upload. Pico = RSS + 1 copia (o export em
 * si, inevitavel no sql.js); upload depois e streaming de disco.
 */
function exportSqliteToTempFile(): ExportedSqliteFile {
  let exportedBytes: Uint8Array | null = localSqlite.export();
  const size = exportedBytes!.byteLength;
  if (size < 100) {
    throw new Error("SQLite exportado está vazio ou inválido.");
  }
  const headerOk =
    Buffer.from(exportedBytes!.subarray(0, 16)).toString("binary") ===
    "SQLite format 3\u0000";
  const filePath = path.join(
    auraTmpDir(),
    "aura-backup-" + process.pid + "-" + Date.now() + ".db",
  );
  const hash = createHash("md5");
  const fd = fs.openSync(filePath, "w");
  try {
    const CHUNK = 8 * 1024 * 1024;
    for (let offset = 0; offset < size; offset += CHUNK) {
      const view = exportedBytes!.subarray(offset, Math.min(size, offset + CHUNK));
      hash.update(view);
      let written = 0;
      while (written < view.byteLength) {
        written += fs.writeSync(fd, view, written, view.byteLength - written);
      }
    }
    fs.fsyncSync(fd);
  } catch (error) {
    try { fs.unlinkSync(filePath); } catch {}
    throw error;
  } finally {
    fs.closeSync(fd);
    // Solta a referencia ANTES do GC: com exportedBytes vivo no escopo o
    // gc() nao coletava a copia de ~179MiB e ela seguia no RSS no upload.
    exportedBytes = null;
    try { (globalThis as any).gc?.(); } catch {}
  }
  return { filePath, size, md5: hash.digest("hex"), headerOk };
}

async function uploadSqliteBackup(filePath: string, size: number, token: string, opts: { intentionalFormat?: boolean } = {}) {
  if (!driveConfig.folderId) throw new Error("GOOGLE_DRIVE_BACKUP_FOLDER_ID não configurado.");

  const query = `'${driveConfig.folderId.replace(/'/g, "\\'")}' in parents and name = '${BACKUP_FILENAME}' and trashed = false`;
  const listResponse = await driveRequest(
    `/files?q=${encodeURIComponent(query)}&pageSize=10&fields=files(id,name,size,modifiedTime)`,
    {},
    token,
  );
  const files = ((await listResponse.json()) as any).files || [];
  // Última linha anti-clobber (23/12/2026): mesmo que um chamador pule a
  // guarda de linhagem, nunca PATCH por cima de canônico muito maior.
  const existingSize = Number(files[0]?.size || 0);
  // Formatação intencional do mestre (checkpoint nomeado já verificado +
  // linhagem provada antes de formatar): o canônico PRECISA encolher, senão
  // o boot restaura o pré-formatação e ressuscita o dado formatado.
  if (!opts.intentionalFormat && existingSize > 0 && size < existingSize * 0.5) {
    throw new Error(
      `anti-clobber: upload de ${size} bytes recusado; canônico no Drive tem ${existingSize} bytes (subconjunto não sobrescreve o principal).`);
  }
  const targetId = files[0]?.id
    ? String(files[0].id)
    : await createDriveFile(BACKUP_FILENAME, token);

  // Streaming de disco (duplex half): o corpo nunca vira Buffer inteiro
  // na RAM — era a segunda copia que derrubava o Render Free.
  const response = await fetch(
    `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(targetId)}?uploadType=media&fields=id,name,size,modifiedTime`,
    {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/octet-stream",
        "Content-Length": String(size),
      },
      body: fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 }) as unknown as BodyInit,
      // @ts-expect-error duplex e exigido pelo undici p/ body stream
      duplex: "half",
    },
  );
  if (!response.ok) {
    throw new Error(`Google Drive upload HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`);
  }
  return await response.json() as { id: string; name: string; size?: string };
}

export function getGoogleDriveBackupStatus(): GoogleDriveBackupStatus {
  const confirmed = confirmedAtLocal();
  const errorCurrent = isCurrentBackupError(lastError, confirmed);
  return {
    available: configured(),
    configured: Boolean(driveConfig.clientId && driveConfig.refreshToken),
    folderConfigured: Boolean(driveConfig.folderId),
    lastSuccessfulBackupAt: confirmed,
    lastErrorMessage: errorCurrent ? lastError!.message : null,
    lastError,
    lastErrorAt: lastError?.at ?? null,
    lastErrorStage: lastError?.stage ?? null,
    errorCurrent,
    dailyError,
    listingError,
    deferred: lastDeferred,
    driveConfirmedAt,
    schedulerStartedAt,
    exportInFlight: exportInFlight !== null,
    lastAttemptAt,
    lastDriveFileId,
    lastDriveFileModifiedTime,
    lastDriveFileSize,
    dailyArchiveCount,
    dailyArchiveLimit: DAILY_ARCHIVE_LIMIT,
    lastDailyArchiveDate,
    lastDailyArchiveAt,
    dailyArchives: [],
    memoryLimitMb: memoryLimitMb(),
    deferredUntil: deferredUntil || null,
    durableWriteGeneration,
    checkpointedGeneration,
    durableCheckpointPending: checkpointedGeneration < durableWriteGeneration,
    lastDurableWriteAt,
    lastDurableWriteReason,
    antiClobberBlocked,
    antiClobberReason,
    drivePrincipalAvailable: configured() && !antiClobberBlocked,
  };
}

// Status detalhado NUNCA espera a rede (logs PC 23/12: polling da
// barrinha levava 3,5–40s porque cada chamada listava os arquivos no
// Drive). Responde na hora com o estado local + última listagem
// conhecida e refresca a listagem em background, single-flight,
// no máximo a cada 25s. Erro de listagem não envenena o canônico.
let dailyArchivesCache: Awaited<ReturnType<typeof listDailyArchives>> = [];
let dailyArchivesCacheAt = 0;
let dailyArchivesInFlight: Promise<void> | null = null;
const DAILY_ARCHIVES_REFRESH_MS = 25_000;

function refreshDailyArchivesInBackground(): void {
  if (!configured() || dailyArchivesInFlight) return;
  if (Date.now() - dailyArchivesCacheAt < DAILY_ARCHIVES_REFRESH_MS) return;
  dailyArchivesCacheAt = Date.now();
  dailyArchivesInFlight = (async () => {
    try {
      const archives = await listDailyArchives(await accessToken());
      dailyArchivesCache = archives;
      dailyArchiveCount = archives.length;
      listingError = null; // sucesso da listagem limpa o erro DELA
    } catch (error: any) {
      listingError = { message: error?.message || String(error), at: Date.now(), stage: "list-daily" };
    } finally {
      dailyArchivesInFlight = null;
    }
  })();
}

export async function getGoogleDriveBackupStatusDetailed(): Promise<GoogleDriveBackupStatus> {
  refreshDailyArchivesInBackground();
  const status = getGoogleDriveBackupStatus();
  if (dailyArchivesCache.length) {
    status.dailyArchiveCount = dailyArchivesCache.length;
    status.dailyArchives = dailyArchivesCache.slice(0, DAILY_ARCHIVE_LIMIT);
  }
  return status;
}

// Metadado do canônico no Drive (cache 45s, single-flight): a servidora
// aprende checkpoint escrito por outra instância em vez de mostrar a
// idade local velha. Falha vira listingError, nunca erro canônico.
export async function refreshDriveCheckpointMetadata(): Promise<number | null> {
  if (!configured()) return driveConfirmedAt;
  if (Date.now() - driveMetadataCacheAt < DRIVE_METADATA_CACHE_MS) return driveConfirmedAt;
  if (driveMetadataInFlight) return driveMetadataInFlight;
  driveMetadataInFlight = (async () => {
    try {
      const token = await accessToken();
      const query = `'${driveConfig.folderId.replace(/'/g, "\\'")}' in parents and name = '${BACKUP_FILENAME}' and trashed = false`;
      const r = await driveRequest(
        `/files?q=${encodeURIComponent(query)}&pageSize=10&fields=files(id,name,size,modifiedTime)`,
        {}, token);
      const files = ((await r.json()) as any).files || [];
      const newest = files
        .map((f: any) => ({ f, at: Date.parse(String(f.modifiedTime || "")) }))
        .filter((x: any) => Number.isFinite(x.at))
        .sort((a: any, b: any) => b.at - a.at)[0];
      driveMetadataCacheAt = Date.now();
      listingError = null;
      if (newest) {
        driveConfirmedAt = newest.at;
        lastDriveFileId = String(newest.f.id || lastDriveFileId || "") || null;
        lastDriveFileModifiedTime = String(newest.f.modifiedTime);
        if (newest.f.size) lastDriveFileSize = String(newest.f.size);
      }
      return driveConfirmedAt;
    } catch (error: any) {
      driveMetadataCacheAt = Date.now();
      listingError = { message: error?.message || String(error), at: Date.now(), stage: "drive-metadata" };
      return driveConfirmedAt;
    } finally {
      driveMetadataInFlight = null;
    }
  })();
  return driveMetadataInFlight;
}

export function backupSqliteToGoogleDrive(
  options: { force?: boolean; intentionalFormatCheckpointId?: string } = {},
): Promise<string | null> {
  // Single-flight rastreável: quem hiberna/acorda sabe se há export ativo
  // e pode esperar/retomar em vez de deixar export preso sem CPU.
  if (exportInFlight) return exportInFlight;
  // Cooldown do adiamento (memoria/lock): tick de 5s nao martela fencing
  // nem token; force (rota manual do admin) reavalia a guarda na hora.
  if (!options.force && Date.now() < deferredUntil) return Promise.resolve(null);
  exportInFlight = runBackupSqliteToGoogleDrive(options.intentionalFormatCheckpointId).finally(() => { exportInFlight = null; });
  return exportInFlight;
}

function estimatedExportMb(): number {
  try {
    const pageCount = Number(localSqlite.exec("PRAGMA page_count")[0]?.values?.[0]?.[0] || 0);
    const pageSize = Number(localSqlite.exec("PRAGMA page_size")[0]?.values?.[0]?.[0] || 0);
    if (pageCount > 0 && pageSize > 0) return (pageCount * pageSize) / 1048576;
  } catch {}
  const known = Number(lastDriveFileSize || 0);
  return known > 0 ? known / 1048576 : 0;
}

async function runBackupSqliteToGoogleDrive(intentionalFormatCheckpointId?: string): Promise<string | null> {
  if (!tryAcquireMaintenanceLock("google-drive-backup")) {
    lastDeferred = { reason: "maintenance-lock", at: Date.now() };
    deferredUntil = Date.now() + 60_000;
    return null;
  }
  lastAttemptAt = Date.now();
  let stage = "config";
  let exportedFile: ExportedSqliteFile | null = null;

  try {
    if (!configured()) {
      recordError(stage, new Error("Google Drive OAuth ou pasta de backup não configurados em produção."));
      return null;
    }

    // Guarda de memoria ANTES de fencing/token/export (22/12/2026,
    // Render Free 512MiB): pico = RSS + copia do export. Adiar e
    // deferred (nao erro, nao amarela a bolinha), com cooldown de
    // 5min; escrita critica ja esta duravel no Neon.
    try { localSqlite.exec("PRAGMA shrink_memory"); } catch {}
    // GC ANTES de medir: RSS pos-restore inclui o Buffer ja solto do
    // checkpoint (~179MiB); sem coletar, a guarda projetava 463+179 e
    // adiava o checkpoint para sempre no Free (fome de checkpoint).
    try { (globalThis as any).gc?.(); } catch {}
    const rssMiB = Math.round(process.memoryUsage().rss / 1048576);
    const decision = backupMemoryDecision({
      rssMb: rssMiB,
      exportMb: estimatedExportMb(),
      limitMb: memoryLimitMb(),
    });
    if (!decision.allow) {
      lastDeferred = { reason: decision.reason, at: Date.now() };
      deferredUntil = Date.now() + 5 * 60_000;
      console.warn("[GOOGLE DRIVE BACKUP] Export adiado: " + decision.reason);
      return null;
    }
    // Nunca subir banco vazio por cima do checkpoint com dados (14/12/2026:
    // instancia vazia fez backup, virou o mais novo e zerou as telas).
    // Contagem ANTES do export: nao gastar o pico de memoria a toa.
    let bizRows = 0;
    for (const t of ["sales","products","transactions","financial_transactions","inventory","batches","inventory_batches","customers"]) {
      try { const r = localSqlite.exec(`SELECT count(*) FROM "${t}"`); bizRows += Number(r[0]?.values?.[0]?.[0] || 0); } catch {}
    }
    if (bizRows === 0 && !intentionalFormatCheckpointId) throw new Error("Backup recusado: banco local sem registros de negócio; checkpoint do Drive preservado.");

    // Guarda anti-clobber (Victor, 23/12/2026 12:28) ANTES de qualquer
    // claim de fencing ou upload: cache-subconjunto de aparelho local
    // (boot cache/cache-dirty/remote-merge sem linhagem do principal) ou
    // export <50% do canônico nunca sobe por cima do checkpoint de
    // ~180MB. Metadado do Drive é lido aqui (token de leitura não é
    // fencing); bloqueio é deferred honesto com status de contingência,
    // nunca erro canônico nem sucesso fingido.
    stage = "anti-clobber";
    await refreshDriveCheckpointMetadata().catch(() => null);
    const localBytes = Math.round(estimatedExportMb() * 1048576);
    const driveBytes = Number(lastDriveFileSize || 0) > 0 ? Number(lastDriveFileSize) : null;
    const guard = antiClobberDecision({
      localMode: isLocalMode(),
      bootSource: isLocalMode() ? getLocalBootSource() : null,
      localBytes,
      // Formatação intencional: encolhimento é o objetivo e o checkpoint
      // nomeado pré-formatação já está verificado no Drive; a linhagem do
      // aparelho continua exigida (cacheDriveCheckpointAt/bootSource).
      driveBytes: intentionalFormatCheckpointId ? localBytes : driveBytes,
      cacheDriveCheckpointAt: isLocalMode() ? readLocalCacheMeta().driveCheckpointAt : null,
    });
    antiClobberBlocked = !guard.allow;
    antiClobberReason = guard.allow ? null : guard.reason;
    if (!guard.allow) {
      lastDeferred = { reason: guard.reason, at: Date.now() };
      deferredUntil = Date.now() + 5 * 60_000;
      console.warn("[GOOGLE DRIVE BACKUP] Checkpoint recusado (anti-clobber): " + guard.reason);
      return null;
    }

    stage = "fencing";
    await assertDurableCheckpointWriter();
    stage = "token";
    const token = await accessToken();
    console.log(`[GOOGLE DRIVE BACKUP] Exportando SQLite; rss=${rssMiB}MiB export~${decision.exportMb}MiB limite=${decision.limitMb ?? "sem-limite"}MiB uptime=${Math.floor(process.uptime())}s`);
    stage = "export";
    exportedFile = exportSqliteToTempFile();

    stage = "fencing";
    await assertDurableCheckpointWriter(); // fencing de novo: export demorou
    stage = "upload";
    const uploaded = await uploadSqliteBackup(exportedFile.filePath, exportedFile.size, token, { intentionalFormat: Boolean(intentionalFormatCheckpointId) });
    if (!uploaded?.id || Number(uploaded.size || exportedFile.size) <= 0) {
      throw new Error("Google Drive não confirmou o arquivo SQLite.");
    }
    stage = "verify-md5";
    await verifyUploadedSqlite(uploaded.id, exportedFile.size, exportedFile.md5, exportedFile.headerOk, token, BACKUP_FILENAME);

    // Sucesso canônico registrado LOGO após o MD5, antes do diário
    // (21/12/2026): diário lento/falhando não pode segurar nem apagar a
    // confirmação do checkpoint principal.
    lastSuccessfulBackupAt = Date.now();
    driveConfirmedAt = lastSuccessfulBackupAt;
    // MODO LOCAL: checkpoint confirmado aposenta o dirty do cache
    // operacional (escrita offline sincronizada na fonte).
    markLocalCacheSynced(lastSuccessfulBackupAt);
    driveMetadataCacheAt = Date.now();
    lastDriveFileId = uploaded.id;
    lastDriveFileSize = String(exportedFile.size);
    lastDeferred = null;
    deferredUntil = 0;
    antiClobberBlocked = false;
    antiClobberReason = null;
    driveWasUnavailable = false;
    console.log(`[GOOGLE DRIVE BACKUP] SQLite sincronizado em ${BACKUP_FILENAME} (${exportedFile.size} bytes).`);

    const today = dateKeySP();
    if (intentionalFormatCheckpointId) {
      // Não tocar no arquivo diário: ele é o checkpoint do dia no estado
      // pré-formatação. O canônico já reflete o formatado; o diário de
      // amanhã nasce do estado novo.
      console.log("[GOOGLE DRIVE ARCHIVE] Formatação intencional: arquivo diário preservado (pré-formatação).");
    } else if (lastDailyArchiveDate !== today) {
      try {
        const daily = await saveDailyArchive(uploaded.id, exportedFile.size, exportedFile.md5, token, today);
        if (!daily?.id || Number(daily.size || exportedFile.size) <= 0) throw new Error("Google Drive não confirmou o arquivo diário SQLite.");
        await enforceDailyRetention(token);
        lastDailyArchiveDate = today;
        lastDailyArchiveAt = Date.now();
        dailyError = null;
        console.log("[GOOGLE DRIVE ARCHIVE] Arquivo diário " + daily.name + " atualizado.");
      } catch (error: any) {
        // Erro do diário é do diário: canônico já confirmado segue verde.
        dailyError = { message: error?.message || String(error), at: Date.now(), stage: "daily-archive" };
        console.warn("[GOOGLE DRIVE ARCHIVE] Falha no diário (canônico ok):", dailyError.message);
      }
    }

    try {
      const metadata = await driveRequest(
        `/files/${encodeURIComponent(uploaded.id)}?fields=id,name,size,modifiedTime,parents`,
        {},
        token,
      );
      const meta: any = await metadata.json();
      lastDriveFileId = String(meta.id || uploaded.id);
      lastDriveFileModifiedTime = meta.modifiedTime ? String(meta.modifiedTime) : null;
      lastDriveFileSize = meta.size ? String(meta.size) : String(exportedFile.size);
      const modifiedAt = Date.parse(String(meta.modifiedTime || ""));
      if (Number.isFinite(modifiedAt)) driveConfirmedAt = Math.max(driveConfirmedAt ?? 0, modifiedAt);
      listingError = null;
    } catch (error: any) {
      listingError = { message: error?.message || String(error), at: Date.now(), stage: "metadata" };
    }
    return uploaded.id;
  } catch (error: any) {
    driveWasUnavailable = true;
    recordError(stage, error);
    console.warn("[GOOGLE DRIVE BACKUP] Falha na sincronização (" + stage + "):", lastError!.message);
    return null;
  } finally {
    if (exportedFile) {
      try { fs.unlinkSync(exportedFile.filePath); } catch {}
      exportedFile = null;
    }
    releaseMaintenanceLock("google-drive-backup");
  }
}

// ─── Checkpoints nomeados (formatar/limpar banco, Victor 25/12/2026) ─────
// Arquivo NOVO a cada checkpoint (aura-checkpoint-AAAA-MM-DD-HHmmss-*.db),
// nunca sobrescrito: a retenção diária só enxerga sqlite-v2-DD-MM-YYYY.db e
// o canônico é sqlite-backup-v2.db, então checkpoint nomeado não é clobber
// de sync nenhum. Só sai por exclusão explícita do mestre.
export function driveCheckpointConfigured(): boolean {
  return configured();
}

export async function createNamedDriveCheckpoint(name: string): Promise<{
  storage: string; ref: string; sizeBytes: number; sha256: string | null;
}> {
  if (!/^aura-checkpoint-[A-Za-z0-9-]+\.db$/.test(name)) {
    throw new Error("Nome de checkpoint inválido: " + name);
  }
  if (!configured()) throw new Error("Google Drive não configurado para checkpoint.");
  // Linhagem antes de tudo: aparelho-subconjunto não cria checkpoint que
  // finja ser o principal (mesma guarda anti-clobber do canônico).
  await refreshDriveCheckpointMetadata().catch(() => null);
  const localBytes = Math.round(estimatedExportMb() * 1048576);
  const driveBytes = Number(lastDriveFileSize || 0) > 0 ? Number(lastDriveFileSize) : null;
  const guard = antiClobberDecision({
    localMode: isLocalMode(),
    bootSource: isLocalMode() ? getLocalBootSource() : null,
    localBytes,
    driveBytes,
    cacheDriveCheckpointAt: isLocalMode() ? readLocalCacheMeta().driveCheckpointAt : null,
  });
  if (!guard.allow) {
    antiClobberBlocked = true;
    antiClobberReason = guard.reason;
    throw new Error(guard.reason);
  }
  await assertDurableCheckpointWriter();
  const token = await accessToken();
  const exportedFile = exportSqliteToTempFile();
  try {
    await assertDurableCheckpointWriter();
    const fileId = await createDriveFile(name, token);
    const response = await fetch(
      `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(fileId)}?uploadType=media&fields=id,name,size,md5Checksum`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/octet-stream",
          "Content-Length": String(exportedFile.size),
        },
        body: fs.createReadStream(exportedFile.filePath, { highWaterMark: 1024 * 1024 }) as unknown as BodyInit,
        // @ts-expect-error duplex e exigido pelo undici p/ body stream
        duplex: "half",
      },
    );
    if (!response.ok) {
      throw new Error(`Google Drive upload HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`);
    }
    const uploaded: any = await response.json();
    await verifyUploadedSqlite(fileId, exportedFile.size, exportedFile.md5, exportedFile.headerOk, token, name);
    if (String(uploaded?.name || name) !== name) {
      throw new Error("Google Drive não confirmou o nome do checkpoint " + name);
    }
    console.log(`[GOOGLE DRIVE CHECKPOINT] ${name} criado (${exportedFile.size} bytes, id ${fileId}).`);
    return { storage: "google-drive", ref: fileId, sizeBytes: exportedFile.size, sha256: null };
  } finally {
    try { fs.unlinkSync(exportedFile.filePath); } catch {}
  }
}

export async function downloadNamedDriveCheckpoint(ref: string): Promise<Uint8Array> {
  if (!configured()) throw new Error("Google Drive não configurado para restaurar checkpoint.");
  const token = await accessToken();
  const metaResponse = await driveRequest(
    "/files/" + encodeURIComponent(ref) + "?fields=id,name,size,md5Checksum,parents", {}, token);
  const meta: any = await metaResponse.json();
  if (!/^aura-checkpoint-[A-Za-z0-9-]+\.db$/.test(String(meta?.name || ""))) {
    throw new Error("Arquivo do Drive não é um checkpoint nomeado Aura; restauração recusada.");
  }
  if (!(meta.parents || []).includes(driveConfig.folderId)) {
    throw new Error("Checkpoint fora da pasta de backup configurada; restauração recusada.");
  }
  const response = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(ref)}?alt=media`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  if (!response.ok) {
    throw new Error(`Google Drive download HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (Number(meta.size || 0) > 0 && bytes.byteLength !== Number(meta.size)) {
    throw new Error("Checkpoint baixado com tamanho divergente do metadado do Drive.");
  }
  if (meta.md5Checksum) {
    const md5 = createHash("md5").update(bytes).digest("hex");
    if (md5 !== String(meta.md5Checksum).toLowerCase()) {
      throw new Error("MD5 do checkpoint baixado não confere com o Drive.");
    }
  }
  return bytes;
}

export async function deleteNamedDriveCheckpoint(ref: string): Promise<void> {
  if (!configured()) throw new Error("Google Drive não configurado para apagar checkpoint.");
  const token = await accessToken();
  const metaResponse = await driveRequest(
    "/files/" + encodeURIComponent(ref) + "?fields=id,name,parents", {}, token);
  const meta: any = await metaResponse.json();
  if (!/^aura-checkpoint-[A-Za-z0-9-]+\.db$/.test(String(meta?.name || "")) ||
      !(meta.parents || []).includes(driveConfig.folderId)) {
    throw new Error("Arquivo não é checkpoint nomeado da pasta de backup; exclusão recusada.");
  }
  await driveRequest("/files/" + encodeURIComponent(ref), { method: "DELETE" }, token);
}

export function stopGoogleDriveBackupScheduler() {
  if (timer) { clearInterval(timer); timer = null; }
  if (firstExportTimer) { clearTimeout(firstExportTimer); firstExportTimer = null; }
}

export function startGoogleDriveBackupScheduler() {
  if (timer || process.env.VERCEL) return;
  // MODO LOCAL sem Drive configurado: nada a checkpointar (a fonte é
  // Neon/Turso); scheduler rodando só geraria erro periódico.
  if (isLocalMode() && !configured()) {
    console.log("[LOCAL] Checkpoint Drive não configurado; sync segue via Neon/Turso.");
    return;
  }
  // Relógio da graça = este (re)início do scheduler (ready ou wake).
  schedulerStartedAt = Date.now();
  const firstStart = !schedulerEverStarted;
  schedulerEverStarted = true;

  // A restart restores the canonical Drive checkpoint before this scheduler starts.
  // Re-exporting the same 50+ MiB database immediately on every boot caused avoidable
  // memory spikes during Cloud Run rolling deployments. Reuse a fresh restored checkpoint
  // and only export immediately when no checkpoint exists or it is older than the
  // normal backup interval.
  const restoredCheckpointAt = lastRestoredDriveCheckpointAt;
  const restoredCheckpointAge = restoredCheckpointAt == null
    ? Number.POSITIVE_INFINITY
    : Math.max(0, Date.now() - restoredCheckpointAt);
  if (restoredCheckpointAt != null && (lastSuccessfulBackupAt === null || lastSuccessfulBackupAt < restoredCheckpointAt)) {
    lastSuccessfulBackupAt = restoredCheckpointAt;
  }
  if (firstStart && restoredCheckpointAt === null && confirmedAtLocal() === null) {
    // Sem checkpoint nenhum: primeiro backup é informação nova de verdade.
    // Com checkpoint restaurado, o estado É o checkpoint (merge do boot
    // com mudança pede checkpoint próprio via requestDurableCheckpoint):
    // exportar de novo a cada boot/wake do Render Free era o consumo
    // parado — ~179MiB de export+upload sem nada ter mudado.
    const firstDelayMs = firstExportDelayMs();
    nextBackupNotBefore = Date.now() + firstDelayMs;
    console.log(`[GOOGLE DRIVE BACKUP] Sem checkpoint confirmado; primeira exportação agendada para daqui a ${Math.round(firstDelayMs / 1000)}s (nunca no boot).`);
    firstExportTimer = setTimeout(() => {
      firstExportTimer = null;
      if (running || isMaintenanceLocked() || isHibernatingNow()) return;
      if (!shouldExportBackup({ pendingWrites: durableWriteGeneration - checkpointedGeneration, confirmedAt: confirmedAtLocal() })) return;
      running = true;
      void backupSqliteToGoogleDrive().finally(() => { running = false; });
    }, firstDelayMs);
    firstExportTimer.unref?.();
  } else if (firstStart) {
    console.log(
      `[GOOGLE DRIVE BACKUP] Checkpoint restaurado há ${Math.round(restoredCheckpointAge / 1000)}s; sem escrita nova, nenhuma exportação (parado = consumo zero).`
    );
  }
  // Wake/restart: escrita durável pendente de antes da hibernação retoma já.
  if (!firstStart && checkpointedGeneration < durableWriteGeneration && !durableCheckpointInFlight) {
    void flushDurableCheckpoint();
  }

  timer = setInterval(() => {
    if (isHibernatingNow()) { schedulerWasPaused = true; return; } // tick pula hibernando
    if (schedulerWasPaused) {
      // Voltou a ter uso (wake ou app instalado): relógio da graça
      // recomeça. Wake sem escrita nova não exporta nada.
      schedulerWasPaused = false;
      schedulerStartedAt = Date.now();
      nextBackupNotBefore = 0;
    }
    if (running || isMaintenanceLocked()) return;
    // Só consome com informação nova: escrita durável pendente (inclui
    // retry de erro/adiamento DESSA escrita) ou nenhum checkpoint ainda.
    // Idade do checkpoint, erro antigo e wake sem escrita: nada exporta.
    const pendingWrites = durableWriteGeneration - checkpointedGeneration;
    if (!shouldExportBackup({ pendingWrites, confirmedAt: confirmedAtLocal() })) return;
    if (pendingWrites > 0) {
      // Retry da escrita pendente com respiro de 60s após falha/adiamento:
      // sem martelar export de ~179MiB a cada tick de 5s.
      const lastTry = Math.max(lastAttemptAt ?? 0, lastDeferred?.at ?? 0);
      if ((driveWasUnavailable || lastDeferred) && Date.now() - lastTry < RETRY_UNAVAILABLE_MS) return;
      if (!durableCheckpointInFlight) void flushDurableCheckpoint();
      return;
    }
    if (Date.now() < nextBackupNotBefore) return;
    if (lastAttemptAt && Date.now() - lastAttemptAt < RETRY_UNAVAILABLE_MS) return;
    running = true;
    void backupSqliteToGoogleDrive().finally(() => { running = false; });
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
    listingError = { message: error?.message || String(error), at: Date.now(), stage: "local-copy" };
    return null;
  }
}
