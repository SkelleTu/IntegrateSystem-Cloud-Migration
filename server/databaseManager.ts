import { localSqlite, persistLocalSqlite, lastRestoredDriveCheckpointAt } from "./db.js";
import { getSqliteMirrorStatus } from "./sqliteMirror.js";
import { backupSqliteToGoogleDrive, getGoogleDriveBackupStatusDetailed } from "./googleDriveBackup.js";

const TZ = "America/Sao_Paulo";
const RETENTION_DAYS = 30;
const INTERVAL_MS = 60 * 1000;

export async function getDatabaseBackupStatus() {
  const { getReplicaDisplayStatus } = await import("./replicaSync");
  // Display honesto: local lê heartbeat (Supabase) + durability (Neon).
  const replicas = await getReplicaDisplayStatus();
  const drive = await getGoogleDriveBackupStatusDetailed();
  const checkpointAt = drive.lastSuccessfulBackupAt ?? lastRestoredDriveCheckpointAt;
  const latestArchive = drive.dailyArchives?.[0] ?? null;
  const pageCount = Number(localSqlite.exec("PRAGMA page_count")[0]?.values?.[0]?.[0] || 0);
  const pageSize = Number(localSqlite.exec("PRAGMA page_size")[0]?.values?.[0]?.[0] || 0);
  const tablesResult = localSqlite.exec("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'");
  const tables = (tablesResult[0]?.values || []).map((row:any[])=>String(row[0]));
  let rows = 0;
  for (const table of tables) {
    const safe = table.replace(/"/g,'""');
    const count = localSqlite.exec('SELECT COUNT(*) FROM "'+safe+'"');
    rows += Number(count[0]?.values?.[0]?.[0] || 0);
  }
  return {
    database: { primary: "sqlite-google-drive", connected: drive.available && drive.configured && drive.folderConfigured, latencyMs: null, tables: tables.length, rows },
    sqlite: { enabled: true, fileSizeBytes: pageCount * pageSize, lastSyncAt: getSqliteMirrorStatus().lastSyncAt },
    backup: {
      enabled: true,
      configured: drive.available && drive.configured && drive.folderConfigured,
      lastAttemptAt: checkpointAt,
      lastSuccessAt: checkpointAt,
      lastFileName: latestArchive?.name || "sqlite-backup.db",
      lastDriveFileId: drive.lastDriveFileId || latestArchive?.id || null,
      lastError: drive.lastErrorMessage,
      retentionDays: RETENTION_DAYS,
      intervalMs: INTERVAL_MS,
      timezone: TZ,
      dailyArchiveCount: drive.dailyArchiveCount,
      dailyArchiveLimit: drive.dailyArchiveLimit,
      lastDailyArchiveDate: drive.lastDailyArchiveDate,
    },
    drive: {
      configured: drive.available && drive.configured,
      folderConfigured: drive.folderConfigured,
      lastFiles: drive.dailyArchives,
    },
    replicas,
  };
}

export async function triggerDatabaseBackup() {
  const fileId = await backupSqliteToGoogleDrive();
  return fileId
    ? { accepted: true, result: { id: fileId, source: "sqlite-google-drive" } }
    : { accepted: false, message: "O backup SQLite no Google Drive não foi confirmado." };
}

export function getDatabaseBackupConfig() {
  return {
    timezone: TZ,
    retentionDays: RETENTION_DAYS,
    intervalMs: INTERVAL_MS,
    filenamePattern: "sqlite-DD-MM-YYYY.db",
    source: "SQLite próprio persistido no Google Drive; bancos online são contingência",
    drive: {
      clientIdConfigured: Boolean(process.env.GOOGLE_DRIVE_CLIENT_ID),
      clientSecretConfigured: Boolean(process.env.GOOGLE_DRIVE_CLIENT_SECRET),
      refreshTokenConfigured: Boolean(process.env.GOOGLE_DRIVE_REFRESH_TOKEN),
      folderIdConfigured: Boolean(process.env.GOOGLE_DRIVE_BACKUP_FOLDER_ID),
    },
  };
}

export function markLocalMirrorPersisted() {
  try { persistLocalSqlite(); }
  catch (error) { console.warn("[DB MIRROR] Falha ao persistir SQLite local:", error); }
}
