/**
 * Cliente da NOVA API da Deriv (api.derivws.com).
 *
 * Superfície usada:
 * - REST: GET  /trading/v1/options/accounts            (lista contas via PAT)
 *         POST /trading/v1/options/accounts/{id}/otp   (OTP p/ WS autenticado)
 *   Headers: Authorization: Bearer <PAT>, Deriv-App-ID: <appId>.
 * - WS público:  wss://api.derivws.com/trading/v1/options/ws/public
 *   (ticks_history/candles, active_symbols — sem autenticação).
 * - WS autenticado: URL pronta devolvida pelo OTP, ex.
 *   wss://api.derivws.com/trading/v1/options/ws/demo?otp=... (demo) ou
 *   .../ws/real?otp=... (real) — proposal, buy, sell, balance, portfolio.
 *   NUNCA montar a URL na mão: /ws/otp?otp=... não existe e o handshake
 *   é recusado ("Não foi possível conectar no WebSocket da Deriv",
 *   corrigido em 15/12/2026).
 *
 * INCERTEZA DOCUMENTADA: o formato exato de alguns payloads/respostas da
 * nova API ainda é pouco documentado publicamente. Por isso TODO parsing
 * aqui é defensivo (aceita várias formas de envelope e nomes de campo),
 * com timeouts curtos e erros claros em PT. Onde o nome do campo do ativo
 * pode ser `symbol` ou `underlying_symbol`, tentamos o primeiro e, se a
 * Deriv rejeitar citando o campo, repetimos com o alternativo.
 *
 * Regra dura: PAT e OTP nunca são logados, nem incluídos em erro.
 */
import WebSocket from "ws";
import type { Candle, DerivAccount, SymbolInfo } from "./types.js";
import { retryTransientWs } from "./wsRetry.js";

const REST_BASE = "https://api.derivws.com";
const WS_PUBLIC = "wss://api.derivws.com/trading/v1/options/ws/public";
// Só reserva se a Deriv devolver o OTP solto, sem URL: o caminho varia
// por tipo de conta (demo/real), então preferimos sempre a URL pronta.
const WS_OTP_FALLBACK = "wss://api.derivws.com/trading/v1/options/ws/demo";
const TIMEOUT_MS = 12_000;
const PING_MS = 25_000;

export class DerivError extends Error {
  code: string;
  status?: number;
  constructor(message: string, code = "DERIV_ERROR", status?: number) {
    super(message);
    this.name = "DerivError";
    this.code = code;
    this.status = status;
  }
}

function resolveAppId(appId?: string | null): string {
  const value = (appId ?? process.env.DERIV_APP_ID ?? "").trim();
  if (!value) {
    throw new DerivError(
      "App ID da Deriv não informado (campo appId ou variável DERIV_APP_ID).",
      "DERIV_APP_ID_MISSING",
    );
  }
  return value;
}

