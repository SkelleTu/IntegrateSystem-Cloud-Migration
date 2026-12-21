// Helpers tipados da API do Terminal (Aura) — todas as chamadas com credentials: "include".
// Erros do backend são convertidos em mensagens em PT para exibição direta na tela.

export type Broker = "deriv" | "binance";
export type Direction = "buy" | "sell";
export type Timeframe = "ticks" | "1m" | "5m" | "15m" | "30m" | "1h" | "4h" | "1d";
export type StrategyAsset = "BTC" | "ETH" | "SOL";

export interface TerminalUser { id: string | number; email: string; role: string }
export interface DerivAccount { id: string; type: string; currency: string; balance: number }
export interface BinanceBalance { asset: string; free: number; locked: number }
export interface TerminalStatus {
  user: TerminalUser;
  masterKeyConfigured: boolean;
  /** Login "Entrar com a Deriv" ativado no servidor (só o booleano). */
  derivOAuthConfigured?: boolean;
  brokers: {
    deriv: {
      connected: boolean;
      accounts: DerivAccount[];
      selectedAccountId: string | null;
      /** "oauth" = login na Deriv; "pat" = token manual. */
      authType?: "pat" | "oauth" | null;
      /** Vencimento do login OAuth (ISO), quando houver. */
      expiresAt?: string | null;
      /** Login OAuth vencido/revogado: precisa reconectar. */
      needsReconnect?: boolean;
      stale?: boolean;
      refreshError?: string | null;
    };
    binance: {
      connected: boolean;
      balances: BinanceBalance[];
      geoBlocked: boolean;
      testnet?: boolean;
      canTrade?: boolean | null;
      /** true = saque ligado na chave conectada (alerta de segurança). */
      canWithdraw?: boolean | null;
    };
  };
}

/** Início do login Deriv OAuth (navegação de página inteira). */
export const DERIV_OAUTH_START_URL = "/api/terminal/brokers/deriv/oauth/start";
/** Página oficial de chaves de API da Binance (conexão guiada). */
export const BINANCE_API_MANAGEMENT_URL =
  "https://www.binance.com/en/my/settings/api-management";

export interface SymbolInfo { symbol: string; display: string; marketOpen: boolean }
export interface SymbolGroup { name: string; symbols: SymbolInfo[] }
export interface Candle { time: number; open: number; high: number; low: number; close: number; volume: number }
export interface Ticker { symbol: string; price: number; changePct: number | null }
export interface Quote { quoteId: string; askPrice: number; payout: number }
export interface Position {
  id: string; symbol: string; direction: string; stake: number;
  entryPrice: number | null; currentPrice: number | null; profit: number | null; strategy: string; status: string;
}

export interface ProfitBar { label: string; profit: number; pct: number }
export interface PieSlice { label: string; value: number; pct: number }
export interface ProfitOperation {
  id?: string | number; symbol?: string; asset?: string; broker?: string; account?: string;
  strategy?: string; direction?: string; stake?: number; profit?: number; result?: string;
  status?: string; openedAt?: string; closedAt?: string; createdAt?: string; time?: string | number;
}
export interface Goals {
  daily: number | null; weekly: number | null; monthly: number | null;
  autoGoals?: boolean; source?: "automatico" | "manual";
  bankroll?: { balance: number; broker: string; currency: string } | null;
  bankrollStatus?: "ok" | "aguardando-banca" | "manual";
  goalPcts?: { daily: number; weekly: number; monthly: number };
  manual?: { daily: number | null; weekly: number | null; monthly: number | null };
}
export interface ProfitResponse {
  summary: { realized: number; open: number; count: number };
  kpis: { winRate: number; returnPct: number; average: number; biggestWin: number; biggestLoss: number; profitFactor: number };
  series: { time: number | string; cumulative: number }[];
  barsMinute: ProfitBar[]; barsHour: ProfitBar[]; barsDay: ProfitBar[];
  pie: { result: PieSlice[]; strategy: PieSlice[]; broker: PieSlice[]; asset: PieSlice[] };
  operations: ProfitOperation[];
  goals: Goals;
  notes: string[];
}
export interface ProfitFilters {
  period: string; broker?: string; account?: string; symbol?: string;
  strategy?: string; result?: string; from?: string; to?: string;
}

