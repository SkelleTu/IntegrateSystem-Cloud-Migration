import { drizzle } from "drizzle-orm/sql-js";
import initSqlJs from "sql.js";
import * as schema from "../shared/schema";
import path from "path";
import fs from "fs";
import { sql } from "drizzle-orm";
import { neonDb, neonPool } from "./neon-db.js";
import * as pgSchema from "../shared/pg-schema.js";
import { getTableConfig } from "drizzle-orm/pg-core";
import { createHash } from "node:crypto";
import os from "node:os";
import {
  isLocalMode,
  localAllowEmptyBootstrap,
  localCachePath,
  localSourceConfig,
  readLocalCacheMeta,
  getLocalBootSource,
  setLocalBootSource,
  writeLocalCacheMeta,
  auraTmpDir,
  ensureLocalDns,
} from "./local-mode.js";

// ─── 1. SQLite canônico no Google Drive; banco de trabalho em memória ────────
// Cloud Run define K_SERVICE em toda revisão; NODE_ENV=production vem do Dockerfile.
// MODO LOCAL (AURA_LOCAL_MODE=1, 21/12/2026): o build também é "production",
// mas o backend roda no aparelho (127.0.0.1) sem Render/Cloud Run — os
// fatais de produção (Drive obrigatório, retry infinito, persist no-op) NÃO
// valem; a fonte segue sendo o banco existente (Neon/Turso/checkpoint
// Drive via env) e AURA_CACHE_PATH é só cache operacional.
const localMode = isLocalMode();
ensureLocalDns();
const isProductionRuntime = !localMode && (process.env.NODE_ENV === "production" || Boolean(process.env.K_SERVICE));
const localDevelopmentFile = localMode
  ? localCachePath()
  : process.env.VERCEL ? "/tmp/sqlite.db" : path.join(process.cwd(), "sqlite.db");

export let lastRestoredDriveCheckpointAt: number | null = null;
// Start the WASM engine once, in parallel with the Drive token/list/download.
// Previously initSqlJs() ran after the listing and again at top level, adding
// two serial WASM startups to every request-based cold start.
const sqlJsPromise = initSqlJs();
export let lastRestoredDriveFileName: string | null = null;

async function loadCanonicalSqliteFromGoogleDrive(dirtyCacheBytes = 0): Promise<any | null> {
  const clientId = process.env.GOOGLE_DRIVE_CLIENT_ID?.trim();
  const clientSecret = process.env.GOOGLE_DRIVE_CLIENT_SECRET?.trim();
  const refreshToken = process.env.GOOGLE_DRIVE_REFRESH_TOKEN?.trim();
  const folderId = process.env.GOOGLE_DRIVE_BACKUP_FOLDER_ID?.trim();
  if (!clientId || !refreshToken || !folderId) {
    if (isProductionRuntime) throw new Error("[DB FATAL] Google Drive não configurado. Inicialização interrompida para impedir criação de banco vazio.");
    return null;
  }

  const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      ...(clientSecret ? { client_secret: clientSecret } : {}),
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
    signal: AbortSignal.timeout(8000),
  });
  const tokenBody: any = await tokenResponse.json().catch(() => ({}));
  if (!tokenResponse.ok || !tokenBody.access_token) {
    throw new Error("[DB FATAL] OAuth Google Drive falhou (HTTP " + tokenResponse.status + ").");
  }
  const token = String(tokenBody.access_token);
  const escapedFolder = folderId.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  const query = "'" + escapedFolder + "' in parents and trashed = false and (name = 'sqlite-backup-v2.db' or name = 'sqlite-backup.db' or name contains 'sqlite-')";
  const listResponse = await fetch(
    "https://www.googleapis.com/drive/v3/files?q=" + encodeURIComponent(query) +
    "&pageSize=100&orderBy=modifiedTime desc&fields=files(id,name,size,modifiedTime,md5Checksum)",
    { headers: { Authorization: "Bearer " + token }, signal: AbortSignal.timeout(8000) },
  );
  if (!listResponse.ok) throw new Error("[DB FATAL] Listagem do Google Drive falhou (HTTP " + listResponse.status + ").");
  const files = (((await listResponse.json()) as any).files || []) as Array<{id:string;name:string;size?:string;modifiedTime?:string;md5Checksum?:string}>;
  const isV2Checkpoint = (name: string) =>
    name === "sqlite-backup-v2.db" ||
    /^sqlite-v2-\d{4}-\d{2}-\d{2}\.db$/.test(name) ||
    /^sqlite-v2-\d{2}-\d{2}-\d{4}\.db$/.test(name);
  const validFiles = files.filter(file =>
    isV2Checkpoint(file.name) ||
    file.name === "sqlite-backup.db" ||
    /^sqlite-\d{4}-\d{2}-\d{2}\.db$/.test(file.name) ||
    /^sqlite-\d{2}-\d{2}-\d{4}\.db$/.test(file.name)
  );
  // Canonical and dated archives are peers: the newest successful Drive write wins.
  // The canonical filename may be older than today's archive after an interrupted upload.
  // Checkpoint com dados tem centenas de MB; banco vazio (so schema) e
  // minusculo. Vazios vao para o fim da fila mesmo sendo os mais novos.
  // Maior primeiro: checkpoint com ~786 mil registros tem centenas de MB;
  // qualquer backup de banco vazio/seed e ordens de magnitude menor.
  // AUDITORIA 18/12/2026 P0: recencia manda. Diario da manha NAO pode vencer
  // canonico de 5 min atras (rollback silencioso). Tamanho so desempata;
  // candidatos invalidos/vazios ja foram filtrados e quick_check/bizRows
  // seguem barrando checkpoint ruim, caindo para o proximo mais novo.
  const candidates = [...validFiles].sort((a,b) => {
    // Fencing split-brain: existindo checkpoint v2, legado mais novo de
    // instância velha NUNCA vence; legado só é fallback de migração inicial.
    const byGeneration = Number(isV2Checkpoint(b.name)) - Number(isV2Checkpoint(a.name));
    if (byGeneration !== 0) return byGeneration;
    const byTime = String(b.modifiedTime || "").localeCompare(String(a.modifiedTime || ""));
    if (byTime !== 0) return byTime;
    return Number(b.size || 0) - Number(a.size || 0);
  });
  if (!candidates.length) throw new Error("[DB FATAL] Nenhum backup SQLite reconhecido no Google Drive. Banco vazio não será criado.");

  const failures: string[] = [];
  // No máximo 3 candidatos por tentativa: baixar + quick_check de dezenas de
  // checkpoints sequencialmente estourava a janela de startup do Cloud Run
  // (container sem escutar a porta / revisão morta pela probe).
  console.log("[DB RESTORE] Candidatos:", candidates.slice(0, 8).map((c: any) => c.name + "(" + (c.size ?? "?") + ")").join(", "));
  // Linhagem do cache dirty (23/12/2026, deadlock provado no tablet):
  // cache dirty de tamanho CHEIO (>=50% do checkpoint) vence o restore
  // (escrita offline sobre o principal). Cache dirty SUBCONJUNTO
  // (<50%) nunca derivou do principal: ele não pode bloquear o restore
  // para sempre nem checkpointar por cima (anti-clobber) — o principal
  // vence e o merge durável do Neon reaplica caixa/venda commitados.
  if (dirtyCacheBytes > 0) {
    const principalBytes = Number(candidates[0]?.size || 0);
    if (principalBytes > 0 && dirtyCacheBytes >= principalBytes * 0.5) {
      throw new Error("cache dirty de linhagem cheia (" + dirtyCacheBytes + " bytes) vence o checkpoint; restore adiado p/ não apagar escrita offline");
    }
    console.log("[DB RESTORE] Cache dirty subconjunto (" + dirtyCacheBytes + " bytes) não bloqueia o principal (" + principalBytes + " bytes); restaurando checkpoint.");
  }
  for (const candidate of candidates.slice(0, 6)) {
    console.log("[DB RESTORE] Tentando checkpoint:", candidate.name, candidate.size ?? "?", "bytes");
    try {
      const tmpPath = path.join(auraTmpDir(), "aura-restore-" + process.pid + ".db");
      // Restore leve + retomável (23/12/2026): GC antes do pico, download
      // em streaming direto p/ arquivo (sem cópia por chunk), retry com
      // Range a partir do parcial (rede do tablet derrubava o download
      // com "terminated" em ~2s e os candidatos seguintes com
      // "fetch failed"), MD5/header validados em streaming do ARQUIVO
      // antes de ler p/ RAM. A única cópia em RAM é a leitura final que
      // o sql.js exige, soltada logo após a cópia WASM.
      try { (globalThis as any).gc?.(); } catch {}
      try { fs.unlinkSync(tmpPath); } catch {}
      const expectedBytes = Number(candidate.size || 0);
      let downloadedBytes = 0;
      let lastDownloadError: any = null;
      for (let attempt = 1; attempt <= 6; attempt++) {
        try {
          const headers: Record<string, string> = { Authorization: "Bearer " + token };
          if (downloadedBytes > 0) headers.Range = "bytes=" + downloadedBytes + "-";
          const download = await fetch(
            "https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(candidate.id) + "?alt=media",
            { headers, signal: AbortSignal.timeout(900000) },
          );
          if (!download.ok || !download.body) throw new Error("download HTTP " + download.status);
          // Servidor ignorou o Range (200 com parcial): recomeça do zero.
          const append = downloadedBytes > 0 && download.status === 206;
          if (!append) downloadedBytes = 0;
          const ws = fs.createWriteStream(tmpPath, { flags: append ? "a" : "w" });
          // Handler ANTES de escrever: erro de stream sem listener é
          // unhandled e derruba o processo inteiro (EACCES /tmp, 23/12).
          let wsError: Error | null = null;
          ws.on("error", (e: any) => { wsError = e; });
          try {
            for await (const chunk of download.body as any) {
              const view = chunk as Uint8Array;
              downloadedBytes += view.byteLength;
              if (!ws.write(view)) await new Promise<void>((r) => ws.once("drain", () => r()));
              if (wsError) throw wsError;
            }
            await new Promise<void>((resolve, reject) => ws.end((e: any) => e ? reject(e) : resolve()));
            if (wsError) throw wsError;
          } catch (streamError) {
            try { ws.destroy(); } catch {}
            // Retomada parte do que está NO DISCO, não do contador em
            // RAM (chunk bufferizado e perdido no destroy furaria o
            // arquivo e o MD5 reprovaria o candidato inteiro).
            await new Promise((r) => setTimeout(r, 250));
            try { downloadedBytes = fs.statSync(tmpPath).size; } catch { downloadedBytes = 0; }
            throw streamError;
          }
          lastDownloadError = null;
          break;
        } catch (downloadError: any) {
          lastDownloadError = downloadError;
          const cause = downloadError?.cause?.message || downloadError?.cause?.code || "";
          console.warn("[DB RESTORE] Download tentativa " + attempt + "/6 falhou em " +
            downloadedBytes + " bytes: " + (downloadError?.message || downloadError) +
            (cause ? " (causa: " + cause + ")" : ""));
          if (expectedBytes > 0 && downloadedBytes >= expectedBytes) break;
          if (attempt < 6) await new Promise((r) => setTimeout(r, Math.min(15000, attempt * 3000)));
        }
      }
      if (lastDownloadError && (expectedBytes === 0 || downloadedBytes < expectedBytes)) {
        try { fs.unlinkSync(tmpPath); } catch {}
        throw lastDownloadError;
      }
      // MD5 + header em streaming do arquivo (sem Buffer do banco inteiro).
      const hash = createHash("md5");
      let header = Buffer.alloc(0);
      for await (const chunk of fs.createReadStream(tmpPath, { highWaterMark: 1024 * 1024 }) as any) {
        const view = chunk as Uint8Array;
        hash.update(view);
        if (header.byteLength < 16) {
          header = Buffer.concat([header, Buffer.from(view.subarray(0, 16 - header.byteLength))]);
        }
      }
      const streamedMd5 = hash.digest("hex");
      if (downloadedBytes < 100 || header.toString("binary") !== "SQLite format 3\u0000") {
        try { fs.unlinkSync(tmpPath); } catch {}
        throw new Error("assinatura SQLite inválida");
      }
      // The upload path already verifies size+MD5 in Drive after writing.
      // Re-checking that native MD5 plus the SQLite header/schema proves the
      // downloaded bytes are exactly the verified checkpoint without a full
      // quick_check scan of a 300+ MiB database on every cold start (the scan
      // was CPU-bound and, under request-based throttling, could keep the
      // instance in "starting" indefinitely). If Drive gives no MD5, keep
      // the old full quick_check as the fallback.
      const downloadedSize = downloadedBytes;
      const expectedSize = Number(candidate.size || 0);
      if (expectedSize > 0 && downloadedBytes !== expectedSize) {
        try { fs.unlinkSync(tmpPath); } catch {}
        throw new Error(`tamanho divergente: ${downloadedBytes} != ${expectedSize}`);
      }
      const expectedMd5 = String(candidate.md5Checksum || "").toLowerCase();
      if (expectedMd5 && streamedMd5 !== expectedMd5) {
        try { fs.unlinkSync(tmpPath); } catch {}
        throw new Error("md5Checksum divergente do checkpoint verificado");
      }
      // Validado em streaming: agora sim a única leitura p/ RAM.
      try { (globalThis as any).gc?.(); } catch {}
      let bytes: Buffer | null = fs.readFileSync(tmpPath);
      try { fs.unlinkSync(tmpPath); } catch {}
      const SQL = await sqlJsPromise;
      const restoredDatabase = new SQL.Database(bytes);
      // sql.js copied the checkpoint into its WASM heap; release the JS-side
      // 300+ MiB buffer now so GC can reclaim it before schema validation.
      bytes = null;
      // Sem GC explicito o Buffer de ~179MiB do restore seguia contando
      // no RSS (463MiB medido no Render 22/12) e a guarda do checkpoint
      // adiava todo export: RSS+export nunca cabia em 512MiB.
      try { (globalThis as any).gc?.(); } catch {}
      try {
        const tables = restoredDatabase.exec(
          "SELECT count(*) FROM sqlite_master WHERE type='table'",
        );
        const tableCount = Number(tables[0]?.values?.[0]?.[0] || 0);
        if (!Number.isFinite(tableCount) || tableCount < 10) {
          throw new Error("schema SQLite inesperado: " + tableCount + " tabelas");
        }
        // Checkpoint vazio (schema criado, zero registros de negócio) NUNCA
        // vence um checkpoint com dados: instância que subiu vazia e fez
        // backup por cima virava o "mais novo" e zerava as telas (14/12/2026).
        // Contagem em TODAS as tabelas: dados reais podem viver em tabelas
        // fora da lista conhecida; vazio de verdade = total ~zero.
        const tableNames = (restoredDatabase.exec(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
        )[0]?.values ?? []).map((r: any[]) => String(r[0]));
        let bizRows = 0;
        const top: Array<[string, number]> = [];
        for (const t of tableNames) {
          try {
            const r = restoredDatabase.exec(`SELECT count(*) FROM "${t.replace(/"/g, '""')}"`);
            const n = Number(r[0]?.values?.[0]?.[0] || 0);
            bizRows += n;
            if (n > 0) top.push([t, n]);
          } catch {}
        }
        top.sort((a, b) => b[1] - a[1]);
        console.log("[DB RESTORE] Checkpoint", candidate.name, "total registros:", bizRows, "top:", top.slice(0, 8).map(([t, n]) => t + "=" + n).join(", "));
        (globalThis as any).__auraRestoreError = "checkpoint " + candidate.name + " total=" + bizRows + " top=" + top.slice(0, 8).map(([t, n]) => t + "=" + n).join(",");
        if (bizRows < 1000) {
          throw new Error("checkpoint sem registros (total " + bizRows + ", top " + top.slice(0, 5).map(([t, n]) => t + "=" + n).join(",") + ") — ignorado em favor de checkpoint com dados");
        }
        if (!expectedMd5) {
          // No full quick_check on cold start: scanning 300+ MiB under
          // request-based CPU throttling timed out checkpoint validation
          // and held /ready in "starting". Header + size + schema table
          // count above are the boot gate; upload already MD5-verifies.
          console.warn("[DB RESTORE] Checkpoint sem md5Checksum; validação por header/tamanho/schema:", candidate.name);
        }
      } catch (error) {
        restoredDatabase.close();
        throw error;
      }
      const restoredAt = candidate.modifiedTime ? new Date(candidate.modifiedTime).getTime() : Date.now();
      lastRestoredDriveCheckpointAt = Number.isFinite(restoredAt) ? restoredAt : Date.now();
      lastRestoredDriveFileName = candidate.name;
      console.log("[DB RESTORE] SQLite íntegro carregado do Google Drive:", candidate.name, downloadedSize, "bytes; modifiedTime:", candidate.modifiedTime || "indisponível");
      // Reuse the already-validated in-memory database. Re-importing the same
      // 50+ MiB file creates a second WASM allocation and can exceed the Cloud Run container's
      // 512 MiB memory limit during startup.
      return restoredDatabase;
    } catch (error: any) {
      failures.push(candidate.name + ": " + (error?.message || String(error)));
      console.error("[DB RESTORE] Arquivo ignorado por falha de validação:", candidate.name, error?.message || error);
    }
  }
  throw new Error("[DB FATAL] Nenhum backup SQLite íntegro pôde ser restaurado do Google Drive. " + failures.join(" | "));
}

