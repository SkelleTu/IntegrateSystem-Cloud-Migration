// shared/mobility-core.ts — núcleo puro do Duzzy Mobility (19/12/2026).
// Sem imports: usado pelo servidor (server/mobility.ts, agregação oficial),
// pelo front (só formatação/parse de entrada) e pelo teste
// scripts/verify-mobility.ts, para nunca divergirem.
// Dinheiro é SEMPRE inteiro em centavos. Fuso oficial: America/Sao_Paulo.
// Semana = segunda a domingo (regra do Victor p/ contabilizar o particular).

export const MOBILITY_TZ = "America/Sao_Paulo";
export type MobilityPeriod = "day" | "week" | "month";
export type MobilityKind = "income" | "expense";
export type MobilityCategory = "corrida" | "combustivel" | "manutencao" | "outro";
export type MobilitySource = "manual" | "chat" | "import" | "agenda";

export interface MobilityEntryLike {
  kind: MobilityKind;
  category: MobilityCategory | string;
  amountCents: number;
  occurredAtMs: number;
  cancelledAt?: number | null;
}

export interface MobilityWindow {
  period: MobilityPeriod;
  /** início inclusivo (ms UTC) da janela no fuso de São Paulo */
  startMs: number;
  /** fim EXCLUSIVO (ms UTC): [startMs, endMs) */
  endMs: number;
  /** rótulos AAAA-MM-DD (SP) do primeiro e do último dia da janela */
  startDate: string;
  endDate: string;
}

const DAY_MS = 86_400_000;

/** Partes de calendário de um instante no fuso de São Paulo. */
export function spParts(ms: number): { y: number; m: number; d: number; weekday: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: MOBILITY_TZ, year: "numeric", month: "2-digit", day: "2-digit",
    weekday: "short",
  }).formatToParts(new Date(ms));
  const get = (t: string) => parts.find((p) => p.type === t)?.value || "";
  const wd = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday"));
  return { y: Number(get("year")), m: Number(get("month")), d: Number(get("day")), weekday: wd };
}

const pad = (n: number) => String(n).padStart(2, "0");
export const ymd = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;

/** Offset (ms) do fuso SP em relação ao UTC num instante dado. */
function spOffsetMs(ms: number): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: MOBILITY_TZ, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  }).formatToParts(new Date(ms));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value || 0);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"),
    get("hour") % 24, get("minute"), get("second"));
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/** Meia-noite SP de (y,m,d) como ms UTC. Correto mesmo se o Brasil voltar ao horário de verão. */
export function spMidnightMs(y: number, m: number, d: number): number {
  const guess = Date.UTC(y, m - 1, d);
  return guess - spOffsetMs(guess);
}