export interface StrategySettings {
  capital: number | null; riskPct: number; enabled: boolean; warning?: string;
  autoConfig?: boolean; source?: "automatico" | "manual";
  manualCapital?: number | null;
  bankroll?: { balance: number; broker: string; accountId: string | null; currency: string } | null;
  bankrollStatus?: "ok" | "aguardando-banca" | "manual";
  effective?: {
    capital: number | null; riskPct: number; riskAmount: number | null;
    stake: number | null; dailyLossLimit: number | null; dailyLossLimitPct: number;
    goals: { daily: number | null; weekly: number | null; monthly: number | null };
    goalPcts: { daily: number; weekly: number; monthly: number };
  };
}
export interface StrategyLog { id: string | number; asset: string; level: string; message: string; createdAt: string }
export interface VerdictCheck { label: string; ok: boolean; detail: string }
export interface StrategyVerdict {
  asset: string; strategy: string; createdAt: string; sessionOpen: boolean;
  summary: string; checklist: VerdictCheck[]; signal: string | null; missingTrigger: string | null;
}
export interface StrategyState {
  sessionOpen: boolean; opsToday: number; lossesToday: number;
  pausedUntil: string | null; canTrade: boolean; reasons: string[];
  autoConfig?: boolean; configSource?: "automatico" | "manual";
  bankroll?: number | null;
  bankrollStatus?: "ok" | "aguardando-banca" | "manual";
  pnlToday?: number; dailyLossLimit?: number | null;
}

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) { super(message); this.status = status; }
}

function mensagemErro(status: number, corpo: unknown): string {
  if (corpo && typeof corpo === "object") {
    const o = corpo as Record<string, unknown>;
    for (const chave of ["error", "message", "detail"]) {
      if (typeof o[chave] === "string" && o[chave]) return o[chave] as string;
    }
  }
  if (status === 401) return "Sessão expirada. Entre novamente na Aura.";
  if (status === 403) return "Sem permissão para esta ação.";
  if (status === 404) return "Recurso não encontrado no servidor.";
  if (status === 429) return "Muitas requisições — aguarde alguns segundos.";
  if (status >= 500) return "Erro no servidor do terminal. Tente de novo em instantes.";
  return `Falha na requisição (HTTP ${status}).`;
}

async function requisitar<T>(caminho: string, init?: RequestInit): Promise<T> {
  let resposta: Response;
  try {
    resposta = await fetch(caminho, {
      credentials: "include",
      headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
      ...init,
    });
  } catch {
    throw new ApiError("Sem conexão com o servidor do terminal.", 0);
  }
  const texto = await resposta.text();
  let corpo: unknown = null;
  if (texto) { try { corpo = JSON.parse(texto) as unknown; } catch { corpo = null; } }
  if (!resposta.ok) throw new ApiError(mensagemErro(resposta.status, corpo), resposta.status);
  return corpo as T;
}

const get = <T>(caminho: string) => requisitar<T>(caminho, { method: "GET" });
const post = <T>(caminho: string, corpo?: unknown) =>
  requisitar<T>(caminho, { method: "POST", body: corpo === undefined ? undefined : JSON.stringify(corpo) });
const put = <T>(caminho: string, corpo: unknown) =>
  requisitar<T>(caminho, { method: "PUT", body: JSON.stringify(corpo) });

function qs(params: Record<string, string | number | undefined | null>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : "";
}

// --- Status e corretoras ---
export const buscarStatus = () => get<TerminalStatus>("/api/terminal/status");
export const conectarDeriv = (pat: string, appId?: string) =>
  post<{ ok: boolean }>("/api/terminal/brokers/deriv/connect", appId ? { pat, appId } : { pat });
export const desconectarDeriv = () => post<{ ok: boolean }>("/api/terminal/brokers/deriv/disconnect");
export const selecionarContaDeriv = (accountId: string) =>
  post<{ ok: boolean }>("/api/terminal/brokers/deriv/select-account", { accountId });
export const conectarBinance = (apiKey: string, apiSecret: string, testnet: boolean) =>
  post<{ ok: boolean; warnings?: string[] }>("/api/terminal/brokers/binance/connect", { apiKey, apiSecret, testnet });
export const desconectarBinance = () => post<{ ok: boolean }>("/api/terminal/brokers/binance/disconnect");

// --- Mercado ---
export const buscarSimbolos = (broker: Broker) =>
  get<{ groups: SymbolGroup[] }>(`/api/terminal/symbols${qs({ broker })}`);
export const buscarCandles = (broker: Broker, symbol: string, timeframe: Timeframe, count = 300) =>
  get<{ candles: Candle[] }>(`/api/terminal/candles${qs({ broker, symbol, timeframe, count })}`);
