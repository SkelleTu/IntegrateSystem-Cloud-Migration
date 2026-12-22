/**
 * Guarda determinística ANTES da análise pesada ("IA") — paridade 17/12/2026.
 *
 * Episódios 17/12/2026 17:58, 18:43, 19:58, 20:13 e 20:43 (Brasília): a
 * análise automática estourou o timeout (BTC ~77s, ETH sem orçamento de
 * rodada), o watchdog recuperou e a rodada se perdeu — TODOS fora das
 * sessões de Brasília (04h–07h, 09h30–12h, 14h–17h), onde a guarda
 * determinística já barra qualquer sinal. Rodar a análise pesada nesses
 * casos é trabalho jogado fora que ainda contende (ativos em paralelo,
 * payload de 200 candles × 5 timeframes por ativo) e derruba a rodada.
 *
 * Correção (mesmo desenho do terminal interno):
 * 1. Pré-checagem determinística ANTES da análise pesada: fora de sessão,
 *    limite diário atingido (operações/losses/perda), pausa após losses
 *    ou guardas não verificáveis => a análise pesada NÃO é chamada. Grava
 *    veredito sem sinal com o motivo da guarda + resumo determinístico
 *    dos candles (tendência/níveis), logando
 *    "IA não chamada: guarda determinística já bloqueia".
 *    O "analisar agora" manual pode forçar a análise (forceAnalysis),
 *    mas forçar análise nunca força trade: sessão/checklist 7/7/
 *    stop<=1,5%/RR>=1:2/risco/limites continuam barrando a execução.
 * 2. Dentro da sessão: ativos em sequência (BTC -> ETH -> SOL, sem
 *    contenção paralela), payload de candles reduzido e compactado
 *    (menos candles, números arredondados), timeout de 60s por ativo com
 *    1 retry de 45s após jitter, orçamento total da rodada respeitado e
 *    circuit breaker após falhas consecutivas (pula a análise pesada,
 *    veredito determinístico, half-open na rodada seguinte).
 *
 * Paridade 18/12/2026 (manhã: IA interna estourou 12x em sessão, timeout
 * de 45s no BTC): timeout da 1ª tentativa cai para 45s e o retry para
 * 30s (falha rápida em vez de comer a rodada), circuit breaker POR
 * SÍMBOLO (BTC travando não pula ETH/SOL), orçamento justo por tarefa
 * (um ativo não consome o tempo dos seguintes), payload compacto medido
 * em bytes e fallback determinístico gravado quando a análise pesada
 * falha de vez — a rodada nunca fica sem veredito por ativo e nenhum
 * fallback autoriza ordem (signal sempre null, checklist não avaliado).
 * Checklist 7/7, stop <= 1,5%, RR >= 1:2 e guardas de risco intactos.
 *
 * Paridade 22/12/2026 (fix de tail-latency da IA do terminal interno:
 * contexto determinístico, payload de 132 tuplas, saída curta, hedge
 * paralelo aos 45s, teto de 110s/ativo): NÃO se aplica à Aura porque
 * aqui não existe pipeline de IA/LLM no terminal — nenhum agente,
 * prompt ou inferência em server/terminal; a "análise pesada" é
 * analyzeTimeframes (strategies.ts), função pura e síncrona de
 * milissegundos sobre os candles já buscados, e o timeout de 45s +
 * retry de 30s cerca fetch/DB/logs/execução, não um modelo. Os 380
 * candles de FULL_CANDLE_LIMITS são entrada de cálculo (EMA50, range
 * de 50, zonas/FVG/order blocks), não payload de prompt: cortá-los
 * para 132 mudaria o sinal. O teto sequencial por ativo já é
 * 45s + jitter (<=2s) + 30s = 77s < 110s, sem hedge paralelo (que
 * aqui só duplicaria fetch/DB e arriscaria execução duplicada).
 * Checklist 7/7, stop <= 1,5%, RR >= 1:2 e guardas intactos.
 *
 * Este módulo é puro (sem I/O, sem banco, sem corretora): nenhuma ordem é
 * colocada aqui e conta demo/real não são tocadas.
 */

import type { AnalysisResult, Candle, ChecklistItem } from "./types.js";
import { detectTrend, strategyForAsset, type AssetCode } from "./strategies.js";

/**
 * Timeout da análise pesada por ativo: 45s (18/12/2026 — mesmo teto em
 * que a IA interna estourou 12x no BTC; antes 60s, originalmente 150s).
 * Estourar rápido + retry curto + fallback determinístico vale mais que
 * esperar: a rodada dos outros símbolos continua.
 */
