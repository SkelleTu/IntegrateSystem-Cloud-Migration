/**
 * Tipos compartilhados do Terminal Deriv/Binance nativo da Aura System.
 *
 * Convenções:
 * - `time` em candles/séries é sempre epoch em SEGUNDOS (padrão de
 *   lightweight-charts e da identidade de vela da Deriv: open_time).
 * - Valores monetários são `number` na borda da API; no banco ficam em
 *   colunas `numeric` e são convertidos na leitura (ver db.ts/routes.ts).
 * - Nenhum tipo aqui carrega credencial: PAT/secret nunca trafega em
 *   resposta HTTP nem em log.
 */

export type Broker = "deriv" | "binance";

export type Direction = "long" | "short" | "buy" | "sell" | "call" | "put";

export interface Candle {
  /** Epoch em segundos do open_time da vela. */
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface DerivAccount {
  id: string;
  type: "demo" | "real";
  currency: string;
  balance: number;
}

export interface BinanceBalance {
  asset: string;
  free: number;
  locked: number;
}

export interface SymbolInfo {
  symbol: string;
  display: string;
  /** Grupo p/ UI: mercado/submercado (Deriv) ou quoteAsset (Binance). */
  group: string;
  marketOpen: boolean;
}

export interface Ticker {
  symbol: string;
  price: number;
  /** Variação % em 24h quando a corretora fornece; senão null. */
  changePct24h: number | null;
  time: number; // epoch s
}

/** Zona de price action detectada pelo motor de estratégia. */
export interface Zone {
  kind: "supply" | "demand" | "fvg" | "orderblock";
  low: number;
  high: number;
  timeframe: string;
}

export interface ChecklistItem {
  key: string;
  label: string;
  ok: boolean;
  detail: string;
}

export interface Signal {
  asset: "BTC" | "ETH" | "SOL";
  /** "Bit Action" (BTC/ETH) ou "Sola Action" (SOL). */
  strategy: string;
  direction: "buy" | "sell";
  /** Preço de referência/entrada no momento do sinal. */
  entry: number;
  stop: number;
  tp1: number;
  tp2: number;
  /** Risk/reward ponderado (TP1/TP2 vs stop). */
  rr: number;
  /** Motivo legível do sinal (zona, confirmação, gatilho, RR). */
  reason: string;
  /** Chave idempotente do sinal (evita execução duplicada). */
  signalKey: string;
}

export interface AnalysisResult {
  asset: "BTC" | "ETH" | "SOL";
  strategy: string;
  sessionOpen: boolean;
  /** Preço de referência no momento da análise. */
  price: number;
  bias: "buy" | "sell" | null;
  summary: string;
  zones: Zone[];
  checklist: ChecklistItem[];
  signal: Signal | null;
  /** Veredito legível (ex.: "SINAL VÁLIDO", "AGUARDAR GATILHO", "SEM TRADE (fora de sessão)"). */
  verdict: string;
  /** Gatilho que falta quando não há sinal; null quando há sinal. */
  missingTrigger: string | null;
}

export interface ManagedPosition {
  id: number;
  userId: number;
  broker: Broker;
  accountId: string | null;
  symbol: string;
  strategy: string;
  direction: string;
  entryPrice: number | null;
  quantity: number | null;
  stake: number | null;
  stopLoss: number | null;
  takeProfit1: number | null;
  takeProfit2: number | null;
  partialDone: boolean;
  breakEvenDone: boolean;
  externalIds: string[];
  status: "open" | "closed" | string;
  openedAt: string;
  closedAt: string | null;
  meta: Record<string, unknown>;
}

export interface OperationRecord {
  id: number;
  userId: number;
  broker: Broker;
  accountId: string | null;
  symbol: string;
  strategy: string;
  direction: string;
  stake: number | null;
  payout: number | null;
  profit: number | null;
  status: string;
  externalId: string | null;
  openedAt: string | null;
  closedAt: string | null;
  meta: Record<string, unknown>;
}

export interface StrategySettings {
  userId: number;
  /**
   * Capital manual explícito (só vale com autoConfig=false). No modo
   * automático (padrão, regra do Victor 13/12/2026) o capital efetivo é a
   * banca atual da conta selecionada, capturada sozinha a cada leitura/
   * execução; banca zerada/ausente = aguardando banca, sem inventar valor.
   */
  capital: number | null;
  riskPct: number;
  autoConfig: boolean;
  enabled: boolean;
  updatedAt: string | null;
}

export interface ProfitGoals {
  daily: number | null;
  weekly: number | null;
  monthly: number | null;
  /** true = metas recomendadas derivadas da banca atual (padrão). */
  autoGoals?: boolean;
}

/** Payload guardado (criptografado) para a Deriv. Nunca sai do servidor. */
export interface DerivCredentialPayload {
  /**
   * Método de conexão: "pat" (token manual, formato antigo sem o campo)
   * ou "oauth" (login "Entrar com a Deriv", Authorization Code + PKCE).
   */
  authType?: "pat" | "oauth";
  /** PAT manual (só authType "pat"). */
  pat?: string;
  /** App ID do PAT (só authType "pat"; OAuth não usa Deriv-App-ID). */
  appId?: string;
  /** Access token OAuth (só authType "oauth"). Sem refresh token. */
  accessToken?: string;
  /** Vencimento do login OAuth (ISO) ou null se a Deriv não informou. */
  expiresAt?: string | null;
  accounts: DerivAccount[];
}

/** Payload guardado (criptografado) para a Binance. Nunca sai do servidor. */
export interface BinanceCredentialPayload {
  apiKey: string;
  apiSecret: string;
  testnet: boolean;
}
