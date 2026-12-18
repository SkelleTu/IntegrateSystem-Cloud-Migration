// Estratégias Bit Action (BTC/ETH) e Sola Action (SOL) — funções puras.
//
// Regra do sócio do Victor, sem afrouxar guardas para forçar trade:
// - Sessões de Brasília: 04h–07h, 09h30–12h e 14h–17h. Fora disso, sem trade.
// - HTF 4H depois 1H define o viés (HH+HL = alta, LH+LL = baixa, lateral só
//   nos extremos do range). Só operar a favor da tendência HTF.
// - 15M: alinhamento, BOS/CHoCH e localização — só dentro ou muito perto
//   (<= 0,3%) de zona relevante (oferta/demanda, FVG, order block, liquidez).
// - Entrada 5M/1M: vela de confirmação (pin bar, engolfo, inside bar, doji,
//   harami) com rejeição da zona + rompimento da máxima/mínima da vela de
//   confirmação + volume acima da média de 20. Nunca só no toque da zona.
// - Checklist de 7 itens, RR >= 1:2, stop nunca > 1,5% do preço.
// - TP1 na próxima zona 15M/1H (~1:1,5), TP2 na próxima zona 4H (~1:3+).
//
// Todas as funções aqui são puras e testáveis: recebem candles já fechados
// (quem chama deve descartar a vela em formação) e não fazem I/O.

import type {
  AnalysisResult,
  Candle,
  ChecklistItem,
  Signal,
  Zone,
} from "./types.js";

export type Direction = "buy" | "sell";
export type TrendDirection = "up" | "down" | "sideways";
export type AssetCode = "BTC" | "ETH" | "SOL";

/** Zona com metadados internos (força/origem) além do contrato de Zone. */
export interface ExtendedZone extends Zone {
  strength: number;
  source: string;
}

export interface TrendResult {
  direction: TrendDirection;
  label: string;
  detail: string;
  swingHighs: number[];
  swingLows: number[];
}

export interface PatternResult {
  name: "pinbar" | "engulfing" | "inside_bar" | "doji" | "harami";
  direction: Direction;
  strength: number;
  detail: string;
}

export interface SessionState {
  open: boolean;
  label: string;
  minutesToClose: number;
}

export interface AnalyzeInput {
  h4: Candle[];
  h1: Candle[];
  m15: Candle[];
  m5: Candle[];
  m1: Candle[];
  asset: string;
  now?: Date;
  /**
   * Sessão alternativa SÓ para a cópia de teste rotulada (sessões
   * alternáveis, 18/12/2026). Sem este campo, vale a sessão normal de
   * Brasília — as estratégias originais nunca passam override e o
   * comportamento delas é idêntico ao de antes. Checklist/stop/RR e
   * todas as outras regras são os mesmos com ou sem override.
   */
  sessionOverride?: SessionState;
}

// ---------------------------------------------------------------------------
// Utilidades básicas
// ---------------------------------------------------------------------------

/** Normaliza "BTCUSDT"/"cryBTCUSD"/"btc" para o código do ativo. */
export function normalizeAsset(asset: string): AssetCode | null {
  const a = asset.toUpperCase().replace(/[^A-Z]/g, "");
  if (a.includes("BTC")) return "BTC";
  if (a.includes("ETH")) return "ETH";
  if (a.includes("SOL")) return "SOL";
  return null;
}

export function strategyForAsset(asset: string): string {
  return normalizeAsset(asset) === "SOL" ? "Sola Action" : "Bit Action";
}

export function binanceSymbol(asset: string): string {
  const code = normalizeAsset(asset);
  return code ? `${code}USDT` : asset.toUpperCase();
}

/** Símbolo Deriv do ativo, ou null quando não existe (SOL não existe na Deriv). */
export function derivSymbol(asset: string): string | null {
  const code = normalizeAsset(asset);
  if (code === "BTC") return "cryBTCUSD";
  if (code === "ETH") return "cryETHUSD";
  return null;
}