export const buscarTicker = (broker: Broker, symbol: string) =>
  get<Ticker>(`/api/terminal/ticker${qs({ broker, symbol })}`);

// --- Canal de abertura Deriv (preparado antes do clique) ---
export interface ChannelState {
  accountId: string | null;
  ready: boolean;
  preparing: boolean;
  preparedAt: string | null;
  lastError: string | null;
  lastOpeningLatencyMs: number | null;
  lastProposalMs: number | null;
  lastBuyMs: number | null;
}
export interface TradeTimings {
  preparationMs?: number | null;
  proposalMs?: number | null;
  buyMs?: number | null;
  sellMs?: number | null;
  totalMs?: number | null;
  channelReadyBefore?: boolean | null;
}
export interface ManualTradeResponse {
  ok: boolean;
  id?: string;
  contractId?: string | number;
  balance?: number | null;
  balanceAfter?: number | null;
  accountBalance?: number | null;
  currency?: string;
  timings?: TradeTimings;
  channel?: ChannelState;
}
export interface DemoProofResponse {
  ok: boolean;
  contractId: string | number;
  timings: {
    preparationMs: number;
    proposalMs: number;
    buyMs: number;
    sellMs: number;
    totalMs: number;
    channelReadyBefore: boolean;
  };
}
// GET sem parâmetro prepara o canal; ?prepare=0 é só leitura do estado.
export const buscarCanal = (preparar = true) =>
  get<ChannelState>(preparar ? "/api/terminal/channel" : "/api/terminal/channel?prepare=0");
export const provarDemo = (signal?: AbortSignal) =>
  requisitar<DemoProofResponse>("/api/terminal/trade/demo-proof", { method: "POST", signal });

// --- Saúde da automação (análise, monitor, risco, canal, contas) ---
export interface AutomationHealthVerdict {
  asset: string; verdict: string; summary: string; sessionOpen: boolean; createdAt: string;
}
export interface AutomationHealthRisk {
  canTrade?: boolean; sessionOpen?: boolean; pausedUntil?: string | null;
  opsToday?: number; lossesToday?: number; pnlToday?: number;
  dailyLossLimit?: number | null; bankroll?: number | null; reasons?: string[];
  [key: string]: unknown;
}
export interface AutomationHealthAccount extends Partial<DerivAccount> {
  accountId?: string; selected?: boolean;
  [key: string]: unknown;
}
export interface AutomationHealth {
  generatedAt: string;
  analysis: {
    running: boolean;
    lastRoundStartedAt: string | null;
    lastRoundCompletedAt: string | null;
    lastRoundError: string | null;
    nextRoundAt: string | null;
    stuck: boolean;
    recoveries: number;
    lastVerdicts: AutomationHealthVerdict[];
  };
  monitor: { alive: boolean; lastCycleAt: string | null; running: boolean };
  risk: AutomationHealthRisk;
  positions: { openManaged: number };
  testStrategy?: TestStrategyState | null;
  copyTest?: CopyTestState | null;
  sessionOverride?: OriginalSessionOverrideState | null;
  channel: ChannelState;
  accounts: AutomationHealthAccount[];
  selectedAccountId: string | null;
}
export const buscarSaudeAutomacao = () =>
  get<AutomationHealth>("/api/terminal/automation/health");

// --- Boleta e posições ---
export const cotar = (broker: Broker, symbol: string, direction: Direction, stake: number) =>
  post<Quote>("/api/terminal/quote", { broker, symbol, direction, stake });
export const executarManual = (
  broker: Broker, symbol: string, direction: Direction, stake: number,
  quoteId?: string, signal?: AbortSignal,
) =>
  requisitar<ManualTradeResponse>("/api/terminal/trade/manual", {
    method: "POST",
    signal,
    body: JSON.stringify(quoteId ? { broker, symbol, direction, stake, quoteId } : { broker, symbol, direction, stake }),
  });
export const buscarPosicoes = (broker: Broker) =>
  get<{ positions: Position[] }>(`/api/terminal/positions${qs({ broker })}`);
export const fecharPosicao = (broker: Broker, id: string) =>
  post<{ ok: boolean }>("/api/terminal/positions/close", { broker, id });

// --- Lucro e metas ---
export const buscarLucro = (f: ProfitFilters) =>
  get<ProfitResponse>(`/api/terminal/profit${qs({
    period: f.period, broker: f.broker, account: f.account, symbol: f.symbol,
    strategy: f.strategy, result: f.result, from: f.from, to: f.to,
  })}`);
