// Engine de execução e monitoramento do Terminal Deriv da Aura.
//
// Responsabilidades:
// - analyzeAsset(userId, asset): busca candles (Binance; fallback Deriv para
//   BTC/ETH), roda Bit Action/Sola Action, grava análise + logs linha a linha
//   e, havendo sinal válido com todas as guardas ok, EXECUTA AUTOMATICAMENTE
//   SEM confirmação (regra do Victor), com claim idempotente em
//   terminal_auto_executions (signal_key unique) para nunca duplicar.
// - Execução: BTC/ETH na Deriv (cryBTCUSD/cryETHUSD, 2 contratos
//   multiplicadores com TP/SL via limit_order numérico quando possível) se
//   houver credencial Deriv, senão Binance; SOL só Binance (não existe na
//   Deriv). Binance: market order com quoteOrderQty = stake.
// - startTerminalEngine(): loop de análise a cada 60s (usuários com
//   settings.enabled + credencial, só em sessão de Brasília) e loop de
//   monitoramento a cada 5s das posições abertas (parcial 50% no TP1,
//   break-even após 1:1, trailing atrás de swings 5M sem nunca piorar o
//   stop, fechamento no stop/TP2 e 5min antes do fim da sessão).
// - getStrategyState(userId): guardas de risco do dia (máx. 5 operações,
//   pausa de 1h após 2 losses seguidos, para o dia após 3 losses).
//
// Guardas nunca são afrouxadas para forçar trade. Erros externos nunca
// derrubam o processo: tudo em try/catch com log. Credencial nunca é logada.

import type { AnalysisResult, Broker, Candle, Signal } from "./types.js";
import {
  ensureTerminalTables,
  getCredential,
  logStrategy,
  query,
  recordOperation,
  terminalDbAvailable,
} from "./db.js";
import {
  derivBalance,
  derivBuy,
  derivListAccounts,
  derivProposal,
  derivPublicCandles,
  derivSell,
} from "./deriv.js";
import {
  binanceAccount,
  binanceKlines,
  binanceOrder,
  binanceTicker,
} from "./binance.js";
import {
  clampRiskPct,
  recommendedFromBankroll,
  stakeForSignal,
} from "./autoConfig.js";
import {
  analyzeTimeframes,
  binanceSymbol,
  candleTimeMs,
  derivSymbol,
  isSessionOpen,
  normalizeAsset,
  strategyForAsset,
  swingPoints,
  type AssetCode,
  type Direction,
} from "./strategies.js";

export type UserId = string | number;

type Row = Record<string, unknown>;
type AnyFn = (...args: unknown[]) => Promise<unknown>;

const ASSETS: AssetCode[] = ["BTC", "ETH", "SOL"];
const MAX_OPS_PER_DAY = 5;
const MAX_LOSSES_PER_DAY = 3;
const PAUSE_AFTER_CONSECUTIVE_LOSSES = 2;
const PAUSE_MS = 60 * 60 * 1000;
const CLOSE_BEFORE_SESSION_END_MIN = 5;

// ---------------------------------------------------------------------------
// Utilidades defensivas (respostas externas têm formato variável)
// ---------------------------------------------------------------------------

function asRecord(value: unknown): Row {
  return value !== null && typeof value === "object" ? (value as Row) : {};
}

function pickNumber(obj: Row, keys: string[]): number | null {
  for (const key of keys) {
    const raw = obj[key];
    const num = typeof raw === "string" ? Number(raw) : raw;
    if (typeof num === "number" && Number.isFinite(num)) return num;
  }
  return null;
}

function pickString(obj: Row, keys: string[]): string | null {
  for (const key of keys) {
    const raw = obj[key];
    if (typeof raw === "string" && raw.length > 0) return raw;
    if (typeof raw === "number" && Number.isFinite(raw)) return String(raw);
  }
  return null;
}