/** Timestamp da vela em ms, aceitando segundos, ms ou string ISO. */
export function candleTimeMs(candle: Candle): number {
  const t: unknown = candle.time;
  if (typeof t === "number" && Number.isFinite(t)) {
    return t < 1e12 ? t * 1000 : t;
  }
  if (typeof t === "string") {
    const parsed = Date.parse(t);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Number.NaN;
}

function sorted(candles: Candle[]): Candle[] {
  return [...candles]
    .filter(
      (c) =>
        Number.isFinite(c.open) &&
        Number.isFinite(c.high) &&
        Number.isFinite(c.low) &&
        Number.isFinite(c.close) &&
        c.high >= c.low,
    )
    .sort((a, b) => {
      const ta = candleTimeMs(a);
      const tb = candleTimeMs(b);
      if (Number.isNaN(ta) || Number.isNaN(tb)) return 0;
      return ta - tb;
    });
}

function last<T>(arr: T[]): T | undefined {
  return arr[arr.length - 1];
}

export function ema(values: number[], period: number): number | null {
  if (values.length < period || period <= 0) return null;
  const k = 2 / (period + 1);
  let current = values.slice(0, period).reduce((s, v) => s + v, 0) / period;
  for (let i = period; i < values.length; i++) {
    current = values[i] * k + current * (1 - k);
  }
  return current;
}

/** ATR simples (média do true range) — usado para dimensionar zonas/impulsos. */
export function atr(candles: Candle[], period = 14): number {
  const cs = sorted(candles);
  if (cs.length < 2) return 0;
  const ranges: number[] = [];
  for (let i = 1; i < cs.length; i++) {
    const c = cs[i];
    const prevClose = cs[i - 1].close;
    ranges.push(
      Math.max(
        c.high - c.low,
        Math.abs(c.high - prevClose),
        Math.abs(c.low - prevClose),
      ),
    );
  }
  const slice = ranges.slice(-period);
  return slice.reduce((s, v) => s + v, 0) / slice.length;
}

export interface SwingPoint {
  index: number;
  price: number;
  kind: "high" | "low";
}

/** Swings fractais (2 velas de cada lado por padrão). */
export function swingPoints(candles: Candle[], strength = 2): SwingPoint[] {
  const cs = sorted(candles);
  const points: SwingPoint[] = [];
  for (let i = strength; i < cs.length - strength; i++) {
    const c = cs[i];
    let isHigh = true;
    let isLow = true;
    for (let j = 1; j <= strength; j++) {
      if (cs[i - j].high >= c.high || cs[i + j].high > c.high) isHigh = false;
      if (cs[i - j].low <= c.low || cs[i + j].low < c.low) isLow = false;
    }
    if (isHigh) points.push({ index: i, price: c.high, kind: "high" });
    if (isLow) points.push({ index: i, price: c.low, kind: "low" });
  }
  return points;
}

function fmt(price: number): string {
  if (!Number.isFinite(price)) return "-";
  const digits = price >= 1000 ? 2 : price >= 10 ? 3 : 5;
  return price.toFixed(digits);
}

function pct(value: number): string {
  return `${(value * 100).toFixed(2)}%`;
}

// ---------------------------------------------------------------------------
// Sessões de Brasília
// ---------------------------------------------------------------------------

const SESSIONS: Array<{ start: number; end: number; label: string }> = [
  { start: 4 * 60, end: 7 * 60, label: "04h–07h (Brasília)" },
  { start: 9 * 60 + 30, end: 12 * 60, label: "09h30–12h (Brasília)" },
  { start: 14 * 60, end: 17 * 60, label: "14h–17h (Brasília)" },
];

/** Minutos desde a meia-noite em America/Sao_Paulo (via Intl, sem offset fixo). */
export function saoPauloMinutes(now: Date): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Sao_Paulo",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (type: string): number =>
    Number(parts.find((p) => p.type === type)?.value ?? 0);
  return get("hour") * 60 + get("minute") + get("second") / 60;
}

export function isSessionOpen(now: Date = new Date()): SessionState {
  const minutes = saoPauloMinutes(now);
  for (const session of SESSIONS) {
    if (minutes >= session.start && minutes < session.end) {
      return {
        open: true,
        label: session.label,
        minutesToClose: Math.ceil(session.end - minutes),
      };
    }
  }
  return { open: false, label: "fora de sessão (Brasília)", minutesToClose: 0 };
}

/** Minutos até a próxima abertura de sessão (0 se já estiver aberta). */
export function minutesToNextSession(now: Date = new Date()): number {
  const minutes = saoPauloMinutes(now);
  for (const session of SESSIONS) {
    if (minutes < session.start) return Math.ceil(session.start - minutes);
    if (minutes < session.end) return 0;
  }
  return Math.ceil(24 * 60 - minutes + SESSIONS[0].start);
}

// ---------------------------------------------------------------------------
// Tendência (estrutura HH/HL, LH/LL)
// ---------------------------------------------------------------------------

export function detectTrend(candles: Candle[]): TrendResult {
  const cs = sorted(candles);
  const swings = swingPoints(cs);
  const highs = swings.filter((s) => s.kind === "high").map((s) => s.price);
  const lows = swings.filter((s) => s.kind === "low").map((s) => s.price);

  if (highs.length >= 2 && lows.length >= 2) {
    const [prevHigh, lastHigh] = [highs[highs.length - 2], highs[highs.length - 1]];
    const [prevLow, lastLow] = [lows[lows.length - 2], lows[lows.length - 1]];
    const hh = lastHigh > prevHigh;
    const hl = lastLow > prevLow;
    const lh = lastHigh < prevHigh;
    const ll = lastLow < prevLow;
    if (hh && hl) {
      return {
        direction: "up",
        label: "alta (HH+HL)",
        detail: `topos ${fmt(prevHigh)}→${fmt(lastHigh)}, fundos ${fmt(prevLow)}→${fmt(lastLow)}`,
        swingHighs: highs,
        swingLows: lows,
      };
    }
    if (lh && ll) {
      return {
        direction: "down",
        label: "baixa (LH+LL)",
        detail: `topos ${fmt(prevHigh)}→${fmt(lastHigh)}, fundos ${fmt(prevLow)}→${fmt(lastLow)}`,
        swingHighs: highs,
        swingLows: lows,
      };
    }
    return {
      direction: "sideways",
      label: "lateral (estrutura mista)",
      detail: `topos ${fmt(prevHigh)}→${fmt(lastHigh)}, fundos ${fmt(prevLow)}→${fmt(lastLow)} sem HH+HL nem LH+LL`,
      swingHighs: highs,
      swingLows: lows,
    };
  }

  // Sem swings suficientes: usa inclinação das EMAs só como leitura fraca,
  // mas classifica como lateral para não forçar viés sem estrutura.
  const closes = cs.map((c) => c.close);
  const ema20 = ema(closes, 20);
  const ema50 = ema(closes, 50);
  const detail =
    ema20 !== null && ema50 !== null
      ? `swings insuficientes; EMA20 ${fmt(ema20)} vs EMA50 ${fmt(ema50)}`
      : "candles/swings insuficientes para ler estrutura";
  return {
    direction: "sideways",
    label: "lateral (sem estrutura confirmada)",
    detail,
    swingHighs: highs,
    swingLows: lows,
  };
}

