import "./intl-shim";
import { createServer, type Server } from "node:http";
import express, { type Express } from "express";

import {
  installConsoleCapture,
  runtimeError,
  runtimeEvent,
  stopRuntimeMonitor,
} from "./runtimeMonitor";
import { serveStatic } from "./static";
import { isLocalMode, localHost, localModeStatus, localSourceConfig } from "./local-mode";

installConsoleCapture();

let activeHttpServer: Server | undefined;

const shutdown = (signal: "SIGINT" | "SIGTERM") => {
  console.error(`[BOOT] Recebido ${signal} com uptime=${Math.floor(process.uptime())}s rss=${Math.round(process.memoryUsage().rss / 1048576)}MiB`);
  runtimeEvent("signal", `Servidor recebeu ${signal}`, { phase: "shutdown" });
  // Request-based/min=0 (custo): ao escalar a zero o Cloud Run manda SIGTERM;
  // checkpoint final no Drive antes de sair preserva caixa/estado íntegro.
  // Teto de 8s para caber na graça de shutdown; falha não bloqueia a saída
  // (o checkpoint periódico de 5 min continua sendo a rede de segurança).
  const finish = () => {
    stopRuntimeMonitor(`Servidor encerrando por ${signal}`);
    if (activeHttpServer?.listening) {
      activeHttpServer.close(() => process.exit(0));
      const forcedExit = setTimeout(() => process.exit(1), 10_000);
      forcedExit.unref();
    } else {
      process.exit(0);
    }
  };
  void (async () => {
    try {
      // MODO LOCAL: cache operacional gravado já, antes de qualquer rede —
      // fechar o app nunca perde escrita offline.
      if (isLocalMode()) {
        const { flushLocalSqliteCache } = await import("./db");
        flushLocalSqliteCache();
        if (!localSourceConfig().drive) return;
      }
      const { backupSqliteToGoogleDrive } = await import("./googleDriveBackup");
      await Promise.race([
        backupSqliteToGoogleDrive(),
        new Promise((resolve) => setTimeout(resolve, 8_000)),
      ]);
      console.error("[BOOT] Checkpoint final de shutdown concluído (ou teto de 8s).");
    } catch (error) {
      console.error("[BOOT] Checkpoint final falhou; saindo mesmo assim:", error);
    } finally {
      finish();
    }
  })();
};

process.on("warning", (warning) => {
  runtimeError(warning, "Warning emitido pelo Node.js", {
    phase: "node",
    warningName: warning.name,
  });
});

process.on("beforeExit", (code) => {
  runtimeEvent("before-exit", `Processo Node entrando em beforeExit (code ${code})`, {
    phase: "shutdown",
    exitCode: code,
  });
  stopRuntimeMonitor(`Servidor encerrando via beforeExit (code ${code})`);
});

process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));

// Correção 12/12/2026 (init preso / "Servidor iniciando" persistente):
// o import de ./app arrasta server/db.ts, cujo top-level await restaura o
// SQLite canônico do Google Drive (download de 50+ MiB + quick_check) ANTES
// de qualquer listen — medido em produção: instância nova levava ~8s só
// para abrir a porta, e o Cloud Run escalava instâncias que nunca ficavam
// prontas a tempo. Agora a porta abre de imediato com um bootstrap mínimo
// (estáticos/SPA + /health "starting" + /api 503 JSON) e, quando o app real
// termina de importar, o mesmo servidor passa a delegar para ele. Este
// arquivo NÃO pode importar nada que arraste o banco (db/storage/routes).
let realApp: Express | null = null;