export const ANALYSIS_TIMEOUT_MS = 45 * 1000;
/** Timeout do único retry por ativo (antes: 45s; originalmente 90s). */
export const ANALYSIS_RETRY_TIMEOUT_MS = 30 * 1000;
/** Orçamento total da rodada: sequencial BTC->ETH->SOL dentro dele. */
export const ANALYSIS_ROUND_BUDGET_MS = 5 * 60 * 1000 + 30 * 1000;
/** Falhas finais consecutivas que abrem o circuit breaker. */
export const CIRCUIT_BREAKER_THRESHOLD = 2;

/**
 * Candles por timeframe na análise completa. Antes eram 200 em todos
 * (1.000 candles/ativo); a estratégia lê no máximo EMA50, janela de 50
 * do range 4H, swings recentes e volume de 20 — 100/60 cobrem com folga
 * sem mudar nenhuma regra (checklist/stop/RR intactos).
 */
export const FULL_CANDLE_LIMITS = {
  h4: 100,
  h1: 100,
  m15: 60,
  m5: 60,
  m1: 60,
} as const;

/**
 * Candles do resumo determinístico (guarda bloqueando / breaker aberto):
 * só o suficiente para tendência e níveis, sem os 5 timeframes cheios.
 */
export const LIGHT_CANDLE_LIMITS = {
  h4: 60,
  h1: 60,
  m15: 40,
  m5: 40,
  m1: 0,
} as const;

export type CandleLimits = typeof FULL_CANDLE_LIMITS | typeof LIGHT_CANDLE_LIMITS;

/** Jitter antes do retry: 0,5s–2s, para não bater de novo no mesmo pico. */
export function retryJitterMs(random: () => number = Math.random): number {
  return 500 + Math.floor(random() * 1500);
}

// ---------------------------------------------------------------------------
// Pré-checagem determinística
// ---------------------------------------------------------------------------

/** Subconjunto das guardas do dia que decide se a análise pesada roda. */
export interface DeterministicGuardState {
  sessionOpen: boolean;
  opsToday: number;
  lossesToday: number;
  pausedUntil: string | null;
  pnlToday: number;
  dailyLossLimit: number | null;
  /** false = guardas não verificáveis (banco fora/erro): bloqueia tudo. */
  guardsVerified: boolean;
  /** Motivo de sessão fechada customizado (cópia de teste); padrão: sessões normais. */
  sessionBlockReason?: string;
}

export interface DeterministicGuardLimits {
  maxOpsPerDay: number;
  maxLossesPerDay: number;
}

/**
 * Motivos determinísticos que já barrariam QUALQUER sinal nesta rodada.
 * Lista vazia = vale rodar a análise pesada. Espelho/aguardando-banca/
 * sem-settings NÃO entram aqui de propósito: dentro da sessão a análise
 * continua rodando e gravando o sinal (execução barrada depois, como
 * antes); só o que torna o sinal impossível pula a análise pesada.
 */
export function deterministicBlockReasons(
  state: DeterministicGuardState,
  limits: DeterministicGuardLimits,
): string[] {
  const reasons: string[] = [];
  if (!state.guardsVerified) {
    reasons.push("guardas de risco não verificáveis — execução bloqueada por segurança");
  }
  if (!state.sessionOpen) {
    reasons.push(
      state.sessionBlockReason ??
        "fora das sessões de Brasília (04h–07h, 09h30–12h, 14h–17h)",
    );
  }
  if (state.opsToday >= limits.maxOpsPerDay) {
    reasons.push(
      `limite de ${limits.maxOpsPerDay} operações no dia atingido (${state.opsToday})`,
    );
  }
  if (state.lossesToday >= limits.maxLossesPerDay) {
    reasons.push(
      `limite de ${limits.maxLossesPerDay} losses no dia atingido — para o dia, sem martingale`,
    );
  }
  if (state.pausedUntil) {
    reasons.push(`pausa após losses seguidos até ${state.pausedUntil}`);
  }
  if (state.dailyLossLimit !== null && state.pnlToday <= -state.dailyLossLimit) {
    reasons.push("limite de perda diária atingido (3% da banca) — para o dia, sem martingale");
  }
  return reasons;
}

// ---------------------------------------------------------------------------
// Resumo determinístico dos candles (tendência/níveis, sem análise pesada)
// ---------------------------------------------------------------------------

export interface TimeframeCandlesLike {
  h4: Candle[];
  h1: Candle[];
  m15: Candle[];
  m5: Candle[];
  m1: Candle[];
}

