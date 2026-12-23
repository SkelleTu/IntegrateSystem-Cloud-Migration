import fs from "fs";
import path from "path";
import os from "os";
import { getAuraContext } from "./aura-request-context";

function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    const lower = key.toLowerCase();
    if (
      lower.includes("authorization") ||
      lower === "token" ||
      lower.includes("access_token") ||
      lower.includes("refresh_token") ||
      lower.includes("client_secret") ||
      lower.includes("password") ||
      lower.includes("secret")
    ) out[key] = "[REDACTED]";
    else out[key] = redact(raw);
  }
  return out;
}

const enabled = !process.env.VERCEL && process.env.AURA_RUNTIME_DISABLED !== "1";
const runtimeDir = process.env.AURA_RUNTIME_DIR
  ? path.resolve(process.env.AURA_RUNTIME_DIR)
  : path.join(process.cwd(), "runtime");

const statusFile = path.join(runtimeDir, "aura-runtime.json");
const eventsFile = path.join(runtimeDir, "aura-runtime.jsonl");
const startedAt = Date.now();
const sessionId =
  process.env.AURA_RUNTIME_SESSION ||
  `${new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 17)}-${Math.random().toString(16).slice(2, 10)}`;
const heartbeatMs = Math.max(
  100,
  Number.parseInt(process.env.AURA_RUNTIME_HEARTBEAT_MS || "30000", 10) || 30000,
);

let sequence = 0;
let lastRemotePersistWarnAt = 0;
// Anel de logs em tempo real (Victor 23/12/2026): 100% do sistema visível
// no painel aberto na landing/login — rotas, console, erros, furos.
// Só memória (últimos 1000), sem custo de arquivo/banco por linha; a
// persistência continua nas regras existentes do runtimeEvent.
export type RuntimeLogRecord = {
  sequence: number; timestamp: string; event: string; message: string;
  level: "error" | "warn" | "info"; data: Record<string, unknown>;
};
const logRing: RuntimeLogRecord[] = [];
const logListeners = new Set<(r: RuntimeLogRecord) => void>();
function levelOf(event: string, data: Record<string, unknown>): RuntimeLogRecord["level"] {
  const l = String(data.level || "").toLowerCase();
  if (l === "error" || event === "error" || /error|failed|rejection|exception/.test(event)) return "error";
  if (l === "warn" || /warn|deferred|retry/.test(event)) return "warn";
  const sc = Number(data.statusCode || 0);
  if (sc >= 500) return "error";
  if (sc >= 400) return "warn";
  return "info";
}
function pushLogRing(event: string, message: string, data: Record<string, unknown>, seq?: number) {
  const rec: RuntimeLogRecord = {
    sequence: seq ?? sequence, timestamp: new Date().toISOString(),
    event, message: String(message).slice(0, 2000),
    level: levelOf(event, data),
    data: redact(data) as Record<string, unknown>,
  };
  logRing.push(rec);
  if (logRing.length > 1000) logRing.splice(0, logRing.length - 1000);
  for (const fn of logListeners) { try { fn(rec); } catch {} }
  return rec;
}
/** Linha só do painel ao vivo (ex.: cada rota HTTP): não grava arquivo/banco. */
export function runtimeLogOnly(event: string, message: string, data: Record<string, unknown> = {}) {
  sequence += 1;
  return pushLogRing(event, message, data, sequence);
}
export function getRuntimeLogs(since = 0, limit = 500): RuntimeLogRecord[] {
  return logRing.filter((r) => r.sequence > since).slice(-limit);
}
export function subscribeRuntimeLogs(fn: (r: RuntimeLogRecord) => void): () => void {
  logListeners.add(fn);
  return () => logListeners.delete(fn);
}
let heartbeatTimer: NodeJS.Timeout | undefined;
let lastPhase = "server";
let lastMessage = "Inicializando servidor";
let lastProgress = 0;

let consoleCaptureInstalled = false;
const originalConsole = {
  log: console.log.bind(console),
  info: console.info.bind(console),
  warn: console.warn.bind(console),
  error: console.error.bind(console),
  debug: console.debug.bind(console),
};

function serializeConsoleArgument(value: unknown): unknown {
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      stack: value.stack,
    };
  }

  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }

  try {
    const serialized = JSON.stringify(value);
    return serialized && serialized.length <= 8000
      ? JSON.parse(serialized)
      : String(value);
  } catch {
    return String(value);
  }
}

export function installConsoleCapture() {
  if (!enabled || consoleCaptureInstalled) return;
  consoleCaptureInstalled = true;

  const capture = (
    level: "log" | "info" | "warn" | "error" | "debug",
    original: (...args: any[]) => void,
  ) => (...args: any[]) => {
    original(...args);

    try {
      runtimeEvent("console", args.map(serializeConsoleArgument).join(" "), {
        phase: "console",
        level,
        arguments: args.map(serializeConsoleArgument),
      });
    } catch {
      // Diagnostic capture must never break application logging.
    }
  };

  console.log = capture("log", originalConsole.log) as typeof console.log;
  console.info = capture("info", originalConsole.info) as typeof console.info;
  console.warn = capture("warn", originalConsole.warn) as typeof console.warn;
  console.error = capture("error", originalConsole.error) as typeof console.error;
  console.debug = capture("debug", originalConsole.debug) as typeof console.debug;
}