// ---------------------------------------------------------------------------
// Zonas: oferta/demanda, FVG, order blocks, liquidez
// ---------------------------------------------------------------------------

function makeZone(
  kind: string,
  low: number,
  high: number,
  timeframe: string,
  strength: number,
  source: string,
): ExtendedZone {
  return {
    kind,
    low: Math.min(low, high),
    high: Math.max(low, high),
    timeframe,
    strength,
    source,
  } as ExtendedZone;
}

/** Remove zonas redundantes (mesmo tipo, sobrepostas), mantendo a mais forte. */
function dedupeZones(zones: ExtendedZone[], cap = 24): ExtendedZone[] {
  const sortedByStrength = [...zones].sort((a, b) => b.strength - a.strength);
  const kept: ExtendedZone[] = [];
  for (const zone of sortedByStrength) {
    const overlaps = kept.some(
      (k) =>
        k.kind === zone.kind &&
        k.timeframe === zone.timeframe &&
        zone.low <= k.high &&
        zone.high >= k.low,
    );
    if (!overlaps) kept.push(zone);
    if (kept.length >= cap) break;
  }
  return kept;
}

/**
 * Zonas de oferta/demanda a partir de swings, bases antes de impulso e
 * liquidez (equal highs/lows). FVG e order blocks têm funções próprias.
 */
export function findZones(candles: Candle[], timeframe: string): ExtendedZone[] {
  const cs = sorted(candles);
  if (cs.length < 10) return [];
  const a = atr(cs) || cs[cs.length - 1].close * 0.001;
  const zones: ExtendedZone[] = [];
  const swings = swingPoints(cs);

  // Zonas ancoradas nos swings recentes (oferta nos topos, demanda nos fundos).
  for (const swing of swings.slice(-14)) {
    const recency = swing.index / cs.length; // 0..1, mais recente = mais forte
    if (swing.kind === "high") {
      zones.push(
        makeZone("supply", swing.price - 0.18 * a, swing.price + 0.04 * a, timeframe, 1 + recency, "swing high"),
      );
    } else {
      zones.push(
        makeZone("demand", swing.price - 0.04 * a, swing.price + 0.18 * a, timeframe, 1 + recency, "swing low"),
      );
    }
  }

  // Base antes de impulso: vela pequena/contrária seguida de deslocamento
  // forte (close se afasta > 1,2 ATR em até 3 velas) vira zona de origem.
  for (let i = 2; i < cs.length - 3; i++) {
    const base = cs[i];
    const ahead = cs.slice(i + 1, i + 4);
    const upMove = Math.max(...ahead.map((c) => c.close)) - base.close;
    const downMove = base.close - Math.min(...ahead.map((c) => c.close));
    const body = Math.abs(base.close - base.open);
    if (upMove > 1.2 * a && body < 0.9 * a) {
      zones.push(
        makeZone("demand", base.low, Math.max(base.open, base.close), timeframe, 2 + upMove / a / 4, "base antes de impulso de alta"),
      );
    }
    if (downMove > 1.2 * a && body < 0.9 * a) {
      zones.push(
        makeZone("supply", Math.min(base.open, base.close), base.high, timeframe, 2 + downMove / a / 4, "base antes de impulso de baixa"),
      );
    }
  }

  // Liquidez: topos/fundos praticamente iguais (dentro de 0,1%).
  const highs = swings.filter((s) => s.kind === "high");
  const lows = swings.filter((s) => s.kind === "low");
  for (let i = 1; i < highs.length; i++) {
    const level = (highs[i].price + highs[i - 1].price) / 2;
    if (Math.abs(highs[i].price - highs[i - 1].price) / level <= 0.001) {
      zones.push(makeZone("liquidity_high", level - 0.05 * a, level + 0.05 * a, timeframe, 1.6, "equal highs"));
    }
  }
  for (let i = 1; i < lows.length; i++) {
    const level = (lows[i].price + lows[i - 1].price) / 2;
    if (Math.abs(lows[i].price - lows[i - 1].price) / level <= 0.001) {
      zones.push(makeZone("liquidity_low", level - 0.05 * a, level + 0.05 * a, timeframe, 1.6, "equal lows"));
    }
  }

  return dedupeZones(zones);
}

/**
 * Fair Value Gaps: gap entre a vela 1 e a vela 3 de uma sequência de 3.
 * Gaps já totalmente preenchidos (mitigados) são descartados.
 */
export function findFVG(candles: Candle[], timeframe = "15M"): ExtendedZone[] {
  const cs = sorted(candles);
  const zones: ExtendedZone[] = [];
  for (let i = 1; i < cs.length - 1; i++) {
    const prev = cs[i - 1];
    const next = cs[i + 1];
    const after = cs.slice(i + 2);
    if (prev.high < next.low) {
      // FVG de alta: suporte entre prev.high e next.low.
      const mitigated = after.some((c) => c.low <= prev.high);
      if (!mitigated) {
        zones.push(makeZone("fvg_bullish", prev.high, next.low, timeframe, 1.8, "FVG de alta não preenchido"));
      }
    } else if (prev.low > next.high) {
      // FVG de baixa: resistência entre next.high e prev.low.
      const mitigated = after.some((c) => c.high >= prev.low);
      if (!mitigated) {
        zones.push(makeZone("fvg_bearish", next.high, prev.low, timeframe, 1.8, "FVG de baixa não preenchido"));
      }
    }
  }
  return dedupeZones(zones.slice(-30));
}

/**
 * Order blocks: última vela contrária antes de um impulso que rompe a
 * estrutura recente (máxima/mínima das 10 velas anteriores).
 */