export interface DeterministicSummary {
  price: number;
  bias: "buy" | "sell" | null;
  /** Tendência, range e níveis próximos, em uma linha legível. */
  summary: string;
  /** Suporte/resistência determinísticos (swings recentes), se houver. */
  support: number | null;
  resistance: number | null;
}

function fmt(price: number): string {
  if (!Number.isFinite(price) || price <= 0) return "-";
  const digits = price >= 1000 ? 2 : price >= 10 ? 3 : 5;
  return price.toFixed(digits);
}

/**
 * Tuplas compactas [time, open, high, low, close, volume] com números
 * arredondados: é o formato enxuto que resume o payload de candles sem
 * carregar precisão inútil (e o que o log/resumo enxerga).
 */
export function compactCandles(
  candles: Candle[],
  max: number,
): Array<[number, number, number, number, number, number]> {
  const round = (value: number, digits: number): number => {
    const factor = 10 ** digits;
    return Math.round(value * factor) / factor;
  };
  return candles.slice(-max).map((candle) => [
    Math.floor(candle.time),
    round(candle.open, 6),
    round(candle.high, 6),
    round(candle.low, 6),
    round(candle.close, 6),
    round(candle.volume, 3),
  ]);
}

/** Arredonda um candle para o payload enxuto (mesma regra das tuplas). */
export function compactCandle(candle: Candle): Candle {
  const [time, open, high, low, close, volume] = compactCandles([candle], 1)[0];
  return { time, open, high, low, close, volume };
}

/**
 * Leitura determinística barata dos candles já buscados: tendência 4H/1H,
 * posição no range 15M e suporte/resistência dos swings recentes. Não é
 * sinal, não avalia checklist e nunca autoriza ordem — é só o veredito
 * gravado quando a guarda (ou o breaker) pula a análise pesada.
 */
export function summarizeCandles(candles: TimeframeCandlesLike): DeterministicSummary {
  const lastClose = (list: Candle[]): number =>
    list.length > 0 ? list[list.length - 1].close : 0;
  const price =
    lastClose(candles.m1) ||
    lastClose(candles.m5) ||
    lastClose(candles.m15) ||
    lastClose(candles.h1) ||
    lastClose(candles.h4);

  if (price <= 0) {
    return {
      price: 0,
      bias: null,
      summary: "candles indisponíveis para o resumo determinístico",
      support: null,
      resistance: null,
    };
  }

  const trend4h = detectTrend(candles.h4);
  const trend1h = detectTrend(candles.h1);
  const bias: "buy" | "sell" | null =
    trend4h.direction === "up"
      ? "buy"
      : trend4h.direction === "down"
        ? "sell"
        : trend1h.direction === "up"
          ? "buy"
          : trend1h.direction === "down"
            ? "sell"
            : null;

  const rangeWindow = candles.m15.length > 0 ? candles.m15 : candles.h1;
  const rangeHigh = Math.max(...rangeWindow.map((c) => c.high));
  const rangeLow = Math.min(...rangeWindow.map((c) => c.low));
  const position =
    rangeHigh > rangeLow
      ? Math.round(((price - rangeLow) / (rangeHigh - rangeLow)) * 100)
      : 50;

  const swingLows = trend1h.swingLows.filter((level) => level < price);
  const swingHighs = trend1h.swingHighs.filter((level) => level > price);
  const support = swingLows.length > 0 ? Math.max(...swingLows) : rangeLow;
  const resistance = swingHighs.length > 0 ? Math.min(...swingHighs) : rangeHigh;

  return {
    price,
    bias,
    summary:
      `preço ${fmt(price)}; tendência 4H ${trend4h.label}, 1H ${trend1h.label}; ` +
      `range ${fmt(rangeLow)}–${fmt(rangeHigh)} (preço em ${position}% do range); ` +
      `suporte ~${fmt(support)}, resistência ~${fmt(resistance)}`,
    support,
    resistance,
  };
}

// ---------------------------------------------------------------------------
// Veredito sem sinal quando a análise pesada é pulada
// ---------------------------------------------------------------------------

/**
 * AnalysisResult sem sinal para guarda bloqueando/breaker aberto: mesmo
 * formato do veredito completo (checklist de 7 itens presente, nenhum
 * item de entrada aprovado), motivo da guarda + resumo determinístico.
 * signal é sempre null — este caminho nunca executa.
 */
