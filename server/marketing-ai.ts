import { mcpResourceUrl } from "./cloud-run-url.js";
import type { Express, Response } from "express";
import { neonPool } from "./neon-db.js";
import { localSqlite, persistLocalSqlite } from "./db.js";
import { emitMarketingEvent, registerMarketingEventRoutes } from "./marketing-events.js";
import { verifyMcpAccessToken } from "./mcp-oauth.js";
import { getConnectedMuseUser, registerMarketingMuseUserRoutes } from "./marketing-muse-users.js";

type ProviderId = "huggingface" | "kilo" | "openai" | "gemini" | "openrouter" | "groq" | "cerebras" | "deepseek" | "mistral" | "nvidia" | "compatible" | "muse";
type ProviderConfig = {
  id: ProviderId; name: string; baseUrl: string; apiKey: string; model: string;
  configured: boolean; free: boolean; anonymousFree?: boolean; authHeader?: string; privacyWarning?: string;
};
const DEFAULTS = {
  huggingface: { baseUrl: "https://router.huggingface.co/v1", model: "openai/gpt-oss-120b:fastest" },
  kilo: { baseUrl: "https://ai-gateway.kilo.ai/api/v1", model: "kilo-auto/free" },
  openai: { baseUrl: "https://api.openai.com/v1", model: "gpt-4.1-mini" },
};
function env(name: string, fallback = ""): string { return String(process.env[name] || fallback).trim(); }
export function providerConfigs(): ProviderConfig[] {
  const hfKey = env("HF_TOKEN") || env("HUGGINGFACE_API_KEY");
  const kiloKey = env("KILO_API_KEY");
  const openaiKey = env("OPENAI_API_KEY");
  const geminiKey = env("GEMINI_API_KEY") || env("GOOGLE_API_KEY");
  const openrouterKey = env("OPENROUTER_API_KEY");
  const groqKey = env("GROQ_API_KEY");
  const cerebrasKey = env("CEREBRAS_API_KEY");
  const deepseekKey = env("DEEPSEEK_API_KEY");
  const mistralKey = env("MISTRAL_API_KEY");
  const nvidiaKey = env("NVIDIA_API_KEY");
  const compatibleUrl = env("AURA_AI_COMPAT_BASE_URL").replace(/\/$/, "");
  const compatibleKey = env("AURA_AI_COMPAT_API_KEY");
  const kiloAnonymous = !kiloKey;
  const museBaseUrl = (env("MUSE_BASE_URL") || env("AURA_MUSE_BASE_URL")).replace(/\/$/, "");
  const museKey = env("MUSE_API_KEY");
  return [
    { id: "muse", name: "Muse Meta AI", baseUrl: museBaseUrl, apiKey: museKey, model: env("MUSE_MODEL", "muse-spark-1.3"), configured: Boolean(museBaseUrl && museKey), free: false, privacyWarning: "A Muse é a IA pessoal do usuário. A conexão usa o endpoint compatível configurado no servidor (MUSE_BASE_URL + MUSE_API_KEY); nenhuma chave é exibida ou armazenada na tela." },
    { id: "kilo", name: "Kilo AI Gateway", baseUrl: env("KILO_BASE_URL", DEFAULTS.kilo.baseUrl).replace(/\/$/, ""), apiKey: kiloKey, model: env("KILO_MODEL", DEFAULTS.kilo.model), configured: Boolean(kiloKey), free: kiloAnonymous, anonymousFree: kiloAnonymous, privacyWarning: kiloAnonymous ? "O Kilo Auto Free não exige chave nem créditos, mas o provedor informa que prompts podem ser registrados e usados para melhoria. Não envie dados pessoais, dados de clientes ou informações comerciais confidenciais." : undefined },
    { id: "huggingface", name: "Hugging Face Inference Providers", baseUrl: env("HF_BASE_URL", DEFAULTS.huggingface.baseUrl).replace(/\/$/, ""), apiKey: hfKey, model: env("HF_MODEL", DEFAULTS.huggingface.model), configured: Boolean(hfKey), free: false },
    { id: "openrouter", name: "OpenRouter", baseUrl: env("OPENROUTER_BASE_URL", "https://openrouter.ai/api/v1").replace(/\/$/, ""), apiKey: openrouterKey, model: env("OPENROUTER_MODEL", "openrouter/free"), configured: Boolean(openrouterKey), free: false },
    { id: "groq", name: "Groq", baseUrl: env("GROQ_BASE_URL", "https://api.groq.com/openai/v1").replace(/\/$/, ""), apiKey: groqKey, model: env("GROQ_MODEL", "openai/gpt-oss-120b"), configured: Boolean(groqKey), free: false },
    { id: "gemini", name: "Google Gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", apiKey: geminiKey, model: env("GEMINI_MODEL", "gemini-2.5-flash"), configured: Boolean(geminiKey), free: false, authHeader: "x-goog-api-key" },
    { id: "openai", name: "OpenAI", baseUrl: env("OPENAI_BASE_URL", DEFAULTS.openai.baseUrl).replace(/\/$/, ""), apiKey: openaiKey, model: env("OPENAI_MODEL", DEFAULTS.openai.model), configured: Boolean(openaiKey), free: false },
    { id: "cerebras", name: "Cerebras Inference", baseUrl: env("CEREBRAS_BASE_URL", "https://api.cerebras.ai/v1").replace(/\/$/, ""), apiKey: cerebrasKey, model: env("CEREBRAS_MODEL", "gpt-oss-120b"), configured: Boolean(cerebrasKey), free: false },
    { id: "deepseek", name: "DeepSeek", baseUrl: env("DEEPSEEK_BASE_URL", "https://api.deepseek.com").replace(/\/$/, ""), apiKey: deepseekKey, model: env("DEEPSEEK_MODEL", "deepseek-flash"), configured: Boolean(deepseekKey), free: false },
    { id: "mistral", name: "Mistral AI", baseUrl: env("MISTRAL_BASE_URL", "https://api.mistral.ai/v1").replace(/\/$/, ""), apiKey: mistralKey, model: env("MISTRAL_MODEL", "mistral-small-latest"), configured: Boolean(mistralKey), free: false },
    { id: "nvidia", name: "NVIDIA NIM", baseUrl: env("NVIDIA_BASE_URL", "https://integrate.api.nvidia.com/v1").replace(/\/$/, ""), apiKey: nvidiaKey, model: env("NVIDIA_MODEL", "meta/llama-3.3-70b-instruct"), configured: Boolean(nvidiaKey), free: false, privacyWarning: "Endpoints NVIDIA gratuitos de avaliação podem ter retenção de prompts conforme os termos do serviço. Não envie dados confidenciais." },
    { id: "compatible", name: env("AURA_AI_COMPAT_NAME", "API OpenAI-compatible personalizada"), baseUrl: compatibleUrl, apiKey: compatibleKey, model: env("AURA_AI_COMPAT_MODEL"), configured: Boolean(compatibleUrl && compatibleKey), free: false },
  ];
}
export function confidentialApproved(provider: ProviderConfig, model = provider.model): boolean {
  const approvedProviders = new Set(env("AURA_AI_CONFIDENTIAL_PROVIDERS").split(",").map(v => v.trim().toLowerCase()).filter(Boolean));
  if (provider.id === "kilo") {
    const approvedModels = new Set(env("KILO_CONFIDENTIAL_ALLOWED_MODELS").split(",").map(v => v.trim()).filter(Boolean));
    return Boolean(provider.apiKey && !provider.anonymousFree && env("KILO_CONFIDENTIAL_NO_RETENTION_ATTESTED").toLowerCase() === "true" && approvedModels.has(model));
  }
  return approvedProviders.has(provider.id);
}
function safeProvider(provider: ProviderConfig) {
  return { id: provider.id, name: provider.name, configured: provider.configured, free: provider.free, anonymousFree: Boolean(provider.anonymousFree), baseUrl: provider.baseUrl, defaultModel: provider.model, confidentialEligible: confidentialApproved(provider), privacyWarning: provider.privacyWarning || null };
}
type DataRisk = "public" | "internal" | "confidential";
export function classifyDataRisk(value: string): DataRisk {
  const t = value.toLowerCase();
  const confidential = [
    /\b(cpf|cnpj|rg|passaporte|data de nascimento|endereço residencial|telefone pessoal|e-?mail pessoal|senha|password|token|api[_ -]?key|secret|chave privada|private key|dados bancários|conta bancária|cartão de crédito|número do cartão|cvv|pix|dados de clientes|lista de clientes|leads identificados|confidencial|sigiloso|não divulgar|salário|folha de pagamento|faturamento|receita|lucro|margem|custo|despesa|fluxo de caixa|saldo|contas a pagar|contas a receber|contrato confidencial)\b/i,
    /\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b|\b\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}\b/i,
    /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i,
    /(?:\+?55\s?)?(?:\(?\d{2}\)?\s?)?9?\d{4}[-.\s]?\d{4}\b/,
    /\b(?:sk-[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,})\b/i,
    /\b(?:rua|avenida|av\.|travessa|alameda|rodovia)\s+[a-z0-9 .'-]{3,}(?:,\s*\d{1,5})?/i,
  ];
  if (confidential.some(pattern => pattern.test(value))) return "confidential";
  if (/\b(interno|estratégia interna|planejamento interno|não público|rascunho interno|uso interno)\b/i.test(t)) return "internal";
  return "public";
}
export function redactSensitiveIdentifiers(value: string): string {
  return value
    .replace(/\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/g, "[CPF REDIGIDO]")
    .replace(/\b\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}\b/g, "[CNPJ REDIGIDO]")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[EMAIL REDIGIDO]")
    .replace(/(?:\+?55\s?)?(?:\(?\d{2}\)?\s?)?9?\d{4}[-.\s]?\d{4}\b/g, "[TELEFONE REDIGIDO]")
    .replace(/\b(?:sk-[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,})\b/gi, "[CREDENCIAL REDIGIDA]");
}