export const buscarMetas = () => get<Goals>("/api/terminal/goals");
export const salvarMetas = (goals: { daily: number | null; weekly: number | null; monthly: number | null; autoGoals?: boolean }) =>
  put<Goals>("/api/terminal/goals", goals);

// --- Estratégia (Bit Action / Sola Action) ---
export const buscarConfigEstrategia = () => get<StrategySettings>("/api/terminal/strategy/settings");
export const salvarConfigEstrategia = (s: { capital?: number | null; riskPct?: number; autoConfig?: boolean; enabled?: boolean }) =>
  put<StrategySettings>("/api/terminal/strategy/settings", s);
export const analisarAtivo = (asset: StrategyAsset) =>
  post<{ ok: boolean }>("/api/terminal/strategy/analyze", { asset });
export const buscarLogsEstrategia = (asset?: string, limit = 120) =>
  get<{ logs: StrategyLog[] }>(`/api/terminal/strategy/logs${qs({ asset, limit })}`);
export const buscarVeredito = (asset: StrategyAsset) =>
  get<{ verdict: StrategyVerdict | null }>(`/api/terminal/strategy/verdict${qs({ asset })}`);
export const buscarEstadoEstrategia = () => get<StrategyState>("/api/terminal/strategy/state");

// --- Estratégia de Teste (prova DEMO, paridade 17/12/2026) ---
export interface TestStrategyManaged {
  id: number | null; state: string; direction: string;
  entry: number | null; tp1: number | null; tp2: number | null;
  contractIds: string[]; openedAt: string | null; closedReason: string | null;
}
export interface TestStrategyState {
  enabled: boolean; accountId: string | null; symbol: string;
  stakeTotal: number; maxHoldMinutes: number; claimActive: boolean;
  openManaged: TestStrategyManaged | null; lastManaged: TestStrategyManaged | null;
}
export interface TestStrategyRun {
  ok: boolean; status: "disparada" | "ja_aberta" | "bloqueada" | "falhou";
  reason: string; accountId: string | null; symbol: string;
  guardReasons: string[]; sessionOpen: boolean; sessionBypassed: boolean;
  operationIds: number[]; contractIds: string[];
  managedId: number | null; managedState: string | null;
  stakeTotal: number; latencyMs: number;
}
export const buscarEstrategiaTeste = () =>
  get<TestStrategyState>("/api/terminal/strategy/test");
export const rodarEstrategiaTeste = () =>
  post<TestStrategyRun>("/api/terminal/strategy/test/run");
export const definirEstrategiaTeste = (enabled: boolean) =>
  put<TestStrategyState>("/api/terminal/strategy/test/enabled", { enabled });

// --- Cópia de teste — sessões alternáveis (18/12/2026) ---
// Cópia fiel de Bit Action BTC/ETH e Sola Action SOL: mesma análise/
// checklist/estrutura, DEMO apenas, teto USD 4, interruptor próprio e
// modo de sessão alternável com efeito imediato (normal, janela de
// teste operável agora ~1min, sempre operável só na cópia). SOL só
// analisa (não existe na Deriv; cópia não usa Binance).
export type CopySessionMode = "normal" | "janela-teste" | "sempre-operavel";
export interface CopyTestAsset {
  asset: string; strategy: string; tradable: boolean;
  symbol: string | null; reason: string;
}
export interface CopyTestVerdict {
  asset: string; strategy: string | null; verdict: string | null;
  summary: string | null; sessionOpen: boolean; createdAt: string | null;
}
export interface CopyTestOpenPosition {
  id: number | null; asset: string; direction: string;
  entry: number | null; tp1: number | null; tp2: number | null;
  contractIds: string[]; openedAt: string | null;
}
export interface CopyTestState {
  name: string; enabled: boolean;
  sessionMode: CopySessionMode; sessionModeLabel: string;
  sessionOpen: boolean; sessionLabel: string;
  windowEndsAt: string | null; windowSecondsRemaining: number;
  accountId: string | null; stakeCapUsd: number; running: boolean;
  assets: CopyTestAsset[]; openPositions: CopyTestOpenPosition[];
  lastVerdicts: CopyTestVerdict[]; updatedAt: string | null;
  runStarted?: boolean; runReason?: string | null;
}
export interface CopyTestRun {
  ok: boolean; started: boolean; reason: string; state: CopyTestState;
}
export const buscarCopiaTeste = () =>
  get<CopyTestState>("/api/terminal/strategy/copy-test");
