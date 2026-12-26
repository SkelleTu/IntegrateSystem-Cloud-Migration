// server/local-mode.ts — MODO LOCAL do backend Aura (Victor 21/12/2026).
//
// Apps Windows/APK rodam o backend no próprio aparelho, SEM Render e SEM
// Google Cloud (Cloud Run): o servidor escuta só em 127.0.0.1 e conecta
// DIRETO nos bancos que já existem, via env:
//   - DATABASE_URL ................ Neon PostgreSQL (write-through/merge
//                                     durável + sessões, server/durability.ts)
//   - TURSO_DATABASE_URL/TOKEN .... Turso (espelho/hidratação, server/db.ts)
//   - GOOGLE_DRIVE_* .............. checkpoint SQLite canônico no Drive
//                                     (restore no boot + checkpoint de sync)
// O SQLite em AURA_CACHE_PATH é CACHE OPERACIONAL (sobrevive a restart e a
// queda de rede), nunca uma fonte nova: a fonte continua sendo o banco
// existente. Escrita offline fica no cache marcada "dirty" e sincroniza
// (checkpoint Drive / flush Neon) quando a rede voltar.
//
// Este módulo NÃO importa o banco (sem ciclo): só lê env e arquivos
// operacionais ao lado do cache (meta de sync, id do aparelho, segredo de
// sessão gerado no aparelho). Nenhum segredo é logado ou exposto em status.

import fs from "node:fs";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import * as dnsModule from "node:dns";

const truthy = (value: string | undefined): boolean =>
  /^(1|true|yes)$/i.test(String(value || "").trim());

export function isLocalMode(): boolean {
  return truthy(process.env.AURA_LOCAL_MODE);
}

/** Primeiro uso sem nenhuma fonte/cache: só com opt-in explícito, nunca
 *  silencioso (criar banco vazio no aparelho como se fosse a fonte é o que
 *  a correção de 21/12/2026 proíbe). */
export function localAllowEmptyBootstrap(): boolean {
  return truthy(process.env.AURA_LOCAL_BOOTSTRAP_EMPTY);
}

/** Cache operacional SQLite. O app empacotado aponta AURA_CACHE_PATH para a
 *  pasta de dados do usuário (userData/AppData); o default é a cwd. */
export function localCachePath(): string {
  const configured = String(process.env.AURA_CACHE_PATH || "").trim();
  return configured
    ? path.resolve(configured)
    : path.join(process.cwd(), "aura-local-cache.db");
}

/** Loopback sempre: modo local não expõe a Aura na rede do aparelho. */
export function localHost(): string {
  const configured = String(process.env.AURA_LOCAL_HOST || "").trim().toLowerCase();
  if (["127.0.0.1", "localhost", "::1"].includes(configured)) return configured;
  if (configured) {
    console.warn(`[LOCAL] AURA_LOCAL_HOST="${configured}" ignorado: modo local escuta só em loopback (127.0.0.1).`);
  }
  return "127.0.0.1";
}

/** Quais fontes existentes estão configuradas — só booleanos, sem valores. */
export function localSourceConfig(): { neon: boolean; turso: boolean; drive: boolean } {
  return {
    neon: Boolean(String(process.env.DATABASE_URL || "").trim()),
    turso: Boolean(
      String(process.env.TURSO_DATABASE_URL || "").trim() &&
      String(process.env.TURSO_AUTH_TOKEN || "").trim(),
    ),
    drive: Boolean(
      String(process.env.GOOGLE_DRIVE_CLIENT_ID || "").trim() &&
      String(process.env.GOOGLE_DRIVE_REFRESH_TOKEN || "").trim() &&
      String(process.env.GOOGLE_DRIVE_BACKUP_FOLDER_ID || "").trim(),
    ),
  };
}

export type LocalBootSource =
  | "drive-checkpoint"
  | "cache"
  | "cache-dirty-offline"
  | "remote-merge"
  | "empty-bootstrap";

