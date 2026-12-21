/**
 * Cliente Binance Spot (REST assinado HMAC-SHA256).
 *
 * - Produção: https://api.binance.com · Testnet: https://testnet.binance.vision
 * - Assinatura: query string (com timestamp + recvWindow) assinada com
 *   HMAC-SHA256 usando o apiSecret; header X-MBX-APIKEY com a apiKey.
 * - HTTP 451 = bloqueio geográfico (a Binance recusa IPs de certos países,
 *   ex. EUA). Detectamos e devolvemos erro com code "BINANCE_GEO_BLOCKED"
 *   e mensagem clara em PT — sem isso o usuário vê um erro genérico e
 *   acha que a chave está errada.
 *
 * Regra dura: apiSecret nunca é logado nem incluído em erro/URL de log.
 * A query assinada também não é logada (contém a assinatura).
 */
import { createHmac } from "node:crypto";
import type { BinanceBalance, Candle, SymbolInfo, Ticker } from "./types.js";

const PROD_BASE = "https://api.binance.com";
const TESTNET_BASE = "https://testnet.binance.vision";
const TIMEOUT_MS = 12_000;

export class BinanceError extends Error {
  code: string;
  status?: number;
  constructor(message: string, code = "BINANCE_ERROR", status?: number) {
    super(message);
    this.name = "BinanceError";
    this.code = code;
    this.status = status;
  }
}

export function binanceBase(testnet?: boolean): string {
  return testnet ? TESTNET_BASE : PROD_BASE;
}

const GEO_MESSAGE =
  "A Binance bloqueou o acesso a partir da localização do servidor (HTTP 451 — restrição geográfica). " +
  "Isso não é erro da sua chave: a API da Binance não responde para IPs desta região. " +
  "Use a testnet para testar, ou um servidor/proxy em região permitida para operar na conta real.";

type Params = Record<string, string | number | boolean | undefined>;

function toQuery(params: Params): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    search.set(key, String(value));
  }
  return search.toString();
}

async function binanceFetch(
  url: string,
  init: RequestInit,
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: controller.signal });
  } catch {
    throw new BinanceError(
      "Falha de rede ao falar com a Binance. Verifique a conexão e tente de novo.",
      "BINANCE_NETWORK",
    );
  } finally {
    clearTimeout(timer);
  }

  if (res.status === 451) {
    throw new BinanceError(GEO_MESSAGE, "BINANCE_GEO_BLOCKED", 451);
  }
  const text = await res.text().catch(() => "");
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok) {
    const obj = (json ?? {}) as Record<string, unknown>;
    const detail =
      typeof obj.msg === "string" && obj.msg.trim()
        ? obj.msg.trim().slice(0, 300)
        : null;
    if (res.status === 401 || res.status === 403) {
      throw new BinanceError(
        "Binance recusou a chave (API key/secret inválidos ou sem permissão de leitura/spot). Confira as chaves e as permissões.",
        "BINANCE_UNAUTHORIZED",
        res.status,
      );
    }
    if (res.status === 429 || res.status === 418) {
      throw new BinanceError(
        "Binance limitou as requisições (rate limit). Aguarde um pouco e tente de novo.",
        "BINANCE_RATE_LIMIT",
        res.status,
      );
    }
    throw new BinanceError(
      detail
        ? `Binance retornou erro ${res.status}: ${detail}`
        : `Binance retornou erro ${res.status}.`,
      "BINANCE_HTTP",
      res.status,
    );
  }
  return json;
}

/**
 * Requisição assinada genérica. GET/DELETE levam params na query;
 * POST também (a Binance aceita params assinados na query em POST).
 */
