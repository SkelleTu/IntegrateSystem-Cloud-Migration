/**
 * Cliente da NOVA API da Deriv (api.derivws.com).
 *
 * Superfície usada:
 * - REST: GET  /trading/v1/options/accounts            (lista contas)
 *         POST /trading/v1/options/accounts/{id}/otp   (OTP p/ WS autenticado)
 *   Headers: Authorization: Bearer <PAT|access_token OAuth> e, só no PAT,
 *   Deriv-App-ID: <appId> (token OAuth dispensa esse header: appId null).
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
 *
 * Canal autenticado persistente (paridade 16/12/2026, estilo MT5): uma
 * única sessão WS autenticada por accountId fica preparada e é reutilizada
 * por proposal/buy/sell/balance/portfolio — abertura não paga OTP+handshake
 * a cada clique. Preparação é medida separadamente (preparationMs) e falha
 * de preparação é erro visível (DerivError + lastError no estado do canal),
 * nunca fallback silencioso p/ OTP por chamada.
 */
import { createHash } from "node:crypto";
import WebSocket from "ws";
import type { Candle, DerivAccount, SymbolInfo } from "./types.js";
import { retryTransientWs } from "./wsRetry.js";

// Accessor único da credencial (PAT ou OAuth) — ver derivOAuth.ts.
export {
  DERIV_OAUTH_EXPIRED_MESSAGE,
  derivAuthOf,
  type DerivAuth,
} from "./derivOAuth.js";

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
  /** Contrato já aberto quando o erro aconteceu depois do buy (ex.: sell da prova demo falhou). */
  contractId?: string;
  /** Timings parciais até o erro, quando medidos (sem segredo). */
  timings?: Record<string, unknown>;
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
        // appId null = token OAuth: a Deriv não pede Deriv-App-ID nesse
        // caso. undefined/string = PAT (resolve do env ou do payload).
        ...(appId === null ? {} : { "Deriv-App-ID": resolveAppId(appId) }),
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
        appId === null
          ? "login Deriv expirou, reconecte em Renda Variável tocando em \u201cEntrar com a Deriv\u201d."
          : "Deriv recusou o token (PAT inválido, expirado ou sem permissão). Gere um novo PAT e tente de novo.",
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
      "A Deriv não retornou nenhuma conta para este acesso. Confira o login/token e tente de novo.",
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
      "A Deriv não retornou o OTP da conta. Tente de novo; se persistir, reconecte a Deriv.",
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

// O WS autenticado NÃO é mais aberto por chamada: ver canal persistente
// por conta na seção "Canal autenticado persistente" abaixo.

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

// ---------------------------------------------------------------------------
// Canal autenticado persistente por conta (estilo MT5)
// ---------------------------------------------------------------------------
//
// Uma sessão WS autenticada por accountId, preparada uma vez (OTP -> URL
// pronta da Deriv -> handshake) e reutilizada. Keepalive já existe no
// DerivWs (ping de protocolo a cada 25s). Se o socket cair (onGone), o
// canal é invalidado e a próxima operação reprepara — com preparationMs
// medido e visível, nunca com fallback silencioso p/ OTP por chamada:
// se a preparação falhar, a operação lança DerivError visível e o estado
// do canal guarda lastError.
//
// Operações de trade (proposal avulsa, proposal+buy como unidade, buy,
// sell, prova demo) são serializadas por conta: respostas sem req_id
// casam por chaves e duas proposals simultâneas na mesma sessão poderiam
// se confundir. Balance/portfolio (chaves distintas) não entram na fila.

export interface DerivChannelState {
  accountId: string;
  /** Socket autenticado aberto e reutilizável agora. */
  ready: boolean;
  /** Preparação (OTP+handshake) em andamento. */
  preparing: boolean;
  /** ISO da última preparação concluída com sucesso; null se nunca. */
  preparedAt: string | null;
  /** Último erro do canal (preparação ou operação); null se o último ciclo foi limpo. */
  lastError: string | null;
  /** proposalMs+buyMs da última abertura (sem preparação). */
  lastOpeningLatencyMs: number | null;
  lastProposalMs: number | null;
  lastBuyMs: number | null;
  lastSellMs: number | null;
}