export function agentInstructions(agent: string): string {
  const instructions: Record<string, string> = {
    "Market Research": "Pesquise e avalie mercados, nichos, demanda, tamanho de oportunidade, sinais e fontes verificáveis.",
    "Trend Hunter": "Identifique tendências emergentes, separe evidências de especulação e informe sinais de aceleração.",
    "Competitor Analyst": "Analise concorrentes, posicionamento, ofertas, preços, canais, diferenciais e vulnerabilidades.",
    "Opportunity Scorer": "Pontue oportunidades por demanda, margem, concorrência, custo, risco e facilidade de execução.",
    "Product Hunter": "Avalie produtos, fornecedores, diferenciação, custos, preço e potencial comercial.",
    "Profit Analyst": "Calcule custos, margem bruta, margem líquida, CAC, ROI e cenários financeiros quando houver dados.",
    "Brand Manager": "Atue como gestor de marca: posicionamento, proposta de valor, identidade e consistência.",
    "Creative Director": "Crie estratégias criativas, conceitos, roteiros, copies e campanhas orientadas ao público.",
    "Social Media Manager": "Planeje calendário editorial, conteúdo por canal, formatos, distribuição e métricas.",
    "Audience Researcher": "Segmente públicos, personas, dores, interesses, intenção de compra e jornada.",
    "Community Manager": "Prepare respostas úteis, moderação, relacionamento e fluxos de atendimento.",
    "Lead Hunter": "Defina critérios de prospecção, qualificação, ICP e cadências respeitosas.",
    "Conversion Analyst": "Analise funil, conversão, retenção, CAC, LTV e oportunidades de otimização.",
    "Financial Analyst": "Consolide receitas, despesas, margem, fluxo de caixa e cenários."
  };
  return instructions[agent] || "Você é um agente especialista de marketing e inteligência comercial da Aura System.";
}

function extractMessage(payload: any): string {
  const choice = payload?.choices?.[0]?.message;
  if (typeof choice?.content === "string") return choice.content;
  if (Array.isArray(choice?.content)) return choice.content.map((part: any) => part?.text || "").join("\n");
  return "";
}

