// Indicadores técnicos puros do Terminal Deriv (Aura).
// Todas as funções retornam arrays alinhados às velas de entrada,
// usando null nos períodos de aquecimento (warm-up).

export interface Candle {
  time: number; // epoch em segundos (ou ms — só precisa ser monotônico)
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export type ChartType = "candles" | "bars" | "line" | "area" | "heikin";

export type IndicatorId =
  | "sma"
  | "ema"
  | "wma"
  | "bollinger"
  | "keltner"
  | "donchian"
  | "vwap"
  | "ichimoku"
  | "sar"
  | "volume"
  | "rsi"
  | "macd"
  | "stochastic"
  | "atr"
  | "adx"
  | "cci"
  | "williams"
  | "obv";

export const INDICATORS: { id: IndicatorId; label: string; overlay: boolean }[] = [
  { id: "sma", label: "SMA", overlay: true },
  { id: "ema", label: "EMA", overlay: true },
  { id: "wma", label: "WMA", overlay: true },
  { id: "bollinger", label: "Bollinger", overlay: true },
  { id: "keltner", label: "Keltner", overlay: true },
  { id: "donchian", label: "Donchian", overlay: true },
  { id: "vwap", label: "VWAP", overlay: true },
  { id: "ichimoku", label: "Ichimoku", overlay: true },
  { id: "sar", label: "Parabolic SAR", overlay: true },
  { id: "volume", label: "Volume", overlay: false },
  { id: "rsi", label: "RSI", overlay: false },
  { id: "macd", label: "MACD", overlay: false },
  { id: "stochastic", label: "Stochastic", overlay: false },
  { id: "atr", label: "ATR", overlay: false },
  { id: "adx", label: "ADX", overlay: false },
  { id: "cci", label: "CCI", overlay: false },
  { id: "williams", label: "Williams %R", overlay: false },
  { id: "obv", label: "OBV", overlay: false },
];

export type Series = (number | null)[];

const closes = (c: Candle[]): number[] => c.map((x) => x.close);
const typical = (c: Candle): number => (c.high + c.low + c.close) / 3;

/** Média móvel simples. */
export function sma(values: number[], period: number): Series {
  const out: Series = new Array(values.length).fill(null);
  if (period <= 0) return out;
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

/** Média móvel exponencial (semeada com SMA do primeiro período). */
export function ema(values: number[], period: number): Series {
  const out: Series = new Array(values.length).fill(null);
  if (period <= 0 || values.length === 0) return out;
  const k = 2 / (period + 1);
  let prev: number | null = null;
  let seed = 0;
  for (let i = 0; i < values.length; i++) {
    if (prev === null) {
      seed += values[i];
      if (i === period - 1) {
        prev = seed / period;
        out[i] = prev;
      } else if (i > period - 1) {
        // período maior que a série: usa o que há
        prev = values[i];
        out[i] = prev;
      }
    } else {
      prev = values[i] * k + prev * (1 - k);
      out[i] = prev;
    }
  }
  // Série mais curta que o período: EMA recursiva desde o início.
  if (values.length < period) {
    let p = values[0];
    out[0] = p;
    for (let i = 1; i < values.length; i++) {
      p = values[i] * k + p * (1 - k);
      out[i] = p;
    }
  }
  return out;
}

/** Média móvel ponderada linear. */
export function wma(values: number[], period: number): Series {
  const out: Series = new Array(values.length).fill(null);
  if (period <= 0) return out;
  const denom = (period * (period + 1)) / 2;
  for (let i = period - 1; i < values.length; i++) {
    let acc = 0;
    for (let j = 0; j < period; j++) acc += values[i - period + 1 + j] * (j + 1);
    out[i] = acc / denom;
  }
  return out;
}

export interface Bands {
  upper: Series;
  middle: Series;
  lower: Series;
}

/** Bandas de Bollinger (SMA ± mult × desvio-padrão populacional). */
export function bollinger(candles: Candle[], period = 20, mult = 2): Bands {
  const vals = closes(candles);
  const middle = sma(vals, period);
  const upper: Series = new Array(vals.length).fill(null);
  const lower: Series = new Array(vals.length).fill(null);
  for (let i = period - 1; i < vals.length; i++) {
    const m = middle[i];
    if (m === null) continue;
    let sq = 0;
    for (let j = i - period + 1; j <= i; j++) sq += (vals[j] - m) ** 2;
    const sd = Math.sqrt(sq / period);
    upper[i] = m + mult * sd;
    lower[i] = m - mult * sd;
  }
  return { upper, middle, lower };
}

/** True Range de cada vela. */
function trueRanges(candles: Candle[]): number[] {
  return candles.map((c, i) => {
    if (i === 0) return c.high - c.low;
    const pc = candles[i - 1].close;
    return Math.max(c.high - c.low, Math.abs(c.high - pc), Math.abs(c.low - pc));
  });
}

/** ATR com suavização de Wilder. */
export function atr(candles: Candle[], period = 14): Series {
  const tr = trueRanges(candles);
  const out: Series = new Array(candles.length).fill(null);
  if (candles.length === 0) return out;
  let prev: number | null = null;
  let seed = 0;
  for (let i = 0; i < tr.length; i++) {
    if (prev === null) {
      seed += tr[i];
      if (i === period - 1) {
        prev = seed / period;
        out[i] = prev;
      }
    } else {
      prev = (prev * (period - 1) + tr[i]) / period;
      out[i] = prev;
    }
  }
  if (prev === null && tr.length > 0) {
    // série curta: média simples acumulada
    let s = 0;
    for (let i = 0; i < tr.length; i++) {
      s += tr[i];
      out[i] = s / (i + 1);
    }
  }
  return out;
}

/** Canal de Keltner (EMA ± mult × ATR). */
export function keltner(candles: Candle[], period = 20, mult = 2): Bands {
  const middle = ema(closes(candles), period);
  const a = atr(candles, period);
  const upper: Series = candles.map((_, i) =>
    middle[i] !== null && a[i] !== null ? (middle[i] as number) + mult * (a[i] as number) : null,
  );
  const lower: Series = candles.map((_, i) =>
    middle[i] !== null && a[i] !== null ? (middle[i] as number) - mult * (a[i] as number) : null,
  );
  return { upper, middle, lower };
}

/** Canal de Donchian (máxima/mínima do período, meio = média das duas). */
export function donchian(candles: Candle[], period = 20): Bands {
  const upper: Series = new Array(candles.length).fill(null);
  const lower: Series = new Array(candles.length).fill(null);
  const middle: Series = new Array(candles.length).fill(null);
  for (let i = period - 1; i < candles.length; i++) {
    let hi = -Infinity;
    let lo = Infinity;
    for (let j = i - period + 1; j <= i; j++) {
      if (candles[j].high > hi) hi = candles[j].high;
      if (candles[j].low < lo) lo = candles[j].low;
    }
    upper[i] = hi;
    lower[i] = lo;
    middle[i] = (hi + lo) / 2;
  }
  return { upper, middle, lower };
}

/**
 * VWAP acumulado sobre toda a série fornecida.
 * Sem volume (índices sintéticos), cai para preço típico acumulado simples.
 */
export function vwap(candles: Candle[]): Series {
  const out: Series = new Array(candles.length).fill(null);
  let pv = 0;
  let vol = 0;
  let tpSum = 0;
  for (let i = 0; i < candles.length; i++) {
    const tp = typical(candles[i]);
    const v = candles[i].volume > 0 ? candles[i].volume : 0;
    pv += tp * v;
    vol += v;
    tpSum += tp;
    out[i] = vol > 0 ? pv / vol : tpSum / (i + 1);
  }
  return out;
}

export interface Ichimoku {
  tenkan: Series;
  kijun: Series;
  senkouA: Series; // já deslocada +kijunPeriod para frente
  senkouB: Series; // já deslocada +kijunPeriod para frente
  chikou: Series; // fechamento deslocado -kijunPeriod para trás
}

/** Ichimoku Kinko Hyo (9/26/52). Senkou projetada à frente pode passar do fim — é truncada. */
export function ichimoku(
  candles: Candle[],
  tenkanPeriod = 9,
  kijunPeriod = 26,
  senkouBPeriod = 52,
): Ichimoku {
  const n = candles.length;
  const mid = (period: number): Series => {
    const out: Series = new Array(n).fill(null);
    for (let i = period - 1; i < n; i++) {
      let hi = -Infinity;
      let lo = Infinity;
      for (let j = i - period + 1; j <= i; j++) {
        if (candles[j].high > hi) hi = candles[j].high;
        if (candles[j].low < lo) lo = candles[j].low;
      }
      out[i] = (hi + lo) / 2;
    }
    return out;
  };
  const tenkan = mid(tenkanPeriod);
  const kijun = mid(kijunPeriod);
  const senkouBRaw = mid(senkouBPeriod);
  const senkouA: Series = new Array(n).fill(null);
  const senkouB: Series = new Array(n).fill(null);
  const chikou: Series = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    const target = i + kijunPeriod;
    if (target < n) {
      if (tenkan[i] !== null && kijun[i] !== null)
        senkouA[target] = ((tenkan[i] as number) + (kijun[i] as number)) / 2;
      senkouB[target] = senkouBRaw[i];
    }
    const back = i - kijunPeriod;
    if (back >= 0) chikou[back] = candles[i].close;
  }
  return { tenkan, kijun, senkouA, senkouB, chikou };
}

/** Parabolic SAR (passo 0.02, máximo 0.2). */
export function parabolicSar(candles: Candle[], step = 0.02, maxStep = 0.2): Series {
  const n = candles.length;
  const out: Series = new Array(n).fill(null);
  if (n < 2) return out;
  let long = candles[1].close >= candles[0].close;
  let sar = long ? candles[0].low : candles[0].high;
  let ep = long ? candles[0].high : candles[0].low;
  let af = step;
  out[0] = sar;
  for (let i = 1; i < n; i++) {
    sar = sar + af * (ep - sar);
    const c = candles[i];
    if (long) {
      // SAR nunca acima das mínimas das duas velas anteriores
      sar = Math.min(sar, candles[i - 1].low, i >= 2 ? candles[i - 2].low : Infinity);
      if (c.low < sar) {
        long = false;
        sar = ep;
        ep = c.low;
        af = step;
      } else if (c.high > ep) {
        ep = c.high;
        af = Math.min(af + step, maxStep);
      }
    } else {
      sar = Math.max(sar, candles[i - 1].high, i >= 2 ? candles[i - 2].high : -Infinity);
      if (c.high > sar) {
        long = true;
        sar = ep;
        ep = c.high;
        af = step;
      } else if (c.low < ep) {
        ep = c.low;
        af = Math.min(af + step, maxStep);
      }
    }
    out[i] = sar;
  }
  return out;
}

/** RSI de Wilder. */
export function rsi(candles: Candle[], period = 14): Series {
  const vals = closes(candles);
  const out: Series = new Array(vals.length).fill(null);
  if (vals.length <= period) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = vals[i] - vals[i - 1];
    if (d > 0) gain += d;
    else loss -= d;
  }
  gain /= period;
  loss /= period;
  out[period] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  for (let i = period + 1; i < vals.length; i++) {
    const d = vals[i] - vals[i - 1];
    gain = (gain * (period - 1) + Math.max(d, 0)) / period;
    loss = (loss * (period - 1) + Math.max(-d, 0)) / period;
    out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  }
  return out;
}

