import { canonicalPublicUrl, isRemovedRenderHost } from "./cloud-run-url";
import express, { type Express, Request, Response, NextFunction } from "express";
import { randomUUID, randomBytes, scrypt } from "node:crypto";
import { promisify } from "node:util";

const scryptAsync = promisify(scrypt);
import { runWithAuraContext } from "./aura-request-context";
import { registerRoutes } from "./routes";
import { storage } from "./storage";
import { serveStatic } from "./static";
import { createServer } from "http";
import path from "path";
import fs from "fs";
import { startGoogleDriveBackupScheduler, getGoogleDriveBackupStatusDetailed, backupSqliteToGoogleDrive } from "./googleDriveBackup";
import {
  runtimeError,
  runtimeEvent,
  startRuntimeMonitor,
  installConsoleCapture,
  getRuntimeLogs,
  subscribeRuntimeLogs,
  runtimeLogOnly,
  enableDurableRuntimePersistence,
} from "./runtimeMonitor";
import { supremeOperatorMiddleware } from "./supreme-operator";
import { registerMcpOAuth, verifyMcpAccessToken } from "./mcp-oauth";
import { registerAuraDirectMcp } from "./direct-mcp";
import { registerMcpCompatibilityController, runMcpCompatibilityCheck } from "./mcp-compatibility-controller";
import { getRuntimeObservability } from "./runtime-observability";
import { registerCreditInternalRoutes, ensureCreditInternalSchema } from "./credit-internal";
import { registerCreditInternalSqliteRoutes } from "./credit-internal-sqlite";
import { registerEmployeeRoutes } from "./employees";
import { registerBootstrapPairing } from "./bootstrap-pairing";
import { getDatabaseBackupStatus, getDatabaseBackupConfig } from "./databaseManager";
import { registerDatabaseFormatRoutes } from "./database-format-routes";
import { startReplicaSyncScheduler, getReplicaDisplayStatus } from "./replicaSync";
import { registerHibernation, isHibernating, isInstalledAppRequest, wakeOnEntry } from "./hibernation";
import {
  isLocalMode,
  localModeStatus,
  ensureLocalSessionSecret,
  getLocalBootSource,
  markLocalCacheSynced,
  readLocalCacheMeta,
} from "./local-mode";

export const app = express();
export const httpServer = createServer(app);
let appReady = false;

process.env.TZ = "America/Sao_Paulo";
// MODO LOCAL: segredo de sessão gerado/persistido no aparelho quando o env
// não traz um (sem hosting para configurar).
ensureLocalSessionSecret();

startRuntimeMonitor();
installConsoleCapture();
runtimeEvent("server-bootstrap", "Servidor começando a inicialização", {
  phase: "server",
  progress: 5,
});

const uploadsPath = process.env.VERCEL
  ? path.join("/tmp", "uploads")
  : path.join(process.cwd(), "attached_assets", "uploads");

if (!fs.existsSync(uploadsPath)) {
  fs.mkdirSync(uploadsPath, { recursive: true });
}

app.use("/attached_assets/uploads", express.static(uploadsPath));

declare module "http" {
  interface IncomingMessage {
    rawBody: unknown;
  }
}

app.use(
  express.json({
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  }),
);

app.use(express.urlencoded({ extended: false }));
app.set("trust proxy", 1);

// Stable JSON liveness probes must be registered before the SPA/static fallback.
// Cloud Run health checks and external monitors must never receive index.html from /health.
const healthPayload = () => ({
  status: appReady ? "ok" : "starting",
  // Prontidão explícita p/ monitores (paridade 20/12/2026): ready e
  // serverReady acompanham o appReady; /health segue liveness 200 e
  // /ready segue 200 (probe do Cloud Run), quem decide é o corpo.
  ready: appReady,
  serverReady: appReady,
  service: "integrated-system",
  timestamp: new Date().toISOString(),
  uptimeSeconds: Math.floor(process.uptime()),
  rssMb: Math.round(process.memoryUsage().rss / 1048576),
  heapUsedMb: Math.round(process.memoryUsage().heapUsed / 1048576),
  heapTotalMb: Math.round(process.memoryUsage().heapTotal / 1048576),
  externalMb: Math.round(process.memoryUsage().external / 1048576),
  arrayBuffersMb: Math.round(process.memoryUsage().arrayBuffers / 1048576),
  // Correção 12/12/2026: o /health não devolvia a chave `sentry` (run #19).
  // Não existe integração Sentry neste projeto (sem dependência @sentry/* nem
  // DSN): o valor real é false — nunca inventar Sentry configurado.
  sentry: false,
  revision: process.env.K_REVISION || process.env.RENDER_GIT_COMMIT || null,
  buildMarker: "bolinha-definitiva-20261221",
  build: (process.env.AURA_BUILD_SHA && process.env.AURA_BUILD_SHA !== "dev" ? process.env.AURA_BUILD_SHA : process.env.K_REVISION || process.env.RENDER_GIT_COMMIT) || null,
  // MODO LOCAL: fonte/cache/sync visíveis no /health (loopback, sem segredos).
  local: localModeStatus(),
});
// /health = liveness (sempre 200 com status starting|ok no corpo);
// /ready = prontidão (503 até initApp concluir). Startup probe do Cloud Run
// apontada para /health não derruba mais a revisão durante a restauração.
app.get("/health", (_req: Request, res: Response) => {
  res.status(200).type("application/json").json(healthPayload());
});
// Raiz: quem serve é o serveStatic (SPA). Rota JSON aqui quebrava o
// Electron Windows, que carrega http://127.0.0.1:<porta>/ como interface
// (provado no PC 23/12: janela abriu no JSON, sem tela). Health é
// /api/health; frontend Capacitor usa os assets do próprio app.
app.get("/api/health", (_req: Request, res: Response) => {
  res.status(200).type("application/json").json(healthPayload());
});
app.get("/ready", (_req: Request, res: Response) => {
  res.status(200).type("application/json").json(healthPayload());
});
// Alias /api/ready: monitores que prefixam /api recebiam o SPA (404 HTML)
// porque só /ready existia e o fallback estático respondia o resto.
app.get("/api/ready", (_req: Request, res: Response) => {
  res.status(200).type("application/json").json(healthPayload());
});

