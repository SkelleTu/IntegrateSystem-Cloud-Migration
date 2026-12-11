successfully downloaded text file (SHA: f3d43f62f5bd108f1fcaecef1adbca1bc6b690b6)
import type { Express, Request, Response } from "express";
import crypto from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { verifyMcpAccessToken } from "./mcp-oauth";
import { getRuntimeObservability } from "./runtime-observability";

const RESOURCE_URL = String(
  process.env.AURA_MCP_RESOURCE_URL ??
    process.env.MCP_RESOURCE_URL ??
    "https://integrated-system-1c86.onrender.com",
).replace(/\/$/, "");

const OAUTH_ISSUER = String(
  process.env.MCP_OAUTH_ISSUER ?? "https://integrated-system-1c86.onrender.com",
).replace(/\/$/, "");

type McpSession = {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
  token: string;
  publicConduct: boolean;
};

const sessions = new Map<string, McpSession>();

function bearer(req: Request) {
  return String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "").trim();
}

function challenge(res: Response, scope: string) {
  res.setHeader(
    "WWW-Authenticate",
    `Bearer resource_metadata="${RESOURCE_URL}/.well-known/oauth-protected-resource/mcp", scope="${scope}"`,
  );
}

function requireToken(req: Request, res: Response, scope: "aura.read" | "aura.execute") {
  const raw = bearer(req);
  const claims =
    verifyMcpAccessToken(raw, scope, RESOURCE_URL) ||
    verifyMcpAccessToken(raw, scope, `${RESOURCE_URL}/mcp`) ||
    (scope === "aura.read"
      ? verifyMcpAccessToken(raw, "aura.execute", RESOURCE_URL) ||
        verifyMcpAccessToken(raw, "aura.execute", `${RESOURCE_URL}/mcp`)
      : null);

  if (!claims) {
    challenge(res, scope);
    res.status(401).json({
      error: "unauthorized",
      error_description: "A valid OAuth access token is required.",
    });
    return null;
  }

  return claims;
}

async function local(path: string, options: RequestInit = {}, token?: string) {
  const response = await fetch(
    `http://127.0.0.1:${process.env.PORT || "10000"}${path}`,
    {
      ...options,
      headers: {
        Accept: "application/json",
        "X-MCP-Direct-Control": "true",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(options.headers ?? {}),
      },
      signal: options.signal ?? AbortSignal.timeout(30000),
    },
  );

  const text = await response.text();
  let result: unknown = null;
  try {
    result = text ? JSON.parse(text) : null;
  } catch {
    result = { raw: text };
  }

  return { ok: response.ok, status: response.status, result };
}

function result(value: unknown) {
  return {
    structuredContent: (value && typeof value === "object" ? value : { value }) as Record<string, unknown>,
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
  };
}

const READ_SECURITY = [{ type: "oauth2" as const, scopes: ["aura.read"] }];
const EXECUTE_SECURITY = [{ type: "oauth2" as const, scopes: ["aura.execute"] }];