export interface Macd {
  macd: Series;
  signal: Series;
  histogram: Series;
}

/** MACD clássico 12/26/9. */
export function macd(candles: Candle[], fast = 12, slow = 26, signalPeriod = 9): Macd {
  const vals = closes(candles);
  const ef = ema(vals, fast);
  const es = ema(vals, slow);
  const line: Series = vals.map((_, i) =>
    ef[i] !== null && es[i] !== null ? (ef[i] as number) - (es[i] as number) : null,
  );
  // EMA do sinal apenas sobre os valores válidos da linha MACD
  const signal: Series = new Array(vals.length).fill(null);
  const validIdx: number[] = [];
  const validVals: number[] = [];
  line.forEach((v, i) => {
    if (v !== null) {
      validIdx.push(i);
      validVals.push(v);
    }
  });
  const sigValid = ema(validVals, signalPeriod);
  sigValid.forEach((v, j) => {
    signal[validIdx[j]] = v;
  });
  const histogram: Series = vals.map((_, i) =>
    line[i] !== null && signal[i] !== null
      ? (line[i] as number) - (signal[i] as number)
      : null,
  );
  return { macd: line, signal, histogram };
}

export interface Stochastic {
  k: Series;
  d: Series;
}

/** Stochastic %K/%D (14/3). */
export function stochastic(candles: Candle[], period = 14, smooth = 3): Stochastic {
  const n = candles.length;
  const k: Series = new Array(n).fill(null);
  for (let i = period - 1; i < n; i++) {
    let hi = -Infinity;
    let lo = Infinity;
    for (let j = i - period + 1; j <= i; j++) {
      if (candles[j].high > hi) hi = candles[j].high;
      if (candles[j].low < lo) lo = candles[j].low;
    }
    k[i] = hi === lo ? 50 : ((candles[i].close - lo) / (hi - lo)) * 100;
  }
  // %D = SMA do %K válido
  const d: Series = new Array(n).fill(null);
  const idx: number[] = [];
  const vals: number[] = [];
  k.forEach((v, i) => {
    if (v !== null) {
      idx.push(i);
      vals.push(v);
    }
  });
  sma(vals, smooth).forEach((v, j) => {
    d[idx[j]] = v;
  });
  return { k, d };
}