export function findOrderBlocks(candles: Candle[], timeframe = "15M"): ExtendedZone[] {
  const cs = sorted(candles);
  if (cs.length < 14) return [];
  const a = atr(cs) || cs[cs.length - 1].close * 0.001;
  const zones: ExtendedZone[] = [];

  for (let i = 10; i < cs.length; i++) {
    const impulse = cs[i];
    const body = impulse.close - impulse.open;
    const prior = cs.slice(i - 10, i);
    const priorHigh = Math.max(...prior.map((c) => c.high));
    const priorLow = Math.min(...prior.map((c) => c.low));

    if (body > 1.1 * a && impulse.close > priorHigh) {
      // Última vela de baixa antes do impulso de alta.
      for (let j = i - 1; j >= Math.max(0, i - 4); j--) {
        if (cs[j].close < cs[j].open) {
          zones.push(makeZone("order_block_bullish", cs[j].low, cs[j].high, timeframe, 2.2, "order block de alta"));
          break;
        }
      }
    }
    if (body < -1.1 * a && impulse.close < priorLow) {
      for (let j = i - 1; j >= Math.max(0, i - 4); j--) {
        if (cs[j].close > cs[j].open) {
          zones.push(makeZone("order_block_bearish", cs[j].low, cs[j].high, timeframe, 2.2, "order block de baixa"));
          break;
        }
      }
    }
  }
  return dedupeZones(zones.slice(-30));
}

// ---------------------------------------------------------------------------
// Padrões de vela de confirmação (última vela fechada da série recebida)
// ---------------------------------------------------------------------------

export function detectPatterns(candles: Candle[]): PatternResult[] {
  const cs = sorted(candles);
  if (cs.length < 2) return [];
  const c = cs[cs.length - 1];
  const prev = cs[cs.length - 2];
  const range = c.high - c.low;
  if (range <= 0) return [];
  const body = Math.abs(c.close - c.open);
  const upperWick = c.high - Math.max(c.open, c.close);
  const lowerWick = Math.min(c.open, c.close) - c.low;
  const closePosition = (c.close - c.low) / range; // 0 = na mínima, 1 = na máxima
  const patterns: PatternResult[] = [];

  // Pin bar: pavio dominante (>= 2x o corpo e >= 55% do range) rejeitando um lado.
  if (lowerWick >= 2 * Math.max(body, range * 0.05) && lowerWick / range >= 0.55 && closePosition >= 0.6) {
    patterns.push({
      name: "pinbar",
      direction: "buy",
      strength: 3,
      detail: `pin bar de alta (pavio inferior ${pct(lowerWick / c.close)} do preço, fechamento no topo do range)`,
    });
  }
  if (upperWick >= 2 * Math.max(body, range * 0.05) && upperWick / range >= 0.55 && closePosition <= 0.4) {
    patterns.push({
      name: "pinbar",
      direction: "sell",
      strength: 3,
      detail: `pin bar de baixa (pavio superior ${pct(upperWick / c.close)} do preço, fechamento no fundo do range)`,
    });
  }

  // Engolfo: corpo atual envolve o corpo anterior na direção contrária.
  const prevBodyTop = Math.max(prev.open, prev.close);
  const prevBodyBottom = Math.min(prev.open, prev.close);
  if (c.close > c.open && prev.close < prev.open && c.close >= prevBodyTop && c.open <= prevBodyBottom) {
    patterns.push({ name: "engulfing", direction: "buy", strength: 3, detail: "engolfo de alta sobre a vela anterior" });
  }
  if (c.close < c.open && prev.close > prev.open && c.close <= prevBodyBottom && c.open >= prevBodyTop) {
    patterns.push({ name: "engulfing", direction: "sell", strength: 3, detail: "engolfo de baixa sobre a vela anterior" });
  }

  // Harami: corpo pequeno dentro do corpo grande anterior, direção contrária
  // à vela mãe (só conta com fechamento a favor da reversão).
  const prevBody = Math.abs(prev.close - prev.open);
  const insidePrevBody =
    Math.max(c.open, c.close) <= prevBodyTop && Math.min(c.open, c.close) >= prevBodyBottom;
  if (insidePrevBody && prevBody > 0 && body <= 0.5 * prevBody) {
    if (prev.close < prev.open && c.close >= c.open && closePosition >= 0.55) {
      patterns.push({ name: "harami", direction: "buy", strength: 2, detail: "harami de alta dentro da vela de baixa anterior" });
    }
    if (prev.close > prev.open && c.close <= c.open && closePosition <= 0.45) {
      patterns.push({ name: "harami", direction: "sell", strength: 2, detail: "harami de baixa dentro da vela de alta anterior" });
    }
  }

  // Inside bar: range inteiro dentro da vela mãe; direção pelo fechamento.
  if (c.high <= prev.high && c.low >= prev.low) {
    if (closePosition >= 0.65 && c.close > c.open) {
      patterns.push({ name: "inside_bar", direction: "buy", strength: 1.5, detail: "inside bar com fechamento na parte alta do range" });
    } else if (closePosition <= 0.35 && c.close < c.open) {
      patterns.push({ name: "inside_bar", direction: "sell", strength: 1.5, detail: "inside bar com fechamento na parte baixa do range" });
    }
  }

  // Doji: corpo <= 10% do range; direção só com pavio de rejeição claro.
  if (body / range <= 0.1) {
    if (lowerWick >= 2 * upperWick && lowerWick / range >= 0.4) {
      patterns.push({ name: "doji", direction: "buy", strength: 1.5, detail: "doji com rejeição inferior (pavio de baixo dominante)" });
    } else if (upperWick >= 2 * lowerWick && upperWick / range >= 0.4) {
      patterns.push({ name: "doji", direction: "sell", strength: 1.5, detail: "doji com rejeição superior (pavio de cima dominante)" });
    }
  }

  return patterns.sort((a, b) => b.strength - a.strength);
}