function ensureRuntimeDir() {
  if (!enabled) return;
  fs.mkdirSync(runtimeDir, { recursive: true });
}

function writeStatus(extra: Record<string, unknown> = {}) {
  if (!enabled) return;

  ensureRuntimeDir();

  const status = {
    sessionId,
    process: "server",
    pid: process.pid,
    hostname: os.hostname(),
    updatedAt: new Date().toISOString(),
    uptimeMs: Date.now() - startedAt,
    heartbeatMs,
    phase: lastPhase,
    message: lastMessage,
    progress: lastProgress,
    ...extra,
  };

  const tempFile = `${statusFile}.tmp-${process.pid}`;
  fs.writeFileSync(tempFile, JSON.stringify(status, null, 2), "utf8");
  try {
    fs.renameSync(tempFile, statusFile);
  } catch {
    fs.writeFileSync(statusFile, JSON.stringify(status, null, 2), "utf8");
    try { fs.unlinkSync(tempFile); } catch {}
  }
}

export function runtimeEvent(
  event: string,
  message: string,
  data: Record<string, unknown> = {},
) {
  if (!enabled) return;

  ensureRuntimeDir();
  sequence += 1;
  lastPhase = String(data.phase || lastPhase);
  lastMessage = message;

  if (typeof data.progress === "number") {
    lastProgress = Math.max(0, Math.min(100, data.progress));
  }

  const context = getAuraContext();
  const enrichedData = {
    ...data,
    traceId: data.traceId ?? context.traceId ?? null,
    requestId: data.requestId ?? context.requestId ?? null,
    source: data.source ?? context.source ?? "server",
  };

  const record = {
    sequence,
    sessionId,
    timestamp: new Date().toISOString(),
    elapsedMs: Date.now() - startedAt,
    process: "server",
    pid: process.pid,
    event,
    message,
    data: enrichedData,
  };

  pushLogRing(event, message, enrichedData, sequence);
  // Eventos ruidosos/de rotina não gravam em arquivo nem banco (custo/OOM):
  // heartbeat, sucesso de rede e navegação ficam só no estado em memória.
  const noisy = /heartbeat|request-success|route-change|window-focus|window-blur|visibility-change|ui-click|ui-focus|ui-change/.test(event);
  if (!noisy) {
    fs.appendFileSync(eventsFile, JSON.stringify(record) + os.EOL, "utf8");
    queueRuntimeEventPersistence(record);
  }
  writeStatus({
    lastEvent: event,
    lastEventAt: record.timestamp,
    lastData: data,
  });
}

let durablePersistenceReady = false;
const pendingDurableEvents: Array<Parameters<typeof persistRuntimeEvent>[0]> = [];

function queueRuntimeEventPersistence(record: Parameters<typeof persistRuntimeEvent>[0]) {
  if (!durablePersistenceReady) {
    // Prevent a circular import while db.ts is still initializing. Keep boot events for a later flush.
    if (pendingDurableEvents.length < 1000) pendingDurableEvents.push(record);
    return;
  }
  void persistRuntimeEvent(record);
}

export async function enableDurableRuntimePersistence() {
  durablePersistenceReady = true;
  const pending = pendingDurableEvents.splice(0, pendingDurableEvents.length);
  // Keep startup flush sequential to preserve event order and avoid SQLite write contention.
  for (const record of pending) {
    await persistRuntimeEvent(record);
  }
}