export interface Adx {
  adx: Series;
  plusDi: Series;
  minusDi: Series;
}

/** ADX/+DI/−DI de Wilder. */
export function adx(candles: Candle[], period = 14): Adx {
  const n = candles.length;
  const adxOut: Series = new Array(n).fill(null);
  const plusDi: Series = new Array(n).fill(null);
  const minusDi: Series = new Array(n).fill(null);
  if (n < period + 1) return { adx: adxOut, plusDi, minusDi };
  const tr = trueRanges(candles);
  const plusDm = new Array<number>(n).fill(0);
  const minusDm = new Array<number>(n).fill(0);
  for (let i = 1; i < n; i++) {
    const up = candles[i].high - candles[i - 1].high;
    const down = candles[i - 1].low - candles[i].low;
    plusDm[i] = up > down && up > 0 ? up : 0;
    minusDm[i] = down > up && down > 0 ? down : 0;
  }
  // Suavização de Wilder (soma inicial, depois recursiva)
  let sTr = 0;
  let sPlus = 0;
  let sMinus = 0;
  for (let i = 1; i <= period; i++) {
    sTr += tr[i];
    sPlus += plusDm[i];
    sMinus += minusDm[i];
  }
  const dx: Series = new Array(n).fill(null);
  const calcDi = (i: number): void => {
    if (sTr === 0) return;
    const p = (100 * sPlus) / sTr;
    const m = (100 * sMinus) / sTr;
    plusDi[i] = p;
    minusDi[i] = m;
    dx[i] = p + m === 0 ? 0 : (100 * Math.abs(p - m)) / (p + m);
  };
  calcDi(period);
  for (let i = period + 1; i < n; i++) {
    sTr = sTr - sTr / period + tr[i];
    sPlus = sPlus - sPlus / period + plusDm[i];
    sMinus = sMinus - sMinus / period + minusDm[i];
    calcDi(i);
  }
  // ADX = média de Wilder do DX
  const firstAdx = period * 2 - 1;
  if (firstAdx < n) {
    let sum = 0;
    let count = 0;
    for (let i = period; i <= firstAdx; i++) {
      if (dx[i] !== null) {
        sum += dx[i] as number;
        count++;
      }
    }
    if (count > 0) {
      let prev = sum / count;
      adxOut[firstAdx] = prev;
      for (let i = firstAdx + 1; i < n; i++) {
        if (dx[i] === null) continue;
        prev = (prev * (period - 1) + (dx[i] as number)) / period;
        adxOut[i] = prev;
      }
    }
  }
  return { adx: adxOut, plusDi, minusDi };
}

