// Gráfico interativo estilo TradingView do Terminal Deriv (Aura).
// Canvas puro (sem biblioteca de gráfico): pan, zoom, pinch, crosshair,
// tipos de gráfico, 18 indicadores e ferramentas de desenho persistidas
// por corretora+símbolo em localStorage.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  INDICATORS,
  adx,
  atr,
  bollinger,
  cci,
  donchian,
  ema,
  heikinAshi,
  ichimoku,
  keltner,
  macd,
  obv,
  parabolicSar,
  rsi,
  sma,
  stochastic,
  vwap,
  williamsR,
  wma,
  type Candle,
  type ChartType,
  type IndicatorId,
  type Series,
} from "./indicators";

export interface ChartColors {
  up: string;
  down: string;
  background: string;
  grid: string;
  text: string;
  line: string;
}

const DEFAULT_COLORS: ChartColors = {
  up: "#00e5a0",
  down: "#ff3860",
  background: "#05070a",
  grid: "#16202e",
  text: "#8fa3bf",
  line: "#00e5ff",
};

type DrawTool =
  | "cursor"
  | "trendline"
  | "ray"
  | "hline"
  | "vline"
  | "rect"
  | "fib"
  | "text"
  | "marker"
  | "eraser";

interface DrawPoint {
  time: number;
  price: number;
}

interface Drawing {
  id: string;
  tool: Exclude<DrawTool, "cursor" | "eraser">;
  points: DrawPoint[];
  text?: string;
}

interface Persisted {
  chartType: ChartType;
  indicators: IndicatorId[];
  colors: ChartColors;
  drawings: Drawing[];
}

const DRAW_TOOLS: { id: DrawTool; label: string }[] = [
  { id: "cursor", label: "Cursor" },
  { id: "trendline", label: "Linha de tendência" },
  { id: "ray", label: "Raio" },
  { id: "hline", label: "Linha horizontal" },
  { id: "vline", label: "Linha vertical" },
  { id: "rect", label: "Retângulo" },
  { id: "fib", label: "Fibonacci" },
  { id: "text", label: "Texto" },
  { id: "marker", label: "Marcador" },
  { id: "eraser", label: "Borracha" },
];

const CHART_TYPES: { id: ChartType; label: string }[] = [
  { id: "candles", label: "Velas" },
  { id: "bars", label: "Barras" },
  { id: "line", label: "Linha" },
  { id: "area", label: "Área" },
  { id: "heikin", label: "Heikin Ashi" },
];

const FIB_LEVELS = [0, 0.236, 0.382, 0.5, 0.618, 1];
const OVERLAY_PALETTE = ["#00e5ff", "#b388ff", "#ffd54f", "#ff8a65", "#69f0ae", "#f48fb1"];
const AXIS_W = 68;
const TIME_H = 22;
const PANEL_H = 76;

const storageKey = (broker: string, symbol: string): string =>
  `aura-terminal-chart:${broker}:${symbol}`;