// Logs do app instalado (Victor, 22/12/2026): o APK captura erros
// JS/WebView/native, guarda fila offline e envia aqui quando conecta.
// Ingestao pre-login (erro pode ser no login), com limites estritos e
// sanitizacao; leitura so admin/MCP. Muse le daqui e do arquivo
// logs/app-logs.jsonl do backend local para corrigir automaticamente.
const appLogRate = new Map<string, { count: number; resetAt: number }>();
const sanitizeAppLog = (v: unknown, max = 4000) =>
  String(v ?? "")
    .replace(/(password|senha|token|authorization|secret|api[_-]?key|cookie)\s*[:=]\s*[^\s,;"']+/gi, "$1=[redigido]")
    .replace(/Bearer\s+[A-Za-z0-9._\-]+/g, "Bearer [redigido]")
    .slice(0, max);
app.post("/api/app-logs", (req: Request, res: Response) => {
  const ip = String(req.ip || "unknown");
  const now = Date.now();
  const bucket = appLogRate.get(ip);
  if (!bucket || bucket.resetAt < now) appLogRate.set(ip, { count: 1, resetAt: now + 60_000 });
  else if (++bucket.count > 120) return res.status(429).json({ ok: false, error: "rate limit" });
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const deviceId = sanitizeAppLog(body.deviceId, 80);
  if (!/^dev-[a-z0-9\-]{4,60}$/i.test(deviceId)) {
    return res.status(400).json({ ok: false, error: "deviceId invalido" });
  }
  const events = Array.isArray(body.events) ? body.events.slice(0, 50) : [];
  const lines: string[] = [];
  for (const item of events) {
    if (!item || typeof item !== "object") continue;
    const entry = {
      receivedAt: new Date().toISOString(),
      ts: sanitizeAppLog(item.ts, 40), level: sanitizeAppLog(item.level, 10),
      event: sanitizeAppLog(item.event, 120), message: sanitizeAppLog(item.message),
      stack: item.stack ? sanitizeAppLog(item.stack) : undefined,
      url: sanitizeAppLog(item.url, 300), deviceId,
      appVersion: sanitizeAppLog(item.appVersion || body.appVersion, 20),
      ua: sanitizeAppLog(item.ua, 200),
    };
    lines.push(JSON.stringify(entry));
    runtimeEvent("app-log", entry.message || entry.event, {
      phase: "installed-app", level: entry.level, appEvent: entry.event,
      deviceId, appVersion: entry.appVersion, stack: entry.stack, url: entry.url,
    });
  }
  if (lines.length) {
    try {
      const dir = path.join(process.cwd(), "logs");
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(path.join(dir, "app-logs.jsonl"), lines.join("\n") + "\n");
    } catch (e: any) { console.error("[APP-LOGS] gravar arquivo falhou:", e?.message || e); }
  }
  res.json({ ok: true, accepted: lines.length });
});
// Painel de logs 100% em tempo real (Victor 23/12/2026): aberto na
// landing/login do app (PC/tablet) escancarando rotas/códigos/erros/
// furos para modificar/corrigir na hora. Leitura: loopback (backend
// local no próprio aparelho, pré-login), sessão admin/owner ou MCP.
// Na nuvem sem login admin, nada vaza.
const canReadLiveLogs = (req: Request): boolean => {
  const token = req.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  if (token && verifyMcpAccessToken(token, "aura.read")) return true;
  const role = String((req as any).user?.role || "").toLowerCase();
  if (typeof (req as any).isAuthenticated === "function" && (req as any).isAuthenticated()
    && ["owner", "admin"].includes(role)) return true;
  return ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(String(req.ip || ""));
};
app.get("/api/logs", (req: Request, res: Response) => {
  if (!canReadLiveLogs(req)) return res.status(401).json({ ok: false, error: "Logs: localhost/admin/MCP necessario" });
  const since = Math.max(0, Number(req.query.since ?? 0) || 0);
  const limit = Math.min(1000, Math.max(1, Number(req.query.limit ?? 500) || 500));
  const events = getRuntimeLogs(since, limit);
  res.json({ ok: true, events, lastSequence: events.length ? events[events.length - 1].sequence : since,
    errors: events.filter((e) => e.level === "error").length });
});
app.get("/api/logs/stream", (req: Request, res: Response) => {
  if (!canReadLiveLogs(req)) return res.status(401).json({ ok: false, error: "Logs: localhost/admin/MCP necessario" });
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  const since = Math.max(0, Number(req.query.since ?? 0) || 0);
  for (const e of getRuntimeLogs(since, 1000)) res.write(`data: ${JSON.stringify(e)}\n\n`);
  const unsub = subscribeRuntimeLogs((e) => { try { res.write(`data: ${JSON.stringify(e)}\n\n`); } catch {} });
  const ping = setInterval(() => { try { res.write(": ping\n\n"); } catch {} }, 15_000);
  ping.unref?.();
  req.on("close", () => { unsub(); clearInterval(ping); });
});

app.get("/api/app-logs", (req: Request, res: Response) => {
  const token = req.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  const mcpAuthorized = Boolean(token && verifyMcpAccessToken(token, "aura.read"));
  const role = String((req as any).user?.role || "").toLowerCase();
  const adminSession = typeof (req as any).isAuthenticated === "function" &&
    (req as any).isAuthenticated() && ["owner", "admin"].includes(role);
  const localOnly = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(String(req.ip || ""));
  if (!adminSession && !mcpAuthorized && !localOnly) {
    return res.status(401).json({ ok: false, error: "Admin/MCP/localhost necessario" });
  }
  const limit = Math.min(500, Math.max(1, Number(req.query.limit ?? 200) || 200));
  const device = typeof req.query.deviceId === "string" ? req.query.deviceId : "";
  try {
    const file = path.join(process.cwd(), "logs", "app-logs.jsonl");
    const all = fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean) : [];
    const parsed = all.map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter((e) => e && (!device || e.deviceId === device));
    res.json({ ok: true, total: parsed.length, events: parsed.slice(-limit) });
  } catch (e: any) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
});

// Boot rápido (correção 12/12/2026): a porta abre antes da restauração do
// banco; até o initApp terminar, a API responde 503 JSON (o cliente tenta de
// novo) e os arquivos estáticos/SPA já são servidos — sem página branca de
// dezenas de segundos no reload nem landing esperando o banco.

// Diagnostico telas zeradas (14/12/2026): contagens/colunas/tipos distintos
// das tabelas das telas, sem valores de registros.
app.get("/api/diag/telas", async (_req: Request, res: Response) => {
  try {
    const { localSqlite } = await import("./db");
    const tables = ["transactions","financial_transactions","sales","products","inventory","batches","inventory_batches","cash_registers","cash_register"];
    const out: any = { revision: process.env.K_REVISION || null, buildMarker: "bolinha-definitiva-20261221", uptimeSeconds: Math.floor(process.uptime()), tables: {} };
    for (const t of tables) {
      try {
        const cols = (localSqlite.exec(`PRAGMA table_info("${t}")`)[0]?.values ?? []).map((r: any[]) => String(r[1]));
        if (!cols.length) { out.tables[t] = { exists: false }; continue; }
        const count = Number(localSqlite.exec(`SELECT COUNT(*) FROM "${t}"`)[0]?.values?.[0]?.[0] ?? 0);
        const info: any = { exists: true, count, columns: cols };
        for (const c of ["type","status","business_type","enterprise_id"]) {
          if (cols.includes(c)) {
            const rows = localSqlite.exec(`SELECT "${c}", COUNT(*) FROM "${t}" GROUP BY "${c}" ORDER BY 2 DESC LIMIT 12`)[0]?.values ?? [];
            info["distinct_" + c] = rows.map((r: any[]) => [r[0], Number(r[1])]);
          }
        }
        for (const c of ["created_at","date","data"]) {
          if (cols.includes(c)) {
            const r = localSqlite.exec(`SELECT MIN("${c}"), MAX("${c}") FROM "${t}"`)[0]?.values?.[0] ?? [];
            info["range_" + c] = [r[0] ?? null, r[1] ?? null];
          }
        }
        out.tables[t] = info;
      } catch (e: any) { out.tables[t] = { error: String(e?.message || e) }; }
    }
    res.json(out);
  } catch (e: any) { res.status(500).json({ message: String(e?.message || e) }); }
});
app.use("/api", (req: Request, res: Response, next: NextFunction) => {
  // Hibernação: gate antes das rotas (503 curto, sem segurar conexão);
  // liberadas: status/login/logout/user/health p/ mestre acordar.
  if (appReady && isHibernating() && !isInstalledAppRequest(req) && !/^\/(hibernation|login|logout|user|auth|health|ready)/.test(req.path)) {
    res.setHeader("Retry-After", "3600");
    return res.status(503).json({ hibernating: true, message: "Aura hibernando. Acorde com a conta mestre." });
  }
  if (appReady || req.path === "/health" || req.path === "/runtime/status" || req.path === "/app-logs" || req.path === "/logs" || req.path === "/logs/stream") return next();
  res.status(503).json({ message: "Servidor iniciando. Tente de novo em instantes." });
});
// AUDITORIA 18/12/2026 P0 (furo 17/12): wake-on-entry ANTES do estatico,
// senao serveStatic encerra a navegacao e o wake nunca dispara (overlay
// trancava login). Acessar a URL acorda sozinho (lei Victor 14/12).
app.use((req: Request, res: Response, next: NextFunction) => {
  const accept = String(req.headers.accept || "");
  // Entrada nova pela URL acorda; reload da mesma rota/sessão NÃO
  // (senão HIBERNAR + reload acordava no mesmo instante — bug 18/12).
  if (req.method === "GET" && accept.includes("text/html") && !req.path.startsWith("/api") && !/\.[a-z0-9]+$/i.test(req.path)) wakeOnEntry(req, res);
  next();
});
if (process.env.NODE_ENV === "production" || process.env.VERCEL) {
  serveStatic(app);
}

const normalizeCorsOrigin = (value: string): string => {
  try { return new URL(value.trim()).origin; } catch { return ""; }
};
const allowedCorsOrigins = new Set([
  // App Android local (Capacitor): frontend embutido servido de
  // https://localhost, API no backend local da rede (Victor, 21/12/2026).
  "https://localhost",
  "capacitor://localhost",
  canonicalPublicUrl(),
  process.env.APP_URL || "",
  process.env.FRONTEND_URL || "",
  ...(process.env.AURA_ALLOWED_ORIGINS || "").split(","),
].map(normalizeCorsOrigin).filter(Boolean));

app.use((req, res, next) => {
  const origin = req.get("origin") || "";
  const requestOrigin = origin ? normalizeCorsOrigin(origin) : "";
  const sameOrigin = Boolean(requestOrigin && requestOrigin === normalizeCorsOrigin(req.protocol + "://" + req.get("host")));
  const localDevelopmentOrigin = (() => {
    // MODO LOCAL (build production no aparelho): origens loopback do
    // próprio app são legítimas; site externo continua barrado.
    if ((process.env.NODE_ENV === "production" && !isLocalMode()) || !origin) return false;
    try {
      const parsed = new URL(origin);
      return ["localhost", "127.0.0.1"].includes(parsed.hostname) &&
        ["http:", "https:"].includes(parsed.protocol);
    } catch {
      return false;
    }
  })();
  const allowOpaqueOrigin = origin === "null" && (process.env.AURA_ALLOW_NULL_ORIGIN === "true" || isLocalMode());
  const allowed = !origin || sameOrigin || allowedCorsOrigins.has(requestOrigin) || localDevelopmentOrigin || allowOpaqueOrigin;

  res.header("Vary", "Origin");
  // Never reflect an arbitrary Origin. Same-origin Aura pages and explicitly
  // configured integrations are allowed; all other browser origins are denied.
  if (origin && allowed) {
    res.header("Access-Control-Allow-Origin", origin);
    res.header("Access-Control-Allow-Credentials", "true");
    res.header("Access-Control-Expose-Headers", "X-Trace-Id, X-Request-Id, X-Aura-Session");
  }
  res.header("Permissions-Policy", "tools=(self)");

  if (req.method === "OPTIONS") {
    if (!allowed) return res.sendStatus(403);
    res.header("Access-Control-Allow-Methods", "GET,HEAD,POST,PUT,PATCH,DELETE,OPTIONS");
    res.header(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization, X-Requested-With, X-Trace-Id, X-Request-Id, X-Aurora-Operator-Mode, X-Aura-Client, X-Aura-Native",
    );
    res.header("Access-Control-Max-Age", "600");
    return res.sendStatus(204);
  }
  if (origin && !allowed && !["GET", "HEAD"].includes(req.method)) {
    return res.status(403).json({ message: "Origem não autorizada." });
  }
  next();
});

// O gateway Aurora/Universal pode transportar a correlação ponta a ponta.
// O IntegrateSystem preserva os IDs e cria novos apenas quando necessário.
app.use((req, res, next) => {
  const traceId = req.get("x-trace-id")?.trim() || randomUUID();
  const requestId = req.get("x-request-id")?.trim() || randomUUID();


  res.locals.traceId = traceId;
  res.locals.requestId = requestId;

  runWithAuraContext(
    { traceId, requestId, source: "http" },
    () => {
      runtimeEvent("request-correlation", `${req.method} ${req.path}`, {
        phase: "http",
        traceId,
        requestId,
      });
      next();
    },
  );
});

// O nível Supremo é o único modo operacional ativo inicialmente.
// A política fica centralizada e os IDs continuam disponíveis para auditoria.
app.use(supremeOperatorMiddleware);
registerAuraDirectMcp(app);
registerMcpCompatibilityController(app);

export function log(message: string, source = "express") {
  const formattedTime = new Date().toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });

  console.log(`${formattedTime} [${source}] ${message}`);
  // Sem runtimeEvent aqui: log de rotina não grava em arquivo/banco.
}