export async function binanceSigned(
  apiKey: string,
  apiSecret: string,
  method: "GET" | "POST" | "DELETE",
  path: string,
  params: Params = {},
  testnet = false,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any> {
  const query = toQuery({
    ...params,
    recvWindow: 10_000,
    timestamp: Date.now(),
  });
  const signature = createHmac("sha256", apiSecret)
    .update(query)
    .digest("hex");
  const url = `${binanceBase(testnet)}${path}?${query}&signature=${signature}`;
  return binanceFetch(url, {
    method,
    headers: { "X-MBX-APIKEY": apiKey, Accept: "application/json" },
  });
}

/** Requisição pública (sem assinatura): klines, ticker, exchangeInfo, ping. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function binancePublic(
  path: string,
  params: Params = {},
  testnet = false,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any> {
  const query = toQuery(params);
  const url = `${binanceBase(testnet)}${path}${query ? `?${query}` : ""}`;
  return binanceFetch(url, {
    method: "GET",
    headers: { Accept: "application/json" },
  });
}

function num(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

/** Conta spot: saldos (só retorna a lista; filtro de não-zero é da rota). */
export interface BinanceAccountInfo {
  balances: BinanceBalance[];
  canTrade: boolean;
  canWithdraw: boolean;
  canDeposit: boolean;
}

export async function binanceAccount(
  apiKey: string,
  apiSecret: string,
  testnet = false,
): Promise<BinanceAccountInfo> {
  const data = await binanceSigned(
    apiKey,
    apiSecret,
    "GET",
    "/api/v3/account",
    {},
    testnet,
  );
  const raw = Array.isArray(data?.balances) ? data.balances : [];
  const balances: BinanceBalance[] = raw
    .filter((b: unknown) => b && typeof b === "object")
    .map((b: Record<string, unknown>) => ({
      asset: String(b.asset ?? ""),
      free: num(b.free),
      locked: num(b.locked),
    }))
    .filter((b: BinanceBalance) => b.asset);
  return {
    balances,
    canTrade: data?.canTrade === true,
    canWithdraw: data?.canWithdraw === true,
    canDeposit: data?.canDeposit === true,
  };
}

/** Símbolos spot agrupados por quoteAsset (USDT, BTC, ...). */
export async function binanceExchangeInfoSymbols(
  testnet = false,
): Promise<SymbolInfo[]> {
  const data = await binancePublic("/api/v3/exchangeInfo", {}, testnet);
  const raw = Array.isArray(data?.symbols) ? data.symbols : [];
  const symbols: SymbolInfo[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const s = item as Record<string, unknown>;
    if (s.status !== "TRADING") continue;
    // Só spot: exchangeInfo mistura permissões; sem o campo, aceitamos.
    const permissions = s.permissions;
    if (
      Array.isArray(permissions) &&
      permissions.length > 0 &&
      !permissions.includes("SPOT")
    ) {
      continue;
    }
    const symbol = String(s.symbol ?? "").trim();
    if (!symbol) continue;
    symbols.push({
      symbol,
      display: `${String(s.baseAsset ?? "")}/${String(s.quoteAsset ?? "")}`,
      group: String(s.quoteAsset ?? "Outros"),
      marketOpen: true,
    });
  }
  return symbols.sort(
    (a, b) =>
      a.group.localeCompare(b.group) || a.symbol.localeCompare(b.symbol),
  );
}

/** Klines spot -> Candle[] (time = openTime em segundos). */
export async function binanceKlines(
  symbol: string,
  interval: string,
  limit = 500,
  testnet = false,
): Promise<Candle[]> {
  const safeLimit = Math.min(Math.max(Math.trunc(limit) || 500, 1), 1000);
  const data = await binancePublic(
    "/api/v3/klines",
    { symbol, interval, limit: safeLimit },
    testnet,
  );
  if (!Array.isArray(data)) return [];
  const candles: Candle[] = [];
  for (const row of data) {
    if (!Array.isArray(row) || row.length < 6) continue;
    // [openTime(ms), open, high, low, close, volume, closeTime, ...]
    candles.push({
      time: Math.floor(num(row[0]) / 1000),
      open: num(row[1]),
      high: num(row[2]),
      low: num(row[3]),
      close: num(row[4]),
      volume: num(row[5]),
    });
  }
  return candles.sort((a, b) => a.time - b.time);
}

/** Ticker 24h resumido. */
export async function binanceTicker(
  symbol: string,
  testnet = false,
): Promise<Ticker> {
  const data = await binancePublic(
    "/api/v3/ticker/24hr",
    { symbol },
    testnet,
  );
  return {
    symbol: String(data?.symbol ?? symbol),
    price: num(data?.lastPrice),
    changePct24h:
      data?.priceChangePercent != null ? num(data.priceChangePercent) : null,
    time: Math.floor(num(data?.closeTime ?? Date.now()) / 1000),
  };
}

export interface BinanceOrderParams {
  symbol: string;
  side: "BUY" | "SELL";
  type: "MARKET" | "LIMIT";
  quantity?: number;
  quoteOrderQty?: number;
  price?: number;
  timeInForce?: "GTC" | "IOC" | "FOK";
}

/** Cria ordem spot. MARKET usa quantity OU quoteOrderQty; LIMIT exige price. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function binanceOrder(
  apiKey: string,
  apiSecret: string,
  order: BinanceOrderParams,
  testnet = false,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any> {
  const params: Params = {
    symbol: order.symbol,
    side: order.side,
    type: order.type,
  };
  if (order.quantity != null) params.quantity = order.quantity;
  if (order.quoteOrderQty != null) params.quoteOrderQty = order.quoteOrderQty;
  if (order.type === "LIMIT") {
    if (order.price == null) {
      throw new BinanceError(
        "Ordem LIMIT exige preço.",
        "BINANCE_ORDER_INVALID",
      );
    }
    params.price = order.price;
    params.timeInForce = order.timeInForce ?? "GTC";
  }
  return binanceSigned(apiKey, apiSecret, "POST", "/api/v3/order", params, testnet);
}

/**
 * Ping público: distingue "Binance fora do ar/rede" de bloqueio geográfico,
 * para a UI mostrar o aviso certo antes mesmo de conectar a chave.
 */
export async function binancePing(
  testnet = false,
): Promise<{ ok: boolean; geoBlocked: boolean }> {
  try {
    await binancePublic("/api/v3/ping", {}, testnet);
    return { ok: true, geoBlocked: false };
  } catch (err) {
    if (err instanceof BinanceError && err.code === "BINANCE_GEO_BLOCKED") {
      return { ok: false, geoBlocked: true };
    }
    return { ok: false, geoBlocked: false };
  }
}

/**
 * Restrições reais da chave (GET /sapi/v1/account/apiRestrictions,
 * assinado): é a fonte que diz exatamente qual caixinha está marcada na
 * Binance — Reading, Spot e Withdrawals — em vez de inferir só da conta.
 */
export interface BinanceApiRestrictions {
  enableReading: boolean;
  enableSpotAndMarginTrading: boolean;
  enableWithdrawals: boolean;
  ipRestrict: boolean;
}

export async function binanceApiRestrictions(
  apiKey: string,
  apiSecret: string,
  testnet = false,
): Promise<BinanceApiRestrictions> {
  const data = await binanceSigned(
    apiKey,
    apiSecret,
    "GET",
    "/sapi/v1/account/apiRestrictions",
    {},
    testnet,
  );
  return {
    enableReading: data?.enableReading === true,
    enableSpotAndMarginTrading: data?.enableSpotAndMarginTrading === true,
    enableWithdrawals: data?.enableWithdrawals === true,
    ipRestrict: data?.ipRestrict === true,
  };
}

/**
 * Trava de segurança da conexão guiada (21/12/2026): chave com saque
 * LIGADO é recusada antes de salvar — a Aura nunca precisa sacar, e uma
 * chave vazada com Withdrawals ON drena a conta. Reading/Spot desligados
 * também recusam: conectar uma chave que não lê/opera só cria estado
 * falso. A mensagem nomeia exatamente qual caixinha corrigir.
 */
export function assertBinanceKeySafe(
  account: { canTrade: boolean; canWithdraw: boolean },
  restrictions?: BinanceApiRestrictions | null,
): void {
  const erradas: string[] = [];
  if (restrictions?.enableWithdrawals || account.canWithdraw) {
    erradas.push(
      "a caixinha Withdrawals (saques) está LIGADA — desligue (a Aura nunca precisa sacar)",
    );
  }
  if (restrictions && !restrictions.enableReading) {
    erradas.push("a caixinha Reading (leitura) está DESLIGADA — ligue");
  }
  if (
    (restrictions && !restrictions.enableSpotAndMarginTrading) ||
    !account.canTrade
  ) {
    erradas.push(
      "a caixinha Spot (Enable Spot & Margin Trading) está DESLIGADA — ligue só o Spot",
    );
  }
  if (erradas.length === 0) return;
  const saque = erradas.some((e) => e.includes("Withdrawals"));
  throw new BinanceError(
    `Chave recusada${saque ? " por segurança" : ""}: ${erradas.join("; ")}. ` +
      "Corrija nas permissões da chave na Binance e conecte de novo. Nada foi salvo.",
    saque ? "BINANCE_WITHDRAW_ENABLED" : "BINANCE_PERMISSIONS",
  );
}