let bootSource: LocalBootSource | null = null;
let bootDegradedReason: string | null = null;
export function setLocalBootSource(source: LocalBootSource, degradedReason?: string | null): void {
  bootSource = source;
  bootDegradedReason = degradedReason || null;
}
export function getLocalBootSource(): LocalBootSource | null {
  return bootSource;
}

// ─── Meta de sync do cache (arquivo operacional ao lado do cache) ───────────
// dirty = há escrita local ainda não confirmada no checkpoint do Drive.
// É o que impede o restore do Drive de apagar escrita feita offline: cache
// dirty vence checkpoint; cache limpo perde para checkpoint mais novo.
export interface LocalCacheMeta {
  dirty: boolean;
  cacheWrittenAt: number | null;
  driveCheckpointAt: number | null;
}

function cacheMetaPath(): string {
  return localCachePath() + ".meta.json";
}

export function readLocalCacheMeta(): LocalCacheMeta {
  try {
    const parsed = JSON.parse(fs.readFileSync(cacheMetaPath(), "utf8"));
    return {
      dirty: parsed?.dirty === true,
      cacheWrittenAt: Number.isFinite(parsed?.cacheWrittenAt) ? Number(parsed.cacheWrittenAt) : null,
      driveCheckpointAt: Number.isFinite(parsed?.driveCheckpointAt) ? Number(parsed.driveCheckpointAt) : null,
    };
  } catch {
    return { dirty: false, cacheWrittenAt: null, driveCheckpointAt: null };
  }
}

export function writeLocalCacheMeta(patch: Partial<LocalCacheMeta>): LocalCacheMeta {
  const next = { ...readLocalCacheMeta(), ...patch };
  try {
    fs.mkdirSync(path.dirname(cacheMetaPath()), { recursive: true });
    fs.writeFileSync(cacheMetaPath(), JSON.stringify(next));
  } catch (error: any) {
    console.warn("[LOCAL] Não foi possível gravar a meta do cache:", error?.message || String(error));
  }
  return next;
}

/** Checkpoint do Drive confirmado: cache deixa de estar dirty. */
/** Sync via Neon (contingência) NÃO limpa o dirty: o Drive é o banco
 *  principal (Victor, 23/12/2026 11:33) e só o checkpoint dele confirma
 *  a escrita no principal. Dirty protege a escrita local do restore até
 *  o Drive provisionar/sincronizar neste aparelho. */
export function markLocalCacheNeonSynced(): void {
  // Intencionalmente sem limpar dirty — ver comentário acima.
}

export function markLocalCacheSynced(driveCheckpointAt = Date.now()): void {
  if (!isLocalMode()) return;
  writeLocalCacheMeta({ dirty: false, driveCheckpointAt });
}

// ─── Identidade estável do aparelho (fencing Neon) ──────────────────────────
// A revisão escritora do Neon precisa ser estável por aparelho: reiniciar o
// mesmo app não pode bumpar o epoch e cercar a si mesmo. Outro aparelho
// assumindo continua sendo last-writer (fencing single-writer existente).
let cachedDeviceId: string | null = null;
export function localDeviceId(): string {
  if (cachedDeviceId) return cachedDeviceId;
  const fromEnv = String(process.env.AURA_DEVICE_ID || "").trim().replace(/[^A-Za-z0-9._-]/g, "").slice(0, 64);
  if (fromEnv) {
    cachedDeviceId = fromEnv;
    return cachedDeviceId;
  }
  const file = path.join(path.dirname(localCachePath()), ".aura-device-id");
  try {
    const existing = fs.readFileSync(file, "utf8").trim().replace(/[^A-Za-z0-9._-]/g, "").slice(0, 64);
    if (existing) {
      cachedDeviceId = existing;
      return cachedDeviceId;
    }
  } catch { /* primeira execução neste aparelho */ }
  cachedDeviceId = randomUUID();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, cachedDeviceId, { mode: 0o600 });
  } catch (error: any) {
    console.warn("[LOCAL] Não foi possível persistir o id do aparelho:", error?.message || String(error));
  }
  return cachedDeviceId;
}