/** CCI (Commodity Channel Index). */
export function cci(candles: Candle[], period = 20): Series {
  const tp = candles.map(typical);
  const mean = sma(tp, period);
  const out: Series = new Array(candles.length).fill(null);
  for (let i = period - 1; i < candles.length; i++) {
    const m = mean[i];
    if (m === null) continue;
    let dev = 0;
    for (let j = i - period + 1; j <= i; j++) dev += Math.abs(tp[j] - m);
    dev /= period;
    out[i] = dev === 0 ? 0 : (tp[i] - m) / (0.015 * dev);
  }
  return out;
}

/** Williams %R (−100..0). */
export function williamsR(candles: Candle[], period = 14): Series {
  const n = candles.length;
  const out: Series = new Array(n).fill(null);
  for (let i = period - 1; i < n; i++) {
    let hi = -Infinity;
    let lo = Infinity;
    for (let j = i - period + 1; j <= i; j++) {
      if (candles[j].high > hi) hi = candles[j].high;
      if (candles[j].low < lo) lo = candles[j].low;
    }
    out[i] = hi === lo ? -50 : ((hi - candles[i].close) / (hi - lo)) * -100;
  }
  return out;
}

/** OBV (On-Balance Volume). */
export function obv(candles: Candle[]): Series {
  const out: Series = new Array(candles.length).fill(null);
  let acc = 0;
  for (let i = 0; i < candles.length; i++) {
    if (i > 0) {
      if (candles[i].close > candles[i - 1].close) acc += candles[i].volume;
      else if (candles[i].close < candles[i - 1].close) acc -= candles[i].volume;
    }
    out[i] = acc;
  }
  return out;
}

/** Converte velas normais em Heikin Ashi. */
export function heikinAshi(candles: Candle[]): Candle[] {
  const out: Candle[] = [];
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const close = (c.open + c.high + c.low + c.close) / 4;
    const open = i === 0 ? (c.open + c.close) / 2 : (out[i - 1].open + out[i - 1].close) / 2;
    out.push({
      time: c.time,
      open,
      close,
      high: Math.max(c.high, open, close),
      low: Math.min(c.low, open, close),
      volume: c.volume,
    });
  }
  return out;
}
