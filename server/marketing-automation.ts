import type { Express, Response } from "express";
import { localSqlite, persistLocalSqlite } from "./db.js";
import { neonPool } from "./neon-db.js";
import {
  providerConfigs,
  providerOrder,
  complete,
  classifyDataRisk,
  confidentialApproved,
  redactSensitiveIdentifiers,
  agentInstructions,
  getMuseStatus,
} from "./marketing-ai.js";
import { emitMarketingEvent } from "./marketing-events.js";
import { marketingTenantFromRequest } from "./marketing-auth.js";
import {
  PAE_SYSTEM_RULES, FORBIDDEN_BIO_PHRASE, DAILY_CAPS,
  isAllowedHour, msUntilNextAllowed,
  dailyBrowserCount, dailyContentCount,
  getPlatformLock, setPlatformLock,
  maybeRunPillarVigilance, registerMarketingPillarRoutes,
} from "./marketing-pillar.js";

/**
 * Automações reais, insights calculados e execução via navegador da Central
 * de Marketing IA.
 *
 * Fonte de verdade: SQLite local (é ele que as rotas efetivas do módulo usam —
 * as rotas Neon de registros são registradas depois e ficam sombreadas).
 * O Neon recebe espelho best-effort das tabelas novas quando disponível; uma
 * falha no Neon nunca derruba a operação no SQLite.
 *
 * EXECUÇÃO VIA NAVEGADOR (modo "browser"):
 * As ações "humanas" (seguir/deixar de seguir, curtir, comentar, responder,
 * publicar) NÃO são executadas pelo servidor: não existe automação de browser
 * no servidor e nenhuma credencial é pedida ou guardada. O servidor cria
 * JOBS numa fila (aura_marketing_browser_jobs) com `not_before` escalonado
 * (ritmo humano, uma ação por vez por rede) e o executor — o agente com o
 * navegador conectado do usuário, já autenticado na rede — retira os jobs
 * (claim), executa no navegador e registra o resultado real (complete) com
 * link/perfil. Se a sessão expirar, o job vira `awaiting_login` e nada é
 * inventado como executado.
 */

const AGENTS = [
  "Market Research", "Trend Hunter", "Competitor Analyst", "Opportunity Scorer",
  "Product Hunter", "Profit Analyst", "Brand Manager", "Creative Director",
  "Social Media Manager", "Audience Researcher", "Community Manager",
  "Lead Hunter", "Conversion Analyst", "Financial Analyst",
] as const;
const TARGET_TYPES = ["opportunity", "product", "content", "growth", "lead", "campaign"] as const;
const EXECUTION_MODES = ["internal", "api", "browser"] as const;
const NETWORKS = ["instagram", "facebook", "tiktok", "threads", "youtube"] as const;
const BROWSER_ACTIONS = ["follow", "unfollow", "like", "comment", "reply", "publish", "repost"] as const;

type AutomationRow = {
  id: number; enterprise_id: number; actor_user_id: number; name: string; agent: string;
  prompt: string; target_type: string; interval_minutes: number; enabled: number;
  execution_mode: string; last_run_at: number | null; next_run_at: number | null;
  last_status: string | null; created_at: number; updated_at: number;
};

const parse = (v: any) => { try { return JSON.parse(String(v || "{}")); } catch { return {}; } };
const num = (payload: any, key: string): number => {
  const v = Number(payload?.[key]);
  return Number.isFinite(v) ? v : 0;
};
const iso = (ms: any) => { const n = Number(ms || 0); return n > 0 ? new Date(n).toISOString() : null; };
function sqlRows(sql: string, params: any[] = []): any[][] {
  try { return localSqlite.exec(sql, params)[0]?.values || []; } catch { return []; }
}
function sqlRun(sql: string, params: any[] = []): void {
  localSqlite.run(sql, params);
  persistLocalSqlite();
}
function lastId(): number {
  return Number(localSqlite.exec("SELECT last_insert_rowid()")[0]?.values?.[0]?.[0] || 0);
}

function ensureAutomationSchema() {
  localSqlite.exec(`CREATE TABLE IF NOT EXISTS aura_marketing_automations(
    id INTEGER PRIMARY KEY AUTOINCREMENT, enterprise_id INTEGER NOT NULL, actor_user_id INTEGER NOT NULL,
    name TEXT NOT NULL, agent TEXT NOT NULL, prompt TEXT NOT NULL, target_type TEXT NOT NULL,
    interval_minutes INTEGER NOT NULL DEFAULT 60, enabled INTEGER NOT NULL DEFAULT 1,
    execution_mode TEXT NOT NULL DEFAULT 'internal',
    last_run_at INTEGER, next_run_at INTEGER, last_status TEXT,
    created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0);
  CREATE INDEX IF NOT EXISTS aura_marketing_automations_tenant_idx ON aura_marketing_automations(enterprise_id, enabled, next_run_at);
  CREATE TABLE IF NOT EXISTS aura_marketing_automation_runs(
    id INTEGER PRIMARY KEY AUTOINCREMENT, automation_id INTEGER NOT NULL, enterprise_id INTEGER NOT NULL,
    status TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', run_id INTEGER, created_at INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS aura_marketing_browser_sessions(
    enterprise_id INTEGER NOT NULL, network TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'unknown',
    account_label TEXT NOT NULL DEFAULT '', last_seen_at INTEGER, updated_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (enterprise_id, network));
  CREATE TABLE IF NOT EXISTS aura_marketing_browser_jobs(
    id INTEGER PRIMARY KEY AUTOINCREMENT, enterprise_id INTEGER NOT NULL, actor_user_id INTEGER NOT NULL,
    network TEXT NOT NULL, action TEXT NOT NULL, target_handle TEXT NOT NULL DEFAULT '',
    target_url TEXT NOT NULL DEFAULT '', text_content TEXT NOT NULL DEFAULT '',
    record_id INTEGER, source TEXT NOT NULL DEFAULT 'manual',
    status TEXT NOT NULL DEFAULT 'queued', not_before INTEGER NOT NULL DEFAULT 0,
    result_url TEXT NOT NULL DEFAULT '', error TEXT NOT NULL DEFAULT '',
    executed_by TEXT NOT NULL DEFAULT '', executed_at INTEGER,
    created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0);
  CREATE INDEX IF NOT EXISTS aura_marketing_browser_jobs_tenant_idx ON aura_marketing_browser_jobs(enterprise_id, network, status, not_before);`);
}