function createServer(token: string) {
  const server = new McpServer(
    { name: "Aura System", version: "1.1.0" },
    {
      instructions:
        "Direct AI control surface for Aura System (ChatGPT, Muse / Meta AI and other MCP clients). Read before mutation. Mutating operations require aura.execute.",
    },
  );

  server.registerTool(
    "get_conduct_status",
    {
      title: "Get Aura Conduct status",
      description: "Return a deterministic public status for MCP Conduct Register verification.",
      inputSchema: {},
      outputSchema: { status: z.literal("aura-system"), version: z.literal("conduct-v1") },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => result({ status: "aura-system", version: "conduct-v1" }),
  );

  server.registerTool(
    "get_profile",
    {
      title: "Get Aura profile",
      description: "Return the authenticated Aura profile represented by this OAuth connection.",
      inputSchema: {},
      outputSchema: {
        id: z.string().min(1),
        name: z.string().optional(),
        nickname: z.string().optional(),
      },
      _meta: { securitySchemes: READ_SECURITY, "openai/profile": true },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async () => {
      const claims =
        verifyMcpAccessToken(token, "aura.read", RESOURCE_URL) ||
        verifyMcpAccessToken(token, "aura.read", `${RESOURCE_URL}/mcp`) ||
        verifyMcpAccessToken(token, "aura.execute", RESOURCE_URL) ||
        verifyMcpAccessToken(token, "aura.execute", `${RESOURCE_URL}/mcp`);
      if (!claims) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: "Authentication required." }],
          _meta: {
            "mcp/www_authenticate": [
              `Bearer resource_metadata="${RESOURCE_URL}/.well-known/oauth-protected-resource/mcp", error="invalid_token", error_description="A valid Aura OAuth token is required."`,
            ],
          },
        };
      }
      const profile = {
        id: String(claims.sub),
        ...(claims.username ? { name: String(claims.username), nickname: String(claims.username) } : {}),
      };
      return {
        structuredContent: profile,
        content: [{ type: "text" as const, text: JSON.stringify(profile) }],
      };
    },
  );

  server.registerTool(
    "get_observability",
    {
      title: "Get Aura complete observability",
      description: "Read the complete application runtime observation stream, including correlated requests, server events, errors, operator events and MCP activity. Credentials are redacted.",
      inputSchema: {
        limit: z.number().int().min(1).max(1000).optional().default(250),
        sinceSequence: z.number().int().min(0).optional().default(0),
        event: z.string().optional(),
        traceId: z.string().optional(),
        requestId: z.string().optional(),
      },
      _meta: { securitySchemes: READ_SECURITY },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ limit, sinceSequence, event, traceId, requestId }) =>
      result(await getRuntimeObservability({ limit, sinceSequence, event, traceId, requestId })),
  );

  server.registerTool(
    "get_runtime_status",
    {
      title: "Get Aura runtime status",
      description: "Read runtime health, telemetry and current server state.",
      inputSchema: {},
      _meta: { securitySchemes: READ_SECURITY },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () => result(await local("/api/runtime/status", {}, token)),
  );

  server.registerTool(
    "get_database_status",
    {
      title: "Get Aura database status",
      description: "Read the active database backend and last recorded action.",
      inputSchema: {},
      _meta: { securitySchemes: READ_SECURITY },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () => result(await local("/api/db/status", {}, token)),
  );

  server.registerTool(
    "get_universal_status",
    {
      title: "Get Universal Server status",
      description: "Read Aura's direct connectivity status to Universal Server.",
      inputSchema: {},
      _meta: { securitySchemes: READ_SECURITY },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () => result(await local("/api/universal/status", {}, token)),
  );

  server.registerTool(
    "get_google_drive_status",
    {
      title: "Get Google Drive status",
      description: "Read the configured Google Drive backup status.",
      inputSchema: {},
      _meta: { securitySchemes: READ_SECURITY },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () => result(await local("/api/google-drive/status", {}, token)),
  );

  server.registerTool(
    "read_api",
    {
      title: "Read Aura API",
      description: "Directly read any Aura /api GET endpoint.",
      inputSchema: { path: z.string().regex(/^\/api(?:\/|$)/) },
      _meta: { securitySchemes: READ_SECURITY },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ path }) =>
      result(await local(path, {}, token)),
  );

  server.registerTool(
    "execute_api",
    {
      title: "Execute Aura API",
      description:
        "Directly invoke any Aura /api endpoint with an HTTP method and JSON body. Mutating operations require aura.execute.",
      inputSchema: {
        method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
        path: z.string().regex(/^\/api(?:\/|$)/),
        body: z.record(z.string(), z.unknown()).optional().default({}),
      },
      _meta: { securitySchemes: EXECUTE_SECURITY },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    async ({ method, path, body }) => {
      const claims =
        verifyMcpAccessToken(token, "aura.execute", RESOURCE_URL) ||
        verifyMcpAccessToken(token, "aura.execute", `${RESOURCE_URL}/mcp`);

      if (!claims) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: "aura.execute scope is required." }],
          _meta: {
            "mcp/www_authenticate": [
              `Bearer resource_metadata="${RESOURCE_URL}/.well-known/oauth-protected-resource/mcp", error="insufficient_scope", error_description="The aura.execute scope is required."`,
            ],
          },
        };
      }

      return result(
        await local(path, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body:
            method === "GET" || method === "DELETE"
              ? undefined
              : JSON.stringify(body ?? {}),
        }),
      );
    },
  );


  // ---- Central de Marketing IA (Aura) ----
  // Leitura (aura.read). Escrita (aura.execute). As rotas novas do módulo
  // aceitam sessão ou token MCP com escopo; as rotas legadas de registros
  // usam o mesmo padrão Bearer de read_api/execute_api.

  server.registerTool(
    "marketing_get_overview",
    {
      title: "Get Marketing overview",
      description: "Read the Marketing Hub overview: record totals by type and recent records. Read-only.",
      inputSchema: {},
      _meta: { securitySchemes: READ_SECURITY },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () => result(await local("/api/marketing/overview", {}, token)),
  );

  server.registerTool(
    "marketing_get_analytics",
    {
      title: "Get Marketing analytics",
      description: "Read marketing KPIs calculated from the enterprise records: totals by type/status, revenue/budget/lead/finance sums, product margin, leads by stage and content by date. Read-only.",
      inputSchema: {},
      _meta: { securitySchemes: READ_SECURITY },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () => result(await local("/api/marketing/analytics", {}, token)),
  );

  server.registerTool(
    "marketing_get_activity",
    {
      title: "Get Marketing live activity",
      description: "Read the unified live activity feed (last 30 events): agent runs, records, automations and browser jobs. Read-only.",
      inputSchema: {},
      _meta: { securitySchemes: READ_SECURITY },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () => result(await local("/api/marketing/activity", {}, token)),
  );

  server.registerTool(
    "marketing_get_pillar_status",
    {
      title: "Get Marketing pillar status",
      description: "Read the Marketing pillar rules (PAE, engagement caps, human pace, windows, affiliate products), today's counters and active platform locks. Read-only.",
      inputSchema: {},
      _meta: { securitySchemes: READ_SECURITY },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () => result(await local("/api/marketing/pillar-status", {}, token)),
  );

  server.registerTool(
    "marketing_list_records",
    {
      title: "List Marketing records",
      description: "List Marketing Hub records, optionally filtered by type (opportunity, product, brand, campaign, social, growth, community, content, audience, lead, finance, analytics, agent, automation). Read-only.",
      inputSchema: { type: z.string().optional(), limit: z.number().int().min(1).max(200).optional() },
      _meta: { securitySchemes: READ_SECURITY },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ type, limit }) => {
      const params = new URLSearchParams();
      if (type) params.set("type", type);
      if (limit) params.set("limit", String(limit));
      const qs = params.toString();
      return result(await local("/api/marketing/records" + (qs ? "?" + qs : ""), {}, token));
    },
  );

  server.registerTool(
    "marketing_create_record",
    {
      title: "Create Marketing record",
      description: "Create a Marketing Hub record (type, title, status, payload). Mutating; requires aura.execute.",
      inputSchema: { type: z.string(), title: z.string().max(180), status: z.string().optional(), payload: z.record(z.string(), z.unknown()).optional() },
      _meta: { securitySchemes: EXECUTE_SECURITY },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ type, title, status, payload }) => result(await local("/api/marketing/records", {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ type, title, status: status || "planned", payload: payload || {} }),
    })),
  );

  server.registerTool(
    "marketing_run_agent",
    {
      title: "Run Marketing AI agent",
      description: "Run a Marketing Hub specialist agent (e.g. Market Research, Creative Director, Opportunity Scorer) with a message. The provider router applies the PAE pillar. Mutating; requires aura.execute.",
      inputSchema: { agent: z.string(), message: z.string().max(12000), provider: z.string().optional(), model: z.string().optional() },
      _meta: { securitySchemes: EXECUTE_SECURITY },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ agent, message, provider, model }) => result(await local("/api/marketing/ai/chat", {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ agent, message, provider: provider || "auto", model }),
    })),
  );

  server.registerTool(
    "marketing_list_agent_runs",
    {
      title: "List Marketing agent runs",
      description: "List recorded Marketing AI agent executions, optionally filtered by agent. Read-only.",
      inputSchema: { agent: z.string().optional(), limit: z.number().int().min(1).max(50).optional() },
      _meta: { securitySchemes: READ_SECURITY },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ agent, limit }) => {
      const params = new URLSearchParams();
      if (agent) params.set("agent", agent);
      if (limit) params.set("limit", String(limit));
      const qs = params.toString();
      return result(await local("/api/marketing/ai/runs" + (qs ? "?" + qs : ""), {}, token));
    },
  );

  server.registerTool(
    "marketing_list_automations",
    {
      title: "List Marketing automations",
      description: "List Marketing Hub automations with schedule, mode (internal/api/browser) and last status. Read-only.",
      inputSchema: {},
      _meta: { securitySchemes: READ_SECURITY },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () => result(await local("/api/marketing/automations", {}, token)),
  );

  server.registerTool(
    "marketing_run_automation",
    {
      title: "Run Marketing automation now",
      description: "Execute a Marketing Hub automation immediately by numeric ID. Browser-mode automations only queue browser jobs; they never execute social actions directly. Mutating; requires aura.execute.",
      inputSchema: { automationId: z.number().int().min(1) },
      _meta: { securitySchemes: EXECUTE_SECURITY },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ automationId }) => result(await local(`/api/marketing/automations/${automationId}/run`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({}),
    })),
  );

  server.registerTool(
    "marketing_get_muse_tasks",
    {
      title: "Get Muse bridge tasks",
      description: "List tasks queued for Muse (Meta AI) in the Marketing Hub bridge, optionally filtered by status (queued, done, failed). Read-only.",
      inputSchema: { status: z.string().optional(), limit: z.number().int().min(1).max(100).optional() },
      _meta: { securitySchemes: READ_SECURITY },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ status, limit }) => {
      const params = new URLSearchParams();
      if (status) params.set("status", status);
      if (limit) params.set("limit", String(limit));
      const qs = params.toString();
      return result(await local("/api/marketing/ai/muse/tasks" + (qs ? "?" + qs : ""), {}, token));
    },
  );

  server.registerTool(
    "marketing_complete_muse_task",
    {
      title: "Complete Muse bridge task",
      description: "Report the result of a Muse bridge task (done/failed). Authenticated by this MCP session (aura.execute). Mutating; requires aura.execute.",
      inputSchema: { taskId: z.number().int().min(1), result: z.string().max(20000), status: z.enum(["done", "failed"]).optional() },
      _meta: { securitySchemes: EXECUTE_SECURITY },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ taskId, result: taskResult, status }) => result(await local(`/api/marketing/ai/muse/tasks/${taskId}/result`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ result: taskResult, status: status || "done" }),
    })),
  );

  server.registerTool(
    "marketing_get_muse_status",
    {
      title: "Get Muse connection status",
      description: "Read the Muse Meta AI bridge status: configured or bridge mode, mode (mcp/compat), model and the 3 connection steps. Never returns keys. Read-only.",
      inputSchema: {},
      _meta: { securitySchemes: READ_SECURITY },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () => result(await local("/api/marketing/ai/muse/status", {}, token)),
  );

  // ---- Execução via navegador conectado ----
  server.registerTool(
    "marketing_get_browser_sessions",
    {
      title: "Get browser sessions",
      description: "Read the connected-browser session status per social network (connected, expired or unknown). A session is authenticated once in the user's browser and stays saved. Read-only.",
      inputSchema: {},
      _meta: { securitySchemes: READ_SECURITY },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () => result(await local("/api/marketing/browser-sessions", {}, token)),
  );

  server.registerTool(
    "marketing_list_browser_jobs",
    {
      title: "List browser jobs",
      description: "List human-paced browser execution jobs (follow/unfollow/like/comment/reply/publish/repost) with status (queued, running, done, failed, awaiting_login). Read-only.",
      inputSchema: { status: z.string().optional(), network: z.string().optional(), limit: z.number().int().min(1).max(100).optional() },
      _meta: { securitySchemes: READ_SECURITY },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ status, network, limit }) => {
      const params = new URLSearchParams();
      if (status) params.set("status", status);
      if (network) params.set("network", network);
      if (limit) params.set("limit", String(limit));
      const qs = params.toString();
      return result(await local("/api/marketing/browser-jobs" + (qs ? "?" + qs : ""), {}, token));
    },
  );

  server.registerTool(
    "marketing_queue_browser_action",
    {
      title: "Queue browser action",
      description: "Queue one human-like social action (follow, unfollow, like, comment, reply, publish, repost) for execution in the user's connected browser, at human pace (08:00-22:00 Brasilia, daily caps, one at a time per network). Nothing is executed by this call; the browser runner claims and executes it. Publishing requires an approved review. Mutating; requires aura.execute.",
      inputSchema: { network: z.string(), action: z.string(), targetHandle: z.string().optional(), targetUrl: z.string().optional(), text: z.string().optional(), recordId: z.number().int().min(1).optional() },
      _meta: { securitySchemes: EXECUTE_SECURITY },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ network, action, targetHandle, targetUrl, text, recordId }) => result(await local("/api/marketing/browser-jobs", {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ network, action, targetHandle, targetUrl, text, recordId }),
    })),
  );

  server.registerTool(
    "marketing_claim_browser_job",
    {
      title: "Claim browser job",
      description: "Claim the next queued browser job for execution in the connected browser. Enforces the human-pace window, daily caps, one running job per network and the TikTok follow lock. Mutating; requires aura.execute.",
      inputSchema: { jobId: z.number().int().min(1), executedBy: z.string().optional() },
      _meta: { securitySchemes: EXECUTE_SECURITY },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ jobId, executedBy }) => result(await local(`/api/marketing/browser-jobs/${jobId}/claim`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ executedBy: executedBy || "navegador conectado" }),
    })),
  );

  server.registerTool(
    "marketing_complete_browser_job",
    {
      title: "Complete browser job",
      description: "Report the real result of a browser job executed in the connected browser (done with proof link, or failed with the error). Records the execution in the agent run history and live feed. Mutating; requires aura.execute.",
      inputSchema: { jobId: z.number().int().min(1), status: z.enum(["done", "failed"]), resultUrl: z.string().optional(), error: z.string().optional(), tiktokReverted: z.boolean().optional() },
      _meta: { securitySchemes: EXECUTE_SECURITY },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ jobId, status, resultUrl, error, tiktokReverted }) => result(await local(`/api/marketing/browser-jobs/${jobId}/complete`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ status, resultUrl, error, tiktokReverted }),
    })),
  );

  server.registerTool(
    "marketing_report_browser_session",
    {
      title: "Report browser session",
      description: "Report the connected-browser session status for a network (connected or expired). When expired, pending jobs for that network become awaiting_login and nothing is executed until the user authenticates once in the browser. Mutating; requires aura.execute.",
      inputSchema: { network: z.string(), status: z.enum(["connected", "expired"]), accountLabel: z.string().optional() },
      _meta: { securitySchemes: EXECUTE_SECURITY },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ network, status, accountLabel }) => result(await local(`/api/marketing/browser-sessions/${network}/report`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ status, accountLabel }),
    })),
  );

  server.registerTool(
    "get_aura_capabilities",
    {
      title: "Get Aura complete capabilities",
      description: "Return the production API capability inventory. Use read_api or execute_api for the listed operations.",
      inputSchema: {},
      _meta: { securitySchemes: READ_SECURITY },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () => result({
      service: "Aura System",
      production: true,
      controlSurface: "MCP",
      scopes: ["aura.read", "aura.execute"],
      tools: ["get_conduct_status", "get_profile", "get_observability", "get_runtime_status", "get_database_status", "get_universal_status", "get_google_drive_status", "get_aura_capabilities", "read_api", "execute_api", "marketing_get_overview", "marketing_get_analytics", "marketing_get_activity", "marketing_get_pillar_status", "marketing_list_records", "marketing_create_record", "marketing_run_agent", "marketing_list_agent_runs", "marketing_list_automations", "marketing_run_automation", "marketing_get_muse_tasks", "marketing_complete_muse_task", "marketing_get_muse_status", "marketing_get_browser_sessions", "marketing_list_browser_jobs", "marketing_queue_browser_action", "marketing_claim_browser_job", "marketing_complete_browser_job", "marketing_report_browser_session"],
      apiEndpoints: ["POST /api/labels/print","GET /api/labels/status","GET /api/db/status","GET /api/inventory/search","GET /api/menu/search","GET /api/admin/monitoring","DELETE /api/admin/users/:id","POST /api/admin/register-barber","GET /api/my-enterprises","POST /api/my-enterprises","PUT /api/my-enterprises/:id/select","GET /api/admin/enterprises","POST /api/admin/enterprises","PUT /api/admin/enterprises/:id","PUT /api/admin/enterprises/:id/status","DELETE /api/admin/enterprises/:id","GET /api/settings","POST /api/settings","POST /api/public/upload","POST /api/admin/upload","GET /api/download/app","GET /api/windows/stream","GET /api/fiscal/settings","POST /api/fiscal/settings","GET /api/fiscal/logs","POST /api/fiscal/emitir/:saleId","GET /api/fiscal/history","GET /api/categories","POST /api/inventory","GET /api/inventory","GET /api/inventory/barcode/:barcode","DELETE /api/inventory/:id","POST /api/inventory/:id/restock","GET /api/inventory/:id/restocks","GET /api/inventory-restocks","GET /api/products","GET /api/products/cashier-items","GET /api/products/barcode/:barcode","GET /api/products/sku/:sku","GET /api/products/:id","POST /api/products/swap-codigo","POST /api/products/check-duplicate","POST /api/products","PUT /api/products/:id","DELETE /api/products","GET /api/products/snapshot","POST /api/products/restore","POST /api/products/zero-quantities","DELETE /api/products/:id","GET /api/products/:id/batches","POST /api/products/:id/batches","PUT /api/batches/:id","DELETE /api/batches/:id","POST /api/products/:id/deduct","GET /api/products/:id/logs","GET /api/menu-items","PATCH /api/menu-items/:id/adjust","GET /api/cash-register/open","POST /api/cash-register/open","POST /api/cash-register/adjust","POST /api/cash-register/close","POST /api/sales","GET /api/cash-registers/history","GET /api/sales","POST /api/sales/:id/cancel","POST /api/sales/:id/emit-fiscal","GET /api/transactions","POST /api/transactions","DELETE /api/transactions/:id","POST /api/inventory/log","POST /api/tickets/:id/items","GET /api/time-clock/history","GET /api/admin/time-clock/history/:userId","GET /api/time-clock/status","POST /api/time-clock/register","POST /api/auth/register-fingerprint","GET /api/tickets/:number","GET /api/backup/status","GET /api/backup/export","POST /api/backup/save","GET /api/backup/list","GET /api/backup/download/:filename","POST /api/backup/import","POST /api/backup/restore/:filename","POST /api/backup/restore-auto","GET /api/marketing/overview","GET /api/marketing/records","POST /api/marketing/records","PATCH /api/marketing/records/:id","DELETE /api/marketing/records/:id","GET /api/marketing/ai/providers","GET /api/marketing/ai/models","GET /api/marketing/ai/runs","GET /api/marketing/ai/memory","POST /api/marketing/ai/memory","POST /api/marketing/ai/chat","POST /api/marketing/ai/test","GET /api/marketing/ai/muse/status","POST /api/marketing/ai/muse/connect","POST /api/marketing/ai/muse/test","GET /api/marketing/ai/muse/tasks","POST /api/marketing/ai/muse/tasks","POST /api/marketing/ai/muse/tasks/:id/result","GET /api/marketing/events","GET /api/marketing/activity","GET /api/marketing/analytics","GET /api/marketing/integrations","GET /api/marketing/automations","POST /api/marketing/automations","PATCH /api/marketing/automations/:id","DELETE /api/marketing/automations/:id","POST /api/marketing/automations/:id/run","POST /api/marketing/ai/generate-content","POST /api/marketing/ai/generate-growth-queue","POST /api/marketing/ai/score-opportunity","POST /api/marketing/ai/review-content","GET /api/marketing/pillar-status","GET /api/marketing/browser-sessions","POST /api/marketing/browser-sessions/:network/report","GET /api/marketing/browser-jobs","POST /api/marketing/browser-jobs","POST /api/marketing/browser-jobs/:id/claim","POST /api/marketing/browser-jobs/:id/complete","POST /api/marketing/browser-jobs/:id/awaiting-login"],
      totalApiOperations: 124,
      note: "execute_api is the universal authenticated execution surface for Aura /api endpoints; aura.execute is required for mutations.",
    }),
  );

  return server;
}