export interface DerivTradeTimings {
  /** Tempo p/ deixar o canal pronto (0 quando já estava pronto). */
  preparationMs: number;
  proposalMs: number;
  buyMs: number;
  /** Parede total da chamada, incluindo a preparação. */
  totalMs: number;
  /** true se o canal já estava pronto antes desta chamada. */
  channelReadyBefore: boolean;
}

interface ChannelEntry {
  accountId: string;
  ws: DerivWs | null;
  preparing: Promise<DerivWs> | null;
  /** Hash de pat+appId da sessão atual (detecta troca de credencial sem guardar o PAT). */
  fingerprint: string | null;
  preparedAt: string | null;
  lastError: string | null;
  lastOpeningLatencyMs: number | null;
  lastProposalMs: number | null;
  lastBuyMs: number | null;
  lastSellMs: number | null;
  /** Fila de serialização das operações de trade desta conta. */
  tradeQueue: Promise<unknown>;
}

const channels = new Map<string, ChannelEntry>();

function channelEntry(accountId: string): ChannelEntry {
  let entry = channels.get(accountId);
  if (!entry) {
    entry = {
      accountId,
      ws: null,
      preparing: null,
      fingerprint: null,
      preparedAt: null,
      lastError: null,
      lastOpeningLatencyMs: null,
      lastProposalMs: null,
      lastBuyMs: null,
      lastSellMs: null,
      tradeQueue: Promise.resolve(),
    };
    channels.set(accountId, entry);
  }
  return entry;
}

function channelState(entry: ChannelEntry): DerivChannelState {
  return {
    accountId: entry.accountId,
    ready: entry.ws?.isOpen === true,
    preparing: entry.preparing !== null,
    preparedAt: entry.preparedAt,
    lastError: entry.lastError,
    lastOpeningLatencyMs: entry.lastOpeningLatencyMs,
    lastProposalMs: entry.lastProposalMs,
    lastBuyMs: entry.lastBuyMs,
    lastSellMs: entry.lastSellMs,
  };
}

/** Estado do canal da conta (sem preparar nada). Conta desconhecida = estado vazio. */
export function getDerivChannelState(accountId: string): DerivChannelState {
  const id = String(accountId ?? "").trim();
  const entry = id ? channels.get(id) : undefined;
  if (!entry) {
    return {
      accountId: id,
      ready: false,
      preparing: false,
      preparedAt: null,
      lastError: null,
      lastOpeningLatencyMs: null,
      lastProposalMs: null,
      lastBuyMs: null,
      lastSellMs: null,
    };
  }
  return channelState(entry);
}

function credentialFingerprint(pat: string, appId: string | null | undefined): string {
  // Só o hash fica no canal: PAT nunca é guardado nem logado aqui.
  return createHash("sha256")
    .update(`${pat}\0${(appId ?? "").trim()}`)
    .digest("hex");
}

function dropChannelSocket(entry: ChannelEntry, ws?: DerivWs): void {
  if (ws && entry.ws !== ws) return;
  const current = entry.ws;
  entry.ws = null;
  entry.fingerprint = null;
  current?.close();
}

/**
 * Garante o canal pronto e devolve o socket. Chamadas concorrentes
 * compartilham a MESMA preparação. Falha lança DerivError visível
 * (código original preservado) e fica registrada em lastError.
 */