app.use((req, res, next) => {
  const start = Date.now();
  const requestPath = req.path;

  const originalResJson = res.json;
  res.json = function (bodyJson, ...args) {
    return originalResJson.apply(res, [bodyJson, ...args]);
  };

  res.on("finish", () => {
    const duration = Date.now() - start;

    // Só erro/lentidão viram evento persistido; request normal é só log.
    // 401 de sonda pré-login (user/auth/me/activity) é esperado, não erro.
    const unauthProbe = res.statusCode === 401 && (
      requestPath === "/api/user" || requestPath === "/api/auth/me" ||
      requestPath === "/api/hibernation/activity");
    if (!unauthProbe && (res.statusCode >= 400 || duration > 2000)) runtimeEvent("http-request", `${req.method} ${requestPath}`, {
      phase: "http",
      method: req.method,
      path: requestPath,
      statusCode: res.statusCode,
      durationMs: duration,
      contentLength: res.getHeader("content-length") || null,
      traceId: res.locals.traceId || null,
      requestId: res.locals.requestId || null,
      operatorMode: res.locals.operatorMode || null,
    });

    // Polling de status com sucesso não é log (logs PC 23/12: 343x
    // db/status + 62x google-drive/status enchiam o painel e escondiam
    // erro de verdade). Erro (>=400) e lentidão (>2s) sempre aparecem.
    const quietUnauthProbe = res.statusCode === 401 && (
      requestPath === "/api/user" || requestPath === "/api/auth/me" ||
      requestPath === "/api/hibernation/activity");
    const quietPolling = quietUnauthProbe || (res.statusCode < 400 && duration <= 2000 && (
      requestPath === "/api/db/status" ||
      requestPath === "/api/google-drive/status" ||
      requestPath === "/api/hibernation/activity" ||
      requestPath === "/api/hibernation" ||
      requestPath === "/api/user" ||
      requestPath === "/api/platform-state"));
    if (!quietPolling && requestPath.startsWith("/api") && requestPath !== "/api/runtime/event") {
      log(`${req.method} ${requestPath} ${res.statusCode} in ${duration}ms`, "express");
      if (!requestPath.startsWith("/api/logs")) {
        runtimeLogOnly("http-route", `${req.method} ${requestPath} ${res.statusCode} ${duration}ms`, {
          phase: "http", method: req.method, path: requestPath,
          statusCode: res.statusCode, durationMs: duration,
          traceId: res.locals.traceId || null, requestId: res.locals.requestId || null,
        });
      }
    }
  });

  next();
});