function pickBool(obj: Row, keys: string[]): boolean | null {
  for (const key of keys) {
    if (typeof obj[key] === "boolean") return obj[key] as boolean;
  }
  return null;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function fmt(price: number): string {
  if (!Number.isFinite(price)) return "-";
  const digits = price >= 1000 ? 2 : price >= 10 ? 3 : 5;
  return price.toFixed(digits);
}

async function log(
  userId: UserId,
  asset: string,
  level: "info" | "warn" | "error" | "signal",
  message: string,
): Promise<void> {
  console.log(`[terminal][${asset}][${level}] ${message}`);
  try {
    await (logStrategy as AnyFn)(userId, asset, level, message);
  } catch {
    // Log no banco é best-effort; nunca derrubar o engine por causa dele.
  }
}

// ---------------------------------------------------------------------------
// Credenciais (objeto já descriptografado vindo de getCredential)
// ---------------------------------------------------------------------------

interface DerivCredential {
  pat: string;
  appId: string | number;
  accountId: string | null;
  wantsDemo: boolean | null;
}

interface BinanceCredential {
  apiKey: string;
  apiSecret: string;
  testnet: boolean;
}

async function loadDerivCredential(userId: UserId): Promise<DerivCredential | null> {
  try {
    const raw = await (getCredential as AnyFn)(userId, "deriv" as Broker);
    if (!raw) return null;
    // getCredential devolve { payload, selectedAccountId, meta, updatedAt }.
    const cred = asRecord(asRecord(raw).payload ?? raw);
    const pat = pickString(cred, ["pat", "apiToken", "api_token", "token", "apiKey", "api_key"]);
    if (!pat) return null;
    const appId =
      pickString(cred, ["appId", "app_id"]) ??
      pickNumber(cred, ["appId", "app_id"]) ??
      process.env.DERIV_APP_ID ??
      1089;
    const accountId = pickString(cred, ["accountId", "account_id", "loginid", "loginId"]) ?? pickString(asRecord(raw), ["selectedAccountId"]);
    const demoFlag = pickBool(cred, ["demo", "isDemo", "is_demo", "testnet"]);
    const accountType = pickString(cred, ["accountType", "account_type", "environment"]);
    const wantsDemo =
      demoFlag ??
      (accountType ? /demo|virtual|test/i.test(accountType) : null);
    return { pat, appId, accountId, wantsDemo };
  } catch {
    return null;
  }
}

async function loadBinanceCredential(userId: UserId): Promise<BinanceCredential | null> {
  try {
    const raw = await (getCredential as AnyFn)(userId, "binance" as Broker);
    if (!raw) return null;
    const cred = asRecord(asRecord(raw).payload ?? raw);
    const apiKey = pickString(cred, ["apiKey", "api_key", "key"]);
    const apiSecret = pickString(cred, ["apiSecret", "api_secret", "secret"]);
    if (!apiKey || !apiSecret) return null;
    return {
      apiKey,
      apiSecret,
      testnet: pickBool(cred, ["testnet", "demo", "isDemo"]) ?? false,
    };
  } catch {
    return null;
  }
}

/** Resolve a conta Deriv: a da credencial ou, sem ela, lista e escolhe. */
async function resolveDerivAccount(cred: DerivCredential): Promise<string | null> {
  if (cred.accountId) return cred.accountId;
  try {
    const result = await (derivListAccounts as AnyFn)(cred.pat, cred.appId);
    const list: Row[] = Array.isArray(result)
      ? (result as Row[])
      : Array.isArray(asRecord(result).accounts)
        ? (asRecord(result).accounts as Row[])
        : Array.isArray(asRecord(result).account_list)
          ? (asRecord(result).account_list as Row[])
          : [];
    if (list.length === 0) return null;
    const isVirtual = (acc: Row): boolean =>
      pickBool(acc, ["is_virtual", "isVirtual", "demo"]) ??
      /^VR/i.test(pickString(acc, ["loginid", "account_id", "id"]) ?? "");
    const chosen =
      cred.wantsDemo === null
        ? list[0]
        : (list.find((acc) => isVirtual(acc) === cred.wantsDemo) ?? list[0]);
    return pickString(chosen, ["loginid", "account_id", "accountId", "id"]);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Settings e guardas de risco do dia
// ---------------------------------------------------------------------------

interface StrategySettingsRow {
  capital: number | null;
  riskPct: number;
  autoConfig: boolean;
  enabled: boolean;
}

async function loadSettings(userId: UserId): Promise<StrategySettingsRow | null> {
  try {
    await ensureTerminalTables();
    const rows = await query<Row>(
      "SELECT user_id, capital, risk_pct, auto_config, enabled FROM terminal_strategy_settings WHERE user_id = $1 LIMIT 1",
      [userId],
    );
    // Sem linha salva: autoconfiguração pela banca ligada por padrão, mas a
    // automação só executa depois de ativada explicitamente (enabled).
    if (!rows || rows.length === 0) {
      return { capital: null, riskPct: 1, autoConfig: true, enabled: false };
    }
    const row = asRecord(rows[0]);
    const capital = pickNumber(row, ["capital"]);
    // risk_pct pode vir como percentual (1.5) ou fração (0.015). Normaliza e
    // aplica clamp duro de 1–2%: nunca arriscar fora da regra do sócio.
    const rawRisk = pickNumber(row, ["risk_pct", "riskPct"]) ?? 1;
    return {
      capital: capital !== null && capital > 0 ? capital : null,
      riskPct: clampRiskPct(rawRisk),
      autoConfig: pickBool(row, ["auto_config", "autoConfig"]) ?? true,
      enabled: pickBool(row, ["enabled"]) ?? false,
    };
  } catch {
    return null;
  }
}

export interface StrategyState {
  sessionOpen: boolean;
  opsToday: number;
  lossesToday: number;
  pausedUntil: string | null;
  canTrade: boolean;
  reasons: string[];
  /** Autoconfiguração pela banca (13/12/2026). */
  autoConfig: boolean;
  configSource: "automatico" | "manual";
  bankroll: number | null;
  bankrollStatus: "ok" | "aguardando-banca" | "manual";
  pnlToday: number;
  dailyLossLimit: number | null;
}

const SP_DAY_START =
  "(date_trunc('day', now() AT TIME ZONE 'America/Sao_Paulo') AT TIME ZONE 'America/Sao_Paulo')";

export async function getStrategyState(userId: UserId): Promise<StrategyState> {
  const session = isSessionOpen(new Date());
  const reasons: string[] = [];
  let opsToday = 0;
  let lossesToday = 0;
  let pnlToday = 0;
  let pausedUntil: string | null = null;
  let guardsVerified = true;

  if (!terminalDbAvailable()) {
    return {
      sessionOpen: session.open,
      opsToday: 0,
      lossesToday: 0,
      pausedUntil: null,
      canTrade: false,
      reasons: ["banco do terminal indisponível — guardas não verificáveis, execução bloqueada"],
      autoConfig: true,
      configSource: "automatico",
      bankroll: null,
      bankrollStatus: "aguardando-banca",
      pnlToday: 0,
      dailyLossLimit: null,
    };
  }

  try {
    await ensureTerminalTables();
    const opsRows = await query<Row>(
      `SELECT COUNT(*)::int AS ops FROM terminal_positions WHERE user_id = $1 AND opened_at >= ${SP_DAY_START}`,
      [userId],
    );
    opsToday = pickNumber(asRecord(opsRows?.[0]), ["ops"]) ?? 0;

    const pnlRows = await query<Row>(
      `SELECT COALESCE(SUM(pnl), 0) AS pnl FROM terminal_positions
        WHERE user_id = $1 AND status = 'closed' AND closed_at >= ${SP_DAY_START}`,
      [userId],
    );
    pnlToday = pickNumber(asRecord(pnlRows?.[0]), ["pnl"]) ?? 0;

    const lossRows = await query<Row>(
      `SELECT COUNT(*)::int AS losses FROM terminal_positions
        WHERE user_id = $1 AND status = 'closed' AND pnl < 0 AND closed_at >= ${SP_DAY_START}`,
      [userId],
    );
    lossesToday = pickNumber(asRecord(lossRows?.[0]), ["losses"]) ?? 0;

    // Losses consecutivos mais recentes: 2 seguidos = pausa de 1h.
    const recentRows = await query<Row>(
      `SELECT pnl, closed_at FROM terminal_positions
        WHERE user_id = $1 AND status = 'closed' AND closed_at IS NOT NULL
        ORDER BY closed_at DESC LIMIT 5`,
      [userId],
    );
    let consecutiveLosses = 0;
    let lastLossAt: number | null = null;
    for (const rawRow of recentRows ?? []) {
      const row = asRecord(rawRow);
      const pnl = pickNumber(row, ["pnl"]);
      if (pnl === null || pnl >= 0) break;
      consecutiveLosses += 1;
      if (lastLossAt === null) {
        const closedAt = row.closed_at;
        const parsed =
          closedAt instanceof Date ? closedAt.getTime() : Date.parse(String(closedAt));
        if (Number.isFinite(parsed)) lastLossAt = parsed;
      }
    }
    if (consecutiveLosses >= PAUSE_AFTER_CONSECUTIVE_LOSSES && lastLossAt !== null) {
      const until = lastLossAt + PAUSE_MS;
      if (until > Date.now()) pausedUntil = new Date(until).toISOString();
    }
  } catch (error) {
    guardsVerified = false;
    reasons.push(
      `não foi possível verificar operações/losses do dia (${error instanceof Error ? error.message : "erro desconhecido"}) — execução bloqueada por segurança`,
    );
  }

  const settings = await loadSettings(userId);
  if (!settings) reasons.push("sem settings da estratégia (terminal_strategy_settings) para o usuário");
  else if (!settings.enabled) reasons.push("automação desativada — ative nas configurações da estratégia");

  // Banca atual + limite de perda diária recomendado (3% da banca).
  // No manual, a base é o capital explícito; no automático, o saldo ao vivo
  // da conta selecionada (cache curto p/ não martelar a corretora).
  let bankroll: number | null = null;
  let dailyLossLimit: number | null = null;
  if (settings) {
    bankroll = settings.autoConfig
      ? await cachedBankroll(userId)
      : settings.capital;
    const recommended = recommendedFromBankroll(bankroll, settings.riskPct);
    dailyLossLimit = recommended.dailyLossLimit;
    if (settings.autoConfig && recommended.status === "aguardando-banca") {
      reasons.push("aguardando banca: conecte uma corretora com saldo na conta selecionada para a autoconfiguração dimensionar");
    }
    if (dailyLossLimit !== null && pnlToday <= -dailyLossLimit) {
      reasons.push(
        `limite de perda diária atingido (${fmt(pnlToday)} de ${fmt(-dailyLossLimit)} = 3% da banca) — para o dia, sem martingale`,
      );
    }
  }

  if (!session.open) reasons.push("fora das sessões de Brasília (04h–07h, 09h30–12h, 14h–17h)");
  if (opsToday >= MAX_OPS_PER_DAY)
    reasons.push(`limite de ${MAX_OPS_PER_DAY} operações no dia atingido (${opsToday})`);
  if (lossesToday >= MAX_LOSSES_PER_DAY)
    reasons.push(`limite de ${MAX_LOSSES_PER_DAY} losses no dia atingido — para o dia, sem martingale`);
  if (pausedUntil)
    reasons.push(`pausa após ${PAUSE_AFTER_CONSECUTIVE_LOSSES} losses seguidos até ${pausedUntil}`);

  return {
    sessionOpen: session.open,
    opsToday,
    lossesToday,
    pausedUntil,
    canTrade: guardsVerified && reasons.length === 0,
    reasons,
    autoConfig: settings?.autoConfig ?? true,
    configSource: settings?.autoConfig === false ? "manual" : "automatico",
    bankroll,
    bankrollStatus: settings?.autoConfig === false
      ? "manual"
      : bankroll !== null && bankroll > 0
        ? "ok"
        : "aguardando-banca",
    pnlToday: round2(pnlToday),
    dailyLossLimit,
  };
}

// ---------------------------------------------------------------------------
// Busca de candles (Binance; fallback Deriv público para BTC/ETH)
// ---------------------------------------------------------------------------

interface TimeframeCandles {
  h4: Candle[];
  h1: Candle[];
  m15: Candle[];
  m5: Candle[];
  m1: Candle[];
  source: string;
}

const TIMEFRAMES = [
  { key: "h4", binance: "4h", derivGranularity: 14400, ms: 4 * 60 * 60 * 1000 },
  { key: "h1", binance: "1h", derivGranularity: 3600, ms: 60 * 60 * 1000 },
  { key: "m15", binance: "15m", derivGranularity: 900, ms: 15 * 60 * 1000 },
  { key: "m5", binance: "5m", derivGranularity: 300, ms: 5 * 60 * 1000 },
  { key: "m1", binance: "1m", derivGranularity: 60, ms: 60 * 1000 },
] as const;

/** Descarta a vela em formação: estratégia só lê vela fechada. */
function closedOnly(candles: Candle[], intervalMs: number, now: Date): Candle[] {
  return candles.filter((candle) => {
    const start = candleTimeMs(candle);
    if (!Number.isFinite(start)) return true;
    return start + intervalMs <= now.getTime() + 1000;
  });
}

async function fetchCandles(asset: AssetCode, now: Date): Promise<TimeframeCandles> {
  const symbol = binanceSymbol(asset);
  const result: Record<string, Candle[]> = {};
  let binanceOk = true;

  const settled = await Promise.allSettled(
    TIMEFRAMES.map((tf) => binanceKlines(symbol, tf.binance, 200)),
  );
  settled.forEach((entry, index) => {
    const tf = TIMEFRAMES[index];
    if (entry.status === "fulfilled" && Array.isArray(entry.value) && entry.value.length >= 30) {
      result[tf.key] = closedOnly(entry.value, tf.ms, now);
    } else {
      binanceOk = false;
      result[tf.key] = [];
    }
  });
  if (binanceOk) {
    return {
      h4: result.h4, h1: result.h1, m15: result.m15, m5: result.m5, m1: result.m1,
      source: `Binance ${symbol}`,
    };
  }

  // Fallback: candles públicos da Deriv (só BTC/ETH; SOL não existe lá).
  const derivSym = derivSymbol(asset);
  if (!derivSym) {
    return {
      h4: result.h4, h1: result.h1, m15: result.m15, m5: result.m5, m1: result.m1,
      source: `Binance ${symbol} (parcial/indisponível, sem fallback para SOL)`,
    };
  }
  const derivSettled = await Promise.allSettled(
    TIMEFRAMES.map((tf) => derivPublicCandles(derivSym, tf.derivGranularity, 200)),
  );
  derivSettled.forEach((entry, index) => {
    const tf = TIMEFRAMES[index];
    if (entry.status === "fulfilled" && Array.isArray(entry.value) && entry.value.length > 0) {
      // Prefere Binance onde ela respondeu (tem volume); Deriv cobre o resto.
      if (result[tf.key].length < 30) result[tf.key] = closedOnly(entry.value, tf.ms, now);
    }
  });
  return {
    h4: result.h4, h1: result.h1, m15: result.m15, m5: result.m5, m1: result.m1,
    source: `Binance ${symbol} + fallback Deriv ${derivSym}`,
  };
}

// ---------------------------------------------------------------------------
// Execução
// ---------------------------------------------------------------------------

interface ExecutionOutcome {
  broker: "deriv" | "binance";
  entryPrice: number;
  quantity: number | null;
  contractIds: string[];
  multiplier: number | null;
  detail: string;
}

/**
 * Banca atual ao vivo da conta selecionada do usuário (isolada por user_id):
 * Deriv = saldo da conta selecionada; Binance = USDT livre. `prefer` segue a
 * corretora de execução do ativo (SOL só Binance). Sem saldo legível/zerado
 * retorna null — aguardando banca, nunca inventar valor.
 */
async function fetchBankroll(
  derivCred: DerivCredential | null,
  binanceCred: BinanceCredential | null,
  prefer: "deriv" | "binance" = "deriv",
): Promise<{ balance: number; broker: "deriv" | "binance" } | null> {
  const fromDeriv = async (): Promise<number | null> => {
    if (!derivCred) return null;
    try {
      const accountId = await resolveDerivAccount(derivCred);
      if (!accountId) return null;
      const fn = derivBalance as AnyFn;
      const result =
        fn.length >= 3
          ? await fn(derivCred.pat, derivCred.appId, accountId)
          : await fn(derivCred.pat, derivCred.appId);
      const record = asRecord(result);
      const balance =
        pickNumber(record, ["balance", "amount"]) ??
        pickNumber(asRecord(record.balance), ["balance", "amount"]);
      return balance !== null && balance > 0 ? balance : null;
    } catch {
      return null;
    }
  };
  const fromBinance = async (): Promise<number | null> => {
    if (!binanceCred) return null;
    try {
      const result = await binanceAccount(binanceCred.apiKey, binanceCred.apiSecret, binanceCred.testnet);
      const record = asRecord(result);
      const balances = Array.isArray(record.balances) ? (record.balances as Row[]) : [];
      const usdt = balances.find((b) => pickString(asRecord(b), ["asset"]) === "USDT");
      const free = usdt ? pickNumber(asRecord(usdt), ["free"]) : null;
      if (free !== null && free > 0) return free;
      const total = pickNumber(record, ["totalWalletBalance", "availableBalance"]);
      return total !== null && total > 0 ? total : null;
    } catch {
      return null;
    }
  };
  const order: ("deriv" | "binance")[] =
    prefer === "binance" ? ["binance", "deriv"] : ["deriv", "binance"];
  for (const broker of order) {
    const balance = broker === "deriv" ? await fromDeriv() : await fromBinance();
    if (balance !== null) return { balance, broker };
  }
  return null;
}

// Cache curto da banca p/ o estado de risco (poll de 15s na tela) não
// martelar a corretora; execução sempre lê ao vivo e recalcula na hora
// (conexão, troca demo/real e operação fechada refletem no próximo ciclo).
const bankrollCache = new Map<string, { at: number; balance: number | null }>();
async function cachedBankroll(userId: UserId): Promise<number | null> {
  const key = String(userId);
  const hit = bankrollCache.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.balance;
  const [derivCred, binanceCred] = await Promise.all([
    loadDerivCredential(userId),
    loadBinanceCredential(userId),
  ]);
  const found = await fetchBankroll(derivCred, binanceCred);
  bankrollCache.set(key, { at: Date.now(), balance: found?.balance ?? null });
  return found?.balance ?? null;
}

/**
 * Deriv: entrada dividida em 2 contratos multiplicadores (metade mira o TP1,
 * metade o TP2), ambos com stop. limit_order é numérico (valor em moeda):
 * multiplicador dimensionado para o stop consumir ~o stake da metade, e
 * TP/SL convertidos da distância de preço. Se a proposta com limit_order
 * falhar, tenta sem (o monitoramento de 5s protege a posição).
 */
async function executeOnDeriv(
  userId: UserId,
  cred: DerivCredential,
  signal: Signal,
  stake: number,
): Promise<ExecutionOutcome> {
  const symbol = derivSymbol(signal.asset);
  if (!symbol) throw new Error(`${signal.asset} não existe na Deriv`);
  const accountId = await resolveDerivAccount(cred);
  if (!accountId) throw new Error("conta Deriv não resolvida a partir da credencial");

  const stopPct = Math.abs(signal.entry - signal.stop) / signal.entry;
  const multiplier = Math.min(500, Math.max(10, Math.floor(0.99 / Math.max(stopPct, 0.0001))));
  const half = round2(stake / 2);
  const targets = [signal.tp1, signal.tp2];
  const contractIds: string[] = [];
  const details: string[] = [];

  for (let i = 0; i < 2; i++) {
    const tpDistancePct = Math.abs(targets[i] - signal.entry) / signal.entry;
    const takeProfit = round2(half * multiplier * tpDistancePct);
    const stopLoss = Math.min(round2(half * multiplier * stopPct), round2(half * 0.99));
    const baseParams: Row = {
      contractType: signal.direction === "buy" ? "MULTUP" : "MULTDOWN",
      symbol,
      amount: half,
      basis: "stake",
      currency: "USD",
      multiplier,
    };

    let proposal: unknown = null;
    try {
      proposal = await (derivProposal as AnyFn)(cred.pat, cred.appId, accountId, {
        ...baseParams,
        limitOrder: { take_profit: takeProfit, stop_loss: stopLoss },
      });
    } catch (error) {
      await log(userId, signal.asset, "warn",
        `proposta Deriv ${i + 1}/2 com limit_order falhou (${error instanceof Error ? error.message : "erro"}); tentando sem TP/SL embutido — monitoramento protege`);
      proposal = await (derivProposal as AnyFn)(cred.pat, cred.appId, accountId, baseParams);
    }

    const proposalRecord = asRecord(proposal);
    const proposalInner = asRecord(proposalRecord.proposal);
    const proposalId =
      pickString(proposalInner, ["id", "proposal_id"]) ??
      pickString(proposalRecord, ["id", "proposal_id"]);
    const askPrice =
      pickNumber(proposalInner, ["ask_price", "askPrice"]) ??
      pickNumber(proposalRecord, ["ask_price", "askPrice"]) ??
      half;
    if (!proposalId) throw new Error(`proposta Deriv ${i + 1}/2 sem id na resposta`);

    const buyFn = derivBuy as AnyFn;
    const buyResult = await buyFn(cred.pat, cred.appId, accountId, {
      proposalId,
      price: askPrice,
    });
    const buyRecord = asRecord(buyResult);
    const buyInner = asRecord(buyRecord.buy);
    const contractId =
      pickString(buyInner, ["contract_id", "contractId", "id"]) ??
      pickString(buyRecord, ["contract_id", "contractId", "id"]);
    if (!contractId) throw new Error(`compra Deriv ${i + 1}/2 sem contract_id na resposta`);
    contractIds.push(contractId);
    details.push(
      `contrato ${i + 1}/2 ${signal.direction === "buy" ? "MULTUP" : "MULTDOWN"} ${symbol} stake ${half} x${multiplier} TP ${takeProfit} SL ${stopLoss} (alvo ${fmt(targets[i])})`,
    );
  }

  return {
    broker: "deriv",
    entryPrice: signal.entry,
    quantity: null,
    contractIds,
    multiplier,
    detail: details.join("; "),
  };
}

/** Binance: market order com quoteOrderQty = stake (regra definida). */
async function executeOnBinance(
  cred: BinanceCredential,
  signal: Signal,
  stake: number,
): Promise<ExecutionOutcome> {
  const symbol = binanceSymbol(signal.asset);
  const result = await binanceOrder(cred.apiKey, cred.apiSecret, {
    symbol,
    side: signal.direction === "buy" ? "BUY" : "SELL",
    type: "MARKET",
    quoteOrderQty: round2(stake),
  });
  const record = asRecord(result);
  const executedQty = pickNumber(record, ["executedQty", "executed_qty", "quantity"]);
  const quoteQty = pickNumber(record, ["cummulativeQuoteQty", "quoteQty"]);
  const entryPrice =
    executedQty && quoteQty && executedQty > 0 ? quoteQty / executedQty : signal.entry;
  return {
    broker: "binance",
    entryPrice,
    quantity: executedQty,
    contractIds: [],
    multiplier: null,
    detail: `market ${signal.direction === "buy" ? "BUY" : "SELL"} ${symbol} quoteOrderQty ${round2(stake)} USDT${executedQty ? `, quantidade ${executedQty}` : ""}`,
  };
}

/** Claim idempotente: só executa quem inserir o signal_key primeiro. */
async function claimSignal(userId: UserId, signalKey: string): Promise<boolean> {
  // signal_key único global: prefixar o user_id para o sinal de um usuário
  // (ex.: Victor) não bloquear o mesmo sinal de outro (ex.: sócio).
  const rows = await query<Row>(
    "INSERT INTO terminal_auto_executions (user_id, signal_key) VALUES ($1,$2) ON CONFLICT (signal_key) DO NOTHING RETURNING signal_key",
    [userId, `${userId}:${signalKey}`],
  );
  return Array.isArray(rows) && rows.length > 0;
}

async function persistPosition(
  userId: UserId,
  signal: Signal,
  outcome: ExecutionOutcome,
  stake: number,
): Promise<void> {
  await query(
    `INSERT INTO terminal_positions
       (user_id, asset, strategy, broker, direction, entry_price, stop_price,
        tp1_price, tp2_price, stake, quantity, contract_ids, signal_key,
        status, partial_done, breakeven_done, opened_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'open',false,false,now(),now())`,
    [
      userId,
      signal.asset,
      signal.strategy,
      outcome.broker,
      signal.direction,
      outcome.entryPrice,
      signal.stop,
      signal.tp1,
      signal.tp2,
      stake,
      outcome.quantity,
      JSON.stringify(outcome.contractIds),
      signal.signalKey,
    ],
  );
}

async function executeSignal(
  userId: UserId,
  signal: Signal,
  settings: StrategySettingsRow,
): Promise<boolean> {
  const asset = signal.asset;
  const derivCred = asset === "SOL" ? null : await loadDerivCredential(userId);
  const binanceCred = await loadBinanceCredential(userId);

  if (asset === "SOL" && !binanceCred) {
    await log(userId, asset, "warn", "sinal válido, mas SOL só executa na Binance e não há credencial Binance — sem execução");
    return false;
  }
  if (!derivCred && !binanceCred) {
    await log(userId, asset, "warn", "sinal válido, mas nenhuma credencial (Deriv/Binance) encontrada — sem execução");
    return false;
  }

  // Autoconfiguração pela banca (13/12/2026): no automático, o capital é o
  // saldo atual ao vivo da conta selecionada na corretora de execução,
  // recalculado a cada sinal (conexão, troca demo/real, operação fechada).
  // No manual explícito, vale o capital informado. Banca zerada/ausente =
  // aguardando banca: aborta sem inventar valor.
  const executionBroker: "deriv" | "binance" = derivCred ? "deriv" : "binance";
  let capital: number | null;
  let capitalSource: string;
  if (settings.autoConfig) {
    const found = await fetchBankroll(derivCred, binanceCred, executionBroker);
    capital = found?.balance ?? null;
    capitalSource = found
      ? `banca atual da conta selecionada (${found.broker})`
      : "aguardando banca";
    if (capital !== null) bankrollCache.delete(String(userId));
  } else {
    capital = settings.capital;
    capitalSource = "capital manual explícito";
  }
  if (capital === null || capital <= 0) {
    await log(userId, asset, "error",
      settings.autoConfig
        ? "execução abortada: aguardando banca — nenhuma corretora conectada com saldo na conta selecionada"
        : "execução abortada: capital manual não definido (null/zero) nas settings da estratégia");
    return false;
  }

  const recommended = recommendedFromBankroll(capital, settings.riskPct);
  const sizing = stakeForSignal({
    capital,
    riskPct: settings.riskPct,
    entry: signal.entry,
    stop: signal.stop,
    broker: executionBroker,
  });
  if (!sizing) {
    await log(userId, asset, "error",
      `execução abortada: não foi possível dimensionar stake (capital ${fmt(capital)}, entrada ${fmt(signal.entry)}, stop ${fmt(signal.stop)})`);
    return false;
  }
  const stake = sizing.stake;
  if (stake < 1) {
    await log(userId, asset, "error", `execução abortada: stake calculado ${stake} abaixo do mínimo operacional (capital ${fmt(capital)}, risco ${settings.riskPct}%)`);
    return false;
  }
  await log(userId, asset, "info",
    `autoconfiguração (${settings.autoConfig ? "automático" : "manual"}): capital ${fmt(capital)} (${capitalSource}), risco ${recommended.riskPct}% = ${fmt(sizing.riskAmount)}, stop ${(sizing.stopDistancePct * 100).toFixed(2)}%, stake ${stake} via ${executionBroker}, limite de perda diária ${fmt(recommended.dailyLossLimit ?? 0)}`);

  if (!terminalDbAvailable()) {
    await log(userId, asset, "error", "execução abortada: banco indisponível, claim idempotente impossível — não arriscar duplicar ordem");
    return false;
  }
  let claimed = false;
  try {
    claimed = await claimSignal(userId, signal.signalKey);
  } catch (error) {
    await log(userId, asset, "error",
      `execução abortada: claim idempotente falhou (${error instanceof Error ? error.message : "erro"}) — não executar sem garantia anti-duplicação`);
    return false;
  }
  if (!claimed) {
    await log(userId, asset, "info", `sinal já executado antes (signal_key ${signal.signalKey}) — não duplicar`);
    return false;
  }

  await log(userId, asset, "signal",
    `EXECUTANDO AUTOMATICAMENTE (sem confirmação): ${signal.direction.toUpperCase()} ${asset} entrada ~${fmt(signal.entry)} stop ${fmt(signal.stop)} TP1 ${fmt(signal.tp1)} TP2 ${fmt(signal.tp2)} RR ${signal.rr.toFixed(2)} stake ${stake} (capital ${fmt(capital)} x ${settings.riskPct}%) via ${derivCred ? "Deriv" : "Binance"}`);

  try {
    const outcome = derivCred
      ? await executeOnDeriv(userId, derivCred, signal, stake)
      : await executeOnBinance(binanceCred as BinanceCredential, signal, stake);

    try {
      await persistPosition(userId, signal, outcome, stake);
    } catch (error) {
      // A ordem já foi enviada: registrar o erro alto, mas a operação abaixo
      // ainda guarda o rastro; monitoramento em memória segue via logs.
      await log(userId, asset, "error",
        `posição executada mas falhou ao gravar em terminal_positions (${error instanceof Error ? error.message : "erro"}) — verificar manualmente: ${outcome.detail}`);
    }
    try {
      await (recordOperation as AnyFn)({
        userId,
        user_id: userId,
        asset,
        strategy: signal.strategy,
        broker: outcome.broker,
        direction: signal.direction,
        side: signal.direction,
        entry: outcome.entryPrice,
        entryPrice: outcome.entryPrice,
        entry_price: outcome.entryPrice,
        stop: signal.stop,
        stop_price: signal.stop,
        tp1: signal.tp1,
        tp1_price: signal.tp1,
        tp2: signal.tp2,
        tp2_price: signal.tp2,
        stake,
        quantity: outcome.quantity,
        contractIds: outcome.contractIds,
        contract_ids: outcome.contractIds,
        signalKey: signal.signalKey,
        signal_key: signal.signalKey,
        status: "open",
        reason: signal.reason,
      });
    } catch (error) {
      await log(userId, asset, "error",
        `falhou ao registrar operação (${error instanceof Error ? error.message : "erro"}) — posição segue monitorada`);
    }

    await log(userId, asset, "signal", `execução concluída via ${outcome.broker}: ${outcome.detail}`);
    return true;
  } catch (error) {
    // O claim permanece: o mesmo sinal não será reexecutado (anti-duplicação
    // vale também para falha parcial — melhor perder o trade que duplicar).
    await log(userId, asset, "error",
      `execução falhou (${error instanceof Error ? error.message : "erro desconhecido"}); signal_key ${signal.signalKey} permanece reivindicado para não duplicar`);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Análise de um ativo (com logs detalhados e execução automática)
// ---------------------------------------------------------------------------

export async function analyzeAsset(
  userId: UserId,
  assetInput: string,
): Promise<AnalysisResult | null> {
  const asset = normalizeAsset(assetInput);
  if (!asset) {
    await log(userId, String(assetInput), "error", `ativo desconhecido: ${assetInput} (esperado BTC, ETH ou SOL)`);
    return null;
  }
  const strategy = strategyForAsset(asset);
  const now = new Date();

  try {
    if (terminalDbAvailable()) await ensureTerminalTables();
  } catch {
    // segue: análise é possível sem banco; execução é que exige o claim
  }

  let candles: TimeframeCandles;
  try {
    candles = await fetchCandles(asset, now);
  } catch (error) {
    await log(userId, asset, "error",
      `falha ao buscar candles (${error instanceof Error ? error.message : "erro"}) — análise abortada neste ciclo`);
    return null;
  }

  const analysis = analyzeTimeframes({
    h4: candles.h4,
    h1: candles.h1,
    m15: candles.m15,
    m5: candles.m5,
    m1: candles.m1,
    asset,
    now,
  });

  // Logs detalhados, linha a linha.
  const session = isSessionOpen(now);
  const volumeAvailable = [...candles.m5, ...candles.m1].some(
    (c) => Number.isFinite(c.volume) && c.volume > 0,
  );
  await log(userId, asset, "info",
    `${strategy} ${asset}: fonte ${candles.source}; candles fechados 4H=${candles.h4.length} 1H=${candles.h1.length} 15M=${candles.m15.length} 5M=${candles.m5.length} 1M=${candles.m1.length}; preço ${fmt(analysis.price)}`);
  await log(userId, asset, "info", `volume disponível na fonte: ${volumeAvailable ? "SIM" : "NÃO"}`);
  await log(userId, asset, "info",
    `sessão: ${session.open ? `ABERTA (${session.label}, fecha em ${session.minutesToClose} min)` : "FECHADA (fora de 04h–07h, 09h30–12h, 14h–17h Brasília)"}`);
  await log(userId, asset, "info", `viés: ${analysis.bias ?? "neutro"} — ${analysis.summary}`);
  if (analysis.zones.length === 0) {
    await log(userId, asset, "info", "zonas: nenhuma zona relevante mapeada");
  } else {
    for (const zone of analysis.zones) {
      const z = zone as unknown as Row;
      await log(userId, asset, "info",
        `zona: ${String(z.kind)} ${String(z.timeframe)} ${fmt(Number(z.low))}–${fmt(Number(z.high))}${z.source ? ` (${String(z.source)})` : ""}`);
    }
  }
  for (const item of analysis.checklist) {
    await log(userId, asset, "info",
      `checklist [${item.ok ? "SIM" : "NÃO"}] ${item.label} — ${item.detail}`);
  }
  if (analysis.signal) {
    await log(userId, asset, "signal", `SINAL: ${analysis.signal.reason}`);
  } else {
    await log(userId, asset, "info",
      `sem sinal: ${analysis.missingTrigger ?? analysis.verdict}`);
  }

  // Grava a análise (best-effort: schema de análises é do módulo de banco).
  if (terminalDbAvailable()) {
    try {
      await query(
        `INSERT INTO terminal_strategy_analyses
           (user_id, asset, strategy, session_open, price, bias, summary, verdict,
            zones, checklist, signal, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,now())`,
        [
          userId,
          asset,
          strategy,
          analysis.sessionOpen,
          analysis.price,
          analysis.bias,
          analysis.summary,
          analysis.verdict,
          JSON.stringify(analysis.zones),
          JSON.stringify(analysis.checklist),
          analysis.signal ? JSON.stringify(analysis.signal) : null,
        ],
      );
    } catch (error) {
      await log(userId, asset, "warn",
        `não gravou análise em terminal_strategy_analyses (${error instanceof Error ? error.message : "erro"})`);
    }
  }

  if (!analysis.signal) {
    await log(userId, asset, "info", `resultado final: ${analysis.verdict} — nenhuma ordem enviada`);
    return analysis;
  }

  // Guardas de risco do dia antes de qualquer ordem.
  const state = await getStrategyState(userId);
  await log(userId, asset, "info",
    `guardas de risco: operações hoje ${state.opsToday}/${MAX_OPS_PER_DAY}, losses hoje ${state.lossesToday}/${MAX_LOSSES_PER_DAY}, pausa até ${state.pausedUntil ?? "-"}, pode operar: ${state.canTrade ? "SIM" : "NÃO"}`);
  if (!state.canTrade) {
    await log(userId, asset, "warn",
      `sinal válido BLOQUEADO pelas guardas: ${state.reasons.join("; ")}`);
    return analysis;
  }

  const settings = await loadSettings(userId);
  if (!settings) {
    await log(userId, asset, "warn", "sinal válido, mas sem settings da estratégia — sem execução");
    return analysis;
  }

  const executed = await executeSignal(userId, analysis.signal, settings);
  await log(userId, asset, executed ? "signal" : "warn",
    `resultado final: ${executed ? "SINAL EXECUTADO AUTOMATICAMENTE" : "sinal não executado (ver motivo acima)"}`);
  return analysis;
}

// ---------------------------------------------------------------------------
// Monitoramento de posições abertas
// ---------------------------------------------------------------------------

interface ManagedPosition {
  id: string | null;
  userId: UserId;
  asset: AssetCode;
  strategy: string;
  broker: "deriv" | "binance";
  direction: Direction;
  entryPrice: number;
  stopPrice: number;
  tp1Price: number;
  tp2Price: number;
  stake: number;
  quantity: number | null;
  contractIds: string[];
  signalKey: string | null;
  partialDone: boolean;
  breakevenDone: boolean;
}

// Estado em memória que sobrevive a falha de UPDATE no banco: impede fechar
// a mesma posição duas vezes e nunca deixa o stop piorar entre ciclos.
const positionOverrides = new Map<
  string,
  { stopPrice: number; partialDone: boolean; breakevenDone: boolean; closed: boolean }
>();
let positionUpdateErrorLogged = false;

function positionKey(pos: ManagedPosition): string {
  return pos.signalKey ?? pos.id ?? `${pos.userId}|${pos.asset}|${pos.entryPrice}`;
}

function rowToPosition(row: Row): ManagedPosition | null {
  const asset = normalizeAsset(pickString(row, ["asset"]) ?? "");
  const entryPrice = pickNumber(row, ["entry_price", "entryPrice", "entry"]);
  const stopPrice = pickNumber(row, ["stop_price", "stopPrice", "stop"]);
  const tp1Price = pickNumber(row, ["tp1_price", "tp1Price", "tp1"]);
  const tp2Price = pickNumber(row, ["tp2_price", "tp2Price", "tp2"]);
  if (!asset || entryPrice === null || stopPrice === null || tp1Price === null || tp2Price === null) {
    return null;
  }
  let contractIds: string[] = [];
  const rawContracts = row.contract_ids ?? row.contractIds;
  if (Array.isArray(rawContracts)) contractIds = rawContracts.map(String);
  else if (typeof rawContracts === "string" && rawContracts.length > 0) {
    try {
      const parsed: unknown = JSON.parse(rawContracts);
      if (Array.isArray(parsed)) contractIds = parsed.map(String);
    } catch {
      contractIds = [rawContracts];
    }
  }
  const directionRaw = (pickString(row, ["direction", "side"]) ?? "buy").toLowerCase();
  return {
    id: pickString(row, ["id"]),
    userId: (row.user_id ?? row.userId) as UserId,
    asset,
    strategy: pickString(row, ["strategy"]) ?? strategyForAsset(asset),
    broker: (pickString(row, ["broker"]) ?? "binance").toLowerCase() === "deriv" ? "deriv" : "binance",
    direction: directionRaw === "sell" || directionRaw === "short" ? "sell" : "buy",
    entryPrice,
    stopPrice,
    tp1Price,
    tp2Price,
    stake: pickNumber(row, ["stake", "amount"]) ?? 0,
    quantity: pickNumber(row, ["quantity", "qty"]),
    contractIds,
    signalKey: pickString(row, ["signal_key", "signalKey"]),
    partialDone: pickBool(row, ["partial_done", "partialDone"]) ?? false,
    breakevenDone: pickBool(row, ["breakeven_done", "breakevenDone"]) ?? false,
  };
}

async function currentPrice(asset: AssetCode): Promise<number | null> {
  try {
    const ticker = asRecord(await binanceTicker(binanceSymbol(asset)));
    const price = pickNumber(ticker, ["price", "lastPrice", "last_price", "close"]);
    if (price !== null && price > 0) return price;
  } catch {
    // tenta candles
  }
  try {
    const candles = await binanceKlines(binanceSymbol(asset), "1m", 2);
    const lastCandle = candles[candles.length - 1];
    if (lastCandle && lastCandle.close > 0) return lastCandle.close;
  } catch {
    // tenta Deriv
  }
  const symbol = derivSymbol(asset);
  if (symbol) {
    try {
      const candles = await derivPublicCandles(symbol, 60, 2);
      const lastCandle = candles[candles.length - 1];
      if (lastCandle && lastCandle.close > 0) return lastCandle.close;
    } catch {
      // sem preço neste ciclo
    }
  }
  return null;
}

/** PnL estimado do fechamento (para guardas de loss; valor real é da corretora). */
function estimatePnl(pos: ManagedPosition, exitPrice: number, fraction: number): number {
  const dir = pos.direction === "buy" ? 1 : -1;
  const move = dir * (exitPrice - pos.entryPrice);
  if (pos.broker === "binance" && pos.quantity !== null && pos.quantity > 0) {
    return round2(pos.quantity * fraction * move);
  }
  // Deriv multiplicador: stake dimensionado para o stop consumir ~o stake,
  // então PnL ≈ stake fechado x (movimento / distância do stop original).
  const riskDistance = Math.abs(pos.entryPrice - pos.stopPrice);
  if (riskDistance <= 0) return 0;
  return round2(pos.stake * fraction * (move / riskDistance));
}

async function updatePositionRow(
  pos: ManagedPosition,
  fields: {
    status?: string;
    stopPrice?: number;
    partialDone?: boolean;
    breakevenDone?: boolean;
    currentPrice?: number;
    pnl?: number;
    closeReason?: string;
  },
): Promise<void> {
  try {
    await query(
      `UPDATE terminal_positions SET
         status = COALESCE($2, status),
         stop_price = COALESCE($3, stop_price),
         partial_done = COALESCE($4, partial_done),
         breakeven_done = COALESCE($5, breakeven_done),
         current_price = COALESCE($6, current_price),
         pnl = COALESCE($7, pnl),
         close_reason = COALESCE($8, close_reason),
         closed_at = CASE WHEN $2 = 'closed' THEN now() ELSE closed_at END,
         updated_at = now()
       WHERE (signal_key IS NOT NULL AND signal_key = $1) OR id::text = $1`,
      [
        pos.signalKey ?? pos.id,
        fields.status ?? null,
        fields.stopPrice ?? null,
        fields.partialDone ?? null,
        fields.breakevenDone ?? null,
        fields.currentPrice ?? null,
        fields.pnl ?? null,
        fields.closeReason ?? null,
      ],
    );
  } catch (error) {
    if (!positionUpdateErrorLogged) {
      positionUpdateErrorLogged = true;
      await log(pos.userId, pos.asset, "warn",
        `UPDATE em terminal_positions falhando (${error instanceof Error ? error.message : "erro"}); estado em memória mantém a proteção e evita duplicar fechamento`);
    }
  }
}

/** Fecha uma fração da posição na corretora (0.5 = parcial do TP1). */
async function closePositionFraction(
  pos: ManagedPosition,
  fraction: number,
  exitPrice: number,
  reason: string,
): Promise<boolean> {
  try {
    if (pos.broker === "deriv") {
      const cred = await loadDerivCredential(pos.userId);
      if (!cred) throw new Error("credencial Deriv não encontrada para fechar posição");
      const accountId = await resolveDerivAccount(cred);
      if (!accountId) throw new Error("conta Deriv não resolvida para fechar posição");
      // Parcial fecha o 1º contrato (o do TP1); fechamento total fecha os
      // restantes (se a parcial já saiu, só o 2º).
      const remaining = pos.partialDone ? pos.contractIds.slice(1) : pos.contractIds;
      const toClose = fraction < 1 ? remaining.slice(0, 1) : remaining;
      if (toClose.length === 0) throw new Error("sem contract_id para fechar na Deriv");
      const sellFn = derivSell as AnyFn;
      for (const contractId of toClose) {
        await sellFn(cred.pat, cred.appId, accountId, { contractId, price: 0 });
      }
    } else {
      const cred = await loadBinanceCredential(pos.userId);
      if (!cred) throw new Error("credencial Binance não encontrada para fechar posição");
      const symbol = binanceSymbol(pos.asset);
      const closeSide = pos.direction === "buy" ? "SELL" : "BUY";
      if (pos.quantity !== null && pos.quantity > 0) {
        await binanceOrder(cred.apiKey, cred.apiSecret, {
          symbol,
          side: closeSide,
          type: "MARKET",
          quantity: pos.quantity * fraction,
        });
      } else {
        await binanceOrder(cred.apiKey, cred.apiSecret, {
          symbol,
          side: closeSide,
          type: "MARKET",
          quoteOrderQty: round2(pos.stake * fraction),
        });
      }
    }
  } catch (error) {
    await log(pos.userId, pos.asset, "error",
      `falha ao fechar ${fraction < 1 ? "parcial" : "posição"} (${reason}): ${error instanceof Error ? error.message : "erro"} — tentará de novo no próximo ciclo`);
    return false;
  }

  const pnl = estimatePnl(pos, exitPrice, fraction);
  await log(pos.userId, pos.asset, "signal",
    `${fraction < 1 ? "PARCIAL 50%" : "FECHAMENTO"} ${pos.direction.toUpperCase()} ${pos.asset} via ${pos.broker} a ~${fmt(exitPrice)} (${reason}); PnL estimado ${pnl}`);
  try {
    await (recordOperation as AnyFn)({
      userId: pos.userId,
      user_id: pos.userId,
      asset: pos.asset,
      strategy: pos.strategy,
      broker: pos.broker,
      direction: pos.direction,
      entry: pos.entryPrice,
      entry_price: pos.entryPrice,
      exit: exitPrice,
      exit_price: exitPrice,
      stake: pos.stake * fraction,
      pnl,
      profit: pnl,
      signalKey: pos.signalKey,
      signal_key: pos.signalKey,
      status: fraction < 1 ? "partial" : "closed",
      reason,
    });
  } catch {
    // rastro em log já existe; não travar o monitoramento
  }
  return true;
}

async function monitorPosition(
  pos: ManagedPosition,
  price: number,
  session: { open: boolean; minutesToClose: number },
  m5Cache: Map<AssetCode, Candle[]>,
): Promise<void> {
  const key = positionKey(pos);
  const override = positionOverrides.get(key);
  if (override?.closed) return;
  // Stop nunca piora: vale o melhor entre banco e memória.
  if (override) {
    pos.stopPrice =
      pos.direction === "buy"
        ? Math.max(pos.stopPrice, override.stopPrice)
        : Math.min(pos.stopPrice, override.stopPrice);
    pos.partialDone = pos.partialDone || override.partialDone;
    pos.breakevenDone = pos.breakevenDone || override.breakevenDone;
  }
  const remember = (closed = false): void => {
    positionOverrides.set(key, {
      stopPrice: pos.stopPrice,
      partialDone: pos.partialDone,
      breakevenDone: pos.breakevenDone,
      closed,
    });
  };

  const dir = pos.direction === "buy" ? 1 : -1;
  const riskDistance = Math.abs(pos.entryPrice - pos.stopPrice);
  const moved = dir * (price - pos.entryPrice);
  const stopHit = dir * (price - pos.stopPrice) <= 0;
  const tp2Hit = dir * (price - pos.tp2Price) >= 0;
  const tp1Hit = dir * (price - pos.tp1Price) >= 0;
  const sessionEnding =
    !session.open || session.minutesToClose <= CLOSE_BEFORE_SESSION_END_MIN;

  // Fechamento total: stop, TP2 ou fim de sessão (5min antes).
  if (stopHit || tp2Hit || sessionEnding) {
    const reason = stopHit
      ? `stop atingido em ${fmt(pos.stopPrice)}`
      : tp2Hit
        ? `TP2 atingido em ${fmt(pos.tp2Price)}`
        : "fechamento 5min antes do fim da sessão";
    const fraction = pos.partialDone ? 0.5 : 1;
    const closed = await closePositionFraction(pos, fraction, price, reason);
    if (closed) {
      remember(true);
      await updatePositionRow(pos, {
        status: "closed",
        currentPrice: price,
        pnl: estimatePnl(pos, price, fraction) + (pos.partialDone ? estimatePnl(pos, pos.tp1Price, 0.5) : 0),
        closeReason: reason,
      });
    }
    return;
  }

  // Parcial de 50% no TP1 + break-even (TP1 ~1,5R já passou de 1:1).
  if (tp1Hit && !pos.partialDone) {
    const closed = await closePositionFraction(pos, 0.5, price, `TP1 atingido em ${fmt(pos.tp1Price)}`);
    if (closed) {
      pos.partialDone = true;
      pos.breakevenDone = true;
      pos.stopPrice = pos.direction === "buy"
        ? Math.max(pos.stopPrice, pos.entryPrice)
        : Math.min(pos.stopPrice, pos.entryPrice);
      remember();
      await updatePositionRow(pos, {
        partialDone: true,
        breakevenDone: true,
        stopPrice: pos.stopPrice,
        currentPrice: price,
      });
      await log(pos.userId, pos.asset, "info",
        `parcial realizada; stop movido para break-even ${fmt(pos.stopPrice)}`);
    }
    return;
  }

  // Break-even após andar 1:1 a favor.
  if (!pos.breakevenDone && riskDistance > 0 && moved >= riskDistance) {
    pos.breakevenDone = true;
    pos.stopPrice = pos.direction === "buy"
      ? Math.max(pos.stopPrice, pos.entryPrice)
      : Math.min(pos.stopPrice, pos.entryPrice);
    remember();
    await updatePositionRow(pos, {
      breakevenDone: true,
      stopPrice: pos.stopPrice,
      currentPrice: price,
    });
    await log(pos.userId, pos.asset, "info",
      `preço andou 1:1 a favor; stop movido para break-even ${fmt(pos.stopPrice)}`);
  }

  // Trailing atrás dos swings 5M (só depois do break-even, nunca piorando).
  if (pos.breakevenDone) {
    let m5 = m5Cache.get(pos.asset);
    if (!m5) {
      try {
        m5 = closedOnly(await binanceKlines(binanceSymbol(pos.asset), "5m", 60), 5 * 60 * 1000, new Date());
      } catch {
        m5 = [];
      }
      m5Cache.set(pos.asset, m5);
    }
    const swings = swingPoints(m5).filter((s) => s.index < m5.length - 2);
    const buffer = price * 0.0005;
    if (pos.direction === "buy") {
      const lastSwingLow = [...swings].reverse().find((s) => s.kind === "low");
      if (lastSwingLow) {
        const candidate = lastSwingLow.price - buffer;
        if (candidate > pos.stopPrice && candidate < price) {
          pos.stopPrice = candidate;
          remember();
          await updatePositionRow(pos, { stopPrice: pos.stopPrice, currentPrice: price });
          await log(pos.userId, pos.asset, "info",
            `trailing: stop subiu atrás do swing low 5M para ${fmt(pos.stopPrice)}`);
        }
      }
    } else {
      const lastSwingHigh = [...swings].reverse().find((s) => s.kind === "high");
      if (lastSwingHigh) {
        const candidate = lastSwingHigh.price + buffer;
        if (candidate < pos.stopPrice && candidate > price) {
          pos.stopPrice = candidate;
          remember();
          await updatePositionRow(pos, { stopPrice: pos.stopPrice, currentPrice: price });
          await log(pos.userId, pos.asset, "info",
            `trailing: stop desceu atrás do swing high 5M para ${fmt(pos.stopPrice)}`);
        }
      }
    }
  }

  await updatePositionRow(pos, { currentPrice: price });
}

async function monitorOpenPositions(): Promise<void> {
  if (!terminalDbAvailable()) return;
  let rows: Row[];
  try {
    await ensureTerminalTables();
    rows = await query<Row>(
      "SELECT * FROM terminal_positions WHERE status = 'open' ORDER BY opened_at ASC LIMIT 100",
      [],
    );
  } catch {
    return; // sem tabela/banco neste ciclo: tenta no próximo, sem quebrar
  }
  if (!rows || rows.length === 0) return;

  const session = isSessionOpen(new Date());
  const priceCache = new Map<AssetCode, number | null>();
  const m5Cache = new Map<AssetCode, Candle[]>();
  for (const rawRow of rows) {
    try {
      const pos = rowToPosition(asRecord(rawRow));
      if (!pos) continue;
      if (!priceCache.has(pos.asset)) {
        priceCache.set(pos.asset, await currentPrice(pos.asset));
      }
      const price = priceCache.get(pos.asset);
      if (price === null || price === undefined) {
        await log(pos.userId, pos.asset, "warn", "monitoramento sem preço atual neste ciclo — posição mantida");
        continue;
      }
      await monitorPosition(pos, price, session, m5Cache);
    } catch (error) {
      console.error("[terminal] erro monitorando posição:", error instanceof Error ? error.message : error);
    }
  }
}

// ---------------------------------------------------------------------------
// Loops do engine
// ---------------------------------------------------------------------------

let analysisRunning = false;
let monitorRunning = false;
let analysisTimer: ReturnType<typeof setInterval> | null = null;
let monitorTimer: ReturnType<typeof setInterval> | null = null;

async function runAnalysisCycle(): Promise<void> {
  if (analysisRunning) return; // trava anti-sobreposição
  analysisRunning = true;
  try {
    if (!terminalDbAvailable()) return;
    const session = isSessionOpen(new Date());
    if (!session.open) return; // fora de sessão: sem análise, sem trade
    await ensureTerminalTables();
    const rows = await query<Row>(
      "SELECT user_id FROM terminal_strategy_settings WHERE enabled = true",
      [],
    );
    for (const rawRow of rows ?? []) {
      const userId = asRecord(rawRow).user_id as UserId;
      if (userId === undefined || userId === null) continue;
      // Sem nenhuma credencial, não há o que executar: pula o usuário.
      const [derivCred, binanceCred] = await Promise.all([
        loadDerivCredential(userId),
        loadBinanceCredential(userId),
      ]);
      if (!derivCred && !binanceCred) continue;
      for (const asset of ASSETS) {
        try {
          await analyzeAsset(userId, asset);
        } catch (error) {
          console.error(
            `[terminal] erro analisando ${asset}:`,
            error instanceof Error ? error.message : error,
          );
        }
      }
    }
  } catch (error) {
    console.error("[terminal] erro no ciclo de análise:", error instanceof Error ? error.message : error);
  } finally {
    analysisRunning = false;
  }
}

async function runMonitorCycle(): Promise<void> {
  if (monitorRunning) return; // trava anti-sobreposição
  monitorRunning = true;
  try {
    await monitorOpenPositions();
  } catch (error) {
    console.error("[terminal] erro no ciclo de monitoramento:", error instanceof Error ? error.message : error);
  } finally {
    monitorRunning = false;
  }
}

/**
 * Sobe os loops: análise a cada 60s e monitoramento a cada 5s.
 * Sem usuários/credenciais os loops simplesmente não fazem nada.
 * Idempotente: chamar de novo não duplica timers.
 */
export function startTerminalEngine(): { stop: () => void } {
  if (!analysisTimer) {
    analysisTimer = setInterval(() => void runAnalysisCycle(), 60 * 1000);
    analysisTimer.unref?.();
    // 12/12/2026: sem ciclo imediato no boot (processo morria segundos
    // após o ready); primeiro ciclo no tick de 60s.
  }
  if (!monitorTimer) {
    monitorTimer = setInterval(() => void runMonitorCycle(), 5 * 1000);
    monitorTimer.unref?.();
  }
  return { stop: stopTerminalEngine };
}

export function stopTerminalEngine(): void {
  if (analysisTimer) clearInterval(analysisTimer);
  if (monitorTimer) clearInterval(monitorTimer);
  analysisTimer = null;
  monitorTimer = null;
}
