import type { Express, Response } from "express";
import { localSqlite } from "./db.js";
import { neonPool } from "./neon-db.js";
import { marketingTenantFromRequest, marketingTenantFromSession } from "./marketing-auth.js";

/**
 * Hub de eventos em tempo real da Central de Marketing IA (SSE).
 *
 * - emitMarketingEvent(enterpriseId, type, summary, data?) publica um evento
 *   para os clientes SSE da empresa e o guarda num buffer em memória (últimos
 *   200) usado pelo feed /api/marketing/activity.
 * - GET /api/marketing/events: stream SSE autenticado por sessão (o navegador
 *   envia o cookie; EventSource não envia header Authorization). Heartbeat a
 *   cada 25s e evento inicial "hello".
 * - GET /api/marketing/activity: feed unificado dos últimos 30 eventos, lido
 *   de dados reais (runs, registros e automações). Sem dados, lista vazia —
 *   nenhum evento é inventado.
 *
 * Tipos de evento emitidos pelo módulo:
 *   marketing.record.created|updated|deleted
 *   marketing.ai.run.started|finished|failed
 *   marketing.automation.started|finished|failed
 *   marketing.muse.connected|disconnected|task.queued|task.done
 *   marketing.muse.connector.created|rules.transferred
 *   marketing.integration.status
 *   marketing.browser.job.queued|started|done|failed|awaiting_login
 *   marketing.browser.session.connected|expired
 */

export type MarketingEvent = {
  id: string;
  enterpriseId: number;
  type: string;
  summary: string;
  data?: Record<string, unknown>;
  createdAt: string;
  source: "live" | "runs" | "records" | "automation" | "browser";
};

const clients = new Map<number, Set<Response>>();
const ring: MarketingEvent[] = [];
let sequence = 0;

export function emitMarketingEvent(
  enterpriseId: number,
  type: string,
  summary: string,
  data?: Record<string, unknown>,
): MarketingEvent {
  const event: MarketingEvent = {
    id: `evt-${Date.now()}-${++sequence}`,
    enterpriseId: Number(enterpriseId) || 0,
    type,
    summary: String(summary || "").slice(0, 500),
    ...(data ? { data } : {}),
    createdAt: new Date().toISOString(),
    source: "live",
  };
  ring.push(event);
  if (ring.length > 200) ring.splice(0, ring.length - 200);
  const listeners = clients.get(event.enterpriseId);
  if (listeners) {
    for (const res of [...listeners]) {
      try {
        res.write(`event: ${type}\ndata: ${JSON.stringify(event)}\n\n`);
      } catch {
        listeners.delete(res);
      }
    }
  }
  return event;
}

function isoFromMs(value: any): string {
  const n = Number(value || 0);
  return n > 0 ? new Date(n).toISOString() : new Date().toISOString();
}

function sqlRows(sql: string, params: any[]): any[][] {
  try {
    return localSqlite.exec(sql, params)[0]?.values || [];
  } catch {
    return [];
  }
}