let neonAutomationSchemaPromise: Promise<void> | null = null;
async function ensureNeonAutomationSchema(): Promise<void> {
  if (!neonPool) return;
  if (!neonAutomationSchemaPromise) {
    neonAutomationSchemaPromise = (async () => {
      await neonPool.query(`CREATE TABLE IF NOT EXISTS aura_marketing_automations(
        id BIGSERIAL PRIMARY KEY, enterprise_id INTEGER NOT NULL, actor_user_id INTEGER NOT NULL,
        name VARCHAR(180) NOT NULL, agent VARCHAR(80) NOT NULL, prompt TEXT NOT NULL,
        target_type VARCHAR(40) NOT NULL, interval_minutes INTEGER NOT NULL DEFAULT 60,
        enabled BOOLEAN NOT NULL DEFAULT TRUE, execution_mode VARCHAR(20) NOT NULL DEFAULT 'internal',
        last_run_at TIMESTAMPTZ, next_run_at TIMESTAMPTZ, last_status VARCHAR(40),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
      await neonPool.query(`CREATE TABLE IF NOT EXISTS aura_marketing_automation_runs(
        id BIGSERIAL PRIMARY KEY, automation_id BIGINT NOT NULL, enterprise_id INTEGER NOT NULL,
        status VARCHAR(40) NOT NULL, summary TEXT NOT NULL DEFAULT '', run_id BIGINT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
      await neonPool.query(`CREATE TABLE IF NOT EXISTS aura_marketing_browser_jobs(
        id BIGSERIAL PRIMARY KEY, enterprise_id INTEGER NOT NULL, actor_user_id INTEGER NOT NULL,
        network VARCHAR(40) NOT NULL, action VARCHAR(40) NOT NULL, target_handle TEXT NOT NULL DEFAULT '',
        target_url TEXT NOT NULL DEFAULT '', text_content TEXT NOT NULL DEFAULT '',
        record_id BIGINT, source VARCHAR(40) NOT NULL DEFAULT 'manual',
        status VARCHAR(20) NOT NULL DEFAULT 'queued', not_before TIMESTAMPTZ,
        result_url TEXT NOT NULL DEFAULT '', error TEXT NOT NULL DEFAULT '',
        executed_by TEXT NOT NULL DEFAULT '', executed_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    })().catch((error) => { neonAutomationSchemaPromise = null; throw error; });
  }
  await neonAutomationSchemaPromise;
}
function mirrorNeon(sql: string, params: any[]): void {
  if (!neonPool) return;
  void ensureNeonAutomationSchema()
    .then(() => neonPool!.query(sql, params))
    .catch((error: any) => console.error("[MARKETING AUTOMATION] espelho Neon ignorado:", error?.message || error));
}

function extractJsonBlock(text: string): any | null {
  const fenced = text.match(/```json\s*([\s\S]*?)```/i) || text.match(/```\s*([\s\S]*?)```/);
  const candidates = [fenced?.[1], text];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try { return JSON.parse(candidate.trim()); } catch { /* tenta o próximo */ }
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try { return JSON.parse(candidate.slice(start, end + 1)); } catch { /* ignora */ }
    }
  }
  return null;
}
function extractJsonArray(text: string): any[] {
  const fenced = text.match(/```json\s*([\s\S]*?)```/i);
  const candidates = [fenced?.[1], text];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try { const v = JSON.parse(candidate.trim()); if (Array.isArray(v)) return v; } catch { /* tenta o próximo */ }
    const start = candidate.indexOf("[");
    const end = candidate.lastIndexOf("]");
    if (start >= 0 && end > start) {
      try { const v = JSON.parse(candidate.slice(start, end + 1)); if (Array.isArray(v)) return v; } catch { /* ignora */ }
    }
  }
  return [];
}

function insertRecord(enterpriseId: number, actorUserId: number, type: string, title: string, status: string, payload: any): number {
  const now = Date.now();
  sqlRun(
    "INSERT INTO aura_marketing_records(enterprise_id,actor_user_id,record_type,title,status,payload,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)",
    [enterpriseId, actorUserId, type, title, status, JSON.stringify(payload || {}), now, now],
  );
  return lastId();
}
function getRecord(enterpriseId: number, id: number): any | null {
  const row = sqlRows(
    "SELECT id,record_type,title,status,payload,created_at,updated_at FROM aura_marketing_records WHERE id=? AND enterprise_id=?",
    [id, enterpriseId],
  )[0];
  if (!row) return null;
  return { id: row[0], type: row[1], title: row[2], status: row[3], payload: parse(row[4]), createdAt: iso(row[5]), updatedAt: iso(row[6]) };
}

/** Executa um agente via roteador de provedores e grava o run. Não executa nada fora da Aura. */
async function runAgentOnce(
  enterpriseId: number,
  actorUserId: number,
  agent: string,
  message: string,
  opts: { model?: string } = {},
): Promise<{ provider: string; providerName: string; model: string; text: string }> {
  const configs = providerConfigs();
  let candidates = providerOrder(configs, agent);
  const risk = classifyDataRisk(message);
  if (risk !== "public") {
    // Conteúdo não-público: só o Kilo genérico (sem receber o conteúdo) ou
    // um provedor explicitamente aprovado para confidencial, como no chat.
    candidates = candidates.filter((p) => p.id === "kilo" || confidentialApproved(p));
  }
  if (!candidates.length) throw new Error("Nenhum provedor de IA disponível para esta execução.");
  emitMarketingEvent(enterpriseId, "marketing.ai.run.started", `${agent}: execução iniciada.`);
  const messages = [
    { role: "system", content: `Você é ${agent}, agente especializado da Central de Marketing IA da Aura System. ${agentInstructions(agent)}\n\n${PAE_SYSTEM_RULES}\n\nTrabalhe com rigor factual. Não invente pesquisas, fontes, dados, preços ou ações externas. Quando não tiver acesso a dados ao vivo, declare isso. Não execute follow/unfollow, publicação, comentários ou mensagens em redes sociais — apenas planeje e proponha. Responda em português brasileiro.` },
    { role: "user", content: risk !== "public" ? redactSensitiveIdentifiers(message) : message },
  ];
  const failures: string[] = [];
  for (const provider of candidates) {
    try {
      const outbound = provider.id === "kilo" && risk !== "public"
        ? [
            { role: "system", content: "Você é um executor de procedimentos genéricos. A solicitação original contém informações protegidas que não foram compartilhadas. Forneça somente um procedimento, checklist ou estrutura genérica." },
            { role: "user", content: `Prepare um procedimento genérico e seguro para o agente "${agent}".` },
          ]
        : messages;
      const result = await complete(provider, outbound, opts.model);
      const now = Date.now();
      sqlRun(
        "INSERT INTO aura_marketing_agent_runs(enterprise_id,actor_user_id,agent,provider,model,prompt,response,usage,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
        [enterpriseId, actorUserId, agent, provider.id, result.model, redactSensitiveIdentifiers(message).slice(0, 4000), result.text, JSON.stringify(result.usage || {}), now],
      );
      emitMarketingEvent(enterpriseId, "marketing.ai.run.finished", `${agent} via ${provider.name}: resposta registrada.`, { provider: provider.id, model: result.model });
      return { provider: provider.id, providerName: provider.name, model: result.model, text: result.text };
    } catch (error: any) {
      failures.push(`${provider.name}: ${error?.message || String(error)}`);
    }
  }
  emitMarketingEvent(enterpriseId, "marketing.ai.run.failed", `${agent}: falha em todos os provedores. ${failures.slice(0, 2).join(" | ")}`);
  throw new Error(failures.join(" | ") || "A IA não conseguiu responder.");
}

/* ------------------------- execução via navegador ------------------------- */

function queueActionToBrowserAction(queueAction: string): string {
  const v = String(queueAction || "").toLowerCase();
  if (v.includes("deixar de seguir") || v.includes("unfollow")) return "unfollow";
  if (v.includes("curtir") || v.includes("like")) return "like";
  if (v.includes("comentar") || v.includes("comment")) return "comment";
  if (v.includes("responder") || v.includes("reply")) return "reply";
  if (v.includes("publicar") || v.includes("publish") || v.includes("postar")) return "publish";
  if (v.includes("repostar") || v.includes("repost") || v.includes("compartilhar")) return "repost";
  return "follow";
}

function createBrowserJob(
  enterpriseId: number,
  actorUserId: number,
  job: { network: string; action: string; targetHandle?: string; targetUrl?: string; text?: string; recordId?: number | null; source?: string },
  staggerIndex = 0,
): number {
  const now = Date.now();
  // Ritmo humano: cada job só pode ser retirado depois de `not_before`
  // (60–180s entre ações). O executor do navegador respeita essa janela e
  // executa uma ação por vez por rede (o claim bloqueia concorrência).
  const delayMs = 60000 + staggerIndex * 90000 + Math.floor(Math.random() * 30000);
  sqlRun(
    "INSERT INTO aura_marketing_browser_jobs(enterprise_id,actor_user_id,network,action,target_handle,target_url,text_content,record_id,source,status,not_before,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,'queued',?,?,?)",
    [enterpriseId, actorUserId, job.network, job.action, String(job.targetHandle || "").slice(0, 180), String(job.targetUrl || "").slice(0, 500), String(job.text || "").slice(0, 4000), job.recordId ?? null, job.source || "manual", now + delayMs, now, now],
  );
  const id = lastId();
  emitMarketingEvent(enterpriseId, "marketing.browser.job.queued", `${job.action} em ${job.network} (${job.targetHandle || job.targetUrl || "alvo"}): na fila do navegador.`, { jobId: id, network: job.network, action: job.action });
  return id;
}

function browserJobRow(row: any[]): any {
  return {
    id: row[0], enterpriseId: row[1], network: row[3], action: row[4],
    targetHandle: row[5], targetUrl: row[6], text: row[7], recordId: row[8],
    source: row[9], status: row[10], notBefore: iso(row[11]), resultUrl: row[12],
    error: row[13], executedBy: row[14], executedAt: iso(row[15]),
    createdAt: iso(row[16]), updatedAt: iso(row[17]),
  };
}

/* ------------------------------ automações -------------------------------- */

function automationRow(row: any[]): any {
  return {
    id: row[0], enterpriseId: row[1], name: row[3], agent: row[4], prompt: row[5],
    targetType: row[6], intervalMinutes: row[7], enabled: Boolean(row[8]),
    executionMode: row[9] || "internal", lastRunAt: iso(row[10]), nextRunAt: iso(row[11]),
    lastStatus: row[12], createdAt: iso(row[13]), updatedAt: iso(row[14]),
  };
}

async function runAutomation(enterpriseId: number, actorUserId: number, automation: AutomationRow): Promise<{ ok: boolean; summary: string; recordId?: number }> {
  const now = Date.now();
  emitMarketingEvent(enterpriseId, "marketing.automation.started", `Automação "${automation.name}" iniciada (${automation.agent}).`, { automationId: automation.id });
  const contextRows = sqlRows(
    "SELECT title,status FROM aura_marketing_records WHERE enterprise_id=? AND record_type=? ORDER BY updated_at DESC LIMIT 8",
    [enterpriseId, automation.target_type],
  );
  const context = contextRows.length
    ? `\n\nREGISTROS ATUAIS DE ${automation.target_type.toUpperCase()} (${contextRows.length}):\n` + contextRows.map((r: any[]) => `- ${redactSensitiveIdentifiers(String(r[0]))} (${r[1]})`).join("\n")
    : `\n\nNão há registros de ${automation.target_type} ainda.`;
  const browserHint = automation.execution_mode === "browser" && ["growth", "social", "community"].includes(automation.target_type)
    ? `\n\nMODO NAVEGADOR: responda SOMENTE com um bloco \`\`\`json com um array de até 5 ações, cada uma {action: "follow"|"unfollow"|"like"|"comment"|"reply"|"publish", network: "instagram"|"facebook"|"tiktok"|"threads"|"youtube", targetHandle: "@perfil", targetUrl: "https://...", text: "texto, quando houver"}. As ações NÃO serão executadas agora: vão para a fila do navegador do usuário, em ritmo humano, uma por vez. Nunca invente perfis, links ou resultados.`
    : `\n\nResponda com um bloco \`\`\`json {"title": "...", "description": "...", "payload": {...}} com UMA proposta concreta para criar como registro de ${automation.target_type}. Se não houver proposta útil, responda só com texto explicando o motivo, sem bloco json.`;
  try {
    const result = await runAgentOnce(enterpriseId, actorUserId, automation.agent, `${automation.prompt}${context}${browserHint}`);
    let summary = result.text.slice(0, 1000);
    let recordId: number | undefined;

    if (automation.execution_mode === "browser" && ["growth", "social", "community"].includes(automation.target_type)) {
      const actions = extractJsonArray(result.text).slice(0, 5);
      let queued = 0;
      for (const [index, item] of actions.entries()) {
        const action = String(item?.action || "").toLowerCase();
        const network = String(item?.network || "").toLowerCase();
        if (!BROWSER_ACTIONS.includes(action as any) || !NETWORKS.includes(network as any)) continue;
        createBrowserJob(enterpriseId, actorUserId, {
          network, action,
          targetHandle: String(item?.targetHandle || ""),
          targetUrl: String(item?.targetUrl || ""),
          text: String(item?.text || ""),
          source: `automation:${automation.id}`,
        }, index);
        queued += 1;
      }
      summary = queued > 0
        ? `${queued} ação(ões) enfileirada(s) para execução via navegador (ritmo humano). Nenhuma ação foi executada fora da fila.`
        : "A IA não propôs ações válidas para o navegador; nada foi enfileirado.";
    } else if (automation.execution_mode === "api") {
      summary = "Modo API oficial: nenhum conector oficial configurado para este destino — nada foi executado fora da Aura. " + summary;
    } else {
      const parsed = extractJsonBlock(result.text);
      if (parsed && typeof parsed.title === "string" && parsed.title.trim()) {
        recordId = insertRecord(enterpriseId, actorUserId, automation.target_type, parsed.title.trim().slice(0, 180), "planned", {
          description: String(parsed.description || "").slice(0, 4000),
          ...(parsed.payload && typeof parsed.payload === "object" ? parsed.payload : {}),
          source: `automation:${automation.id}`,
        });
        emitMarketingEvent(enterpriseId, "marketing.record.created", `Registro criado pela automação "${automation.name}": ${parsed.title.trim().slice(0, 120)}`, { recordId });
        summary = `Registro "${parsed.title.trim().slice(0, 120)}" criado como ${automation.target_type} (planned).`;
      }
    }

    sqlRun(
      "INSERT INTO aura_marketing_automation_runs(automation_id,enterprise_id,status,summary,run_id,created_at) VALUES(?,?,?,?,?,?)",
      [automation.id, enterpriseId, "finished", summary, null, Date.now()],
    );
    sqlRun(
      "UPDATE aura_marketing_automations SET last_run_at=?,next_run_at=?,last_status=?,updated_at=? WHERE id=? AND enterprise_id=?",
      [now, now + automation.interval_minutes * 60000, "finished", now, automation.id, enterpriseId],
    );
    emitMarketingEvent(enterpriseId, "marketing.automation.finished", `Automação "${automation.name}" concluída. ${summary.slice(0, 200)}`, { automationId: automation.id, recordId });
    return { ok: true, summary, recordId };
  } catch (error: any) {
    const message = error?.message || String(error);
    sqlRun(
      "INSERT INTO aura_marketing_automation_runs(automation_id,enterprise_id,status,summary,created_at) VALUES(?,?,?,?,?)",
      [automation.id, enterpriseId, "failed", message.slice(0, 1000), Date.now()],
    );
    sqlRun(
      "UPDATE aura_marketing_automations SET last_run_at=?,next_run_at=?,last_status=?,updated_at=? WHERE id=? AND enterprise_id=?",
      [now, now + automation.interval_minutes * 60000, "failed", now, automation.id, enterpriseId],
    );
    emitMarketingEvent(enterpriseId, "marketing.automation.failed", `Automação "${automation.name}" falhou: ${message.slice(0, 200)}`, { automationId: automation.id });
    return { ok: false, summary: message };
  }
}

let schedulerStarted = false;
export function startMarketingAutomationScheduler() {
  if (schedulerStarted) return;
  schedulerStarted = true;
  setInterval(async () => {
    try {
      ensureAutomationSchema();
      const due = sqlRows(
        "SELECT * FROM aura_marketing_automations WHERE enabled=1 AND (next_run_at IS NULL OR next_run_at<=?) ORDER BY next_run_at ASC LIMIT 5",
        [Date.now()],
      );
      for (const row of due) {
        const automation = automationRow(row);
        if (automation.executionMode === "browser" && !isAllowedHour()) {
          // Fora da janela 08:00–22:00 (Brasília): não executa; reagenda para as próximas 08:00.
          sqlRun("UPDATE aura_marketing_automations SET next_run_at=?,updated_at=? WHERE id=?", [Date.now() + msUntilNextAllowed(), Date.now(), automation.id]);
          continue;
        }
        try {
          await runAutomation(Number(row[1]), Number(row[2]), automation);
        } catch (error: any) {
          console.error("[MARKETING AUTOMATION] ciclo falhou para automação", row[0], error?.message || error);
        }
      }
      await maybeRunPillarVigilance();
    } catch (error: any) {
      console.error("[MARKETING AUTOMATION] ciclo do scheduler falhou:", error?.message || error);
    }
  }, 60000).unref?.();
}

/* -------------------------------- insights -------------------------------- */

function computeAnalytics(enterpriseId: number): any {
  const rows = sqlRows(
    "SELECT record_type,status,payload FROM aura_marketing_records WHERE enterprise_id=?",
    [enterpriseId],
  );
  const totalsByType: Record<string, number> = {};
  const totalsByStatus: Record<string, number> = {};
  let estimatedRevenue = 0, campaignBudget = 0, leadValue = 0, financeAmount = 0, financeRevenue = 0, financeExpense = 0;
  let productCount = 0, productMarginTotal = 0, productMarginPctSum = 0;
  const leadsByStage: Record<string, number> = {};
  const contentByScheduledAt: Record<string, number> = {};
  for (const row of rows) {
    const type = String(row[0]); const status = String(row[1]);
    const payload = parse(row[2]);
    totalsByType[type] = (totalsByType[type] || 0) + 1;
    totalsByStatus[status] = (totalsByStatus[status] || 0) + 1;
    if (type === "opportunity") estimatedRevenue += num(payload, "estimatedRevenue");
    if (type === "campaign") campaignBudget += num(payload, "budget");
    if (type === "lead") {
      leadValue += num(payload, "value");
      const stage = String(payload.stage || "sem etapa").toLowerCase().slice(0, 60);
      leadsByStage[stage] = (leadsByStage[stage] || 0) + 1;
    }
    if (type === "finance") {
      const amount = num(payload, "amount");
      financeAmount += amount;
      const entry = String(payload.entryType || "").toLowerCase();
      if (entry.includes("receita")) financeRevenue += amount;
      else if (entry.includes("despesa")) financeExpense += amount;
    }
    if (type === "product") {
      const cost = num(payload, "cost"); const price = num(payload, "salePrice");
      if (price > 0 && cost >= 0) {
        productCount += 1;
        productMarginTotal += price - cost;
        productMarginPctSum += ((price - cost) / price) * 100;
      }
    }
    if (type === "content") {
      const when = String(payload.scheduledAt || "sem data").slice(0, 10);
      contentByScheduledAt[when] = (contentByScheduledAt[when] || 0) + 1;
    }
  }
  return {
    totalsByType, totalsByStatus,
    sums: { estimatedRevenue, campaignBudget, leadValue, financeAmount, financeRevenue, financeExpense },
    productMargin: {
      count: productCount, totalMargin: productMarginTotal,
      averageMargin: productCount ? productMarginTotal / productCount : 0,
      averageMarginPct: productCount ? productMarginPctSum / productCount : 0,
    },
    leadsByStage, contentByScheduledAt,
  };
}

function computeIntegrations(): any[] {
  const configs = providerConfigs();
  const byId = (id: string) => configs.find((p) => p.id === id);
  const muse = getMuseStatus();
  const envOn = (name: string) => Boolean(String(process.env[name] || "").trim());
  const item = (id: string, name: string, detail: string, configured: boolean) => ({
    id, name, detail, configured, status: configured ? "configured" : "pending",
  });
  return [
    item("muse", "Muse Meta AI", muse.configured ? `Conectada via ${muse.mode === "mcp" ? "MCP da Aura (/mcp)" : "endpoint compatível"} · modelo ${muse.model}` : "Ponte Muse: configure MUSE_BASE_URL e MUSE_API_KEY no Google Cloud (Secret Manager do Cloud Run) ou conecte via MCP", muse.configured),
    item("kilo", "Kilo AI Gateway", "Provedor de IA com modo gratuito", Boolean(byId("kilo")?.configured || byId("kilo")?.anonymousFree)),
    item("openai", "OpenAI", "Provedor de IA", Boolean(byId("openai")?.configured)),
    item("gemini", "Google Gemini", "Provedor de IA", Boolean(byId("gemini")?.configured)),
    item("openrouter", "OpenRouter", "Provedor de IA", Boolean(byId("openrouter")?.configured)),
    item("groq", "Groq", "Provedor de IA", Boolean(byId("groq")?.configured)),
    item("canva", "Canva", "Identidade visual e materiais criativos", envOn("CANVA_API_KEY")),
    item("metricool", "Metricool", "Calendário, métricas e desempenho social", envOn("METRICOOL_API_KEY")),
    item("postiz", "Postiz", "Planejamento e publicação multicanal", envOn("POSTIZ_API_KEY")),
    item("supabase", "Supabase", "Dados, autenticação e memória operacional", envOn("SUPABASE_URL") && (envOn("SUPABASE_ANON_KEY") || envOn("SUPABASE_SERVICE_ROLE_KEY") || envOn("SUPABASE_KEY"))),
    item("n8n", "n8n", "Orquestração, filas e rotinas programadas", envOn("N8N_WEBHOOK_URL")),
  ];
}

/* --------------------------------- rotas ---------------------------------- */

export function registerMarketingAutomationRoutes(app: Express) {
  if ((app as any).__marketingAutomationRegistered) return;
  (app as any).__marketingAutomationRegistered = true;
  ensureAutomationSchema();
  registerMarketingPillarRoutes(app);
  startMarketingAutomationScheduler();

  const tenant = async (req: any, res: Response): Promise<number | null> =>
    marketingTenantFromRequest(req, res, "aura.read");
  const tenantWrite = async (req: any, res: Response): Promise<number | null> =>
    marketingTenantFromRequest(req, res, "aura.execute");

  /* Automações */
  app.get("/api/marketing/automations", async (req: any, res: Response) => {
    const enterpriseId = await tenant(req, res); if (!enterpriseId) return;
    ensureAutomationSchema();
    const rows = sqlRows("SELECT * FROM aura_marketing_automations WHERE enterprise_id=? ORDER BY updated_at DESC LIMIT 100", [enterpriseId]);
    return res.json({ automations: rows.map(automationRow) });
  });

  app.post("/api/marketing/automations", async (req: any, res: Response) => {
    const enterpriseId = await tenantWrite(req, res); if (!enterpriseId) return;
    const b = req.body || {};
    const name = String(b.name || "").trim();
    const agent = String(b.agent || "");
    const prompt = String(b.prompt || "").trim();
    const targetType = String(b.target_type || b.targetType || "");
    const interval = Number(b.interval_minutes ?? b.intervalMinutes ?? 60);
    const enabled = b.enabled === undefined ? true : Boolean(b.enabled);
    const executionMode = String(b.execution_mode || b.executionMode || "internal");
    if (!name || name.length > 180 || !AGENTS.includes(agent as any) || !prompt || prompt.length > 4000
      || !TARGET_TYPES.includes(targetType as any) || !Number.isInteger(interval) || interval < 15 || interval > 1440
      || !EXECUTION_MODES.includes(executionMode as any)) {
      return res.status(400).json({ message: "Dados inválidos. Verifique nome, agente, prompt, destino (opportunity, product, content, growth, lead, campaign), intervalo (15–1440 min) e modo de execução (internal, api ou browser)." });
    }
    ensureAutomationSchema();
    const now = Date.now();
    sqlRun(
      "INSERT INTO aura_marketing_automations(enterprise_id,actor_user_id,name,agent,prompt,target_type,interval_minutes,enabled,execution_mode,last_run_at,next_run_at,last_status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,NULL,?,NULL,?,?)",
      [enterpriseId, Number(req.user?.id || 0), name, agent, prompt, targetType, interval, enabled ? 1 : 0, executionMode, now + interval * 60000, now, now],
    );
    const id = lastId();
    mirrorNeon(
      "INSERT INTO aura_marketing_automations(enterprise_id,actor_user_id,name,agent,prompt,target_type,interval_minutes,enabled,execution_mode,next_run_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,to_timestamp($10/1000.0))",
      [enterpriseId, Number(req.user?.id || 0), name, agent, prompt, targetType, interval, enabled, executionMode, now + interval * 60000],
    );
    const row = sqlRows("SELECT * FROM aura_marketing_automations WHERE id=?", [id])[0];
    return res.status(201).json({ automation: automationRow(row) });
  });

  app.patch("/api/marketing/automations/:id", async (req: any, res: Response) => {
    const enterpriseId = await tenantWrite(req, res); if (!enterpriseId) return;
    const id = Number(req.params.id);
    const current = sqlRows("SELECT * FROM aura_marketing_automations WHERE id=? AND enterprise_id=?", [id, enterpriseId])[0];
    if (!current) return res.status(404).json({ message: "Automação não encontrada." });
    const b = req.body || {};
    const sets: string[] = []; const params: any[] = [];
    if (b.name !== undefined) {
      const name = String(b.name || "").trim();
      if (!name || name.length > 180) return res.status(400).json({ message: "Nome inválido." });
      params.push(name); sets.push("name=?");
    }
    if (b.prompt !== undefined) {
      const prompt = String(b.prompt || "").trim();
      if (!prompt || prompt.length > 4000) return res.status(400).json({ message: "Prompt inválido." });
      params.push(prompt); sets.push("prompt=?");
    }
    if (b.interval_minutes !== undefined || b.intervalMinutes !== undefined) {
      const interval = Number(b.interval_minutes ?? b.intervalMinutes);
      if (!Number.isInteger(interval) || interval < 15 || interval > 1440) return res.status(400).json({ message: "Intervalo inválido (15–1440 min)." });
      params.push(interval); sets.push("interval_minutes=?");
    }
    if (b.enabled !== undefined) { params.push(Boolean(b.enabled) ? 1 : 0); sets.push("enabled=?"); }
    if (b.execution_mode !== undefined || b.executionMode !== undefined) {
      const mode = String(b.execution_mode || b.executionMode);
      if (!EXECUTION_MODES.includes(mode as any)) return res.status(400).json({ message: "Modo de execução inválido." });
      params.push(mode); sets.push("execution_mode=?");
    }
    if (!sets.length) return res.status(400).json({ message: "Nenhuma alteração informada." });
    sets.push("updated_at=?"); params.push(Date.now());
    params.push(id); params.push(enterpriseId);
    sqlRun(`UPDATE aura_marketing_automations SET ${sets.join(",")} WHERE id=? AND enterprise_id=?`, params);
    const row = sqlRows("SELECT * FROM aura_marketing_automations WHERE id=?", [id])[0];
    return res.json({ automation: automationRow(row) });
  });

  app.delete("/api/marketing/automations/:id", async (req: any, res: Response) => {
    const enterpriseId = await tenantWrite(req, res); if (!enterpriseId) return;
    const id = Number(req.params.id);
    const rows = sqlRows("SELECT id FROM aura_marketing_automations WHERE id=? AND enterprise_id=?", [id, enterpriseId]);
    if (!rows.length) return res.status(404).json({ message: "Automação não encontrada." });
    sqlRun("DELETE FROM aura_marketing_automations WHERE id=? AND enterprise_id=?", [id, enterpriseId]);
    return res.sendStatus(204);
  });

  app.post("/api/marketing/automations/:id/run", async (req: any, res: Response) => {
    const enterpriseId = await tenantWrite(req, res); if (!enterpriseId) return;
    const id = Number(req.params.id);
    const row = sqlRows("SELECT * FROM aura_marketing_automations WHERE id=? AND enterprise_id=?", [id, enterpriseId])[0];
    if (!row) return res.status(404).json({ message: "Automação não encontrada." });
    const result = await runAutomation(enterpriseId, Number(req.user?.id || 0), automationRow(row));
    return res.json({ ok: result.ok, summary: result.summary, recordId: result.recordId ?? null });
  });

  /* Insights calculados de verdade */
  app.get("/api/marketing/analytics", async (req: any, res: Response) => {
    const enterpriseId = await tenant(req, res); if (!enterpriseId) return;
    return res.json(computeAnalytics(enterpriseId));
  });

  app.get("/api/marketing/integrations", async (req: any, res: Response) => {
    const enterpriseId = await tenant(req, res); if (!enterpriseId) return;
    return res.json({ integrations: computeIntegrations() });
  });

  /* Geração com IA */
  app.post("/api/marketing/ai/generate-content", async (req: any, res: Response) => {
    const enterpriseId = await tenantWrite(req, res); if (!enterpriseId) return;
    const b = req.body || {};
    const topic = String(b.topic || "").trim();
    const format = String(b.format || "post").slice(0, 80);
    const channel = String(b.channel || "").slice(0, 80);
    const campaign = String(b.campaign || "").slice(0, 180);
    if (!topic || topic.length > 500) return res.status(400).json({ message: "Informe um tema de até 500 caracteres." });
    const agent = channel.toLowerCase().includes("instagram") || channel.toLowerCase().includes("tiktok") ? "Social Media Manager" : "Creative Director";
    if (channel && dailyContentCount(enterpriseId, channel) >= DAILY_CAPS.postsPerNetwork) {
      return res.status(429).json({ message: `Limite do pilar: já foram criados ${DAILY_CAPS.postsPerNetwork} conteúdos hoje para ${channel} (2–3 posts/dia por perfil).` });
    }
    try {
      const result = await runAgentOnce(enterpriseId, Number(req.user?.id || 0), agent,
        `Crie um conteúdo de marketing sobre: ${topic}. Formato: ${format}. Canal: ${channel || "a definir"}.${campaign ? ` Campanha vinculada: ${campaign}.` : ""}\n\nSiga o método PAE: Ponto em Comum, Algo Novo, Emoção Primária (raiva, alegria, medo, nojo, tristeza ou surpresa). Termine com CTA e link de afiliado (ou "link na bio" para vídeo). Não prometa ganho, cura ou fluência. Não invente escassez falsa. Arte: brief para o Canva com fundo, imagem e composição NOVOS e diferentes deste post (só o monograma/assinatura se repete).\n\nResponda com um bloco \`\`\`json {"title": "título curto", "description": "texto completo do conteúdo, pronto para revisão", "payload": {"format": "${format}", "channel": "${channel}", "campaign": "${campaign}"}}. O conteúdo é um RASCUNHO para revisão humana — não será publicado automaticamente.`);
      const parsed = extractJsonBlock(result.text);
      const title = parsed?.title ? String(parsed.title).trim().slice(0, 180) : topic.slice(0, 180);
      const description = parsed?.description ? String(parsed.description).slice(0, 4000) : result.text.slice(0, 4000);
      const id = insertRecord(enterpriseId, Number(req.user?.id || 0), "content", title, "draft", {
        description, format, channel, campaign,
        ...(parsed?.payload && typeof parsed.payload === "object" ? parsed.payload : {}),
        generatedBy: agent, provider: result.provider,
        reviewStatus: "pending-review",
        pillar: { method: "PAE", checklist: { pae: false, cta: false, affiliateLink: false, artUnique: false, researchLeaders: false } },
        artBrief: "Canva: fundo, imagem e composição novos e diferentes neste post; manter só monograma/assinatura.",
      });
      emitMarketingEvent(enterpriseId, "marketing.record.created", `Conteúdo gerado com IA: ${title.slice(0, 120)}`, { recordId: id });
      return res.status(201).json({ record: getRecord(enterpriseId, id), provider: result.provider, model: result.model });
    } catch (error: any) {
      return res.status(502).json({ message: error?.message || "A IA não conseguiu gerar o conteúdo." });
    }
  });

  app.post("/api/marketing/ai/generate-growth-queue", async (req: any, res: Response) => {
    const enterpriseId = await tenantWrite(req, res); if (!enterpriseId) return;
    const b = req.body || {};
    const platform = String(b.platform || "").trim().slice(0, 80);
    const targetAudience = String(b.targetAudience || "").trim();
    const criteria = String(b.criteria || "").trim();
    const count = Math.min(Math.max(Number(b.count || 5), 1), 10);
    const executionMode = String(b.executionMode || b.execution_mode || "review");
    if (!platform || !targetAudience || targetAudience.length > 500) {
      return res.status(400).json({ message: "Informe a plataforma e o público-alvo." });
    }
    if (!["review", "browser"].includes(executionMode)) {
      return res.status(400).json({ message: "executionMode deve ser 'review' ou 'browser'." });
    }
    try {
      const result = await runAgentOnce(enterpriseId, Number(req.user?.id || 0), "Lead Hunter",
        `Monte uma fila de prospecção na plataforma ${platform} para o público: ${targetAudience}. Critérios: ${criteria || "não informados"}.\n\nRegras do pilar: engajamento acima de postagens; meta diária de 10–15 follows do nicho, ritmo humano, janelas boas 11h–13h e 18h–20h, ações só 08:00–22:00, sem comprar seguidores, sem seguir em massa. No TikTok, respeite a trava de follows (se reverter, parar 24–48h).\n\nResponda SOMENTE com um bloco \`\`\`json com um array de até ${count} itens, cada um {"title": "perfil ou segmento", "description": "por que abordar", "targetHandle": "@perfil quando souber", "targetUrl": "link do perfil quando souber", "queueAction": "seguir"}. Não invente perfis, links ou dados: se não souber o @ exato, use o segmento como título e deixe targetHandle vazio. Nada será executado automaticamente fora da Aura.`);
      const items = extractJsonArray(result.text).slice(0, count);
      const created: any[] = [];
      const jobs: number[] = [];
      for (const [index, item] of items.entries()) {
        const title = String(item?.title || "").trim().slice(0, 180) || `${platform} · ${targetAudience.slice(0, 60)}`;
        const id = insertRecord(enterpriseId, Number(req.user?.id || 0), "growth", title, "planned", {
          description: String(item?.description || "").slice(0, 4000),
          platform, targetAudience, criteria,
          queueAction: "seguir",
          executionMode,
        });
        created.push(getRecord(enterpriseId, id));
        if (executionMode === "browser" && NETWORKS.includes(platform.toLowerCase() as any)) {
          jobs.push(createBrowserJob(enterpriseId, Number(req.user?.id || 0), {
            network: platform.toLowerCase(), action: "follow",
            targetHandle: String(item?.targetHandle || ""), targetUrl: String(item?.targetUrl || ""),
            recordId: id, source: "growth-queue",
          }, index));
        }
      }
      if (!created.length) {
        return res.status(502).json({ message: "A IA não retornou itens válidos para a fila. Tente refinar os critérios." });
      }
      return res.status(201).json({ records: created, browserJobs: jobs, executionMode, provider: result.provider });
    } catch (error: any) {
      return res.status(502).json({ message: error?.message || "A IA não conseguiu montar a fila." });
    }
  });

  app.post("/api/marketing/ai/score-opportunity", async (req: any, res: Response) => {
    const enterpriseId = await tenantWrite(req, res); if (!enterpriseId) return;
    const recordId = Number(req.body?.recordId ?? req.body?.id);
    const record = getRecord(enterpriseId, recordId);
    if (!record || record.type !== "opportunity") return res.status(404).json({ message: "Oportunidade não encontrada." });
    try {
      const result = await runAgentOnce(enterpriseId, Number(req.user?.id || 0), "Opportunity Scorer",
        `Pontue esta oportunidade de 0 a 100 por demanda, margem, concorrência, custo, risco e facilidade de execução. Avalie também o potencial PAE dela (Ponto em Comum, Algo Novo, Emoção Primária) para viralização.\n\nTítulo: ${record.title}\nDados: ${JSON.stringify(record.payload).slice(0, 3000)}\n\nResponda com um bloco \`\`\`json {"score": 0-100, "justification": "motivo em 1-2 frases"}.`);
      const parsed = extractJsonBlock(result.text);
      let score = Number(parsed?.score);
      if (!Number.isFinite(score)) {
        const found = result.text.match(/(\d{1,3})\s*(?:\/\s*100|pontos|%)?/);
        score = found ? Number(found[1]) : NaN;
      }
      if (!Number.isFinite(score)) return res.status(502).json({ message: "A IA não retornou uma pontuação válida." });
      score = Math.min(100, Math.max(0, Math.round(score)));
      const payload = { ...record.payload, score, scoreJustification: String(parsed?.justification || result.text.slice(0, 500)), scoredAt: new Date().toISOString() };
      sqlRun("UPDATE aura_marketing_records SET payload=?,updated_at=? WHERE id=? AND enterprise_id=?", [JSON.stringify(payload), Date.now(), recordId, enterpriseId]);
      return res.json({ record: getRecord(enterpriseId, recordId) });
    } catch (error: any) {
      return res.status(502).json({ message: error?.message || "A IA não conseguiu pontuar a oportunidade." });
    }
  });

  /* Revisão + autoaprovação antes de publicar (o checklist substitui a aprovação post a post) */
  app.post("/api/marketing/ai/review-content", async (req: any, res: Response) => {
    const enterpriseId = await tenantWrite(req, res); if (!enterpriseId) return;
    const recordId = Number(req.body?.recordId ?? req.body?.id);
    const record = getRecord(enterpriseId, recordId);
    if (!record) return res.status(404).json({ message: "Registro não encontrado." });
    const approved = req.body?.approved === true;
    const checklist = req.body?.checklist || {};
    const text = JSON.stringify(record.payload || {}) + " " + record.title;
    if (text.includes(FORBIDDEN_BIO_PHRASE)) {
      return res.status(400).json({ message: `Texto contém a frase proibida em bios: "${FORBIDDEN_BIO_PHRASE}". Remova-a antes de aprovar.` });
    }
    if (approved) {
      const required = ["pae", "cta", "affiliateLink", "artUnique", "researchLeaders"] as const;
      const missing = required.filter((key) => checklist[key] !== true);
      if (missing.length) {
        return res.status(400).json({ message: `Checklist incompleto para aprovar. Falta confirmar: ${missing.join(", ")}.` });
      }
    }
    const payload = {
      ...record.payload,
      reviewStatus: approved ? "approved" : "rejected",
      reviewedAt: new Date().toISOString(),
      checklist: {
        pae: Boolean(checklist.pae), cta: Boolean(checklist.cta),
        affiliateLink: Boolean(checklist.affiliateLink), artUnique: Boolean(checklist.artUnique),
        researchLeaders: Boolean(checklist.researchLeaders),
      },
    };
    sqlRun("UPDATE aura_marketing_records SET payload=?,updated_at=? WHERE id=? AND enterprise_id=?", [JSON.stringify(payload), Date.now(), recordId, enterpriseId]);
    emitMarketingEvent(enterpriseId, "marketing.record.updated", `Conteúdo "${record.title.slice(0, 100)}" ${approved ? "aprovado na revisão" : "reprovado na revisão"}.`, { recordId });
    return res.json({ record: getRecord(enterpriseId, recordId) });
  });

  /* Sessões do navegador por rede */
  app.get("/api/marketing/browser-sessions", async (req: any, res: Response) => {
    const enterpriseId = await tenant(req, res); if (!enterpriseId) return;
    ensureAutomationSchema();
    const rows = sqlRows("SELECT network,status,account_label,last_seen_at,updated_at FROM aura_marketing_browser_sessions WHERE enterprise_id=?", [enterpriseId]);
    const byNetwork = new Map(rows.map((r: any[]) => [String(r[0]), { status: r[1], accountLabel: r[2], lastSeenAt: iso(r[3]), updatedAt: iso(r[4]) }]));
    return res.json({
      sessions: NETWORKS.map((network) => ({
        network,
        status: byNetwork.get(network)?.status || "unknown",
        accountLabel: byNetwork.get(network)?.accountLabel || "",
        lastSeenAt: byNetwork.get(network)?.lastSeenAt || null,
        updatedAt: byNetwork.get(network)?.updatedAt || null,
      })),
    });
  });

  app.post("/api/marketing/browser-sessions/:network/report", async (req: any, res: Response) => {
    const enterpriseId = await tenantWrite(req, res); if (!enterpriseId) return;
    const network = String(req.params.network || "").toLowerCase();
    const status = String(req.body?.status || "");
    const accountLabel = String(req.body?.accountLabel || req.body?.account_label || "").slice(0, 120);
    if (!NETWORKS.includes(network as any) || !["connected", "expired"].includes(status)) {
      return res.status(400).json({ message: "Informe uma rede válida e status 'connected' ou 'expired'." });
    }
    ensureAutomationSchema();
    const now = Date.now();
    sqlRun(
      "INSERT INTO aura_marketing_browser_sessions(enterprise_id,network,status,account_label,last_seen_at,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(enterprise_id,network) DO UPDATE SET status=excluded.status,account_label=excluded.account_label,last_seen_at=excluded.last_seen_at,updated_at=excluded.updated_at",
      [enterpriseId, network, status, accountLabel, now, now],
    );
    if (status === "connected") {
      emitMarketingEvent(enterpriseId, "marketing.browser.session.connected", `Sessão do navegador conectada em ${network}${accountLabel ? ` (${accountLabel})` : ""}.`, { network });
    } else {
      emitMarketingEvent(enterpriseId, "marketing.browser.session.expired", `Sessão do navegador expirou em ${network}. Ações pendentes aguardam novo login — nada será executado até lá.`, { network });
      const pending = sqlRows("SELECT id,action,target_handle FROM aura_marketing_browser_jobs WHERE enterprise_id=? AND network=? AND status IN ('queued','running')", [enterpriseId, network]);
      for (const job of pending) {
        sqlRun("UPDATE aura_marketing_browser_jobs SET status='awaiting_login',updated_at=? WHERE id=?", [now, job[0]]);
        emitMarketingEvent(enterpriseId, "marketing.browser.job.awaiting_login", `${job[1]} em ${job[2] || network}: aguardando login no navegador.`, { jobId: job[0], network });
      }
    }
    return res.json({ session: { network, status, accountLabel, lastSeenAt: new Date(now).toISOString() } });
  });

  /* Fila de execução via navegador */
  app.get("/api/marketing/browser-jobs", async (req: any, res: Response) => {
    const enterpriseId = await tenant(req, res); if (!enterpriseId) return;
    ensureAutomationSchema();
    const status = String(req.query.status || "");
    const network = String(req.query.network || "");
    const limit = Math.min(Math.max(Number(req.query.limit || 50), 1), 100);
    let sql = "SELECT * FROM aura_marketing_browser_jobs WHERE enterprise_id=?";
    const params: any[] = [enterpriseId];
    if (status) { sql += " AND status=?"; params.push(status); }
    if (network) { sql += " AND network=?"; params.push(network); }
    sql += " ORDER BY updated_at DESC LIMIT " + limit;
    return res.json({ jobs: sqlRows(sql, params).map(browserJobRow) });
  });

  app.post("/api/marketing/browser-jobs", async (req: any, res: Response) => {
    const enterpriseId = await tenantWrite(req, res); if (!enterpriseId) return;
    const b = req.body || {};
    const network = String(b.network || "").toLowerCase();
    const action = String(b.action || "").toLowerCase();
    const targetHandle = String(b.targetHandle || b.target_handle || "").slice(0, 180);
    const targetUrl = String(b.targetUrl || b.target_url || "").slice(0, 500);
    const text = String(b.text || "").slice(0, 4000);
    const recordId = b.recordId ? Number(b.recordId) : null;
    if (!NETWORKS.includes(network as any) || !BROWSER_ACTIONS.includes(action as any) || (!targetHandle && !targetUrl)) {
      return res.status(400).json({ message: "Informe rede, ação (follow, unfollow, like, comment, reply, publish) e alvo (@perfil ou URL)." });
    }
    if (recordId && !getRecord(enterpriseId, recordId)) return res.status(404).json({ message: "Registro vinculado não encontrado." });
    ensureAutomationSchema();
    const lock = getPlatformLock(enterpriseId, network);
    if (lock) {
      return res.status(409).json({ message: `Trava ativa em ${network} até ${new Date(lock.lockedUntil).toLocaleString("pt-BR")}: ${lock.reason}`, lockedUntil: new Date(lock.lockedUntil).toISOString() });
    }
    if (action === "follow" && dailyBrowserCount(enterpriseId, network, ["follow"]) >= DAILY_CAPS.followsPerNetwork) {
      return res.status(429).json({ message: `Limite do pilar: ${DAILY_CAPS.followsPerNetwork} follows/dia em ${network} já atingidos.` });
    }
    if ((action === "like" || action === "comment") && dailyBrowserCount(enterpriseId, network, ["like", "comment"]) >= DAILY_CAPS.likesCommentsPerNetwork) {
      return res.status(429).json({ message: `Limite do pilar: ${DAILY_CAPS.likesCommentsPerNetwork} curtidas/comentários/dia em ${network} já atingidos.` });
    }
    if (action === "repost" && dailyBrowserCount(enterpriseId, network, ["repost"]) >= DAILY_CAPS.repostsPerNetwork) {
      return res.status(429).json({ message: `Limite do pilar: ${DAILY_CAPS.repostsPerNetwork} reposts/dia em ${network} já atingidos.` });
    }
    if (action === "publish" && dailyBrowserCount(enterpriseId, network, ["publish"]) >= DAILY_CAPS.postsPerNetwork) {
      return res.status(429).json({ message: `Limite do pilar: ${DAILY_CAPS.postsPerNetwork} posts/dia em ${network} já atingidos.` });
    }
    if (recordId && (action === "publish" || action === "repost")) {
      const linked = getRecord(enterpriseId, recordId);
      if (linked && String((linked.payload as any)?.reviewStatus || "") !== "approved") {
        return res.status(409).json({ message: "Publicação/repost exige revisão aprovada (checklist PAE, CTA, link, arte única e pesquisa). Aprove em POST /api/marketing/ai/review-content." });
      }
    }
    const id = createBrowserJob(enterpriseId, Number(req.user?.id || 0), { network, action, targetHandle, targetUrl, text, recordId, source: "manual" });
    const row = sqlRows("SELECT * FROM aura_marketing_browser_jobs WHERE id=?", [id])[0];
    return res.status(201).json({ job: browserJobRow(row) });
  });

  app.post("/api/marketing/browser-jobs/:id/claim", async (req: any, res: Response) => {
    const enterpriseId = await tenantWrite(req, res); if (!enterpriseId) return;
    const id = Number(req.params.id);
    const row = sqlRows("SELECT * FROM aura_marketing_browser_jobs WHERE id=? AND enterprise_id=?", [id, enterpriseId])[0];
    if (!row) return res.status(404).json({ message: "Job não encontrado." });
    if (row[10] !== "queued" && row[10] !== "awaiting_login") return res.status(409).json({ message: `Job já está ${row[10]}.` });
    if (Number(row[11] || 0) > Date.now()) return res.status(409).json({ message: "Ainda não chegou a hora desta ação (ritmo humano). Aguarde a janela.", notBefore: iso(row[11]) });
    if (!isAllowedHour()) return res.status(409).json({ message: "Fora da janela de execução: ações de engajamento só entre 08:00 e 22:00 (Brasília). Nada na madrugada." });
    const activeLock = getPlatformLock(enterpriseId, row[3]);
    if (activeLock) return res.status(409).json({ message: `Trava ativa em ${row[3]} até ${new Date(activeLock.lockedUntil).toLocaleString("pt-BR")}: ${activeLock.reason}`, lockedUntil: new Date(activeLock.lockedUntil).toISOString() });
    if (row[4] === "follow" && dailyBrowserCount(enterpriseId, row[3], ["follow"]) >= DAILY_CAPS.followsPerNetwork) return res.status(429).json({ message: `Limite do pilar: ${DAILY_CAPS.followsPerNetwork} follows/dia em ${row[3]} já atingidos.` });
    if ((row[4] === "like" || row[4] === "comment") && dailyBrowserCount(enterpriseId, row[3], ["like", "comment"]) >= DAILY_CAPS.likesCommentsPerNetwork) return res.status(429).json({ message: `Limite do pilar: ${DAILY_CAPS.likesCommentsPerNetwork} curtidas/comentários/dia em ${row[3]} já atingidos.` });
    const busy = sqlRows("SELECT id FROM aura_marketing_browser_jobs WHERE enterprise_id=? AND network=? AND status='running' AND id<>? LIMIT 1", [enterpriseId, row[3], id]);
    if (busy.length) return res.status(409).json({ message: "Já há uma ação em execução nesta rede. Uma por vez, em ritmo humano." });
    const session = sqlRows("SELECT status FROM aura_marketing_browser_sessions WHERE enterprise_id=? AND network=?", [enterpriseId, row[3]])[0];
    if (session && String(session[0]) === "expired") {
      sqlRun("UPDATE aura_marketing_browser_jobs SET status='awaiting_login',updated_at=? WHERE id=?", [Date.now(), id]);
      emitMarketingEvent(enterpriseId, "marketing.browser.job.awaiting_login", `Ação em ${row[3]} aguardando login no navegador.`, { jobId: id, network: row[3] });
      return res.status(409).json({ message: "Sessão do navegador expirada nesta rede. Autentique uma vez no navegador para continuar.", status: "awaiting_login" });
    }
    sqlRun("UPDATE aura_marketing_browser_jobs SET status='running',executed_by=?,updated_at=? WHERE id=?", [String(req.body?.executedBy || "navegador conectado").slice(0, 120), Date.now(), id]);
    emitMarketingEvent(enterpriseId, "marketing.browser.job.started", `${row[4]} em ${row[3]} (${row[5] || row[6] || "alvo"}): execução iniciada no navegador.`, { jobId: id, network: row[3], action: row[4] });
    const updated = sqlRows("SELECT * FROM aura_marketing_browser_jobs WHERE id=?", [id])[0];
    return res.json({ job: browserJobRow(updated) });
  });

  app.post("/api/marketing/browser-jobs/:id/complete", async (req: any, res: Response) => {
    const enterpriseId = await tenantWrite(req, res); if (!enterpriseId) return;
    const id = Number(req.params.id);
    const row = sqlRows("SELECT * FROM aura_marketing_browser_jobs WHERE id=? AND enterprise_id=?", [id, enterpriseId])[0];
    if (!row) return res.status(404).json({ message: "Job não encontrado." });
    const b = req.body || {};
    const status = String(b.status || "done");
    if (!["done", "failed"].includes(status)) return res.status(400).json({ message: "status deve ser 'done' ou 'failed'." });
    const resultUrl = String(b.resultUrl || b.result_url || "").slice(0, 500);
    const error = String(b.error || "").slice(0, 1000);
    const executedBy = String(b.executedBy || row[14] || "navegador conectado").slice(0, 120);
    const now = Date.now();
    sqlRun(
      "UPDATE aura_marketing_browser_jobs SET status=?,result_url=?,error=?,executed_by=?,executed_at=?,updated_at=? WHERE id=?",
      [status, resultUrl, error, executedBy, now, now, id],
    );
    const summary = status === "done"
      ? `${row[4]} em ${row[3]} (${row[5] || row[6] || "alvo"}) executado no navegador por ${executedBy}.${resultUrl ? ` Prova: ${resultUrl}` : ""}`
      : `${row[4]} em ${row[3]} (${row[5] || row[6] || "alvo"}) falhou no navegador: ${error || "sem detalhes"}`;
    sqlRun(
      "INSERT INTO aura_marketing_agent_runs(enterprise_id,actor_user_id,agent,provider,model,prompt,response,usage,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
      [enterpriseId, Number(req.user?.id || 0), `Browser:${row[3]}`, "browser", String(row[4]), `${row[4]} ${row[5] || ""} ${row[6] || ""}`.trim().slice(0, 4000), summary.slice(0, 4000), JSON.stringify({ resultUrl: resultUrl || null }), now],
    );
    if (status === "done" && row[8]) {
      sqlRun("UPDATE aura_marketing_records SET status='completed',updated_at=? WHERE id=? AND enterprise_id=?", [now, row[8], enterpriseId]);
    }
    const tiktokReverted = b.tiktokReverted === true || (row[3] === "tiktok" && row[4] === "follow" && /revert/i.test(error || ""));
    if (tiktokReverted) {
      setPlatformLock(enterpriseId, "tiktok", 36, "Botão de seguir reverteu no TikTok (voltou a 'Seguir'). Parar follows por 24–48h e testar 1x no app.");
    }
    emitMarketingEvent(enterpriseId, status === "done" ? "marketing.browser.job.done" : "marketing.browser.job.failed", summary, { jobId: id, network: row[3], action: row[4], resultUrl: resultUrl || undefined });
    const updated = sqlRows("SELECT * FROM aura_marketing_browser_jobs WHERE id=?", [id])[0];
    return res.json({ job: browserJobRow(updated) });
  });

  app.post("/api/marketing/browser-jobs/:id/awaiting-login", async (req: any, res: Response) => {
    const enterpriseId = await tenantWrite(req, res); if (!enterpriseId) return;
    const id = Number(req.params.id);
    const row = sqlRows("SELECT * FROM aura_marketing_browser_jobs WHERE id=? AND enterprise_id=?", [id, enterpriseId])[0];
    if (!row) return res.status(404).json({ message: "Job não encontrado." });
    const now = Date.now();
    sqlRun("UPDATE aura_marketing_browser_jobs SET status='awaiting_login',error=?,updated_at=? WHERE id=?", [String(req.body?.error || "Sessão do navegador expirou ou pediu nova autenticação.").slice(0, 500), now, id]);
    sqlRun(
      "INSERT INTO aura_marketing_browser_sessions(enterprise_id,network,status,account_label,last_seen_at,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(enterprise_id,network) DO UPDATE SET status='expired',updated_at=excluded.updated_at",
      [enterpriseId, row[3], "", now, now],
    );
    emitMarketingEvent(enterpriseId, "marketing.browser.job.awaiting_login", `${row[4]} em ${row[3]}: aguardando login no navegador (sessão expirada).`, { jobId: id, network: row[3] });
    emitMarketingEvent(enterpriseId, "marketing.browser.session.expired", `Sessão do navegador expirou em ${row[3]}. Autentique uma vez no navegador para retomar.`, { network: row[3] });
    const updated = sqlRows("SELECT * FROM aura_marketing_browser_jobs WHERE id=?", [id])[0];
    return res.json({ job: browserJobRow(updated) });
  });
}