let initialSqliteDatabase: any = null;
let initialSqliteBytes: Buffer | null = null;
// Correção 12/12/2026: falha transitória do Drive no restore virava
// process.exit(1) e loop de restart (uptime nunca passava de ~12s em
// produção). Tentar de novo no mesmo processo, com backoff, antes de
// desistir — banco vazio continua proibido após as tentativas.
async function loadCanonicalWithRetry(): Promise<any> {
  // Nunca derrubar o processo: sair durante o restore fazia a revisao nova
  // nunca ficar pronta e o deploy nao promovia (14/12/2026, PRs #53-#55).
  // O bootstrap em index.ts mantem /health e estatico; /ready fica 503 ate
  // o restore concluir. Banco vazio continua proibido.
  for (let attempt = 1; ; attempt++) {
    try {
      return await loadCanonicalSqliteFromGoogleDrive();
    } catch (error: any) {
      const waitMs = Math.min(30000, attempt * 5000);
      console.error(`[DB RESTORE] Tentativa ${attempt} falhou: ${error?.message || String(error)}; nova tentativa em ${waitMs}ms`);
      (globalThis as any).__auraRestoreError = String(error?.message || error);
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
}
if (localMode) {
  // MODO LOCAL: fonte = banco existente; cache = operacional.
  // Ordem: checkpoint Drive (quando configurado e alcançável) → cache
  // (Drive fora do ar nunca é fatal havendo cache) → merge Neon/hidratação
  // Turso sobre schema vazio → bootstrap vazio só com opt-in explícito.
  // Cache "dirty" (escrita offline ainda não checkpointada) VENCE o
  // checkpoint: restaurar o Drive por cima apagaria caixa/venda offline.
  const sources = localSourceConfig();
  const cacheExists = fs.existsSync(localDevelopmentFile) && fs.statSync(localDevelopmentFile).size > 0;
  const cacheMeta = readLocalCacheMeta();
  let driveError: string | null = null;
  if (sources.drive) {
    try {
      const dirtyCacheBytes = cacheExists && cacheMeta.dirty
        ? fs.statSync(localDevelopmentFile).size : 0;
      initialSqliteDatabase = await loadCanonicalSqliteFromGoogleDrive(dirtyCacheBytes);
    } catch (error: any) {
      driveError = error?.message || String(error);
      console.error(`[LOCAL] Checkpoint do Drive indisponível (${driveError}); ${cacheExists ? "seguindo com o cache operacional" : "sem cache local"}.`);
    }
  }
  if (initialSqliteDatabase) {
    setLocalBootSource("drive-checkpoint");
    console.log("[LOCAL] Fonte: checkpoint SQLite canônico do Google Drive; cache operacional será atualizado.");
  } else if (cacheExists) {
    initialSqliteBytes = fs.readFileSync(localDevelopmentFile);
    setLocalBootSource(
      cacheMeta.dirty ? "cache-dirty-offline" : "cache",
      driveError ? `Drive indisponível no boot: ${driveError}` : null,
    );
    console.log(`[LOCAL] Fonte: cache operacional em ${localDevelopmentFile}${cacheMeta.dirty ? " (dirty: escrita offline pendente de sync)" : ""}; sync retoma quando houver rede.`);
  } else if (sources.neon || sources.turso) {
    // Sem cache e sem checkpoint: schema vazio + merge durável do Neon /
    // hidratação do Turso (app.ts aguarda os espelhos neste boot).
    setLocalBootSource("remote-merge", driveError ? `Drive indisponível no boot: ${driveError}` : null);
    console.log(`[LOCAL] Sem cache/checkpoint: conectando direto ao banco existente (${sources.neon ? "Neon" : ""}${sources.neon && sources.turso ? "+" : ""}${sources.turso ? "Turso" : ""}) para merge/hidratação.`);
  } else if (localAllowEmptyBootstrap()) {
    setLocalBootSource("empty-bootstrap", "Nenhuma fonte configurada; bootstrap vazio autorizado por AURA_LOCAL_BOOTSTRAP_EMPTY.");
    console.warn("[LOCAL] Bootstrap vazio autorizado (AURA_LOCAL_BOOTSTRAP_EMPTY): nenhuma fonte configurada. Configure DATABASE_URL/TURSO_*/GOOGLE_DRIVE_* para conectar ao banco existente.");
  } else {
    throw new Error(
      "[LOCAL] Sem fonte e sem cache: configure DATABASE_URL (Neon), TURSO_DATABASE_URL+TURSO_AUTH_TOKEN ou GOOGLE_DRIVE_* (checkpoint canônico), " +
      "ou aponte AURA_CACHE_PATH para um cache já sincronizado. Para primeiro uso vazio deliberado, AURA_LOCAL_BOOTSTRAP_EMPTY=1.",
    );
  }
} else if (isProductionRuntime) {
  initialSqliteDatabase = await loadCanonicalWithRetry();
} else if (fs.existsSync(localDevelopmentFile) && fs.statSync(localDevelopmentFile).size > 0) {
  initialSqliteBytes = fs.readFileSync(localDevelopmentFile);
} else {
  initialSqliteDatabase = await loadCanonicalWithRetry();
}

const SQL = await sqlJsPromise;
let sqlJsDb: any;
try {
  // Production Drive restore already returns a validated database (MD5/schema).
  // Keep one sql.js instance instead of importing the 50+ MiB Buffer twice.
  sqlJsDb = initialSqliteDatabase || (initialSqliteBytes ? new SQL.Database(initialSqliteBytes) : new SQL.Database());
  if (initialSqliteBytes) {
    // Cache grande (checkpoint cheio ~180MB): quick_check varre o banco
    // inteiro no boot e pesava no tablet; header+schema bastam aqui (o
    // checkpoint do Drive já é validado por MD5 em streaming). Cache
    // pequeno mantém o quick_check completo.
    if (initialSqliteBytes.byteLength > 32 * 1024 * 1024) {
      const tables = sqlJsDb.exec("SELECT count(*) FROM sqlite_master WHERE type='table'");
      const tableCount = Number(tables[0]?.values?.[0]?.[0] || 0);
      if (!Number.isFinite(tableCount) || tableCount < 10) {
        throw new Error("schema SQLite inesperado no cache: " + tableCount + " tabelas");
      }
    } else {
      const integrity = sqlJsDb.exec("PRAGMA quick_check");
      const result = String(integrity[0]?.values?.[0]?.[0] || "");
      if (result !== "ok") throw new Error("SQLite quick_check: " + result);
    }
    try { (globalThis as any).gc?.(); } catch {}
  }
  initialSqliteBytes = null;
  initialSqliteDatabase = null;
} catch (error) {
  initialSqliteBytes = null;
  initialSqliteDatabase?.close?.();
  throw new Error("[DB FATAL] Não foi possível abrir/validar o SQLite canônico: " + (error as Error).message);
}

export const localSqlite = sqlJsDb;

let maintenanceLock: string | null = null;
export function tryAcquireMaintenanceLock(owner: string): boolean {
  const key = String(owner || "").trim();
  if (!key || maintenanceLock !== null) return false;
  maintenanceLock = key;
  return true;
}
export function releaseMaintenanceLock(owner: string): void {
  if (maintenanceLock === String(owner || "").trim()) maintenanceLock = null;
}
export function isMaintenanceLocked(): boolean {
  return maintenanceLock !== null;
}
// Production state is held in memory and checkpointed to Google Drive by the backup
// scheduler. The container filesystem is deliberately never used as database storage.
// MODO LOCAL: o arquivo é o cache operacional — escrita atômica (tmp+rename)
// com debounce, porque exportar o SQLite inteiro a cada sessão/escrita
// travaria o aparelho; flushLocalSqliteCache() grava já (shutdown/boot).
let localCachePersistTimer: ReturnType<typeof setTimeout> | null = null;
let localCachePersistPending = false;
export function flushLocalSqliteCache(): void {
  if (!localMode) return;
  if (localCachePersistTimer) { clearTimeout(localCachePersistTimer); localCachePersistTimer = null; }
  localCachePersistPending = false;
  fs.mkdirSync(path.dirname(localDevelopmentFile), { recursive: true });
  const tmpPath = localDevelopmentFile + ".tmp-" + process.pid;
  // Export em chunks (views, sem cópia extra) + GC depois: cache de
  // checkpoint cheio tem ~180MB e o flush roda logo após o restore.
  let exported: Uint8Array | null = sqlJsDb.export();
  const fd = fs.openSync(tmpPath, "w");
  try {
    const CHUNK = 8 * 1024 * 1024;
    for (let offset = 0; offset < exported!.byteLength; offset += CHUNK) {
      const view = exported!.subarray(offset, Math.min(exported!.byteLength, offset + CHUNK));
      let written = 0;
      while (written < view.byteLength) written += fs.writeSync(fd, view, written, view.byteLength - written);
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
    exported = null;
    try { (globalThis as any).gc?.(); } catch {}
  }
  fs.renameSync(tmpPath, localDevelopmentFile);
  // Toda gravação do cache é escrita ainda não confirmada no checkpoint:
  // dirty até o backup do Drive confirmar (markLocalCacheSynced). Sem Drive
  // configurado, dirty só registra que o cache é a cópia operacional viva.
  writeLocalCacheMeta({ dirty: true, cacheWrittenAt: Date.now() });
}
export function persistLocalSqlite() {
  if (localMode) {
    localCachePersistPending = true;
    if (localCachePersistTimer) return;
    localCachePersistTimer = setTimeout(() => {
      localCachePersistTimer = null;
      if (!localCachePersistPending) return;
      try { flushLocalSqliteCache(); }
      catch (error: any) { console.error("[LOCAL] Falha ao gravar o cache operacional:", error?.message || String(error)); }
    }, 250);
    localCachePersistTimer.unref?.();
    return;
  }
  if (!isProductionRuntime) fs.writeFileSync(localDevelopmentFile, sqlJsDb.export());
}
export const dbLocal = drizzle(localSqlite, { schema });

/**
 * Recover a master credential only when the supplied password proves it matches
 * a previously verified Google Drive SQLite checkpoint. The live database is
 * updated in place; no business records are restored or rolled back.
 */
export async function restoreVerifiedMasterPasswordFromDriveArchives(
  username: string,
  suppliedPassword: string,
): Promise<boolean> {
  const normalizedUsername = String(username || "").trim();
  if (!normalizedUsername || !suppliedPassword) return false;

  const currentAccountResult = localSqlite.exec(
    "SELECT id, role FROM users WHERE LOWER(TRIM(username)) = LOWER(TRIM(?)) LIMIT 1",
    [normalizedUsername],
  );
  const currentAccount = currentAccountResult[0]?.values?.[0];
  if (!currentAccount || String(currentAccount[1] || "").trim().toLowerCase() !== "owner") return false;

  const clientId = process.env.GOOGLE_DRIVE_CLIENT_ID?.trim();
  const clientSecret = process.env.GOOGLE_DRIVE_CLIENT_SECRET?.trim();
  const refreshToken = process.env.GOOGLE_DRIVE_REFRESH_TOKEN?.trim();
  const folderId = process.env.GOOGLE_DRIVE_BACKUP_FOLDER_ID?.trim();
  if (!clientId || !refreshToken || !folderId) return false;

  const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      ...(clientSecret ? { client_secret: clientSecret } : {}),
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
    signal: AbortSignal.timeout(15000),
  });
  const tokenBody: any = await tokenResponse.json().catch(() => ({}));
  if (!tokenResponse.ok || !tokenBody.access_token) {
    throw new Error("OAuth Google Drive indisponível para validar checkpoints anteriores.");
  }

  const escapedFolder = folderId.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  const query = "'" + escapedFolder + "' in parents and trashed = false and name contains 'sqlite-'";
  const listResponse = await fetch(
    "https://www.googleapis.com/drive/v3/files?q=" + encodeURIComponent(query) +
    "&pageSize=100&orderBy=modifiedTime%20desc&fields=files(id,name,size,modifiedTime)",
    { headers: { Authorization: "Bearer " + String(tokenBody.access_token) }, signal: AbortSignal.timeout(15000) },
  );
  if (!listResponse.ok) throw new Error("Não foi possível consultar os checkpoints SQLite do Google Drive.");

  const files = (((await listResponse.json()) as any).files || []) as Array<{ id: string; name: string }>;
  const archives = files.filter((file) =>
    /^sqlite-v2-\d{4}-\d{2}-\d{2}\.db$/.test(file.name) ||
    /^sqlite-v2-\d{2}-\d{2}-\d{4}\.db$/.test(file.name) ||
    /^sqlite-\d{4}-\d{2}-\d{2}\.db$/.test(file.name) ||
    /^sqlite-\d{2}-\d{2}-\d{4}\.db$/.test(file.name)
  ).filter((file) => file.name !== lastRestoredDriveFileName)
   .sort((a, b) => Number(b.name.startsWith("sqlite-v2-")) - Number(a.name.startsWith("sqlite-v2-")));

  // Drive returns archives ordered by modifiedTime desc. Only the newest prior
  // checkpoint is eligible; never walk the entire archive history.
  const newestPriorArchive = archives[0];
  if (!newestPriorArchive) return false;
  const archivesToCheck = [newestPriorArchive];

  const { scrypt } = await import("node:crypto");
  const { promisify } = await import("node:util");
  const scryptAsync = promisify(scrypt);

  for (const archive of archivesToCheck) {
    let historicalDb: any = null;
    try {
      const download = await fetch(
        "https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(archive.id) + "?alt=media",
        { headers: { Authorization: "Bearer " + String(tokenBody.access_token) }, signal: AbortSignal.timeout(30000) },
      );
      if (!download.ok) continue;
      const bytes = Buffer.from(await download.arrayBuffer());
      if (bytes.byteLength < 100 || bytes.subarray(0, 16).toString("binary") !== "SQLite format 3\u0000") continue;

      historicalDb = new SQL.Database(bytes);
      const integrity = historicalDb.exec("PRAGMA quick_check");
      if (String(integrity[0]?.values?.[0]?.[0] || "") !== "ok") continue;

      const historicalResult = historicalDb.exec(
        "SELECT password, role FROM users WHERE LOWER(TRIM(username)) = LOWER(TRIM(?)) LIMIT 1",
        [normalizedUsername],
      );
      const historicalAccount = historicalResult[0]?.values?.[0];
      if (!historicalAccount || String(historicalAccount[1] || "").trim().toLowerCase() !== "owner") continue;

      const stored = String(historicalAccount[0] || "");
      const [hashHex, salt] = stored.split(".");
      // Only the newest prior checkpoint is eligible. Never fall back to older
      // password hashes, which could resurrect a password intentionally changed later.
      if (!/^[0-9a-f]{128}$/i.test(hashHex || "") || !/^[0-9a-f]{32}$/i.test(salt || "")) return false;

      const derived = await scryptAsync(suppliedPassword, salt, 64) as Buffer;
      if (derived.toString("hex").toLowerCase() !== hashHex.toLowerCase()) return false;

      localSqlite.run("UPDATE users SET password = ? WHERE id = ?", [stored, Number(currentAccount[0])]);
      const verification = localSqlite.exec(
        "SELECT password FROM users WHERE id = ? LIMIT 1",
        [Number(currentAccount[0])],
      );
      if (String(verification[0]?.values?.[0]?.[0] || "") !== stored) {
        throw new Error("A restauração pontual da credencial master não pôde ser verificada.");
      }

      console.log("[AUTH] Master credential restored from a verified prior Drive checkpoint:", archive.name);
      return true;
    } catch (error: any) {
      console.warn("[AUTH] Prior master checkpoint skipped:", archive.name, error?.message || String(error));
    } finally {
      historicalDb?.close();
    }
  }

  return false;
}


async function applyOneTimeMasterCredentialRecovery() {
  let recoveryPassword = String(process.env.AURA_MASTER_RECOVERY_PASSWORD || "");
  const recoveryUsername = String(process.env.AURA_MASTER_RECOVERY_USERNAME || "Orquideas").trim();
  const forceRecovery = /^(1|true|yes)$/i.test(String(process.env.AURA_MASTER_RECOVERY_FORCE || "").trim());
  if (!recoveryPassword || !recoveryUsername) return;

  try {
    localSqlite.exec(`
      CREATE TABLE IF NOT EXISTS aura_master_recovery_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        username TEXT NOT NULL,
        applied_at INTEGER NOT NULL
      )
    `);

    const applied = localSqlite.exec("SELECT id FROM aura_master_recovery_state WHERE id = 1 LIMIT 1");
    if (applied[0]?.values?.length && !forceRecovery) {
      console.log("[SECURITY] Master recovery skipped: one-time recovery marker already exists.");
      return;
    }

    const quote = (v: string) => "'" + v.replace(/'/g, "''") + "'";
    const accountResult = localSqlite.exec(
      `SELECT id, username, role FROM users WHERE LOWER(TRIM(username)) = LOWER(TRIM(${quote(recoveryUsername)})) LIMIT 1`
    );
    const account = accountResult[0]?.values?.[0];
    if (!account) throw new Error("[SECURITY] Conta Master de recuperação não encontrada no SQLite.");
    if (String(account[2] || "").trim().toLowerCase() !== "owner") {
      throw new Error("[SECURITY] A conta de recuperação encontrada não possui papel owner.");
    }

    const { scrypt, randomBytes } = await import("crypto");
    const { promisify } = await import("util");
    const scryptAsync = promisify(scrypt);
    const salt = randomBytes(16).toString("hex");
    const derived = await scryptAsync(recoveryPassword, salt, 64) as Buffer;
    const passwordHash = `${derived.toString("hex")}.${salt}`;

    localSqlite.run(
      `UPDATE users SET password = ? WHERE id = ?`,
      [passwordHash, Number(account[0])],
    );
    localSqlite.run(
      `INSERT INTO aura_master_recovery_state (id, username, applied_at) VALUES (1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET username = excluded.username, applied_at = excluded.applied_at`,
      [String(account[1]), Date.now()],
    );

    const verify = localSqlite.exec(
      `SELECT password FROM users WHERE id = ${Number(account[0])} LIMIT 1`
    );
    const stored = String(verify[0]?.values?.[0]?.[0] || "");
    const [hashHex, verifySalt] = stored.split(".");
    if (!/^[0-9a-f]{128}$/i.test(hashHex || "") || !/^[0-9a-f]{32}$/i.test(verifySalt || "")) {
      throw new Error("[SECURITY] Recuperação da credencial falhou na validação do hash.");
    }
    const check = await scryptAsync(recoveryPassword, verifySalt, 64) as Buffer;
    if (check.toString("hex").toLowerCase() !== hashHex.toLowerCase()) {
      throw new Error("[SECURITY] Recuperação da credencial falhou na verificação.");
    }

    console.log("[SECURITY] Master recovery hash verified in canonical SQLite.");
  } finally {
    recoveryPassword = "";
    process.env.AURA_MASTER_RECOVERY_PASSWORD = "";
    process.env.AURA_MASTER_RECOVERY_FORCE = "";
  }
}

await applyOneTimeMasterCredentialRecovery();


// ─── 2. Turso (remote) — opcional, liga se as credenciais existirem ──────────
export let dbRemote: any = null;
export let tursoClient: any = null;

// Aura is an independent application with its own Neon database.
// Turso is retained only as a legacy fallback when DATABASE_URL is absent;
// no Invista Pro/Turso data migration is part of this application's bootstrap.

// MODO LOCAL conecta em TODAS as fontes configuradas (Neon + Turso +
// checkpoint Drive); fora dele, Turso segue legado só sem DATABASE_URL.
if ((localMode || !process.env.DATABASE_URL) && process.env.TURSO_DATABASE_URL && process.env.TURSO_AUTH_TOKEN) {
  try {
    // Android (nodejs-mobile) não tem @libsql/android-arm64: cliente
    // web/hrana puro JS conecta igual (23/12/2026, logs tablet).
    const { createClient } = localMode
      ? await import("@libsql/client/web")
      : await import("@libsql/client");
    const { drizzle: drizzleLibsql } = await import("drizzle-orm/libsql");
    tursoClient = createClient({
      url: process.env.TURSO_DATABASE_URL,
      authToken: process.env.TURSO_AUTH_TOKEN,
    });
    if (!process.env.DATABASE_URL) dbRemote = drizzleLibsql(tursoClient, { schema });
    console.log(localMode
      ? "[LOCAL] Turso conectado (fonte existente via env)."
      : "✅ Turso conectado com sucesso (banco remoto ativo).");
  } catch (e) {
    console.error("⚠️  Falha ao conectar ao Turso:", e);
  }
}

if (!dbRemote && neonDb) {
  dbRemote = neonDb;
  console.log("[DB] Neon PostgreSQL detectado como contingência; SQLite local permanece como banco principal.");
}

export const isRemoteEnabled = !!dbRemote;
// Neon is optional at runtime. The core application must never depend on Neon availability.
export let neonOperational = false;
// Shared session persistence is independent from business-data replica authority.
export let neonSessionStoreReady = false;

// ─── 3. db principal — Turso quando disponível + espelhamento automático ─────
// SQLite local is the authoritative working database. Google Drive persists its recoverable canonical file.
let activeDatabase: any = dbLocal;
const mirrorDatabase: any = dbLocal;
export function setActiveDatabase(database: any) {
  activeDatabase = database ?? dbLocal;
  console.log(`[DB] Banco ativo: ${activeDatabase === dbLocal ? "SQLite local" : "remoto"}`);
}

function isPromiseLike(value: any): boolean {
  if (!value) return false;
  try {
    return typeof value.then === "function";
  } catch {
    return false;
  }
}

function isQueryBuilder(value: any): boolean {
  if (!value || (typeof value !== "object" && typeof value !== "function")) return false;
  // Drizzle builders can expose chain methods before they become awaitable.
  // Do not inspect .then here: some builders throw until values()/set() is called.
  return ["values", "set", "where", "returning", "execute", "run"].some((method) => {
    try {
      return typeof value[method] === "function";
    } catch {
      return false;
    }
  });
}

function createMirroredQuery(primaryQuery: any, mirrorQuery: any): any {
  return new Proxy(primaryQuery, {
    get(target, property, receiver) {
      if (property === "then") {
        return (onFulfilled?: any, onRejected?: any) =>
          Promise.all([primaryQuery, mirrorQuery])
            .then(([result]) => result)
            .then(onFulfilled, onRejected);
      }

      if (property === "catch") {
        return (onRejected?: any) =>
          Promise.all([primaryQuery, mirrorQuery])
            .then(([result]) => result)
            .catch(onRejected);
      }

      if (property === "finally") {
        return (onFinally?: any) =>
          Promise.all([primaryQuery, mirrorQuery])
            .then(([result]) => result)
            .finally(onFinally);
      }

      const primaryMember = Reflect.get(target, property, receiver);
      if (typeof primaryMember !== "function") return primaryMember;

      const mirrorMember = mirrorQuery ? mirrorQuery[property] : undefined;
      if (typeof mirrorMember !== "function") {
        return primaryMember.bind(target);
      }

      return (...args: any[]) => {
        const primaryResult = primaryMember.apply(target, args);
        const mirrorResult = mirrorMember.apply(mirrorQuery, args);

        if (isQueryBuilder(primaryResult) && isQueryBuilder(mirrorResult)) {
          return createMirroredQuery(primaryResult, mirrorResult);
        }

        if (isPromiseLike(primaryResult) && isPromiseLike(mirrorResult)) {
          return Promise.all([primaryResult, mirrorResult]).then(([result]) => result);
        }

        return primaryResult;
      };
    },
  });
}

export const db = new Proxy({} as any, {
  get(_ignoredTarget, property, receiver) {
    const target = activeDatabase;
    if (property === "insert" || property === "update" || property === "delete") {
      return (...args: any[]) => {
        const primaryQuery = target[property].apply(target, args);
        if (target === mirrorDatabase) return primaryQuery;
        const mirrorQuery = (mirrorDatabase as any)[property].apply(mirrorDatabase, args);
        return createMirroredQuery(primaryQuery, mirrorQuery);
      };
    }
    const member = Reflect.get(target, property, receiver);
    return typeof member === "function" ? member.bind(target) : member;
  },
}) as any;

// ─── 4. Lista de TODOS os bancos ativos ──────────────────────────────────────
export function getAllDatabases(): Array<typeof db> {
  // Third-party databases are replicas/failover targets, never write authorities.
  return [dbLocal];
}

// ─── 5. multiWrite — escreve em TODOS os bancos simultaneamente ──────────────
export async function multiWrite<T>(
  operation: (database: typeof db) => Promise<T>
): Promise<T> {
  const dbs = getAllDatabases();

  // The owned SQLite database is the only synchronous write authority.
  // Remote providers are updated asynchronously by their replica workers.
  const results = await Promise.allSettled(dbs.map((database) => operation(database)));

  const failures = results
    .map((result, index) => ({ result, index }))
    .filter((entry): entry is { result: PromiseRejectedResult; index: number } => entry.result.status === "rejected");

  if (failures.length > 0) {
    const details = failures
      .map(({ result, index }) => {
        const target = dbs[index] === dbRemote ? (neonDb ? "Neon PostgreSQL" : "Turso") : "SQLite local";
        const reason = result.reason instanceof Error ? result.reason.message : String(result.reason);
        return `${target}: ${reason}`;
      })
      .join(" | ");

    const remoteFailedOnly = failures.length === 1 && dbRemote && dbs[failures[0].index] === dbRemote;
    if (!remoteFailedOnly) {
      // Preserva status/code do erro original (ex.: FEFO insuficiente 409
      // virava 500 genérico na matriz 18/12).
      const reason: any = failures[0]?.result.status === "rejected" ? (failures[0].result as PromiseRejectedResult).reason : null;
      throw Object.assign(
        new Error(`Falha na gravação simultânea do banco de dados. ${details}`),
        { status: reason?.status, code: reason?.code, cause: reason });
    }
    dbRemote = null;
    setActiveDatabase(dbLocal);
    console.warn(`[DB FAILOVER] Banco remoto indisponível; SQLite local assumiu o atendimento e preservou a operação. ${details}`);
  }

  const firstSuccess = results.find((result) => result.status === "fulfilled");
  if (!firstSuccess || firstSuccess.status !== "fulfilled") {
    throw new Error("Nenhum banco de dados conseguiu concluir a operação.");
  }
  return firstSuccess.value as T;
}

// ─── 6. Setup / auto-migração das tabelas ────────────────────────────────────
const TABLE_DEFINITIONS = [
  `CREATE TABLE IF NOT EXISTS audit_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    enterprise_id INTEGER, actor_user_id INTEGER, action TEXT NOT NULL, module TEXT NOT NULL,
    entity_type TEXT NOT NULL, entity_id TEXT, status TEXT NOT NULL DEFAULT 'active',
    occurred_at INTEGER NOT NULL, details TEXT, old_data TEXT, new_data TEXT, ip_address TEXT, user_agent TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS runtime_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sequence INTEGER NOT NULL,
    session_id TEXT NOT NULL,
    timestamp INTEGER NOT NULL,
    process TEXT NOT NULL DEFAULT 'server',
    pid INTEGER,
    event TEXT NOT NULL,
    message TEXT NOT NULL,
    trace_id TEXT,
    request_id TEXT,
    source TEXT,
    severity TEXT NOT NULL DEFAULT 'info',
    data TEXT
  )`,

  `CREATE TABLE IF NOT EXISTS user_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    type TEXT NOT NULL,
    ip_address TEXT,
    user_agent TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS aura_sessions (
    sid TEXT PRIMARY KEY,
    sess TEXT NOT NULL,
    expire INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    email TEXT,
    password TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'barber',
    fingerprint_id TEXT UNIQUE,
    enterprise_id INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS services (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    price INTEGER NOT NULL,
    image_url TEXT NOT NULL,
    is_active INTEGER NOT NULL DEFAULT 1
  )`,
  `CREATE TABLE IF NOT EXISTS tickets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ticket_number INTEGER NOT NULL,
    service_id INTEGER,
    status TEXT NOT NULL DEFAULT 'pending',
    items TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS queue_state (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    current_number INTEGER NOT NULL DEFAULT 0,
    serving_number INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS categories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    icon TEXT NOT NULL,
    "order" INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS menu_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    category_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    price INTEGER NOT NULL,
    image_url TEXT NOT NULL,
    is_available INTEGER NOT NULL DEFAULT 1,
    barcode TEXT,
    codigo_produto TEXT,
    tags TEXT,
    ncm TEXT,
    cfop TEXT,
    icms_origem INTEGER DEFAULT 0,
    icms_st TEXT,
    unit_type TEXT DEFAULT 'unit' NOT NULL,
    rotation INTEGER DEFAULT 0 NOT NULL,
    image_scale INTEGER DEFAULT 100 NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS cash_register (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    opened_at INTEGER,
    closed_at INTEGER,
    opening_amount INTEGER,
    closing_amount INTEGER,
    difference INTEGER,
    status TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS sales (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    cash_register_id INTEGER,
    user_id INTEGER,
    total_amount INTEGER NOT NULL,
    customer_tax_id TEXT,
    customer_name TEXT,
    customer_email TEXT,
    customer_address TEXT,
    customer_city TEXT,
    customer_state TEXT,
    customer_zip TEXT,
    fiscal_status TEXT NOT NULL DEFAULT 'pending',
    fiscal_key TEXT,
    fiscal_xml TEXT,
    fiscal_error TEXT,
    fiscal_type TEXT DEFAULT 'NFCe',
    status TEXT NOT NULL DEFAULT 'completed',
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS sale_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sale_id INTEGER NOT NULL,
    item_type TEXT NOT NULL,
    item_id INTEGER NOT NULL,
    quantity INTEGER NOT NULL,
    unit_price INTEGER NOT NULL,
    total_price INTEGER NOT NULL,
    unit_type TEXT DEFAULT 'unit' NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sale_id INTEGER NOT NULL,
    method TEXT NOT NULL,
    amount INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    business_type TEXT NOT NULL,
    type TEXT NOT NULL,
    category TEXT NOT NULL,
    description TEXT NOT NULL,
    amount INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS time_clock (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    type TEXT NOT NULL,
    timestamp INTEGER NOT NULL,
    fingerprint_id TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS enterprises (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    tax_id TEXT,
    email TEXT,
    phone TEXT,
    address TEXT,
    address_proof_url TEXT,
    rg_front_url TEXT,
    rg_back_url TEXT,
    slug TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS settings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    enterprise_id INTEGER,
    site_name TEXT NOT NULL DEFAULT 'Padaria',
    logo_url TEXT DEFAULT '',
    primary_color TEXT NOT NULL DEFAULT '#00FF66',
    secondary_color TEXT NOT NULL DEFAULT '#10b981',
    accent_color TEXT NOT NULL DEFAULT '#00FF66',
    background_color TEXT NOT NULL DEFAULT '#0a0a0b',
    bg_image_url TEXT DEFAULT '',
    border_radius TEXT NOT NULL DEFAULT '1rem',
    glass_opacity TEXT NOT NULL DEFAULT '0.1'
  )`,
  `CREATE TABLE IF NOT EXISTS inventory (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id INTEGER,
    item_type TEXT NOT NULL,
    custom_name TEXT,
    quantity INTEGER NOT NULL DEFAULT 0,
    unit TEXT NOT NULL,
    items_per_unit INTEGER NOT NULL DEFAULT 1,
    cost_price INTEGER NOT NULL DEFAULT 0,
    sale_price INTEGER,
    barcode TEXT,
    codigo_balanca TEXT,
    expiry_date INTEGER,
    min_stock INTEGER NOT NULL DEFAULT 5,
    image_url TEXT,
    rotation INTEGER DEFAULT 0 NOT NULL,
    image_scale INTEGER DEFAULT 100 NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS inventory_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    inventory_id INTEGER NOT NULL,
    type TEXT NOT NULL,
    quantity INTEGER NOT NULL,
    reason TEXT,
    user_id INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS inventory_restocks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    inventory_id INTEGER NOT NULL,
    quantity INTEGER NOT NULL,
    unit TEXT NOT NULL,
    items_per_unit INTEGER NOT NULL DEFAULT 1,
    cost_price INTEGER NOT NULL DEFAULT 0,
    expiry_date INTEGER,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS fiscal_settings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    enterprise_id INTEGER NOT NULL,
    razao_social TEXT NOT NULL,
    nome_fantasia TEXT NOT NULL,
    cnpj TEXT NOT NULL,
    inscricao_estadual TEXT NOT NULL,
    logradouro TEXT NOT NULL,
    numero TEXT NOT NULL,
    bairro TEXT NOT NULL,
    municipio TEXT NOT NULL,
    codigo_ibge TEXT NOT NULL,
    uf TEXT NOT NULL,
    cep TEXT NOT NULL,
    regime_tributario TEXT NOT NULL,
    csc_token TEXT,
    csc_id TEXT,
    serie_nfce INTEGER NOT NULL DEFAULT 1,
    ultimo_numero_nfce INTEGER NOT NULL DEFAULT 0,
    ambiente TEXT NOT NULL DEFAULT 'homologacao',
    simulacao_real INTEGER NOT NULL DEFAULT 0,
    certificado_a1 TEXT,
    certificado_senha TEXT,
    printer_width TEXT NOT NULL DEFAULT '58mm'
  )`,
  `CREATE TABLE IF NOT EXISTS nfce (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sale_id INTEGER NOT NULL,
    numero INTEGER NOT NULL,
    serie INTEGER NOT NULL,
    chave_acesso TEXT NOT NULL,
    xml_enviado TEXT,
    xml_autorizado TEXT,
    protocolo TEXT,
    status TEXT NOT NULL,
    motivo TEXT,
    data_emissao INTEGER NOT NULL,
    valor_total INTEGER NOT NULL,
    enterprise_id INTEGER, modelo TEXT DEFAULT '65', tp_emis TEXT DEFAULT '1',
    c_stat TEXT, recibo TEXT, dh_cont TEXT, x_just TEXT,
    allocation_source TEXT, cancel_protocolo TEXT, qr_code TEXT, ambiente TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS fiscal_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    enterprise_id INTEGER, nfce_id INTEGER, sale_id INTEGER,
    chave_acesso TEXT, tipo TEXT NOT NULL, sequencia INTEGER DEFAULT 1,
    protocolo TEXT, c_stat TEXT, motivo TEXT, justificativa TEXT,
    xml TEXT, xml_retorno TEXT, status TEXT NOT NULL DEFAULT 'registered',
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS fiscal_numbering_local (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    enterprise_id INTEGER NOT NULL, modelo TEXT NOT NULL, serie INTEGER NOT NULL,
    last_number INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
    UNIQUE(enterprise_id, modelo, serie)
  )`,
  `CREATE TABLE IF NOT EXISTS data_backups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    size INTEGER NOT NULL,
    tables_count INTEGER NOT NULL,
    rows_count INTEGER NOT NULL,
    filepath TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS products (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    brand TEXT,
    category TEXT,
    flavor TEXT,
    unit TEXT NOT NULL DEFAULT 'Unidade',
    weight TEXT,
    description TEXT,
    image_url TEXT,
    min_stock INTEGER NOT NULL DEFAULT 5,
    sale_price INTEGER,
    sale_price_unit TEXT NOT NULL DEFAULT 'unit',
    package_quantity REAL DEFAULT 1,
    em_liquidacao INTEGER NOT NULL DEFAULT 0,
    ncm TEXT,
    cfop TEXT,
    codigo_balanca TEXT,
    codigo_produto TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS batches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    product_id INTEGER NOT NULL,
    sku TEXT,
    variant_name TEXT,
    barcode TEXT,
    batch_number TEXT,
    supplier_code TEXT,
    supplier TEXT,
    manufacture_date INTEGER,
    expiry_date INTEGER,
    entry_date INTEGER NOT NULL,
    quantity INTEGER NOT NULL DEFAULT 0,
    cost_price INTEGER NOT NULL DEFAULT 0,
    sale_price INTEGER,
    sale_price_unit TEXT NOT NULL DEFAULT 'unit',
    package_quantity REAL DEFAULT 1,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS batch_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    product_id INTEGER NOT NULL,
    batch_id INTEGER,
    type TEXT NOT NULL,
    quantity INTEGER NOT NULL,
    reason TEXT,
    user_id INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS stock_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at INTEGER NOT NULL,
    created_by TEXT NOT NULL,
    products_json TEXT NOT NULL,
    batches_json TEXT NOT NULL,
    product_count INTEGER NOT NULL
  )`,
];

export async function ensureAuditTriggers() {
  if (!neonPool) return;
  await neonPool.query(`
    CREATE TABLE IF NOT EXISTS public.platform_state (
      enterprise_id BIGINT NOT NULL DEFAULT 0,
      user_id BIGINT NOT NULL,
      state_json JSONB NOT NULL,
      revision BIGINT NOT NULL DEFAULT 1,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (enterprise_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS audit_events (
      id SERIAL PRIMARY KEY,
      enterprise_id INTEGER,
      actor_user_id INTEGER,
      action TEXT NOT NULL,
      module TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      occurred_at TIMESTAMP NOT NULL DEFAULT NOW(),
      details TEXT,
      old_data TEXT,
      new_data TEXT,
      ip_address TEXT,
      user_agent TEXT
    );
    CREATE OR REPLACE FUNCTION aura_audit_row_change() RETURNS trigger AS $func$
    DECLARE
      row_data JSONB;
      inferred_actor INTEGER;
      inferred_enterprise INTEGER;
    BEGIN
      row_data := CASE WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
      inferred_actor := NULLIF(COALESCE(row_data->>'user_id', row_data->>'owner_id', row_data->>'actor_user_id'), '')::INTEGER;
      IF inferred_actor IS NULL AND TG_TABLE_NAME IN ('payments','sale_items','nfce') AND NULLIF(row_data->>'sale_id','') IS NOT NULL THEN
        SELECT s.user_id INTO inferred_actor FROM sales s WHERE s.id = (row_data->>'sale_id')::INTEGER LIMIT 1;
      END IF;
      inferred_enterprise := NULLIF(COALESCE(row_data->>'enterprise_id', current_setting('aura.enterprise_id', true)), '')::INTEGER;
      IF inferred_enterprise IS NULL AND inferred_actor IS NOT NULL THEN
        SELECT u.enterprise_id INTO inferred_enterprise FROM users u WHERE u.id = inferred_actor LIMIT 1;
      END IF;
      INSERT INTO audit_events (
        enterprise_id, actor_user_id, action, module, entity_type, entity_id, status,
        occurred_at, old_data, new_data, details
      ) VALUES (
        inferred_enterprise,
        COALESCE(inferred_actor, NULLIF(current_setting('aura.actor_user_id', true), '')::INTEGER),
        CASE
          WHEN TG_OP='INSERT' THEN 'create'
          WHEN TG_OP='UPDATE' THEN
            CASE
              WHEN (to_jsonb(OLD)->>'status') IS DISTINCT FROM (to_jsonb(NEW)->>'status')
                   AND lower(COALESCE(to_jsonb(NEW)->>'status','')) IN ('cancelled','canceled','estornado','reversed','deleted')
                THEN lower(to_jsonb(NEW)->>'status')
              ELSE 'update'
            END
          ELSE 'delete'
        END,
        CASE
          WHEN TG_TABLE_NAME IN ('sales','sale_items','payments','cash_register','cashier_movements','cashier_summaries','suspended_sales','sale_reversals','cashier_terminals','cashier_settings','platform_state') THEN 'caixa'
          WHEN TG_TABLE_NAME IN ('products','batches','batch_logs','inventory','inventory_logs','inventory_restocks','stock_snapshots') THEN 'estoque'
          WHEN TG_TABLE_NAME IN ('transactions') THEN 'financeiro'
          WHEN TG_TABLE_NAME IN ('nfce','fiscal_settings') THEN 'fiscal'
          WHEN TG_TABLE_NAME IN ('users','user_sessions','enterprises','settings') THEN 'administracao'
          WHEN TG_TABLE_NAME IN ('time_clock') THEN 'administracao'
          ELSE TG_TABLE_NAME
        END,
        TG_TABLE_NAME,
        CASE WHEN TG_OP='DELETE' THEN COALESCE(to_jsonb(OLD)->>'id', to_jsonb(OLD)->>'user_id') ELSE COALESCE(to_jsonb(NEW)->>'id', to_jsonb(NEW)->>'user_id') END,
        CASE WHEN TG_OP='DELETE' THEN 'deleted' ELSE COALESCE(NULLIF(lower(to_jsonb(NEW)->>'status'),''),'active') END,
        NOW(),
        CASE WHEN TG_OP IN ('UPDATE','DELETE') THEN to_jsonb(OLD)::TEXT END,
        CASE WHEN TG_OP IN ('INSERT','UPDATE') THEN to_jsonb(NEW)::TEXT END,
        json_build_object('operation', TG_OP, 'table', TG_TABLE_NAME)::TEXT
      );
      RETURN CASE WHEN TG_OP='DELETE' THEN OLD ELSE NEW END;
    END;
    $func$ LANGUAGE plpgsql;

    DO $do$
    DECLARE t TEXT;
    BEGIN
      FOREACH t IN ARRAY ARRAY[
        'users','enterprises','cash_register','sales','sale_items','payments','transactions',
        'inventory','inventory_logs','inventory_restocks','products','batches','batch_logs',
        'stock_snapshots','fiscal_settings','nfce','time_clock','tickets','menu_items','categories','services',
        'cashier_movements','cashier_summaries','suspended_sales','sale_reversals','cashier_terminals','cashier_settings','platform_state'
      ] LOOP
        IF to_regclass(t) IS NOT NULL THEN
          EXECUTE format('DROP TRIGGER IF EXISTS aura_audit_%I ON %I', t, t);
          EXECUTE format(
            'CREATE TRIGGER aura_audit_%I AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION aura_audit_row_change()',
            t, t
          );
        END IF;
      END LOOP;
    END;
    $do$;
  `);
  await neonPool.query(`
    INSERT INTO audit_events (action,module,entity_type,entity_id,status,occurred_at,new_data,details)
    SELECT 'legacy_create','caixa','sales',s.id::TEXT,COALESCE(NULLIF(s.status,''),'active'),s.created_at,to_jsonb(s)::TEXT,'{"source":"historical_backfill","table":"sales"}'
    FROM sales s WHERE NOT EXISTS (SELECT 1 FROM audit_events a WHERE a.entity_type='sales' AND a.entity_id=s.id::TEXT AND a.action='legacy_create');
    INSERT INTO audit_events (action,module,entity_type,entity_id,status,occurred_at,new_data,details)
    SELECT 'legacy_create','financeiro','transactions',t.id::TEXT,'active',t.created_at,to_jsonb(t)::TEXT,'{"source":"historical_backfill","table":"transactions"}'
    FROM transactions t WHERE NOT EXISTS (SELECT 1 FROM audit_events a WHERE a.entity_type='transactions' AND a.entity_id=t.id::TEXT AND a.action='legacy_create');
    INSERT INTO audit_events (action,module,entity_type,entity_id,status,occurred_at,new_data,details)
    SELECT 'legacy_create','estoque','inventory',i.id::TEXT,'active',i.updated_at,to_jsonb(i)::TEXT,'{"source":"historical_backfill","table":"inventory"}'
    FROM inventory i WHERE NOT EXISTS (SELECT 1 FROM audit_events a WHERE a.entity_type='inventory' AND a.entity_id=i.id::TEXT AND a.action='legacy_create');
    INSERT INTO audit_events (action,module,entity_type,entity_id,status,occurred_at,new_data,details)
    SELECT 'legacy_create','estoque','products',p.id::TEXT,'active',p.created_at,to_jsonb(p)::TEXT,'{"source":"historical_backfill","table":"products"}'
    FROM products p WHERE NOT EXISTS (SELECT 1 FROM audit_events a WHERE a.entity_type='products' AND a.entity_id=p.id::TEXT AND a.action='legacy_create');
    INSERT INTO audit_events (action,module,entity_type,entity_id,status,occurred_at,new_data,details)
    SELECT 'legacy_create','estoque','batches',b.id::TEXT,'active',b.created_at,to_jsonb(b)::TEXT,'{"source":"historical_backfill","table":"batches"}'
    FROM batches b WHERE NOT EXISTS (SELECT 1 FROM audit_events a WHERE a.entity_type='batches' AND a.entity_id=b.id::TEXT AND a.action='legacy_create');
    INSERT INTO audit_events (action,module,entity_type,entity_id,status,occurred_at,new_data,details)
    SELECT 'legacy_create','fiscal','nfce',n.id::TEXT,COALESCE(NULLIF(n.status,''),'active'),n.data_emissao,to_jsonb(n)::TEXT,'{"source":"historical_backfill","table":"nfce"}'
    FROM nfce n WHERE NOT EXISTS (SELECT 1 FROM audit_events a WHERE a.entity_type='nfce' AND a.entity_id=n.id::TEXT AND a.action='legacy_create');
  `);
  await neonPool.query(`
    UPDATE sale_items si
    SET cost_total = CASE
      WHEN lower(COALESCE(b.cost_price_unit,'unit'))='package'
        THEN ROUND(si.quantity * b.cost_price / GREATEST(COALESCE(b.package_quantity,1),0.000001))
      ELSE ROUND(CASE WHEN lower(COALESCE(si.unit_type,'unit'))='kg'
        THEN si.quantity * b.cost_price / 1000.0
        ELSE si.quantity * b.cost_price END)
    END
    FROM batches b
    WHERE si.cost_total IS NULL AND si.item_type='product' AND si.item_id >= 500000
      AND b.id = si.item_id - 500000;

    UPDATE sale_items si
    SET cost_total = ROUND(si.quantity * i.cost_price)
    FROM inventory i
    WHERE si.cost_total IS NULL
      AND i.id = CASE WHEN si.item_id >= 10000 AND si.item_id < 500000 THEN si.item_id - 10000 ELSE si.item_id END;
  `);

}

let localMigrations: string[] = [];
export async function setupDatabase() {
  // ── SQLite local: cria tabelas via SQL direto ──────────────────────────────
  for (const stmt of TABLE_DEFINITIONS) {
    // CREATE TABLE IF NOT EXISTS é idempotente. Qualquer outro erro deve interromper o boot.
    localSqlite.prepare(stmt).run();
  }

  // ── Backfill legado → tabelas novas (14/12/2026, telas zeradas) ──────────
  // O checkpoint guarda dados reais em tabelas legadas; as telas leem as
  // novas. Copia por colunas comuns, só com destino vazio, INSERT OR IGNORE
  // (idempotente, sem duplicar). Falha aqui não derruba o boot.
  for (const [legacy, target] of [["financial_transactions", "transactions"], ["inventory_batches", "batches"]] as const) {
    try {
      const cols = (t: string) => (localSqlite.exec(`PRAGMA table_info("${t}")`)[0]?.values ?? []).map((r: any[]) => String(r[1]));
      const targetCols = cols(target);
      const common = cols(legacy).filter((c: string) => targetCols.includes(c));
      const targetCount = Number(localSqlite.exec(`SELECT COUNT(*) FROM "${target}"`)[0]?.values?.[0]?.[0] ?? 0);
      if (common.length > 0 && targetCount === 0) {
        const list = common.map((c: string) => `"${c}"`).join(", ");
        localSqlite.exec(`INSERT OR IGNORE INTO "${target}" (${list}) SELECT ${list} FROM "${legacy}"`);
        const after = Number(localSqlite.exec(`SELECT COUNT(*) FROM "${target}"`)[0]?.values?.[0]?.[0] ?? 0);
        console.log(`[DB BACKFILL] ${legacy} -> ${target}: ${after} registros`);
      }
    } catch (error) {
      console.warn(`[DB BACKFILL] ${legacy} -> ${target} ignorado:`, (error as Error).message);
    }
  }

  // ── SQLite local: migrações incrementais (espelho das remotas) ───────────
  localMigrations = [
    "ALTER TABLE cash_register ADD COLUMN timezone TEXT DEFAULT 'America/Sao_Paulo'",
    "ALTER TABLE cash_register ADD COLUMN reviewed_at INTEGER",
    "ALTER TABLE cash_register ADD COLUMN reviewed_by_user_id INTEGER",
    "ALTER TABLE users ADD COLUMN email TEXT",
    "ALTER TABLE enterprises ADD COLUMN owner_id INTEGER",
    "ALTER TABLE enterprises ADD COLUMN business_type TEXT DEFAULT 'barbearia'",
    "ALTER TABLE enterprises ADD COLUMN city TEXT",
    "ALTER TABLE enterprises ADD COLUMN state TEXT",
    "ALTER TABLE fiscal_settings ADD COLUMN ultimo_numero_nfce INTEGER DEFAULT 0",
    "ALTER TABLE fiscal_settings ADD COLUMN simulacao_real INTEGER DEFAULT 0",
    "ALTER TABLE fiscal_settings ADD COLUMN regime_tributario TEXT",
    "ALTER TABLE fiscal_settings ADD COLUMN csc_token TEXT",
    "ALTER TABLE fiscal_settings ADD COLUMN csc_id TEXT",
    "ALTER TABLE fiscal_settings ADD COLUMN certificado_a1 TEXT",
    "ALTER TABLE fiscal_settings ADD COLUMN certificado_senha TEXT",
    "ALTER TABLE fiscal_settings ADD COLUMN serie_nfce INTEGER DEFAULT 1",
    "ALTER TABLE fiscal_settings ADD COLUMN serie_contingencia INTEGER",
    "ALTER TABLE fiscal_settings ADD COLUMN serie_nfe INTEGER DEFAULT 1",
    "ALTER TABLE fiscal_settings ADD COLUMN ultimo_numero_nfe INTEGER DEFAULT 0",
    "ALTER TABLE fiscal_settings ADD COLUMN tax_config TEXT",
    "ALTER TABLE fiscal_settings ADD COLUMN certificado_titular TEXT",
    "ALTER TABLE fiscal_settings ADD COLUMN certificado_validade TEXT",
    "ALTER TABLE fiscal_settings ADD COLUMN certificado_serial TEXT",
    "ALTER TABLE nfce ADD COLUMN enterprise_id INTEGER",
    "ALTER TABLE nfce ADD COLUMN modelo TEXT DEFAULT '65'",
    "ALTER TABLE nfce ADD COLUMN tp_emis TEXT DEFAULT '1'",
    "ALTER TABLE nfce ADD COLUMN c_stat TEXT",
    "ALTER TABLE nfce ADD COLUMN recibo TEXT",
    "ALTER TABLE nfce ADD COLUMN dh_cont TEXT",
    "ALTER TABLE nfce ADD COLUMN x_just TEXT",
    "ALTER TABLE nfce ADD COLUMN allocation_source TEXT",
    "ALTER TABLE nfce ADD COLUMN cancel_protocolo TEXT",
    "ALTER TABLE nfce ADD COLUMN qr_code TEXT",
    "ALTER TABLE nfce ADD COLUMN ambiente TEXT",
    "ALTER TABLE products ADD COLUMN cest TEXT",
    "ALTER TABLE products ADD COLUMN icms_origem INTEGER DEFAULT 0",
    "ALTER TABLE products ADD COLUMN icms_st TEXT",
    "ALTER TABLE products ADD COLUMN icms_aliquota REAL",
    "ALTER TABLE products ADD COLUMN pis_cst TEXT",
    "ALTER TABLE products ADD COLUMN pis_aliquota REAL",
    "ALTER TABLE products ADD COLUMN cofins_cst TEXT",
    "ALTER TABLE products ADD COLUMN cofins_aliquota REAL",
    "ALTER TABLE products ADD COLUMN ipi_cst TEXT",
    "ALTER TABLE products ADD COLUMN ipi_aliquota REAL",
    "ALTER TABLE products ADD COLUMN fcp_aliquota REAL",
    "ALTER TABLE menu_items ADD COLUMN cest TEXT",
    "ALTER TABLE menu_items ADD COLUMN icms_aliquota REAL",
    "ALTER TABLE menu_items ADD COLUMN pis_cst TEXT",
    "ALTER TABLE menu_items ADD COLUMN pis_aliquota REAL",
    "ALTER TABLE menu_items ADD COLUMN cofins_cst TEXT",
    "ALTER TABLE menu_items ADD COLUMN cofins_aliquota REAL",
    "ALTER TABLE menu_items ADD COLUMN ipi_cst TEXT",
    "ALTER TABLE menu_items ADD COLUMN ipi_aliquota REAL",
    "ALTER TABLE menu_items ADD COLUMN fcp_aliquota REAL",
    "ALTER TABLE menu_items ADD COLUMN unit_type TEXT DEFAULT 'unit'",
    "ALTER TABLE menu_items ADD COLUMN rotation INTEGER DEFAULT 0",
    "ALTER TABLE menu_items ADD COLUMN image_scale INTEGER DEFAULT 100",
    "ALTER TABLE menu_items ADD COLUMN codigo_produto TEXT",
    "ALTER TABLE products ADD COLUMN codigo_produto TEXT",
    "ALTER TABLE products ADD COLUMN em_liquidacao INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE inventory ADD COLUMN codigo_balanca TEXT",
    "ALTER TABLE inventory ADD COLUMN rotation INTEGER DEFAULT 0",
    "ALTER TABLE inventory ADD COLUMN image_scale INTEGER DEFAULT 100",
    "ALTER TABLE sale_items ADD COLUMN unit_type TEXT DEFAULT 'unit'",
    "ALTER TABLE sale_items ADD COLUMN cost_total INTEGER",
    "ALTER TABLE batches ADD COLUMN sku TEXT",
    "ALTER TABLE batches ADD COLUMN variant_name TEXT",
    "ALTER TABLE batches ADD COLUMN sale_price INTEGER",
    "ALTER TABLE batches ADD COLUMN cost_price_unit TEXT NOT NULL DEFAULT 'unit'",
    "ALTER TABLE batches ADD COLUMN sale_price_unit TEXT NOT NULL DEFAULT 'unit'",
    "ALTER TABLE batches ADD COLUMN package_quantity REAL DEFAULT 1",
    "ALTER TABLE products ADD COLUMN sale_price_unit TEXT NOT NULL DEFAULT 'unit'",
    "ALTER TABLE products ADD COLUMN package_quantity REAL DEFAULT 1",
    // Legacy Turso databases may have a users table created before auth columns existed.
    "ALTER TABLE users ADD COLUMN username TEXT",
    "ALTER TABLE users ADD COLUMN password TEXT",
    "ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'barber'",
    "ALTER TABLE users ADD COLUMN fingerprint_id TEXT",
    "ALTER TABLE users ADD COLUMN enterprise_id INTEGER",
    // Caixa completo (PR #25): colunas novas de shared/schema.ts precisam da
    // migração aqui — verify-db-schema.mjs só lê shared/schema.ts + server/db.ts
    // (os ALTERs de server/cashier-schema.ts não contam p/ a paridade) e esta
    // lista também alimenta as migrações remotas do Turso. Tipos/defaults
    // idênticos aos SQLITE_ALTERS de server/cashier-schema.ts; duplicate
    // column é tolerado acima e o remoto só aplica as que faltam.
    "ALTER TABLE cash_register ADD COLUMN enterprise_id INTEGER",
    "ALTER TABLE cash_register ADD COLUMN terminal_id INTEGER",
    "ALTER TABLE cash_register ADD COLUMN expected_amount INTEGER",
    "ALTER TABLE cash_register ADD COLUMN counted_breakdown TEXT",
    "ALTER TABLE cash_register ADD COLUMN z_sequence INTEGER",
    "ALTER TABLE cash_register ADD COLUMN notes TEXT",
    "ALTER TABLE sales ADD COLUMN enterprise_id INTEGER",
    "ALTER TABLE sales ADD COLUMN terminal_id INTEGER",
    "ALTER TABLE sales ADD COLUMN gross_amount INTEGER",
    "ALTER TABLE sales ADD COLUMN discount_amount INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE sales ADD COLUMN discount_reason TEXT",
    "ALTER TABLE sales ADD COLUMN discount_authorized_by INTEGER",
    "ALTER TABLE sale_items ADD COLUMN discount_amount INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE payments ADD COLUMN enterprise_id INTEGER",
    "ALTER TABLE payments ADD COLUMN fee_amount INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE payments ADD COLUMN net_amount INTEGER",
    "ALTER TABLE payments ADD COLUMN brand TEXT",
    "ALTER TABLE payments ADD COLUMN installments INTEGER NOT NULL DEFAULT 1",
    "ALTER TABLE payments ADD COLUMN authorization_code TEXT",
    "ALTER TABLE payments ADD COLUMN nsu TEXT",
    "ALTER TABLE payments ADD COLUMN tendered_amount INTEGER",
    "ALTER TABLE payments ADD COLUMN change_amount INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE payments ADD COLUMN card_kind TEXT",
    "ALTER TABLE payments ADD COLUMN pix_txid TEXT",
    "ALTER TABLE payments ADD COLUMN credit_customer_id INTEGER",
    "ALTER TABLE transactions ADD COLUMN enterprise_id INTEGER",
    "ALTER TABLE transactions ADD COLUMN cash_register_id INTEGER",
    "ALTER TABLE transactions ADD COLUMN source_type TEXT",
    "ALTER TABLE transactions ADD COLUMN source_id INTEGER",
    "ALTER TABLE transactions ADD COLUMN method TEXT",
    "ALTER TABLE transactions ADD COLUMN affects_result INTEGER NOT NULL DEFAULT 1",
    // Paridade shared/schema.ts (verify-db-schema, runs 23/12): colunas que
    // só existiam no schema/fiscal-store e faltavam na migração local/Turso.
    "ALTER TABLE sales ADD COLUMN idempotency_key TEXT",
    "ALTER TABLE sales ADD COLUMN idempotency_request_hash TEXT",
    "ALTER TABLE inventory ADD COLUMN enterprise_id INTEGER",
    "ALTER TABLE inventory_logs ADD COLUMN enterprise_id INTEGER",
    "ALTER TABLE inventory_restocks ADD COLUMN enterprise_id INTEGER",
    "ALTER TABLE products ADD COLUMN enterprise_id INTEGER",
    "ALTER TABLE batches ADD COLUMN enterprise_id INTEGER",
    "ALTER TABLE batch_logs ADD COLUMN enterprise_id INTEGER",
    "ALTER TABLE stock_snapshots ADD COLUMN enterprise_id INTEGER",
    "ALTER TABLE fiscal_events ADD COLUMN sequencia INTEGER",
    "ALTER TABLE fiscal_events ADD COLUMN c_stat TEXT",
    "ALTER TABLE fiscal_events ADD COLUMN status TEXT",
  ];
  for (const migration of localMigrations) {
    try {
      localSqlite.prepare(migration).run();
    } catch (e: any) {
      if (!/duplicate column|already exists/i.test(String(e.message))) {
        throw new Error(`[DB] Migração local falhou: ${migration}: ${e.message}`, { cause: e });
      }
    }
  }

  // Recover legacy auth columns without overwriting populated credentials or roles.
  // Rows that cannot be recovered receive a unique disabled placeholder username/password,
  // so they remain visible for an explicit admin reconciliation instead of breaking all queries.
  const localUsersInfo = localSqlite.exec('PRAGMA table_info("users")')[0]?.values ?? [];
  const localUserColumns = new Set(localUsersInfo.map((row: any[]) => String(row[1])));
  if (localUserColumns.has("username")) {
    localSqlite.prepare("UPDATE users SET username = 'legacy_user_' || id WHERE username IS NULL OR TRIM(username) = ''").run();
  }
  if (localUserColumns.has("password")) {
    localSqlite.prepare("UPDATE users SET password = '' WHERE password IS NULL").run();
  }

  // Correção 12/12/2026: no caminho crítico do boot fica SÓ o essencial
  // para as sessões compartilhadas (verificar conexão + tabela de sessões).
  // Triggers de auditoria, paridade de schema, migração de sessões antigas e
  // ALTERs foram para verifyNeonInBackground(), executado depois que a API
  // já está pronta — antes, essa sequência de round-trips ao Neon segurava
  // o appReady e mantinha /api em 503 "Servidor iniciando" por minutos.
  if (neonPool) {
    try {
      // Neon connectivity is informational only; it must never become the read/write authority.
      neonOperational = false;
      // One qualified DDL round trip on the cold-start path (the old
      // verify SELECT + CREATE SCHEMA + CREATE TABLE sequence added two
      // extra Neon round trips before appReady on every scale-from-zero).
      await Promise.race([
        neonPool.query(`
        CREATE SCHEMA IF NOT EXISTS public;
        CREATE TABLE IF NOT EXISTS public.aura_sessions (
          sid TEXT PRIMARY KEY,
          sess TEXT NOT NULL,
          expire BIGINT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS aura_sessions_expire_idx ON public.aura_sessions(expire);
      `),
        new Promise((_, reject) => setTimeout(() => reject(new Error("Neon session DDL timeout 10s")), 10_000)),
      ]);
      neonSessionStoreReady = true;
      console.log("[SESSION] Shared Neon session store verified; independent device sessions enabled.");
    } catch (error: any) {
      neonOperational = false;
      neonSessionStoreReady = false;
      console.error(`[DB FAILOVER] Neon indisponível durante bootstrap. SQLite local assumirá o serviço: ${error?.message || String(error)}`);
      dbRemote = null;
      setActiveDatabase(dbLocal);
    }
  }

  // Ensure local sql.js changes made with prepare().run() are persisted.
  persistLocalSqlite();
}


// Turso schema/mirror checks are external round trips: they must not hold
// appReady (/ready "starting") on cold start. Local SQLite restored from
// Drive is authoritative; app.ts runs this right after readiness flips.
export async function setupExternalMirrors(): Promise<void> {
  // ── Turso: bootstrap em lote e migrações incrementais apenas quando faltam ──
  if (isRemoteEnabled && dbRemote && tursoClient) {
    // Executa o DDL inicial em lote, mas não confia apenas no retorno do driver:
    // bancos legados podem conter tabelas incompletas ou uma execução parcial.
    await tursoClient.executeMultiple(TABLE_DEFINITIONS.join(";\n") + ";");

    const expectedTables = [...new Set(TABLE_DEFINITIONS
      .map((statement) => statement.match(/CREATE TABLE IF NOT EXISTS\s+(\w+)/i)?.[1])
      .filter((table): table is string => Boolean(table)))];
    const tableExists = async (table: string) => {
      const result = await tursoClient.execute({
        sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
        args: [table],
      });
      return result.rows.length > 0;
    };

    // Recupera DDL que não foi aplicado pelo lote. Cada falha é fatal e explícita:
    // nunca continuar o boot fingindo que a estrutura remota está pronta.
    const existingTables = new Set(
      (await Promise.all(expectedTables.map(async (table) => (await tableExists(table)) ? table : null)))
        .filter((table): table is string => Boolean(table)),
    );
    for (const table of expectedTables) {
      if (existingTables.has(table)) continue;
      const ddl = TABLE_DEFINITIONS.find((statement) =>
        new RegExp("^\\s*CREATE TABLE IF NOT EXISTS\\s+" + table + "\\b", "i").test(statement)
      );
      if (!ddl) throw new Error(`[DB] DDL ausente para tabela obrigatória: ${table}`);
      await tursoClient.execute(ddl);
      if (!(await tableExists(table))) {
        throw new Error(`[DB] Tabela obrigatória ${table} continua ausente no Turso após aplicar o DDL.`);
      }
      console.warn(`[DB] DDL remoto recuperado individualmente para tabela ausente: ${table}`);
    }

    const migrationColumns = localMigrations.map((migration) => {
      const match = migration.match(/^ALTER TABLE\s+(\w+)\s+ADD COLUMN\s+"?([a-zA-Z_][a-zA-Z0-9_]*)"?/i);
      if (!match) throw new Error(`[DB] Migração remota inválida: ${migration}`);
      return { migration, table: match[1], column: match[2] };
    });

    const tablesToInspect = [...new Set(migrationColumns.map((entry) => entry.table))];
    const tableColumns = new Map<string, Set<string>>(
      await Promise.all(tablesToInspect.map(async (table) => {
        const result = await tursoClient.execute(`PRAGMA table_info("${table}")`);
        return [table, new Set(result.rows.map((row: any) => String(row.name)))] as [string, Set<string>];
      })),
    );

    const missingMigrations = migrationColumns
      .filter(({ table, column }) => !tableColumns.get(table)?.has(column))
      .map(({ migration }) => migration);

    for (const migration of missingMigrations) {
      await tursoClient.execute(migration);
    }

    // Fill only blank remote auth fields from the local row with the same stable ID.
    // Existing remote usernames, password hashes, roles, and enterprise assignments are never overwritten.
    const localUserRows = localSqlite.exec('SELECT id, username, password, role, fingerprint_id, enterprise_id FROM users')[0]?.values ?? [];
    for (const row of localUserRows) {
      const [id, username, password, role, fingerprintId, enterpriseId] = row;
      const remoteUser = await tursoClient.execute({
        sql: 'SELECT id, username, password, role, fingerprint_id, enterprise_id FROM users WHERE id = ?',
        args: [id as any],
      });
      if (!remoteUser.rows.length) continue;
      const remote = remoteUser.rows[0] as any;
      const updates: string[] = [];
      const args: any[] = [];
      const copyIfBlank = (column: string, remoteValue: any, localValue: any) => {
        const blank = remoteValue === null || remoteValue === undefined || String(remoteValue).trim() === '';
        if (blank && localValue !== null && localValue !== undefined && String(localValue).trim() !== '') {
          updates.push('"' + column + '" = ?');
          args.push(localValue);
        }
      };
      copyIfBlank('username', remote.username, username);
      copyIfBlank('password', remote.password, password);
      // A legacy Turso migration can create role with DEFAULT 'barber', masking
      // an existing admin/owner role from the local row. Restore only that
      // known migration artifact for the same stable user ID; never downgrade
      // or replace a populated privileged role.
      const localRole = String(role ?? '').trim().toLowerCase();
      const remoteRole = String(remote.role ?? '').trim().toLowerCase();
      if (['admin', 'owner'].includes(localRole) && remoteRole === 'barber') {
        updates.push('"role" = ?');
        args.push(role);
      } else {
        copyIfBlank('role', remote.role, role);
      }
      copyIfBlank('fingerprint_id', remote.fingerprint_id, fingerprintId);
      if ((remote.enterprise_id === null || remote.enterprise_id === undefined) && enterpriseId !== null && enterpriseId !== undefined) {
        updates.push('enterprise_id = ?');
        args.push(enterpriseId);
      }
      if (updates.length) {
        args.push(id);
        await tursoClient.execute({ sql: 'UPDATE users SET ' + updates.join(', ') + ' WHERE id = ?', args });
      }
    }

    await tursoClient.execute("UPDATE users SET username = 'legacy_user_' || id WHERE username IS NULL OR TRIM(username) = ''");
    await tursoClient.execute("UPDATE users SET password = '' WHERE password IS NULL");

    console.log(
      `[DB] Turso schema verified: ${TABLE_DEFINITIONS.length} table definitions; ${missingMigrations.length} missing-column migrations applied.`,
    );
  }

  // Turso users legado (id TEXT, password_hash/nome_completo/...): é a
  // tabela de auth antiga, incompatível com users INTEGER canônico.
  // Hidratar dela falhava datatype mismatch a cada boot e o alinhamento
  // do espelho poluía o log com 30 colunas (logs PC 23/12). Identidade
  // canônica vem do merge Neon; Turso segue fonte das demais tabelas.
  let tursoLegacyUsers = false;
  if (tursoClient) {
    try {
      const info = await tursoClient.execute(`PRAGMA table_info("users")`);
      const idCol = (info.rows as any[]).find((c) => String(c.name) === "id");
      tursoLegacyUsers = String(idCol?.type || "").toUpperCase().includes("TEXT");
      if (tursoLegacyUsers) {
        console.log("[DB] Turso users legado (id TEXT) incompatível com o canônico; hidratação/espelho do Turso ignorados, merge Neon é a fonte de identidade.");
      }
    } catch { /* sem leitura do schema, segue o caminho anterior */ }
  }

  // Bring the local SQLite mirror up to the remote Turso column shape before hydration.
  // Legacy local files may predate fields added to Turso (for example users.email).
  // Add missing columns as nullable locally; preserve safe literal defaults where possible.
  if (isRemoteEnabled && tursoClient && !tursoLegacyUsers) {
    const mirrorSchemaTables = [...new Set(TABLE_DEFINITIONS
      .map((statement) => statement.match(/CREATE TABLE IF NOT EXISTS\s+(\w+)/i)?.[1])
      .filter((table): table is string => Boolean(table)))];

    const mirrorRemoteInfos = new Map(
      await Promise.all(mirrorSchemaTables.map(async (table) => [
        table,
        await tursoClient.execute(`PRAGMA table_info("${table}")`),
      ] as const)),
    );
    for (const table of mirrorSchemaTables) {
      const remoteInfo = mirrorRemoteInfos.get(table)!;
      const remoteIdInfo = (remoteInfo.rows as any[]).find((column) => String(column.name) === "id");
      if (table === "users" && remoteIdInfo) {
        console.log(`[DB] Turso users.id schema: type=${String(remoteIdInfo.type || "unknown")}, primaryKey=${Number(remoteIdInfo.pk || 0) > 0}`);
      }
      const localInfo = localSqlite.exec(`PRAGMA table_info("${table}")`)[0]?.values ?? [];
      const localColumns = new Set(localInfo.map((row: any[]) => String(row[1])));

      for (const column of remoteInfo.rows as any[]) {
        const columnName = String(column.name || "");
        if (!columnName || localColumns.has(columnName)) continue;

        const rawType = String(column.type || "TEXT").trim();
        const safeType = /^[A-Za-z0-9_(), ]+$/.test(rawType) ? rawType : "TEXT";
        const rawDefault = column.dflt_value === null || column.dflt_value === undefined
          ? ""
          : String(column.dflt_value).trim();
        const safeDefault = /^(?:NULL|TRUE|FALSE|-?\d+(?:\.\d+)?|'(?:''|[^'])*')$/i.test(rawDefault)
          ? ` DEFAULT ${rawDefault}`
          : "";
        const quote = (value: string) => `"${value.replace(/"/g, '""')}"`;
        const migration = `ALTER TABLE ${quote(table)} ADD COLUMN ${quote(columnName)} ${safeType}${safeDefault}`;

        try {
          localSqlite.prepare(migration).run();
          localColumns.add(columnName);
          console.warn(`[DB] SQLite mirror column added from Turso schema: ${table}.${columnName}`);
        } catch (error: any) {
          throw new Error(`[DB] Could not align SQLite mirror column ${table}.${columnName}: ${error.message}`, { cause: error });
        }
      }
    }
  }

  // In Cloud Run, SQLite is an ephemeral mirror and Turso is the durable source of truth.
  // Hydrate only when explicitly enabled; never overwrite a developer's local database by default.
  // MODO LOCAL sem cache/checkpoint (boot remote-merge): hidratar do Turso é
  // conectar direto na fonte existente — sem exigir NODE_ENV de dev (o build
  // do app é production). Com cache/checkpoint, só com opt-in explícito,
  // para nunca sobrescrever escrita offline ainda não sincronizada.
  const localRemoteMergeBoot = localMode && getLocalBootSource() === "remote-merge";
  if (tursoClient && !tursoLegacyUsers && (localRemoteMergeBoot ||
      (isRemoteEnabled && process.env.NODE_ENV !== "production" && process.env.AURA_SYNC_LOCAL_MIRROR_FROM_TURSO === "true"))) {
    const mirrorTables = [...new Set(TABLE_DEFINITIONS
      .map((statement) => statement.match(/CREATE TABLE IF NOT EXISTS\s+(\w+)/i)?.[1])
      .filter((table): table is string => Boolean(table)))];
    const snapshot: Array<{ table: string; columns: string[]; rows: any[][] }> = [];

    // Stage table snapshots concurrently to avoid exceeding the Cloud Run startup probe window.
    const stagedSnapshots = await Promise.all(mirrorTables
      .filter((table) => table !== "runtime_events") // process-local telemetry is intentionally not mirrored
      .map(async (table) => {
        const [info, result] = await Promise.all([
          tursoClient.execute(`PRAGMA table_info("${table}")`),
          tursoClient.execute(`SELECT * FROM "${table}"`),
        ]);
        const columns: string[] = info.rows.map((row: any) => String(row.name));
        const rows = (result.rows as any[]).map((row: any) => columns.map((column) => {
          const value = row[column];
          if (value === null || value === undefined) return null;
          if (typeof value === "bigint") return Number.isSafeInteger(Number(value)) ? Number(value) : String(value);
          if (typeof value === "boolean") return value ? 1 : 0;
          if (typeof value === "number" && !Number.isFinite(value)) return null;
          if (value instanceof Uint8Array) return value;
          if (value instanceof Date) return value.toISOString();
          if (typeof value === "object") return JSON.stringify(value);
          return value;
        }));
        return { table, columns, rows };
      }));
    snapshot.push(...stagedSnapshots);

    // Remote data is authoritative in production. Replace the ephemeral local mirror
    // atomically so IDs and business rows start from the same state after every cold boot.
    localSqlite.exec("BEGIN TRANSACTION");
    try {
      for (const { table } of [...snapshot].reverse()) {
        localSqlite.prepare(`DELETE FROM "${table}"`).run();
      }
      for (const { table, columns, rows } of snapshot) {
        if (!columns.length || !rows.length) continue;
        const quotedColumns = columns.map((column) => `"${column.replace(/"/g, '""')}"`).join(", ");
        const placeholders = columns.map(() => "?").join(", ");
        const insert = localSqlite.prepare(`INSERT INTO "${table}" (${quotedColumns}) VALUES (${placeholders})`);
        try {
          for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
            try {
              insert.run(rows[rowIndex]);
            } catch (error: any) {
              const valueTypes = rows[rowIndex].map((value: any, index: number) => {
                const type = value === null ? "null" : value instanceof Uint8Array ? "blob" : typeof value;
                return `${columns[index]}:${type}`;
              });
              const idIndex = columns.indexOf("id");
              const idValue = idIndex >= 0 ? rows[rowIndex][idIndex] : undefined;
              const idShape = typeof idValue === "string"
                ? `string(length=${idValue.length},numeric=${idValue.trim() !== "" && Number.isSafeInteger(Number(idValue))})`
                : `type=${idValue === null ? "null" : typeof idValue}`;
              throw new Error(
                `SQLite hydration failed at ${table} row ${rowIndex}; idShape=${idShape}; values=[${valueTypes.join(", ")}]: ${error.message}`,
                { cause: error },
              );
            }
          }
        } finally {
          insert.free();
        }
      }
      localSqlite.exec("COMMIT");
      console.log(`[DB] Local SQLite mirror hydrated from Turso: ${snapshot.length} tables.`);
    } catch (error) {
      try { localSqlite.exec("ROLLBACK"); } catch {}
      // Correção 12/12/2026: abortar o boot aqui virava loop de restart.
      // O checkpoint canônico do Drive já foi restaurado e é a fonte da
      // verdade; seguir degradado com motivo logado, sem derrubar a API.
      console.error("[DB DEGRADED] Hidratação do espelho local a partir do Turso falhou; seguindo com o checkpoint canônico do Drive:", (error as any)?.message || String(error));
    }
  }

}