async function ensureDerivChannel(
  pat: string,
  appId: string | null | undefined,
  accountId: string,
): Promise<{ entry: ChannelEntry; ws: DerivWs; preparationMs: number; channelReadyBefore: boolean }> {
  const id = String(accountId ?? "").trim();
  if (!id) {
    throw new DerivError("Conta Deriv não informada para o canal.", "DERIV_ACCOUNT_MISSING");
  }
  const entry = channelEntry(id);
  const fingerprint = credentialFingerprint(pat, appId);
  const channelReadyBefore =
    entry.ws?.isOpen === true && entry.fingerprint === fingerprint;
  if (channelReadyBefore) {
    return { entry, ws: entry.ws!, preparationMs: 0, channelReadyBefore: true };
  }

  const startedAt = performance.now();
  // Loop curto: se uma preparação com outra credencial estiver em voo,
  // espera ela assentar e reprepara com a credencial atual.
  for (let attempt = 0; attempt < 3; attempt++) {
    if (entry.ws?.isOpen && entry.fingerprint === fingerprint) {
      return {
        entry,
        ws: entry.ws,
        preparationMs: Math.round(performance.now() - startedAt),
        channelReadyBefore,
      };
    }
    if (!entry.preparing) {
      // Sessão de outra credencial (PAT trocado) não é reutilizada.
      if (entry.ws && entry.fingerprint !== fingerprint) dropChannelSocket(entry);
      entry.preparing = (async () => {
        // URL pronta do OTP (PR #60): nunca montar wss na mão.
        const wsUrl = await derivGetOtp(pat, appId, id);
        const ws = await DerivWs.connect(wsUrl);
        ws.onGone = () => {
          if (entry.ws === ws) {
            entry.ws = null;
            entry.fingerprint = null;
            entry.lastError =
              entry.lastError ?? "Conexão autenticada com a Deriv foi encerrada; canal será repreparado.";
          }
        };
        entry.ws = ws;
        entry.fingerprint = fingerprint;
        entry.preparedAt = new Date().toISOString();
        entry.lastError = null;
        return ws;
      })();
      // A promessa compartilhada é limpa ao assentar; quem espera recebe
      // o mesmo resultado/erro (dedupe de preparação concorrente).
      const preparing = entry.preparing;
      preparing.then(
        () => {
          if (entry.preparing === preparing) entry.preparing = null;
        },
        () => {
          if (entry.preparing === preparing) entry.preparing = null;
        },
      );
    }
    try {
      const ws = await entry.preparing;
      if (entry.fingerprint !== fingerprint) continue; // credencial trocou no meio
      if (!ws.isOpen) {
        dropChannelSocket(entry, ws);
        continue;
      }
      return {
        entry,
        ws,
        preparationMs: Math.round(performance.now() - startedAt),
        channelReadyBefore,
      };
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Falha ao preparar o canal da Deriv.";
      entry.lastError = message;
      if (err instanceof DerivError) {
        throw new DerivError(
          `Canal Deriv da conta ${id} não ficou pronto: ${err.message}`,
          err.code,
          err.status,
        );
      }
      throw new DerivError(
        `Canal Deriv da conta ${id} não ficou pronto: ${message}`,
        "DERIV_CHANNEL_PREPARE_FAILED",
      );
    }
  }
  const message = "Canal Deriv não estabilizou após trocas de credencial; tente de novo.";
  entry.lastError = message;
  throw new DerivError(message, "DERIV_CHANNEL_PREPARE_FAILED");
}

/**
 * Prepara (ou reutiliza) o canal da conta e devolve o estado. Falha de
 * preparação NÃO lança: volta no estado (ready=false, lastError) p/ a UI
 * mostrar. Quem opera (buy/sell/...) usa ensureDerivChannel e recebe o
 * DerivError visível — sem fallback silencioso.
 */
export async function prepareDerivChannel(
  pat: string,
  appId: string | null | undefined,
  accountId: string,
): Promise<DerivChannelState> {
  const id = String(accountId ?? "").trim();
  if (!id) {
    throw new DerivError("Conta Deriv não informada para o canal.", "DERIV_ACCOUNT_MISSING");
  }
  try {
    const { entry } = await ensureDerivChannel(pat, appId, id);
    return channelState(entry);
  } catch {
    return getDerivChannelState(id);
  }
}