async function listModels(provider: ProviderConfig): Promise<any[]> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (provider.apiKey) headers[provider.authHeader || "Authorization"] = provider.authHeader ? provider.apiKey : `Bearer ${provider.apiKey}`;
  const response = await fetch(`${provider.baseUrl}/models`, { headers, signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw new Error(`Catálogo ${provider.name}: HTTP ${response.status}`);
  const data: any = await response.json();
  return Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
}

export async function complete(provider: ProviderConfig, messages: any[], model?: string): Promise<{ text: string; model: string; usage: any }> {
  const selectedModel = String(model || provider.model || "").trim();
  if (!selectedModel) throw new Error(`Modelo não definido para ${provider.name}.`);
  if (!provider.apiKey && !(provider.id === "kilo" && (selectedModel === "kilo-auto/free" || selectedModel === "openrouter/free" || selectedModel.endsWith(":free")))) throw new Error("Acesso sem chave permitido somente a modelos gratuitos do Kilo. Configure uma credencial para usar modelos pagos.");
  const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json" };
  if (provider.apiKey) headers[provider.authHeader || "Authorization"] = provider.authHeader ? provider.apiKey : `Bearer ${provider.apiKey}`;
  const response = await fetch(`${provider.baseUrl}/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify({ model: selectedModel, messages, temperature: 0.5, max_tokens: 1400 }),
    signal: AbortSignal.timeout(60000),
  });
  const raw = await response.text();
  let payload: any;
  try { payload = raw ? JSON.parse(raw) : {}; } catch { payload = { error: raw.slice(0, 1000) }; }
  if (!response.ok) throw new Error(`${provider.name} respondeu HTTP ${response.status}: ${String(payload?.error?.message || payload?.message || raw).slice(0, 500)}`);
  const text = extractMessage(payload);
  if (!text) throw new Error(`${provider.name} retornou uma resposta vazia.`);
  return { text, model: String(payload?.model || selectedModel), usage: payload?.usage || null };
}

export function providerOrder(configs: ProviderConfig[], agent = ""): ProviderConfig[] {
  const research = ["gemini", "openrouter", "groq", "cerebras", "huggingface", "deepseek", "mistral", "openai", "nvidia", "compatible", "kilo"];
  const analysis = ["openai", "gemini", "deepseek", "groq", "cerebras", "openrouter", "huggingface", "mistral", "nvidia", "compatible", "kilo"];
  const creative = ["gemini", "openai", "mistral", "openrouter", "groq", "cerebras", "huggingface", "deepseek", "nvidia", "compatible", "kilo"];
  const group = ["Profit Analyst", "Financial Analyst", "Opportunity Scorer", "Conversion Analyst"].includes(agent)
    ? analysis
    : ["Brand Manager", "Creative Director", "Social Media Manager", "Community Manager"].includes(agent)
      ? creative
      : research;
  const configuredOrder = env("MARKETING_AI_PROVIDER_ORDER").split(",").map((item) => item.trim().toLowerCase()).filter(Boolean);
  const requested = [...configuredOrder, ...group].filter((id, index, all) => all.indexOf(id) === index);
  const ordered = requested.map((id) => configs.find((provider) => provider.id === id)).filter((provider): provider is ProviderConfig => Boolean(provider && (provider.configured || (provider.id === "kilo" && provider.anonymousFree))));
  const expanded = ordered.flatMap((provider) => {
    if (provider.id !== "kilo" || !provider.anonymousFree || !agent) return [provider];
    const preferredModel = ["Profit Analyst", "Financial Analyst", "Opportunity Scorer", "Conversion Analyst"].includes(agent)
      ? "nvidia/nemotron-3-ultra-550b-a55b:free"
      : ["Brand Manager", "Creative Director", "Social Media Manager", "Community Manager"].includes(agent)
        ? "baidu/ernie-5.5-flash-preview:free"
        : "nvidia/nemotron-3-ultra-550b-a55b:free";
    return [{ ...provider, model: preferredModel }, { ...provider, model: "kilo-auto/free" }];
  });
  // A Muse é a IA do usuário: quando configurada, lidera o roteamento.
  const museFirst = expanded.filter((provider) => provider.id === "muse");
  return [...museFirst, ...expanded.filter((provider) => provider.id !== "muse")];
}

let agentSchemaPromise: Promise<void> | null = null;
async function ensureAgentSchema() {
  if (!neonPool) throw new Error("MARKETING_DATABASE_UNAVAILABLE");
  if (!agentSchemaPromise) {
    agentSchemaPromise = (async () => {
      await neonPool.query(`CREATE TABLE IF NOT EXISTS aura_marketing_agent_runs (
        id BIGSERIAL PRIMARY KEY, enterprise_id INTEGER NOT NULL, actor_user_id INTEGER NOT NULL,
        agent VARCHAR(80) NOT NULL, provider VARCHAR(40) NOT NULL, model VARCHAR(180) NOT NULL,
        prompt TEXT NOT NULL, response TEXT NOT NULL, usage JSONB, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
      await neonPool.query("CREATE INDEX IF NOT EXISTS aura_marketing_agent_runs_tenant_created_idx ON aura_marketing_agent_runs (enterprise_id, created_at DESC)");
      await neonPool.query(`CREATE TABLE IF NOT EXISTS aura_marketing_agent_memory (
        id BIGSERIAL PRIMARY KEY, enterprise_id INTEGER NOT NULL, agent VARCHAR(80) NOT NULL,
        memory_key VARCHAR(120) NOT NULL, memory_value TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (enterprise_id, agent, memory_key)
      )`);
    })().catch((error) => { agentSchemaPromise = null; throw error; });
  }
  await agentSchemaPromise;
}

/* ------------------------- ponte Muse Meta AI ------------------------- */
// A Muse não tem API pública documentada pela Meta usada aqui: a ponte aceita
// (a) um endpoint OpenAI-compatible configurado no servidor via MUSE_BASE_URL
// + MUSE_API_KEY (modo "compat") ou (b) a Muse operando a Aura pelo MCP /mcp
// com OAuth (modo "mcp"). Sem baseUrl+chave, o provedor aparece como "bridge"
// (não configurado) e nunca como conectado. Nenhuma chave passa pelo front.

export type MuseMode = "mcp" | "compat";
export type MuseSettings = { mode: MuseMode; baseUrl: string; model: string };

const MUSE_INSTRUCTIONS = [
  "1. Conecte a Muse ao MCP da Aura: autorize a Aura em /mcp com OAuth (escopos aura.read para leitura e aura.execute para ações).",
  "2. Escolha o modo: MCP (a Muse opera a Aura pelas tools do MCP) ou endpoint compatível (configure MUSE_BASE_URL e MUSE_API_KEY como variáveis de ambiente no Google Cloud (Secret Manager do Cloud Run) — nunca cole a chave nesta tela).",
  "3. Salve a preferência abaixo e clique em Testar conexão.",
];

const museSettingsMemory = new Map<number, MuseSettings>();