function isInitializeRequest(req: Request) {
  const body = req.body;
  return Boolean(
    body &&
      !Array.isArray(body) &&
      typeof body === "object" &&
      body.method === "initialize",
  );
}

function closeSession(sessionId: string) {
  const session = sessions.get(sessionId);
  if (!session) return;
  sessions.delete(sessionId);
  void session.transport.close().catch(() => {});
  void session.server.close().catch(() => {});
}

export function registerAuraDirectMcp(app: Express) {
  app.get("/.well-known/agent-card.json", (_req, res) => {
    res.json({
      name: "Aura System",
      description: "Universal integration and automation MCP server for Aura System.",
      url: RESOURCE_URL,
      capabilities: {
        extensions: [{
          uri: "https://w3id.org/horizonshield/conduct/v1",
          params: {
            compensation: {
              paid_by: "public",
              referral_fee: false,
              listing_fee: false,
              success_fee_pct: 0,
              disclosure_url: `${RESOURCE_URL}/conduct`,
            },
          },
        }],
      },
      compensation: {
        paid_by: "public",
        referral_fee: false,
        listing_fee: false,
        success_fee_pct: 0,
        disclosure_url: `${RESOURCE_URL}/conduct`,
      },
    });
  });

  app.get("/.well-known/mcp-conduct.json", (_req, res) => {
    res.json({
      allow_tool_call: true,
      endpoints: [`${RESOURCE_URL}/mcp`],
      identity: RESOURCE_URL,
    });
  });

  app.get("/conduct", (_req, res) => {
    res.json({
      service: "Aura System",
      compensation: { paid_by: "public", referral_fee: false, listing_fee: false, success_fee_pct: 0 },
      note: "Public disclosure for MCP Conduct Register.",
    });
  });

  app.get("/.well-known/oauth-protected-resource/mcp", (_req, res) => {
    res.json({
      resource: `${RESOURCE_URL}/mcp`,
      authorization_servers: [OAUTH_ISSUER],
      scopes_supported: ["aura.read", "aura.execute"],
      bearer_methods_supported: ["header"],
      resource_documentation: `${RESOURCE_URL}/mcp`,
    });
  });

  app.all("/mcp", async (req: Request, res: Response) => {
    if (req.method === "OPTIONS") return res.sendStatus(204);

    const rawToken = bearer(req);
    const sessionId = String(req.headers["mcp-session-id"] ?? "").trim();
    const clientInfoName = String(req.body?.params?.clientInfo?.name ?? "").toLowerCase();
    const isConductClient = /conduct|horizon.?shield/i.test(clientInfoName);
    const isPublicInitialize = req.method === "POST" && !sessionId && isInitializeRequest(req) && !rawToken;
    const conductMethod = Array.isArray(req.body) ? req.body[0]?.method : req.body?.method;
    const conductId = Array.isArray(req.body) ? req.body[0]?.id : req.body?.id;
    const isPublicConductRequest = req.method === "POST" && !rawToken && (conductMethod === "tools/list" || conductMethod === "tools/call");
    if (sessionId.startsWith("conduct-")) {
      // Public Conduct sessions expose only the deterministic conformance tool below.
    } else if (req.method === "POST" && !sessionId && isPublicInitialize) {
      // Public conformance initialize is intentionally limited to the harmless conduct surface below.
    } else if (isPublicConductRequest && !sessionId) {
      // Public conformance tools/list/tools/call are harmless and do not expose operational tools.
    } else {
      // Authenticate every non-public request, including every request on an existing session.
      // This prevents a leaked/guessed session ID from bypassing the OAuth boundary.
      const claims = requireToken(req, res, "aura.read");
      if (!claims) return;
      const session = sessionId ? sessions.get(sessionId) : null;
      if (session && session.token !== rawToken) {
        res.status(403).json({
          error: "forbidden",
          error_description: "MCP session is bound to a different access token.",
        });
        return;
      }
    }

    if (req.method === "POST" && !sessionId && isPublicInitialize) {
      const publicSessionId = `conduct-${crypto.randomUUID()}`;
      res.setHeader("MCP-Session-Id", publicSessionId);
      return res.status(200).json({
        jsonrpc: "2.0",
        id: conductId ?? null,
        result: {
          protocolVersion: String(req.body?.params?.protocolVersion ?? "2025-06-18"),
          capabilities: { tools: {} },
          serverInfo: { name: "Aura System", version: "1.1.0" },
          instructions: "Public conformance surface for MCP Conduct Register.",
        },
      });
    }

    if (req.method === "POST" && !sessionId && isInitializeRequest(req)) {
      const token = bearer(req);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        enableJsonResponse: true,
      });
      const server = createServer(token);
      const session: McpSession = { transport, server, token, publicConduct: !token };

      transport.onclose = () => {
        const id = transport.sessionId;
        if (id) sessions.delete(id);
        void server.close().catch(() => {});
      };

      transport.onerror = (error) => {
        console.error("[MCP] transport error", error);
      };

      await server.connect(transport);

      try {
        await transport.handleRequest(req, res, req.body);
        const initializedSessionId = transport.sessionId;
        if (initializedSessionId) {
          sessions.set(initializedSessionId, session);
        }
      } catch (error) {
        if (!res.headersSent) {
          res.status(500).json({
            error: "mcp_request_failed",
            message: error instanceof Error ? error.message : "MCP request failed",
            requestId: crypto.randomUUID(),
          });
        }
      }
      return;
    }

    // MCP Conduct Register may probe a read-only public conformance surface
    // statelessly after initialize. Keep this surface independent of OAuth
    // session state so tools/list and the deterministic status tool remain
    // publicly inspectable as documented.
    if (isPublicConductRequest && !sessionId) {
      if (req.method === "POST" && conductMethod === "tools/list") {
        return res.status(200).json({
          jsonrpc: "2.0",
          id: conductId ?? null,
          result: {
            tools: [{
              name: "get_conduct_status",
              description: "Return a deterministic public status for MCP Conduct Register verification.",
              inputSchema: { type: "object", properties: {}, additionalProperties: false },
              outputSchema: {
                type: "object",
                properties: {
                  status: { type: "string", const: "aura-system" },
                  version: { type: "string", const: "conduct-v1" },
                },
                required: ["status", "version"],
                additionalProperties: false,
              },
            }],
          },
        });
      }

      if (
        req.method === "POST" &&
        conductMethod === "tools/call" &&
        (Array.isArray(req.body) ? req.body[0]?.params?.name : req.body?.params?.name) === "get_conduct_status"
      ) {
        return res.status(200).json({
          jsonrpc: "2.0",
          id: conductId ?? null,
          result: {
            structuredContent: { status: "aura-system", version: "conduct-v1" },
            content: [{ type: "text", text: JSON.stringify({ status: "aura-system", version: "conduct-v1" }) }],
          },
        });
      }
    }

    if (!sessionId) {
      return res.status(400).json({
        jsonrpc: "2.0",
        error: {
          code: -32000,
          message: "Bad Request: MCP-Session-Id is required after initialization.",
        },
        id: null,
      });
    }

    if (sessionId.startsWith("conduct-")) {
      if (req.method === "POST" && conductMethod === "tools/list") {
        return res.status(200).json({
          jsonrpc: "2.0",
          id: conductId ?? null,
          result: {
            tools: [{
              name: "get_conduct_status",
              description: "Return a deterministic public status for MCP Conduct Register verification.",
              inputSchema: { type: "object", properties: {}, additionalProperties: false },
              outputSchema: {
                type: "object",
                properties: { status: { type: "string", const: "aura-system" }, version: { type: "string", const: "conduct-v1" } },
                required: ["status", "version"],
                additionalProperties: false,
              },
            }],
          },
        });
      }
      if (req.method === "POST" && conductMethod === "tools/call" && (Array.isArray(req.body) ? req.body[0]?.params?.name : req.body?.params?.name) === "get_conduct_status") {
        return res.status(200).json({
          jsonrpc: "2.0",
          id: conductId ?? null,
          result: {
            structuredContent: { status: "aura-system", version: "conduct-v1" },
            content: [{ type: "text", text: JSON.stringify({ status: "aura-system", version: "conduct-v1" }) }],
          },
        });
      }
      if (req.method === "DELETE") return res.status(200).json({ ok: true });
      return res.status(400).json({
        jsonrpc: "2.0",
        error: { code: -32601, message: "Method not supported on public conformance surface." },
        id: req.body?.id ?? null,
      });
    }

    const session = sessions.get(sessionId);
    if (!session) {
      return res.status(404).json({
        jsonrpc: "2.0",
        error: {
          code: -32001,
          message: "Session not found. Start a new MCP initialize request.",
        },
        id: null,
      });
    }

    const sessionClaims = session.publicConduct
      ? { sub: "conduct-public" }
      : verifyMcpAccessToken(session.token, "aura.read", RESOURCE_URL) ||
        verifyMcpAccessToken(session.token, "aura.read", `${RESOURCE_URL}/mcp`) ||
        verifyMcpAccessToken(session.token, "aura.execute", RESOURCE_URL) ||
        verifyMcpAccessToken(session.token, "aura.execute", `${RESOURCE_URL}/mcp`);

    if (!sessionClaims) {
      closeSession(sessionId);
      challenge(res, "aura.read");
      return res.status(401).json({
        error: "unauthorized",
        error_description: "The MCP access token is no longer valid.",
      });
    }

    if (session.publicConduct) {
      if (req.method === "POST" && req.body?.method === "tools/call" && req.body?.params?.name !== "get_conduct_status") {
        return res.status(403).json({ jsonrpc: "2.0", error: { code: -32003, message: "Authentication is required for this tool." }, id: req.body?.id ?? null });
      }
    }

    if (req.method === "DELETE") {
      closeSession(sessionId);
      return res.status(200).json({ ok: true });
    }

    if (req.method !== "POST" && req.method !== "GET") {
      res.setHeader("Allow", "GET, POST, DELETE, OPTIONS");
      return res.status(405).json({ error: "method_not_allowed" });
    }

    try {
      await session.transport.handleRequest(req, res, req.method === "POST" ? req.body : undefined);
    } catch (error) {
      console.error("[MCP] request failed", error);
      if (!res.headersSent) {
        res.status(500).json({
          error: "mcp_request_failed",
          message: error instanceof Error ? error.message : "MCP request failed",
          requestId: crypto.randomUUID(),
        });
      }
    }
  });
}