/** Fecha e esquece o canal da conta (desconexão da corretora). */
export function closeDerivChannel(accountId: string): void {
  const id = String(accountId ?? "").trim();
  const entry = channels.get(id);
  if (!entry) return;
  dropChannelSocket(entry);
  channels.delete(id);
}

/**
 * Request no canal com invalidação em falha de transporte: socket morto
 * ou timeout derruba o canal p/ a próxima operação repreparar (erro desta
 * chamada continua visível; buy/sell nunca são repetidos automaticamente).
 */
async function channelRequest(
  entry: ChannelEntry,
  ws: DerivWs,
  payload: Record<string, unknown>,
  expectKeys: string[] = [],
): Promise<Record<string, unknown>> {
  try {
    return await ws.request(payload, expectKeys);
  } catch (err) {
    if (
      err instanceof DerivError &&
      ["DERIV_WS_CLOSED", "DERIV_WS_TIMEOUT", "DERIV_WS_SEND", "DERIV_WS_CONNECT"].includes(err.code)
    ) {
      dropChannelSocket(entry, ws);
    }
    entry.lastError = err instanceof Error ? err.message : "Erro no canal da Deriv.";
    throw err;
  }
}

async function proposalOnChannel(
  entry: ChannelEntry,
  ws: DerivWs,
  params: DerivProposalParams,
): Promise<Record<string, unknown>> {
  try {
    return await channelRequest(entry, ws, proposalPayload(params, "symbol"), ["proposal"]);
  } catch (err) {
    // Nova API pode exigir `underlying_symbol`; só repetimos se a Deriv
    // apontou o campo — erro de negócio (stake mínimo etc.) não repete.
    const message = err instanceof Error ? err.message : "";
    if (/underlying|symbol/i.test(message) && !/invalid.*symbol|not.*found/i.test(message)) {
      return channelRequest(entry, ws, proposalPayload(params, "underlying_symbol"), [
        "proposal",
      ]);
    }
    throw err;
  }
}

/** Entry da conta p/ entrar na fila de trade (ensure roda dentro da fila). */
function tradeEntry(accountId: string): ChannelEntry {
  const id = String(accountId ?? "").trim();
  if (!id) {
    throw new DerivError("Conta Deriv não informada para o canal.", "DERIV_ACCOUNT_MISSING");
  }
  return channelEntry(id);
}