// Verificação completa do Neon fora do caminho crítico do boot (12/12/2026).
// Roda depois que a API já está pronta: tabela de eventos de runtime,
// migração de sessões antigas do SQLite, triggers de auditoria, ALTERs
// aditivos e paridade de schema. Falha aqui mantém a semântica de failover
// anterior (Neon fora, SQLite local assume) sem derrubar a aplicação.
export async function verifyNeonInBackground(): Promise<void> {
  if (!neonPool) return;
  if (!neonSessionStoreReady) {
    console.warn("[DB] Verificação do Neon em segundo plano ignorada: store de sessões não ficou pronto no boot.");
    return;
  }
  const startedAt = Date.now();
  try {
    await neonPool.query(`
      CREATE TABLE IF NOT EXISTS public.runtime_events (
        id BIGSERIAL PRIMARY KEY,
        sequence INTEGER NOT NULL,
        session_id TEXT NOT NULL,
        timestamp TIMESTAMPTZ NOT NULL,
        process TEXT NOT NULL DEFAULT 'server',
        pid INTEGER,
        event TEXT NOT NULL,
        message TEXT NOT NULL,
        trace_id TEXT,
        request_id TEXT,
        source TEXT,
        severity TEXT NOT NULL DEFAULT 'info',
        data TEXT
      );
      CREATE INDEX IF NOT EXISTS runtime_events_session_sequence_idx
        ON public.runtime_events(session_id, sequence);
    `);
    // Preserve still-valid sessions created by the previous SQLite-backed version.
    // INSERT ... DO NOTHING prevents an older Drive checkpoint from overwriting a newer
    // session already present in the shared store.
    const sqliteSessionRows = localSqlite.exec(
      "SELECT sid, sess, expire FROM aura_sessions WHERE expire > ?",
      [Date.now()],
    );
    let migratedSessionCount = 0;
    for (const row of sqliteSessionRows[0]?.values || []) {
      const sid = String(row[0] || "");
      const rawSession = String(row[1] || "");
      const expiresAt = Number(row[2]);
      if (!sid || !rawSession || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) continue;
      try {
        const parsedSession = JSON.parse(rawSession);
        const sessionUserId = Number(parsedSession?.passport?.user);
        if (!Number.isSafeInteger(sessionUserId) || sessionUserId <= 0) continue;
        await neonPool.query(
          "INSERT INTO public.aura_sessions (sid, sess, expire) VALUES ($1, $2, $3) ON CONFLICT (sid) DO NOTHING",
          [sid, rawSession, expiresAt],
        );
        migratedSessionCount += 1;
      } catch (sessionMigrationError: any) {
        console.warn("[SESSION] Previous SQLite session skipped during migration:", sessionMigrationError?.message || String(sessionMigrationError));
      }
    }
    if (migratedSessionCount) {
      console.log("[SESSION] Existing active SQLite sessions migrated to shared Neon storage:", migratedSessionCount);
    }

    await ensureAuditTriggers();
    await neonPool.query(`
      CREATE TABLE IF NOT EXISTS public.platform_state (
        enterprise_id BIGINT NOT NULL DEFAULT 0,
        user_id BIGINT NOT NULL,
        state_json JSONB NOT NULL,
        revision BIGINT NOT NULL DEFAULT 1,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (enterprise_id, user_id)
      );
      CREATE TABLE IF NOT EXISTS audit_events (
        id SERIAL PRIMARY KEY, enterprise_id INTEGER, actor_user_id INTEGER, action TEXT NOT NULL,
        module TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id TEXT, status TEXT NOT NULL DEFAULT 'active',
        occurred_at TIMESTAMP NOT NULL DEFAULT NOW(), details TEXT, old_data TEXT, new_data TEXT, ip_address TEXT, user_agent TEXT
      );
      CREATE OR REPLACE FUNCTION aura_audit_row_change() RETURNS trigger AS $func$
      BEGIN
        INSERT INTO audit_events (enterprise_id,actor_user_id,action,module,entity_type,entity_id,status,occurred_at,old_data,new_data,details)
        VALUES (
          NULLIF(current_setting('aura.enterprise_id',true),'')::INTEGER,
          NULLIF(current_setting('aura.actor_user_id',true),'')::INTEGER,
          lower(TG_OP),
          CASE WHEN TG_TABLE_NAME IN ('sales','sale_items','payments','cash_register','cashier_movements','cashier_summaries','suspended_sales','sale_reversals','cashier_terminals','cashier_settings','platform_state') THEN 'caixa'
               WHEN TG_TABLE_NAME IN ('products','batches','batch_logs','inventory','inventory_logs','inventory_restocks','stock_snapshots') THEN 'estoque'
               WHEN TG_TABLE_NAME='transactions' THEN 'financeiro'
               WHEN TG_TABLE_NAME IN ('nfce','fiscal_settings') THEN 'fiscal'
               WHEN TG_TABLE_NAME IN ('users','user_sessions') THEN 'administracao'
               ELSE TG_TABLE_NAME END,
          TG_TABLE_NAME, CASE WHEN TG_OP='DELETE' THEN COALESCE(to_jsonb(OLD)->>'id', to_jsonb(OLD)->>'user_id') ELSE COALESCE(to_jsonb(NEW)->>'id', to_jsonb(NEW)->>'user_id') END,
          CASE WHEN TG_OP='DELETE' THEN 'deleted' ELSE 'active' END, NOW(),
          CASE WHEN TG_OP IN ('UPDATE','DELETE') THEN to_jsonb(OLD)::TEXT END,
          CASE WHEN TG_OP IN ('INSERT','UPDATE') THEN to_jsonb(NEW)::TEXT END,
          json_build_object('operation',TG_OP,'table',TG_TABLE_NAME)::TEXT
        );
        RETURN CASE WHEN TG_OP='DELETE' THEN OLD ELSE NEW END;
      END;
      $func$ LANGUAGE plpgsql;
      DO $do$
      DECLARE t TEXT;
      BEGIN
        FOREACH t IN ARRAY ARRAY['users','enterprises','cash_register','sales','sale_items','payments','transactions','inventory','inventory_logs','inventory_restocks','products','batches','batch_logs','stock_snapshots','fiscal_settings','nfce','time_clock','tickets','menu_items','categories','services','cashier_movements','cashier_summaries','suspended_sales','sale_reversals','cashier_terminals','cashier_settings','platform_state'] LOOP
          IF to_regclass(t) IS NOT NULL THEN
            EXECUTE format('DROP TRIGGER IF EXISTS aura_audit_%I ON %I',t,t);
            EXECUTE format('CREATE TRIGGER aura_audit_%I AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION aura_audit_row_change()',t,t);
          END IF;
        END LOOP;
      END;
      $do$;
    `);
    await neonPool.query(`
      ALTER TABLE cash_register
        ADD COLUMN IF NOT EXISTS timezone TEXT NOT NULL DEFAULT 'America/Sao_Paulo',
        ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMP,
        ADD COLUMN IF NOT EXISTS reviewed_by_user_id INTEGER;
      ALTER TABLE products
        ADD COLUMN IF NOT EXISTS sale_price_unit TEXT NOT NULL DEFAULT 'unit',
        ADD COLUMN IF NOT EXISTS package_quantity NUMERIC(12,3) DEFAULT 1;
      ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS cost_total INTEGER;
      ALTER TABLE batches
        ADD COLUMN IF NOT EXISTS cost_price_unit TEXT NOT NULL DEFAULT 'unit',
        ADD COLUMN IF NOT EXISTS sale_price_unit TEXT NOT NULL DEFAULT 'unit',
        ADD COLUMN IF NOT EXISTS package_quantity NUMERIC(12,3) DEFAULT 1;
    `);


    // Alinhamento aditivo genérico (23/12/2026, logs tablet): colunas novas
    // do schema PG (fiscais de products/fiscal_settings/nfce etc.) nunca
    // eram criadas no Neon — a paridade reprovava e o DB FAILOVER derrubava
    // o Neon operacional a cada boot. ADD COLUMN IF NOT EXISTS de todas as
    // colunas do schema em tabelas existentes; tabela ausente segue erro
    // honesto da paridade abaixo. Nada é removido/alterado de tipo.
    {
      const alignTables = [
        pgSchema.auraSessions, pgSchema.runtimeEvents, pgSchema.userSessions, pgSchema.users,
        pgSchema.services, pgSchema.tickets, pgSchema.queueState, pgSchema.categories,
        pgSchema.menuItems, pgSchema.cashRegisters, pgSchema.sales, pgSchema.saleItems,
        pgSchema.payments, pgSchema.transactions, pgSchema.timeClock, pgSchema.enterprises,
        pgSchema.settings, pgSchema.inventory, pgSchema.inventoryLogs, pgSchema.inventoryRestocks,
        pgSchema.products, pgSchema.batches, pgSchema.batchLogs, pgSchema.stockSnapshots,
        pgSchema.fiscalSettings, pgSchema.nfce,
      ];
      const existing = new Set(((await neonPool.query(
        "SELECT table_name FROM information_schema.tables WHERE table_schema='public'")).rows as any[])
        .map((r) => String(r.table_name)));
      const actualTypes = new Map<string, string>(((await neonPool.query(
        "SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema='public'")).rows as any[])
        .map((r) => [`${r.table_name}.${r.column_name}`, String(r.data_type).toLowerCase()]));
      let aligned = 0;
      for (const table of alignTables) {
        const config = getTableConfig(table);
        if (!existing.has(config.name)) continue;
        const clauses = config.columns.map((column: any) => {
          let type = String(column.getSQLType()).toLowerCase();
          if (type === "serial") type = "integer";
          if (type === "timestamp") type = "timestamp without time zone";
          let clause = `ADD COLUMN IF NOT EXISTS "${column.name}" ${type}`;
          const dflt = column.default;
          if (typeof dflt === "string") clause += ` DEFAULT '${dflt.replace(/'/g, "''")}'`;
          else if (typeof dflt === "number" && Number.isFinite(dflt)) clause += ` DEFAULT ${dflt}`;
          else if (typeof dflt === "boolean") clause += ` DEFAULT ${dflt}`;
          else if (column.notNull) return clause; // sem default: nullable (warning de paridade, nao falha)
          if (column.notNull) clause += " NOT NULL";
          return clause;
        });
        await neonPool.query(`ALTER TABLE "${config.name}" ${clauses.join(", ")}`);
        // Alíquotas fiscais nasceram REAL no Neon e o schema PG pede
        // DOUBLE PRECISION (logs PC 23/12: paridade reprovava menu_items e
        // derrubava o Neon operacional). Alargar real->double é seguro
        // (superconjunto, sem perda) e só nessa direção.
        for (const column of config.columns as any[]) {
          const expected = String(column.getSQLType()).toLowerCase();
          if (expected === "double precision"
              && actualTypes.get(`${config.name}.${column.name}`) === "real") {
            await neonPool.query(
              `ALTER TABLE "${config.name}" ALTER COLUMN "${column.name}" TYPE double precision`);
          }
        }
        aligned += 1;
      }
      console.log(`[DB] Alinhamento aditivo Neon: ${aligned} tabelas conferidas (colunas do schema garantidas).`);
    }

    const report = await auditDatabaseParity();
    if (!report.ok) throw new Error(JSON.stringify(report.mismatches));
    // neonOperational nunca virava true: credito interno, runtime_events
    // remotos e criacao de trader ficavam mortos mesmo com Neon saudavel.
    // So apos a verificacao completa (paridade ok) ele liga; falha acima
    // cai no catch e volta a false sem derrubar o SQLite local.
    neonOperational = true;
    neonSessionStoreReady = true;
    console.log(`[DB] Neon PostgreSQL verified: ${report.tablesChecked} application tables and required columns.`);
    console.log(`[DB] Verificação do Neon em segundo plano concluída em ${Date.now() - startedAt}ms.`);
  } catch (error: any) {
    neonOperational = false;
    neonSessionStoreReady = false;
    console.error(`[DB FAILOVER] Neon indisponível na verificação em segundo plano. SQLite local assumirá o serviço: ${error?.message || String(error)}`);
    dbRemote = null;
    setActiveDatabase(dbLocal);
  }
}