async function persistRuntimeEvent(record: {
  sequence: number;
  sessionId: string;
  timestamp: string;
  process: string;
  pid: number;
  event: string;
  message: string;
  data: Record<string, unknown>;
}) {
  try {
    const [{ localSqlite, tursoClient, persistLocalSqlite, neonOperational }, { neonPool }] = await Promise.all([import("./db"), import("./neon-db.js")]);
    const context = record.data;
    const redactedData = redact(context);
    const statement = `INSERT INTO runtime_events
      (sequence, session_id, timestamp, process, pid, event, message, trace_id, request_id, source, severity, data)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
    const args = [
      record.sequence,
      record.sessionId,
      Date.parse(record.timestamp),
      record.process,
      record.pid,
      record.event,
      record.message,
      typeof context.traceId === "string" ? context.traceId : null,
      typeof context.requestId === "string" ? context.requestId : null,
      typeof context.source === "string" ? context.source : "server",
      record.event === "error" ? "error" : record.event.includes("warn") ? "warn" : "info",
      JSON.stringify(redactedData),
    ];

    const localWrite = () => {
      const statementHandle = localSqlite.prepare(statement);
      try {
        statementHandle.run(args);
      } finally {
        statementHandle.free();
      }
      persistLocalSqlite();
    };
    const remoteWrite = () => neonPool && neonOperational
      ? neonPool.query(
          `INSERT INTO public.runtime_events
            (sequence, session_id, timestamp, process, pid, event, message, trace_id, request_id, source, severity, data)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
          [
            record.sequence,
            record.sessionId,
            new Date(record.timestamp),
            record.process,
            record.pid,
            record.event,
            record.message,
            typeof context.traceId === "string" ? context.traceId : null,
            typeof context.requestId === "string" ? context.requestId : null,
            typeof context.source === "string" ? context.source : "server",
            record.event === "error" ? "error" : record.event.includes("warn") ? "warn" : "info",
            JSON.stringify(redactedData),
          ],
        )
      : tursoClient
        ? tursoClient.execute({ sql: statement, args })
        : Promise.resolve();

    const [localResult, remoteResult] = await Promise.allSettled([
      Promise.resolve().then(localWrite),
      Promise.resolve().then(remoteWrite),
    ]);

    if (localResult.status === "rejected" || remoteResult.status === "rejected") {
      // Evento local NUNCA é apagado por falha remota (logs PC 23/12:
      // Turso fetch failed apagava o evento e virava erro no painel).
      // Local é a verdade do aparelho; remoto é espelho best-effort.
      if (localResult.status === "fulfilled" && remoteResult.status === "rejected") {
        const now = Date.now();
        if (now - lastRemotePersistWarnAt > 5 * 60_000) {
          lastRemotePersistWarnAt = now;
          originalConsole.warn("[RUNTIME OBSERVABILITY] evento guardado local; espelho remoto falhou (nova tentativa nos próximos eventos):",
            String((remoteResult as PromiseRejectedResult).reason));
        }
        return;
      } else if (localResult.status === "rejected" && remoteResult.status === "fulfilled") {
        if (neonPool && neonOperational) {
          await neonPool.query(
            "DELETE FROM public.runtime_events WHERE session_id = $1 AND sequence = $2",
            [record.sessionId, record.sequence],
          ).catch(() => undefined);
        } else if (tursoClient) {
          await tursoClient.execute({
            sql: "DELETE FROM runtime_events WHERE session_id = ? AND sequence = ?",
            args: [record.sessionId, record.sequence],
          }).catch(() => undefined);
        }
      }
      const localError = localResult.status === "rejected" ? String(localResult.reason) : "";
      const remoteError = remoteResult.status === "rejected" ? String(remoteResult.reason) : "";
      throw new Error(`Runtime event dual-write failed. SQLite: ${localError || "ok"}; remote database: ${remoteError || "ok"}`);
    }
  } catch (error) {
    try {
      originalConsole.error("[RUNTIME OBSERVABILITY] durable event persistence failed:", error);
    } catch {}
  }
}

export function runtimeError(
  error: unknown,
  message = "Erro não tratado",
  data: Record<string, unknown> = {},
) {
  const detail =
    error instanceof Error
      ? {
          name: error.name,
          error: error.message,
          stack: error.stack,
        }
      : {
          error: String(error),
        };

  runtimeEvent("error", message, {
    ...data,
    ...detail,
  });
}

export function startRuntimeMonitor() {
  if (!enabled || heartbeatTimer) return;

  runtimeEvent("server-monitor-start", "Monitor de runtime do servidor iniciado", {
    phase: "server",
    progress: 0,
    heartbeatMs,
  });

  heartbeatTimer = setInterval(() => {
    const memory = process.memoryUsage();

    writeStatus({
      lastEvent: "heartbeat",
      lastEventAt: new Date().toISOString(),
      runtime: {
        memoryRssBytes: memory.rss,
        heapUsedBytes: memory.heapUsed,
        heapTotalBytes: memory.heapTotal,
        externalBytes: memory.external,
        arrayBuffersBytes: memory.arrayBuffers,
      },
    });
  }, heartbeatMs);

  heartbeatTimer.unref();
}

export function stopRuntimeMonitor(reason = "Servidor encerrado") {
  if (!enabled) return;
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = undefined;
  }

  runtimeEvent("server-stop", reason, {
    phase: "shutdown",
    progress: 100,
  });
  writeStatus({
    stoppedAt: new Date().toISOString(),
    stopped: true,
  });
}

export function getRuntimeStatus() {
  if (!enabled) {
    return {
      enabled: false,
      process: "server",
    };
  }

  try {
    return JSON.parse(fs.readFileSync(statusFile, "utf8"));
  } catch {
    return {
      enabled: true,
      process: "server",
      sessionId,
      pid: process.pid,
      updatedAt: new Date().toISOString(),
      uptimeMs: Date.now() - startedAt,
      heartbeatMs,
      phase: lastPhase,
      message: lastMessage,
      progress: lastProgress,
    };
  }
}