function loadPersisted(broker: string, symbol: string): Partial<Persisted> {
  try {
    const raw = localStorage.getItem(storageKey(broker, symbol));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Partial<Persisted>;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/** Formata preço com casas decimais conforme a magnitude. */
function fmtPrice(v: number): string {
  if (!Number.isFinite(v)) return "—";
  const a = Math.abs(v);
  const dec = a >= 1000 ? 2 : a >= 10 ? 3 : a >= 1 ? 4 : 5;
  return v.toFixed(dec);
}

function fmtCompact(v: number): string {
  const a = Math.abs(v);
  if (a >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (a >= 1e3) return `${(v / 1e3).toFixed(1)}k`;
  return v.toFixed(a >= 100 ? 0 : 2);
}

/** Aplica alfa a cor hex de 6 dígitos; outras cores voltam como estão. */
const withAlpha = (color: string, alphaHex: string): string =>
  /^#[0-9a-f]{6}$/i.test(color) ? color + alphaHex : color;

/** Tempo da vela pode vir em segundos ou ms; normaliza para ms. */
const toMs = (t: number): number => (t > 1e12 ? t : t * 1000);

function fmtTime(t: number, spanMs: number): string {
  const d = new Date(toMs(t));
  const pad = (n: number): string => String(n).padStart(2, "0");
  if (spanMs > 3 * 24 * 3600 * 1000)
    return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}`;
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Distância de um ponto a um segmento (para a borracha). */
function distToSegment(
  px: number, py: number, x1: number, y1: number, x2: number, y2: number,
): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len2));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

interface Props {
  candles: Candle[];
  symbol: string;
  broker: string;
  livePrice?: number | null;
  colors?: Partial<ChartColors>;
}

export default function Chart({ candles, symbol, broker, livePrice, colors: colorsProp }: Props) {
  const initial = useMemo(() => loadPersisted(broker, symbol), [broker, symbol]);
  const [chartType, setChartType] = useState<ChartType>(initial.chartType ?? "candles");
  const [active, setActive] = useState<IndicatorId[]>(initial.indicators ?? ["volume"]);
  const [colors, setColors] = useState<ChartColors>({
    ...DEFAULT_COLORS,
    ...(initial.colors ?? {}),
    ...(colorsProp ?? {}),
  });
  const [drawings, setDrawings] = useState<Drawing[]>(initial.drawings ?? []);
  const [tool, setTool] = useState<DrawTool>("cursor");
  const [menu, setMenu] = useState<"indicators" | "draw" | "colors" | null>(null);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const sizeRef = useRef({ w: 0, h: 0 });
  const rafRef = useRef<number | null>(null);
  // Vista: índice fracionário na borda esquerda + px por vela + zoom vertical.
  const viewRef = useRef({ start: 0, spacing: 8, yFactor: 1, initialized: false });
  const mouseRef = useRef<{ x: number; y: number } | null>(null);
  const draftRef = useRef<DrawPoint[]>([]);
  const dragRef = useRef<{
    kind: "pan" | "axis" | null;
    lastX: number;
    lastY: number;
  }>({ kind: null, lastX: 0, lastY: 0 });
  const pointersRef = useRef(new Map<number, { x: number; y: number }>());
  const pinchRef = useRef<{ dist: number; spacing: number; centerIdx: number } | null>(null);
  const prevCountRef = useRef(0);
  // Faixa de preço do último frame (p/ converter clique ↔ preço com overlays).
  const rangeRef = useRef<{ min: number; max: number; mainH: number } | null>(null);
  const keyRef = useRef(storageKey(broker, symbol));

  // Troca de símbolo/corretora: recarrega aparência e desenhos persistidos.
  useEffect(() => {
    const key = storageKey(broker, symbol);
    if (keyRef.current === key) return;
    keyRef.current = key;
    const p = loadPersisted(broker, symbol);
    setChartType(p.chartType ?? "candles");
    setActive(p.indicators ?? ["volume"]);
    setColors({ ...DEFAULT_COLORS, ...(p.colors ?? {}), ...(colorsProp ?? {}) });
    setDrawings(p.drawings ?? []);
    draftRef.current = [];
    viewRef.current.initialized = false;
    prevCountRef.current = 0;
    // colorsProp intencionalmente fora: só vale na troca de símbolo.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [broker, symbol]);

  // Persiste aparência + desenhos por broker+symbol.
  useEffect(() => {
    try {
      const data: Persisted = { chartType, indicators: active, colors, drawings };
      localStorage.setItem(storageKey(broker, symbol), JSON.stringify(data));
    } catch {
      // localStorage indisponível: segue sem persistir
    }
  }, [broker, symbol, chartType, active, colors, drawings]);

  const display = useMemo<Candle[]>(
    () => (chartType === "heikin" ? heikinAshi(candles) : candles),
    [candles, chartType],
  );

  const oscillators = useMemo(
    () => INDICATORS.filter((i) => !i.overlay && active.includes(i.id)),
    [active],
  );

  // Séries dos indicadores ativos (recalcula só quando velas/seleção mudam).
  const series = useMemo(() => {
    const closesArr = candles.map((c) => c.close);
    const map = new Map<IndicatorId, unknown>();
    for (const id of active) {
      switch (id) {
        case "sma": map.set(id, sma(closesArr, 20)); break;
        case "ema": map.set(id, ema(closesArr, 20)); break;
        case "wma": map.set(id, wma(closesArr, 20)); break;
        case "bollinger": map.set(id, bollinger(candles)); break;
        case "keltner": map.set(id, keltner(candles)); break;
        case "donchian": map.set(id, donchian(candles)); break;
        case "vwap": map.set(id, vwap(candles)); break;
        case "ichimoku": map.set(id, ichimoku(candles)); break;
        case "sar": map.set(id, parabolicSar(candles)); break;
        case "rsi": map.set(id, rsi(candles)); break;
        case "macd": map.set(id, macd(candles)); break;
        case "stochastic": map.set(id, stochastic(candles)); break;
        case "atr": map.set(id, atr(candles)); break;
        case "adx": map.set(id, adx(candles)); break;
        case "cci": map.set(id, cci(candles)); break;
        case "williams": map.set(id, williamsR(candles)); break;
        case "obv": map.set(id, obv(candles)); break;
        case "volume": break; // desenhado direto das velas
      }
    }
    return map;
  }, [candles, active]);

  // Intervalo típico entre velas (para extrapolar tempo fora da série).
  const dt = useMemo(() => {
    if (candles.length < 2) return 60;
    return candles[candles.length - 1].time - candles[candles.length - 2].time || 60;
  }, [candles]);

  const timeForIndex = useCallback(
    (idx: number): number => {
      if (candles.length === 0) return 0;
      if (idx <= 0) return candles[0].time + idx * dt;
      if (idx >= candles.length - 1)
        return candles[candles.length - 1].time + (idx - (candles.length - 1)) * dt;
      const i = Math.floor(idx);
      const f = idx - i;
      return candles[i].time + (candles[i + 1].time - candles[i].time) * f;
    },
    [candles, dt],
  );

  const indexForTime = useCallback(
    (time: number): number => {
      if (candles.length === 0) return 0;
      if (time <= candles[0].time) return (time - candles[0].time) / dt;
      const last = candles[candles.length - 1];
      if (time >= last.time) return candles.length - 1 + (time - last.time) / dt;
      let lo = 0;
      let hi = candles.length - 1;
      while (hi - lo > 1) {
        const midIdx = (lo + hi) >> 1;
        if (candles[midIdx].time <= time) lo = midIdx;
        else hi = midIdx;
      }
      const span = candles[hi].time - candles[lo].time;
      return span === 0 ? lo : lo + (time - candles[lo].time) / span;
    },
    [candles, dt],
  );

  const resetView = useCallback(() => {
    const { w } = sizeRef.current;
    const plotW = Math.max(50, w - AXIS_W);
    const visible = Math.min(Math.max(candles.length, 1), 120);
    viewRef.current.spacing = Math.max(2, plotW / visible);
    viewRef.current.start = candles.length - visible + 4; // respiro à direita
    viewRef.current.yFactor = 1;
    viewRef.current.initialized = true;
  }, [candles.length]);

  // ---------- desenho ----------
  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const { w, h } = sizeRef.current;
    if (w === 0 || h === 0) return;
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = colors.background;
    ctx.fillRect(0, 0, w, h);
    if (display.length === 0) return;

    const view = viewRef.current;
    if (!view.initialized) resetView();
    const plotW = Math.max(50, w - AXIS_W);
    const panelsH = oscillators.length * PANEL_H;
    const mainH = Math.max(80, h - TIME_H - panelsH);
    const xFor = (i: number): number => (i - view.start) * view.spacing + view.spacing / 2;
    const firstIdx = Math.max(0, Math.floor(view.start) - 1);
    const lastIdx = Math.min(display.length - 1, Math.ceil(view.start + plotW / view.spacing) + 1);

    // Faixa de preço visível (velas + overlays), com respiro e zoom vertical.
    let min = Infinity;
    let max = -Infinity;
    for (let i = firstIdx; i <= lastIdx; i++) {
      if (display[i].low < min) min = display[i].low;
      if (display[i].high > max) max = display[i].high;
    }
    const overlaySeries: { id: IndicatorId; lines: Series[] }[] = [];
    let paletteIdx = 0;
    const colorOf = new Map<IndicatorId, string>();
    for (const ind of INDICATORS) {
      if (!ind.overlay || !active.includes(ind.id)) continue;
      colorOf.set(ind.id, OVERLAY_PALETTE[paletteIdx++ % OVERLAY_PALETTE.length]);
      const data = series.get(ind.id);
      let lines: Series[] = [];
      if (Array.isArray(data)) lines = [data as Series];
      else if (data && typeof data === "object") {
        const obj = data as Record<string, Series>;
        lines = Object.values(obj).filter(Array.isArray);
      }
      overlaySeries.push({ id: ind.id, lines });
      for (const line of lines)
        for (let i = firstIdx; i <= lastIdx; i++) {
          const v = line[i];
          if (v !== null && v !== undefined && Number.isFinite(v)) {
            if (v < min) min = v;
            if (v > max) max = v;
          }
        }
    }
    if (!Number.isFinite(min) || !Number.isFinite(max) || min === max) {
      min = (display[display.length - 1]?.close ?? 0) - 1;
      max = min + 2;
    }
    const pad = (max - min) * 0.08;
    min -= pad;
    max += pad;
    const center = (min + max) / 2;
    const half = ((max - min) / 2) * view.yFactor;
    min = center - half;
    max = center + half;
    const yFor = (p: number): number => mainH - ((p - min) / (max - min)) * mainH;
    rangeRef.current = { min, max, mainH };

    ctx.font = "11px system-ui, sans-serif";
    ctx.textBaseline = "middle";

    // Grade horizontal + eixo de preço (suprime rótulo sob a pill do último preço).
    const lastPrice = livePrice ?? display[display.length - 1].close;
    const lastY = yFor(lastPrice);
    const rows = 6;
    ctx.strokeStyle = colors.grid;
    ctx.fillStyle = colors.text;
    ctx.lineWidth = 1;
    for (let r = 0; r <= rows; r++) {
      const p = min + ((max - min) * r) / rows;
      const y = Math.round(yFor(p)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(plotW, y);
      ctx.stroke();
      if (Math.abs(y - lastY) > 11) ctx.fillText(fmtPrice(p), plotW + 6, y);
    }
    // Grade vertical + eixo de tempo.
    const spanMs =
      display.length > 1
        ? Math.abs(toMs(display[lastIdx].time) - toMs(display[firstIdx].time))
        : 0;
    const labelEvery = Math.max(1, Math.ceil(72 / view.spacing));
    ctx.textAlign = "center";
    for (let i = firstIdx; i <= lastIdx; i++) {
      if (i % labelEvery !== 0) continue;
      const x = Math.round(xFor(i)) + 0.5;
      ctx.strokeStyle = colors.grid;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h - TIME_H);
      ctx.stroke();
      ctx.fillStyle = colors.text;
      ctx.fillText(fmtTime(display[i].time, spanMs), x, h - TIME_H / 2);
    }
    ctx.textAlign = "left";

    const drawLine = (
      line: Series, color: string, top: number, height: number,
      lo: number, hi: number, widthPx = 1.4, dashed = false,
    ): void => {
      ctx.strokeStyle = color;
      ctx.lineWidth = widthPx;
      ctx.setLineDash(dashed ? [4, 4] : []);
      ctx.beginPath();
      let started = false;
      for (let i = firstIdx; i <= lastIdx; i++) {
        const v = line[i];
        if (v === null || v === undefined || !Number.isFinite(v)) {
          started = false;
          continue;
        }
        const x = xFor(i);
        const y = top + height - ((v - lo) / (hi - lo)) * height;
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else ctx.lineTo(x, y);
      }
      ctx.stroke();
      ctx.setLineDash([]);
    };

    // Nuvem do Ichimoku (entre Senkou A e B).
    if (active.includes("ichimoku")) {
      const ichi = series.get("ichimoku") as
        | { senkouA: Series; senkouB: Series }
        | undefined;
      if (ichi) {
        ctx.beginPath();
        let started = false;
        for (let i = firstIdx; i <= lastIdx; i++) {
          const v = ichi.senkouA[i];
          if (v === null) continue;
          const x = xFor(i);
          if (!started) { ctx.moveTo(x, yFor(v)); started = true; }
          else ctx.lineTo(x, yFor(v));
        }
        for (let i = lastIdx; i >= firstIdx; i--) {
          const v = ichi.senkouB[i];
          if (v !== null) ctx.lineTo(xFor(i), yFor(v));
        }
        ctx.closePath();
        ctx.fillStyle = "rgba(0,229,255,0.08)";
        ctx.fill();
      }
    }

    // Preço conforme o tipo de gráfico.
    const bodyW = Math.max(1, Math.min(view.spacing * 0.7, 24));
    if (chartType === "line" || chartType === "area") {
      const closesLine: Series = display.map((c) => c.close);
      if (chartType === "area") {
        ctx.beginPath();
        let started = false;
        for (let i = firstIdx; i <= lastIdx; i++) {
          const x = xFor(i);
          const y = yFor(display[i].close);
          if (!started) { ctx.moveTo(x, y); started = true; }
          else ctx.lineTo(x, y);
        }
        ctx.lineTo(xFor(lastIdx), mainH);
        ctx.lineTo(xFor(firstIdx), mainH);
        ctx.closePath();
        const grad = ctx.createLinearGradient(0, 0, 0, mainH);
        grad.addColorStop(0, withAlpha(colors.line, "55"));
        grad.addColorStop(1, withAlpha(colors.line, "00"));
        ctx.fillStyle = grad;
        ctx.fill();
      }
      drawLine(closesLine, colors.line, 0, mainH, min, max, 1.8);
    } else {
      for (let i = firstIdx; i <= lastIdx; i++) {
        const c = display[i];
        const x = xFor(i);
        const up = c.close >= c.open;
        const col = up ? colors.up : colors.down;
        ctx.strokeStyle = col;
        ctx.fillStyle = col;
        ctx.lineWidth = 1;
        if (chartType === "bars") {
          ctx.beginPath();
          ctx.moveTo(x, yFor(c.high));
          ctx.lineTo(x, yFor(c.low));
          ctx.moveTo(x - bodyW / 2, yFor(c.open));
          ctx.lineTo(x, yFor(c.open));
          ctx.moveTo(x, yFor(c.close));
          ctx.lineTo(x + bodyW / 2, yFor(c.close));
          ctx.stroke();
        } else {
          // velas e Heikin Ashi
          ctx.beginPath();
          ctx.moveTo(x, yFor(c.high));
          ctx.lineTo(x, yFor(c.low));
          ctx.stroke();
          const yO = yFor(c.open);
          const yC = yFor(c.close);
          ctx.fillRect(x - bodyW / 2, Math.min(yO, yC), bodyW, Math.max(1, Math.abs(yC - yO)));
        }
      }
    }

    // Overlays.
    for (const { id, lines } of overlaySeries) {
      const col = colorOf.get(id) ?? colors.line;
      if (id === "sar") {
        ctx.fillStyle = col;
        for (let i = firstIdx; i <= lastIdx; i++) {
          const v = lines[0]?.[i];
          if (v !== null && v !== undefined) {
            ctx.beginPath();
            ctx.arc(xFor(i), yFor(v), 1.8, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      } else if (id === "bollinger" || id === "keltner" || id === "donchian") {
        lines.forEach((line, li) =>
          drawLine(line, col, 0, mainH, min, max, 1.1, li !== 1),
        );
      } else {
        lines.forEach((line) => drawLine(line, col, 0, mainH, min, max, 1.4));
      }
      // Rótulo do overlay no canto superior (abaixo da legenda OHLC).
      const labelIdx = INDICATORS.filter((x) => x.overlay && active.includes(x.id)).findIndex(
        (x) => x.id === id,
      );
      ctx.fillStyle = col;
      ctx.fillText(
        INDICATORS.find((x) => x.id === id)?.label ?? id,
        8,
        30 + labelIdx * 14,
      );
    }

    // Subpainéis dos osciladores.
    oscillators.forEach((ind, pi) => {
      const top = mainH + pi * PANEL_H;
      ctx.strokeStyle = colors.grid;
      ctx.beginPath();
      ctx.moveTo(0, top + 0.5);
      ctx.lineTo(plotW, top + 0.5);
      ctx.stroke();
      ctx.fillStyle = colors.text;
      ctx.fillText(ind.label, 8, top + 10);
      const innerTop = top + 4;
      const innerH = PANEL_H - 10;
      const col = OVERLAY_PALETTE[pi % OVERLAY_PALETTE.length];

      if (ind.id === "volume") {
        let vmax = 0;
        for (let i = firstIdx; i <= lastIdx; i++)
          if (display[i].volume > vmax) vmax = display[i].volume;
        if (vmax <= 0) vmax = 1;
        for (let i = firstIdx; i <= lastIdx; i++) {
          const c = display[i];
          const bh = (c.volume / vmax) * innerH;
          ctx.fillStyle = withAlpha(c.close >= c.open ? colors.up : colors.down, "99");
          ctx.fillRect(xFor(i) - bodyW / 2, innerTop + innerH - bh, bodyW, bh);
        }
        ctx.fillStyle = colors.text;
        ctx.fillText(fmtCompact(vmax), plotW + 6, innerTop + 6);
        return;
      }

      // Linhas do painel + faixa de escala.
      let lines: { data: Series; color: string }[] = [];
      let lo = Infinity;
      let hi = -Infinity;
      let guides: number[] = [];
      const data = series.get(ind.id);
      if (ind.id === "rsi") {
        lines = [{ data: data as Series, color: col }];
        lo = 0; hi = 100; guides = [30, 70];
      } else if (ind.id === "stochastic") {
        const s = data as { k: Series; d: Series };
        lines = [
          { data: s.k, color: col },
          { data: s.d, color: "#ffd54f" },
        ];
        lo = 0; hi = 100; guides = [20, 80];
      } else if (ind.id === "williams") {
        lines = [{ data: data as Series, color: col }];
        lo = -100; hi = 0; guides = [-80, -20];
      } else if (ind.id === "macd") {
        const m = data as { macd: Series; signal: Series; histogram: Series };
        lines = [
          { data: m.macd, color: col },
          { data: m.signal, color: "#ffd54f" },
        ];
        for (let i = firstIdx; i <= lastIdx; i++) {
          for (const v of [m.macd[i], m.signal[i], m.histogram[i]])
            if (v !== null && v !== undefined) {
              if (v < lo) lo = v;
              if (v > hi) hi = v;
            }
        }
        if (!Number.isFinite(lo)) { lo = -1; hi = 1; }
        const mAbs = Math.max(Math.abs(lo), Math.abs(hi), 1e-9);
        lo = -mAbs; hi = mAbs; guides = [0];
        // Histograma
        const zeroY = innerTop + innerH / 2;
        for (let i = firstIdx; i <= lastIdx; i++) {
          const v = m.histogram[i];
          if (v === null || v === undefined) continue;
          const y = innerTop + innerH - ((v - lo) / (hi - lo)) * innerH;
          ctx.fillStyle = withAlpha(v >= 0 ? colors.up : colors.down, "88");
          ctx.fillRect(xFor(i) - bodyW / 2, Math.min(y, zeroY), bodyW, Math.abs(zeroY - y));
        }
      } else if (ind.id === "adx") {
        const a = data as { adx: Series; plusDi: Series; minusDi: Series };
        lines = [
          { data: a.adx, color: col },
          { data: a.plusDi, color: colors.up },
          { data: a.minusDi, color: colors.down },
        ];
        lo = 0; hi = 100; guides = [25];
      } else {
        // atr, cci, obv: escala automática
        lines = [{ data: data as Series, color: col }];
        for (let i = firstIdx; i <= lastIdx; i++) {
          const v = (data as Series)[i];
          if (v !== null && v !== undefined && Number.isFinite(v)) {
            if (v < lo) lo = v;
            if (v > hi) hi = v;
          }
        }
        if (!Number.isFinite(lo) || lo === hi) { lo = (lo || 0) - 1; hi = lo + 2; }
        if (ind.id === "cci") guides = [-100, 100];
        if (ind.id === "obv") guides = [0];
      }
      const padP = (hi - lo) * 0.06;
      lo -= padP;
      hi += padP;
      ctx.strokeStyle = colors.grid;
      ctx.setLineDash([3, 4]);
      for (const g of guides) {
        if (g < lo || g > hi) continue;
        const y = innerTop + innerH - ((g - lo) / (hi - lo)) * innerH;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(plotW, y);
        ctx.stroke();
      }
      ctx.setLineDash([]);
      for (const l of lines) drawLine(l.data, l.color, innerTop, innerH, lo, hi, 1.3);
      ctx.fillStyle = colors.text;
      ctx.fillText(fmtCompact(hi), plotW + 6, innerTop + 6);
      ctx.fillText(fmtCompact(lo), plotW + 6, innerTop + innerH - 4);
    });

    // Desenhos do usuário (coordenadas preço/tempo).
    const ptXY = (p: DrawPoint): { x: number; y: number } => ({
      x: xFor(indexForTime(p.time)),
      y: yFor(p.price),
    });
    const renderDrawing = (d: Drawing, previewPts?: DrawPoint[]): void => {
      const pts = (previewPts ?? d.points).map(ptXY);
      ctx.strokeStyle = "#00e5ff";
      ctx.fillStyle = "#00e5ff";
      ctx.lineWidth = 1.5;
      if (d.tool === "hline" && pts[0]) {
        ctx.beginPath(); ctx.moveTo(0, pts[0].y); ctx.lineTo(plotW, pts[0].y); ctx.stroke();
        ctx.fillText(fmtPrice(d.points[0].price), plotW + 6, pts[0].y - 8);
      } else if (d.tool === "vline" && pts[0]) {
        ctx.beginPath(); ctx.moveTo(pts[0].x, 0); ctx.lineTo(pts[0].x, h - TIME_H); ctx.stroke();
      } else if (d.tool === "trendline" && pts.length >= 2) {
        ctx.beginPath(); ctx.moveTo(pts[0].x, pts[0].y); ctx.lineTo(pts[1].x, pts[1].y); ctx.stroke();
      } else if (d.tool === "ray" && pts.length >= 2) {
        const dx = pts[1].x - pts[0].x;
        const dy = pts[1].y - pts[0].y;
        const t = dx === 0 ? 0 : ((dx > 0 ? plotW : 0) - pts[0].x) / dx;
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        ctx.lineTo(pts[0].x + dx * Math.max(t, 1), pts[0].y + dy * Math.max(t, 1));
        ctx.stroke();
      } else if (d.tool === "rect" && pts.length >= 2) {
        const x = Math.min(pts[0].x, pts[1].x);
        const y = Math.min(pts[0].y, pts[1].y);
        ctx.fillStyle = "rgba(0,229,255,0.10)";
        ctx.fillRect(x, y, Math.abs(pts[1].x - pts[0].x), Math.abs(pts[1].y - pts[0].y));
        ctx.strokeRect(x, y, Math.abs(pts[1].x - pts[0].x), Math.abs(pts[1].y - pts[0].y));
      } else if (d.tool === "fib" && pts.length >= 2) {
        const [p0, p1] = d.points;
        FIB_LEVELS.forEach((lv, li) => {
          const price = p0.price + (p1.price - p0.price) * lv;
          const y = yFor(price);
          ctx.strokeStyle = OVERLAY_PALETTE[li % OVERLAY_PALETTE.length];
          ctx.fillStyle = ctx.strokeStyle;
          ctx.beginPath();
          ctx.moveTo(Math.min(pts[0].x, pts[1].x), y);
          ctx.lineTo(Math.max(pts[0].x, pts[1].x), y);
          ctx.stroke();
          ctx.fillText(`${(lv * 100).toFixed(1)}% ${fmtPrice(price)}`, Math.max(pts[0].x, pts[1].x) + 4, y);
        });
      } else if (d.tool === "text" && pts[0]) {
        ctx.font = "12px system-ui, sans-serif";
        ctx.fillText(d.text ?? "", pts[0].x, pts[0].y);
        ctx.font = "11px system-ui, sans-serif";
      } else if (d.tool === "marker" && pts[0]) {
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y - 7);
        ctx.lineTo(pts[0].x + 6, pts[0].y);
        ctx.lineTo(pts[0].x, pts[0].y + 7);
        ctx.lineTo(pts[0].x - 6, pts[0].y);
        ctx.closePath();
        ctx.fill();
      }
      // Pontos de ancoragem
      ctx.fillStyle = "#00e5ff";
      for (const p of pts) {
        ctx.beginPath();
        ctx.arc(p.x, p.y, 3, 0, Math.PI * 2);
        ctx.fill();
      }
    };
    for (const d of drawings) renderDrawing(d);
    // Prévia do desenho em andamento
    if (draftRef.current.length > 0 && mouseRef.current && tool !== "cursor" && tool !== "eraser") {
      const m = mouseRef.current;
      const idx = view.start + (m.x - view.spacing / 2) / view.spacing;
      const price = min + ((mainH - m.y) / mainH) * (max - min);
      renderDrawing(
        { id: "draft", tool, points: draftRef.current },
        [...draftRef.current, { time: timeForIndex(idx), price }],
      );
    }

    // Linha do último preço + pill no eixo.
    if (lastY >= 0 && lastY <= mainH) {
      const upLast =
        display.length < 2 ||
        lastPrice >= display[display.length - 1].open;
      const col = upLast ? colors.up : colors.down;
      ctx.strokeStyle = col;
      ctx.setLineDash([5, 4]);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, lastY);
      ctx.lineTo(plotW, lastY);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = col;
      const pillH = 18;
      ctx.beginPath();
      ctx.roundRect(plotW + 1, lastY - pillH / 2, AXIS_W - 2, pillH, 4);
      ctx.fill();
      ctx.fillStyle = "#05070a";
      ctx.font = "bold 11px system-ui, sans-serif";
      ctx.fillText(fmtPrice(lastPrice), plotW + 6, lastY);
      ctx.font = "11px system-ui, sans-serif";
    }

    // Crosshair.
    const mouse = mouseRef.current;
    if (mouse && mouse.x <= plotW && mouse.y <= h - TIME_H) {
      ctx.strokeStyle = colors.text;
      ctx.setLineDash([4, 4]);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(Math.round(mouse.x) + 0.5, 0);
      ctx.lineTo(Math.round(mouse.x) + 0.5, h - TIME_H);
      if (mouse.y <= mainH) {
        ctx.moveTo(0, Math.round(mouse.y) + 0.5);
        ctx.lineTo(plotW, Math.round(mouse.y) + 0.5);
      }
      ctx.stroke();
      ctx.setLineDash([]);
      if (mouse.y <= mainH) {
        const price = min + ((mainH - mouse.y) / mainH) * (max - min);
        ctx.fillStyle = "#1c2735";
        ctx.beginPath();
        ctx.roundRect(plotW + 1, mouse.y - 9, AXIS_W - 2, 18, 4);
        ctx.fill();
        ctx.fillStyle = colors.text;
        ctx.fillText(fmtPrice(price), plotW + 6, mouse.y);
      }
      const idx = Math.round(view.start + (mouse.x - view.spacing / 2) / view.spacing);
      if (idx >= 0 && idx < display.length) {
        const label = fmtTime(display[idx].time, spanMs);
        const tw = ctx.measureText(label).width + 12;
        ctx.fillStyle = "#1c2735";
        ctx.beginPath();
        ctx.roundRect(mouse.x - tw / 2, h - TIME_H + 1, tw, TIME_H - 2, 4);
        ctx.fill();
        ctx.fillStyle = colors.text;
        ctx.textAlign = "center";
        ctx.fillText(label, mouse.x, h - TIME_H / 2);
        ctx.textAlign = "left";
      }
    }
  }, [active, chartType, colors, display, drawings, indexForTime, livePrice, oscillators, resetView, series, timeForIndex, tool]);

  const drawRef = useRef(draw);
  drawRef.current = draw;
  const scheduleDraw = useCallback(() => {
    if (rafRef.current !== null) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      drawRef.current();
    });
  }, []);

  useEffect(() => {
    scheduleDraw();
  }, [draw, scheduleDraw]);

  // Novas velas: se estava colado na direita, acompanha o feed.
  useEffect(() => {
    const prev = prevCountRef.current;
    const n = candles.length;
    if (prev > 0 && n > prev && viewRef.current.initialized) {
      const { w } = sizeRef.current;
      const visible = Math.max(1, (w - AXIS_W) / viewRef.current.spacing);
      if (viewRef.current.start + visible >= prev - 6)
        viewRef.current.start += n - prev;
    }
    prevCountRef.current = n;
    scheduleDraw();
  }, [candles.length, scheduleDraw]);

  // ResizeObserver + limpeza de listeners/rAF.
  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (!rect) return;
      sizeRef.current = { w: rect.width, h: rect.height };
      scheduleDraw();
    });
    ro.observe(wrap);
    return () => {
      ro.disconnect();
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    };
  }, [scheduleDraw]);

  // Zoom com roda centrado no cursor (listener não-passivo p/ preventDefault).
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (e: WheelEvent): void => {
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const view = viewRef.current;
      const idxAtCursor = view.start + (x - view.spacing / 2) / view.spacing;
      const factor = Math.exp(-e.deltaY * 0.0012);
      view.spacing = Math.max(1.5, Math.min(80, view.spacing * factor));
      view.start = idxAtCursor - (x - view.spacing / 2) / view.spacing;
      scheduleDraw();
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", onWheel);
  }, [scheduleDraw]);

  // ---------- interação ----------
  const posOf = (e: React.PointerEvent): { x: number; y: number } => {
    const rect = (e.currentTarget as HTMLCanvasElement).getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };

  /** Converte pixel do painel principal em ponto preço/tempo. */
  const pointAt = (x: number, y: number): DrawPoint | null => {
    const range = rangeRef.current;
    if (display.length === 0 || !range || y > range.mainH) return null;
    const view = viewRef.current;
    const idx = view.start + (x - view.spacing / 2) / view.spacing;
    return {
      time: timeForIndex(idx),
      price: range.min + ((range.mainH - y) / range.mainH) * (range.max - range.min),
    };
  };

  /** Borracha: acha o desenho mais próximo do clique (tolerância 8px). */
  const eraseAt = (x: number, y: number): void => {
    const range = rangeRef.current;
    if (!range) return;
    const { min, max, mainH } = range;
    const view = viewRef.current;
    const xy = (p: DrawPoint): { x: number; y: number } => ({
      x: (indexForTime(p.time) - view.start) * view.spacing + view.spacing / 2,
      y: mainH - ((p.price - min) / (max - min)) * mainH,
    });
    let bestId: string | null = null;
    let bestDist = 8;
    for (const d of drawings) {
      const pts = d.points.map(xy);
      let dist = Infinity;
      if (d.tool === "hline" && pts[0]) dist = Math.abs(y - pts[0].y);
      else if (d.tool === "vline" && pts[0]) dist = Math.abs(x - pts[0].x);
      else if (pts.length >= 2)
        dist = distToSegment(x, y, pts[0].x, pts[0].y, pts[1].x, pts[1].y);
      else if (pts[0]) dist = Math.hypot(x - pts[0].x, y - pts[0].y);
      if (d.tool === "rect" && pts.length >= 2) {
        const inside =
          x >= Math.min(pts[0].x, pts[1].x) && x <= Math.max(pts[0].x, pts[1].x) &&
          y >= Math.min(pts[0].y, pts[1].y) && y <= Math.max(pts[0].y, pts[1].y);
        if (inside) dist = 0;
      }
      if (d.tool === "fib" && d.points.length >= 2) {
        for (const lv of FIB_LEVELS) {
          const price = d.points[0].price + (d.points[1].price - d.points[0].price) * lv;
          const fy = mainH - ((price - min) / (max - min)) * mainH;
          dist = Math.min(dist, Math.abs(y - fy));
        }
      }
      if (dist < bestDist) {
        bestDist = dist;
        bestId = d.id;
      }
    }
    if (bestId) setDrawings((prev) => prev.filter((d) => d.id !== bestId));
  };

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>): void => {
    const { x, y } = posOf(e);
    pointersRef.current.set(e.pointerId, { x, y });
    (e.currentTarget as HTMLCanvasElement).setPointerCapture(e.pointerId);
    if (pointersRef.current.size === 2) {
      const [a, b] = [...pointersRef.current.values()];
      const view = viewRef.current;
      const cx = (a.x + b.x) / 2;
      pinchRef.current = {
        dist: Math.hypot(a.x - b.x, a.y - b.y),
        spacing: view.spacing,
        centerIdx: view.start + (cx - view.spacing / 2) / view.spacing,
      };
      dragRef.current.kind = null;
      return;
    }
    const plotW = Math.max(50, sizeRef.current.w - AXIS_W);
    if (x > plotW) {
      dragRef.current = { kind: "axis", lastX: x, lastY: y };
      return;
    }
    if (tool === "eraser") {
      eraseAt(x, y);
      return;
    }
    if (tool !== "cursor") {
      const p = pointAt(x, y);
      if (!p) return;
      if (tool === "hline" || tool === "vline" || tool === "marker") {
        setDrawings((prev) => [
          ...prev,
          { id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, tool, points: [p] },
        ]);
      } else if (tool === "text") {
        const text = window.prompt("Texto do desenho:");
        if (text)
          setDrawings((prev) => [
            ...prev,
            { id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, tool, points: [p], text },
          ]);
      } else if (draftRef.current.length === 0) {
        draftRef.current = [p];
      } else {
        const points = [draftRef.current[0], p];
        draftRef.current = [];
        setDrawings((prev) => [
          ...prev,
          { id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, tool, points },
        ]);
      }
      scheduleDraw();
      return;
    }
    dragRef.current = { kind: "pan", lastX: x, lastY: y };
  };

  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>): void => {
    const { x, y } = posOf(e);
    mouseRef.current = { x, y };
    if (pointersRef.current.has(e.pointerId))
      pointersRef.current.set(e.pointerId, { x, y });

    // Pinch com dois dedos: zoom centrado entre eles.
    if (pointersRef.current.size === 2 && pinchRef.current) {
      const [a, b] = [...pointersRef.current.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      const cx = (a.x + b.x) / 2;
      const view = viewRef.current;
      if (pinchRef.current.dist > 0) {
        view.spacing = Math.max(
          1.5,
          Math.min(80, pinchRef.current.spacing * (dist / pinchRef.current.dist)),
        );
        view.start = pinchRef.current.centerIdx - (cx - view.spacing / 2) / view.spacing;
      }
      scheduleDraw();
      return;
    }

    const drag = dragRef.current;
    if (drag.kind === "pan") {
      viewRef.current.start -= (x - drag.lastX) / viewRef.current.spacing;
      drag.lastX = x;
      drag.lastY = y;
    } else if (drag.kind === "axis") {
      // Arrastar no eixo de preço escala verticalmente.
      viewRef.current.yFactor = Math.max(
        0.1,
        Math.min(10, viewRef.current.yFactor * Math.exp((y - drag.lastY) * 0.005)),
      );
      drag.lastY = y;
    }
    // Legenda OHLC acompanha a vela sob o cursor.
    const view = viewRef.current;
    const idx = Math.round(view.start + (x - view.spacing / 2) / view.spacing);
    const valid = idx >= 0 && idx < display.length ? idx : null;
    setHoverIdx((prev) => (prev === valid ? prev : valid));
    scheduleDraw();
  };

  const endPointer = (e: React.PointerEvent<HTMLCanvasElement>): void => {
    pointersRef.current.delete(e.pointerId);
    if (pointersRef.current.size < 2) pinchRef.current = null;
    if (pointersRef.current.size === 0) dragRef.current.kind = null;
  };

  const onPointerLeave = (): void => {
    mouseRef.current = null;
    setHoverIdx(null);
    scheduleDraw();
  };

  const legendCandle =
    display.length === 0
      ? null
      : display[hoverIdx ?? display.length - 1];
  const legendChange =
    legendCandle && legendCandle.open !== 0
      ? ((legendCandle.close - legendCandle.open) / legendCandle.open) * 100
      : 0;

  const btnCls =
    "rounded border border-cyan-400/20 bg-[#0b1119] px-2 py-1 text-[11px] text-cyan-300 hover:border-cyan-400/50 hover:text-cyan-100 transition-colors";
  const btnActiveCls = "border-cyan-400/70 bg-cyan-400/10 text-cyan-100";

  const toggleIndicator = (id: IndicatorId): void =>
    setActive((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

  const colorFields: { key: keyof ChartColors; label: string }[] = [
    { key: "up", label: "Alta" },
    { key: "down", label: "Baixa" },
    { key: "background", label: "Fundo" },
    { key: "grid", label: "Grade" },
    { key: "text", label: "Texto" },
    { key: "line", label: "Linha" },
  ];

  return (
    <div className="flex h-full w-full flex-col overflow-hidden rounded-lg border border-cyan-400/10 bg-[#05070a]">
      {/* Toolbar compacta do gráfico */}
      <div className="relative flex flex-wrap items-center gap-1.5 border-b border-cyan-400/10 bg-[#080c12] px-2 py-1.5">
        <span className="mr-1 text-[11px] font-semibold tracking-wide text-cyan-200">
          {symbol}
        </span>
        <select
          aria-label="Tipo de gráfico"
          className="rounded border border-cyan-400/20 bg-[#0b1119] px-1.5 py-1 text-[11px] text-cyan-300 outline-none"
          value={chartType}
          onChange={(e) => setChartType(e.target.value as ChartType)}
        >
          {CHART_TYPES.map((t) => (
            <option key={t.id} value={t.id}>
              {t.label}
            </option>
          ))}
        </select>
        <button
          type="button"
          className={`${btnCls} ${menu === "indicators" ? btnActiveCls : ""}`}
          onClick={() => setMenu(menu === "indicators" ? null : "indicators")}
        >
          Indicadores{active.length > 0 ? ` (${active.length})` : ""}
        </button>
        <button
          type="button"
          className={`${btnCls} ${menu === "draw" || tool !== "cursor" ? btnActiveCls : ""}`}
          onClick={() => setMenu(menu === "draw" ? null : "draw")}
        >
          {DRAW_TOOLS.find((t) => t.id === tool)?.label ?? "Desenho"}
        </button>
        <button
          type="button"
          className={`${btnCls} ${menu === "colors" ? btnActiveCls : ""}`}
          onClick={() => setMenu(menu === "colors" ? null : "colors")}
        >
          Cores
        </button>
        <button
          type="button"
          className={btnCls}
          onClick={() => {
            resetView();
            scheduleDraw();
          }}
        >
          Reset
        </button>
        {drawings.length > 0 && (
          <button
            type="button"
            className={btnCls}
            onClick={() => setDrawings([])}
            title="Apagar todos os desenhos"
          >
            Limpar desenhos
          </button>
        )}

        {menu === "indicators" && (
          <div className="absolute left-2 top-full z-20 mt-1 grid max-h-72 w-56 grid-cols-1 gap-0.5 overflow-y-auto rounded-md border border-cyan-400/20 bg-[#0b1119]/95 p-2 shadow-xl backdrop-blur">
            {INDICATORS.map((ind) => (
              <label
                key={ind.id}
                className="flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-[11px] text-cyan-100 hover:bg-cyan-400/10"
              >
                <input
                  type="checkbox"
                  className="accent-cyan-400"
                  checked={active.includes(ind.id)}
                  onChange={() => toggleIndicator(ind.id)}
                />
                <span className="flex-1">{ind.label}</span>
                <span className="text-[10px] text-cyan-500">
                  {ind.overlay ? "overlay" : "painel"}
                </span>
              </label>
            ))}
          </div>
        )}
        {menu === "draw" && (
          <div className="absolute left-2 top-full z-20 mt-1 grid w-52 grid-cols-1 gap-0.5 rounded-md border border-cyan-400/20 bg-[#0b1119]/95 p-2 shadow-xl backdrop-blur">
            {DRAW_TOOLS.map((t) => (
              <button
                key={t.id}
                type="button"
                className={`rounded px-2 py-1 text-left text-[11px] text-cyan-100 hover:bg-cyan-400/10 ${
                  tool === t.id ? "bg-cyan-400/15 text-cyan-50" : ""
                }`}
                onClick={() => {
                  setTool(t.id);
                  draftRef.current = [];
                  setMenu(null);
                }}
              >
                {t.label}
              </button>
            ))}
          </div>
        )}
        {menu === "colors" && (
          <div className="absolute left-2 top-full z-20 mt-1 grid w-52 grid-cols-2 gap-2 rounded-md border border-cyan-400/20 bg-[#0b1119]/95 p-3 shadow-xl backdrop-blur">
            {colorFields.map((f) => (
              <label key={f.key} className="flex items-center justify-between gap-2 text-[11px] text-cyan-100">
                {f.label}
                <input
                  type="color"
                  aria-label={`Cor: ${f.label}`}
                  className="h-6 w-9 cursor-pointer rounded border border-cyan-400/20 bg-transparent"
                  value={colors[f.key]}
                  onChange={(e) =>
                    setColors((prev) => ({ ...prev, [f.key]: e.target.value }))
                  }
                />
              </label>
            ))}
            <button
              type="button"
              className={`${btnCls} col-span-2`}
              onClick={() => setColors({ ...DEFAULT_COLORS, ...(colorsProp ?? {}) })}
            >
              Restaurar padrão Aura
            </button>
          </div>
        )}
      </div>

      {/* Área do canvas + legenda OHLC */}
      <div ref={wrapRef} className="relative min-h-0 flex-1">
        <canvas
          ref={canvasRef}
          className="block h-full w-full touch-none select-none"
          style={{ cursor: tool === "cursor" ? "crosshair" : "copy" }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endPointer}
          onPointerCancel={endPointer}
          onPointerLeave={onPointerLeave}
          onDoubleClick={() => {
            resetView();
            scheduleDraw();
          }}
        />
        {legendCandle && (
          <div className="pointer-events-none absolute left-2 top-1.5 flex flex-wrap gap-x-3 text-[11px] text-[#8fa3bf]">
            <span>
              O <span className="text-cyan-100">{fmtPrice(legendCandle.open)}</span>
            </span>
            <span>
              H <span className="text-cyan-100">{fmtPrice(legendCandle.high)}</span>
            </span>
            <span>
              L <span className="text-cyan-100">{fmtPrice(legendCandle.low)}</span>
            </span>
            <span>
              C <span className="text-cyan-100">{fmtPrice(legendCandle.close)}</span>
            </span>
            <span className={legendChange >= 0 ? "text-emerald-400" : "text-rose-400"}>
              {legendChange >= 0 ? "+" : ""}
              {legendChange.toFixed(2)}%
            </span>
            <span>
              Vol <span className="text-cyan-100">{fmtCompact(legendCandle.volume)}</span>
            </span>
          </div>
        )}
        {candles.length === 0 && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center px-6 text-center text-sm text-cyan-200/70">
            Sem candles — conecte uma corretora ou aguarde o feed
          </div>
        )}
      </div>
    </div>
  );
}