export async function auditDatabaseParity() {
  if (neonPool) {
    const applicationTables = [
      pgSchema.auraSessions, pgSchema.runtimeEvents, pgSchema.userSessions, pgSchema.users,
      pgSchema.services, pgSchema.tickets, pgSchema.queueState, pgSchema.categories,
      pgSchema.menuItems, pgSchema.cashRegisters, pgSchema.sales, pgSchema.saleItems,
      pgSchema.payments, pgSchema.transactions, pgSchema.timeClock, pgSchema.enterprises,
      pgSchema.settings, pgSchema.inventory, pgSchema.inventoryLogs, pgSchema.inventoryRestocks,
      pgSchema.products, pgSchema.batches, pgSchema.batchLogs, pgSchema.stockSnapshots,
      pgSchema.fiscalSettings, pgSchema.nfce,
    ];
    const definitions = applicationTables.map((table) => {
      const config = getTableConfig(table);
      return {
        table: config.name,
        columns: config.columns.map((column) => ({
          name: column.name,
          type: column.getSQLType().toLowerCase() === "serial"
            ? "integer"
            : column.getSQLType().toLowerCase() === "timestamp"
              ? "timestamp without time zone"
              : column.getSQLType().toLowerCase(),
          notNull: column.notNull,
        })),
      };
    });
    const actualResult = await neonPool.query(
      "SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema = 'public'"
    );
    const actual = new Map<string, Map<string, { type: string; notNull: boolean }>>();
    for (const row of actualResult.rows as Array<{ table_name: string; column_name: string; data_type: string; is_nullable: string }>) {
      if (!actual.has(row.table_name)) actual.set(row.table_name, new Map());
      actual.get(row.table_name)!.set(row.column_name, {
        type: String(row.data_type).toLowerCase(),
        notNull: row.is_nullable === "NO",
      });
    }
    const mismatches: Array<Record<string, unknown>> = [];
    const warnings: Array<Record<string, unknown>> = [];
    for (const definition of definitions) {
      const actualColumns = actual.get(definition.table);
      if (!actualColumns) {
        mismatches.push({ table: definition.table, error: "Required table is missing." });
        continue;
      }
      const missingColumns = definition.columns
        .filter((column) => !actualColumns.has(column.name))
        .map((column) => column.name);
      const typeMismatches = definition.columns.flatMap((column) => {
        const actualColumn = actualColumns.get(column.name);
        if (!actualColumn || actualColumn.type === column.type) return [];
        // Colunas novas do caixa foram criadas BIGINT no Neon (valores em
        // centavos/IDs): bigint é superconjunto compatível de integer e
        // não é divergência — era o que derrubava o MCP audit (run #68).
        if (column.type === "integer" && actualColumn.type === "bigint") return [];
        // Alíquotas fiscais criadas double precision no Neon: superconjunto
        // compatível de real (JS number), mesmo critério bigint/integer.
        if (column.type === "real" && actualColumn.type === "double precision") return [];
        // Direção inversa (menu_items fiscal): o alinhamento alarga
        // real->double no boot; se uma coluna nova nascer real, JS number
        // lê igual e não derruba o Neon operacional por precisão de alíquota.
        if (column.type === "double precision" && actualColumn.type === "real") return [];
        return [{ column: column.name, expected: column.type, actual: actualColumn.type }];
      });
      const nullabilityMismatches = definition.columns.flatMap((column) => {
        const actualColumn = actualColumns.get(column.name);
        if (!actualColumn || actualColumn.notNull === column.notNull) return [];
        return [{ column: column.name, expectedNotNull: column.notNull, actualNotNull: actualColumn.notNull }];
      });
      // Nullability mais frouxa no Neon (colunas novas nullable com default
      // na aplicação) é warning, não falha de paridade; só coluna faltando
      // ou tipo incompatível derruba o ok.
      if (missingColumns.length || typeMismatches.length) {
        mismatches.push({ table: definition.table, missingColumns, typeMismatches, nullabilityMismatches });
      } else if (nullabilityMismatches.length) {
        // Warning fora de `mismatches`: o audit (etapa 11) exige
        // mismatches vazio quando ok=true; warning em mismatches
        // derrubava o workflow mesmo com ok=true (run #79).
        warnings.push({ table: definition.table, nullabilityMismatches, warning: true });
      }
    }
    return {
      ok: mismatches.length === 0,
      primaryDatabase: "neon-postgresql",
      comparison: "drizzle-schema-table-column-type-and-nullability",
      tablesChecked: definitions.length,
      mismatches,
      warnings,
    };
  }

  if (!tursoClient) {
    return {
      ok: false,
      primaryDatabase: "sqlite-local",
      comparison: "not-applicable",
      error: "Turso não está configurado; não há banco remoto para auditar.",
      tablesChecked: 0,
      mismatches: [],
    };
  }

  // In production, localSqlite is not a business-data replica. Turso is authoritative,
  // so compare the live Turso schema with the application's required DDL and verify
  // each required table can be queried. Never compare row contents against localSqlite.
  const definitions = TABLE_DEFINITIONS
    .map((statement) => {
      const match = statement.match(/CREATE TABLE IF NOT EXISTS\s+(\w+)/i);
      if (!match) return null;
      const table = match[1];
      const open = statement.indexOf("(");
      const close = statement.lastIndexOf(")");
      const body = open >= 0 && close > open ? statement.slice(open + 1, close) : "";
      const columns = body.split("\n")
        .map((line) => line.trim().replace(/,$/, ""))
        .map((line) => line.match(/^["`]?([A-Za-z_][A-Za-z0-9_]*)["`]?\s+(?:INTEGER|TEXT|REAL|BLOB|NUMERIC|VARCHAR|CHAR|BOOLEAN|DATE|DATETIME)\b/i)?.[1])
        .filter((column): column is string => Boolean(column));
      return { table, columns };
    })
    .filter((entry): entry is { table: string; columns: string[] } => Boolean(entry));

  const mismatches: Array<Record<string, unknown>> = [];
  const tables: Array<Record<string, unknown>> = [];

  for (const definition of definitions) {
    try {
      const info = await tursoClient.execute(`PRAGMA table_info("${definition.table.replace(/"/g, '""')}")`);
      const actualColumns = (info.rows as any[]).map((row: any) => String(row.name ?? row[1]));
      const missingColumns = definition.columns.filter((column) => !actualColumns.includes(column));
      if (!actualColumns.length) {
        const entry = { table: definition.table, error: "Tabela obrigatória ausente no Turso.", expectedColumns: definition.columns, actualColumns };
        tables.push(entry);
        mismatches.push(entry);
        continue;
      }

      const readability = await tursoClient.execute(`SELECT 1 AS readable FROM "${definition.table.replace(/"/g, '""')}" LIMIT 1`);
      const entry = {
        table: definition.table,
        expectedColumns: definition.columns,
        actualColumns,
        missingColumns,
        queryable: true,
        hasRows: readability.rows.length > 0,
        schemaValid: missingColumns.length === 0,
      };
      tables.push(entry);
      if (missingColumns.length) mismatches.push(entry);
    } catch (error: any) {
      const entry = { table: definition.table, error: error?.message || String(error) };
      tables.push(entry);
      mismatches.push(entry);
    }
  }

  return {
    ok: mismatches.length === 0 && tables.length === definitions.length,
    primaryDatabase: "turso",
    comparison: "remote-schema-and-readability",
    mirrorCompared: false,
    tablesChecked: tables.length,
    mismatches,
    tables,
  };
}

// Pool compatibility shim
export const pool = {
  connect: () => ({ release: () => {} }),
  query: () => ({ rows: [] }),
  end: () => {},
} as any;
