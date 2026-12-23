// Shim Intl p/ Node embutido sem ICU (nodejs-mobile no tablet:
// `Intl is not defined` quebrava terminal BTC/ETH/SOL, financeiro,
// funcionários e datas do storage — logs 23/12/2026 10:26).
// Só instala se Intl não existir; no PC/Render é no-op.
// America/Sao_Paulo = UTC-3 fixo (sem horário de verão desde 2019).

const TZ_OFFSET_MIN: Record<string, number> = {
  "America/Sao_Paulo": -180,
  "America/Fortaleza": -180,
  "America/Recife": -180,
  "America/Bahia": -180,
  "America/Belem": -180,
  "America/Manaus": -240,
  "America/Cuiaba": -240,
  "America/Campo_Grande": -240,
  "America/Porto_Velho": -240,
  "America/Boa_Vista": -240,
  "America/Rio_Branco": -300,
  "America/Noronha": -120,
  UTC: 0,
  "Etc/UTC": 0,
};

const WEEKDAYS: Record<string, string[]> = {
  "pt-BR": ["domingo", "segunda-feira", "terça-feira", "quarta-feira", "quinta-feira", "sexta-feira", "sábado"],
  "en-US": ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"],
  "en-GB": ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"],
  "en-CA": ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"],
};
const MONTHS: Record<string, string[]> = {
  "pt-BR": ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"],
  "en-US": ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"],
};

function pad(n: number, w = 2) {
  return String(n).padStart(w, "0");
}

class DateTimeFormatShim {
  private locale: string;
  private opts: any;
  constructor(locale?: string | string[], opts: any = {}) {
    this.locale = (Array.isArray(locale) ? locale[0] : locale) || "pt-BR";
    this.opts = opts || {};
  }
  private shifted(date: Date): Date {
    const tz = this.opts.timeZone as string | undefined;
    if (!tz) return date;
    const off = TZ_OFFSET_MIN[tz];
    if (off === undefined) return date;
    return new Date(date.getTime() + off * 60000);
  }
  private parts(date: Date) {
    const tz = this.opts.timeZone as string | undefined;
    const d = this.shifted(date);
    const useUtc = Boolean(tz && TZ_OFFSET_MIN[tz] !== undefined);
    const g = (fn: string) => (d as any)[useUtc ? fn.replace("get", "getUTC") : fn]();
    let hour = g("getHours");
    const hour12 = this.opts.hour12 ?? (this.locale === "en-US" && this.opts.hour !== undefined);
    let dayPeriod = "";
    if (hour12) {
      dayPeriod = hour >= 12 ? "PM" : "AM";
      hour = hour % 12 || 12;
    }
    const wd = WEEKDAYS[this.locale] || WEEKDAYS["pt-BR"];
    const mo = MONTHS[this.locale] || MONTHS["en-US"];
    const weekdayFull = wd[g("getDay")];
    return {
      year: String(g("getFullYear")),
      month: this.opts.month === "long" ? mo[g("getMonth")] : this.opts.month === "short" ? mo[g("getMonth")].slice(0, 3) : this.opts.month === "numeric" ? String(g("getMonth") + 1) : pad(g("getMonth") + 1),
      day: this.opts.day === "numeric" ? String(g("getDate")) : pad(g("getDate")),
      hour: this.opts.hour === "numeric" ? String(hour) : pad(hour),
      minute: pad(g("getMinutes")),
      second: pad(g("getSeconds")),
      weekday: this.opts.weekday === "short" ? weekdayFull.slice(0, 3) : weekdayFull,
      dayPeriod,
    };
  }
  formatToParts(date: Date = new Date()) {
    const p: any = this.parts(new Date(date));
    const order = ["weekday", "day", "month", "year", "hour", "minute", "second", "dayPeriod"];
    const out: any[] = [];
    for (const k of order) {
      if (this.opts[k] !== undefined || (k === "dayPeriod" && p.dayPeriod)) {
        if (out.length) out.push({ type: "literal", value: k === "hour" ? ", " : k === "minute" || k === "second" ? ":" : "/" });
        out.push({ type: k, value: p[k] });
      }
    }
    return out;
  }
  format(date: Date = new Date()): string {
    const p = this.parts(new Date(date));
    const o = this.opts;
    const hasDate = o.year || o.month || o.day || o.dateStyle;
    const hasTime = o.hour || o.minute || o.second || o.timeStyle;
    let datePart = "";
    if (hasDate || !hasTime) {
      if (this.locale === "en-CA") datePart = `${p.year}-${p.month}-${p.day}`;
      else if (this.locale === "en-US") datePart = `${p.month}/${p.day}/${p.year}`;
      else datePart = `${p.day}/${p.month}/${p.year}`;
      if (o.weekday) datePart = `${p.weekday}, ${datePart}`;
    }
    let timePart = "";
    if (hasTime) {
      timePart = `${p.hour}:${p.minute}`;
      if (o.second) timePart += `:${p.second}`;
      if (p.dayPeriod) timePart += ` ${p.dayPeriod}`;
    }
    return [datePart, timePart].filter(Boolean).join(", ");
  }
  resolvedOptions() {
    return { locale: this.locale, timeZone: this.opts.timeZone || "America/Sao_Paulo", ...this.opts };
  }
}

class NumberFormatShim {
  private locale: string;
  private opts: any;
  constructor(locale?: string | string[], opts: any = {}) {
    this.locale = (Array.isArray(locale) ? locale[0] : locale) || "pt-BR";
    this.opts = opts || {};
  }
  format(value: number): string {
    const min = this.opts.minimumFractionDigits ?? (this.opts.style === "currency" ? 2 : 0);
    const max = this.opts.maximumFractionDigits ?? Math.max(min, this.opts.style === "currency" ? 2 : 3);
    const fixed = Number(value).toFixed(max);
    let [int, frac = ""] = fixed.split(".");
    frac = frac.replace(/0+$/, "");
    while (frac.length < min) frac += "0";
    const pt = this.locale.startsWith("pt");
    const groupSep = pt ? "." : ",";
    const decSep = pt ? "," : ".";
    int = int.replace(/\B(?=(\d{3})+(?!\d))/g, groupSep);
    let out = frac ? `${int}${decSep}${frac}` : int;
    if (this.opts.style === "currency") out = `${this.opts.currency === "USD" ? "$" : "R$"} ${out}`;
    if (this.opts.style === "percent") out = `${out}%`;
    return out;
  }
  formatToParts(value: number) {
    return [{ type: "integer", value: this.format(value) }];
  }
  resolvedOptions() {
    return { locale: this.locale, ...this.opts };
  }
}

if (typeof (globalThis as any).Intl === "undefined") {
  (globalThis as any).Intl = {
    DateTimeFormat: DateTimeFormatShim,
    NumberFormat: NumberFormatShim,
    Collator: class {
      compare(a: string, b: string) {
        return String(a).localeCompare(String(b));
      }
      resolvedOptions() {
        return { locale: "pt-BR" };
      }
    },
    getCanonicalLocales: (l: any) => (Array.isArray(l) ? l : [l || "pt-BR"]),
    supportedValuesOf: () => Object.keys(TZ_OFFSET_MIN),
  };
  console.log("[INTL] Node sem ICU: shim Intl instalado (America/Sao_Paulo UTC-3).");
}

export {};