function ensureMuseSqliteTables() {
  try {
    localSqlite.exec(`CREATE TABLE IF NOT EXISTS aura_marketing_muse_settings(
      enterprise_id INTEGER PRIMARY KEY, mode TEXT NOT NULL DEFAULT 'mcp',
      base_url TEXT NOT NULL DEFAULT '', model TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS aura_marketing_muse_tasks(
      id INTEGER PRIMARY KEY AUTOINCREMENT, enterprise_id INTEGER NOT NULL,
      actor_user_id INTEGER NOT NULL, agent TEXT NOT NULL, message TEXT NOT NULL,
      context TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'queued',
      result TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS aura_marketing_muse_tasks_tenant_idx ON aura_marketing_muse_tasks(enterprise_id, status, created_at);`);
  } catch (error: any) {
    console.error("[MARKETING MUSE] tabelas SQLite indisponíveis:", error?.message || error);
  }
}

let museSchemaPromise: Promise<void> | null = null;
async function ensureMuseSchema() {
  if (!neonPool) return;
  if (!museSchemaPromise) {
    museSchemaPromise = (async () => {
      await neonPool.query(`CREATE TABLE IF NOT EXISTS aura_marketing_muse_settings(
        enterprise_id INTEGER PRIMARY KEY, mode VARCHAR(20) NOT NULL DEFAULT 'mcp',
        base_url TEXT NOT NULL DEFAULT '', model VARCHAR(120) NOT NULL DEFAULT '',
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
      await neonPool.query(`CREATE TABLE IF NOT EXISTS aura_marketing_muse_tasks(
        id BIGSERIAL PRIMARY KEY, enterprise_id INTEGER NOT NULL, actor_user_id INTEGER NOT NULL,
        agent VARCHAR(80) NOT NULL, message TEXT NOT NULL, context TEXT NOT NULL DEFAULT '',
        status VARCHAR(20) NOT NULL DEFAULT 'queued', result TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    })().catch((error) => { museSchemaPromise = null; throw error; });
  }
  await museSchemaPromise;
}

export function getMuseStatus(enterpriseId?: number): {
  id: "muse"; name: string; configured: boolean; bridgeMode: boolean;
  baseUrl: string | null; model: string; mode: MuseMode; hasBridgeToken: boolean;
  instructions: string[]; userConnected: boolean; mcpConnected: boolean;
} {
  const configs = providerConfigs();
  const muse = configs.find((p) => p.id === "muse")!;
  const saved = enterpriseId ? museSettingsMemory.get(enterpriseId) : undefined;
  // Correção do teste ao vivo (11/12/2026): um usuário Muse conectado via
  // MCP já é uma Muse conectada — a IA opera a Aura pelo cliente MCP. Antes,
  // "configured" só refletia o endpoint compatível por env (MUSE_BASE_URL +
  // MUSE_API_KEY), então com o usuário Orquideas conectado o card ficava
  // "Bridge — pendente" e o teste sempre devolvia 503. "configured" agora é
  // verdadeiro quando há endpoint compatível OU usuário conectado via MCP.
  // Sem nenhum dos dois, continua "bridge" (não configurado) — nada é
  // inventado como conectado.
  const user = enterpriseId ? getConnectedMuseUser(enterpriseId) : null;
  const mcpConnected = Boolean(user && user.mode === "mcp");
  const configured = muse.configured || mcpConnected;
  return {
    id: "muse",
    name: "Muse Meta AI",
    configured,
    bridgeMode: !configured,
    baseUrl: muse.baseUrl || saved?.baseUrl || null,
    model: saved?.model || muse.model,
    mode: saved?.mode || "mcp",
    hasBridgeToken: Boolean(env("MUSE_BRIDGE_TOKEN")),
    instructions: MUSE_INSTRUCTIONS,
    userConnected: Boolean(user),
    mcpConnected,
  };
}

function readMuseSettings(enterpriseId: number): MuseSettings {
  const cached = museSettingsMemory.get(enterpriseId);
  if (cached) return cached;
  ensureMuseSqliteTables();
  try {
    const row = localSqlite.exec(
      "SELECT mode,base_url,model FROM aura_marketing_muse_settings WHERE enterprise_id=? LIMIT 1",
      [enterpriseId],
    )[0]?.values?.[0];
    if (row) {
      const settings: MuseSettings = {
        mode: row[0] === "compat" ? "compat" : "mcp",
        baseUrl: String(row[1] || ""),
        model: String(row[2] || "muse-spark-1.3"),
      };
      museSettingsMemory.set(enterpriseId, settings);
      return settings;
    }
  } catch { /* segue com o padrão */ }
  return { mode: "mcp", baseUrl: "", model: "muse-spark-1.3" };
}

async function saveMuseSettings(enterpriseId: number, settings: MuseSettings): Promise<void> {
  museSettingsMemory.set(enterpriseId, settings);
  ensureMuseSqliteTables();
  const now = Date.now();
  try {
    localSqlite.run(
      "INSERT INTO aura_marketing_muse_settings(enterprise_id,mode,base_url,model,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(enterprise_id) DO UPDATE SET mode=excluded.mode,base_url=excluded.base_url,model=excluded.model,updated_at=excluded.updated_at",
      [enterpriseId, settings.mode, settings.baseUrl, settings.model, now],
    );
    persistLocalSqlite();
  } catch (error: any) {
    console.error("[MARKETING MUSE] salvar preferência no SQLite falhou:", error?.message || error);
  }
  try {
    await ensureMuseSchema();
    if (neonPool) {
      await neonPool.query(
        "INSERT INTO aura_marketing_muse_settings(enterprise_id,mode,base_url,model) VALUES($1,$2,$3,$4) ON CONFLICT(enterprise_id) DO UPDATE SET mode=EXCLUDED.mode,base_url=EXCLUDED.base_url,model=EXCLUDED.model,updated_at=NOW()",
        [enterpriseId, settings.mode, settings.baseUrl, settings.model],
      );
    }
  } catch (error: any) {
    console.error("[MARKETING MUSE] espelho Neon da preferência ignorado:", error?.message || error);
  }
}

export function registerMarketingAIRoutes(
  app: Express,
  isAuthenticated: (req: any, res: any, next: any) => any,
  marketingTenant: (req: any, res: any) => number | null,
) {
  app.get("/api/marketing/ai/runs", isAuthenticated, async (req: any, res: Response) => {
    const enterpriseId = marketingTenant(req, res); if (!enterpriseId) return;
    try {
      await ensureAgentSchema();
      const agent = String(req.query.agent || "").trim().slice(0, 80);
      const limit = Math.min(Math.max(Number(req.query.limit || 20), 1), 50);
      const result = await neonPool!.query(
        "SELECT id,agent,provider,model,prompt,response,usage,created_at AS \"createdAt\" FROM aura_marketing_agent_runs WHERE enterprise_id=$1" + (agent ? " AND agent=$2" : "") + " ORDER BY created_at DESC LIMIT " + limit,
        agent ? [enterpriseId, agent] : [enterpriseId],
      );
      return res.json({ runs: result.rows });
    } catch (error: any) {
      console.error("[MARKETING AI] run history unavailable:", error?.message || error);
      return res.status(503).json({ message: "Histórico dos agentes temporariamente indisponível." });
    }
  });

  app.get("/api/marketing/ai/memory", isAuthenticated, async (req: any, res: Response) => {
    const enterpriseId = marketingTenant(req, res); if (!enterpriseId) return;
    try {
      await ensureAgentSchema();
      const agent = String(req.query.agent || "").trim().slice(0, 80);
      const result = await neonPool!.query(
        "SELECT agent,memory_key AS \"key\",memory_value AS value,updated_at AS \"updatedAt\" FROM aura_marketing_agent_memory WHERE enterprise_id=$1" + (agent ? " AND agent IN ($2,'*')" : "") + " ORDER BY updated_at DESC LIMIT 100",
        agent ? [enterpriseId, agent] : [enterpriseId],
      );
      return res.json({ memory: result.rows });
    } catch (error: any) {
      console.error("[MARKETING AI] memory unavailable:", error?.message || error);
      return res.status(503).json({ message: "Memória dos agentes temporariamente indisponível." });
    }
  });

  app.post("/api/marketing/ai/memory", isAuthenticated, async (req: any, res: Response) => {
    const enterpriseId = marketingTenant(req, res); if (!enterpriseId) return;
    const agent = String(req.body?.agent || "*").trim().slice(0, 80) || "*";
    const key = String(req.body?.key || "").trim().slice(0, 120);
    const value = String(req.body?.value || "").trim();
    if (!key || !value || value.length > 4000) return res.status(400).json({ message: "Informe uma chave e um valor de até 4.000 caracteres." });
    try {
      await ensureAgentSchema();
      const result = await neonPool!.query(
        "INSERT INTO aura_marketing_agent_memory (enterprise_id,agent,memory_key,memory_value) VALUES ($1,$2,$3,$4) ON CONFLICT (enterprise_id,agent,memory_key) DO UPDATE SET memory_value=EXCLUDED.memory_value,updated_at=NOW() RETURNING agent,memory_key AS \"key\",memory_value AS value,updated_at AS \"updatedAt\"",
        [enterpriseId, agent, key, value],
      );
      return res.status(200).json({ memory: result.rows[0] });
    } catch (error: any) {
      console.error("[MARKETING AI] memory save failed:", error?.message || error);
      return res.status(503).json({ message: "Não foi possível salvar a memória do agente." });
    }
  });

  app.get("/api/marketing/ai/privacy", isAuthenticated, (req: any, res: Response) => {
    if (!marketingTenant(req, res)) return;
    const providers = providerConfigs();
    return res.json({
      classification: ["public", "internal", "confidential"],
      defaultPolicy: "confidential-block-unless-provider-explicitly-approved",
      kiloConfidential: { enabled: providers.some(p => p.id === "kilo" && confidentialApproved(p)), requiresPaidCredential: true, requiresNoRetentionAttestation: true, requiresExplicitModelAllowlist: true, anonymousFreeAllowedForConfidential: false },
      providers: providers.map(p => ({ id: p.id, configured: p.configured || Boolean(p.anonymousFree), confidentialEligible: confidentialApproved(p) })),
    });
  });

  app.get("/api/marketing/ai/providers", isAuthenticated, (req: any, res: any) => {
    if (!marketingTenant(req, res)) return;
    const providers = providerConfigs();
    res.json({ providers: providers.map(safeProvider), defaultOrder: providerOrder(providers).map((provider) => provider.id), multiProvider: true });
  });

  app.get("/api/marketing/ai/models", isAuthenticated, async (req: any, res: Response) => {
    if (!marketingTenant(req, res)) return;
    const id = String(req.query.provider || "");
    const provider = providerConfigs().find((item) => item.id === id && (item.configured || item.id === "kilo"));
    if (!provider) return res.status(400).json({ message: "Provedor indisponível ou não configurado." });
    try {
      const models = await listModels(provider);
      const normalized = models.map((item: any) => ({
        id: String(item?.id || item?.model || ""),
        name: String(item?.name || item?.id || item?.model || ""),
        free: typeof item?.isFree === "boolean" ? item.isFree : (String(item?.id || "").endsWith(":free") || (String(item?.pricing?.prompt ?? "") === "0" && String(item?.pricing?.completion ?? "") === "0")),
        contextLength: item?.context_length || item?.contextLength || item?.top_provider?.context_length || null,
        privacyWarning: item?.mayTrainOnYourPrompts === true ? "O provedor pode registrar ou usar prompts para melhoria." : null,
        chatCompatible: !Array.isArray(item?.architecture?.output_modalities) || (item.architecture.output_modalities.includes("text") && !item.architecture.output_modalities.includes("audio") && !item.architecture.output_modalities.includes("video")),
      })).filter((item: any) => item.id && item.chatCompatible && (!(provider.id === "kilo" && provider.anonymousFree) || item.free)).slice(0, 200);
      res.json({ provider: provider.id, models: normalized });
    } catch (error: any) {
      res.status(502).json({ message: error?.message || "Não foi possível consultar o catálogo do provedor." });
    }
  });

  app.post("/api/marketing/ai/test", isAuthenticated, async (req: any, res: Response) => {
    if (!marketingTenant(req, res)) return;
    const configs = providerConfigs();
    const requested = String(req.body?.provider || "auto");
    const candidates = requested === "auto" ? providerOrder(configs, String(req.body?.agent || "")) : configs.filter((item) => item.id === requested && (item.configured || (item.id === "kilo" && item.anonymousFree)));
    if (!candidates.length) return res.status(503).json({ message: "Nenhum provedor de IA está disponível para teste." });
    const messages = [
      { role: "system", content: "Responda em português brasileiro. Você está verificando conectividade. Responda apenas: CONEXÃO IA OK." },
      { role: "user", content: "Confirme que recebeu esta solicitação." },
    ];
    const failures: string[] = [];
    for (const provider of candidates) {
      try {
        const result = await complete(provider, messages, req.body?.model);
        return res.json({ ok: true, provider: provider.id, providerName: provider.name, model: result.model, response: result.text, usage: result.usage });
      } catch (error: any) { failures.push(`${provider.name}: ${error?.message || String(error)}`); }
    }
    res.status(502).json({ ok: false, failures });
  });

  app.post("/api/marketing/ai/chat", isAuthenticated, async (req: any, res: Response) => {
    const enterpriseId = marketingTenant(req, res); if (!enterpriseId) return;
    const message = String(req.body?.message || "").trim();
    if (!message || message.length > 12000) return res.status(400).json({ message: "Informe uma mensagem de até 12.000 caracteres." });
    const agent = String(req.body?.agent || "Market Research").slice(0, 80);
    const requested = String(req.body?.provider || "auto");
    const configs = providerConfigs();
    let candidates = requested === "auto" ? providerOrder(configs, agent) : configs.filter((item) => item.id === requested && (item.configured || (item.id === "kilo" && item.anonymousFree)));
    if (!candidates.length) return res.status(503).json({ message: "Nenhum provedor de IA está disponível. Configure um provedor no Google Cloud (Secret Manager do Cloud Run) ou use o Kilo gratuito." });
    const history = Array.isArray(req.body?.history) ? req.body.history.slice(-12).filter((item: any) => ["user", "assistant"].includes(item?.role) && typeof item?.content === "string").map((item: any) => ({ role: item.role, content: item.content.slice(0, 12000) })) : [];
    let memoryContext = "";
    try {
      await ensureAgentSchema();
      const memory = await neonPool!.query(
        "SELECT memory_key,memory_value FROM aura_marketing_agent_memory WHERE enterprise_id=$1 AND agent IN ($2,'*') ORDER BY updated_at DESC LIMIT 30",
        [enterpriseId, agent],
      );
      if (memory.rows.length) memoryContext = "\n\nMEMÓRIA OPERACIONAL DA EMPRESA:\n" + memory.rows.map((row: any) => "- " + row.memory_key + ": " + row.memory_value).join("\n");
    } catch (error: any) {
      console.error("[MARKETING AI] memory read failed:", error?.message || error);
    }
    const risk = classifyDataRisk([message, ...history.map((item: any) => item.content), memoryContext].join("\n"));
    if (risk !== "public") {
      // Kilo may handle the workflow, but never receives the confidential request,
      // conversation history, tenant memory, identifiers, or user-supplied payload.
      // Other providers still require explicit confidential approval.
      candidates = candidates.filter((provider) => provider.id === "kilo" || confidentialApproved(provider, String(req.body?.model || provider.model).trim()));
      if (!candidates.length) return res.status(409).json({ ok: false, blocked: true, risk, message: "Nenhum provedor autorizado para esta solicitação. O Kilo pode executar apenas o fluxo genérico sem receber o conteúdo confidencial." });
    }
    const messages = [
      { role: "system", content: `Você é ${agent}, agente especializado da Central de Marketing IA da Aura System. ${agentInstructions(agent)}${memoryContext}\n\nTrabalhe com rigor factual. Não invente pesquisas, fontes, dados, preços ou ações externas. Quando não tiver acesso a dados ao vivo, declare isso e proponha como verificar. Não execute follow/unfollow, publicação, comentários ou mensagens sem integração oficial, permissão e confirmação aplicáveis. Responda em português brasileiro, com plano prático e próximos passos.` },
      ...history,
      { role: "user", content: message },
    ];
    const failures: string[] = [];
    for (const provider of candidates) {
      try {
        const outboundMessages = provider.id === "kilo"
          ? risk === "public"
            ? messages.map((item: any) => ({ ...item, content: redactSensitiveIdentifiers(String(item.content || "")) }))
            : [
                { role: "system", content: "Você é um executor de procedimentos genéricos. A solicitação original contém informações protegidas que não foram compartilhadas com você. Não tente inferir, solicitar, reconstruir ou inventar esses dados. Forneça somente um procedimento, checklist ou estrutura de trabalho genérica para o tipo de agente informado." },
                { role: "user", content: `Prepare um procedimento genérico e seguro para o agente "${agent}". Contexto: existe uma tarefa empresarial protegida, mas você não recebeu nem receberá seu conteúdo, registros, valores, documentos, histórico ou identificadores. Entregue apenas etapas operacionais genéricas que possam ser executadas localmente pelo Aura System.` },
              ]
          : messages;
        const result = await complete(provider, outboundMessages, req.body?.model);
        try {
          await ensureAgentSchema();
          await neonPool!.query(
            "INSERT INTO aura_marketing_agent_runs (enterprise_id,actor_user_id,agent,provider,model,prompt,response,usage) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)",
            [enterpriseId, Number(req.user?.id), agent, provider.id, result.model, provider.id === "kilo" && risk !== "public" ? "[CONTEÚDO PROTEGIDO — NÃO ENVIADO AO KILO]" : redactSensitiveIdentifiers(message), result.text, JSON.stringify(result.usage || {})],
          );
        } catch (persistError: any) {
          console.error("[MARKETING AI] run persistence failed:", persistError?.message || persistError);
        }
        return res.json({ ok: true, provider: provider.id, providerName: provider.name, model: result.model, message: result.text, usage: result.usage, agent, enterpriseId });
      } catch (error: any) { failures.push(`${provider.name}: ${error?.message || String(error)}`); }
    }
    res.status(502).json({ ok: false, failures });
  });

  /* ---- Ponte Muse Meta AI (sempre autenticada + tenant) ---- */
  app.get("/api/marketing/ai/muse/status", isAuthenticated, (req: any, res: Response) => {
    const enterpriseId = marketingTenant(req, res); if (!enterpriseId) return;
    const settings = readMuseSettings(enterpriseId);
    const status = getMuseStatus(enterpriseId);
    // Login por usuário (marketing-muse-users.ts): quem é o usuário Muse
    // conectado agora — sem ele, o status é "sem usuário Muse conectado" e
    // as ações de IA ficam em ponte/aguardando, nunca como executadas.
    const user = getConnectedMuseUser(enterpriseId);
    return res.json({ muse: { ...status, mode: settings.mode, baseUrl: status.baseUrl || settings.baseUrl || null, user: user || null, connected: Boolean(user) } });
  });

  app.post("/api/marketing/ai/muse/connect", isAuthenticated, async (req: any, res: Response) => {
    const enterpriseId = marketingTenant(req, res); if (!enterpriseId) return;
    const mode = String(req.body?.mode || "");
    const baseUrl = String(req.body?.baseUrl || "").trim().replace(/\/$/, "");
    const model = String(req.body?.model || "").trim().slice(0, 120);
    if (mode !== "mcp" && mode !== "compat") return res.status(400).json({ message: "mode deve ser 'mcp' ou 'compat'." });
    if (baseUrl && !/^https?:\/\//.test(baseUrl)) return res.status(400).json({ message: "baseUrl deve começar com http:// ou https://." });
    if (req.body?.apiKey !== undefined || req.body?.token !== undefined) {
      return res.status(400).json({ message: "Chaves nunca são enviadas por esta tela. Configure MUSE_API_KEY como variável de ambiente no Google Cloud (Secret Manager do Cloud Run)." });
    }
    const settings: MuseSettings = { mode: mode as MuseMode, baseUrl, model: model || "muse-spark-1.3" };
    await saveMuseSettings(enterpriseId, settings);
    const status = getMuseStatus(enterpriseId);
    emitMarketingEvent(enterpriseId, status.configured ? "marketing.muse.connected" : "marketing.integration.status",
      status.configured
        ? `Muse Meta AI conectada (modo ${mode}).`
        : `Preferência Muse salva (modo ${mode}). Aguardando MUSE_BASE_URL e MUSE_API_KEY no Google Cloud (Secret Manager do Cloud Run) para ativar o endpoint compatível — ou use o MCP /mcp.`,
      { mode, configured: status.configured });
    return res.json({
      ok: true, mode, configured: status.configured,
      nextStep: status.configured
        ? "Teste a conexão com o botão Testar conexão."
        : mode === "mcp"
          ? "Conecte a Muse ao MCP da Aura em /mcp com OAuth (aura.read / aura.execute) e teste novamente."
          : "Configure MUSE_BASE_URL e MUSE_API_KEY no Google Cloud (Secret Manager do Cloud Run) e teste novamente. A chave nunca passa por esta tela.",
      instructions: MUSE_INSTRUCTIONS,
    });
  });

  app.post("/api/marketing/ai/muse/test", isAuthenticated, async (req: any, res: Response) => {
    const enterpriseId = marketingTenant(req, res); if (!enterpriseId) return;
    const muse = providerConfigs().find((p) => p.id === "muse");
    // Correção do teste ao vivo (11/12/2026): o clique em "Testar conexão"
    // não produzia NENHUM retorno visível — nem toast, nem evento no feed,
    // nem mudança de status. Causas: (a) o 503 de "não configurada" não
    // emitia evento para o feed; (b) um usuário conectado via MCP não
    // contava como configurado, então o teste sempre falhava. Agora todo
    // resultado do teste — sucesso ou falha — emite evento para o feed ao
    // vivo, e o modo MCP com usuário conectado é um resultado real de
    // sucesso: o vínculo do usuário foi autenticado (sessão/token MCP) e o
    // conector existe; as chamadas de IA fluem pelo cliente Muse conectado
    // ao /mcp, não por um endpoint no servidor.
    const user = getConnectedMuseUser(enterpriseId);
    if ((!muse || !muse.configured) && user && user.mode === "mcp") {
      emitMarketingEvent(enterpriseId, "marketing.ai.run.finished",
        `Muse Meta AI: teste de conexão OK via MCP — usuário ${user.displayName} conectado (conector ${user.connectorId}). As chamadas de IA fluem pelo cliente Muse conectado ao MCP /mcp.`,
        { provider: "muse", mode: "mcp", userId: user.userId, connectorId: user.connectorId });
      return res.json({
        ok: true, provider: "muse", providerName: "Muse Meta AI", mode: "mcp",
        model: user.model, userConnected: true,
        user: { displayName: user.displayName, connectorId: user.connectorId },
        message: `Muse conectada via MCP — usuário ${user.displayName} (conector ${user.connectorId}). As chamadas de IA fluem pelo cliente Muse conectado ao MCP /mcp.`,
      });
    }
    if (!muse || !muse.configured) {
      emitMarketingEvent(enterpriseId, "marketing.ai.run.failed",
        "Muse Meta AI: teste falhou — Muse não configurada. Defina MUSE_BASE_URL e MUSE_API_KEY no Google Cloud (Secret Manager do Cloud Run) (modo compat) ou conecte um usuário Muse ao MCP /mcp (modo MCP).",
        { provider: "muse" });
      return res.status(503).json({ ok: false, configured: false, userConnected: Boolean(user), message: "Muse não configurada: defina MUSE_BASE_URL e MUSE_API_KEY no Google Cloud (Secret Manager do Cloud Run) (modo compat) ou conecte a Muse ao MCP /mcp (modo MCP).", instructions: MUSE_INSTRUCTIONS });
    }
    try {
      const result = await complete(muse, [
        { role: "system", content: "Responda em português brasileiro. Responda apenas: CONEXÃO MUSE OK." },
        { role: "user", content: "Confirme que recebeu esta solicitação." },
      ]);
      emitMarketingEvent(enterpriseId, "marketing.ai.run.finished", `Muse Meta AI: teste de conexão OK (${result.model}).`, { provider: "muse", model: result.model });
      return res.json({ ok: true, provider: "muse", providerName: muse.name, mode: "compat", model: result.model, userConnected: Boolean(user), response: result.text, usage: result.usage });
    } catch (error: any) {
      emitMarketingEvent(enterpriseId, "marketing.ai.run.failed", `Muse Meta AI: teste falhou — ${String(error?.message || error).slice(0, 200)}`, { provider: "muse" });
      return res.status(502).json({ ok: false, configured: true, userConnected: Boolean(user), message: error?.message || "Teste da Muse falhou." });
    }
  });

  app.post("/api/marketing/ai/muse/tasks", isAuthenticated, async (req: any, res: Response) => {
    const enterpriseId = marketingTenant(req, res); if (!enterpriseId) return;
    const agent = String(req.body?.agent || "Market Research").slice(0, 80);
    const message = String(req.body?.message || "").trim();
    const context = String(req.body?.context || "").trim().slice(0, 4000);
    if (!message || message.length > 12000) return res.status(400).json({ message: "Informe uma mensagem de até 12.000 caracteres." });
    ensureMuseSqliteTables();
    const now = Date.now();
    localSqlite.run(
      "INSERT INTO aura_marketing_muse_tasks(enterprise_id,actor_user_id,agent,message,context,status,created_at,updated_at) VALUES(?,?,?,?,?,'queued',?,?)",
      [enterpriseId, Number(req.user?.id || 0), agent, message, context, now, now],
    );
    persistLocalSqlite();
    const id = Number(localSqlite.exec("SELECT last_insert_rowid()")[0]?.values?.[0]?.[0] || 0);
    try {
      await ensureMuseSchema();
      if (neonPool) {
        await neonPool.query(
          "INSERT INTO aura_marketing_muse_tasks(enterprise_id,actor_user_id,agent,message,context,status) VALUES($1,$2,$3,$4,$5,'queued')",
          [enterpriseId, Number(req.user?.id || 0), agent, message, context],
        );
      }
    } catch (error: any) {
      console.error("[MARKETING MUSE] espelho Neon da tarefa ignorado:", error?.message || error);
    }
    // Escopo por usuário Muse: a tarefa é resolvida no contexto do usuário
    // Muse conectado (não global). Sem usuário conectado, museUserId é null
    // e a tarefa fica na ponte aguardando — nunca finge que executou.
    const museUser = getConnectedMuseUser(enterpriseId);
    emitMarketingEvent(enterpriseId, "marketing.muse.task.queued", `Tarefa para a Muse enfileirada (${agent}): ${message.slice(0, 120)}`, { taskId: id, agent, museUserId: museUser?.userId ?? null });
    return res.status(201).json({ task: { id, agent, message, context, status: "queued", museUserId: museUser?.userId ?? null, createdAt: new Date(now).toISOString() } });
  });

  app.get("/api/marketing/ai/muse/tasks", isAuthenticated, (req: any, res: Response) => {
    const enterpriseId = marketingTenant(req, res); if (!enterpriseId) return;
    ensureMuseSqliteTables();
    const limit = Math.min(Math.max(Number(req.query.limit || 50), 1), 100);
    const status = String(req.query.status || "");
    const rows = localSqlite.exec(
      "SELECT id,agent,message,context,status,result,created_at,updated_at FROM aura_marketing_muse_tasks WHERE enterprise_id=?" + (status ? " AND status=?" : "") + " ORDER BY created_at DESC LIMIT " + limit,
      status ? [enterpriseId, status] : [enterpriseId],
    )[0]?.values || [];
    return res.json({ tasks: rows.map((r: any[]) => ({ id: r[0], agent: r[1], message: r[2], context: r[3], status: r[4], result: r[5] || null, createdAt: new Date(Number(r[6])).toISOString(), updatedAt: new Date(Number(r[7])).toISOString() })) });
  });

  // Resultado de tarefa da ponte: NÃO usa sessão Passport. Autorização por
  // (a) MUSE_BRIDGE_TOKEN do servidor (header X-Muse-Bridge-Token, processo
  // ponte) ou (b) token MCP com escopo aura.execute (a própria Muse via MCP).
  // Nunca aceita token/senha de usuário.
  app.post("/api/marketing/ai/muse/tasks/:id/result", async (req: any, res: Response) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ message: "Identificador inválido." });
    ensureMuseSqliteTables();
    const row = localSqlite.exec(
      "SELECT id,enterprise_id,agent,message,status FROM aura_marketing_muse_tasks WHERE id=? LIMIT 1",
      [id],
    )[0]?.values?.[0];
    if (!row) return res.status(404).json({ message: "Tarefa não encontrada." });
    const bridgeToken = String(req.headers["x-muse-bridge-token"] || "");
    const bearer = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "").trim();
    const bridgeOk = Boolean(env("MUSE_BRIDGE_TOKEN")) && bridgeToken === env("MUSE_BRIDGE_TOKEN");
    const mcpResource = mcpResourceUrl();
    const mcpOk = Boolean(bearer) && Boolean(
      verifyMcpAccessToken(bearer, "aura.execute", mcpResource) ||
      verifyMcpAccessToken(bearer, "aura.execute", `${mcpResource}/mcp`),
    );
    let sessionOk = false;
    try {
      if (typeof (req as any).isAuthenticated === "function" && (req as any).isAuthenticated()) {
        const role = String((req as any).user?.role || "").toLowerCase();
        sessionOk = ["owner", "admin"].includes(role) && Number((req as any).user?.enterpriseId) === Number(row[1]);
      }
    } catch { /* ignora */ }
    if (!bridgeOk && !mcpOk && !sessionOk) {
      return res.status(401).json({ message: "Resultado de tarefa exige MUSE_BRIDGE_TOKEN do servidor, token MCP com aura.execute ou sessão de gestão." });
    }
    const resultText = String(req.body?.result || "").trim();
    const status = String(req.body?.status || "done");
    if (!resultText || resultText.length > 20000 || !["done", "failed"].includes(status)) {
      return res.status(400).json({ message: "Informe result (até 20.000 caracteres) e status 'done' ou 'failed'." });
    }
    const now = Date.now();
    const enterpriseId = Number(row[1]);
    localSqlite.run(
      "UPDATE aura_marketing_muse_tasks SET status=?,result=?,updated_at=? WHERE id=?",
      [status, resultText, now, id],
    );
    persistLocalSqlite();
    try {
      const muse = providerConfigs().find((p) => p.id === "muse");
      localSqlite.run(
        "INSERT INTO aura_marketing_agent_runs(enterprise_id,actor_user_id,agent,provider,model,prompt,response,usage,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
        [enterpriseId, 0, String(row[2]), "muse", muse?.model || "muse-spark-1.3", redactSensitiveIdentifiers(String(row[3])).slice(0, 4000), resultText.slice(0, 4000), JSON.stringify({ taskId: id }), now],
      );
      persistLocalSqlite();
    } catch (error: any) {
      console.error("[MARKETING MUSE] gravar run da tarefa falhou:", error?.message || error);
    }
    emitMarketingEvent(enterpriseId, "marketing.muse.task.done", `Tarefa da Muse ${status === "done" ? "concluída" : "falhou"} (${String(row[2])}): ${resultText.slice(0, 150)}`, { taskId: id, status });
    return res.json({ task: { id, status, result: resultText, updatedAt: new Date(now).toISOString() } });
  });

  // Login/logout por usuário Muse — registrado aqui também (o primeiro
  // registro, feito por registerMarketingSqliteRoutes, vence pelo
  // guard interno; mesmo padrão de registerMarketingEventRoutes abaixo).
  // Garante que /api/marketing/ai/muse/login, /logout, /user, /users,
  // /rules e /rules/transfer existam junto das demais rotas de IA.
  registerMarketingMuseUserRoutes(app);

  // Tempo real (SSE + feed) — registrado uma única vez por processo; a
  // chamada feita a partir de marketing-sqlite.ts chega primeiro e vence.
  registerMarketingEventRoutes(app, isAuthenticated, marketingTenant);
}