export const definirCopiaTeste = (input: { enabled?: boolean; sessionMode?: CopySessionMode }) =>
  put<CopyTestState>("/api/terminal/strategy/copy-test/config", input);
export const rodarCopiaTeste = (asset?: StrategyAsset) =>
  post<CopyTestRun>("/api/terminal/strategy/copy-test/run", asset ? { asset } : {});


// --- Override temporário de sessão da Bit Action ORIGINAL (18/12/2026) ---
// Janela de teste (default 15min) fora do padrão 04h–07h/09h30–12h/
// 14h–17h Brasília: BTC/ETH com sessão aberta, execução SOMENTE na DEMO
// DOT93175186 com teto USD 4, conta real recusada; auto-restaura ao
// expirar ou via restaurar. SOL/cópia/teste intocados.
export interface OriginalSessionOverrideState {
  active: boolean;
  sessionOpen: boolean;
  normalSessionOpen: boolean;
  sessionLabel: string;
  startedAt: string | null;
  endsAt: string | null;
  remainingSeconds: number | null;
  accountId: string;
  stakeCapTotal: number;
  standardWindows: string;
  updatedAt: string | null;
  accountAvailable: boolean;
  automationEnabled: boolean;
  mirrorMode: boolean;
}
export const buscarOverrideSessao = () =>
  get<OriginalSessionOverrideState>("/api/terminal/strategy/session-override");
export const ativarOverrideSessao = (durationMinutes?: number) =>
  post<OriginalSessionOverrideState>(
    "/api/terminal/strategy/session-override/activate",
    durationMinutes ? { durationMinutes } : {},
  );
export const restaurarOverrideSessao = () =>
  post<OriginalSessionOverrideState>("/api/terminal/strategy/session-override/restore");

// --- Formatação (nunca inventa valor: sem dado vira "—") ---
export const fmtNumero = (v: number | null | undefined, casas = 2): string =>
  v === null || v === undefined || !Number.isFinite(v)
    ? "—"
    : v.toLocaleString("pt-BR", { minimumFractionDigits: casas, maximumFractionDigits: casas });

export const fmtPreco = (v: number | null | undefined): string => {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  const casas = Math.abs(v) >= 1000 ? 2 : Math.abs(v) >= 1 ? 4 : 6;
  return v.toLocaleString("pt-BR", { minimumFractionDigits: casas, maximumFractionDigits: casas });
};

export const fmtPct = (v: number | null | undefined, casas = 2): string =>
  v === null || v === undefined || !Number.isFinite(v) ? "—" : `${v >= 0 ? "+" : ""}${fmtNumero(v, casas)}%`;

export const fmtHora = (iso: string | number | null | undefined): string => {
  if (iso === null || iso === undefined || iso === "") return "—";
  const d = typeof iso === "number" ? new Date(iso < 1e12 ? iso * 1000 : iso) : new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
};

export const fmtMs = (v: number | null | undefined): string =>
  v === null || v === undefined || !Number.isFinite(v) ? "—" : `${Math.round(v).toLocaleString("pt-BR")} ms`;

export const rotuloErro = (e: unknown): string =>
  e instanceof Error ? e.message : "Erro inesperado. Tente novamente.";

// --- Espelho automático interno (Muse) -> Aura ---
// Token de serviço escopo terminal-sync; o valor em claro só volta na
// criação, uma única vez. Nunca registrar em log/console.
export interface SyncTokenMeta {
  id: number; label: string; scope: string;
  created_at: string; last_used_at: string | null; revoked_at: string | null;
}
export interface MirrorState { mirrorMode: boolean }
export const criarTokenSync = () =>
  post<{ id: number; token: string; scope: string }>("/api/terminal/sync/token", { label: "muse-internal" });
export const listarTokensSync = () =>
  get<{ tokens: SyncTokenMeta[] }>("/api/terminal/sync/token");
export const revogarTokenSync = (id: number) =>
  requisitar<{ ok: boolean }>(`/api/terminal/sync/token/${id}`, { method: "DELETE" });
export const buscarEspelho = () => get<MirrorState>("/api/terminal/sync/mirror");
export const definirModoEspelho = (enabled: boolean) =>
  put<{ ok: boolean; mirrorMode: boolean }>("/api/terminal/sync/mirror-mode", { enabled });

export const aprovarPareamento = (code: string) =>
  post<{ ok: boolean; mirrorMode: boolean; expiresAt: string }>("/api/terminal/sync/pair/approve", { code });