// ---------------------------------------------------------------------------
// Volume
// ---------------------------------------------------------------------------

/** Razão volume da última vela / média das `period` anteriores (null sem dados). */
export function volumeRatio(candles: Candle[], period = 20): number | null {
  const cs = sorted(candles);
  if (cs.length < period + 1) return null;
  const current = cs[cs.length - 1].volume;
  const previous = cs.slice(-period - 1, -1).map((c) => c.volume);
  if (!Number.isFinite(current) || previous.some((v) => !Number.isFinite(v))) return null;
  const average = previous.reduce((s, v) => s + v, 0) / previous.length;
  if (average <= 0 || current <= 0) return null; // fonte sem volume (ex.: Deriv)
  return current / average;
}

export function volumeAboveAverage(candles: Candle[], period = 20): boolean {
  const ratio = volumeRatio(candles, period);
  return ratio !== null && ratio > 1;
}

// ---------------------------------------------------------------------------
// Estrutura 15M (BOS/CHoCH)
// ---------------------------------------------------------------------------

export interface StructureBreak {
  kind: "BOS" | "CHoCH" | "none";
  direction: Direction | null;
  detail: string;
}

/**
 * Último rompimento de swing no timeframe: BOS se a favor da tendência do
 * próprio timeframe, CHoCH se contra ela.
 */
export function detectStructureBreak(candles: Candle[]): StructureBreak {
  const cs = sorted(candles);
  if (cs.length < 12) return { kind: "none", direction: null, detail: "candles insuficientes" };
  const trend = detectTrend(cs);
  const swings = swingPoints(cs);
  const price = cs[cs.length - 1].close;
  const lastHigh = last(swings.filter((s) => s.kind === "high"));
  const lastLow = last(swings.filter((s) => s.kind === "low"));

  if (lastHigh && price > lastHigh.price) {
    const kind = trend.direction === "down" ? "CHoCH" : "BOS";
    return {
      kind,
      direction: "buy",
      detail: `${kind} de alta: fechamento ${fmt(price)} acima do swing high ${fmt(lastHigh.price)}`,
    };
  }
  if (lastLow && price < lastLow.price) {
    const kind = trend.direction === "up" ? "CHoCH" : "BOS";
    return {
      kind,
      direction: "sell",
      detail: `${kind} de baixa: fechamento ${fmt(price)} abaixo do swing low ${fmt(lastLow.price)}`,
    };
  }
  return {
    kind: "none",
    direction: null,
    detail: `sem rompimento de swing (preço ${fmt(price)} entre ${lastLow ? fmt(lastLow.price) : "-"} e ${lastHigh ? fmt(lastHigh.price) : "-"})`,
  };
}

// ---------------------------------------------------------------------------
// Análise completa multi-timeframe
// ---------------------------------------------------------------------------

const BUY_ZONE_KINDS = new Set(["demand", "fvg_bullish", "order_block_bullish", "liquidity_low"]);
const SELL_ZONE_KINDS = new Set(["supply", "fvg_bearish", "order_block_bearish", "liquidity_high"]);

function zoneDistance(zone: Zone, price: number): number {
  if (price >= zone.low && price <= zone.high) return 0;
  return price < zone.low ? zone.low - price : price - zone.high;
}

function zoneLabel(zone: ExtendedZone): string {
  return `${zone.kind} ${zone.timeframe} ${fmt(zone.low)}–${fmt(zone.high)} (${zone.source})`;
}