function addDays(y: number, m: number, d: number, n: number) {
  const t = new Date(Date.UTC(y, m - 1, d) + n * DAY_MS);
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

/** Janela [start,end) do período que contém `nowMs` (ou o dia de `anchorMs`). */
export function mobilityWindow(period: MobilityPeriod, nowMs: number): MobilityWindow {
  const p = spParts(nowMs);
  if (period === "day") {
    const startMs = spMidnightMs(p.y, p.m, p.d);
    const nx = addDays(p.y, p.m, p.d, 1);
    return { period, startMs, endMs: spMidnightMs(nx.y, nx.m, nx.d),
      startDate: ymd(p.y, p.m, p.d), endDate: ymd(p.y, p.m, p.d) };
  }
  if (period === "week") {
    // segunda-feira da semana (weekday: 0=dom … 6=sáb)
    const sinceMonday = (p.weekday + 6) % 7;
    const mon = addDays(p.y, p.m, p.d, -sinceMonday);
    const sun = addDays(mon.y, mon.m, mon.d, 6);
    const nx = addDays(mon.y, mon.m, mon.d, 7);
    return { period, startMs: spMidnightMs(mon.y, mon.m, mon.d),
      endMs: spMidnightMs(nx.y, nx.m, nx.d),
      startDate: ymd(mon.y, mon.m, mon.d), endDate: ymd(sun.y, sun.m, sun.d) };
  }
  const startMs = spMidnightMs(p.y, p.m, 1);
  const ny = p.m === 12 ? p.y + 1 : p.y, nm = p.m === 12 ? 1 : p.m + 1;
  const last = addDays(ny, nm, 1, -1);
  return { period, startMs, endMs: spMidnightMs(ny, nm, 1),
    startDate: ymd(p.y, p.m, 1), endDate: ymd(last.y, last.m, last.d) };
}

export interface MobilityBucket {
  label: string;
  incomeCents: number;
  expenseCents: number;
  balanceCents: number;
  rides: number;
}

export interface MobilitySummary {
  period: MobilityPeriod;
  startDate: string;
  endDate: string;
  incomeCents: number;
  expenseCents: number;
  balanceCents: number;
  rides: number;
  /** ticket médio das corridas (centavos, arredondado); 0 sem corrida */
  avgTicketCents: number;
  fuelCents: number;
  maintenanceCents: number;
  otherExpenseCents: number;
  otherIncomeCents: number;
  series: MobilityBucket[];
}

const WEEKDAY_LABELS = ["seg", "ter", "qua", "qui", "sex", "sáb", "dom"];

/** Agregação oficial (servidor). Cancelados nunca contam. Bordas [start,end). */
export function summarizeMobility(
  entries: MobilityEntryLike[], period: MobilityPeriod, nowMs: number,
): MobilitySummary {
  const w = mobilityWindow(period, nowMs);
  const inWindow = entries.filter((e) =>
    !e.cancelledAt && e.occurredAtMs >= w.startMs && e.occurredAtMs < w.endMs);

  // Buckets: dia → 24 horas; semana → 7 dias (seg–dom); mês → cada dia do mês.
  const buckets: MobilityBucket[] = [];
  const bucketOf = (ms: number): number => {
    if (period === "day") {
      const hour = Number(new Intl.DateTimeFormat("en-US", {
        timeZone: MOBILITY_TZ, hour: "2-digit", hour12: false,
      }).format(new Date(ms))) % 24;
      return hour;
    }
    const p = spParts(ms);
    const dayStart = spMidnightMs(p.y, p.m, p.d);
    return Math.round((dayStart - w.startMs) / DAY_MS);
  };
  if (period === "day") {
    for (let h = 0; h < 24; h++)
      buckets.push({ label: `${pad(h)}h`, incomeCents: 0, expenseCents: 0, balanceCents: 0, rides: 0 });
  } else {
    const days = Math.round((w.endMs - w.startMs) / DAY_MS);
    for (let i = 0; i < days; i++) {
      const p = spParts(w.startMs + i * DAY_MS + 12 * 3_600_000);
      buckets.push({
        label: period === "week" ? WEEKDAY_LABELS[i] : `${pad(p.d)}/${pad(p.m)}`,
        incomeCents: 0, expenseCents: 0, balanceCents: 0, rides: 0,
      });
    }
  }

  let income = 0, expense = 0, rides = 0, rideIncome = 0;
  let fuel = 0, maintenance = 0, otherExpense = 0, otherIncome = 0;
  for (const e of inWindow) {
    const cents = Math.trunc(Number(e.amountCents) || 0);
    const b = buckets[bucketOf(e.occurredAtMs)];
    if (e.kind === "income") {
      income += cents;
      if (b) b.incomeCents += cents;
      if (e.category === "corrida") { rides++; rideIncome += cents; if (b) b.rides++; }
      else otherIncome += cents;
    } else {
      expense += cents;
      if (b) b.expenseCents += cents;
      if (e.category === "combustivel") fuel += cents;
      else if (e.category === "manutencao") maintenance += cents;
      else otherExpense += cents;
    }
  }
  for (const b of buckets) b.balanceCents = b.incomeCents - b.expenseCents;
  return {
    period, startDate: w.startDate, endDate: w.endDate,
    incomeCents: income, expenseCents: expense, balanceCents: income - expense,
    rides, avgTicketCents: rides ? Math.round(rideIncome / rides) : 0,
    fuelCents: fuel, maintenanceCents: maintenance,
    otherExpenseCents: otherExpense, otherIncomeCents: otherIncome,
    series: buckets,
  };
}

/**
 * Parse de valor em reais p/ centavos inteiros.
 * Aceita 15, 15.5, "15", "15,50", "R$ 15,00", "1.234,56", "15.00".
 * Retorna null p/ inválido, zero ou negativo (valor de lançamento é positivo;
 * o sinal vem de kind income/expense).
 */
export function parseMoneyToCents(input: unknown): number | null {
  if (typeof input === "number") {
    if (!Number.isFinite(input) || input <= 0) return null;
    const cents = Math.round(input * 100);
    return cents > 0 && Number.isSafeInteger(cents) ? cents : null;
  }
  let s = String(input ?? "").trim().replace(/^R\$\s*/i, "").replace(/\s+/g, "");
  if (!s) return null;
  if (/^-/.test(s)) return null;
  if (s.includes(",")) {
    // vírgula decimal; ponto é milhar
    s = s.replace(/\./g, "").replace(",", ".");
  }
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const cents = Math.round(Number(s) * 100);
  return cents > 0 && Number.isSafeInteger(cents) ? cents : null;
}

/** Centavos → "R$ 15,00" (exibição; nunca usar p/ calcular). */
export function formatBrl(cents: number): string {
  return (Number(cents || 0) / 100).toLocaleString("pt-BR", {
    style: "currency", currency: "BRL",
  });
}