export function buildGuardVerdict(input: {
  asset: AssetCode;
  sessionOpen: boolean;
  blockReasons: string[];
  summary: DeterministicSummary;
  /** Nome gravado no veredito (cópia de teste); padrão: estratégia original. */
  strategyOverride?: string;
}): AnalysisResult {
  const strategy = input.strategyOverride ?? strategyForAsset(input.asset);
  const reason = input.blockReasons.join("; ");
  const notEvaluated = "não avaliado — IA não chamada (guarda determinística já bloqueia)";
  const checklist: ChecklistItem[] = [
    {
      key: "htf_trend",
      label: "Tendência HTF alinhada (4H/1H, 15M sem estar contra)",
      ok: false,
      detail: `resumo determinístico: ${input.summary.summary}`,
    },
    {
      key: "zone_location",
      label: "Preço em zona relevante (dentro ou <= 0,3%)",
      ok: false,
      detail: notEvaluated,
    },
    {
      key: "confirmation_candle",
      label: "Vela de confirmação com rejeição da zona (5M/1M)",
      ok: false,
      detail: notEvaluated,
    },
    { key: "volume", label: "Volume acima da média de 20", ok: false, detail: notEvaluated },
    {
      key: "target_space",
      label: "Espaço até o próximo alvo",
      ok: false,
      detail: notEvaluated,
    },
    {
      key: "risk_reward",
      label: "RR >= 1:2 e stop <= 1,5%",
      ok: false,
      detail: notEvaluated,
    },
    {
      key: "news",
      label: "Sem notícia importante em breve",
      ok: false,
      detail: notEvaluated,
    },
  ];
  return {
    asset: input.asset,
    strategy,
    sessionOpen: input.sessionOpen,
    price: input.summary.price,
    bias: input.summary.bias,
    summary:
      `${strategy} ${input.asset}: IA não chamada: guarda determinística já bloqueia ` +
      `(${reason}). Resumo determinístico: ${input.summary.summary}. Nenhuma ordem enviada.`,
    zones: [],
    checklist,
    signal: null,
    verdict: input.sessionOpen
      ? "SEM TRADE (guarda determinística)"
      : "SEM TRADE (fora de sessão)",
    missingTrigger: reason,
  };
}

// ---------------------------------------------------------------------------
// Circuit breaker da análise pesada
// ---------------------------------------------------------------------------

export type CircuitBreakerState = "closed" | "open" | "half-open";

/**
 * Após falhas finais consecutivas (timeout/erro mesmo com retry), o
 * breaker abre pelo resto da rodada: os próximos ativos gravam veredito
 * determinístico sem chamar a análise pesada. Na rodada seguinte ele
 * fica half-open: o primeiro ativo é a sonda — sucesso fecha e zera o
 * contador, falha reabre pela rodada. Sucesso em qualquer ativo zera as
 * falhas consecutivas.
 */
export class AnalysisCircuitBreaker {
  private consecutiveFailures = 0;
  private openedAtRound: number | null = null;

  constructor(private readonly threshold: number = CIRCUIT_BREAKER_THRESHOLD) {}

  state(round: number): CircuitBreakerState {
    if (this.openedAtRound === null) return "closed";
    return round > this.openedAtRound ? "half-open" : "open";
  }

  /** true = pular a análise pesada neste ativo (breaker aberto na rodada). */
  shouldSkip(round: number): boolean {
    return this.state(round) === "open";
  }

  recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.openedAtRound = null;
  }

  recordFailure(round: number): void {
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.threshold) {
      this.openedAtRound = round;
    }
  }

  snapshot(round: number): {
    state: CircuitBreakerState;
    consecutiveFailures: number;
    threshold: number;
  } {
    return {
      state: this.state(round),
      consecutiveFailures: this.consecutiveFailures,
      threshold: this.threshold,
    };
  }
}

/**
 * Fallback determinístico (18/12/2026): a análise pesada falhou de vez
 * (timeout/erro mesmo com retry, ou candles indisponíveis). Grava o
 * mesmo veredito sem sinal da guarda — checklist presente e NÃO
 * avaliado, signal null, nenhuma ordem — com o motivo da falha e o
 * resumo determinístico dos candles leves. É o que impede a rodada de
 * ficar sem veredito (e o próximo ciclo de repetir o timeout em
 * silêncio) sem enfraquecer checklist/guarda nenhuma.
 */
export function buildFallbackVerdict(input: {
  asset: AssetCode;
  sessionOpen: boolean;
  failureReason: string;
  summary: DeterministicSummary;
  strategyOverride?: string;
}): AnalysisResult {
  const verdict = buildGuardVerdict({
    asset: input.asset,
    sessionOpen: input.sessionOpen,
    blockReasons: [
      `análise pesada indisponível (${input.failureReason}) — fallback determinístico, sem sinal`,
    ],
    summary: input.summary,
    strategyOverride: input.strategyOverride,
  });
  return {
    ...verdict,
    verdict: "SEM TRADE (fallback determinístico)",
    missingTrigger:
      `análise pesada indisponível nesta rodada (${input.failureReason}); ` +
      "fallback determinístico gravado, próxima rodada tenta de novo (half-open do breaker por símbolo)",
  };
}