async function readActivity(enterpriseId: number): Promise<MarketingEvent[]> {
  const events: MarketingEvent[] = ring
    .filter((event) => event.enterpriseId === enterpriseId)
    .slice(-30);

  // Runs de agentes (SQLite é a fonte efetiva; Neon só quando o SQLite não tem nada).
  let runRows = sqlRows(
    "SELECT id,agent,provider,model,prompt,response,created_at FROM aura_marketing_agent_runs WHERE enterprise_id=? ORDER BY created_at DESC LIMIT 10",
    [enterpriseId],
  ).map((r: any[]) => ({
    id: `run-sqlite-${r[0]}`,
    enterpriseId,
    type: "marketing.ai.run.finished",
    summary: `${r[1]} via ${r[2]} (${r[3]}): ${String(r[4] || "").slice(0, 120)}`,
    createdAt: isoFromMs(r[6]),
    source: "runs" as const,
  }));
  if (!runRows.length && neonPool) {
    try {
      const result = await neonPool.query(
        "SELECT id,agent,provider,model,prompt,created_at FROM aura_marketing_agent_runs WHERE enterprise_id=$1 ORDER BY created_at DESC LIMIT 10",
        [enterpriseId],
      );
      runRows = result.rows.map((r: any) => ({
        id: `run-neon-${r.id}`,
        enterpriseId,
        type: "marketing.ai.run.finished",
        summary: `${r.agent} via ${r.provider} (${r.model}): ${String(r.prompt || "").slice(0, 120)}`,
        createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
        source: "runs" as const,
      }));
    } catch {
      // Neon indisponível: o feed segue só com o que existe.
    }
  }
  events.push(...runRows);

  // Registros recentes.
  for (const r of sqlRows(
    "SELECT id,record_type,title,status,updated_at FROM aura_marketing_records WHERE enterprise_id=? ORDER BY updated_at DESC LIMIT 10",
    [enterpriseId],
  )) {
    events.push({
      id: `record-${r[0]}-${r[4]}`,
      enterpriseId,
      type: "marketing.record.updated",
      summary: `${r[2]} (${r[1]} · ${r[3]})`,
      createdAt: isoFromMs(r[4]),
      source: "records",
    });
  }

  // Execuções de automações (a tabela só existe depois da primeira automação).
  for (const r of sqlRows(
    "SELECT id,automation_id,status,summary,created_at FROM aura_marketing_automation_runs WHERE enterprise_id=? ORDER BY created_at DESC LIMIT 10",
    [enterpriseId],
  )) {
    events.push({
      id: `automation-run-${r[0]}`,
      enterpriseId,
      type: r[2] === "failed" ? "marketing.automation.failed" : "marketing.automation.finished",
      summary: String(r[3] || `Automação #${r[1]}: ${r[2]}`),
      createdAt: isoFromMs(r[4]),
      source: "automation",
    });
  }

  // Jobs de navegador (execução via navegador conectado).
  for (const r of sqlRows(
    "SELECT id,network,action,target_handle,status,updated_at FROM aura_marketing_browser_jobs WHERE enterprise_id=? ORDER BY updated_at DESC LIMIT 10",
    [enterpriseId],
  )) {
    const statusMap: Record<string, string> = {
      queued: "marketing.browser.job.queued",
      running: "marketing.browser.job.started",
      done: "marketing.browser.job.done",
      failed: "marketing.browser.job.failed",
      awaiting_login: "marketing.browser.job.awaiting_login",
    };
    events.push({
      id: `browser-job-${r[0]}-${r[5]}`,
      enterpriseId,
      type: statusMap[String(r[4])] || "marketing.browser.job.queued",
      summary: `${r[2]} em ${r[3] || "?"} (${r[1]}): ${r[4]}`,
      createdAt: isoFromMs(r[5]),
      source: "browser",
    });
  }

  events.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
  const seen = new Set<string>();
  return events
    .filter((event) => {
      const key = `${event.type}|${event.summary}|${event.createdAt}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 30);
}

export function registerMarketingEventRoutes(
  app: Express,
  isAuthenticated?: (req: any, res: any, next: any) => any,
  marketingTenant?: (req: any, res: any) => number | null,
) {
  if ((app as any).__marketingEventsRegistered) return;
  (app as any).__marketingEventsRegistered = true;

  const resolveTenant = (req: any, res: any): number | null => {
    if (marketingTenant) return marketingTenant(req, res);
    return marketingTenantFromSession(req, res);
  };

  const sseMiddleware = isAuthenticated
    ? [isAuthenticated]
    : [(req: any, res: any, next: any) => next()];

  app.get("/api/marketing/events", ...sseMiddleware, (req: any, res: Response) => {
    // Hibernando o gate /api barra antes; SSE nunca segura instância ociosa.
    const enterpriseId = resolveTenant(req, res);
    if (!enterpriseId) return;
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(": connected\n\n");
    const hello = emitMarketingEvent(enterpriseId, "marketing.integration.status", "Stream de eventos da Central de Marketing IA conectado.");
    res.write(`event: hello\ndata: ${JSON.stringify(hello)}\n\n`);
    let set = clients.get(enterpriseId);
    if (!set) {
      set = new Set();
      clients.set(enterpriseId, set);
    }
    set.add(res);
    const heartbeat = setInterval(() => {
      try {
        res.write(": heartbeat\n\n");
      } catch {
        clearInterval(heartbeat);
      }
    }, 25000);
    heartbeat.unref?.();
    req.on("close", () => {
      clearInterval(heartbeat);
      set!.delete(res);
      if (!set!.size) clients.delete(enterpriseId);
    });
  });

  app.get("/api/marketing/activity", async (req: any, res: Response) => {
    const enterpriseId = await marketingTenantFromRequest(req, res, "aura.read");
    if (!enterpriseId) return;
    try {
      return res.json({ events: await readActivity(enterpriseId) });
    } catch (error: any) {
      console.error("[MARKETING EVENTS] activity failed:", error?.message || error);
      return res.status(503).json({ message: "Feed de atividade temporariamente indisponível." });
    }
  });
}