/** Serializa operações de trade da conta sem travar as leituras. */
function withTradeLock<T>(entry: ChannelEntry, fn: () => Promise<T>): Promise<T> {
  const run = entry.tradeQueue.then(fn, fn);
  entry.tradeQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function elapsedMs(startedAt: number): number {
  return Math.round(performance.now() - startedAt);
}

/** Cotação (proposal) de um contrato pelo canal. Não executa nada. */
export async function derivProposal(
  pat: string,
  appId: string | null | undefined,
  accountId: string,
  params: DerivProposalParams,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any> {
  const entry = tradeEntry(accountId);
  return withTradeLock(entry, async () => {
    const { ws } = await ensureDerivChannel(pat, appId, accountId);
    const res = await proposalOnChannel(entry, ws, params);
    return res.proposal ?? res;
  });
}

/**
 * Compra um contrato a partir de um proposal_id, com preço máximo.
 * Mesmo canal da proposal (engine chama proposal e buy separados):
 * o proposal_id não atravessa sessões.
 */
export async function derivBuy(
  pat: string,
  appId: string | null | undefined,
  accountId: string,
  params: { proposalId: string; price: number },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any> {
  const entry = tradeEntry(accountId);
  return withTradeLock(entry, async () => {
    const { ws } = await ensureDerivChannel(pat, appId, accountId);
    const startedAt = performance.now();
    const res = await channelRequest(
      entry,
      ws,
      { buy: params.proposalId, price: params.price },
      ["buy"],
    );
    entry.lastBuyMs = elapsedMs(startedAt);
    entry.lastError = null;
    return res.buy ?? res;
  });
}

/**
 * Proposal + buy no canal persistente, como unidade serializada.
 * Devolve { proposal, buy, timings, channel }: preparação medida à
 * parte p/ a latência de abertura (proposal+buy) ficar limpa.
 */
export async function derivProposalAndBuy(
  pat: string,
  appId: string | null | undefined,
  accountId: string,
  params: DerivProposalParams & { maxPrice?: number },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any> {
  const totalStartedAt = performance.now();
  const entry = tradeEntry(accountId);
  return withTradeLock(entry, async () => {
    const { ws, preparationMs, channelReadyBefore } =
      await ensureDerivChannel(pat, appId, accountId);
    const proposalStartedAt = performance.now();
    const proposalRes = await proposalOnChannel(entry, ws, params);
    const proposalMs = elapsedMs(proposalStartedAt);
    const proposal = (proposalRes.proposal ?? proposalRes) as Record<
      string,
      unknown
    >;
    const proposalId = String(proposal.id ?? proposal.proposal_id ?? "");
    if (!proposalId) {
      const err = new DerivError(
        "A Deriv retornou uma cotação sem identificador; compra não executada.",
        "DERIV_NO_PROPOSAL_ID",
      );
      entry.lastError = err.message;
      throw err;
    }
    const askPrice = num(proposal.ask_price ?? proposal.price ?? params.amount);
    const maxPrice = params.maxPrice ?? askPrice;
    const buyStartedAt = performance.now();
    const buyRes = await channelRequest(
      entry,
      ws,
      { buy: proposalId, price: maxPrice },
      ["buy"],
    );
    const buyMs = elapsedMs(buyStartedAt);
    entry.lastProposalMs = proposalMs;
    entry.lastBuyMs = buyMs;
    entry.lastOpeningLatencyMs = proposalMs + buyMs;
    entry.lastError = null;
    const timings: DerivTradeTimings = {
      preparationMs,
      proposalMs,
      buyMs,
      totalMs: elapsedMs(totalStartedAt),
      channelReadyBefore,
    };
    return { proposal, buy: buyRes.buy ?? buyRes, timings, channel: channelState(entry) };
  });
}

/** Vende/fecha um contrato aberto pelo canal. price 0 = preço de mercado. */
export async function derivSell(
  pat: string,
  appId: string | null | undefined,
  accountId: string,
  params: { contractId: string | number; price?: number },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any> {
  const entry = tradeEntry(accountId);
  return withTradeLock(entry, async () => {
    const { ws } = await ensureDerivChannel(pat, appId, accountId);
    const startedAt = performance.now();
    const res = await channelRequest(
      entry,
      ws,
      { sell: params.contractId, price: params.price ?? 0 },
      ["sell"],
    );
    entry.lastSellMs = elapsedMs(startedAt);
    entry.lastError = null;
    return res.sell ?? res;
  });
}

/** Saldo da conta autenticada, pelo canal. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function derivBalance(
  pat: string,
  appId: string | null | undefined,
  accountId: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any> {
  const { entry, ws } = await ensureDerivChannel(pat, appId, accountId);
  const res = await channelRequest(entry, ws, { balance: 1 }, ["balance"]);
  return res.balance ?? res;
}

/** Contratos abertos da conta autenticada (portfolio), pelo canal. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function derivPortfolio(
  pat: string,
  appId: string | null | undefined,
  accountId: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any> {
  const { entry, ws } = await ensureDerivChannel(pat, appId, accountId);
  const res = await channelRequest(entry, ws, { portfolio: 1 }, ["portfolio"]);
  return res.portfolio ?? res;
}

/**
 * Detalhe de um contrato (proposal_open_contract) pelo canal persistente:
 * entry_spot real do fill, limit_order vigente (value/order_amount),
 * is_sold/status e sell_price. É a fonte da verdade p/ recálculo de
 * TP/SL do entrySpot e p/ confirmação de liquidação da parcial
 * (19/12/2026: preço no alvo sozinho nunca marca parcial realizada).
 * audit_details (enorme) é descartado aqui.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function derivContractDetail(
  pat: string,
  appId: string | null | undefined,
  accountId: string,
  contractId: string | number,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any> {
  const { entry, ws } = await ensureDerivChannel(pat, appId, accountId);
  const res = await channelRequest(
    entry,
    ws,
    { proposal_open_contract: 1, contract_id: Number(contractId) },
    ["proposal_open_contract"],
  );
  const detail = { ...((res.proposal_open_contract as Record<string, unknown>) ?? {}) };
  delete detail.audit_details;
  return detail;
}

/**
 * Statement recente da conta pelo canal: transações buy/sell por contrato.
 * Liquidação da parcial só conta com a transação de venda aqui (ou
 * contrato vendido no detalhe) — nunca só pelo preço tocando o alvo.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function derivStatement(
  pat: string,
  appId: string | null | undefined,
  accountId: string,
  limit = 50,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any[]> {
  const { entry, ws } = await ensureDerivChannel(pat, appId, accountId);
  const res = await channelRequest(
    entry,
    ws,
    { statement: 1, description: 1, limit },
    ["statement"],
  );
  const stmt = res.statement as Record<string, unknown> | undefined;
  const txs = stmt?.transactions;
  return Array.isArray(txs) ? txs : [];
}

/**
 * Atualiza TP/SL (valores em USD) de um contrato multiplier aberto pelo
 * canal persistente (contract_update). Usado logo após o fill p/ recalcular
 * os valores a partir do entrySpot real — o TP calculado da entrada
 * teórica exigia spot acima do alvo 1 (posição #7, 19/12/2026).
 */
export async function derivContractUpdate(
  pat: string,
  appId: string | null | undefined,
  accountId: string,
  params: {
    contractId: string | number;
    takeProfitAmount?: number | null;
    stopLossAmount?: number | null;
  },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any> {
  const entry = tradeEntry(accountId);
  return withTradeLock(entry, async () => {
    const { ws } = await ensureDerivChannel(pat, appId, accountId);
    const limitOrder: Record<string, number> = {};
    if (params.takeProfitAmount != null) {
      limitOrder.take_profit = Math.round(params.takeProfitAmount * 100) / 100;
    }
    if (params.stopLossAmount != null) {
      limitOrder.stop_loss = Math.round(params.stopLossAmount * 100) / 100;
    }
    if (Object.keys(limitOrder).length === 0) {
      throw new DerivError(
        "contract_update sem take_profit/stop_loss.",
        "DERIV_CONTRACT_UPDATE_EMPTY",
      );
    }
    const res = await channelRequest(
      entry,
      ws,
      {
        contract_update: 1,
        contract_id: Number(params.contractId),
        limit_order: limitOrder,
      },
      ["contract_update"],
    );
    entry.lastError = null;
    return res.contract_update ?? res;
  });
}

/** Prefixos de conta demo/virtual da Deriv (DOT=demo options, VRTC/VR=virtual). */
const DEMO_ACCOUNT_PREFIX = /^(DOT|VRTC|VR)/i;

export interface DerivDemoProofResult {
  ok: true;
  contractId: string;
  timings: DerivTradeTimings & { sellMs: number };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  buy: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sell: any;
  channel: DerivChannelState;
}

/**
 * Prova de abertura na DEMO (paridade 16/12/2026): abre BOOM300N
 * MULTDOWN, stake USD 1, multiplier 100 (multiplicador não leva duration)
 * pelo canal e fecha imediatamente. Recusa conta que não pareça demo.
 * Se o fechamento falhar, o erro carrega contractId + timings p/ o
 * contrato aberto nunca ficar invisível.
 */
export async function derivDemoProof(
  pat: string,
  appId: string | null | undefined,
  accountId: string,
): Promise<DerivDemoProofResult> {
  const id = String(accountId ?? "").trim();
  if (!DEMO_ACCOUNT_PREFIX.test(id)) {
    throw new DerivError(
      "Prova demo recusada: a conta selecionada não parece demo (prefixo DOT/VRTC/VR). Selecione a conta demo.",
      "DERIV_DEMO_ONLY",
    );
  }
  const totalStartedAt = performance.now();
  const entry = tradeEntry(id);
  return withTradeLock(entry, async () => {
    const { ws, preparationMs, channelReadyBefore } =
      await ensureDerivChannel(pat, appId, id);
    const proposalStartedAt = performance.now();
    const proposalRes = await proposalOnChannel(entry, ws, {
      symbol: "BOOM300N",
      amount: 1,
      basis: "stake",
      contractType: "MULTDOWN",
      currency: "USD",
      multiplier: 100,
      // Sem duration: contrato multiplicador não expira por tempo.
    });
    const proposalMs = elapsedMs(proposalStartedAt);
    const proposal = (proposalRes.proposal ?? proposalRes) as Record<
      string,
      unknown
    >;
    const proposalId = String(proposal.id ?? proposal.proposal_id ?? "");
    if (!proposalId) {
      const err = new DerivError(
        "A Deriv retornou uma cotação sem identificador; prova demo não executada.",
        "DERIV_NO_PROPOSAL_ID",
      );
      entry.lastError = err.message;
      throw err;
    }
    const askPrice = num(proposal.ask_price ?? proposal.price ?? 1);
    const buyStartedAt = performance.now();
    const buyRes = await channelRequest(
      entry,
      ws,
      { buy: proposalId, price: askPrice },
      ["buy"],
    );
    const buyMs = elapsedMs(buyStartedAt);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const buy: any = buyRes.buy ?? buyRes;
    const contractId = String(buy?.contract_id ?? buy?.contractId ?? buy?.id ?? "");
    entry.lastProposalMs = proposalMs;
    entry.lastBuyMs = buyMs;
    entry.lastOpeningLatencyMs = proposalMs + buyMs;
    if (!contractId) {
      const err = new DerivError(
        "Compra da prova demo executou sem contract_id na resposta; confira o portfolio da conta demo.",
        "DERIV_NO_CONTRACT_ID",
      );
      err.timings = {
        preparationMs,
        proposalMs,
        buyMs,
        totalMs: elapsedMs(totalStartedAt),
        channelReadyBefore,
      };
      entry.lastError = err.message;
      throw err;
    }
    const sellStartedAt = performance.now();
    let sellRes: Record<string, unknown>;
    try {
      sellRes = await channelRequest(
        entry,
        ws,
        { sell: contractId, price: 0 },
        ["sell"],
      );
    } catch (err) {
      const sellMs = elapsedMs(sellStartedAt);
      const message = err instanceof Error ? err.message : "Falha ao fechar a prova demo.";
      const wrapped = new DerivError(
        `Prova demo abriu o contrato ${contractId} mas o fechamento falhou: ${message} Feche manualmente na conta demo.`,
        err instanceof DerivError ? err.code : "DERIV_DEMO_PROOF_SELL_FAILED",
        err instanceof DerivError ? err.status : undefined,
      );
      wrapped.contractId = contractId;
      wrapped.timings = {
        preparationMs,
        proposalMs,
        buyMs,
        sellMs,
        totalMs: elapsedMs(totalStartedAt),
        channelReadyBefore,
      };
      entry.lastSellMs = sellMs;
      entry.lastError = wrapped.message;
      throw wrapped;
    }
    const sellMs = elapsedMs(sellStartedAt);
    entry.lastSellMs = sellMs;
    entry.lastError = null;
    return {
      ok: true as const,
      contractId,
      timings: {
        preparationMs,
        proposalMs,
        buyMs,
        sellMs,
        totalMs: elapsedMs(totalStartedAt),
        channelReadyBefore,
      },
      buy,
      sell: sellRes.sell ?? sellRes,
      channel: channelState(entry),
    };
  });
}