export function analyzeTimeframes(input: AnalyzeInput): AnalysisResult {
  const now = input.now ?? new Date();
  const asset = normalizeAsset(input.asset) ?? input.asset.toUpperCase();
  const strategy = strategyForAsset(input.asset);
  const session = input.sessionOverride ?? isSessionOpen(now);

  const h4 = sorted(input.h4);
  const h1 = sorted(input.h1);
  const m15 = sorted(input.m15);
  const m5 = sorted(input.m5);
  const m1 = sorted(input.m1);
  const price =
    last(m1)?.close ?? last(m5)?.close ?? last(m15)?.close ?? last(h1)?.close ?? 0;

  const trend4h = detectTrend(h4);
  const trend1h = detectTrend(h1);
  const trend15m = detectTrend(m15);
  const structure15m = detectStructureBreak(m15);

  // Viés: 4H manda; 1H não pode estar contra. Lateral só nos extremos.
  let bias: Direction | null = null;
  let biasDetail = "";
  if (trend4h.direction === "up" || trend4h.direction === "down") {
    bias = trend4h.direction === "up" ? "buy" : "sell";
    biasDetail = `4H em ${trend4h.label}; 1H em ${trend1h.label}`;
  } else if (h4.length >= 20 && price > 0) {
    const window = h4.slice(-50);
    const rangeHigh = Math.max(...window.map((c) => c.high));
    const rangeLow = Math.min(...window.map((c) => c.low));
    const position = (price - rangeLow) / Math.max(rangeHigh - rangeLow, Number.EPSILON);
    if (position <= 0.12) {
      bias = "buy";
      biasDetail = `4H lateral e preço no extremo inferior do range (${fmt(rangeLow)}–${fmt(rangeHigh)})`;
    } else if (position >= 0.88) {
      bias = "sell";
      biasDetail = `4H lateral e preço no extremo superior do range (${fmt(rangeLow)}–${fmt(rangeHigh)})`;
    } else {
      biasDetail = `4H lateral e preço no meio do range (${fmt(rangeLow)}–${fmt(rangeHigh)}, posição ${(position * 100).toFixed(0)}%) — sem trade no meio`;
    }
  } else {
    biasDetail = "sem estrutura HTF suficiente para definir viés";
  }

  const htfAligned =
    bias !== null &&
    (trend4h.direction === "sideways" ||
      (bias === "buy" ? trend4h.direction === "up" : trend4h.direction === "down")) &&
    (trend1h.direction === "sideways" ||
      (bias === "buy" ? trend1h.direction === "up" : trend1h.direction === "down"));

  // Zonas de todos os timeframes relevantes.
  const allZones: ExtendedZone[] = [
    ...findZones(h4, "4H"),
    ...findZones(h1, "1H"),
    ...findZones(m15, "15M"),
    ...findFVG(h1, "1H"),
    ...findFVG(m15, "15M"),
    ...findOrderBlocks(h1, "1H"),
    ...findOrderBlocks(m15, "15M"),
  ];

  // Zona relevante: do lado do viés, dentro ou a <= 0,3% do preço.
  let relevantZone: ExtendedZone | null = null;
  if (bias && price > 0) {
    const kinds = bias === "buy" ? BUY_ZONE_KINDS : SELL_ZONE_KINDS;
    const candidates = allZones
      .filter((z) => kinds.has(z.kind))
      .filter((z) => (bias === "buy" ? z.low <= price * 1.001 : z.high >= price * 0.999))
      .map((z) => ({ zone: z, distance: zoneDistance(z, price) / price }))
      .filter((c) => c.distance <= 0.003)
      .sort((a, b) => a.distance - b.distance || b.zone.strength - a.zone.strength);
    relevantZone = candidates[0]?.zone ?? null;
  }
  const nearestZoneDistance =
    bias && price > 0
      ? Math.min(
          ...allZones
            .filter((z) => (bias === "buy" ? BUY_ZONE_KINDS : SELL_ZONE_KINDS).has(z.kind))
            .map((z) => zoneDistance(z, price) / price),
          Number.POSITIVE_INFINITY,
        )
      : Number.POSITIVE_INFINITY;

  // Vela de confirmação: 5M (última fechada) ou 1M (penúltima, para o
  // rompimento já poder ter acontecido na vela atual). Precisa rejeitar a zona.
  interface Confirmation {
    pattern: PatternResult;
    candle: Candle;
    timeframe: string;
  }
  let confirmation: Confirmation | null = null;
  if (bias) {
    const attempts: Array<{ candles: Candle[]; timeframe: string }> = [
      { candles: m5, timeframe: "5M" },
      { candles: m1.slice(0, -1), timeframe: "1M" },
    ];
    for (const attempt of attempts) {
      const candle = last(attempt.candles);
      if (!candle) continue;
      const pattern = detectPatterns(attempt.candles).find((p) => p.direction === bias);
      if (!pattern) continue;
      // Rejeição: a vela precisa ter tocado a zona (ou chegado a <=0,3% dela)
      // e fechado de volta para o lado do viés. Sem zona, padrão sozinho não vale.
      if (relevantZone) {
        const touched =
          bias === "buy"
            ? candle.low <= relevantZone.high * 1.003 && candle.close > relevantZone.low
            : candle.high >= relevantZone.low * 0.997 && candle.close < relevantZone.high;
        if (!touched) continue;
      }
      confirmation = { pattern, candle, timeframe: attempt.timeframe };
      break;
    }
  }

  // Gatilho: rompimento da máxima/mínima da vela de confirmação. Nunca só toque.
  let triggerPrice: number | null = null;
  let triggerBroken = false;
  let triggerTooFar = false;
  if (confirmation && bias) {
    triggerPrice = bias === "buy" ? confirmation.candle.high : confirmation.candle.low;
    triggerBroken = bias === "buy" ? price > triggerPrice : price < triggerPrice;
    const confirmationRange = confirmation.candle.high - confirmation.candle.low;
    triggerTooFar =
      triggerBroken && Math.abs(price - triggerPrice) > Math.max(confirmationRange, price * 0.002);
  }

  // Volume: 5M ou 1M acima da média de 20.
  const ratio5m = volumeRatio(m5);
  const ratio1m = volumeRatio(m1);
  const volumeOk = volumeAboveAverage(m5) || volumeAboveAverage(m1);
  const volumeDetail =
    ratio5m === null && ratio1m === null
      ? "volume indisponível na fonte (candles sem volume) — sem confirmação de volume, sem trade"
      : `volume 5M ${ratio5m === null ? "n/d" : `${ratio5m.toFixed(2)}x a média de 20`}, 1M ${ratio1m === null ? "n/d" : `${ratio1m.toFixed(2)}x a média de 20`}`;

  // 15M não pode estar contra o viés, salvo BOS/CHoCH já a favor.
  const m15Aligned =
    bias !== null &&
    (trend15m.direction === "sideways" ||
      (bias === "buy" ? trend15m.direction === "up" : trend15m.direction === "down") ||
      structure15m.direction === bias);

  // Stop além da vela de confirmação/zona, nunca > 1,5% do preço.
  const entryCandidate = triggerBroken ? price : (triggerPrice ?? price);
  let stop: number | null = null;
  let stopDistance = 0;
  let stopPct = Number.POSITIVE_INFINITY;
  if (bias && confirmation && entryCandidate > 0) {
    const buffer = entryCandidate * 0.0005;
    stop =
      bias === "buy"
        ? Math.min(confirmation.candle.low, relevantZone?.low ?? confirmation.candle.low) - buffer
        : Math.max(confirmation.candle.high, relevantZone?.high ?? confirmation.candle.high) + buffer;
    stopDistance = Math.abs(entryCandidate - stop);
    stopPct = stopDistance / entryCandidate;
  }
  const stopOk = stop !== null && stopDistance > 0 && stopPct <= 0.015;

  // Alvos: TP1 próxima zona contrária 15M/1H (~1:1,5); TP2 próxima zona 4H (~1:3+).
  let tp1: number | null = null;
  let tp2: number | null = null;
  let spaceOk = false;
  let spaceDetail = "sem entrada/stop definidos para medir espaço até o alvo";
  let rr = 0;
  if (bias && stopOk && entryCandidate > 0) {
    const dir = bias === "buy" ? 1 : -1;
    const opposingKinds = bias === "buy" ? SELL_ZONE_KINDS : BUY_ZONE_KINDS;
    const opposing = (timeframes: string[]): ExtendedZone | null => {
      const candidates = allZones
        .filter((z) => opposingKinds.has(z.kind) && timeframes.includes(z.timeframe))
        .filter((z) => (bias === "buy" ? z.low > entryCandidate : z.high < entryCandidate))
        .sort((a, b) =>
          bias === "buy" ? a.low - b.low : b.high - a.high,
        );
      return candidates[0] ?? null;
    };
    const zoneTp1 = opposing(["15M", "1H"]);
    const zoneTp2 = opposing(["4H"]);
    const edge = (zone: ExtendedZone): number => (bias === "buy" ? zone.low : zone.high);

    if (zoneTp1) {
      const zoneRr = Math.abs(edge(zoneTp1) - entryCandidate) / stopDistance;
      if (zoneRr >= 1.2) {
        // Zona longe demais: parcial em 1,5R antes dela; perto: na borda da zona.
        tp1 = zoneRr > 2 ? entryCandidate + dir * 1.5 * stopDistance : edge(zoneTp1);
        spaceOk = true;
        spaceDetail = `próxima zona contrária ${zoneLabel(zoneTp1)} a ${zoneRr.toFixed(2)}R — espaço suficiente até o TP1`;
      } else {
        tp1 = edge(zoneTp1);
        spaceDetail = `zona contrária ${zoneLabel(zoneTp1)} a apenas ${zoneRr.toFixed(2)}R — sem espaço até o alvo`;
      }
    } else {
      tp1 = entryCandidate + dir * 1.5 * stopDistance;
      spaceOk = true;
      spaceDetail = "nenhuma zona contrária 15M/1H no caminho — espaço livre até 1,5R";
    }

    if (zoneTp2) {
      const zoneRr2 = Math.abs(edge(zoneTp2) - entryCandidate) / stopDistance;
      tp2 = edge(zoneTp2);
      if (zoneRr2 < 2) {
        spaceOk = false;
        spaceDetail += `; zona 4H ${zoneLabel(zoneTp2)} a ${zoneRr2.toFixed(2)}R limita o RR abaixo de 1:2`;
      } else {
        spaceDetail += `; TP2 na zona 4H ${zoneLabel(zoneTp2)} (${zoneRr2.toFixed(2)}R)`;
      }
    } else {
      tp2 = entryCandidate + dir * 3 * stopDistance;
      spaceDetail += "; sem zona 4H contrária próxima — TP2 projetado em 3R";
    }

    if (tp1 !== null && tp2 !== null) {
      const rr1 = Math.abs(tp1 - entryCandidate) / stopDistance;
      const rr2 = Math.abs(tp2 - entryCandidate) / stopDistance;
      // RR ponderado: parcial de 50% no TP1 + restante no TP2.
      rr = 0.5 * rr1 + 0.5 * rr2;
      if (rr2 <= rr1) {
        spaceOk = false;
        spaceDetail += "; TP2 não está além do TP1";
      }
    }
  }
  const rrOk = stopOk && rr >= 2;

  const checklist: ChecklistItem[] = [
    {
      key: "htf_trend",
      label: "Tendência HTF alinhada (4H/1H, 15M sem estar contra)",
      ok: htfAligned && m15Aligned,
      detail: `${biasDetail}; 15M em ${trend15m.label}, estrutura: ${structure15m.detail}`,
    },
    {
      key: "zone_location",
      label: "Preço em zona relevante (dentro ou <= 0,3%)",
      ok: relevantZone !== null,
      detail: relevantZone
        ? `preço ${fmt(price)} em/perto de ${zoneLabel(relevantZone)} (distância ${pct(zoneDistance(relevantZone, price) / price)})`
        : bias
          ? `nenhuma zona do lado do viés a <= 0,3% do preço ${fmt(price)} (mais próxima a ${Number.isFinite(nearestZoneDistance) ? pct(nearestZoneDistance) : "n/d"})`
          : "sem viés definido — localização em zona não se aplica",
    },
    {
      key: "confirmation_candle",
      label: "Vela de confirmação com rejeição da zona (5M/1M)",
      ok: confirmation !== null,
      detail: confirmation
        ? `${confirmation.timeframe}: ${confirmation.pattern.detail}`
        : "nenhum pin bar/engolfo/inside bar/doji/harami a favor do viés rejeitando a zona",
    },
    {
      key: "volume",
      label: "Volume acima da média de 20",
      ok: volumeOk,
      detail: volumeDetail,
    },
    {
      key: "target_space",
      label: "Espaço até o próximo alvo",
      ok: spaceOk,
      detail: spaceDetail,
    },
    {
      key: "risk_reward",
      label: "RR >= 1:2 e stop <= 1,5%",
      ok: rrOk,
      detail:
        stop === null
          ? "stop/RR ainda não calculáveis (falta confirmação)"
          : `stop ${fmt(stop)} (${pct(stopPct)} do preço${stopPct > 0.015 ? " — acima do teto de 1,5%, trade proibido" : ""}), RR ponderado ${rr.toFixed(2)} (parcial 50% TP1 + TP2)`,
    },
    {
      key: "news",
      label: "Sem notícia importante em breve",
      // PENDÊNCIA documentada: sem calendário econômico integrado, não dá para
      // automatizar o fechamento 5min antes de notícia. Item passa com o
      // aviso honesto; integrar calendário é trabalho futuro, não fingir.
      ok: true,
      detail: "calendário de notícias não integrado — verificar manualmente (fechamento pré-notícia pendente de integração)",
    },
  ];

  const allChecklistOk = checklist.every((item) => item.ok);

  // Motivo de espera mais específico possível (nunca forçar trade).
  let missingTrigger: string | null = null;
  if (!session.open) {
    missingTrigger = input.sessionOverride
      ? `sessão da cópia fechada (${session.label})`
      : `fora das sessões de Brasília (04h–07h, 09h30–12h, 14h–17h); próxima abertura em ~${minutesToNextSession(now)} min`;
  } else if (!bias) {
    missingTrigger = `sem viés HTF operável: ${biasDetail}`;
  } else if (!htfAligned || !m15Aligned) {
    missingTrigger = `timeframes desalinhados (${biasDetail}; 15M ${trend15m.label}) — aguardar realinhamento a favor do 4H`;
  } else if (!relevantZone) {
    missingTrigger = `aguardar preço chegar a zona relevante do lado ${bias === "buy" ? "comprador" : "vendedor"} (<= 0,3%)`;
  } else if (!confirmation) {
    missingTrigger = `preço na zona ${zoneLabel(relevantZone)}, aguardar vela de confirmação 5M/1M com rejeição`;
  } else if (!volumeOk) {
    missingTrigger = `confirmação presente, mas volume não confirma (${volumeDetail})`;
  } else if (!stopOk) {
    missingTrigger = `stop necessário de ${pct(stopPct)} ultrapassa o teto de 1,5% — setup descartado`;
  } else if (!spaceOk || !rrOk) {
    missingTrigger = `sem espaço/RR suficiente: ${spaceDetail}; RR ponderado ${rr.toFixed(2)}`;
  } else if (!triggerBroken) {
    missingTrigger = `aguardar rompimento da ${bias === "buy" ? "máxima" : "mínima"} da vela de confirmação em ${triggerPrice !== null ? fmt(triggerPrice) : "-"} (nunca entrar só no toque)`;
  } else if (triggerTooFar) {
    missingTrigger = `preço já afastou do gatilho ${triggerPrice !== null ? fmt(triggerPrice) : "-"} — não perseguir o movimento`;
  } else if (!allChecklistOk) {
    const failed = checklist.filter((i) => !i.ok).map((i) => i.label);
    missingTrigger = `checklist incompleto: ${failed.join("; ")}`;
  }

  let signal: Signal | null = null;
  if (
    session.open &&
    bias &&
    relevantZone &&
    confirmation &&
    triggerBroken &&
    !triggerTooFar &&
    allChecklistOk &&
    stop !== null &&
    tp1 !== null &&
    tp2 !== null &&
    price > 0
  ) {
    // signalKey determinístico para idempotência: ativo + direção + zona +
    // hora da vela 15M atual. Reanalisar o mesmo setup não duplica execução.
    const m15Time = last(m15) ? candleTimeMs(last(m15) as Candle) : Number.NaN;
    const m15Stamp = Number.isFinite(m15Time)
      ? new Date(m15Time).toISOString()
      : "sem-tempo";
    const signalKey = [
      asset,
      bias,
      relevantZone.kind,
      relevantZone.low.toPrecision(8),
      relevantZone.high.toPrecision(8),
      m15Stamp,
    ].join("|");
    signal = {
      asset,
      strategy,
      direction: bias,
      entry: price,
      stop,
      tp1,
      tp2,
      rr,
      reason:
        `${strategy}: ${bias === "buy" ? "COMPRA" : "VENDA"} ${asset} — ${biasDetail}; ` +
        `zona ${zoneLabel(relevantZone)}; confirmação ${confirmation.timeframe} (${confirmation.pattern.detail}); ` +
        `gatilho rompido em ${triggerPrice !== null ? fmt(triggerPrice) : "-"}; ${volumeDetail}; ` +
        `stop ${fmt(stop)} (${pct(stopPct)}), TP1 ${fmt(tp1)}, TP2 ${fmt(tp2)}, RR ponderado ${rr.toFixed(2)}`,
      signalKey,
    } as Signal;
  }

  const verdict = signal
    ? "SINAL VÁLIDO"
    : session.open
      ? "AGUARDAR GATILHO"
      : "SEM TRADE (fora de sessão)";

  const summary = signal
    ? signal.reason
    : `${strategy} ${asset}: preço ${fmt(price)}, viés ${bias ?? "neutro"} (${biasDetail}). ` +
      `Sessão ${session.open ? `aberta (${session.label}, fecha em ${session.minutesToClose} min)` : "fechada"}. ` +
      `${missingTrigger ?? "sem setup completo"}.`;

  // Zonas mais próximas do preço primeiro, para leitura/logs.
  const zonesForResult = [...allZones]
    .sort((a, b) => zoneDistance(a, price) - zoneDistance(b, price))
    .slice(0, 12);

  return {
    asset,
    strategy,
    sessionOpen: session.open,
    price,
    bias,
    summary,
    zones: zonesForResult,
    checklist,
    signal,
    verdict,
    missingTrigger: signal ? null : missingTrigger,
  } as AnalysisResult;
}
