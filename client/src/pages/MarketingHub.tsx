import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import {
  BrainCircuit, Radar, Package, Palette, Megaphone, Users, Target, UserPlus, MessagesSquare, Activity, Trash2,
  ChartNoAxesCombined, Bot, Plug, Plus, Search, RefreshCw, ArrowUpRight, Pencil,
  Clock3, CheckCircle2, AlertCircle, Sparkles, Layers3, CalendarDays,
  MessageSquareText, Handshake, Wallet, X, ShieldCheck, Play
} from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";

type MarketingRecord = {
  id: number;
  type: string;
  title: string;
  status: string;
  payload: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
};
type Overview = { totals: Record<string, number>; recent: MarketingRecord[] };
type MuseUser = { userId: number; displayName: string; email: string | null; authMethod: string; mode: string; model: string; connectorId: string; status: string; connectedAt: string | null; disconnectedAt: string | null; lastSeenAt: string | null };
type MuseStatus = { id: string; name: string; configured: boolean; bridgeMode: boolean; baseUrl: string | null; model: string; mode: string; hasBridgeToken: boolean; instructions: string[]; user: MuseUser | null; connected: boolean; userConnected: boolean; mcpConnected: boolean };
type LiveEvent = { id: string; type: string; summary: string; createdAt: string };
type Automation = { id: number; name: string; agent: string; prompt: string; targetType: string; intervalMinutes: number; enabled: boolean; executionMode: string; lastRunAt: string | null; nextRunAt: string | null; lastStatus: string | null };
type IntegrationItem = { id: string; name: string; detail: string; configured: boolean; status: string };
type AnalyticsData = { totalsByType: Record<string, number>; totalsByStatus: Record<string, number>; sums: { estimatedRevenue: number; campaignBudget: number; leadValue: number; financeAmount: number; financeRevenue: number; financeExpense: number }; productMargin: { count: number; totalMargin: number; averageMargin: number; averageMarginPct: number }; leadsByStage: Record<string, number>; contentByScheduledAt: Record<string, number> };
type BrowserSession = { network: string; status: string; accountLabel: string; lastSeenAt: string | null };
type BrowserJob = { id: number; network: string; action: string; targetHandle: string; targetUrl: string; text: string; status: string; notBefore: string | null; resultUrl: string; error: string; executedBy: string; createdAt: string };
type PillarStatus = { rules: Array<{ id: string; title: string; detail: string; status: string; enforcedIn: string }>; museUser: MuseUser | null; pairedRules: number; pairedRulesTotal: number; lastTransfer: { id: number; fromUserId: number | null; toUserId: number; rulesCopied: number; rulesConflicted: number; transferredByUserId: number; createdAt: string } | null; counters: Record<string, number>; videosToday: number; locks: Array<{ network: string; lock: { lockedUntil: number; reason: string } }>; affiliateProducts: Array<{ profile: string; product: string; channel: string }>; caps: Record<string, number>; windows: { allowed: string; good: string[] }; now: { saoPauloHour: number; allowedNow: boolean; goodWindowNow: boolean }; lastVigilanceAt: string | null; nextVigilanceAt: string | null };
const LIVE_EVENT_TYPES = ["hello", "marketing.record.created", "marketing.record.updated", "marketing.record.deleted", "marketing.ai.run.started", "marketing.ai.run.finished", "marketing.ai.run.failed", "marketing.automation.started", "marketing.automation.finished", "marketing.automation.failed", "marketing.muse.connected", "marketing.muse.disconnected", "marketing.muse.connector.created", "marketing.muse.rules.transferred", "marketing.muse.task.queued", "marketing.muse.task.done", "marketing.integration.status", "marketing.browser.job.queued", "marketing.browser.job.started", "marketing.browser.job.done", "marketing.browser.job.failed", "marketing.browser.job.awaiting_login", "marketing.browser.session.connected", "marketing.browser.session.expired"];
const NETWORKS = ["instagram", "facebook", "tiktok", "threads", "youtube"] as const;
type MarketingField = { id: string; label: string; placeholder: string; type?: "text" | "number" | "url" | "date" };
const sections = [
  { id: "overview", label: "Visão geral", icon: ChartNoAxesCombined },
  { id: "opportunity", label: "Oportunidades", icon: Radar },
  { id: "product", label: "Produtos", icon: Package },
  { id: "brand", label: "Marcas", icon: Palette },
  { id: "campaign", label: "Campanhas", icon: Megaphone },
  { id: "social", label: "Redes sociais", icon: Activity },
  { id: "growth", label: "Growth / Follow", icon: UserPlus },
  { id: "community", label: "Comunidade", icon: MessagesSquare },
  { id: "content", label: "Conteúdo", icon: MessageSquareText },
  { id: "audience", label: "Audiência", icon: Users },
  { id: "lead", label: "Leads e vendas", icon: Handshake },
  { id: "finance", label: "Financeiro", icon: Wallet },
  { id: "analytics", label: "Desempenho", icon: ChartNoAxesCombined },
  { id: "agent", label: "Agentes IA", icon: Bot },
  { id: "automation", label: "Automações", icon: Layers3 },
  { id: "integration", label: "Integrações", icon: Plug },
  { id: "pillar", label: "Pilar principal", icon: ShieldCheck },
] as const;
const statusLabels: Record<string, string> = {
  draft: "Rascunho", planned: "Planejado", active: "Ativo",
  paused: "Pausado", completed: "Concluído", archived: "Arquivado",
};
const statusColors: Record<string, string> = {
  active: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30",
  completed: "bg-sky-500/15 text-sky-300 border-sky-500/30",
  paused: "bg-amber-500/15 text-amber-300 border-amber-500/30",
  archived: "bg-zinc-500/15 text-zinc-300 border-zinc-500/30",
};
const integrationList = [
  { name: "Kernel", detail: "Pesquisa web e navegação automatizada autorizada", icon: Radar },
  { name: "Supermetrics", detail: "Dados de redes sociais, audiência e campanhas", icon: ChartNoAxesCombined },
  { name: "n8n", detail: "Orquestração, filas e rotinas programadas", icon: Layers3 },
  { name: "Supabase", detail: "Dados, autenticação e memória operacional", icon: Wallet },
  { name: "Canva", detail: "Identidade visual e materiais criativos", icon: Palette },
  { name: "Metricool", detail: "Calendário, métricas e desempenho social", icon: CalendarDays },
  { name: "Postiz", detail: "Planejamento e publicação multicanal", icon: Megaphone },
];
const fieldDefinitions: Record<string, MarketingField[]> = {
  opportunity: [
    { id: "niche", label: "Nicho / mercado", placeholder: "Ex.: alimentação saudável" },
    { id: "audience", label: "Público-alvo", placeholder: "Perfil de cliente ideal" },
    { id: "demandEvidence", label: "Evidências de demanda", placeholder: "Pesquisas, volume, sinais e fontes" },
    { id: "estimatedRevenue", label: "Receita potencial (R$)", placeholder: "0,00", type: "number" },
    { id: "priority", label: "Prioridade", placeholder: "Alta, média ou baixa" },
  ],
  product: [
    { id: "category", label: "Categoria", placeholder: "Categoria do produto" },
    { id: "supplier", label: "Fornecedor", placeholder: "Nome / contato do fornecedor" },
    { id: "cost", label: "Custo unitário (R$)", placeholder: "0,00", type: "number" },
    { id: "salePrice", label: "Preço de venda (R$)", placeholder: "0,00", type: "number" },
    { id: "productUrl", label: "Link do produto", placeholder: "https://...", type: "url" },
  ],
  brand: [
    { id: "segment", label: "Segmento", placeholder: "Mercado de atuação" },
    { id: "positioning", label: "Posicionamento", placeholder: "Proposta de valor e diferenciais" },
    { id: "website", label: "Site", placeholder: "https://...", type: "url" },
    { id: "socialHandle", label: "Perfil social", placeholder: "@perfil" },
  ],
  campaign: [
    { id: "channel", label: "Canal", placeholder: "Instagram, Google, TikTok..." },
    { id: "objective", label: "Objetivo", placeholder: "Alcance, leads, vendas..." },
    { id: "budget", label: "Orçamento (R$)", placeholder: "0,00", type: "number" },
    { id: "startDate", label: "Data de início", placeholder: "", type: "date" },
    { id: "endDate", label: "Data de término", placeholder: "", type: "date" },
  ],
  social: [
    { id: "platform", label: "Plataforma", placeholder: "Instagram, Facebook, TikTok..." },
    { id: "accountName", label: "Nome da conta", placeholder: "Nome público do perfil" },
    { id: "profileUrl", label: "URL do perfil", placeholder: "https://...", type: "url" },
  ],
  growth: [
    { id: "platform", label: "Plataforma", placeholder: "Rede social" },
    { id: "targetAudience", label: "Público-alvo", placeholder: "Quem deseja alcançar" },
    { id: "criteria", label: "Critérios de pesquisa", placeholder: "Local, nicho, hashtags, interesses..." },
    { id: "queueAction", label: "Ação planejada", placeholder: "Pesquisar, revisar, seguir ou deixar de seguir" },
  ],
  community: [
    { id: "platform", label: "Plataforma", placeholder: "Rede / canal" },
    { id: "communityName", label: "Comunidade", placeholder: "Nome do grupo ou comunidade" },
    { id: "moderationRules", label: "Regras de moderação", placeholder: "Diretrizes e critérios" },
  ],
  content: [
    { id: "format", label: "Formato", placeholder: "Reel, vídeo, carrossel, artigo..." },
    { id: "channel", label: "Canal", placeholder: "Onde será publicado" },
    { id: "scheduledAt", label: "Data de publicação", placeholder: "", type: "date" },
    { id: "campaign", label: "Campanha vinculada", placeholder: "Nome ou referência da campanha" },
  ],
  audience: [
    { id: "segment", label: "Segmento", placeholder: "Nome do segmento" },
    { id: "demographics", label: "Perfil demográfico", placeholder: "Faixa etária, região e características" },
    { id: "interests", label: "Interesses", placeholder: "Interesses e comportamentos" },
    { id: "painPoints", label: "Dores e necessidades", placeholder: "Problemas que o público deseja resolver" },
  ],
  lead: [
    { id: "contact", label: "Contato", placeholder: "Nome, e-mail ou telefone" },
    { id: "company", label: "Empresa", placeholder: "Empresa / organização" },
    { id: "source", label: "Origem", placeholder: "Indicação, campanha, site..." },
    { id: "stage", label: "Etapa comercial", placeholder: "Novo, qualificado, proposta, ganho..." },
    { id: "value", label: "Valor potencial (R$)", placeholder: "0,00", type: "number" },
  ],
  finance: [
    { id: "entryType", label: "Tipo de lançamento", placeholder: "Receita, despesa, investimento..." },
    { id: "amount", label: "Valor (R$)", placeholder: "0,00", type: "number" },
    { id: "category", label: "Categoria", placeholder: "Anúncios, ferramentas, vendas..." },
    { id: "dueDate", label: "Data", placeholder: "", type: "date" },
    { id: "relatedCampaign", label: "Campanha vinculada", placeholder: "Campanha / centro de custo" },
  ],
  analytics: [
    { id: "metric", label: "Indicador", placeholder: "Alcance, CTR, CAC, conversão..." },
    { id: "source", label: "Fonte dos dados", placeholder: "Canal ou integração" },
    { id: "period", label: "Período", placeholder: "Ex.: novembro/2026" },
    { id: "value", label: "Valor observado", placeholder: "Valor / percentual" },
    { id: "target", label: "Meta", placeholder: "Meta para comparação" },
  ],
  automation: [
    { id: "trigger", label: "Gatilho", placeholder: "Evento que inicia a rotina" },
    { id: "action", label: "Ação", placeholder: "Tarefa a executar" },
    { id: "schedule", label: "Agendamento", placeholder: "Ex.: diariamente às 09:00" },
    { id: "service", label: "Serviço responsável", placeholder: "n8n, API ou serviço interno" },
  ],
};
const fieldLabels = Object.fromEntries(Object.values(fieldDefinitions).flat().map((field) => [field.id, field.label]));
const agentCatalog = [
  ["Market Research", "Pesquisa nichos, demanda e tendências."],
  ["Trend Hunter", "Monitora sinais e tendências emergentes."],
  ["Competitor Analyst", "Compara posicionamento, ofertas e concorrentes."],
  ["Opportunity Scorer", "Pontua oportunidades por demanda, margem e risco."],
  ["Product Hunter", "Localiza produtos, categorias e fornecedores."],
  ["Profit Analyst", "Estima custos, margens e viabilidade."],
  ["Brand Manager", "Organiza posicionamento, marca e identidade."],
  ["Creative Director", "Coordena peças, roteiros e campanhas."],
  ["Social Media Manager", "Organiza canais, calendário e publicações."],
  ["Audience Researcher", "Segmenta públicos e oportunidades de audiência."],
  ["Community Manager", "Organiza comentários e atendimento."],
  ["Lead Hunter", "Pesquisa e qualifica potenciais clientes."],
  ["Conversion Analyst", "Acompanha conversões e desempenho comercial."],
  ["Financial Analyst", "Consolida receitas, despesas e lucro."],
] as const;