// Public status endpoint returns liveness only; never expose process, host, or operator internals.
app.get("/api/runtime/status", (_req: Request, res: Response) => {
  // Public liveness must not disclose correlation identifiers or internal operator mode.
  res.removeHeader("X-Trace-Id");
  res.removeHeader("X-Request-Id");
  res.removeHeader("X-Aurora-Operator-Mode");
  res.status(appReady ? 200 : 503).json({
    status: appReady ? "ok" : "starting",
    service: "integrated-system",
    timestamp: new Date().toISOString(),
    uptimeSeconds: Math.floor(process.uptime()),
  });
});

let localMirrorsHydrated = false;
export async function initApp(httpServerOverride?: import("http").Server) {
  const initStartedAt = Date.now();
  try {
    runtimeEvent("database-init", "Iniciando banco de dados", {
      phase: "initialization",
      progress: 10,
    });

    const { setupDatabase, setupExternalMirrors, verifyNeonInBackground } = await import("./db");
    await setupDatabase();
    // Merge durável ANTES das rotas: checkpoint velho nunca faz rollback
    // de caixa/venda/platform_state já commitados no Neon (18/12).
    const { ensureCashierSchema } = await import("./cashier-schema");
    ensureCashierSchema();
    // Tabelas financeiras ANTES do merge durável (P1 PR #70): sem elas o
    // restoreDurableMerge pulava financial_entries/settlements (PRAGMA
    // vazio) e conta/baixa commitada no Neon sumia no boot seguinte.
    const { ensureFinanceiroSchema } = await import("./financeiro");
    ensureFinanceiroSchema();
    // Tabelas do Duzzy Mobility ANTES do merge durável, pelo mesmo motivo:
    // sem elas o restoreDurableMerge pularia mobility_* commitadas no Neon.
    const { ensureMobilitySchema } = await import("./mobility");
    ensureMobilitySchema();
    // Contas ANTES do merge durável: sem controls/audit o merge pulava a
    // conta subordinada commitada no Neon (furo Nataly/split-brain).
    const { localSqlite } = await import("./db");
    localSqlite.exec(
      "CREATE TABLE IF NOT EXISTS aura_account_controls(user_id INTEGER PRIMARY KEY,status TEXT NOT NULL DEFAULT 'active',permissions TEXT NOT NULL DEFAULT '{}',updated_by INTEGER,updated_at INTEGER NOT NULL DEFAULT 0);" +
      "CREATE TABLE IF NOT EXISTS aura_account_audit(id INTEGER PRIMARY KEY AUTOINCREMENT,actor_user_id INTEGER,target_user_id INTEGER,action TEXT NOT NULL,details TEXT NOT NULL DEFAULT '{}',ip_address TEXT,user_agent TEXT,created_at INTEGER NOT NULL DEFAULT 0)",
    );
    if (isLocalMode() && getLocalBootSource() === "remote-merge") {
      // Hidratação Turso ANTES do merge Neon (22/12/2026, divergência
      // Nataly no EXE): o Turso é espelho velho e a hidratação apaga/
      // substitui users+enterprises — rodando depois, ela desfazia o
      // merge durável e a conta nascia sem estabelecimento no aparelho.
      // Base Turso primeiro; Neon durável por cima é a verdade recente.
      try {
        await setupExternalMirrors();
        localMirrorsHydrated = true;
      } catch (mirrorError: any) {
        console.error("[LOCAL] Hidratação da fonte remota falhou; seguindo degradado:", mirrorError?.message || String(mirrorError));
      }
    }
    // Colunas fiscais (products cest/icms/pis/cofins, nfce) ANTES do merge:
    // sem elas o payload durável perdia a coluna no boot (failover fiscal).
    try { (await import("./fiscal/fiscal-store")).ensureFiscalTables(); } catch {}
    const { restoreDurableMerge, migrateStockUnitsToGramsOnce, seedMissingIdentityRows } = await import("./durability");
    const durableMerge = await restoreDurableMerge();
    // Frente canônica (web/checkpoint Drive) semeia no Neon a identidade
    // que falta (empresas/settings/usuários) para PC/tablet enxergarem a
    // mesma verdade sem Drive provisionado. Aparelho com cache velho
    // nunca semeia. Falha aqui degrada com log, nunca derruba o boot.
    if (!isLocalMode() || getLocalBootSource() === "drive-checkpoint") {
      try { await seedMissingIdentityRows(); }
      catch (seedError: any) {
        console.warn("[DURABILITY] Seed de identidade adiado:", seedError?.message || String(seedError));
      }
    }
    // Split-brain Nataly: boot de legado ou merge Neon precisa materializar
    // o checkpoint v2 (fencing) sem esperar escrita nova; atraso evita pico
    // de memória do restore+export no mesmo instante.
    const { lastRestoredDriveFileName } = await import("./db");
    if (durableMerge.merged > 0 || lastRestoredDriveFileName !== "sqlite-backup-v2.db") {
      const { requestDurableCheckpoint } = await import("./googleDriveBackup");
      const t = setTimeout(() => requestDurableCheckpoint("boot-v2-fencing"), 60_000);
      t.unref?.();
    }
    // Estoque kg->gramas (uma vez, atômico no Neon + seed durável do estoque)
    // antes das rotas: nenhuma venda/CRUD com unidade ambígua.
    await migrateStockUnitsToGramsOnce();
    if (isLocalMode()) {
      // Baseline do cache: boot a partir de checkpoint/cache limpo não
      // vira "dirty" só pelas migrações de setup — dirty é escrita de
      // negócio ainda não sincronizada. Cache dirty offline continua dirty.
      const { flushLocalSqliteCache, lastRestoredDriveCheckpointAt } = await import("./db");
      flushLocalSqliteCache();
      const bootSource = getLocalBootSource();
      if (bootSource === "drive-checkpoint") {
        markLocalCacheSynced(lastRestoredDriveCheckpointAt || Date.now());
      } else if (bootSource === "cache") {
        markLocalCacheSynced(readLocalCacheMeta().driveCheckpointAt || Date.now());
      }
    }
    console.log(`[BOOT] setupDatabase (local + sessões Neon) em ${Date.now() - initStartedAt}ms`);

    // One-time-by-absence master provisioning. The password is supplied only as
    // a Secret Manager secret; it is scrypt-hashed and never logged or returned by an API.
    const masterUsername = String(process.env.AURA_MASTER_USERNAME || "master").trim();
    const masterPassword = String(process.env.AURA_MASTER_PASSWORD || "");
    if (masterPassword) {
      if (masterPassword.length < 24) {
        console.error("[SECURITY] Master provisioning skipped: configured password is shorter than 24 characters.");
      } else {
        const existingMaster = await storage.getUserByUsername(masterUsername);
        if (!existingMaster) {
          const salt = randomBytes(16).toString("hex");
          const hash = (await scryptAsync(masterPassword, salt, 64)) as Buffer;
          await storage.createUser({
            username: masterUsername,
            password: `${hash.toString("hex")}.${salt}`,
            role: "owner",
          } as any);
          const verifiedMaster = await storage.getUserByUsername(masterUsername);
          if (!verifiedMaster || String(verifiedMaster.role).toLowerCase() !== "owner") {
            throw new Error("[SECURITY] Master account creation could not be verified.");
          }
          console.log("[BOOT] Master owner account created through mirrored storage.");
        } else {
          const currentRole = String(existingMaster.role || "").trim().toLowerCase();
          if (currentRole !== "owner") {
            console.error("[SECURITY] Master provisioning skipped: configured username is already occupied; no account was changed.");
          } else {
            console.log("[BOOT] Existing master owner account found; password was not changed.");
          }
        }
        // Do not retain the plaintext secret in the running process.
        process.env.AURA_MASTER_PASSWORD = "";
      }
    } else {
      // Modo local: identidade canônica vem do merge Neon, sem segredo
      // master no aparelho — não é erro nem warning.
      if (!isLocalMode()) console.log("[BOOT] Master account provisioning skipped; secure master secret is not configured.");
    }

    // Explicitly authorized, narrowly scoped bootstrap for the named MCP operator.
    // Never promotes arbitrary users: the exact username must be configured in the environment (Secret Manager).
    const promoteAdminUsername = String(process.env.AURA_PROMOTE_ADMIN_USERNAME || process.env.MCP_MASTER_USERNAME || process.env.AURA_AGENT_OPERATOR_USERNAME || "").trim();
    if (promoteAdminUsername) {
      try {
        const operator = await storage.getUserByUsername(promoteAdminUsername);
        if (!operator) {
          runtimeEvent("mcp-operator-bootstrap-skipped", "Conta de operador MCP configurada não encontrada; promoção ignorada", {
            phase: "security", username: promoteAdminUsername, reason: "operator-not-found",
          });
          console.error("[SECURITY] Configured MCP operator account not found; privilege promotion skipped.");
        } else {
          const currentRole = String((operator as any).role || "").trim().toLowerCase();
          if (!["admin", "owner"].includes(currentRole)) {
            await storage.updateUser(operator.id, { role: "admin" } as any);
            runtimeEvent("mcp-operator-role-promoted", "Conta de operador MCP autorizada promovida a admin", {
              phase: "security", username: promoteAdminUsername,
              previousRole: currentRole || "unset", role: "admin",
            });
            console.log("[SECURITY] Authorized MCP operator promoted to admin.");
          } else {
            console.log("[SECURITY] Authorized MCP operator already has a privileged role.");
          }
        }
      } catch (bootstrapError) {
        runtimeError(bootstrapError, "Falha no bootstrap de privilégio MCP; servidor continuará sem elevar privilégios", {
          phase: "security", username: promoteAdminUsername,
        });
        console.error("[SECURITY] MCP operator bootstrap failed; server will continue without privilege elevation.");
      }
    }

    runtimeEvent("database-ready", "Banco de dados SQLite inicializado", {
      phase: "initialization",
      progress: 25,
    });

    // Correção 12/12/2026: nada que dependa de rede externa (Neon, Drive,
    // réplicas, schema de crédito) pode segurar o appReady — era isso que
    // mantinha /api em 503 "Servidor iniciando" por minutos e fazia o
    // Cloud Run escalar instâncias que nunca ficavam prontas. As rotas sobem
    // já; o restante roda em segundo plano logo após o ready (abaixo), com
    // falha registrada e degradação explícita, nunca 503 eterno.
    await registerRoutes(httpServerOverride ?? httpServer, app);
    registerHibernation(app); // após sessão/Passport: gate + botão mestre
    console.log(`[BOOT] rotas registradas em ${Date.now() - initStartedAt}ms`);

    // Browser renderer telemetry must run after Passport session middleware.
    // Electron/MCP clients may alternatively authenticate with a scoped bearer token.
    app.post("/api/runtime/event", (req: Request, res: Response) => {
      const token = req.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
      const mcpAuthorized = Boolean(token && verifyMcpAccessToken(token, "aura.execute"));
      const sessionAuthorized =
        typeof (req as any).isAuthenticated === "function" &&
        (req as any).isAuthenticated();
      if (!sessionAuthorized && !mcpAuthorized) {
        return res.status(401).json({ ok: false, error: "Authenticated session or scoped MCP token required" });
      }

      const body = req.body && typeof req.body === "object" ? req.body : {};
      // Lote do cliente (telemetria em batch) ou evento único (MCP/legado).
      const items = Array.isArray(body.events) ? body.events.slice(0, 100) : [body];
      for (const item of items) {
        if (!item || typeof item !== "object") continue;
        const event = typeof item.event === "string" ? item.event.slice(0, 200) : "renderer-event";
        const message = typeof item.message === "string" ? item.message.slice(0, 2000) : "Evento recebido do renderer";
        const data = item.data && typeof item.data === "object" ? item.data : {};
        runtimeEvent(event, message, {
          phase: "renderer",
          source: sessionAuthorized ? "renderer" : "mcp",
          userId: sessionAuthorized ? Number((req as any).user?.id) || null : null,
          traceId: res.locals.traceId || null,
          requestId: res.locals.requestId || null,
          operatorMode: res.locals.operatorMode || null,
          ...data,
        });
      }
      res.json({ ok: true, accepted: items.length });
    });

    // Runtime diagnostics are visible to authenticated system administrators only.
    // Scoped MCP read tokens remain supported for service-to-service diagnostics.
    app.get("/api/runtime/observability", async (req: Request, res: Response) => {
      const token = req.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
      const mcpAuthorized = Boolean(token && verifyMcpAccessToken(token, "aura.read"));
      const role = String((req as any).user?.role || "").toLowerCase();
      const adminSession =
        typeof (req as any).isAuthenticated === "function" &&
        (req as any).isAuthenticated() &&
        ["owner", "admin"].includes(role);
      const localOnly = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(String(req.ip || ""));
      if (!adminSession && !mcpAuthorized && !localOnly) {
        return res.status(401).json({ ok: false, error: "Authenticated administrator or scoped MCP token required" });
      }
      res.json(await getRuntimeObservability({
        limit: Number(req.query.limit ?? 250),
        sinceSequence: Number(req.query.sinceSequence ?? 0),
        event: typeof req.query.event === "string" ? req.query.event : undefined,
        traceId: typeof req.query.traceId === "string" ? req.query.traceId : undefined,
        requestId: typeof req.query.requestId === "string" ? req.query.requestId : undefined,
      }));
    });

    registerCreditInternalSqliteRoutes(app);
    registerEmployeeRoutes(app);
    registerBootstrapPairing(app);

    // OAuth do MCP é registrado depois das sessões/Passport para que uma sessão
    // mestre já autenticada possa autorizar o ChatGPT sem pedir usuário e senha novamente.
    registerMcpOAuth(app);

    // Readiness flips as soon as DB-local + routes are registered; static,
    // universal-status and external mirrors below must not hold /ready.
    appReady = true;
    if (!localMirrorsHydrated) void setupExternalMirrors().catch((error: any) => {
      console.error("[DB DEGRADED] Espelhos externos (Turso) falharam; SQLite local segue autoritativo:", error?.message || String(error));
    });

    // A checagem MCP roda depois que o HTTP server estiver efetivamente escutando.

    runtimeEvent("routes-ready", "Rotas da aplicação registradas", {
      phase: "initialization",
      progress: 55,
    });

    const requireDatabaseAdmin = (req: Request, res: Response, next: NextFunction) => {
      const user = (req as any).user;
      const role = String(user?.role || "").trim().toLowerCase();
      if (!user || !["admin", "owner"].includes(role)) {
        return res.status(403).json({ ok: false, error: "Acesso administrativo necessário." });
      }
      next();
    };

    app.get("/api/database/config", requireDatabaseAdmin, (_req: Request, res: Response) => {
      res.json(getDatabaseBackupConfig());
    });

    app.get("/api/database/status", requireDatabaseAdmin, async (_req: Request, res: Response) => {
      try {
        res.json(await getDatabaseBackupStatus());
      } catch (error: any) {
        res.status(503).json({ ok: false, error: error?.message || String(error) });
      }
    });

    app.post("/api/database/backup", requireDatabaseAdmin, async (_req: Request, res: Response) => {
      const result = await backupSqliteToGoogleDrive({ force: true });
      if (!result) return res.status(503).json({ accepted: false, error: "Backup SQLite/Google Drive não foi confirmado." });
      res.json({ accepted: true, fileId: result });
    });

    // Formatar/limpar banco + checkpoints por dia (Victor 25/12/2026):
    // guarda própria owner/admin/mestre dentro das rotas.
    registerDatabaseFormatRoutes(app);

    app.get("/api/google-drive/status", async (req: Request, res: Response) => {
      const user = (req as any).user;
      const masterUsernames = new Set(
        String(process.env.AURA_SYSTEM_OWNER_USERNAMES || "skelletu,orquideas")
          .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
      );
      const fullStatus = Boolean(
        (req as any).auroraOperator || (req as any).mcpClaims ||
        user?.__masterAccessAuthorized === true ||
        masterUsernames.has(String(user?.username || "").trim().toLowerCase()),
      );
      if (!fullStatus) {
        const status = await getGoogleDriveBackupStatusDetailed();
        return res.json({
          available: status.available,
          provider: "google-drive-sqlite",
          durable: status.available && !status.durableCheckpointPending,
          lastSuccessfulBackupAt: status.lastSuccessfulBackupAt,
          durableCheckpointPending: status.durableCheckpointPending,
          antiClobberBlocked: status.antiClobberBlocked,
          antiClobberReason: status.antiClobberReason,
          drivePrincipalAvailable: status.drivePrincipalAvailable,
          deferred: status.deferred,
          // Drive é o banco principal em todos os dispositivos (Victor
          // 23/12/2026 11:33); Neon/Turso são contingência. Ausência do
          // Drive é indisponibilidade do principal, também no aparelho.
          localMode: isLocalMode(),
          driveRequired: true,
          primaryDatabase: "google-drive",
          lastErrorMessage: status.available ? null : "Google Drive (banco principal) indisponível neste aparelho; operando em contingência.",
          errorCurrent: status.errorCurrent,
          serverBuild: (process.env.AURA_BUILD_SHA && process.env.AURA_BUILD_SHA !== "dev" ? process.env.AURA_BUILD_SHA : process.env.K_REVISION) || "dev",
          message: status.antiClobberBlocked
            ? "Drive principal indisponível neste aparelho (contingência): checkpoint recusado pela guarda anti-clobber."
            : status.available
            ? "Google Drive (banco principal) conectado."
            : "Google Drive (banco principal) indisponível neste aparelho; Neon/Turso são contingência até o Drive conectar.",
          timestamp: Date.now(),
        });
      }
      res.json({ ...(await getGoogleDriveBackupStatusDetailed()), replicas: await getReplicaDisplayStatus() });
    });

    app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
      // Resposta já enviada (ex.: store de sessão falhando no save/touch
      // DEPOIS do res.json): nunca tentar responder de novo — era o
      // ERR_HTTP_HEADERS_SENT dos logs do PC 23/12 15:06/15:21.
      if (res.headersSent) {
        runtimeError(err, "Erro após resposta já enviada (headersSent, sem nova resposta)", {
          phase: "http",
          traceId: res.locals.traceId || null,
          requestId: res.locals.requestId || null,
          operatorMode: res.locals.operatorMode || null,
        });
        if (!res.writableEnded) res.end();
        return;
      }
      const status = err.status || err.statusCode || 500;
      const message = err.message || "Internal Server Error";

      runtimeError(err, "Erro do servidor ao processar uma requisição", {
        phase: "http",
        statusCode: status,
        traceId: res.locals.traceId || null,
        requestId: res.locals.requestId || null,
        operatorMode: res.locals.operatorMode || null,
      });

      res.status(status).json({ message });
    });

    const isProduction =
      process.env.NODE_ENV === "production" || !!process.env.VERCEL;

    if (isProduction) {
      runtimeEvent("static-ready", "Serviço de arquivos estáticos preparado", {
        phase: "initialization",
        progress: 80,
      });
      // Estáticos já registrados no boot (antes das rotas da API); o
      // fallback SPA ignora /api, então não há conflito.
    } else {
      try {
        const { setupVite } = await import("./vite");
        await setupVite(httpServer, app);
        runtimeEvent("vite-ready", "Vite preparado para desenvolvimento", {
          phase: "initialization",
          progress: 80,
        });
      } catch (e) {
        runtimeError(e, "Vite setup skipped or failed", {
          phase: "initialization",
        });
      }
    }

    runtimeEvent("server-app-ready", "Aplicação do servidor pronta para escutar", {
      phase: "server",
      progress: 90,
    });

    // Sem UNIVERSAL_SERVER_URL apontando para um serviço no Google Cloud, o
    // status responde "não configurado" em vez de chamar host removido.
    const universalServerUrl = String(process.env.UNIVERSAL_SERVER_URL || "").trim().replace(/\/$/, "");
    const universalConfigured = Boolean(universalServerUrl) && !isRemovedRenderHost(universalServerUrl);
    app.get("/api/universal/status", async (req: Request, res: Response) => {
      if (!universalConfigured) {
        return res.status(503).json({
          connected: false,
          configured: false,
          url: null,
          latencyMs: 0,
          operatorMode: res.locals.operatorMode || "supreme",
          error: "UNIVERSAL_SERVER_URL não configurada no Google Cloud.",
        });
      }
      const startedAt = Date.now();
      try {
        const response = await fetch(universalServerUrl + "/api/healthz", {
          headers: {
            Accept: "application/json",
            "X-Trace-Id": res.locals.traceId,
            "X-Request-Id": res.locals.requestId,
            "X-Aurora-Operator-Mode": res.locals.operatorMode || "supreme",
          },
          signal: AbortSignal.timeout(8000),
        });
        const body = await response.json().catch(() => null);
        res.status(response.ok ? 200 : 503).json({
          connected: response.ok,
          url: universalServerUrl,
          latencyMs: Date.now() - startedAt,
          statusCode: response.status,
          traceId: res.locals.traceId,
          requestId: res.locals.requestId,
          operatorMode: res.locals.operatorMode || "supreme",
          universal: body,
        });
      } catch (error: any) {
        res.status(503).json({
          connected: false,
          url: universalServerUrl,
          latencyMs: Date.now() - startedAt,
          traceId: res.locals.traceId,
          requestId: res.locals.requestId,
          operatorMode: res.locals.operatorMode || "supreme",
          error: error?.message || String(error),
        });
      }
    });

    appReady = true;
    runtimeEvent("server-ready", "Aplicação pronta após inicialização do banco e das rotas", {
      phase: "server",
      progress: 100,
    });
    console.log(`[BOOT] API pronta em ${Date.now() - initStartedAt}ms; rss=${Math.round(process.memoryUsage().rss / 1048576)}MiB; verificações externas seguem em segundo plano`);

    // Segundo plano (não bloqueia a API): verificação completa do Neon
    // (triggers de auditoria, paridade, migração de sessões), persistência
    // durável de eventos, schema do Crédito Interno e schedulers de
    // backup/réplica. Falha aqui degrada só o subsistema, com motivo logado.
    void (async () => {
      // Correção 12/12/2026 (2ª rodada): o processo morria ~4s após o
      // ready, em ciclo de ~13s, mesmo sem export imediato de backup.
      // Nada pesado roda nos primeiros 45s; tarefas escalonadas com log
      // de rss para provar o pico que derruba a instância.
      const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      // MODO LOCAL: sem throttling de Cloud Run, sync/checkpoint começam já
      // (escrita offline sincroniza assim que o app abre com rede).
      await wait(isLocalMode() ? 2_000 : 45_000);
      console.log(`[BOOT] segundo plano iniciando; rss=${Math.round(process.memoryUsage().rss / 1048576)}MiB uptime=${Math.floor(process.uptime())}s`);
      try {
        await verifyNeonInBackground();
      } catch (neonError: any) {
        console.error("[DB DEGRADED] Verificação do Neon em segundo plano falhou; aplicação principal preservada:", neonError?.message || String(neonError));
        runtimeEvent("neon-background-verify-failed", "Verificação do Neon em segundo plano falhou; aplicação principal preservada", {
          phase: "database",
          reason: neonError?.code || "neon-verify-failed",
        });
      }
      try {
        await enableDurableRuntimePersistence();
      } catch (persistenceError: any) {
        console.error("[RUNTIME DEGRADED] Persistência durável de eventos indisponível:", persistenceError?.message || String(persistenceError));
      }
      try {
        await ensureCreditInternalSchema();
      } catch (creditSchemaError: any) {
        // The credit-internal module is Neon-backed. A quota/outage in that optional
        // subsystem must not take the entire application offline when another
        // configured database is serving the core application.
        console.error("[DB DEGRADED] Crédito Interno indisponível durante a inicialização; aplicação principal continuará ativa:", creditSchemaError?.message || String(creditSchemaError));
        runtimeEvent("credit-internal-schema-unavailable", "Módulo Crédito Interno temporariamente indisponível; aplicação principal preservada", {
          phase: "database",
          reason: creditSchemaError?.code || "schema-bootstrap-failed",
        });
      }
      // The first durable SQLite checkpoint has priority over replica publication.
      startGoogleDriveBackupScheduler(); // tick pula hibernando; app instalado em uso libera checkpoint
      runtimeEvent("backup-scheduler-ready", "Backup prioritário do SQLite/Google Drive iniciado", {
        phase: "initialization",
        progress: 30,
      });
      // Sync bidirecional via Neon (30s): puxa escrita das outras frentes
      // (PC/tablet/Render) sem roubar fencing e sobe a fila pendente.
      // Roda também hibernando? Não: hibernação é economia; ao acordar o
      // ciclo seguinte reconcilia. Local e Render ligam igual.
      if (!isHibernating()) {
        try { (await import("./durability")).startDurableSyncScheduler(); } catch {}
      }
      if (!isHibernating()) startReplicaSyncScheduler();
      runtimeEvent("database-replica", "Fila persistente iniciada após o agendamento prioritário do backup SQLite/Google Drive", {
        phase: "initialization",
        intervalMs: Number(process.env.AURA_REPLICA_SYNC_INTERVAL_MS || 300000),
      });
      console.log(`[BOOT] tarefas de segundo plano concluídas em ${Date.now() - initStartedAt}ms`);
    })();

    return { app, httpServer: httpServerOverride ?? httpServer };
  } catch (error) {
    runtimeError(error, "Falha crítica durante a inicialização do servidor", {
      phase: "initialization",
      traceId: undefined,
      requestId: undefined,
    });
    throw error;
  }
}

process.on("uncaughtException", (error) => {
  runtimeError(error, "uncaughtException no servidor");
});

process.on("unhandledRejection", (reason) => {
  runtimeError(reason, "unhandledRejection no servidor");
});

export default app;