// ---------------------------------------------------------------------------
// Isolamento por símbolo: breaker e orçamento próprios (18/12/2026)
// ---------------------------------------------------------------------------

/**
 * Circuit breaker POR SÍMBOLO (chave livre: "BTC", "ETH", "SOL",
 * "copia:BTC", ...). Antes o breaker era global: BTC estourando o
 * timeout 12x numa manhã abria o breaker e pulava ETH/SOL junto —
 * contenção cruzada. Agora cada símbolo abre/fecha o seu: falha de um
 * nunca pula a análise pesada do outro, e o half-open sonda por símbolo.
 */
export class PerSymbolCircuitBreaker {
  private readonly breakers = new Map<string, AnalysisCircuitBreaker>();

  constructor(private readonly threshold: number = CIRCUIT_BREAKER_THRESHOLD) {}

  private forKey(key: string): AnalysisCircuitBreaker {
    let breaker = this.breakers.get(key);
    if (!breaker) {
      breaker = new AnalysisCircuitBreaker(this.threshold);
      this.breakers.set(key, breaker);
    }
    return breaker;
  }

  shouldSkip(key: string, round: number): boolean {
    return this.forKey(key).shouldSkip(round);
  }

  recordSuccess(key: string): void {
    this.forKey(key).recordSuccess();
  }

  recordFailure(key: string, round: number): void {
    this.forKey(key).recordFailure(round);
  }

  snapshot(
    round: number,
  ): Record<string, { state: CircuitBreakerState; consecutiveFailures: number; threshold: number }> {
    const out: Record<
      string,
      { state: CircuitBreakerState; consecutiveFailures: number; threshold: number }
    > = {};
    for (const [key, breaker] of this.breakers) out[key] = breaker.snapshot(round);
    return out;
  }

  /** Agregado p/ compatibilidade da saúde: aberto se algum símbolo abriu. */
  aggregate(round: number): {
    state: CircuitBreakerState;
    consecutiveFailures: number;
    threshold: number;
  } {
    const snaps = Object.values(this.snapshot(round));
    const state: CircuitBreakerState = snaps.some((s) => s.state === "open")
      ? "open"
      : snaps.some((s) => s.state === "half-open")
        ? "half-open"
        : "closed";
    return {
      state,
      consecutiveFailures: Math.max(0, ...snaps.map((s) => s.consecutiveFailures)),
      threshold: this.threshold,
    };
  }
}

/**
 * Orçamento justo por tarefa dentro da rodada: o prazo desta tarefa é a
 * sua fatia igual do tempo restante (incluindo ela), nunca o orçamento
 * inteiro — BTC travando no timeout+retry não deixa ETH/SOL (nem a
 * cópia) sem tempo. Tarefas rápidas devolvem o excedente às seguintes
 * (a fatia é recalculada a cada tarefa).
 */
export function allocateTaskDeadlineMs(input: {
  nowMs: number;
  roundDeadlineMs: number;
  /** Tarefas restantes incluindo a atual (>= 1). */
  tasksRemaining: number;
}): number {
  const remaining = Math.max(0, input.roundDeadlineMs - input.nowMs);
  const tasks = Math.max(1, Math.floor(input.tasksRemaining));
  return input.nowMs + Math.floor(remaining / tasks);
}

/**
 * Tamanho estimado (bytes) do payload compacto de candles que a análise
 * pesada consome: tuplas [time, o, h, l, c, v] arredondadas, sem campos
 * nomeados nem precisão inútil. Serve de prova/medição do payload enxuto
 * no log da rodada (18/12/2026).
 */
export function compactPayloadBytes(candles: TimeframeCandlesLike): number {
  const payload = {
    h4: compactCandles(candles.h4, FULL_CANDLE_LIMITS.h4),
    h1: compactCandles(candles.h1, FULL_CANDLE_LIMITS.h1),
    m15: compactCandles(candles.m15, FULL_CANDLE_LIMITS.m15),
    m5: compactCandles(candles.m5, FULL_CANDLE_LIMITS.m5),
    m1: compactCandles(candles.m1, FULL_CANDLE_LIMITS.m1),
  };
  return JSON.stringify(payload).length;
}