function buildBootstrapApp(): Express {
  const bootstrap = express();
  // CORS do bootstrap (25/12/2026, abertura branca/travada no Lenovo):
  // o front embutido (https://localhost) sonda /api/health no backend
  // local com headers x-aura-* ja durante o restore; sem CORS aqui o
  // preflight morria e o fetch virava "Failed to fetch" mesmo com a
  // porta aberta — a barra parava em 10% sem o sistema responder.
  // Mesma regra do app real: so origens loopback do proprio app.
  bootstrap.use((req, res, next) => {
    const origin = String(req.headers.origin || "");
    let allowed = !origin;
    try {
      const parsed = new URL(origin);
      allowed = allowed || (["localhost", "127.0.0.1"].includes(parsed.hostname) &&
        ["http:", "https:"].includes(parsed.protocol));
    } catch { /* origem invalida: nao libera */ }
    if (origin && allowed) {
      res.header("Access-Control-Allow-Origin", origin);
      res.header("Access-Control-Allow-Credentials", "true");
      res.header("Access-Control-Expose-Headers", "X-Trace-Id, X-Request-Id, X-Aura-Session");
    }
    if (req.method === "OPTIONS") {
      if (!allowed) return res.sendStatus(403);
      res.header("Access-Control-Allow-Methods", "GET,HEAD,POST,PUT,PATCH,DELETE,OPTIONS");
      res.header("Access-Control-Allow-Headers",
        "Content-Type, Authorization, X-Requested-With, X-Trace-Id, X-Request-Id, X-Aurora-Operator-Mode, X-Aura-Client, X-Aura-Native");
      res.header("Access-Control-Max-Age", "600");
      return res.sendStatus(204);
    }
    next();
  });
  const startingPayload = () => ({
    status: "starting",
    ready: false,
    serverReady: false,
    service: "integrated-system",
    timestamp: new Date().toISOString(),
    uptimeSeconds: Math.floor(process.uptime()),
    rssMb: Math.round(process.memoryUsage().rss / 1048576),
    heapUsedMb: Math.round(process.memoryUsage().heapUsed / 1048576),
    heapTotalMb: Math.round(process.memoryUsage().heapTotal / 1048576),
    externalMb: Math.round(process.memoryUsage().external / 1048576),
    arrayBuffersMb: Math.round(process.memoryUsage().arrayBuffers / 1048576),
    sentry: false,
    revision: process.env.K_REVISION || process.env.RENDER_GIT_COMMIT || null,
    restoreError: (globalThis as any).__auraRestoreError || null,
    local: localModeStatus(),
  });
  // /health é LIVENESS (200 assim que a porta abre) — a startup probe do
  // Cloud Run não pode matar a revisão enquanto o checkpoint restaura.
  // Prontidão real (API pronta) é /ready.
  bootstrap.get("/health", async (req, res) => {
    // ?wait=N segura a requisicao (CPU alocada no request-based) enquanto o
    // restore baixa o checkpoint; sem isso o throttling congela o download.
    const wait = Math.min(55, Math.max(0, Number(req.query.wait || 0)));
    if (wait > 0) await new Promise((r) => setTimeout(r, wait * 1000));
    res.status(200).type("application/json").json(startingPayload());
  });
  bootstrap.get("/api/health", (_req, res) => {
    res.status(200).type("application/json").json(startingPayload());
  });
  // /ready = liveness p/ startup probe do Cloud Run: 200 assim que a porta
  // abre (status starting no corpo); prontidao real da API e o gate 503.
  // 503 aqui fazia a revisao nunca ficar pronta durante restore longo e o
  // deploy nao promovia (14/12/2026).
  bootstrap.get("/ready", (_req, res) => {
    res.status(200).type("application/json").json(startingPayload());
  });
  bootstrap.get("/api/runtime/status", (_req, res) => {
    res.status(503).json(startingPayload());
  });
  bootstrap.use("/api", (_req, res) => {
    res.status(503).json({ message: "Servidor iniciando. Tente de novo em instantes." });
  });
  if (process.env.NODE_ENV === "production" || process.env.VERCEL) {
    serveStatic(bootstrap);
  }
  return bootstrap;
}

(async () => {
  try {
    runtimeEvent("server-start", "Processo Node do servidor iniciado", {
      phase: "server",
      progress: 0,
    });

    const bootstrapApp = buildBootstrapApp();
    const httpServer = createServer((req, res) => {
      (realApp ?? bootstrapApp)(req, res);
    });
    activeHttpServer = httpServer;
    const port = parseInt(process.env.PORT || "5010", 10);

    httpServer.on("error", (error) => {
      runtimeError(error, "Erro no servidor HTTP", { phase: "server", port });
      console.error("[SERVER] HTTP listener error:", error);
    });

    httpServer.on("close", () => {
      runtimeEvent("http-server-close", "Servidor HTTP encerrado", {
        phase: "shutdown",
        progress: 100,
      });
    });

    const bootStartedAt = Date.now();
    // MODO LOCAL: loopback apenas, sem reusePort (não existe no Windows).
    const host = isLocalMode() ? localHost() : "0.0.0.0";
    httpServer.listen(
      isLocalMode() ? { port, host } : { port, host, reusePort: true },
      () => {
        console.log(`serving on ${host}:${port} (bootstrap${isLocalMode() ? ", modo local" : ""})`);
        runtimeEvent("server-listening", `Servidor ouvindo na porta ${port}`, {
          phase: "server",
          progress: 100,
          port,
        });
      },
    );

    const { initApp, log, app } = await import("./app");
    realApp = app;
    console.log(`[BOOT] app importado em ${Date.now() - bootStartedAt}ms (inclui restauração do SQLite)`);

    await initApp(httpServer);
    console.log(`[BOOT] initApp concluído em ${Date.now() - bootStartedAt}ms; API pronta`);
    log(`serving on port ${port}`);

    // MODO LOCAL não depende de hosting: sem loop de compatibilidade MCP
    // contra a URL da nuvem.
    if (!isLocalMode()) void import("./mcp-compatibility-controller").then(
      ({ startMcpCompatibilityLoop }) => startMcpCompatibilityLoop(),
    ).catch((error) => {
      runtimeError(error, "Falha ao iniciar o loop de compatibilidade MCP");
      console.error("[MCP] Compatibility loop failed to start:", error);
    });
  } catch (error) {
    runtimeError(error, "Falha fatal ao iniciar o servidor");
    console.error("[BOOT] Fatal startup error:", error);
    if (activeHttpServer?.listening) {
      activeHttpServer.close(() => process.exit(1));
      const forcedExit = setTimeout(() => process.exit(1), 10_000);
      forcedExit.unref();
    } else {
      process.exit(1);
    }
  }
})();
