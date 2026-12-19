import type { Express, Request, Response } from "express";
import crypto from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { verifyMcpAccessToken } from "./mcp-oauth";
import { getRuntimeObservability } from "./runtime-observability";
import { CLOUD_RUN_URL, mcpIssuerUrl, mcpResourceUrl } from "./cloud-run-url";

// 12/12/2026: Google Cloud Run é a única plataforma de produção. Valores de
// env apontando para host Render removido são ignorados (ver cloud-run-url.ts).
const RESOURCE_URL = mcpResourceUrl();
const OAUTH_ISSUER = mcpIssuerUrl();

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
    { name: "Aura System", version: "1.2.0" },
    {
      instructions:
        "General AI control surface for Aura System (ChatGPT, Muse / Meta AI and other MCP clients): every real function of the system is exposed as a dedicated tool, grouped by module. Read before mutation. Mutating operations require aura.execute.",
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
      description: "Read the Muse Meta AI bridge status: configured or bridge mode, mode (mcp/compat), model, the 3 connection steps and the currently connected Muse user (null when no user is logged in — AI actions then stay in bridge/awaiting). Never returns keys. Read-only.",
      inputSchema: {},
      _meta: { securitySchemes: READ_SECURITY },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () => result(await local("/api/marketing/ai/muse/status", {}, token)),
  );

  // ---- Login/logout por usuário Muse (11/12/2026) ----
  // A identidade do usuário Muse vem da sessão MCP (o `sub` do token com
  // escopo) — nunca de campo digitado. O login cria o conector
  // automaticamente e transfere as regras pareadas em tempo real; o
  // logout desvincula sem apagar as regras.
  server.registerTool(
    "marketing_get_muse_user",
    {
      title: "Get connected Muse user",
      description: "Read the Muse user currently logged in to the Marketing Hub (display name, email, auth method, mode, connector id, paired-rules count) or connected:false when no Muse user is logged in. Read-only.",
      inputSchema: {},
      _meta: { securitySchemes: READ_SECURITY },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () => result(await local("/api/marketing/ai/muse/user", {}, token)),
  );

  server.registerTool(
    "marketing_list_muse_users",
    {
      title: "List Muse users linked to the enterprise",
      description: "List every Muse user ever linked to this enterprise in the Marketing Hub, with connection status and connector id (audit history). Read-only.",
      inputSchema: {},
      _meta: { securitySchemes: READ_SECURITY },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () => result(await local("/api/marketing/ai/muse/users", {}, token)),
  );

  server.registerTool(
    "marketing_get_muse_rules",
    {
      title: "Get Muse paired pillar rules",
      description: "Read the pillar rules (PAE, daily caps, windows, affiliate products per profile) paired in real time with a Muse user — by default the connected user, or userId when given. When no user is connected, returns the default pillar rules unpaired. Read-only.",
      inputSchema: { userId: z.number().int().min(1).optional() },
      _meta: { securitySchemes: READ_SECURITY },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ userId }) => {
      const qs = userId ? `?userId=${userId}` : "";
      return result(await local(`/api/marketing/ai/muse/rules${qs}`, {}, token));
    },
  );

  server.registerTool(
    "marketing_transfer_muse_rules",
    {
      title: "Transfer Muse paired rules between users",
      description: "Transfer the paired pillar rules from one Muse user to another (fromUserId 0 = default pillar rules). Rules the destination already has are kept, never overwritten; the transfer is audited. Mutating; requires aura.execute.",
      inputSchema: { fromUserId: z.number().int().min(0), toUserId: z.number().int().min(1) },
      _meta: { securitySchemes: EXECUTE_SECURITY },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ fromUserId, toUserId }) => result(await local("/api/marketing/ai/muse/rules/transfer", {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ fromUserId, toUserId }),
    })),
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


  // ---- MCP GERAL (Aura System, 100% das funções) ----
  // Ferramentas dedicadas por módulo, além de read_api/execute_api (genéricos,
  // que já alcançam qualquer /api/*). Cada ação chama uma rota real existente
  // via local(); nenhuma ferramenta inventa endpoint. Leitura = aura.read,
  // escrita/consequencial = aura.execute. O controle de acesso por módulo/ação
  // do servidor (owner/admin/Conta Mestre) continua valendo por trás.
  //
  // NÃO expostas de propósito (lacunas documentadas em docs/muse-mcp-cloud-run.md):
  // - POST /api/auth/login, /logout, /change-password, /authorize-master,
  //   /register-fingerprint: credenciais/sessão — o MCP usa OAuth, não senha.
  // - POST /api/public/register, /public/upload, /admin/upload e
  //   GET /api/admin/registration-documents/:filename: cadastro público e
  //   uploads multipart (risco de abuso; local() só envia JSON).
  // - POST /api/audit/e2e/cash: teste E2E de caixa, bloqueado em produção.
  // - GET /api/download/app (binário AuraPrinter.exe) e /api/windows/stream
  //   (página placeholder): não são operações de API.
  // - GET /api/marketing/events: stream SSE — use marketing_get_activity.
  // - WebSocket /ws/labels e rotas OAuth /.well-known/*, /oauth/*: infra de
  //   transporte/autenticação, não funções de negócio.
  // - Não existem no repo (não inventar): gateway de pagamento, terminal
  //   Deriv (só GET /api/renda-variavel/health), /api/reports,
  //   POST /api/categories.

  type ApiActionDef = {
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    path: string;
  };

  function registerActionTool(
    name: string,
    title: string,
    description: string,
    security: typeof READ_SECURITY,
    annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean },
    actions: Record<string, ApiActionDef>,
  ) {
    server.registerTool(
      name,
      {
        title,
        description,
        inputSchema: {
          action: z.enum(Object.keys(actions) as [string, ...string[]]),
          id: z.union([z.string(), z.number()]).optional(),
          query: z.record(z.string(), z.string()).optional(),
          body: z.record(z.string(), z.unknown()).optional(),
        },
        _meta: { securitySchemes: security },
        annotations,
      },
      async ({ action, id, query, body }) => {
        const def = actions[action];
        let path = def.path;
        if (path.includes(":id")) {
          if (id === undefined) {
            return {
              isError: true,
              content: [{ type: "text" as const, text: "This action requires id." }],
            };
          }
          path = path.replace(":id", encodeURIComponent(String(id)));
        }
        if (query) {
          const qs = new URLSearchParams(query).toString();
          if (qs) path += (path.includes("?") ? "&" : "?") + qs;
        }
        const options: RequestInit =
          def.method === "GET"
            ? {}
            : {
                method: def.method,
                headers: { "content-type": "application/json" },
                body: JSON.stringify(body ?? {}),
              };
        return result(await local(path, options, token));
      },
    );
  }

  const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true };
  const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false };
  const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false };

  // ---- Leitura: produtos, estoque e cardápio ----
  registerActionTool(
    "aura_products",
    "Read Aura products, inventory and menu",
    "Read Aura products, stock and menu: list/search products, get by id/barcode/SKU, cashier catalog, snapshot, batches, logs, menu items, categories and inventory (list/search/by barcode/restock history). Read-only.",
    READ_SECURITY,
    READ,
    {
      list: { method: "GET", path: "/api/products" },
      get: { method: "GET", path: "/api/products/:id" },
      search: { method: "GET", path: "/api/inventory/search" },
      menu_search: { method: "GET", path: "/api/menu/search" },
      barcode: { method: "GET", path: "/api/products/barcode/:id" },
      sku: { method: "GET", path: "/api/products/sku/:id" },
      cashier_items: { method: "GET", path: "/api/products/cashier-items" },
      snapshot: { method: "GET", path: "/api/products/snapshot" },
      batches: { method: "GET", path: "/api/products/:id/batches" },
      logs: { method: "GET", path: "/api/products/:id/logs" },
      menu_items: { method: "GET", path: "/api/menu-items" },
      categories: { method: "GET", path: "/api/categories" },
      inventory: { method: "GET", path: "/api/inventory" },
      inventory_barcode: { method: "GET", path: "/api/inventory/barcode/:id" },
      inventory_restocks: { method: "GET", path: "/api/inventory/:id/restocks" },
      all_restocks: { method: "GET", path: "/api/inventory-restocks" },
    },
  );

  // ---- Leitura: vendas, tickets, serviços e fila ----
  registerActionTool(
    "aura_sales",
    "Read Aura sales, tickets, services and queue",
    "Read Aura sales and service desk: list sales, ticket/command by number, financial transactions, cash register history, services and queue state. Read-only.",
    READ_SECURITY,
    READ,
    {
      list: { method: "GET", path: "/api/sales" },
      ticket: { method: "GET", path: "/api/tickets/:id" },
      transactions: { method: "GET", path: "/api/transactions" },
      cash_registers_history: { method: "GET", path: "/api/cash-registers/history" },
      services: { method: "GET", path: "/api/services" },
      service: { method: "GET", path: "/api/services/:id" },
      queue_state: { method: "GET", path: "/api/queue/state" },
    },
  );

  // ---- Leitura: caixa ----
  registerActionTool(
    "aura_cash_register",
    "Read Aura cash register",
    "Read the Aura cash register: currently open register, closings pending review and register history. Read-only.",
    READ_SECURITY,
    READ,
    {
      open: { method: "GET", path: "/api/cash-register/open" },
      pending_review: { method: "GET", path: "/api/cash-register/pending-review" },
      history: { method: "GET", path: "/api/cash-registers/history" },
    },
  );

  // ---- Leitura: financeiro e fiscal ----
  registerActionTool(
    "aura_finance",
    "Read Aura finance and fiscal",
    "Read Aura finance and fiscal data: financial transactions, COGS/costs, fiscal settings, fiscal logs and fiscal history. Read-only.",
    READ_SECURITY,
    READ,
    {
      transactions: { method: "GET", path: "/api/transactions" },
      cogs: { method: "GET", path: "/api/financial/cogs" },
      fiscal_settings: { method: "GET", path: "/api/fiscal/settings" },
      fiscal_logs: { method: "GET", path: "/api/fiscal/logs" },
      fiscal_history: { method: "GET", path: "/api/fiscal/history" },
    },
  );

  // ---- Leitura: ponto ----
  registerActionTool(
    "aura_time_clock",
    "Read Aura time clock",
    "Read Aura time clock: own history, current status and history by user (owner). Read-only.",
    READ_SECURITY,
    READ,
    {
      history: { method: "GET", path: "/api/time-clock/history" },
      status: { method: "GET", path: "/api/time-clock/status" },
      user_history: { method: "GET", path: "/api/admin/time-clock/history/:id" },
    },
  );

  // ---- Leitura: empresas e contas-filiais ----
  registerActionTool(
    "aura_enterprises",
    "Read Aura enterprises and account branches",
    "Read Aura establishments: own enterprises, all enterprises (system owner) and subordinate account branches (master account). Read-only.",
    READ_SECURITY,
    READ,
    {
      mine: { method: "GET", path: "/api/my-enterprises" },
      all: { method: "GET", path: "/api/admin/enterprises" },
      account_branches: { method: "GET", path: "/api/admin/account-branches" },
    },
  );

  // ---- Leitura: sistema, saúde e configurações ----
  registerActionTool(
    "aura_system",
    "Read Aura system, health and settings",
    "Read Aura system status: public health, API health, enterprise settings, database backup config/status, MCP compatibility status, variable-income upstream health and labels bridge status. Read-only.",
    READ_SECURITY,
    READ,
    {
      health: { method: "GET", path: "/health" },
      api_health: { method: "GET", path: "/api/health" },
      settings: { method: "GET", path: "/api/settings" },
      database_config: { method: "GET", path: "/api/database/config" },
      database_status: { method: "GET", path: "/api/database/status" },
      mcp_compatibility: { method: "GET", path: "/api/mcp/compatibility/status" },
      variable_income_health: { method: "GET", path: "/api/renda-variavel/health" },
      labels_status: { method: "GET", path: "/api/labels/status" },
    },
  );

  // ---- Leitura: backups ----
  registerActionTool(
    "aura_backups",
    "Read Aura backups",
    "Read Aura backups (system owner only): backup status, saved backup list, export and download by filename (id). Read-only.",
    READ_SECURITY,
    READ,
    {
      status: { method: "GET", path: "/api/backup/status" },
      list: { method: "GET", path: "/api/backup/list" },
      export: { method: "GET", path: "/api/backup/export" },
      download: { method: "GET", path: "/api/backup/download/:id" },
    },
  );

  // ---- Leitura: crédito interno ----
  registerActionTool(
    "aura_credit_internal",
    "Read Aura internal credit",
    "Read Aura internal credit (master account): rules/status, credit customers, cashier customer lookup, customer detail, summary, customer term and current legal rate. Read-only.",
    READ_SECURITY,
    READ,
    {
      status: { method: "GET", path: "/api/credit-internal/status" },
      customers: { method: "GET", path: "/api/credit-internal/customers" },
      cashier_customers: { method: "GET", path: "/api/credit-internal/cashier/customers" },
      customer: { method: "GET", path: "/api/credit-internal/customers/:id" },
      summary: { method: "GET", path: "/api/credit-internal/summary" },
      term: { method: "GET", path: "/api/credit-internal/customers/:id/term" },
      legal_rate: { method: "GET", path: "/api/credit-internal/legal-rate" },
    },
  );

  // ---- Leitura: auditoria ----
  registerActionTool(
    "aura_audit",
    "Read Aura audit",
    "Read Aura audit events and database parity (admin/MCP claims). Read-only.",
    READ_SECURITY,
    READ,
    {
      events: { method: "GET", path: "/api/audit/events" },
      db_parity: { method: "GET", path: "/api/audit/db-parity" },
    },
  );

  // ---- Leitura: usuário e sessões ----
  registerActionTool(
    "aura_auth",
    "Read Aura user and sessions",
    "Read the authenticated Aura user and their active sessions. Read-only. Login/logout/password are intentionally NOT exposed here: MCP authenticates with OAuth.",
    READ_SECURITY,
    READ,
    {
      me: { method: "GET", path: "/api/user" },
      sessions: { method: "GET", path: "/api/auth/sessions" },
    },
  );

  // ---- Leitura: IA de marketing (provedores, memória, integrações) ----
  registerActionTool(
    "aura_marketing_ai",
    "Read Aura marketing AI providers, memory and integrations",
    "Read Marketing Hub AI configuration: configured providers, provider models, agent operational memory, data-privacy policy and integration status. Read-only.",
    READ_SECURITY,
    READ,
    {
      providers: { method: "GET", path: "/api/marketing/ai/providers" },
      models: { method: "GET", path: "/api/marketing/ai/models" },
      memory: { method: "GET", path: "/api/marketing/ai/memory" },
      privacy: { method: "GET", path: "/api/marketing/ai/privacy" },
      integrations: { method: "GET", path: "/api/marketing/integrations" },
    },
  );

  // ---- Escrita: produtos, estoque e cardápio ----
  registerActionTool(
    "aura_manage_products",
    "Manage Aura products, inventory and menu",
    "Create/update/delete Aura products, batches, inventory items and menu adjustments. Mutating; requires aura.execute. WARNING: clear_all deletes ALL products and zero_quantities zeroes every quantity — both are destructive and irreversible.",
    EXECUTE_SECURITY,
    DESTRUCTIVE,
    {
      create_product: { method: "POST", path: "/api/products" },
      update_product: { method: "PUT", path: "/api/products/:id" },
      delete_product: { method: "DELETE", path: "/api/products/:id" },
      clear_all: { method: "DELETE", path: "/api/products" },
      restore: { method: "POST", path: "/api/products/restore" },
      zero_quantities: { method: "POST", path: "/api/products/zero-quantities" },
      swap_codigo: { method: "POST", path: "/api/products/swap-codigo" },
      check_duplicate: { method: "POST", path: "/api/products/check-duplicate" },
      deduct: { method: "POST", path: "/api/products/:id/deduct" },
      create_batch: { method: "POST", path: "/api/products/:id/batches" },
      update_batch: { method: "PUT", path: "/api/batches/:id" },
      delete_batch: { method: "DELETE", path: "/api/batches/:id" },
      adjust_menu_item: { method: "PATCH", path: "/api/menu-items/:id/adjust" },
      create_inventory: { method: "POST", path: "/api/inventory" },
      delete_inventory: { method: "DELETE", path: "/api/inventory/:id" },
      restock_inventory: { method: "POST", path: "/api/inventory/:id/restock" },
      log_inventory: { method: "POST", path: "/api/inventory/log" },
    },
  );

  // ---- Escrita: vendas, tickets e transações ----
  registerActionTool(
    "aura_manage_sales",
    "Manage Aura sales, tickets and transactions",
    "Create real Aura sales (deducts stock, posts finance), cancel sales, emit fiscal documents, create tickets/commands and manage financial transactions. Real money operations. Mutating; requires aura.execute.",
    EXECUTE_SECURITY,
    WRITE,
    {
      create_sale: { method: "POST", path: "/api/sales" },
      cancel_sale: { method: "POST", path: "/api/sales/:id/cancel" },
      emit_fiscal: { method: "POST", path: "/api/sales/:id/emit-fiscal" },
      create_ticket: { method: "POST", path: "/api/tickets" },
      add_ticket_items: { method: "POST", path: "/api/tickets/:id/items" },
      create_transaction: { method: "POST", path: "/api/transactions" },
      delete_transaction: { method: "DELETE", path: "/api/transactions/:id" },
    },
  );

  // ---- Escrita: caixa ----
  registerActionTool(
    "aura_manage_cash_register",
    "Manage Aura cash register",
    "Open, adjust, close and review the Aura cash register. Real money operations. Mutating; requires aura.execute.",
    EXECUTE_SECURITY,
    WRITE,
    {
      open: { method: "POST", path: "/api/cash-register/open" },
      adjust: { method: "POST", path: "/api/cash-register/adjust" },
      close: { method: "POST", path: "/api/cash-register/close" },
      review: { method: "POST", path: "/api/cash-register/review" },
    },
  );

  // ---- Escrita: fiscal ----
  registerActionTool(
    "aura_manage_fiscal",
    "Manage Aura fiscal settings and emission",
    "Save Aura fiscal settings and emit fiscal documents (admin). Mutating; requires aura.execute.",
    EXECUTE_SECURITY,
    WRITE,
    {
      save_settings: { method: "POST", path: "/api/fiscal/settings" },
      emitir: { method: "POST", path: "/api/fiscal/emitir/:id" },
    },
  );

  // ---- Escrita: serviços e fila ----
  registerActionTool(
    "aura_manage_services_queue",
    "Manage Aura services and queue",
    "Create/update/delete Aura services and operate the service queue (next/prev/reset/set). Mutating; requires aura.execute.",
    EXECUTE_SECURITY,
    WRITE,
    {
      create_service: { method: "POST", path: "/api/services" },
      update_service: { method: "PUT", path: "/api/services/:id" },
      delete_service: { method: "DELETE", path: "/api/services/:id" },
      queue_next: { method: "POST", path: "/api/queue/next" },
      queue_prev: { method: "POST", path: "/api/queue/prev" },
      queue_reset: { method: "POST", path: "/api/queue/reset" },
      queue_set: { method: "POST", path: "/api/queue/set" },
    },
  );

  // ---- Escrita: ponto ----
  registerActionTool(
    "aura_manage_time_clock",
    "Manage Aura time clock",
    "Register Aura time clock entries (in/out/pause, with fingerprint when configured). Mutating; requires aura.execute.",
    EXECUTE_SECURITY,
    WRITE,
    {
      register: { method: "POST", path: "/api/time-clock/register" },
    },
  );

  // ---- Escrita: empresas e contas-filiais ----
  registerActionTool(
    "aura_manage_enterprises",
    "Manage Aura enterprises and account branches",
    "Create/select/update/delete Aura establishments and manage subordinate account branches (master account). Mutating; requires aura.execute.",
    EXECUTE_SECURITY,
    WRITE,
    {
      create_mine: { method: "POST", path: "/api/my-enterprises" },
      select_mine: { method: "PUT", path: "/api/my-enterprises/:id/select" },
      create: { method: "POST", path: "/api/admin/enterprises" },
      update: { method: "PUT", path: "/api/admin/enterprises/:id" },
      update_status: { method: "PUT", path: "/api/admin/enterprises/:id/status" },
      delete: { method: "DELETE", path: "/api/admin/enterprises/:id" },
      create_account_branch: { method: "POST", path: "/api/admin/account-branches" },
      link_account_branch: { method: "POST", path: "/api/admin/account-branches/link-existing" },
      update_account_branch: { method: "PATCH", path: "/api/admin/account-branches/:id" },
      delete_account_branch: { method: "DELETE", path: "/api/admin/account-branches/:id" },
    },
  );

  // ---- Escrita: configurações e sistema ----
  registerActionTool(
    "aura_manage_settings",
    "Manage Aura settings and system",
    "Save Aura enterprise settings, trigger a database backup to Google Drive, run an MCP compatibility check and report a runtime event. Mutating; requires aura.execute.",
    EXECUTE_SECURITY,
    WRITE,
    {
      save_settings: { method: "POST", path: "/api/settings" },
      database_backup: { method: "POST", path: "/api/database/backup" },
      mcp_compatibility_check: { method: "POST", path: "/api/mcp/compatibility/check" },
      report_runtime_event: { method: "POST", path: "/api/runtime/event" },
    },
  );

  // ---- Escrita: backups ----
  registerActionTool(
    "aura_manage_backups",
    "Manage Aura backups",
    "Create, import and restore Aura backups (system owner only). WARNING: restore replaces current data. Mutating; requires aura.execute.",
    EXECUTE_SECURITY,
    DESTRUCTIVE,
    {
      save: { method: "POST", path: "/api/backup/save" },
      import: { method: "POST", path: "/api/backup/import" },
      restore_file: { method: "POST", path: "/api/backup/restore/:id" },
      restore_auto: { method: "POST", path: "/api/backup/restore-auto" },
    },
  );

  // ---- Escrita: crédito interno ----
  registerActionTool(
    "aura_manage_credit_internal",
    "Manage Aura internal credit",
    "Manage Aura internal credit customers (master account): create customer, post purchase/payment, exceptional limit authorization, delete customer and sign the contract. Mutating; requires aura.execute.",
    EXECUTE_SECURITY,
    WRITE,
    {
      create_customer: { method: "POST", path: "/api/credit-internal/customers" },
      add_purchase: { method: "POST", path: "/api/credit-internal/customers/:id/purchases" },
      add_payment: { method: "POST", path: "/api/credit-internal/customers/:id/payments" },
      authorize: { method: "POST", path: "/api/credit-internal/customers/:id/authorization" },
      delete_customer: { method: "DELETE", path: "/api/credit-internal/customers/:id" },
      sign: { method: "POST", path: "/api/credit-internal/customers/:id/signature" },
    },
  );

  // ---- Escrita: etiquetas ----
  registerActionTool(
    "aura_manage_labels",
    "Manage Aura labels",
    "Send a label print job to the Aura Windows labels bridge. Mutating; requires aura.execute.",
    EXECUTE_SECURITY,
    WRITE,
    {
      print: { method: "POST", path: "/api/labels/print" },
    },
  );

  // ---- Escrita: IA de marketing (geração, revisão, automações, Muse, browser) ----
  registerActionTool(
    "aura_manage_marketing_ai",
    "Manage Aura marketing AI, automations and Muse bridge",
    "Marketing Hub AI writes: update/delete records, save agent memory, test a provider, generate content and growth queues, score opportunities, review content (PAE/CTA/link checklist), create/update/delete/run automations, configure/test the Muse bridge, queue Muse tasks and mark a browser job as awaiting login. Mutating; requires aura.execute.",
    EXECUTE_SECURITY,
    WRITE,
    {
      update_record: { method: "PATCH", path: "/api/marketing/records/:id" },
      delete_record: { method: "DELETE", path: "/api/marketing/records/:id" },
      update_memory: { method: "POST", path: "/api/marketing/ai/memory" },
      test_provider: { method: "POST", path: "/api/marketing/ai/test" },
      generate_content: { method: "POST", path: "/api/marketing/ai/generate-content" },
      generate_growth_queue: { method: "POST", path: "/api/marketing/ai/generate-growth-queue" },
      score_opportunity: { method: "POST", path: "/api/marketing/ai/score-opportunity" },
      review_content: { method: "POST", path: "/api/marketing/ai/review-content" },
      create_automation: { method: "POST", path: "/api/marketing/automations" },
      update_automation: { method: "PATCH", path: "/api/marketing/automations/:id" },
      delete_automation: { method: "DELETE", path: "/api/marketing/automations/:id" },
      muse_connect: { method: "POST", path: "/api/marketing/ai/muse/connect" },
      muse_test: { method: "POST", path: "/api/marketing/ai/muse/test" },
      create_muse_task: { method: "POST", path: "/api/marketing/ai/muse/tasks" },
      browser_job_awaiting_login: { method: "POST", path: "/api/marketing/browser-jobs/:id/awaiting-login" },
    },
  );

  // ---- Escrita: sessões e usuários (admin) ----
  registerActionTool(
    "aura_manage_auth",
    "Manage Aura sessions and users",
    "Revoke Aura sessions, register employees and delete users (system owner). Mutating; requires aura.execute. Login/logout/password are intentionally NOT exposed here: MCP authenticates with OAuth.",
    EXECUTE_SECURITY,
    WRITE,
    {
      revoke_session: { method: "DELETE", path: "/api/auth/sessions/:id" },
      revoke_other_sessions: { method: "POST", path: "/api/auth/sessions/revoke-others" },
      register_barber: { method: "POST", path: "/api/admin/register-barber" },
      delete_user: { method: "DELETE", path: "/api/admin/users/:id" },
    },
  );


  // ---- Duzzy Mobility (owner-only): leitura e escrita do particular ----
  registerActionTool(
    "aura_mobility",
    "Read Duzzy Mobility (rides, fuel, car electrical)",
    "Read Duzzy Mobility (owner only): day/week(Mon-Sun)/month overview and summary in America/Sao_Paulo, entries, vehicles and car electrical snapshots. Read-only.",
    READ_SECURITY,
    READ,
    {
      overview: { method: "GET", path: "/api/mobility/overview" },
      summary: { method: "GET", path: "/api/mobility/summary" },
      entries: { method: "GET", path: "/api/mobility/entries" },
      vehicles: { method: "GET", path: "/api/mobility/vehicles" },
      vehicle_snapshots: { method: "GET", path: "/api/mobility/vehicle-snapshots" },
    },
  );
  registerActionTool(
    "aura_manage_mobility",
    "Manage Duzzy Mobility entries (chat ingestion)",
    "Duzzy Mobility writes (owner only): create a ride/fuel entry from chat (body: kind income|expense, category corrida|combustivel|manutencao|outro, amountCents or amount, clientName, origin, destination, liters, source chat|agenda|import|manual, externalRef, idempotencyKey — always send a stable idempotencyKey so retries never duplicate), update/cancel an entry, create vehicle, save a manual car snapshot. Mutating; requires aura.execute.",
    EXECUTE_SECURITY,
    WRITE,
    {
      create_entry: { method: "POST", path: "/api/mobility/entries" },
      update_entry: { method: "PATCH", path: "/api/mobility/entries/:id" },
      cancel_entry: { method: "DELETE", path: "/api/mobility/entries/:id" },
      create_vehicle: { method: "POST", path: "/api/mobility/vehicles" },
      save_vehicle_snapshot: { method: "POST", path: "/api/mobility/vehicle-snapshots" },
    },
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
      tools: ["get_conduct_status", "get_profile", "get_observability", "get_runtime_status", "get_database_status", "get_universal_status", "get_google_drive_status", "read_api", "execute_api", "marketing_get_overview", "marketing_get_analytics", "marketing_get_activity", "marketing_get_pillar_status", "marketing_list_records", "marketing_create_record", "marketing_run_agent", "marketing_list_agent_runs", "marketing_list_automations", "marketing_run_automation", "marketing_get_muse_tasks", "marketing_complete_muse_task", "marketing_get_muse_status", "marketing_get_muse_user", "marketing_list_muse_users", "marketing_get_muse_rules", "marketing_transfer_muse_rules", "marketing_get_browser_sessions", "marketing_list_browser_jobs", "marketing_queue_browser_action", "marketing_claim_browser_job", "marketing_complete_browser_job", "marketing_report_browser_session", "aura_products", "aura_sales", "aura_cash_register", "aura_finance", "aura_time_clock", "aura_enterprises", "aura_system", "aura_backups", "aura_credit_internal", "aura_audit", "aura_auth", "aura_marketing_ai", "aura_manage_products", "aura_manage_sales", "aura_manage_cash_register", "aura_manage_fiscal", "aura_manage_services_queue", "aura_manage_time_clock", "aura_manage_enterprises", "aura_manage_settings", "aura_manage_backups", "aura_manage_credit_internal", "aura_manage_labels", "aura_manage_marketing_ai", "aura_manage_auth", "aura_mobility", "aura_manage_mobility", "get_aura_capabilities"],
      apiEndpoints: ["DELETE /api/admin/account-branches/:id","DELETE /api/admin/enterprises/:id","DELETE /api/admin/users/:id","DELETE /api/auth/sessions/:sessionId","DELETE /api/batches/:id","DELETE /api/credit-internal/customers/:id","DELETE /api/inventory/:id","DELETE /api/marketing/automations/:id","DELETE /api/marketing/records/:id","DELETE /api/mobility/entries/:id","DELETE /api/products","DELETE /api/products/:id","DELETE /api/services/:id","DELETE /api/transactions/:id","GET /api/*","GET /api/admin/account-branches","GET /api/admin/enterprises","GET /api/admin/monitoring","GET /api/admin/registration-documents/:filename","GET /api/admin/time-clock/history/:userId","GET /api/audit/db-parity","GET /api/audit/events","GET /api/auth/sessions","GET /api/backup/download/:filename","GET /api/backup/export","GET /api/backup/list","GET /api/backup/status","GET /api/cash-register/open","GET /api/cash-register/pending-review","GET /api/cash-registers/history","GET /api/categories","GET /api/credit-internal/cashier/customers","GET /api/credit-internal/customers","GET /api/credit-internal/customers/:id","GET /api/credit-internal/customers/:id/term","GET /api/credit-internal/legal-rate","GET /api/credit-internal/status","GET /api/credit-internal/summary","GET /api/database/config","GET /api/database/status","GET /api/db/status","GET /api/download/app","GET /api/financial/cogs","GET /api/fiscal/history","GET /api/fiscal/logs","GET /api/fiscal/settings","GET /api/google-drive/status","GET /api/health","GET /api/inventory","GET /api/inventory-restocks","GET /api/inventory/:id/restocks","GET /api/inventory/barcode/:barcode","GET /api/inventory/search","GET /api/labels/status","GET /api/marketing/activity","GET /api/marketing/ai/memory","GET /api/marketing/ai/models","GET /api/marketing/ai/muse/rules","GET /api/marketing/ai/muse/status","GET /api/marketing/ai/muse/tasks","GET /api/marketing/ai/muse/user","GET /api/marketing/ai/muse/users","GET /api/marketing/ai/privacy","GET /api/marketing/ai/providers","GET /api/marketing/ai/runs","GET /api/marketing/analytics","GET /api/marketing/automations","GET /api/marketing/browser-jobs","GET /api/marketing/browser-sessions","GET /api/marketing/events","GET /api/marketing/integrations","GET /api/marketing/overview","GET /api/marketing/pillar-status","GET /api/marketing/records","GET /api/mcp/compatibility/status","GET /api/menu-items","GET /api/menu/search","GET /api/mobility/entries","GET /api/mobility/overview","GET /api/mobility/summary","GET /api/mobility/vehicle-snapshots","GET /api/mobility/vehicles","GET /api/my-enterprises","GET /api/products","GET /api/products/:id","GET /api/products/:id/batches","GET /api/products/:id/logs","GET /api/products/barcode/:barcode","GET /api/products/cashier-items","GET /api/products/sku/:sku","GET /api/products/snapshot","GET /api/queue/state","GET /api/renda-variavel/health","GET /api/runtime/observability","GET /api/runtime/status","GET /api/sales","GET /api/services","GET /api/settings","GET /api/tickets/:number","GET /api/time-clock/history","GET /api/time-clock/status","GET /api/transactions","GET /api/universal/status","GET /api/user","GET /api/windows/stream","PATCH /api/admin/account-branches/:id","PATCH /api/marketing/automations/:id","PATCH /api/marketing/records/:id","PATCH /api/menu-items/:id/adjust","PATCH /api/mobility/entries/:id","POST /api/admin/account-branches","POST /api/admin/account-branches/link-existing","POST /api/admin/enterprises","POST /api/admin/register-barber","POST /api/admin/upload","POST /api/audit/e2e/cash","POST /api/auth/authorize-master","POST /api/auth/change-password","POST /api/auth/login","POST /api/auth/logout","POST /api/auth/register-fingerprint","POST /api/auth/sessions/revoke-others","POST /api/backup/import","POST /api/backup/restore*","POST /api/backup/restore-auto","POST /api/backup/restore/:filename","POST /api/backup/save","POST /api/cash-register/adjust","POST /api/cash-register/close","POST /api/cash-register/open","POST /api/cash-register/review","POST /api/categories","POST /api/credit-internal/customers","POST /api/credit-internal/customers/:id/authorization","POST /api/credit-internal/customers/:id/payments","POST /api/credit-internal/customers/:id/purchases","POST /api/credit-internal/customers/:id/signature","POST /api/database/backup","POST /api/fiscal/emitir/:saleId","POST /api/fiscal/settings","POST /api/inventory","POST /api/inventory/:id/restock","POST /api/inventory/log","POST /api/labels/print","POST /api/marketing/ai/chat","POST /api/marketing/ai/generate-content","POST /api/marketing/ai/generate-growth-queue","POST /api/marketing/ai/memory","POST /api/marketing/ai/muse/connect","POST /api/marketing/ai/muse/login","POST /api/marketing/ai/muse/logout","POST /api/marketing/ai/muse/rules/transfer","POST /api/marketing/ai/muse/tasks","POST /api/marketing/ai/muse/tasks/:id/result","POST /api/marketing/ai/muse/test","POST /api/marketing/ai/review-content","POST /api/marketing/ai/score-opportunity","POST /api/marketing/ai/test","POST /api/marketing/automations","POST /api/marketing/automations/:id/run","POST /api/marketing/browser-jobs","POST /api/marketing/browser-jobs/:id/awaiting-login","POST /api/marketing/browser-jobs/:id/claim","POST /api/marketing/browser-jobs/:id/complete","POST /api/marketing/browser-sessions/:network/report","POST /api/marketing/records","POST /api/mcp/compatibility/check","POST /api/mobility/entries","POST /api/mobility/vehicle-snapshots","POST /api/mobility/vehicles","POST /api/my-enterprises","POST /api/products","POST /api/products/:id/batches","POST /api/products/:id/deduct","POST /api/products/check-duplicate","POST /api/products/restore","POST /api/products/swap-codigo","POST /api/products/zero-quantities","POST /api/public/register","POST /api/public/upload","POST /api/queue/next","POST /api/queue/prev","POST /api/queue/reset","POST /api/queue/set","POST /api/runtime/event","POST /api/sales","POST /api/sales/:id/cancel","POST /api/sales/:id/emit-fiscal","POST /api/services","POST /api/settings","POST /api/tickets","POST /api/tickets/:id/items","POST /api/time-clock/register","POST /api/transactions","PUT /api/admin/enterprises/:id","PUT /api/admin/enterprises/:id/status","PUT /api/batches/:id","PUT /api/my-enterprises/:id/select","PUT /api/products/:id","PUT /api/services/:id"],
      totalApiOperations: 200,
      note: "Dedicated tools cover every real Aura /api operation by module (aura.read for reads, aura.execute for mutations); read_api/execute_api remain the universal fallback. Login/password, public self-registration, multipart uploads, the QA-only cash E2E test, binary downloads and the SSE marketing feed are intentionally not exposed as tools — see the header comment in the general-MCP section.",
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

  app.get("/.well-known/mcp-conduct.json", (req, res) => {
    // Conduct Register: o gate confere o endpoint auditado por string exata
    // contra esta lista. Ela inclui o recurso resolvido, o endpoint canônico
    // do Cloud Run e o endpoint da origem que está atendendo esta requisição
    // (host real, com "trust proxy" ativo no app).
    const endpoints = new Set<string>([`${RESOURCE_URL}/mcp`, `${CLOUD_RUN_URL}/mcp`]);
    const host = String(req.get("host") ?? "").trim().toLowerCase();
    const protocol =
      req.protocol === "https" ? "https" : req.protocol === "http" ? "http" : "";
    if (protocol && /^[a-z0-9.-]+(?::\d{1,5})?$/.test(host)) {
      endpoints.add(`${protocol}://${host}/mcp`);
    }
    res.json({
      allow_tool_call: true,
      endpoints: [...endpoints],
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
          serverInfo: { name: "Aura System", version: "1.2.0" },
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

    // Notificações MCP (p. ex. notifications/initialized) não têm resposta útil:
    // o SDK as trata como fire-and-forget (202) e o cliente não espera conteúdo.
    // Elas nunca devem depender da sessão estar no mapa da instância que atendeu
    // o initialize — o Cloud Run balanceia sem afinidade, então a notificação pode
    // cair numa instância que nunca viu esse session id (run #18, passo 5). Com o
    // token válido (o requireToken acima já validou), aceitar e responder 202
    // direto, sem reidratar transporte nem exigir sessão no mapa. Sem token, a
    // requisição já foi rejeitada com 401 acima. Batches (array) não entram aqui:
    // vão pelo transporte normal, que precisa da sessão.
    if (
      req.method === "POST" &&
      req.body &&
      !Array.isArray(req.body) &&
      typeof req.body === "object" &&
      typeof req.body.method === "string" &&
      req.body.method.startsWith("notifications/") &&
      !("id" in req.body)
    ) {
      return res.status(202).end();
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
      // A sessão MCP vive só na memória do processo que atendeu o initialize.
      // O Cloud Run balanceia cada requisição entre instâncias sem afinidade,
      // então o tools/list (ou o tools/call seguinte) pode cair numa instância
      // que nunca viu esse session id — e o 404 "Session not found" aparecia
      // mesmo com o initialize tendo passado (run #15, fase 6). As ferramentas
      // MCP são funções puras do access token, sem estado de conversa guardado
      // no servidor, então recriar a sessão a partir do token da requisição é
      // equivalente a reutilizá-la: a sessão é reidratada de forma stateless
      // (sem sessionIdGenerator) e a requisição é atendida normalmente, em
      // qualquer instância. O token já foi validado pelo requireToken acima.
      // Notificações nem chegam aqui: são aceitas com 202 antes, sem exigir sessão.
      if (req.method !== "POST") {
        return res.status(404).json({
          jsonrpc: "2.0",
          error: {
            code: -32001,
            message: "Session not found. Start a new MCP initialize request.",
          },
          id: null,
        });
      }
      const rehydratedTransport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
      const rehydratedServer = createServer(bearer(req));
      rehydratedTransport.onerror = (error) => {
        console.error("[MCP] transport error", error);
      };
      await rehydratedServer.connect(rehydratedTransport);
      try {
        await rehydratedTransport.handleRequest(req, res, req.body);
      } catch (error) {
        console.error("[MCP] request failed", error);
        if (!res.headersSent) {
          res.status(500).json({
            error: "mcp_request_failed",
            message: error instanceof Error ? error.message : "MCP request failed",
            requestId: crypto.randomUUID(),
          });
        }
      } finally {
        void rehydratedServer.close().catch(() => {});
      }
      return;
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