// ─── Segredo de sessão do aparelho ──────────────────────────────────────────
// Sem SESSION_SECRET no env, gera um no aparelho e persiste ao lado do
// cache (0600): sessão sobrevive a restart sem segredo fixo conhecido e sem
// exigir configuração de hosting. Nunca logado.
export function ensureLocalSessionSecret(): void {
  if (!isLocalMode()) return;
  if (String(process.env.SESSION_SECRET || "").trim().length >= 32) return;
  const file = path.join(path.dirname(localCachePath()), ".aura-session-secret");
  try {
    const existing = fs.readFileSync(file, "utf8").trim();
    if (existing.length >= 32) {
      process.env.SESSION_SECRET = existing;
      return;
    }
  } catch { /* primeira execução neste aparelho */ }
  const generated = randomBytes(48).toString("hex");
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, generated, { mode: 0o600 });
  } catch (error: any) {
    console.warn("[LOCAL] Segredo de sessão não persistido (sessões caem no restart):", error?.message || String(error));
  }
  process.env.SESSION_SECRET = generated;
}


/** Diretório temporário GRAVÁVEL do backend (23/12/2026, causa raiz do
 *  SIGABRT no tablet): os.tmpdir() no Node embutido do Android devolve
 *  "/tmp", que não é gravável no sandbox do app — o restore do
 *  checkpoint morria com EACCES sem handler no WriteStream, o Node
 *  saía e as threads GPU/WebView abortavam na teardown (FORTIFY
 *  mutex). Nunca usar "/tmp" em modo local/Android: TMPDIR explícito
 *  do app (cache/tmp) ou tmp ao lado do cache operacional. */
export function auraTmpDir(): string {
  const candidates: string[] = [];
  const envTmp = String(process.env.AURA_TMP_DIR || process.env.TMPDIR || "").trim();
  if (envTmp && envTmp !== "/tmp") candidates.push(envTmp);
  if (isLocalMode()) candidates.push(path.join(path.dirname(localCachePath()), "tmp"));
  if (envTmp) candidates.push(envTmp);
  candidates.push(process.platform === "win32" ? envTmp || "." : "/tmp");
  for (const dir of candidates) {
    if (!dir) continue;
    try {
      fs.mkdirSync(dir, { recursive: true });
      const probe = path.join(dir, ".aura-tmp-probe-" + process.pid);
      fs.writeFileSync(probe, "ok");
      fs.unlinkSync(probe);
      return dir;
    } catch { /* próximo candidato */ }
  }
  return path.dirname(localCachePath());
}


/** DNS do Node embutido no Android é instável (23/12/2026: ENOTFOUND
 *  intermitente p/ Neon/Drive no tablet, shell resolvia normal).
 *  Modo local usa resolvedores públicos explícitos; AURA_DNS_SERVERS
 *  (separado por vírgula) sobrescreve. Fora do modo local, não toca. */
export function ensureLocalDns(): void {
  if (!isLocalMode()) return;
  try {
    const { setServers } = dnsModule;
    const configured = String(process.env.AURA_DNS_SERVERS || "").split(",").map((s) => s.trim()).filter(Boolean);
    setServers(configured.length ? configured : ["8.8.8.8", "1.1.1.1", "8.8.4.4"]);
  } catch { /* resolvedor padrão segue */ }
}

/** Status público do modo local p/ /health (loopback): sem segredos. */
export function localModeStatus(): Record<string, unknown> | null {
  if (!isLocalMode()) return null;
  const meta = readLocalCacheMeta();
  return {
    mode: "local",
    host: localHost(),
    bootSource,
    degraded: bootDegradedReason,
    sources: localSourceConfig(),
    cachePath: localCachePath(),
    cacheDirty: meta.dirty,
    cacheWrittenAt: meta.cacheWrittenAt,
    driveCheckpointAt: meta.driveCheckpointAt,
  };
}