async function derivRest(
  pat: string,
  appId: string | undefined | null,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(`${REST_BASE}${path}`, {
      method,
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${pat}`,
        "Deriv-App-ID": resolveAppId(appId),
        Accept: "application/json",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    if (err instanceof DerivError) throw err;
    throw new DerivError(
      "Falha de rede ao falar com a Deriv. Verifique a conexão e tente de novo.",
      "DERIV_NETWORK",
    );
  } finally {
    clearTimeout(timer);
  }

  const text = await res.text().catch(() => "");
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok) {
    const detail = extractErrorMessage(json);
    if (res.status === 401 || res.status === 403) {
      throw new DerivError(
        "Deriv recusou o token (PAT inválido, expirado ou sem permissão). Gere um novo PAT e tente de novo.",
        "DERIV_UNAUTHORIZED",
        res.status,
      );
    }
    throw new DerivError(
      detail
        ? `Deriv retornou erro ${res.status}: ${detail}`
        : `Deriv retornou erro ${res.status}.`,
      "DERIV_HTTP",
      res.status,
    );
  }
  return json;
}

function extractErrorMessage(json: unknown): string | null {
  if (!json || typeof json !== "object") return null;
  const obj = json as Record<string, unknown>;
  const candidates = [
    obj.message,
    obj.error,
    (obj.error as Record<string, unknown> | undefined)?.message,
    (obj.errors as unknown[] | undefined)?.[0],
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) return c.trim().slice(0, 300);
    if (c && typeof c === "object") {
      const m = (c as Record<string, unknown>).message;
      if (typeof m === "string" && m.trim()) return m.trim().slice(0, 300);
    }
  }
  return null;
}

/** Desembrulha envelopes comuns: [], {data:[]}, {accounts:[]}, {data:{accounts:[]}}. */
function unwrapArray(json: unknown, keys: string[]): unknown[] {
  if (Array.isArray(json)) return json;
  if (!json || typeof json !== "object") return [];
  const obj = json as Record<string, unknown>;
  for (const key of keys) {
    if (Array.isArray(obj[key])) return obj[key] as unknown[];
  }
  if (obj.data && typeof obj.data === "object" && !Array.isArray(obj.data)) {
    return unwrapArray(obj.data, keys);
  }
  return [];
}

function num(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

function parseAccount(raw: unknown): DerivAccount | null {
  if (!raw || typeof raw !== "object") return null;
  const a = raw as Record<string, unknown>;
  const id = String(a.id ?? a.account_id ?? a.loginid ?? a.login_id ?? "").trim();
  if (!id) return null;
  const rawType = String(a.type ?? a.account_type ?? a.kind ?? "").toLowerCase();
  // Demo: type demo/virtual, flag is_virtual, ou prefixos conhecidos
  // (DOT = demo options, VRTC = virtual). Real: ROT/CR e afins.
  const isDemo =
    rawType.includes("demo") ||
    rawType.includes("virtual") ||
    a.is_virtual === true ||
    a.is_demo === true ||
    /^(DOT|VRTC|VR)/i.test(id);
  return {
    id,
    type: isDemo ? "demo" : "real",
    currency: String(a.currency ?? a.currency_code ?? "USD"),
    balance: num(a.balance ?? a.amount ?? 0),
  };
}

/** Lista as contas (demo/real) do PAT. Valida o PAT no processo. */
export async function derivListAccounts(
  pat: string,
  appId?: string | null,
): Promise<DerivAccount[]> {
  const json = await derivRest(
    pat,
    appId,
    "GET",
    "/trading/v1/options/accounts",
  );
  const accounts = unwrapArray(json, ["accounts", "data", "items"])
    .map(parseAccount)
    .filter((a): a is DerivAccount => a !== null);
  if (accounts.length === 0) {
    throw new DerivError(
      "A Deriv não retornou nenhuma conta para este token. Confira o PAT e o App ID.",
      "DERIV_NO_ACCOUNTS",
    );
  }
  // Demo primeiro: é a conta padrão segura para conectar.
  return accounts.sort((a, b) =>
    a.type === b.type ? a.id.localeCompare(b.id) : a.type === "demo" ? -1 : 1,
  );
}

/** Obtém a URL pronta (OTP de uso único) do WS autenticado da conta. */
export async function derivGetOtp(
  pat: string,
  appId: string | null | undefined,
  accountId: string,
): Promise<string> {
  const json = await derivRest(
    pat,
    appId,
    "POST",
    `/trading/v1/options/accounts/${encodeURIComponent(accountId)}/otp`,
    {},
  );
  const url = extractWsUrl(json);
  if (!url) {
    throw new DerivError(
      "A Deriv não retornou o OTP da conta. Tente de novo; se persistir, gere um novo PAT.",
      "DERIV_NO_OTP",
    );
  }
  return url;
}

/**
 * Extrai a URL pronta do WS autenticado da resposta do OTP.
 * A Deriv devolve { data: { url: "wss://.../ws/demo?otp=..." } } e o
 * caminho muda conforme a conta (demo/real): usar a URL como veio.
 * Se vier só o token solto, monta a reserva com ele.
 */
function extractWsUrl(json: unknown): string | null {
  if (typeof json === "string" && json.trim()) return wsUrlFromValue(json);
  if (!json || typeof json !== "object") return null;
  const obj = json as Record<string, unknown>;
  for (const key of ["url", "ws_url", "websocket_url", "otp", "token"]) {
    const v = obj[key];
    if (typeof v === "string" && v.trim()) return wsUrlFromValue(v);
  }
  if (obj.data != null) return extractWsUrl(obj.data);
  return null;
}

function wsUrlFromValue(value: string): string {
  const trimmed = value.trim();
  if (/^wss?:\/\//i.test(trimmed)) return trimmed;
  return `${WS_OTP_FALLBACK}?otp=${encodeURIComponent(trimmed)}`;
}

// ---------------------------------------------------------------------------
// WebSocket genérico (timeout, ping, req_id)
// ---------------------------------------------------------------------------

interface Pending {
  resolve: (v: Record<string, unknown>) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  /** Chaves de topo que identificam a resposta quando não há req_id. */
  expectKeys: string[];
}

class DerivWs {
  private ws: WebSocket;
  private nextReqId = 1;
  private pending = new Map<number, Pending>();
  private pingTimer: NodeJS.Timeout | null = null;
  private closed = false;
  /** Avisado quando o socket fecha/erro (p/ invalidar a conexão compartilhada). */
  onGone: (() => void) | null = null;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on("message", (data) => this.onMessage(data.toString()));
    ws.on("close", () => { this.onGone?.(); this.failAll("Conexão com a Deriv foi encerrada."); });
    ws.on("error", () => { this.onGone?.(); this.failAll("Erro na conexão com a Deriv."); });
    // Keepalive: ping de protocolo a cada 25s enquanto a sessão viver.
    this.pingTimer = setInterval(() => {
      try {
        if (this.ws.readyState === WebSocket.OPEN) this.ws.ping();
      } catch {
        /* socket morrendo: o handler de close resolve os pendentes */
      }
    }, PING_MS);
    this.pingTimer.unref?.();
  }

  static connect(url: string): Promise<DerivWs> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const timer = setTimeout(() => {
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
        reject(
          new DerivError(
            "Tempo esgotado ao conectar no WebSocket da Deriv.",
            "DERIV_WS_TIMEOUT",
          ),
        );
      }, TIMEOUT_MS);
      ws.once("open", () => {
        clearTimeout(timer);
        resolve(new DerivWs(ws));
      });
      ws.once("error", () => {
        clearTimeout(timer);
        reject(
          new DerivError(
            "Não foi possível conectar no WebSocket da Deriv.",
            "DERIV_WS_CONNECT",
          ),
        );
      });
    });
  }

  private onMessage(text: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }
    // Resposta de ping/keepalive não interessa a ninguém.
    if (msg.msg_type === "ping") return;

    const reqId = typeof msg.req_id === "number" ? msg.req_id : null;
    let entry: [number, Pending] | undefined;
    if (reqId != null && this.pending.has(reqId)) {
      entry = [reqId, this.pending.get(reqId)!];
    } else if (this.pending.size === 1) {
      // Sem req_id (ou req_id divergente): se há um único pedido em voo,
      // a resposta só pode ser dele. Com vários, casamos pelas chaves.
      entry = [...this.pending.entries()][0];
    } else {
      entry = [...this.pending.entries()].find(([, p]) =>
        p.expectKeys.some((k) => k in msg || msg.msg_type === k),
      );
    }
    if (!entry) return;
    const [id, pending] = entry;
    this.pending.delete(id);
    clearTimeout(pending.timer);

    const err = msg.error as Record<string, unknown> | undefined;
    if (err) {
      const message =
        typeof err.message === "string" && err.message.trim()
          ? err.message.trim()
          : "A Deriv recusou a solicitação.";
      pending.reject(
        new DerivError(message, String(err.code ?? "DERIV_WS_ERROR")),
      );
      return;
    }
    pending.resolve(msg);
  }

  private failAll(message: string): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new DerivError(message, "DERIV_WS_CLOSED"));
    }
    this.pending.clear();
  }

  request(
    payload: Record<string, unknown>,
    expectKeys: string[] = [],
  ): Promise<Record<string, unknown>> {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(
        new DerivError("Conexão com a Deriv não está aberta.", "DERIV_WS_CLOSED"),
      );
    }
    const reqId = this.nextReqId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(
          new DerivError(
            "Tempo esgotado aguardando resposta da Deriv.",
            "DERIV_WS_TIMEOUT",
          ),
        );
      }, TIMEOUT_MS);
      this.pending.set(reqId, { resolve, reject, timer, expectKeys });
      this.ws.send(JSON.stringify({ ...payload, req_id: reqId }), (err) => {
        if (err) {
          this.pending.delete(reqId);
          clearTimeout(timer);
          reject(
            new DerivError("Falha ao enviar solicitação à Deriv.", "DERIV_WS_SEND"),
          );
        }
      });
    });
  }

  get isOpen(): boolean {
    return !this.closed && this.ws.readyState === WebSocket.OPEN;
  }

  close(): void {
    this.closed = true;
    if (this.pingTimer) clearInterval(this.pingTimer);
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

/**
 * WS público COMPARTILHADO e persistente.
 *
 * Antes, cada ticker (2s), candle (15s) e análise abria e fechava uma
 * conexão nova; junto do salvamento de configurações e dos demais
 * pollings, a rajada de handshakes fazia um deles falhar de forma
 * transitória ("Não foi possível conectar no WebSocket da Deriv") e a
 * cotação caía. Agora uma única conexão pública é reutilizada com
 * multiplexação por req_id; se ela cair, a próxima leitura reconecta
 * com retry silencioso (ver wsRetry.ts) em vez de mostrar erro.
 */
let sharedPublicWs: Promise<DerivWs> | null = null;

function getSharedPublicWs(): Promise<DerivWs> {
  if (!sharedPublicWs) {
    sharedPublicWs = DerivWs.connect(WS_PUBLIC).then((ws) => {
      ws.onGone = () => {
        if (sharedPublicWs) sharedPublicWs = null;
      };
      return ws;
    });
    // Falha de handshake não fica cacheada: próxima leitura tenta de novo.
    sharedPublicWs.catch(() => {
      sharedPublicWs = null;
    });
  }
  return sharedPublicWs;
}

function invalidateSharedPublicWs(): void {
  const current = sharedPublicWs;
  sharedPublicWs = null;
  current?.then((ws) => ws.close()).catch(() => undefined);
}

async function withPublicWs<T>(fn: (ws: DerivWs) => Promise<T>): Promise<T> {
  return retryTransientWs(
    async () => {
      const ws = await getSharedPublicWs();
      if (!ws.isOpen) {
        invalidateSharedPublicWs();
        throw new DerivError(
          "Não foi possível conectar no WebSocket da Deriv.",
          "DERIV_WS_CONNECT",
        );
      }
      return fn(ws);
    },
    { onRetry: () => invalidateSharedPublicWs() },
  );
}

async function withAuthedWs<T>(
  pat: string,
  appId: string | null | undefined,
  accountId: string,
  fn: (ws: DerivWs) => Promise<T>,
): Promise<T> {
  const wsUrl = await derivGetOtp(pat, appId, accountId);
  const ws = await DerivWs.connect(wsUrl);
  try {
    return await fn(ws);
  } finally {
    ws.close();
  }
}

/**
 * Leitura autenticada (proposal/saldo/portfolio) com retry silencioso:
 * cada tentativa pede um OTP NOVO (uso único, nunca reutilizado), então
 * handshake transitório não vira erro na tela. Buy/sell NÃO passam aqui.
 */
async function withAuthedWsReadonly<T>(
  pat: string,
  appId: string | null | undefined,
  accountId: string,
  fn: (ws: DerivWs) => Promise<T>,
): Promise<T> {
  return retryTransientWs(() => withAuthedWs(pat, appId, accountId, fn));
}

// ---------------------------------------------------------------------------
// Dados públicos: candles e símbolos
// ---------------------------------------------------------------------------

/**
 * Candles via WS público. Identidade da vela = open_time (epoch s);
 * aceitamos também `epoch` (nome clássico) por defesa.
 */
export async function derivPublicCandles(
  symbol: string,
  granularitySeconds: number,
  count: number,
): Promise<Candle[]> {
  const safeCount = Math.min(Math.max(Math.trunc(count) || 100, 1), 5000);
  const res = await withPublicWs((ws) =>
    ws.request(
      {
        ticks_history: symbol,
        style: "candles",
        granularity: granularitySeconds,
        count: safeCount,
        end: "latest",
      },
      ["candles", "history"],
    ),
  );
  const raw = Array.isArray(res.candles) ? res.candles : [];
  const byTime = new Map<number, Candle>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const c = item as Record<string, unknown>;
    const time = num(c.open_time ?? c.epoch ?? c.time);
    if (!time) continue;
    byTime.set(time, {
      time,
      open: num(c.open),
      high: num(c.high),
      low: num(c.low),
      close: num(c.close),
      volume: num(c.volume ?? 0),
    });
  }
  return [...byTime.values()].sort((a, b) => a.time - b.time);
}

/**
 * Lista conhecida de símbolos (fallback quando o active_symbols falha).
 * ~95 símbolos: sintéticos, forex, metais, índices e cripto.
 * SOL propositalmente NÃO entra (decisão do projeto).
 */
const FALLBACK_SYMBOLS: Array<[string, string, string]> = [
  // [symbol, display, group]
  ["R_10", "Volatility 10 Index", "Sintéticos/Volatility"],
  ["R_25", "Volatility 25 Index", "Sintéticos/Volatility"],
  ["R_50", "Volatility 50 Index", "Sintéticos/Volatility"],
  ["R_75", "Volatility 75 Index", "Sintéticos/Volatility"],
  ["R_100", "Volatility 100 Index", "Sintéticos/Volatility"],
  ["1HZ10V", "Volatility 10 (1s) Index", "Sintéticos/Volatility 1s"],
  ["1HZ25V", "Volatility 25 (1s) Index", "Sintéticos/Volatility 1s"],
  ["1HZ50V", "Volatility 50 (1s) Index", "Sintéticos/Volatility 1s"],
  ["1HZ75V", "Volatility 75 (1s) Index", "Sintéticos/Volatility 1s"],
  ["1HZ100V", "Volatility 100 (1s) Index", "Sintéticos/Volatility 1s"],
  ["BOOM300N", "Boom 300 Index", "Sintéticos/Boom"],
  ["BOOM500", "Boom 500 Index", "Sintéticos/Boom"],
  ["BOOM1000", "Boom 1000 Index", "Sintéticos/Boom"],
  ["CRASH300N", "Crash 300 Index", "Sintéticos/Crash"],
  ["CRASH500", "Crash 500 Index", "Sintéticos/Crash"],
  ["CRASH1000", "Crash 1000 Index", "Sintéticos/Crash"],
  ["JD10", "Jump 10 Index", "Sintéticos/Jump"],
  ["JD25", "Jump 25 Index", "Sintéticos/Jump"],
  ["JD50", "Jump 50 Index", "Sintéticos/Jump"],
  ["JD75", "Jump 75 Index", "Sintéticos/Jump"],
  ["JD100", "Jump 100 Index", "Sintéticos/Jump"],
  ["RDBEAR", "Bear Market Index", "Sintéticos/Bull-Bear"],
  ["RDBULL", "Bull Market Index", "Sintéticos/Bull-Bear"],
  ["stpRNG", "Step Index", "Sintéticos/Step"],
  ["stpRNG2", "Step Index 200", "Sintéticos/Step"],
  ["stpRNG3", "Step Index 300", "Sintéticos/Step"],
  ["stpRNG4", "Step Index 400", "Sintéticos/Step"],
  ["stpRNG5", "Step Index 500", "Sintéticos/Step"],
  ["frxEURUSD", "EUR/USD", "Forex/Majors"],
  ["frxGBPUSD", "GBP/USD", "Forex/Majors"],
  ["frxUSDJPY", "USD/JPY", "Forex/Majors"],
  ["frxUSDCHF", "USD/CHF", "Forex/Majors"],
  ["frxAUDUSD", "AUD/USD", "Forex/Majors"],
  ["frxUSDCAD", "USD/CAD", "Forex/Majors"],
  ["frxNZDUSD", "NZD/USD", "Forex/Majors"],
  ["frxEURGBP", "EUR/GBP", "Forex/Crosses"],
  ["frxEURJPY", "EUR/JPY", "Forex/Crosses"],
  ["frxGBPJPY", "GBP/JPY", "Forex/Crosses"],
  ["frxEURCHF", "EUR/CHF", "Forex/Crosses"],
  ["frxEURAUD", "EUR/AUD", "Forex/Crosses"],
  ["frxEURCAD", "EUR/CAD", "Forex/Crosses"],
  ["frxAUDJPY", "AUD/JPY", "Forex/Crosses"],
  ["frxAUDCAD", "AUD/CAD", "Forex/Crosses"],
  ["frxAUDCHF", "AUD/CHF", "Forex/Crosses"],
  ["frxAUDNZD", "AUD/NZD", "Forex/Crosses"],
  ["frxCADJPY", "CAD/JPY", "Forex/Crosses"],
  ["frxCHFJPY", "CHF/JPY", "Forex/Crosses"],
  ["frxGBPAUD", "GBP/AUD", "Forex/Crosses"],
  ["frxGBPCAD", "GBP/CAD", "Forex/Crosses"],
  ["frxGBPCHF", "GBP/CHF", "Forex/Crosses"],
  ["frxGBPNZD", "GBP/NZD", "Forex/Crosses"],
  ["frxNZDCAD", "NZD/CAD", "Forex/Crosses"],
  ["frxNZDCHF", "NZD/CHF", "Forex/Crosses"],
  ["frxNZDJPY", "NZD/JPY", "Forex/Crosses"],
  ["frxUSDMXN", "USD/MXN", "Forex/Exóticos"],
  ["frxUSDZAR", "USD/ZAR", "Forex/Exóticos"],
  ["frxUSDTRY", "USD/TRY", "Forex/Exóticos"],
  ["frxUSDPLN", "USD/PLN", "Forex/Exóticos"],
  ["frxUSDSEK", "USD/SEK", "Forex/Exóticos"],
  ["frxUSDNOK", "USD/NOK", "Forex/Exóticos"],
  ["frxUSDDKK", "USD/DKK", "Forex/Exóticos"],
  ["frxXAUUSD", "Gold/USD", "Metais"],
  ["frxXAGUSD", "Silver/USD", "Metais"],
  ["frxXPDUSD", "Palladium/USD", "Metais"],
  ["frxXPTUSD", "Platinum/USD", "Metais"],
  ["OTC_DJI", "US Wall Street 30", "Índices"],
  ["OTC_NDX", "US Tech 100", "Índices"],
  ["OTC_SPC", "US 500", "Índices"],
  ["OTC_FTSE", "UK 100", "Índices"],
  ["OTC_GDAXI", "Germany 40", "Índices"],
  ["OTC_N225", "Japan 225", "Índices"],
  ["OTC_HSI", "Hong Kong 50", "Índices"],
  ["OTC_AS51", "Australia 200", "Índices"],
  ["OTC_SX5E", "Euro 50", "Índices"],
  ["OTC_FCHI", "France 40", "Índices"],
  ["cryBTCUSD", "BTC/USD", "Cripto"],
  ["cryETHUSD", "ETH/USD", "Cripto"],
  ["cryLTCUSD", "LTC/USD", "Cripto"],
  ["cryXRPUSD", "XRP/USD", "Cripto"],
  ["cryBCHUSD", "BCH/USD", "Cripto"],
  ["cryADAUSD", "ADA/USD", "Cripto"],
  ["cryDOTUSD", "DOT/USD", "Cripto"],
  ["cryLINKUSD", "LINK/USD", "Cripto"],
  ["cryBNBUSD", "BNB/USD", "Cripto"],
  ["cryDOGEUSD", "DOGE/USD", "Cripto"],
  ["cryMATICUSD", "MATIC/USD", "Cripto"],
  ["cryUNIUSD", "UNI/USD", "Cripto"],
  ["cryATOMUSD", "ATOM/USD", "Cripto"],
  ["cryXLMUSD", "XLM/USD", "Cripto"],
  ["cryNEOUSD", "NEO/USD", "Cripto"],
  ["cryEOSUSD", "EOS/USD", "Cripto"],
  ["cryTRXUSD", "TRX/USD", "Cripto"],
  ["cryETCUSD", "ETC/USD", "Cripto"],
  ["cryDASHUSD", "DASH/USD", "Cripto"],
  ["cryZECUSD", "ZEC/USD", "Cripto"],
];

export function derivFallbackSymbols(): SymbolInfo[] {
  return FALLBACK_SYMBOLS.map(([symbol, display, group]) => ({
    symbol,
    display,
    group,
    marketOpen: true, // desconhecido no fallback: UI não bloqueia seleção
  }));
}

/** Símbolos ativos via WS público; fallback p/ lista conhecida se falhar. */
export async function derivPublicSymbols(): Promise<SymbolInfo[]> {
  try {
    const res = await withPublicWs((ws) =>
      ws.request({ active_symbols: "brief" }, ["active_symbols"]),
    );
    const raw = Array.isArray(res.active_symbols) ? res.active_symbols : [];
    const symbols: SymbolInfo[] = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const s = item as Record<string, unknown>;
      const symbol = String(s.symbol ?? "").trim();
      if (!symbol) continue;
      const market = String(s.market_display_name ?? s.market ?? "Outros");
      const submarket = String(
        s.submarket_display_name ?? s.submarket ?? "",
      ).trim();
      symbols.push({
        symbol,
        display: String(s.display_name ?? s.display ?? symbol),
        group: submarket ? `${market}/${submarket}` : market,
        marketOpen:
          s.exchange_is_open === 1 ||
          s.exchange_is_open === true ||
          s.market_open === true ||
          s.is_open === true,
      });
    }
    if (symbols.length > 0) {
      return symbols.sort(
        (a, b) =>
          a.group.localeCompare(b.group) || a.display.localeCompare(b.display),
      );
    }
  } catch {
    // Cai para o fallback abaixo — símbolos são dado de referência,
    // melhor mostrar a lista conhecida do que travar a tela.
  }
  return derivFallbackSymbols();
}

// ---------------------------------------------------------------------------
// WS autenticado: proposal / buy / sell / balance / portfolio
// ---------------------------------------------------------------------------

export interface DerivProposalParams {
  symbol: string;
  /** Valor da aposta (stake) ou payout, conforme `basis`. */
  amount: number;
  basis?: "stake" | "payout";
  /** CALL/PUT (Rise/Fall), MULTUP/MULTDOWN, etc. */
  contractType: string;
  duration?: number;
  durationUnit?: "t" | "s" | "m" | "h" | "d";
  /** TP/SL numéricos (valor em moeda) para multiplicadores. */
  limitOrder?: { take_profit: number; stop_loss: number };
  currency?: string;
  /** Multiplier (contratos MULT*) e barrier (touch/no-touch) opcionais. */
  multiplier?: number;
  barrier?: string;
}

function proposalPayload(
  params: DerivProposalParams,
  symbolField: "symbol" | "underlying_symbol",
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    proposal: 1,
    amount: params.amount,
    basis: params.basis ?? "stake",
    contract_type: params.contractType,
    currency: params.currency ?? "USD",
    ...(params.duration != null
      ? { duration: params.duration, duration_unit: params.durationUnit ?? "m" }
      : {}),
    ...(params.limitOrder ? { limit_order: params.limitOrder } : {}),
    [symbolField]: params.symbol,
  };
  if (params.multiplier != null) payload.multiplier = params.multiplier;
  if (params.barrier != null) payload.barrier = params.barrier;
  return payload;
}

async function proposalOn(
  ws: DerivWs,
  params: DerivProposalParams,
): Promise<Record<string, unknown>> {
  try {
    return await ws.request(proposalPayload(params, "symbol"), ["proposal"]);
  } catch (err) {
    // Nova API pode exigir `underlying_symbol`; só repetimos se a Deriv
    // apontou o campo — erro de negócio (stake mínimo etc.) não repete.
    const message = err instanceof Error ? err.message : "";
    if (/underlying|symbol/i.test(message) && !/invalid.*symbol|not.*found/i.test(message)) {
      return ws.request(proposalPayload(params, "underlying_symbol"), [
        "proposal",
      ]);
    }
    throw err;
  }
}

/** Cotação (proposal) de um contrato. Não executa nada. */
export async function derivProposal(
  pat: string,
  appId: string | null | undefined,
  accountId: string,
  params: DerivProposalParams,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any> {
  const res = await withAuthedWsReadonly(pat, appId, accountId, (ws) =>
    proposalOn(ws, params),
  );
  return res.proposal ?? res;
}

/** Compra um contrato a partir de um proposal_id, com preço máximo. */
export async function derivBuy(
  pat: string,
  appId: string | null | undefined,
  accountId: string,
  params: { proposalId: string; price: number },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any> {
  const res = await withAuthedWs(pat, appId, accountId, (ws) =>
    ws.request({ buy: params.proposalId, price: params.price }, ["buy"]),
  );
  return res.buy ?? res;
}

/**
 * Proposal + buy na MESMA sessão WS. Preferido p/ execução: o proposal_id
 * pode ser vinculado à sessão/conta, então não arriscamos reusá-lo em outra
 * conexão. Devolve { proposal, buy }.
 */
export async function derivProposalAndBuy(
  pat: string,
  appId: string | null | undefined,
  accountId: string,
  params: DerivProposalParams & { maxPrice?: number },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any> {
  return withAuthedWs(pat, appId, accountId, async (ws) => {
    const proposalRes = await proposalOn(ws, params);
    const proposal = (proposalRes.proposal ?? proposalRes) as Record<
      string,
      unknown
    >;
    const proposalId = String(proposal.id ?? proposal.proposal_id ?? "");
    if (!proposalId) {
      throw new DerivError(
        "A Deriv retornou uma cotação sem identificador; compra não executada.",
        "DERIV_NO_PROPOSAL_ID",
      );
    }
    const askPrice = num(proposal.ask_price ?? proposal.price ?? params.amount);
    const maxPrice = params.maxPrice ?? askPrice;
    const buyRes = await ws.request(
      { buy: proposalId, price: maxPrice },
      ["buy"],
    );
    return { proposal, buy: buyRes.buy ?? buyRes };
  });
}

/** Vende/fecha um contrato aberto. price 0 = preço de mercado. */
export async function derivSell(
  pat: string,
  appId: string | null | undefined,
  accountId: string,
  params: { contractId: string | number; price?: number },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any> {
  const res = await withAuthedWs(pat, appId, accountId, (ws) =>
    ws.request(
      { sell: params.contractId, price: params.price ?? 0 },
      ["sell"],
    ),
  );
  return res.sell ?? res;
}

/** Saldo da conta autenticada. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function derivBalance(
  pat: string,
  appId: string | null | undefined,
  accountId: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any> {
  const res = await withAuthedWsReadonly(pat, appId, accountId, (ws) =>
    ws.request({ balance: 1 }, ["balance"]),
  );
  return res.balance ?? res;
}

/** Contratos abertos da conta autenticada (portfolio). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function derivPortfolio(
  pat: string,
  appId: string | null | undefined,
  accountId: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any> {
  const res = await withAuthedWsReadonly(pat, appId, accountId, (ws) =>
    ws.request({ portfolio: 1 }, ["portfolio"]),
  );
  return res.portfolio ?? res;
}