export default function MarketingHub() {
  const [section, setSection] = useState<string>("overview");
  const [search, setSearch] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [status, setStatus] = useState("planned");
  const [fieldValues, setFieldValues] = useState<Record<string, string>>({});
  const [editingRecord, setEditingRecord] = useState<MarketingRecord | null>(null);
  const [aiProvider, setAiProvider] = useState("auto");
  const [aiModel, setAiModel] = useState("");
  const [aiAgent, setAiAgent] = useState("Market Research");
  const [aiPrompt, setAiPrompt] = useState("");
  const [aiReply, setAiReply] = useState<{ providerName: string; model: string; message: string } | null>(null);
  const [aiError, setAiError] = useState("");
  const [aiBusy, setAiBusy] = useState(false);
  const [memoryKey, setMemoryKey] = useState("");
  const [memoryValue, setMemoryValue] = useState("");
  const [memoryBusy, setMemoryBusy] = useState(false);
  const [memoryError, setMemoryError] = useState("");
  const [museConnectOpen, setMuseConnectOpen] = useState(false);
  const [museMode, setMuseMode] = useState("mcp");
  const [museBaseUrl, setMuseBaseUrl] = useState("");
  const [museModel, setMuseModel] = useState("muse-spark-1.3");
  const [museBusy, setMuseBusy] = useState(false);
  const [museMsg, setMuseMsg] = useState("");
  // Resultado do último "Testar conexão" (correção 11/12/2026): o clique
  // não produzia retorno visível. Agora o resultado fica numa caixa
  // destacada no card e no diálogo, com toast nos dois casos.
  const [museTest, setMuseTest] = useState<{ ok: boolean; message: string; at: string } | null>(null);
  const [liveEvents, setLiveEvents] = useState<LiveEvent[]>([]);
  const [liveOn, setLiveOn] = useState(false);
  const liveFallbackRef = useRef<number | null>(null);
  const [autoName, setAutoName] = useState("");
  const [autoAgent, setAutoAgent] = useState("Market Research");
  const [autoPrompt, setAutoPrompt] = useState("");
  const [autoTarget, setAutoTarget] = useState("opportunity");
  const [autoInterval, setAutoInterval] = useState("60");
  const [autoMode, setAutoMode] = useState("internal");
  const [autoEnabled, setAutoEnabled] = useState(true);
  const [autoBusy, setAutoBusy] = useState(false);
  const [genTopic, setGenTopic] = useState("");
  const [genFormat, setGenFormat] = useState("post");
  const [genChannel, setGenChannel] = useState("");
  const [genBusy, setGenBusy] = useState(false);
  const [growthPlatform, setGrowthPlatform] = useState("instagram");
  const [growthAudience, setGrowthAudience] = useState("");
  const [growthCriteria, setGrowthCriteria] = useState("");
  const [growthCount, setGrowthCount] = useState("5");
  const [growthMode, setGrowthMode] = useState("browser");
  const [growthBusy, setGrowthBusy] = useState(false);
  const [scoreBusyId, setScoreBusyId] = useState<number | null>(null);
  const [bjNetwork, setBjNetwork] = useState("instagram");
  const [bjAction, setBjAction] = useState("follow");
  const [bjHandle, setBjHandle] = useState("");
  const [bjUrl, setBjUrl] = useState("");
  const [bjText, setBjText] = useState("");
  const [bjBusy, setBjBusy] = useState(false);
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const overviewQuery = useQuery<Overview>({ queryKey: ["/api/marketing/overview"], staleTime: 15000, queryFn: async()=>{const r=await fetch("/api/marketing/overview",{credentials:"include"}); if(!r.ok) throw new Error((await r.json().catch(()=>({}))).message||"Falha ao carregar o Marketing Hub."); return r.json();} });
  const aiProvidersQuery = useQuery<{ providers: Array<{ id: string; name: string; configured: boolean; free: boolean; anonymousFree?: boolean; defaultModel: string; privacyWarning?: string | null }> }>({
    queryKey: ["/api/marketing/ai/providers"],
    queryFn: async () => { const response = await fetch("/api/marketing/ai/providers", { credentials: "include" }); if (!response.ok) throw new Error("Não foi possível consultar os provedores de IA."); return response.json(); },
    enabled: section === "agent", staleTime: 30000,
  });
  const museStatusQuery = useQuery<{ muse: MuseStatus }>({
    queryKey: ["/api/marketing/ai/muse/status"],
    queryFn: async () => { const response = await fetch("/api/marketing/ai/muse/status", { credentials: "include" }); if (!response.ok) throw new Error("Status da Muse indisponível."); return response.json(); },
    staleTime: 30000,
  });
  const integrationsQuery = useQuery<{ integrations: IntegrationItem[] }>({
    queryKey: ["/api/marketing/integrations"],
    queryFn: async () => { const response = await fetch("/api/marketing/integrations", { credentials: "include" }); if (!response.ok) throw new Error("Integrações indisponíveis."); return response.json(); },
    enabled: section === "integration", staleTime: 30000,
  });
  const analyticsQuery = useQuery<AnalyticsData>({
    queryKey: ["/api/marketing/analytics"],
    queryFn: async () => { const response = await fetch("/api/marketing/analytics", { credentials: "include" }); if (!response.ok) throw new Error("Indicadores indisponíveis."); return response.json(); },
    enabled: section === "analytics" || section === "finance", staleTime: 15000,
  });
  const automationsQuery = useQuery<{ automations: Automation[] }>({
    queryKey: ["/api/marketing/automations"],
    queryFn: async () => { const response = await fetch("/api/marketing/automations", { credentials: "include" }); if (!response.ok) throw new Error("Automações indisponíveis."); return response.json(); },
    enabled: section === "automation", staleTime: 10000,
  });
  const pillarQuery = useQuery<PillarStatus>({
    queryKey: ["/api/marketing/pillar-status"],
    queryFn: async () => { const response = await fetch("/api/marketing/pillar-status", { credentials: "include" }); if (!response.ok) throw new Error("Status do pilar indisponível."); return response.json(); },
    enabled: section === "pillar", staleTime: 30000,
  });
  const browserSessionsQuery = useQuery<{ sessions: BrowserSession[] }>({
    queryKey: ["/api/marketing/browser-sessions"],
    queryFn: async () => { const response = await fetch("/api/marketing/browser-sessions", { credentials: "include" }); if (!response.ok) throw new Error("Sessões do navegador indisponíveis."); return response.json(); },
    enabled: ["growth", "social", "community", "pillar"].includes(section), staleTime: 15000,
  });
  const browserJobsQuery = useQuery<{ jobs: BrowserJob[] }>({
    queryKey: ["/api/marketing/browser-jobs"],
    queryFn: async () => { const response = await fetch("/api/marketing/browser-jobs?limit=20", { credentials: "include" }); if (!response.ok) throw new Error("Fila do navegador indisponível."); return response.json(); },
    enabled: ["growth", "social", "community", "pillar"].includes(section), staleTime: 10000,
  });
  const aiMemoryQuery = useQuery<{ memory: Array<{ agent: string; key: string; value: string; updatedAt: string }> }>({
    queryKey: ["/api/marketing/ai/memory", aiAgent],
    queryFn: async () => {
      const response = await fetch("/api/marketing/ai/memory?agent=" + encodeURIComponent(aiAgent), { credentials: "include" });
      if (!response.ok) throw new Error("Memória operacional indisponível.");
      return response.json();
    },
    enabled: section === "agent",
    staleTime: 10000,
  });
  const saveAgentMemory = async () => {
    if (!memoryKey.trim() || !memoryValue.trim() || memoryBusy) return;
    setMemoryBusy(true); setMemoryError("");
    try {
      const response = await fetch("/api/marketing/ai/memory", { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ agent: aiAgent, key: memoryKey, value: memoryValue }) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.message || "Não foi possível salvar a memória.");
      setMemoryKey(""); setMemoryValue("");
      await queryClient.invalidateQueries({ queryKey: ["/api/marketing/ai/memory", aiAgent] });
    } catch (error) { setMemoryError(error instanceof Error ? error.message : "Falha ao salvar memória."); }
    finally { setMemoryBusy(false); }
  };
  const aiRunsQuery = useQuery<{ runs: Array<{ id: number; agent: string; provider: string; model: string; prompt: string; response: string; createdAt: string }> }>({
    queryKey: ["/api/marketing/ai/runs", aiAgent],
    queryFn: async () => {
      const response = await fetch("/api/marketing/ai/runs?agent=" + encodeURIComponent(aiAgent) + "&limit=8", { credentials: "include" });
      if (!response.ok) throw new Error("Histórico dos agentes indisponível.");
      return response.json();
    },
    enabled: section === "agent",
    staleTime: 10000,
  });
  const aiModelsQuery = useQuery<{ models: Array<{ id: string; name: string; free: boolean }> }>({
    queryKey: ["/api/marketing/ai/models", aiProvider],
    queryFn: async () => { const response = await fetch("/api/marketing/ai/models?provider=" + encodeURIComponent(aiProvider), { credentials: "include" }); if (!response.ok) throw new Error("Catálogo de modelos indisponível."); return response.json(); },
    enabled: section === "agent" && aiProvider !== "auto", staleTime: 60000,
  });
  const runAiChat = async () => {
    if (!aiPrompt.trim() || aiBusy) return;
    setAiBusy(true); setAiError(""); setAiReply(null);
    try {
      const response = await fetch("/api/marketing/ai/chat", { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ provider: aiProvider, model: aiModel || undefined, agent: aiAgent, message: aiPrompt }) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.ok) throw new Error(data.message || data.failures?.join(" | ") || "A IA não conseguiu responder.");
      setAiReply({ providerName: data.providerName, model: data.model, message: data.message });
      void queryClient.invalidateQueries({ queryKey: ["/api/marketing/ai/runs", aiAgent] });
    } catch (error) { setAiError(error instanceof Error ? error.message : "Falha ao consultar a IA."); }
    finally { setAiBusy(false); }
  };
  const testAiProvider = async () => {
    setAiBusy(true); setAiError(""); setAiReply(null);
    try {
      const response = await fetch("/api/marketing/ai/test", { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ provider: aiProvider, model: aiModel || undefined }) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.ok) throw new Error(data.message || data.failures?.join(" | ") || "Teste de IA falhou.");
      setAiReply({ providerName: data.providerName, model: data.model, message: data.response });
    } catch (error) { setAiError(error instanceof Error ? error.message : "Falha no teste de IA."); }
    finally { setAiBusy(false); }
  };
  useEffect(() => {
    let source: EventSource | null = null;
    const pushEvent = (parsed: any) => {
      if (!parsed || typeof parsed.summary !== "string") return;
      setLiveEvents((current) => [{ id: String(parsed.id || Date.now()), type: String(parsed.type || "marketing.integration.status"), summary: parsed.summary, createdAt: String(parsed.createdAt || new Date().toISOString()) }, ...current].slice(0, 30));
      if (String(parsed.type || "").startsWith("marketing.record") || String(parsed.type || "").startsWith("marketing.automation") || String(parsed.type || "").startsWith("marketing.browser")) {
        void queryClient.invalidateQueries({ queryKey: ["/api/marketing/overview"] });
        void queryClient.invalidateQueries({ queryKey: ["/api/marketing/records"] });
        void queryClient.invalidateQueries({ queryKey: ["/api/marketing/automations"] });
        void queryClient.invalidateQueries({ queryKey: ["/api/marketing/browser-jobs"] });
      }
    };
    const loadActivity = async () => {
      try {
        const response = await fetch("/api/marketing/activity", { credentials: "include" });
        if (!response.ok) return;
        const data = await response.json();
        if (Array.isArray(data.events)) setLiveEvents(data.events.slice(0, 30));
      } catch { /* mantém os eventos que já há */ }
    };
    try {
      source = new EventSource("/api/marketing/events", { withCredentials: true });
      const onEvent = (event: MessageEvent) => { try { pushEvent(JSON.parse(event.data)); } catch { /* ignora */ } };
      source.onopen = () => { setLiveOn(true); if (liveFallbackRef.current) { window.clearInterval(liveFallbackRef.current); liveFallbackRef.current = null; } };
      source.onmessage = onEvent;
      LIVE_EVENT_TYPES.forEach((type) => source!.addEventListener(type, onEvent as EventListener));
      source.onerror = () => { setLiveOn(false); if (!liveFallbackRef.current) { void loadActivity(); liveFallbackRef.current = window.setInterval(() => { void loadActivity(); }, 15000); } };
    } catch { void loadActivity(); }
    return () => { source?.close(); if (liveFallbackRef.current) window.clearInterval(liveFallbackRef.current); };
  }, [queryClient]);
  const testMuse = async () => {
    // Correção do teste ao vivo (11/12/2026): antes, a falha só setava um
    // texto pequeno (sem toast) e o servidor nem emitia evento para o feed —
    // o clique parecia não fazer nada. Agora sucesso e falha mostram toast,
    // caixa de resultado visível no card e no diálogo, e o servidor emite o
    // evento para o feed ao vivo; o status é recarregado em seguida.
    setMuseBusy(true); setMuseMsg(""); setMuseTest(null);
    try {
      const response = await fetch("/api/marketing/ai/muse/test", { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.ok) throw new Error(data.message || "Teste da Muse falhou.");
      const okMessage = data.message || ("Conexão Muse OK · " + (data.providerName || "Muse Meta AI") + " · " + (data.model || ""));
      setMuseMsg(okMessage);
      setMuseTest({ ok: true, message: okMessage, at: new Date().toLocaleTimeString("pt-BR") });
      toast({ title: "Muse conectada", description: okMessage });
      await queryClient.invalidateQueries({ queryKey: ["/api/marketing/ai/muse/status"] });
      await queryClient.invalidateQueries({ queryKey: ["/api/marketing/activity"] });
    } catch (error) {
      const failMessage = error instanceof Error ? error.message : "Falha no teste da Muse.";
      setMuseMsg(failMessage);
      setMuseTest({ ok: false, message: failMessage, at: new Date().toLocaleTimeString("pt-BR") });
      toast({ title: "Teste da Muse falhou", description: failMessage, variant: "destructive" });
      await queryClient.invalidateQueries({ queryKey: ["/api/marketing/activity"] });
    }
    finally { setMuseBusy(false); }
  };
  // Login do usuário Muse: vincula A CONTA MUSE de quem está logado na Aura
  // a esta empresa. O servidor cria o conector automaticamente e transfere
  // as regras pareadas em tempo real para esse usuário. Nenhuma chave, token
  // ou senha é digitada aqui — a identidade vem da sessão da Aura.
  const saveMuseConnect = async () => {
    setMuseBusy(true); setMuseMsg("");
    try {
      const response = await fetch("/api/marketing/ai/muse/login", { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode: museMode, baseUrl: museBaseUrl.trim() || undefined, model: museModel.trim() || undefined }) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.message || "Não foi possível conectar o usuário Muse.");
      const transfer = data.transfer ? ` Regras pareadas transferidas: ${data.transfer.copied} copiadas${data.transfer.conflicted ? `, ${data.transfer.conflicted} já existiam e foram mantidas` : ""}.` : "";
      setMuseMsg(`Usuário Muse conectado: ${data.user?.displayName || ""} · conector ${data.connector?.id || ""} criado automaticamente.${transfer}`);
      toast({ title: "Usuário Muse conectado", description: `Conector ${data.connector?.id || ""} criado e regras pareadas transferidas.` });
      await queryClient.invalidateQueries({ queryKey: ["/api/marketing/ai/muse/status"] });
      await queryClient.invalidateQueries({ queryKey: ["/api/marketing/pillar-status"] });
      await queryClient.invalidateQueries({ queryKey: ["/api/marketing/ai/providers"] });
    } catch (error) { setMuseMsg(error instanceof Error ? error.message : "Falha ao conectar."); }
    finally { setMuseBusy(false); }
  };
  // Logout do usuário Muse: desvincula sem apagar as regras pareadas dele.
  const logoutMuse = async () => {
    setMuseBusy(true); setMuseMsg("");
    try {
      const response = await fetch("/api/marketing/ai/muse/logout", { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.message || "Não foi possível desconectar o usuário Muse.");
      setMuseMsg(data.message || "Usuário Muse desconectado.");
      toast({ title: "Usuário Muse desconectado", description: "As regras pareadas foram mantidas; as ações de IA ficam em ponte/aguardando." });
      await queryClient.invalidateQueries({ queryKey: ["/api/marketing/ai/muse/status"] });
      await queryClient.invalidateQueries({ queryKey: ["/api/marketing/pillar-status"] });
    } catch (error) { setMuseMsg(error instanceof Error ? error.message : "Falha ao desconectar."); }
    finally { setMuseBusy(false); }
  };
  const createAutomation = async () => {
    if (!autoName.trim() || !autoPrompt.trim() || autoBusy) return;
    setAutoBusy(true);
    try {
      const response = await fetch("/api/marketing/automations", { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: autoName.trim(), agent: autoAgent, prompt: autoPrompt.trim(), target_type: autoTarget, interval_minutes: Number(autoInterval) || 60, enabled: autoEnabled, execution_mode: autoMode }) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.message || "Não foi possível criar a automação.");
      setAutoName(""); setAutoPrompt("");
      await queryClient.invalidateQueries({ queryKey: ["/api/marketing/automations"] });
      toast({ title: "Automação criada", description: "A rotina entra no ciclo do scheduler (a cada 60s)." });
    } catch (error) { toast({ title: "Falha ao criar automação", description: error instanceof Error ? error.message : "Erro desconhecido.", variant: "destructive" }); }
    finally { setAutoBusy(false); }
  };
  const patchAutomation = async (id: number, patch: Record<string, unknown>) => {
    const response = await fetch("/api/marketing/automations/" + id, { method: "PATCH", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify(patch) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || "Falha ao atualizar automação.");
    await queryClient.invalidateQueries({ queryKey: ["/api/marketing/automations"] });
    return data;
  };
  const runAutomationNow = async (id: number) => {
    setAutoBusy(true);
    try {
      const response = await fetch("/api/marketing/automations/" + id + "/run", { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.message || "Falha ao executar automação.");
      toast({ title: "Automação executada", description: data.summary || "Execução registrada." });
      await queryClient.invalidateQueries({ queryKey: ["/api/marketing/automations"] });
      await invalidateMarketingQueries();
    } catch (error) { toast({ title: "Falha na execução", description: error instanceof Error ? error.message : "Erro desconhecido.", variant: "destructive" }); }
    finally { setAutoBusy(false); }
  };
  const runGenerateContent = async () => {
    if (!genTopic.trim() || genBusy) return;
    setGenBusy(true);
    try {
      const response = await fetch("/api/marketing/ai/generate-content", { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ topic: genTopic.trim(), format: genFormat, channel: genChannel.trim() || undefined }) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.message || "A IA não conseguiu gerar o conteúdo.");
      setGenTopic("");
      await invalidateMarketingQueries();
      toast({ title: "Conteúdo gerado (rascunho)", description: "Revise e aprove no checklist antes de publicar." });
    } catch (error) { toast({ title: "Falha ao gerar", description: error instanceof Error ? error.message : "Erro desconhecido.", variant: "destructive" }); }
    finally { setGenBusy(false); }
  };
  const runGenerateGrowth = async () => {
    if (!growthAudience.trim() || growthBusy) return;
    setGrowthBusy(true);
    try {
      const response = await fetch("/api/marketing/ai/generate-growth-queue", { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ platform: growthPlatform, targetAudience: growthAudience.trim(), criteria: growthCriteria.trim() || undefined, count: Number(growthCount) || 5, executionMode: growthMode }) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.message || "A IA não conseguiu montar a fila.");
      await invalidateMarketingQueries();
      await queryClient.invalidateQueries({ queryKey: ["/api/marketing/browser-jobs"] });
      toast({ title: "Fila de growth criada", description: growthMode === "browser" ? (data.browserJobs?.length || 0) + " ação(ões) na fila do navegador (ritmo humano)." : (data.records?.length || 0) + " item(ns) para revisão humana." });
    } catch (error) { toast({ title: "Falha ao gerar fila", description: error instanceof Error ? error.message : "Erro desconhecido.", variant: "destructive" }); }
    finally { setGrowthBusy(false); }
  };
  const scoreOpportunity = async (recordId: number) => {
    setScoreBusyId(recordId);
    try {
      const response = await fetch("/api/marketing/ai/score-opportunity", { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ recordId }) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.message || "Falha ao pontuar.");
      await invalidateMarketingQueries();
      toast({ title: "Oportunidade pontuada", description: "Score: " + String((data.record?.payload as any)?.score ?? "?") + "/100" });
    } catch (error) { toast({ title: "Falha ao pontuar", description: error instanceof Error ? error.message : "Erro desconhecido.", variant: "destructive" }); }
    finally { setScoreBusyId(null); }
  };
  const reviewContent = async (recordId: number, approved: boolean) => {
    try {
      const response = await fetch("/api/marketing/ai/review-content", { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ recordId, approved, checklist: { pae: true, cta: true, affiliateLink: true, artUnique: true, researchLeaders: true } }) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.message || "Falha na revisão.");
      await invalidateMarketingQueries();
      toast({ title: approved ? "Conteúdo aprovado" : "Conteúdo reprovado", description: approved ? "Checklist PAE/CTA/link/arte/pesquisa confirmado. Já pode ir para a fila do navegador." : "Marcado como reprovado." });
    } catch (error) { toast({ title: "Falha na revisão", description: error instanceof Error ? error.message : "Erro desconhecido.", variant: "destructive" }); }
  };
  const queueBrowserJob = async () => {
    if ((!bjHandle.trim() && !bjUrl.trim()) || bjBusy) return;
    setBjBusy(true);
    try {
      const response = await fetch("/api/marketing/browser-jobs", { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ network: bjNetwork, action: bjAction, targetHandle: bjHandle.trim() || undefined, targetUrl: bjUrl.trim() || undefined, text: bjText.trim() || undefined }) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.message || "Não foi possível enfileirar a ação.");
      setBjHandle(""); setBjUrl(""); setBjText("");
      await queryClient.invalidateQueries({ queryKey: ["/api/marketing/browser-jobs"] });
      toast({ title: "Ação na fila do navegador", description: "Será executada em ritmo humano (08:00–22:00), uma por vez por rede." });
    } catch (error) { toast({ title: "Falha ao enfileirar", description: error instanceof Error ? error.message : "Erro desconhecido.", variant: "destructive" }); }
    finally { setBjBusy(false); }
  };
  const recordsQuery = useQuery<MarketingRecord[]>({
    queryKey: ["/api/marketing/records", section],
    queryFn: async () => {
      const response = await fetch(`/api/marketing/records?type=${encodeURIComponent(section === "overview" ? "" : section)}`, { credentials: "include" });
      if (!response.ok) throw new Error((await response.json().catch(() => ({}))).message || "Falha ao carregar registros");
      return response.json();
    },
    enabled: !["overview", "integration", "pillar"].includes(section),
  });
  const invalidateMarketingQueries = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["/api/marketing/overview"] }),
      queryClient.invalidateQueries({ queryKey: ["/api/marketing/records"] }),
    ]);
  };
  const updateMutation = useMutation({
    onMutate: async () => {
      await Promise.all([
        queryClient.cancelQueries({ queryKey: ["/api/marketing/overview"] }),
        queryClient.cancelQueries({ queryKey: ["/api/marketing/records"] }),
      ]);
    },
    mutationFn: async ({ id, nextStatus }: { id: number; nextStatus: string }) => {
      const response = await apiRequest("PATCH", "/api/marketing/records/" + id, { status: nextStatus });
      return response.json();
    },
    onSuccess: (updated: MarketingRecord) => {
      queryClient.setQueryData<MarketingRecord[]>(["/api/marketing/records", section], (current = []) =>
        current.map((record) => record.id === updated.id ? updated : record)
      );
      void invalidateMarketingQueries();
    },
    onError: (error: Error) => toast({ title: "Falha ao atualizar", description: error.message, variant: "destructive" }),
  });
  const deleteMutation = useMutation({
    onMutate: async () => {
      await Promise.all([
        queryClient.cancelQueries({ queryKey: ["/api/marketing/overview"] }),
        queryClient.cancelQueries({ queryKey: ["/api/marketing/records"] }),
      ]);
    },
    mutationFn: async (id: number) => apiRequest("DELETE", "/api/marketing/records/" + id),
    onSuccess: (_result, id: number) => {
      queryClient.setQueryData<MarketingRecord[]>(["/api/marketing/records", section], (current = []) =>
        current.filter((record) => record.id !== id)
      );
      void invalidateMarketingQueries();
    },
    onError: (error: Error) => toast({ title: "Falha ao excluir", description: error.message, variant: "destructive" }),
  });
  const createMutation = useMutation({
    onMutate: async () => {
      await Promise.all([
        queryClient.cancelQueries({ queryKey: ["/api/marketing/overview"] }),
        queryClient.cancelQueries({ queryKey: ["/api/marketing/records"] }),
      ]);
    },
    mutationFn: async () => {
      const response = await apiRequest("POST", "/api/marketing/records", {
        type: section, title: title.trim(), status,
        payload: { description: description.trim(), ...Object.fromEntries(Object.entries(fieldValues).filter(([, value]) => value.trim() !== "")) },
      });
      return response.json();
    },
    onSuccess: async (created: MarketingRecord) => {
      setCreateOpen(false); setEditingRecord(null); setTitle(""); setDescription(""); setStatus("planned"); setFieldValues({});
      queryClient.setQueryData<MarketingRecord[]>(["/api/marketing/records", section], (current = []) =>
        [created, ...current.filter((record) => record.id !== created.id)]
      );
      queryClient.setQueryData<Overview>(["/api/marketing/overview"], (current) => ({
        totals: { ...(current?.totals || {}), [created.type]: (current?.totals?.[created.type] || 0) + 1 },
        recent: [created, ...(current?.recent || []).filter((record) => record.id !== created.id)].slice(0, 8),
      }));
      await queryClient.invalidateQueries({ queryKey: ["/api/marketing/overview"] });
      toast({ title: "Registro salvo", description: "O item foi salvo na central de marketing." });
    },
    onError: (error: Error) => toast({ title: "Não foi possível salvar", description: error.message, variant: "destructive" }),
  });
  const editMutation = useMutation({
    mutationFn: async () => {
      if (!editingRecord) throw new Error("Nenhum registro selecionado.");
      const response = await apiRequest("PATCH", "/api/marketing/records/" + editingRecord.id, {
        title: title.trim(), status,
        payload: { ...editingRecord.payload, description: description.trim(), ...Object.fromEntries((fieldDefinitions[section] || []).map((field) => [field.id, fieldValues[field.id] || ""])) },
      });
      return response.json();
    },
    onSuccess: async (updated: MarketingRecord) => {
      setCreateOpen(false); setEditingRecord(null); setTitle(""); setDescription(""); setStatus("planned"); setFieldValues({});
      queryClient.setQueryData<MarketingRecord[]>(["/api/marketing/records", section], (current = []) =>
        current.map((record) => record.id === updated.id ? updated : record)
      );
      await invalidateMarketingQueries();
      toast({ title: "Registro atualizado", description: "As alterações foram salvas." });
    },
    onError: (error: Error) => toast({ title: "Falha ao editar", description: error.message, variant: "destructive" }),
  });
  const filteredRecords = useMemo(() => (recordsQuery.data || []).filter((record) =>
    !search || record.title.toLowerCase().includes(search.toLowerCase()) ||
    Object.values(record.payload || {}).some((value) => String(value ?? "").toLowerCase().includes(search.toLowerCase()))
  ), [recordsQuery.data, search]);
  const totals = overviewQuery.data?.totals || {};
  const activeSection = sections.find((item) => item.id === section);
  const canCreate = !["overview", "integration", "agent", "pillar"].includes(section);
  const openCreate = () => { setEditingRecord(null); setTitle(""); setDescription(""); setStatus("planned"); setFieldValues({}); setCreateOpen(true); };
  const openEdit = (record: MarketingRecord) => {
    setEditingRecord(record); setTitle(record.title); setDescription(String(record.payload?.description || ""));
    setStatus(record.status);
    setFieldValues(Object.fromEntries(Object.entries(record.payload || {}).filter(([key, value]) => key !== "description" && value !== null && value !== undefined).map(([key, value]) => [key, String(value)])));
    setCreateOpen(true);
  };

  return (
    <div className="min-h-screen bg-[#07090d] text-white px-4 py-6 md:px-7 md:py-8">
      <div className="mx-auto max-w-[1500px] space-y-6">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <div className="mb-2 flex items-center gap-2 text-xs font-bold uppercase tracking-[0.24em] text-cyan-300">
              <BrainCircuit className="h-4 w-4" /> Aura System / Inteligência de negócios
            </div>
            <h1 className="text-2xl font-black tracking-tight md:text-3xl">Central de Marketing IA</h1>
            <p className="mt-1 max-w-3xl text-sm text-zinc-400">Pesquisa, produtos, marcas, redes sociais, audiência, vendas e agentes especializados em um único núcleo.</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" className="border-white/15 bg-white/5 text-white hover:bg-white/10" onClick={() => { invalidateMarketingQueries(); }}>
              <RefreshCw className="mr-2 h-4 w-4" /> Atualizar dados
            </Button>
            {canCreate && <Button className="bg-cyan-500 text-slate-950 hover:bg-cyan-400 font-bold" onClick={openCreate}><Plus className="mr-2 h-4 w-4" /> Novo registro</Button>}
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6">
          {[
            ["Oportunidades", totals.opportunity || 0, Radar],
            ["Produtos", totals.product || 0, Package],
            ["Marcas", totals.brand || 0, Palette],
            ["Campanhas", totals.campaign || 0, Megaphone],
            ["Conteúdos", totals.content || 0, MessageSquareText],
            ["Leads", totals.lead || 0, Target],
          ].map(([label, value, Icon]: any) => (
            <Card key={label} className="border-white/10 bg-white/[0.035] text-white">
              <CardContent className="flex items-center justify-between gap-2 p-4">
                <div><p className="text-xs text-zinc-400">{label}</p><p className="mt-1 text-2xl font-black tabular-nums">{overviewQuery.data?value:"—"}</p></div>
                <Icon className="h-5 w-5 text-cyan-300" />
              </CardContent>
            </Card>
          ))}
        </div>

        <div className="flex flex-col gap-2 rounded-xl border border-white/10 bg-white/[0.025] p-2 md:flex-row md:flex-wrap">
          {sections.map((item) => {
            const Icon = item.icon;
            return <Button key={item.id} size="sm" variant={section === item.id ? "default" : "ghost"}
              className={section === item.id ? "bg-cyan-500 text-slate-950 hover:bg-cyan-400" : "justify-start text-zinc-300 hover:bg-white/10 hover:text-white"}
              onClick={() => { setSection(item.id); setSearch(""); }}>
              <Icon className="mr-2 h-4 w-4" />{item.label}
            </Button>;
          })}
        </div>

        {section === "overview" && (
          <>
            {overviewQuery.isLoading && (
              <div className="rounded-xl border border-cyan-400/20 bg-cyan-400/5 px-4 py-3 text-sm text-cyan-100">
                <RefreshCw className="mr-2 inline h-4 w-4 animate-spin" /> Carregando dados do Marketing Hub…
              </div>
            )}
            {overviewQuery.isError && (
              <div className="rounded-xl border border-red-400/20 bg-red-400/5 px-4 py-3 text-sm text-red-100">
                <AlertCircle className="mr-2 inline h-4 w-4" /> {(overviewQuery.error as Error)?.message || "Não foi possível carregar os dados do Marketing Hub."}
                <Button size="sm" variant="outline" className="ml-3 border-red-300/20 text-red-100" onClick={() => overviewQuery.refetch()}>Tentar novamente</Button>
              </div>
            )}
          <div className="grid gap-4 xl:grid-cols-2">
            <Card className="border-cyan-400/20 bg-cyan-400/[0.04] text-white">
              <CardHeader><CardTitle className="flex items-center gap-2 text-lg"><Bot className="h-5 w-5 text-cyan-300" /> Muse Meta AI — ao vivo</CardTitle><p className="text-sm text-zinc-400">A IA do usuário conectada ao módulo. O status abaixo é real: vem do servidor, nunca é inventado.</p></CardHeader>
              <CardContent className="space-y-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge className={museStatusQuery.data?.muse.configured ? "border-emerald-400/20 bg-emerald-400/10 text-emerald-200" : "border-amber-400/20 bg-amber-400/10 text-amber-200"}>{museStatusQuery.data?.muse.configured ? (museStatusQuery.data.muse.user && museStatusQuery.data.muse.mode === "mcp" ? "Conectada via MCP" : "Conectada") : museStatusQuery.data?.muse ? "Bridge — pendente" : museStatusQuery.isError ? "Status indisponível" : "Carregando…"}</Badge>
                  {museStatusQuery.data?.muse && <span className="text-xs text-zinc-400">Modo {museStatusQuery.data.muse.mode === "mcp" ? "MCP (/mcp)" : "endpoint compatível"} · modelo {museStatusQuery.data.muse.model}</span>}
                </div>
                {museStatusQuery.data?.muse?.user ? (
                  <div className="rounded-xl border border-emerald-400/20 bg-emerald-400/5 p-3 text-sm">
                    <p className="font-bold text-emerald-100">Usuário Muse conectado: {museStatusQuery.data.muse.user.displayName}</p>
                    <p className="mt-0.5 text-xs text-zinc-400">{museStatusQuery.data.muse.user.email || "sem e-mail registrado"} · via {museStatusQuery.data.muse.user.authMethod === "mcp" ? "MCP /mcp (OAuth)" : "sessão da Aura"} · conector {museStatusQuery.data.muse.user.connectorId}</p>
                    <p className="mt-0.5 text-xs text-zinc-400">Conectado em {museStatusQuery.data.muse.user.connectedAt ? new Date(museStatusQuery.data.muse.user.connectedAt).toLocaleString("pt-BR") : "—"} · as redes sociais vinculadas a este usuário Muse são as que o módulo usa.</p>
                  </div>
                ) : (
                  museStatusQuery.data?.muse && <p className="rounded-xl border border-amber-400/20 bg-amber-400/5 p-3 text-sm text-amber-100">Sem usuário Muse conectado — as ações de IA ficam em ponte/aguardando. Conecte o usuário Muse para o módulo usar a Muse dele nas redes vinculadas a ele.</p>
                )}
                {museStatusQuery.data?.muse && !museStatusQuery.data.muse.configured && <ol className="list-decimal space-y-1 pl-5 text-xs text-zinc-300">{museStatusQuery.data.muse.instructions.map((step, i) => <li key={i}>{step}</li>)}</ol>}
                {museMsg && <p className="text-sm text-cyan-100">{museMsg}</p>}
                {museTest && <div className={museTest.ok ? "rounded-xl border border-emerald-400/30 bg-emerald-400/10 p-3 text-sm text-emerald-100" : "rounded-xl border border-red-400/30 bg-red-400/10 p-3 text-sm text-red-100"}><p className="font-bold">{museTest.ok ? "Teste de conexão OK" : "Teste de conexão falhou"} · {museTest.at}</p><p className="mt-0.5 text-xs">{museTest.message}</p></div>}
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" className="bg-cyan-500 font-bold text-slate-950 hover:bg-cyan-400" onClick={() => setMuseConnectOpen(true)}>{museStatusQuery.data?.muse?.user ? "Trocar usuário Muse" : "Conectar Muse"}</Button>
                  <Button size="sm" variant="outline" disabled={museBusy} className="border-white/15 text-white" onClick={testMuse}>{museBusy ? "Testando…" : "Testar conexão"}</Button>
                  {museStatusQuery.data?.muse?.user && <Button size="sm" variant="outline" disabled={museBusy} className="border-red-400/30 text-red-200" onClick={logoutMuse}>{museBusy ? "Saindo…" : "Sair (desconectar usuário)"}</Button>}
                  {museStatusQuery.data?.muse.configured && <Button size="sm" variant="outline" className="border-emerald-400/30 text-emerald-200" onClick={() => { setAiProvider("muse"); setSection("agent"); }}>Usar Muse como padrão</Button>}
                </div>
              </CardContent>
            </Card>
            <Card className="border-white/10 bg-white/[0.035] text-white">
              <CardHeader><CardTitle className="flex items-center gap-2 text-lg"><span className={"inline-block h-2.5 w-2.5 rounded-full " + (liveOn ? "bg-emerald-400" : "bg-amber-400")} /> Ao vivo {liveOn && <span className="text-xs font-bold text-emerald-300">AO VIVO</span>}{!liveOn && <span className="text-xs text-zinc-500">reconectando… (polling a cada 15s)</span>}</CardTitle><p className="text-sm text-zinc-400">Tudo que a IA faz aparece aqui em tempo real: runs, automações, tarefas da Muse e ações do navegador.</p></CardHeader>
              <CardContent className="space-y-2">
                {liveEvents.length === 0 && <p className="text-sm text-zinc-500">Nenhum evento ainda. Execute um agente ou uma automação para ver o feed ao vivo.</p>}
                {liveEvents.slice(0, 8).map((event) => <div key={event.id} className="flex items-start justify-between gap-3 border-b border-white/5 pb-2 last:border-0"><div><p className="text-sm text-zinc-200">{event.summary}</p><p className="mt-0.5 text-[11px] text-zinc-500">{event.type}</p></div><span className="shrink-0 text-[11px] text-zinc-500">{new Date(event.createdAt).toLocaleTimeString("pt-BR")}</span></div>)}
              </CardContent>
            </Card>
          </div>
          <div className="grid gap-4 xl:grid-cols-[1.5fr_1fr]">
            <Card className="border-white/10 bg-white/[0.035] text-white">
              <CardHeader><CardTitle className="flex items-center gap-2 text-lg"><Sparkles className="h-5 w-5 text-cyan-300" /> Centro de comando</CardTitle></CardHeader>
              <CardContent className="grid gap-3 sm:grid-cols-2">
                {[
                  ["Pesquisa e oportunidades", "Identificação de nichos, tendências, concorrentes e demanda.", Radar, "opportunity"],
                  ["Produtos e rentabilidade", "Validação, fornecedores, custos, preço e margem.", Package, "product"],
                  ["Marca e campanhas", "Posicionamento, identidade, conteúdo e distribuição.", Palette, "brand"],
                  ["Audiência e relacionamento", "Públicos, comunidade, leads e atendimento.", Users, "audience"],
                  ["Agentes especializados", "Papéis, tarefas, histórico e autonomia operacional.", Bot, "agent"],
                  ["Automações", "Rotinas, filas, gatilhos e execução programada.", Layers3, "automation"],
                ].map(([name, detail, Icon, id]: any) => (
                  <button key={id} onClick={() => setSection(id)} className="group flex gap-3 rounded-xl border border-white/10 bg-black/20 p-4 text-left transition hover:border-cyan-400/40 hover:bg-cyan-400/5">
                    <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-cyan-400/10 text-cyan-300"><Icon className="h-5 w-5" /></span>
                    <span><span className="block font-bold">{name}</span><span className="mt-1 block text-xs leading-relaxed text-zinc-400">{detail}</span></span>
                    <ArrowUpRight className="ml-auto h-4 w-4 shrink-0 text-zinc-600 group-hover:text-cyan-300" />
                  </button>
                ))}
              </CardContent>
            </Card>
            <Card className="border-white/10 bg-white/[0.035] text-white">
              <CardHeader><CardTitle className="flex items-center gap-2 text-lg"><Clock3 className="h-5 w-5 text-cyan-300" /> Atividade recente</CardTitle></CardHeader>
              <CardContent className="space-y-3">
                {overviewQuery.data && overviewQuery.data.recent.length === 0 && <p className="text-sm text-zinc-500">Nenhum registro ainda. Comece cadastrando uma oportunidade, produto ou campanha.</p>}
                {(overviewQuery.data?.recent || []).map((record) => <div key={record.id} className="flex items-start justify-between gap-3 border-b border-white/5 pb-3 last:border-0"><div><p className="text-sm font-semibold">{record.title}</p><p className="mt-1 text-xs text-zinc-500">{sections.find((x) => x.id === record.type)?.label || record.type} · {new Date(record.createdAt).toLocaleString("pt-BR")}</p></div><Badge className={statusColors[record.status] || "border-white/10 bg-white/5 text-zinc-300"}>{statusLabels[record.status] || record.status}</Badge></div>)}
              </CardContent>
            </Card>
          </div>
          </>
        )}

        {section === "growth" && (
          <div className="space-y-4">
            <div className="rounded-xl border border-amber-400/20 bg-amber-400/5 p-4 text-sm text-amber-100"><AlertCircle className="mr-2 inline h-4 w-4" /> Este espaço organiza pesquisa de perfis, critérios de público e fila de follow/unfollow. A execução é feita pela IA no navegador conectado do usuário, em ritmo humano — nunca em rajada e nunca sem API oficial ou sessão do navegador. Não usamos nada para contornar limites ou proteções de contas.</div>
            <Card className="border-white/10 bg-white/[0.035] text-white">
              <CardHeader><CardTitle className="flex items-center gap-2 text-lg"><Sparkles className="h-5 w-5 text-cyan-300" /> Gerar fila com IA</CardTitle><p className="text-sm text-zinc-400">A IA monta a fila (PAE + metas do pilar). No modo navegador, cada item vira uma ação na fila do navegador; no modo revisão, fica só para revisão humana.</p></CardHeader>
              <CardContent className="space-y-3">
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  <div className="space-y-2"><Label>Plataforma</Label><select value={growthPlatform} onChange={(e) => setGrowthPlatform(e.target.value)} className="h-10 w-full rounded-md border border-white/10 bg-black/40 px-3 text-sm text-white">{NETWORKS.map((n) => <option key={n} value={n}>{n}</option>)}</select></div>
                  <div className="space-y-2"><Label>Público-alvo</Label><Input value={growthAudience} onChange={(e) => setGrowthAudience(e.target.value)} placeholder="Quem deseja alcançar" className="border-white/10 bg-black/30 text-white" /></div>
                  <div className="space-y-2"><Label>Critérios</Label><Input value={growthCriteria} onChange={(e) => setGrowthCriteria(e.target.value)} placeholder="Local, nicho, hashtags..." className="border-white/10 bg-black/30 text-white" /></div>
                  <div className="space-y-2"><Label>Quantidade (1–10)</Label><Input type="number" value={growthCount} onChange={(e) => setGrowthCount(e.target.value)} className="border-white/10 bg-black/30 text-white" /></div>
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  <div className="space-y-2"><Label>Modo</Label><select value={growthMode} onChange={(e) => setGrowthMode(e.target.value)} className="h-10 rounded-md border border-white/10 bg-black/40 px-3 text-sm text-white"><option value="browser">Navegador (executar em ritmo humano)</option><option value="review">Só revisão humana</option></select></div>
                  <Button disabled={!growthAudience.trim() || growthBusy} onClick={runGenerateGrowth} className="mt-6 bg-cyan-500 font-bold text-slate-950 hover:bg-cyan-400"><Sparkles className="mr-2 h-4 w-4" />{growthBusy ? "Gerando…" : "Gerar fila com IA"}</Button>
                </div>
              </CardContent>
            </Card>
          </div>
        )}
        {(["growth", "social", "community"].includes(section)) && (
          <div className="space-y-4">
            <Card className="border-white/10 bg-white/[0.035] text-white">
              <CardHeader><CardTitle className="flex items-center gap-2 text-lg"><Plug className="h-5 w-5 text-cyan-300" /> Sessão do navegador por rede</CardTitle><p className="text-sm text-zinc-400">Autentique uma vez na rede, no navegador conectado. A sessão fica salva — nunca pedimos senha, token ou login de novo. Se expirar, as ações ficam como “aguardando login” e nada é inventado como executado.</p></CardHeader>
              <CardContent className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                {(browserSessionsQuery.data?.sessions || []).map((session) => <div key={session.network} className="flex items-center justify-between gap-3 rounded-xl border border-white/10 bg-black/20 p-4"><div><p className="font-bold capitalize">{session.network}</p><p className="text-xs text-zinc-400">{session.accountLabel || "Conta não identificada"}{session.lastSeenAt ? " · visto " + new Date(session.lastSeenAt).toLocaleString("pt-BR") : ""}</p></div><Badge className={session.status === "connected" ? "border-emerald-400/20 bg-emerald-400/10 text-emerald-200" : session.status === "expired" ? "border-red-400/20 bg-red-400/10 text-red-200" : "border-white/10 bg-white/5 text-zinc-400"}>{session.status === "connected" ? "Conectada" : session.status === "expired" ? "Expirada" : "Desconhecida"}</Badge></div>)}
                {browserSessionsQuery.isError && <p className="text-sm text-amber-200">Não foi possível carregar as sessões do navegador.</p>}
              </CardContent>
            </Card>
            <Card className="border-white/10 bg-white/[0.035] text-white">
              <CardHeader><CardTitle className="flex items-center gap-2 text-lg"><Play className="h-5 w-5 text-cyan-300" /> Executar via navegador — fila em ritmo humano</CardTitle><p className="text-sm text-zinc-400">Uma ação por vez por rede, pausas de 60–180s, só entre 08:00 e 22:00 (Brasília), limites do pilar (follow 15/dia, curtir/comentar 15/dia, repost 3/dia). A execução acontece no navegador conectado do usuário.</p></CardHeader>
              <CardContent className="space-y-3">
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  <div className="space-y-2"><Label>Rede</Label><select value={bjNetwork} onChange={(e) => setBjNetwork(e.target.value)} className="h-10 w-full rounded-md border border-white/10 bg-black/40 px-3 text-sm text-white">{NETWORKS.map((n) => <option key={n} value={n}>{n}</option>)}</select></div>
                  <div className="space-y-2"><Label>Ação</Label><select value={bjAction} onChange={(e) => setBjAction(e.target.value)} className="h-10 w-full rounded-md border border-white/10 bg-black/40 px-3 text-sm text-white">{["follow", "unfollow", "like", "comment", "reply", "publish", "repost"].map((a) => <option key={a} value={a}>{a}</option>)}</select></div>
                  <div className="space-y-2"><Label>@perfil</Label><Input value={bjHandle} onChange={(e) => setBjHandle(e.target.value)} placeholder="@perfil" className="border-white/10 bg-black/30 text-white" /></div>
                  <div className="space-y-2"><Label>URL (opcional)</Label><Input value={bjUrl} onChange={(e) => setBjUrl(e.target.value)} placeholder="https://..." className="border-white/10 bg-black/30 text-white" /></div>
                </div>
                <div className="space-y-2"><Label>Texto (comentário/resposta/publicação)</Label><Textarea value={bjText} onChange={(e) => setBjText(e.target.value)} rows={2} maxLength={4000} placeholder="Texto da ação, quando houver..." className="border-white/10 bg-black/30 text-white" /></div>
                <Button disabled={(!bjHandle.trim() && !bjUrl.trim()) || bjBusy} onClick={queueBrowserJob} className="bg-cyan-500 font-bold text-slate-950 hover:bg-cyan-400"><Play className="mr-2 h-4 w-4" />{bjBusy ? "Enfileirando…" : "Executar via navegador"}</Button>
                <div className="space-y-2">
                  {(browserJobsQuery.data?.jobs || []).length === 0 && <p className="text-sm text-zinc-500">Nenhuma ação na fila do navegador ainda.</p>}
                  {(browserJobsQuery.data?.jobs || []).slice(0, 10).map((job) => <div key={job.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-white/10 bg-black/20 p-3"><div><p className="text-sm font-semibold">{job.action} · {job.network} · {job.targetHandle || job.targetUrl || "alvo"}</p><p className="text-xs text-zinc-500">{job.status}{job.resultUrl ? " · prova: " + job.resultUrl : ""}{job.error ? " · " + job.error : ""}</p></div><Badge className={job.status === "done" ? "border-emerald-400/20 bg-emerald-400/10 text-emerald-200" : job.status === "awaiting_login" ? "border-red-400/20 bg-red-400/10 text-red-200" : job.status === "failed" ? "border-red-400/20 bg-red-400/10 text-red-200" : "border-amber-400/20 bg-amber-400/10 text-amber-200"}>{job.status === "done" ? "Executado" : job.status === "awaiting_login" ? "Aguardando login" : job.status === "running" ? "Executando" : job.status === "failed" ? "Falhou" : "Na fila"}</Badge></div>)}
                </div>
              </CardContent>
            </Card>
          </div>
        )}
        {section === "community" && <div className="rounded-xl border border-sky-400/20 bg-sky-400/5 p-4 text-sm text-sky-100"><MessageSquareText className="mr-2 inline h-4 w-4" /> Comentários, respostas e mensagens ficam organizados aqui. A automação depende das permissões oficiais e da conexão da conta social.</div>}
        {["social", "community"].includes(section) && (
          <div className="space-y-4">
            <Card className="border-white/10 bg-white/[0.035] text-white">
              <CardHeader><CardTitle className="flex items-center gap-2 text-lg"><Plug className="h-5 w-5 text-cyan-300" /> Sessão do navegador por rede</CardTitle><p className="text-sm text-zinc-400">Autentique uma vez na rede, no navegador conectado. A sessão fica salva — nunca pedimos senha, token ou login de novo.</p></CardHeader>
              <CardContent className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                {(browserSessionsQuery.data?.sessions || []).map((session) => <div key={session.network} className="flex items-center justify-between gap-3 rounded-xl border border-white/10 bg-black/20 p-4"><div><p className="font-bold capitalize">{session.network}</p><p className="text-xs text-zinc-400">{session.accountLabel || "Conta não identificada"}{session.lastSeenAt ? " · visto " + new Date(session.lastSeenAt).toLocaleString("pt-BR") : ""}</p></div><Badge className={session.status === "connected" ? "border-emerald-400/20 bg-emerald-400/10 text-emerald-200" : session.status === "expired" ? "border-red-400/20 bg-red-400/10 text-red-200" : "border-white/10 bg-white/5 text-zinc-400"}>{session.status === "connected" ? "Conectada" : session.status === "expired" ? "Expirada" : "Desconhecida"}</Badge></div>)}
              </CardContent>
            </Card>
            <Card className="border-white/10 bg-white/[0.035] text-white">
              <CardHeader><CardTitle className="flex items-center gap-2 text-lg"><Play className="h-5 w-5 text-cyan-300" /> Fila do navegador</CardTitle><p className="text-sm text-zinc-400">Ações em ritmo humano (08:00–22:00 Brasília, uma por vez por rede). Use a seção Growth para enfileirar novas ações.</p></CardHeader>
              <CardContent className="space-y-2">
                {(browserJobsQuery.data?.jobs || []).length === 0 && <p className="text-sm text-zinc-500">Nenhuma ação na fila do navegador ainda.</p>}
                {(browserJobsQuery.data?.jobs || []).slice(0, 10).map((job) => <div key={job.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-white/10 bg-black/20 p-3"><div><p className="text-sm font-semibold">{job.action} · {job.network} · {job.targetHandle || job.targetUrl || "alvo"}</p><p className="text-xs text-zinc-500">{job.status}{job.resultUrl ? " · prova: " + job.resultUrl : ""}{job.error ? " · " + job.error : ""}</p></div><Badge className={job.status === "done" ? "border-emerald-400/20 bg-emerald-400/10 text-emerald-200" : job.status === "awaiting_login" ? "border-red-400/20 bg-red-400/10 text-red-200" : "border-amber-400/20 bg-amber-400/10 text-amber-200"}>{job.status}</Badge></div>)}
              </CardContent>
            </Card>
          </div>
        )}
        {section === "social" && <div className="rounded-xl border border-sky-400/20 bg-sky-400/5 p-4 text-sm text-sky-100"><Activity className="mr-2 inline h-4 w-4" /> Cadastre os canais e perfis que serão gerenciados. Publicação e coleta de métricas serão habilitadas após autenticação dos conectores.</div>}
        {section === "finance" && analyticsQuery.data && (
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {[
              ["Receitas lançadas", "R$ " + (analyticsQuery.data.sums.financeRevenue || 0).toLocaleString("pt-BR", { minimumFractionDigits: 2 })],
              ["Despesas lançadas", "R$ " + (analyticsQuery.data.sums.financeExpense || 0).toLocaleString("pt-BR", { minimumFractionDigits: 2 })],
              ["Total financeiro", "R$ " + (analyticsQuery.data.sums.financeAmount || 0).toLocaleString("pt-BR", { minimumFractionDigits: 2 })],
              ["Saldo (receitas − despesas)", "R$ " + ((analyticsQuery.data.sums.financeRevenue || 0) - (analyticsQuery.data.sums.financeExpense || 0)).toLocaleString("pt-BR", { minimumFractionDigits: 2 })],
            ].map(([label, value]) => (
              <Card key={label} className="border-white/10 bg-white/[0.035] text-white"><CardContent className="p-4"><p className="text-xs text-zinc-400">{label}</p><p className="mt-1 text-xl font-black tabular-nums">{value}</p></CardContent></Card>
            ))}
          </div>
        )}
        {section === "analytics" && (analyticsQuery.data ? (
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {[
              ["Receita potencial (oportunidades)", "R$ " + (analyticsQuery.data.sums.estimatedRevenue || 0).toLocaleString("pt-BR", { minimumFractionDigits: 2 })],
              ["Orçamento de campanhas", "R$ " + (analyticsQuery.data.sums.campaignBudget || 0).toLocaleString("pt-BR", { minimumFractionDigits: 2 })],
              ["Valor potencial (leads)", "R$ " + (analyticsQuery.data.sums.leadValue || 0).toLocaleString("pt-BR", { minimumFractionDigits: 2 })],
              ["Margem média (produtos)", (analyticsQuery.data.productMargin.averageMarginPct || 0).toFixed(1) + "% · " + analyticsQuery.data.productMargin.count + " produtos"],
            ].map(([label, value]) => (
              <Card key={label} className="border-white/10 bg-white/[0.035] text-white"><CardContent className="p-4"><p className="text-xs text-zinc-400">{label}</p><p className="mt-1 text-xl font-black tabular-nums">{value}</p></CardContent></Card>
            ))}
            <Card className="border-white/10 bg-white/[0.035] text-white sm:col-span-2"><CardContent className="p-4"><p className="text-xs text-zinc-400">Leads por etapa</p><p className="mt-1 text-sm text-zinc-200">{Object.entries(analyticsQuery.data.leadsByStage).map(([stage, total]) => stage + ": " + total).join(" · ") || "Nenhum lead ainda."}</p><p className="mt-2 text-xs text-zinc-400">Conteúdos por data</p><p className="mt-1 text-sm text-zinc-200">{Object.entries(analyticsQuery.data.contentByScheduledAt).map(([date, total]) => date + ": " + total).join(" · ") || "Nenhum conteúdo agendado."}</p></CardContent></Card>
            <Card className="border-white/10 bg-white/[0.035] text-white sm:col-span-2"><CardContent className="p-4"><p className="text-xs text-zinc-400">Registros por tipo</p><p className="mt-1 text-sm text-zinc-200">{Object.entries(analyticsQuery.data.totalsByType).map(([type, total]) => type + ": " + total).join(" · ") || "Nenhum registro."}</p><p className="mt-2 text-xs text-zinc-400">Registros por status</p><p className="mt-1 text-sm text-zinc-200">{Object.entries(analyticsQuery.data.totalsByStatus).map(([status, total]) => (statusLabels[status] || status) + ": " + total).join(" · ")}</p></CardContent></Card>
          </div>
        ) : (
          <div className="rounded-xl border border-white/10 bg-white/[0.025] p-4 text-sm text-zinc-300">Registre hipóteses e análises de desempenho. Os indicadores são calculados de verdade a partir dos registros da empresa.</div>
        ))}
        {section === "integration" && (
          <div className="space-y-4">
            <Card className="border-white/10 bg-white/[0.035] text-white">
              <CardHeader><CardTitle className="text-lg">Conectores da operação</CardTitle><p className="text-sm text-zinc-400">Status real, lido do servidor (variáveis de ambiente no Google Cloud (Secret Manager do Cloud Run)). Nenhum token ou senha é solicitado ou armazenado nesta tela.</p></CardHeader>
              {museStatusQuery.data?.muse && <div className="mx-6 -mb-2 flex flex-wrap items-center gap-3 rounded-xl border border-cyan-400/20 bg-cyan-400/5 p-4"><Bot className="h-5 w-5 text-cyan-300" /><div className="min-w-0 flex-1"><p className="font-bold">Muse Meta AI</p><p className="text-xs text-zinc-400">{museStatusQuery.data.muse.user ? `Usuário conectado: ${museStatusQuery.data.muse.user.displayName} · ` : "Sem usuário Muse conectado · "}{museStatusQuery.data.muse.configured ? (museStatusQuery.data.muse.user && museStatusQuery.data.muse.mode === "mcp" ? "Conectada via MCP · " + museStatusQuery.data.muse.model : "Conectada · " + museStatusQuery.data.muse.model) : "Ponte aguardando configuração — conecte via MCP /mcp ou endpoint compatível."}</p></div><Badge className={museStatusQuery.data.muse.configured ? "border-emerald-400/20 bg-emerald-400/10 text-emerald-200" : "border-amber-400/20 bg-amber-400/10 text-amber-200"}>{museStatusQuery.data.muse.configured ? "Configurado" : "Pendente"}</Badge><Button size="sm" variant="outline" className="border-white/15 text-white" onClick={() => setMuseConnectOpen(true)}>{museStatusQuery.data.muse.user ? "Trocar usuário Muse" : "Conectar Muse"}</Button>{museStatusQuery.data.muse.user && <Button size="sm" variant="outline" disabled={museBusy} className="border-red-400/30 text-red-200" onClick={logoutMuse}>Sair</Button>}</div>}
              <CardContent className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                {integrationList.map((item) => { const Icon = item.icon; const real = (integrationsQuery.data?.integrations || []).find((x) => x.name.toLowerCase() === item.name.toLowerCase() || x.id === item.name.toLowerCase()); return <div key={item.name} className="flex items-start gap-3 rounded-xl border border-white/10 bg-black/20 p-4"><span className="rounded-lg bg-white/5 p-2 text-cyan-300"><Icon className="h-5 w-5" /></span><div className="min-w-0 flex-1"><div className="flex flex-wrap items-center gap-2"><p className="font-bold">{item.name}</p><Badge className={real?.configured ? "border-emerald-400/20 bg-emerald-400/10 text-emerald-200" : "border-amber-400/20 bg-amber-400/10 text-amber-200"}>{real?.configured ? "Configurado" : "Pendente"}</Badge></div><p className="mt-1 text-xs text-zinc-400">{real?.detail || item.detail}</p></div></div>; })}
              </CardContent>
            </Card>
            <div className="rounded-xl border border-amber-400/20 bg-amber-400/5 p-4 text-sm text-amber-100"><AlertCircle className="mr-2 inline h-4 w-4" /> Nenhum token ou senha é solicitado ou armazenado nesta tela. As chaves devem ser adicionadas como variáveis secretas no Google Cloud (Secret Manager do Cloud Run).</div>
          </div>
        )}

        {section === "agent" && (
          <div className="space-y-4">
            <Card className="border-white/10 bg-white/[0.035] text-white">
              <CardHeader><CardTitle className="flex items-center gap-2 text-lg"><Sparkles className="h-5 w-5 text-cyan-300" /> Central de execução IA</CardTitle><p className="text-sm text-zinc-400">Roteamento entre provedores, teste de conectividade e execução dos agentes especializados.</p></CardHeader>
              <CardContent className="space-y-4">
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-2"><Label>Provedor de IA</Label><select value={aiProvider} onChange={(event) => { setAiProvider(event.target.value); setAiModel(""); }} className="h-10 w-full rounded-md border border-white/10 bg-black/40 px-3 text-sm text-white"><option value="auto">Automático · fallback entre provedores configurados</option>{(aiProvidersQuery.data?.providers || []).map((provider) => <option key={provider.id} value={provider.id} disabled={!provider.configured && !provider.anonymousFree}>{provider.name}{provider.anonymousFree ? " · gratuito público" : provider.free ? " · gratuito" : ""}{!provider.configured && !provider.anonymousFree ? " · sem credencial" : ""}</option>)}</select></div>
                  <div className="space-y-2"><Label>Modelo</Label><select value={aiModel} onChange={(event) => setAiModel(event.target.value)} disabled={aiProvider === "auto" || aiModelsQuery.isLoading} className="h-10 w-full rounded-md border border-white/10 bg-black/40 px-3 text-sm text-white"><option value="">Padrão do provedor</option>{(aiModelsQuery.data?.models || []).map((model) => <option key={model.id} value={model.id}>{model.name}{model.free ? " · grátis" : ""}</option>)}</select></div>
                  <div className="space-y-2"><Label>Agente especializado</Label><select value={aiAgent} onChange={(event) => setAiAgent(event.target.value)} className="h-10 w-full rounded-md border border-white/10 bg-black/40 px-3 text-sm text-white">{agentCatalog.map(([name]) => <option key={name} value={name}>{name}</option>)}</select></div>
                </div>
                <div className="flex flex-wrap gap-2">{(aiProvidersQuery.data?.providers || []).map((provider) => <Badge key={provider.id} className={provider.configured ? "border-emerald-400/20 bg-emerald-400/10 text-emerald-200" : "border-white/10 bg-white/5 text-zinc-400"}>{provider.name}: {provider.configured ? "configurado" : provider.anonymousFree ? "gratuito anônimo / limitado" : "aguardando credencial"}</Badge>)}</div>
                {aiProvider === "auto" && (aiProvidersQuery.data?.providers || []).some((provider) => provider.anonymousFree) && <div className="rounded-lg border border-amber-400/20 bg-amber-400/5 p-3 text-xs text-amber-100">No modo automático, os provedores configurados têm prioridade; o Kilo gratuito fica como último recurso ou pode ser selecionado diretamente, sem chave e sem créditos. O provedor informa que prompts podem ser registrados e usados para melhorar serviços. Não envie dados pessoais, dados de clientes, credenciais ou informações comerciais confidenciais nessa modalidade.</div>}{aiProvider !== "auto" && (aiProvidersQuery.data?.providers || []).find((provider) => provider.id === aiProvider)?.privacyWarning && <div className="rounded-lg border border-amber-400/20 bg-amber-400/5 p-3 text-xs text-amber-100">{(aiProvidersQuery.data?.providers || []).find((provider) => provider.id === aiProvider)?.privacyWarning}</div>}
                <div className="space-y-2"><Label>Solicitação ao agente</Label><Textarea value={aiPrompt} onChange={(event) => setAiPrompt(event.target.value)} rows={4} maxLength={12000} placeholder="Ex.: Analise oportunidades de negócio no nicho de alimentação saudável no interior de São Paulo." className="border-white/10 bg-black/30 text-white" /></div>
                <div className="flex flex-wrap gap-2"><Button disabled={!aiPrompt.trim() || aiBusy} onClick={runAiChat} className="bg-cyan-500 font-bold text-slate-950 hover:bg-cyan-400"><Sparkles className="mr-2 h-4 w-4" />{aiBusy ? "Executando..." : "Executar agente"}</Button><Button disabled={aiBusy} onClick={testAiProvider} variant="outline" className="border-white/15 text-white">Testar conexão</Button></div>
                {aiError && <div className="rounded-lg border border-red-500/20 bg-red-500/5 p-3 text-sm text-red-200">{aiError}</div>}
                {aiReply && <div className="rounded-xl border border-emerald-400/20 bg-emerald-400/5 p-4"><div className="mb-2 flex flex-wrap items-center gap-2"><Badge className="border-emerald-400/20 bg-emerald-400/10 text-emerald-200">{aiReply.providerName}</Badge><span className="text-xs text-zinc-400">{aiReply.model}</span></div><p className="whitespace-pre-wrap text-sm leading-relaxed text-zinc-100">{aiReply.message}</p></div>}
                {aiProvidersQuery.isError && <p className="text-sm text-amber-200">Não foi possível carregar o estado dos provedores. Verifique a conexão e atualize a página.</p>}
              </CardContent>
            </Card>
            <Card className="border-white/10 bg-white/[0.035] text-white">
              <CardHeader><CardTitle className="flex items-center gap-2 text-lg"><span className={"inline-block h-2.5 w-2.5 rounded-full " + (liveOn ? "bg-emerald-400" : "bg-amber-400")} /> Ao vivo {liveOn && <span className="text-xs font-bold text-emerald-300">AO VIVO</span>}</CardTitle></CardHeader>
              <CardContent className="space-y-2">
                {liveEvents.length === 0 && <p className="text-sm text-zinc-500">Nenhum evento ainda.</p>}
                {liveEvents.slice(0, 6).map((event) => <div key={event.id} className="flex items-start justify-between gap-3 border-b border-white/5 pb-2 last:border-0"><div><p className="text-sm text-zinc-200">{event.summary}</p><p className="mt-0.5 text-[11px] text-zinc-500">{event.type}</p></div><span className="shrink-0 text-[11px] text-zinc-500">{new Date(event.createdAt).toLocaleTimeString("pt-BR")}</span></div>)}
              </CardContent>
            </Card>
            <Card className="border-white/10 bg-white/[0.035] text-white">
              <CardHeader><CardTitle className="text-lg">Memória operacional do agente</CardTitle><p className="text-sm text-zinc-400">Registre regras, contexto do negócio e decisões que devem ser reutilizadas nas próximas execuções deste agente.</p></CardHeader>
              <CardContent className="space-y-3">
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-2"><Label>Chave da memória</Label><Input value={memoryKey} onChange={(event) => setMemoryKey(event.target.value)} maxLength={120} placeholder="Ex.: padrão de análise" className="border-white/10 bg-black/30 text-white" /></div>
                  <div className="space-y-2"><Label>Conteúdo</Label><Textarea value={memoryValue} onChange={(event) => setMemoryValue(event.target.value)} rows={2} maxLength={4000} placeholder="Informação persistente que o agente deve considerar..." className="border-white/10 bg-black/30 text-white" /></div>
                </div>
                <div className="flex flex-wrap items-center gap-3"><Button disabled={!memoryKey.trim() || !memoryValue.trim() || memoryBusy} onClick={saveAgentMemory} className="bg-cyan-500 font-bold text-slate-950 hover:bg-cyan-400">{memoryBusy ? "Salvando..." : "Salvar memória"}</Button>{memoryError && <span className="text-sm text-red-300">{memoryError}</span>}</div>
                <div className="space-y-2">{(aiMemoryQuery.data?.memory || []).map((item) => <div key={item.agent + ":" + item.key} className="rounded-lg border border-white/10 bg-black/20 p-3"><p className="text-xs font-bold text-cyan-200">{item.key}</p><p className="mt-1 whitespace-pre-wrap text-sm text-zinc-300">{item.value}</p></div>)}{aiMemoryQuery.isError && <p className="text-sm text-amber-200">Não foi possível carregar as memórias salvas.</p>}</div>
              </CardContent>
            </Card>
            <Card className="border-white/10 bg-white/[0.035] text-white">
              <CardHeader><CardTitle className="text-lg">Memória e histórico de execução</CardTitle><p className="text-sm text-zinc-400">As execuções ficam registradas por empresa e agente. Memórias operacionais salvas são reutilizadas no contexto das próximas execuções.</p></CardHeader>
              <CardContent className="space-y-3">
                {aiRunsQuery.isLoading && <p className="text-sm text-zinc-400">Carregando histórico...</p>}
                {aiRunsQuery.isError && <p className="text-sm text-amber-200">Histórico temporariamente indisponível.</p>}
                {!aiRunsQuery.isLoading && !aiRunsQuery.isError && (aiRunsQuery.data?.runs || []).length === 0 && <p className="text-sm text-zinc-500">Nenhuma execução registrada para este agente.</p>}
                {(aiRunsQuery.data?.runs || []).map((run) => <div key={run.id} className="rounded-lg border border-white/10 bg-black/20 p-3"><div className="flex flex-wrap items-center gap-2"><Badge className="border-cyan-400/20 bg-cyan-400/10 text-cyan-200">{run.provider}</Badge><span className="text-xs text-zinc-500">{run.model}</span><span className="ml-auto text-xs text-zinc-500">{new Date(run.createdAt).toLocaleString("pt-BR")}</span></div><p className="mt-2 text-sm font-semibold text-zinc-200">{run.prompt}</p><p className="mt-2 whitespace-pre-wrap text-sm leading-relaxed text-zinc-400">{run.response}</p></div>)}
              </CardContent>
            </Card>
            <Card className="border-white/10 bg-white/[0.035] text-white">
              <CardHeader><CardTitle className="text-lg">Catálogo de agentes especializados</CardTitle><p className="text-sm text-zinc-400">Os agentes compartilham o roteador de IA e recebem instruções específicas por função.</p></CardHeader>
              <CardContent className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                {agentCatalog.map(([name, detail]) => <div key={name} className="rounded-xl border border-white/10 bg-black/20 p-4"><div className="flex items-center gap-2"><Bot className="h-4 w-4 text-cyan-300" /><p className="font-bold">{name}</p><Badge className="ml-auto border-emerald-400/20 bg-emerald-400/10 text-emerald-200">Agente pronto</Badge></div><p className="mt-2 text-xs text-zinc-400">{detail}</p></div>)}
              </CardContent>
            </Card>
          </div>
        )}

        {section === "content" && (
          <Card className="border-white/10 bg-white/[0.035] text-white">
            <CardHeader><CardTitle className="flex items-center gap-2 text-lg"><Sparkles className="h-5 w-5 text-cyan-300" /> Gerar com IA (PAE)</CardTitle><p className="text-sm text-zinc-400">Conteúdo com Ponto em Comum, Algo Novo e Emoção Primária, CTA e link de afiliado. Vira rascunho: revise e aprove o checklist antes de publicar. Limite do pilar: 3 conteúdos/dia por canal.</p></CardHeader>
            <CardContent className="space-y-3">
              <div className="grid gap-3 sm:grid-cols-3">
                <div className="space-y-2"><Label>Tema</Label><Input value={genTopic} onChange={(e) => setGenTopic(e.target.value)} placeholder="Tema do conteúdo" className="border-white/10 bg-black/30 text-white" /></div>
                <div className="space-y-2"><Label>Formato</Label><select value={genFormat} onChange={(e) => setGenFormat(e.target.value)} className="h-10 w-full rounded-md border border-white/10 bg-black/40 px-3 text-sm text-white">{["post", "reel", "video", "gif", "carrossel", "artigo", "story"].map((f) => <option key={f} value={f}>{f}</option>)}</select></div>
                <div className="space-y-2"><Label>Canal</Label><Input value={genChannel} onChange={(e) => setGenChannel(e.target.value)} placeholder="Instagram, TikTok..." className="border-white/10 bg-black/30 text-white" /></div>
              </div>
              <Button disabled={!genTopic.trim() || genBusy} onClick={runGenerateContent} className="bg-cyan-500 font-bold text-slate-950 hover:bg-cyan-400"><Sparkles className="mr-2 h-4 w-4" />{genBusy ? "Gerando…" : "Gerar com IA"}</Button>
            </CardContent>
          </Card>
        )}
        {section === "automation" && (
          <Card className="border-white/10 bg-white/[0.035] text-white">
            <CardHeader><CardTitle className="flex items-center gap-2 text-lg"><Layers3 className="h-5 w-5 text-cyan-300" /> Automações reais</CardTitle><p className="text-sm text-zinc-400">O scheduler roda a cada 60s e executa as automações ativas no horário. Modo navegador: a IA propõe ações e elas vão para a fila do navegador (08:00–22:00, ritmo humano). Modo API: só executa se houver conector oficial configurado.</p></CardHeader>
            <CardContent className="space-y-4">
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-2"><Label>Nome</Label><Input value={autoName} onChange={(e) => setAutoName(e.target.value)} placeholder="Ex.: Fila diária de growth" className="border-white/10 bg-black/30 text-white" /></div>
                <div className="space-y-2"><Label>Agente</Label><select value={autoAgent} onChange={(e) => setAutoAgent(e.target.value)} className="h-10 w-full rounded-md border border-white/10 bg-black/40 px-3 text-sm text-white">{agentCatalog.map(([name]) => <option key={name} value={name}>{name}</option>)}</select></div>
                <div className="space-y-2"><Label>Destino</Label><select value={autoTarget} onChange={(e) => setAutoTarget(e.target.value)} className="h-10 w-full rounded-md border border-white/10 bg-black/40 px-3 text-sm text-white">{["opportunity", "product", "content", "growth", "lead", "campaign"].map((t) => <option key={t} value={t}>{t}</option>)}</select></div>
                <div className="space-y-2"><Label>Intervalo (min, 15–1440)</Label><Input type="number" value={autoInterval} onChange={(e) => setAutoInterval(e.target.value)} className="border-white/10 bg-black/30 text-white" /></div>
                <div className="space-y-2"><Label>Modo de execução</Label><select value={autoMode} onChange={(e) => setAutoMode(e.target.value)} className="h-10 w-full rounded-md border border-white/10 bg-black/40 px-3 text-sm text-white"><option value="internal">Interno (gerar/analisar na Aura)</option><option value="browser">Navegador (fila em ritmo humano)</option><option value="api">API oficial (quando houver conector)</option></select></div>
              </div>
              <div className="space-y-2"><Label>Prompt da automação</Label><Textarea value={autoPrompt} onChange={(e) => setAutoPrompt(e.target.value)} rows={3} maxLength={4000} placeholder="O que a automação deve fazer a cada ciclo..." className="border-white/10 bg-black/30 text-white" /></div>
              <div className="flex flex-wrap items-center gap-3">
                <Button disabled={!autoName.trim() || !autoPrompt.trim() || autoBusy} onClick={createAutomation} className="bg-cyan-500 font-bold text-slate-950 hover:bg-cyan-400"><Plus className="mr-2 h-4 w-4" />{autoBusy ? "Criando…" : "Criar automação"}</Button>
                <label className="flex items-center gap-2 text-sm text-zinc-300"><input type="checkbox" checked={autoEnabled} onChange={(e) => setAutoEnabled(e.target.checked)} /> Ativa</label>
              </div>
              <div className="space-y-2">
                {automationsQuery.isLoading && <p className="text-sm text-zinc-400">Carregando automações…</p>}
                {(automationsQuery.data?.automations || []).length === 0 && !automationsQuery.isLoading && <p className="text-sm text-zinc-500">Nenhuma automação ainda. Crie a primeira acima.</p>}
                {(automationsQuery.data?.automations || []).map((automation) => <div key={automation.id} className="flex flex-col gap-2 rounded-xl border border-white/10 bg-black/20 p-4 sm:flex-row sm:items-center sm:justify-between"><div className="min-w-0"><p className="font-bold">{automation.name}</p><p className="mt-1 text-xs text-zinc-400">{automation.agent} · destino {automation.targetType} · a cada {automation.intervalMinutes} min · modo {automation.executionMode}{automation.lastStatus ? " · última: " + automation.lastStatus : ""}{automation.nextRunAt ? " · próxima: " + new Date(automation.nextRunAt).toLocaleString("pt-BR") : ""}</p><p className="mt-1 line-clamp-2 text-xs text-zinc-500">{automation.prompt}</p></div><div className="flex shrink-0 flex-wrap gap-2"><Button size="sm" variant="outline" disabled={autoBusy} className="border-white/10 text-zinc-200" onClick={() => runAutomationNow(automation.id)}><Play className="mr-1 h-4 w-4" /> Executar agora</Button><Button size="sm" variant="outline" className="border-white/10 text-zinc-200" onClick={() => patchAutomation(automation.id, { enabled: !automation.enabled })}>{automation.enabled ? "Desligar" : "Ligar"}</Button><Button size="sm" variant="ghost" className="text-red-300 hover:bg-red-500/10 hover:text-red-200" onClick={() => { if (window.confirm("Excluir esta automação?")) { void fetch("/api/marketing/automations/" + automation.id, { method: "DELETE", credentials: "include" }).then(() => queryClient.invalidateQueries({ queryKey: ["/api/marketing/automations"] })); } }}><Trash2 className="h-4 w-4" /></Button></div></div>)}
              </div>
            </CardContent>
          </Card>
        )}
        {section === "pillar" && (
          <div className="space-y-4">
            <Card className="border-cyan-400/20 bg-cyan-400/[0.04] text-white">
              <CardHeader><CardTitle className="flex items-center gap-2 text-lg"><ShieldCheck className="h-5 w-5 text-cyan-300" /> Pilar principal do módulo</CardTitle><p className="text-sm text-zinc-400">100% das regras de marketing já criadas valem como comportamento padrão da Central de Marketing IA — não são uma lista solta: são defaults e validações dentro do módulo.</p></CardHeader>
              <CardContent className="space-y-3">
                {pillarQuery.data?.museUser ? (
                  <div className="rounded-xl border border-emerald-400/20 bg-emerald-400/5 p-4 text-sm">
                    <p className="font-bold text-emerald-100">Regras pareadas em tempo real com {pillarQuery.data.museUser.displayName}</p>
                    <p className="mt-0.5 text-xs text-zinc-400">{pillarQuery.data.pairedRules} de {pillarQuery.data.pairedRulesTotal} regras pareadas com este usuário Muse (PAE, limites diários, janelas, produtos afiliados por perfil).</p>
                    {pillarQuery.data.lastTransfer && <p className="mt-0.5 text-xs text-zinc-400">Última transferência: {pillarQuery.data.lastTransfer.rulesCopied} regras copiadas{typeof pillarQuery.data.lastTransfer.fromUserId === "number" ? ` do usuário #${pillarQuery.data.lastTransfer.fromUserId}` : " das regras padrão do pilar"}{pillarQuery.data.lastTransfer.rulesConflicted ? `, ${pillarQuery.data.lastTransfer.rulesConflicted} já existiam e foram mantidas` : ""} em {new Date(pillarQuery.data.lastTransfer.createdAt).toLocaleString("pt-BR")}.</p>}
                  </div>
                ) : (
                  pillarQuery.data && <div className="rounded-xl border border-amber-400/20 bg-amber-400/5 p-4 text-sm text-amber-100">Nenhum usuário Muse conectado — abaixo estão as regras padrão do pilar, ainda não pareadas a um usuário. Ao conectar um usuário Muse, elas são transferidas para ele em tempo real.</div>
                )}
                {pillarQuery.isLoading && <p className="text-sm text-zinc-400">Carregando regras do pilar…</p>}
                {pillarQuery.isError && <p className="text-sm text-amber-200">Não foi possível carregar o status do pilar.</p>}
                {(pillarQuery.data?.rules || []).map((rule) => <div key={rule.id} className="rounded-xl border border-white/10 bg-black/20 p-4"><div className="flex flex-wrap items-center gap-2"><p className="font-bold">{rule.title}</p><Badge className="border-emerald-400/20 bg-emerald-400/10 text-emerald-200">Ativa</Badge></div><p className="mt-1 text-sm text-zinc-400">{rule.detail}</p><p className="mt-1 text-xs text-zinc-500">Aplicada em: {rule.enforcedIn}</p></div>)}
              </CardContent>
            </Card>
            {pillarQuery.data && (
              <div className="grid gap-3 md:grid-cols-2">
                <Card className="border-white/10 bg-white/[0.035] text-white"><CardHeader><CardTitle className="text-lg">Hoje (Brasília, agora {pillarQuery.data.now.saoPauloHour}h)</CardTitle></CardHeader><CardContent className="space-y-1 text-sm text-zinc-300"><p>Janela permitida: {pillarQuery.data.windows.allowed} · janelas boas: {pillarQuery.data.windows.good.join(" e ")}</p><p>{pillarQuery.data.now.allowedNow ? "Dentro da janela de execução." : "Fora da janela (08:00–22:00) — ações aguardam."}{pillarQuery.data.now.goodWindowNow ? " Agora é janela boa." : ""}</p><p>Vídeos/GIFs hoje: {pillarQuery.data.videosToday} (meta: pelo menos 1 por perfil)</p><p>Última vigilância: {pillarQuery.data.lastVigilanceAt ? new Date(pillarQuery.data.lastVigilanceAt).toLocaleString("pt-BR") : "ainda não executada"} · próxima: {pillarQuery.data.nextVigilanceAt ? new Date(pillarQuery.data.nextVigilanceAt).toLocaleString("pt-BR") : "—"}</p>{pillarQuery.data.locks.map((item) => <p key={item.network} className="text-amber-200">Trava ativa em {item.network} até {new Date(item.lock.lockedUntil).toLocaleString("pt-BR")}: {item.lock.reason}</p>)}</CardContent></Card>
                <Card className="border-white/10 bg-white/[0.035] text-white"><CardHeader><CardTitle className="text-lg">Produtos afiliados por perfil</CardTitle><p className="text-sm text-zinc-400">Materiais dos produtores (Hotmart/TikTok Shop). Se surgir um produto melhor no mesmo nicho, troque o produto — sem criar outro perfil.</p></CardHeader><CardContent className="space-y-2">{pillarQuery.data.affiliateProducts.map((item) => <div key={item.profile} className="rounded-lg border border-white/10 bg-black/20 p-3"><p className="text-sm font-bold">{item.profile}</p><p className="text-xs text-zinc-400">{item.product} · {item.channel}</p></div>)}</CardContent></Card>
              </div>
            )}
          </div>
        )}
        {!["overview", "integration", "agent", "pillar"].includes(section) && (
          <Card className="border-white/10 bg-white/[0.035] text-white">
            <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div><CardTitle className="text-lg">{activeSection?.label || "Registros"}</CardTitle><p className="mt-1 text-sm text-zinc-400">Registros vinculados à empresa e à conta autenticada na Aura System.</p></div>
              <div className="flex flex-wrap gap-2"><div className="relative"><Search className="absolute left-3 top-2.5 h-4 w-4 text-zinc-500" /><Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Buscar registros..." className="w-full border-white/10 bg-black/30 pl-9 text-white sm:w-56" /></div><Button className="bg-cyan-500 font-bold text-slate-950 hover:bg-cyan-400" onClick={openCreate}><Plus className="mr-2 h-4 w-4" /> Novo</Button></div>
            </CardHeader>
            <CardContent className="space-y-3">
              {recordsQuery.isLoading && <div className="py-10 text-center text-sm text-zinc-400">Carregando registros...</div>}
              {recordsQuery.isError && <div className="rounded-lg border border-red-500/20 bg-red-500/5 p-4 text-sm text-red-200">{(recordsQuery.error as Error).message}</div>}
              {!recordsQuery.isLoading && !recordsQuery.isError && filteredRecords.length === 0 && <div className="py-12 text-center"><div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-white/5"><Search className="h-5 w-5 text-zinc-400" /></div><p className="font-semibold">Nenhum registro encontrado</p><p className="mt-1 text-sm text-zinc-500">Cadastre o primeiro item desta área para iniciar o histórico.</p></div>}
              {filteredRecords.map((record) => <div key={record.id} className="flex flex-col gap-3 rounded-xl border border-white/10 bg-black/20 p-4 sm:flex-row sm:items-start sm:justify-between"><div className="min-w-0"><div className="flex flex-wrap items-center gap-2"><p className="font-bold">{record.title}</p><Badge className={statusColors[record.status] || "border-white/10 bg-white/5 text-zinc-300"}>{statusLabels[record.status] || record.status}</Badge></div><p className="mt-1 whitespace-pre-wrap text-sm text-zinc-400">{String(record.payload?.description || "")}</p>{Object.entries(record.payload || {}).some(([key, value]) => key !== "description" && value !== null && value !== undefined && String(value).trim() !== "") && <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-zinc-400">{Object.entries(record.payload || {}).filter(([key, value]) => key !== "description" && value !== null && value !== undefined && String(value).trim() !== "").map(([key, value]) => <span key={key}><strong className="text-zinc-300">{fieldLabels[key] || key}:</strong> {String(value)}</span>)}</div>}<p className="mt-2 text-[11px] text-zinc-600">Criado em {new Date(record.createdAt).toLocaleString("pt-BR")}</p></div><div className="flex shrink-0 gap-2"><Button size="sm" variant="outline" className="border-white/10 text-zinc-200" onClick={() => openEdit(record)}><Pencil className="h-4 w-4" /></Button><Button size="sm" variant="outline" disabled={updateMutation.isPending} className="border-white/10 text-zinc-200" onClick={() => updateMutation.mutate({ id: record.id, nextStatus: record.status === "completed" ? "planned" : "completed" })}>{record.status === "completed" ? "Reabrir" : "Concluir"}</Button>{section === "opportunity" && <Button size="sm" variant="outline" disabled={scoreBusyId === record.id} className="border-cyan-400/30 text-cyan-200" onClick={() => scoreOpportunity(record.id)}><Sparkles className="h-4 w-4" />{scoreBusyId === record.id ? "Pontuando…" : "Pontuar com IA"}</Button>}{section === "content" && String((record.payload as any)?.reviewStatus || "") !== "approved" && <Button size="sm" variant="outline" className="border-emerald-400/30 text-emerald-200" onClick={() => reviewContent(record.id, true)}>Aprovar revisão (PAE/CTA/link/arte/pesquisa)</Button>}<Button size="sm" variant="ghost" disabled={deleteMutation.isPending} className="text-red-300 hover:bg-red-500/10 hover:text-red-200" onClick={() => { if (window.confirm("Excluir este registro?")) deleteMutation.mutate(record.id); }}><Trash2 className="h-4 w-4" /></Button></div></div>)}
            </CardContent>
          </Card>
        )}
        <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-500"><CheckCircle2 className="h-4 w-4 text-emerald-400" /> Área isolada dos demais módulos da Aura System <span className="text-zinc-700">•</span> dados segregados por empresa <span className="text-zinc-700">•</span> sem execução externa enquanto conectores estiverem pendentes</div>
      </div>

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="border-white/10 bg-[#10141c] text-white sm:max-w-lg">
          <DialogHeader><DialogTitle>{editingRecord ? "Editar registro" : "Novo registro"} · {activeSection?.label}</DialogTitle><DialogDescription className="text-zinc-400">Os dados serão salvos no banco da Aura System, vinculados à empresa atual.</DialogDescription></DialogHeader>
          <div className="space-y-4 py-2">
            <div className="space-y-2"><Label htmlFor="marketing-title">Título</Label><Input id="marketing-title" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={180} placeholder="Ex.: Oportunidade no nicho de alimentação" className="border-white/10 bg-black/30 text-white" /></div>
            <div className="space-y-2"><Label htmlFor="marketing-description">Descrição e observações</Label><Textarea id="marketing-description" value={description} onChange={(e) => setDescription(e.target.value)} rows={4} maxLength={8000} placeholder="Contexto, hipótese, público, custos, próximos passos..." className="border-white/10 bg-black/30 text-white" /></div>
            {(fieldDefinitions[section] || []).map((field) => <div key={field.id} className="space-y-2"><Label htmlFor={"marketing-field-" + field.id}>{field.label}</Label><Input id={"marketing-field-" + field.id} type={field.type || "text"} value={fieldValues[field.id] || ""} onChange={(e) => setFieldValues((current) => ({ ...current, [field.id]: e.target.value }))} placeholder={field.placeholder} className="border-white/10 bg-black/30 text-white" /></div>)}
            <div className="space-y-2"><Label>Status</Label><div className="flex flex-wrap gap-2">{["draft", "planned", "active", "paused", "completed"].map((value) => <Button key={value} type="button" size="sm" variant={status === value ? "default" : "outline"} className={status === value ? "bg-cyan-500 text-slate-950" : "border-white/10 text-zinc-300"} onClick={() => setStatus(value)}>{statusLabels[value]}</Button>)}</div></div>
          </div>
          <div className="flex justify-end gap-2"><Button variant="ghost" onClick={() => setCreateOpen(false)} className="text-zinc-300">Cancelar</Button><Button disabled={!title.trim() || createMutation.isPending || editMutation.isPending} onClick={() => editingRecord ? editMutation.mutate() : createMutation.mutate()} className="bg-cyan-500 font-bold text-slate-950 hover:bg-cyan-400">{createMutation.isPending || editMutation.isPending ? "Salvando..." : editingRecord ? "Salvar alterações" : "Salvar registro"}</Button></div>
        </DialogContent>
      </Dialog>
      <Dialog open={museConnectOpen} onOpenChange={setMuseConnectOpen}>
        <DialogContent className="border-white/10 bg-[#10141c] text-white sm:max-w-lg">
          <DialogHeader><DialogTitle>Conectar Muse Meta AI</DialogTitle><DialogDescription className="text-zinc-400">Conecta o usuário Muse de quem está logado na Aura. O conector é criado automaticamente e as regras pareadas são transferidas para esse usuário em tempo real — nenhuma chave é digitada aqui.</DialogDescription></DialogHeader>
          <div className="space-y-4 py-2">
            <ol className="list-decimal space-y-2 pl-5 text-sm text-zinc-200">
              <li><strong>Conecte a Muse ao MCP da Aura</strong> em /mcp com OAuth (escopos aura.read para leitura e aura.execute para ações).</li>
              <li><strong>Escolha o modo:</strong> MCP (a Muse opera a Aura pelas tools do MCP) ou endpoint compatível (configure MUSE_BASE_URL e MUSE_API_KEY como variáveis de ambiente no Google Cloud (Secret Manager do Cloud Run) — a chave nunca passa por esta tela).</li>
              <li><strong>Conecte como este usuário</strong> abaixo: o conector da Marketing IA é criado automaticamente para ele e as regras pareadas (PAE, limites, janelas, produtos afiliados) são transferidas para ele na hora. Se outro usuário estava conectado, ele é desconectado — sem apagar as regras dele.</li>
            </ol>
            <div className="space-y-2"><Label>Modo</Label><select value={museMode} onChange={(e) => setMuseMode(e.target.value)} className="h-10 w-full rounded-md border border-white/10 bg-black/40 px-3 text-sm text-white"><option value="mcp">MCP da Aura (/mcp com OAuth)</option><option value="compat">Endpoint OpenAI-compatible (variáveis no Google Cloud)</option></select></div>
            {museMode === "compat" && <div className="space-y-2"><Label>Base URL do endpoint (opcional — o padrão vem do servidor)</Label><Input value={museBaseUrl} onChange={(e) => setMuseBaseUrl(e.target.value)} placeholder="https://..." className="border-white/10 bg-black/30 text-white" /></div>}
            <div className="space-y-2"><Label>Modelo</Label><Input value={museModel} onChange={(e) => setMuseModel(e.target.value)} placeholder="muse-spark-1.3" className="border-white/10 bg-black/30 text-white" /></div>
            <div className="rounded-lg border border-amber-400/20 bg-amber-400/5 p-3 text-xs text-amber-100">Nunca cole chave, token ou senha nesta tela. As chaves vivem como variáveis secretas no Google Cloud (Secret Manager do Cloud Run).</div>
            {museMsg && <p className="text-sm text-cyan-100">{museMsg}</p>}
            {museTest && <div className={museTest.ok ? "rounded-xl border border-emerald-400/30 bg-emerald-400/10 p-3 text-sm text-emerald-100" : "rounded-xl border border-red-400/30 bg-red-400/10 p-3 text-sm text-red-100"}><p className="font-bold">{museTest.ok ? "Teste de conexão OK" : "Teste de conexão falhou"} · {museTest.at}</p><p className="mt-0.5 text-xs">{museTest.message}</p></div>}
          </div>
          <div className="flex justify-end gap-2"><Button variant="ghost" onClick={() => setMuseConnectOpen(false)} className="text-zinc-300">Fechar</Button><Button disabled={museBusy} onClick={testMuse} variant="outline" className="border-white/15 text-white">Testar conexão</Button><Button disabled={museBusy} onClick={saveMuseConnect} className="bg-cyan-500 font-bold text-slate-950 hover:bg-cyan-400">{museBusy ? "Conectando…" : "Conectar como este usuário"}</Button></div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
