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
// - startTerminalEngine(): tick de análise a cada 60s, mas rodada só a
//   cada 15min, 24h (paridade 16/12/2026). Paridade 17/12/2026 (timeouts
//   recorrentes fora de sessão: 17:58, 18:43, 19:58, 20:13, 20:43): a
//   guarda determinística roda ANTES da análise pesada ("IA") — fora de
//   sessão, com limite diário atingido, em pausa ou sem guardas
//   verificáveis, a análise pesada NÃO é chamada; grava veredito sem
//   sinal com o motivo + resumo determinístico dos candles e loga
//   "IA não chamada: guarda determinística já bloqueia". O "analisar
//   agora" manual força a análise (nunca força trade). Dentro da sessão
//   os ativos rodam em sequência BTC -> ETH -> SOL (sem contenção
//   paralela), payload de candles reduzido/compactado, timeout de 60s
//   por ativo + 1 retry de 45s após jitter, orçamento de rodada
//   ~5min30s respeitado e circuit breaker após falhas consecutivas
//   (veredito determinístico, half-open na rodada seguinte). Em modo
//   espelho analisa e grava, sem executar — a execução continua barrada
//   por getStrategyState (sessão/espelho/risco) e pela trava explícita
//   allowExecution=false no espelho. Watchdog de 1min recupera rodada
//   travada (>6min30s) sem deixar tentativa abandonada executar depois.
//   Monitoramento a cada 5s das posições abertas (parcial 50% no TP1,
//   break-even após 1:1, trailing atrás de swings 5M sem nunca piorar o
//   stop, fechamento no stop/TP2 e 5min antes do fim da sessão). Ordem
//   do ciclo em monitorOrder.ts: transições (parcial/break-even/trailing)
//   antes do fechamento forçado TP2/sessão, no mesmo ciclo.
// - Estratégia de Teste (paridade 17/12/2026, provada no interno 23:31):
//   runTestStrategy(userId) — sinal simples determinístico (fechamento 1M
//   do cryBTCUSD vs MA5, sem IA) na MESMA estrutura (guardas -> claim
//   único no ledger + claim singleton -> 2 operações divididas -> buy ->
//   posição gerenciada -> monitor parcial/break-even/trailing + tempo
//   4min). DEMO apenas (conta demo da credencial, nunca a real nem a
//   selecionada se for real), stake fixo USD 4 (2x USD 2, x100), guarda
//   de sessão desviada só nesta prova rotulada, toggle próprio
//   (setTestStrategyEnabled). Ver testStrategy.ts.
// - Cópia de teste — sessões alternáveis (18/12/2026): cópia fiel de Bit
//   Action BTC/ETH e Sola Action SOL (mesma análise/checklist/estrutura),
//   aba própria, modo de sessão alternável (normal 04-07/09:30-12/14-17
//   BRT, janela de teste operável agora ~1min, sempre operável só na
//   cópia), DEMO apenas em várias camadas, teto duro de stake USD 4,
//   interruptor próprio (default desligada). SOL na cópia é só análise
//   (não existe na Deriv; Binance não é usada p/ nunca tocar conta real).
//   Originais intactas. Ver copyTest.ts.
// - Override temporário de sessão da Bit Action ORIGINAL (18/12/2026,
//   paridade com o interno v38): janela de teste persistida/logada
//   (default 15min, 5–30min, activate/restore/get) em que BTC/ETH tratam
//   a sessão como aberta fora do padrão 04-07/09:30-12/14-17 BRT (padrão
//   nunca editado; auto-restaura ao expirar, logado). Enquanto ativo:
//   SOMENTE DEMO DOT93175186 (real recusada mesmo se selecionada), teto
//   rígido USD 4 (2x USD 2), sem Binance; checklist/guards/claim/monitor
//   idênticos. Veredito capturado no início da perna (expirar no meio da
//   análise não mata nem des-teta a rodada) + trava final na execução
//   (ativar no meio também teta). SOL/Sola, cópia e teste intocados.
//   Ver sessionOverride.ts.
// - Análise robusta (18/12/2026, IA interna estourou 12x em sessão):
//   timeout 45s + retry 30s com jitter, breaker POR SÍMBOLO, orçamento
//   justo por tarefa, cache curto de candles entre original/cópia/retry,
//   payload compacto medido e fallback determinístico gravado por ativo
//   quando a análise pesada falha de vez (sem sinal, sem ordem).
// - getAutomationHealth(userId): estado das rodadas/monitor/risco e
//   últimos vereditos gravados, para diagnóstico sem ler log.
// - getStrategyState(userId): guardas de risco do dia (máx. 5 operações,
//   pausa de 1h após 2 losses seguidos, para o dia após 3 losses).
//
// - Canal instantâneo + parcial confirmada (19/12/2026, furos da posição
//   #7 da cópia): canal autenticado persistente pré-aquecido nos ciclos
//   do engine (análise/monitor, só com a Aura acordada — hibernação
//   intocada), abertura proposal+buy como unidade serializada com
//   timings logados (medido na demo: 265-340ms com canal pronto contra
//   40-65s pela tarefa de reserva do interno); após o fill, entrySpot
//   real lido do contrato e TP/SL recalculados dele (contract_update)
//   p/ liquidar nos preços absolutos do sinal; parcial só conta com
//   liquidação confirmada (statement/contrato vendido/venda com
//   sold_for) — preço no alvo sozinho nunca marca partial_done.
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
  derivContractDetail,
  derivContractUpdate,
  derivListAccounts,
  derivProposalAndBuy,
  derivPublicCandles,
  derivSell,
  derivStatement,
  getDerivChannelState,
  prepareDerivChannel,
} from "./deriv.js";
import {
  limitOrderOffsetUsd,
  partialLiquidationConfirmed,
  recalculateLimitOrderFromEntrySpot,
} from "./partialEntry.js";
import {
  CHANNEL_WARM_TICK_MS,
  RISK_GUARD_EXCLUDE_PROOF_SQL,
  shouldWarmChannel,
} from "./instantOpening.js";
import {
  binanceKlines,
  binanceOrder,
  binanceTicker,
} from "./binance.js";
import {
  clampRiskPct,
  recommendedFromBankroll,
  stakeForSignal,
} from "./autoConfig.js";
import { isMirrorMode } from "./sync.js";
import { isMasterKeyConfigured } from "./crypto.js";
import {
  ANALYSIS_RETRY_TIMEOUT_MS,
  ANALYSIS_ROUND_BUDGET_MS,
  ANALYSIS_TIMEOUT_MS,
  FULL_CANDLE_LIMITS,
  LIGHT_CANDLE_LIMITS,
  PerSymbolCircuitBreaker,
  allocateTaskDeadlineMs,
  buildFallbackVerdict,
  buildGuardVerdict,
  compactCandle,
  compactPayloadBytes,
  deterministicBlockReasons,
  retryJitterMs,
  summarizeCandles,
  type CandleLimits,
} from "./analysisGuard.js";
import {
  COPY_TEST_NAME,
  COPY_TEST_STAKE_CAP_USD,
  COPY_TEST_WINDOW_MS,
  clampCopyStake,
  copyAssetTradability,
  copyGuardReasons,
  copyModeFromKey,
  copySessionModeLabel,
  copySignalKey,
  copyStrategyName,
  evaluateCopySession,
  isCopySessionMode,
  isCopyTestPosition,
  type CopySessionMode,
  type CopySessionState,
} from "./copyTest.js";
import { planMonitorActions } from "./monitorOrder.js";
import {
  saoPauloDayStartMs,
  summarizeGuardOperations,
  type GuardPositionRow,
} from "./guardCounting.js";
import {
  ORIGINAL_OVERRIDE_ACCOUNT_ID,
  ORIGINAL_OVERRIDE_NAME,
  ORIGINAL_OVERRIDE_STAKE_CAP_USD,
  ORIGINAL_OVERRIDE_STANDARD_LABEL,
  brasiliaClockLabel,
  clampOverrideStake,
  evaluateOriginalSession,
  isOriginalOverridePosition,
  isOverrideActiveAt,
  isOverrideAsset,
  normalizeOverrideDurationMinutes,
  originalOverrideContext,
  originalOverrideGuardReasons,
  originalOverrideSessionEndFromKey,
  originalOverrideSignalKey,
  originalOverrideView,
  sessionFromOverrideContext,
  type OriginalOverrideContext,
  type OriginalOverrideSession,
  type OriginalOverrideState,
  type OriginalOverrideView,
} from "./sessionOverride.js";
import {
  TEST_STRATEGY_CLAIM_STALE_MS,
  TEST_STRATEGY_HALF_STAKE,
  TEST_STRATEGY_MAX_HOLD_MS,
  TEST_STRATEGY_MULTIPLIER,
  TEST_STRATEGY_NAME,
  TEST_STRATEGY_STAKE_TOTAL,
  TEST_STRATEGY_SYMBOL,
  buildTestSignal,
  isDemoAccountId,
  isTestStrategyPosition,
  pickDemoAccount,
  testTimeCloseDue,
} from "./testStrategy.js";
import {
  cachedCurrentBankroll,
  currentBankroll,
  invalidateBankroll,
} from "./bankroll.js";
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

// Paridade 16/12/2026 — cadência da análise 24h. Timeouts/orçamento da
// análise pesada vivem em analysisGuard.ts (paridade 17/12/2026: 60s +
// retry de 45s com jitter, ativos sequenciais, circuit breaker).
const ANALYSIS_TICK_MS = 60 * 1000;
const ANALYSIS_ROUND_INTERVAL_MS = 15 * 60 * 1000;
const ANALYSIS_STUCK_MS = 6 * 60 * 1000 + 30 * 1000;
const WATCHDOG_TICK_MS = 60 * 1000;
const MONITOR_TICK_MS = 5 * 1000;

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
    // Teto de 3s na escrita do log (18/12/2026): banco lento não pode
    // comer o timeout da análise (eram ~15 inserts sequenciais por
    // ativo). A escrita abandonada pode concluir depois; o console já
    // tem a linha na hora.
    await Promise.race([
      (logStrategy as AnyFn)(userId, asset, level, message),
      new Promise((resolve) => {
        const timer = setTimeout(resolve, 3000);
        timer.unref?.();
      }),
    ]);
  } catch {
    // Log no banco é best-effort; nunca derrubar o engine por causa dele.
  }
}

// ---------------------------------------------------------------------------
// Credenciais (objeto já descriptografado vindo de getCredential)
// ---------------------------------------------------------------------------

interface DerivCredential {
  pat: string;
  /** null = login OAuth (sem header Deriv-App-ID). */
  appId: string | null;
  authType: "pat" | "oauth";
  /** Login OAuth vencido: execução barra com erro claro, nunca em silêncio. */
  needsReconnect: boolean;
  accountId: string | null;
  wantsDemo: boolean | null;
  /** Contas da credencial (id/tipo) — a Estratégia de Teste escolhe a DEMO daqui. */
  accounts: Array<{ id: string; type: string; balance: number | null }>;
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
    // Login OAuth ("Entrar com a Deriv"): accessToken é o Bearer e o
    // header Deriv-App-ID é omitido (appId null). PAT segue como antes.
    const isOAuth =
      pickString(cred, ["authType"]) === "oauth" ||
      (!pickString(cred, ["pat"]) && Boolean(pickString(cred, ["accessToken"])));
    const pat = isOAuth
      ? pickString(cred, ["accessToken"])
      : pickString(cred, ["pat", "apiToken", "api_token", "token", "apiKey", "api_key"]);
    if (!pat) return null;
    const expiresAt = pickString(cred, ["expiresAt"]);
    const needsReconnect =
      isOAuth &&
      expiresAt !== null &&
      Number.isFinite(Date.parse(expiresAt)) &&
      Date.parse(expiresAt) <= Date.now();
    const appId = isOAuth
      ? null
      : pickString(cred, ["appId", "app_id"]) ??
        (pickNumber(cred, ["appId", "app_id"]) !== null
          ? String(pickNumber(cred, ["appId", "app_id"]))
          : null) ??
        process.env.DERIV_APP_ID ??
        "1089";
    const accountId = pickString(cred, ["accountId", "account_id", "loginid", "loginId"]) ?? pickString(asRecord(raw), ["selectedAccountId"]);
    const demoFlag = pickBool(cred, ["demo", "isDemo", "is_demo", "testnet"]);
    const accountType = pickString(cred, ["accountType", "account_type", "environment"]);
    const wantsDemo =
      demoFlag ??
      (accountType ? /demo|virtual|test/i.test(accountType) : null);
    const accounts = Array.isArray(cred.accounts)
      ? (cred.accounts as Row[])
          .map((a) => ({
            id: pickString(asRecord(a), ["id", "account_id", "loginid"]) ?? "",
            type: pickString(asRecord(a), ["type", "account_type"]) ?? "",
            balance: pickNumber(asRecord(a), ["balance"]),
          }))
          .filter((a) => a.id.length > 0)
      : [];
    return {
      pat,
      appId,
      authType: isOAuth ? "oauth" : "pat",
      needsReconnect,
      accountId,
      wantsDemo,
      accounts,
    };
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
// Canal instantâneo pré-aquecido (19/12/2026)
// ---------------------------------------------------------------------------
// O socket autenticado persistente (deriv.ts) só fica pronto se alguém o
// preparar ANTES do sinal validar; sem isso a primeira abertura paga
// OTP+handshake e, no interno com terminal fechado, caía na tarefa de
// reserva de 40-65s. Monitor dedicado de 1min (CHANNEL_WARM_TICK_MS,
// paridade 20/12/2026) pré-aquece o canal da conta selecionada (e da
// DEMO, p/ cópia/teste/override) de todo usuário com automação/cópia/
// teste ligado ou posição aberta — antes era só no início da rodada de
// análise de 15min e canal caído entre rodadas voltava frio. Só com a
// Aura ACORDADA: hibernando o ciclo retorna sem tocar rede/banco de
// corretora e nada aqui acorda a plataforma. Tentativas com throttle de
// 60s/conta e só quando o canal não está pronto.
const channelWarmAttempts = new Map<string, number>();
async function warmDerivChannelForUser(userId: UserId): Promise<void> {
  try {
    const cred = await loadDerivCredential(userId);
    if (!cred || cred.needsReconnect) return;
    const accountIds = new Set<string>();
    const selected = await resolveDerivAccount(cred);
    if (selected) accountIds.add(selected);
    for (const acc of cred.accounts) {
      if (isDemoAccountId(acc.id)) accountIds.add(acc.id);
    }
    for (const accountId of accountIds) {
      if (
        !shouldWarmChannel({
          ready: getDerivChannelState(accountId).ready,
          hibernating: false, // quem chama já barrou hibernação
          lastAttemptMs: channelWarmAttempts.get(accountId) ?? 0,
          nowMs: Date.now(),
        })
      )
        continue;
      channelWarmAttempts.set(accountId, Date.now());
      const state = await prepareDerivChannel(cred.pat, cred.appId, accountId);
      if (!state.ready && state.lastError) {
        console.error(
          `[terminal] canal Deriv ${accountId} não pré-aqueceu: ${state.lastError}`,
        );
      }
    }
  } catch {
    // Pré-aquecimento é best-effort; a abertura reprepara e loga o erro real.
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

// ---------------------------------------------------------------------------
// Override temporário de sessão da Bit Action ORIGINAL (18/12/2026):
// janela persistida/logada (default 15min) fora do padrão do sócio, DEMO
// DOT93175186 + teto USD 4 enquanto ativa, auto-restaura ao expirar.
// ---------------------------------------------------------------------------

export interface OriginalSessionOverrideStatus extends OriginalOverrideView {
  /** A conta DEMO exigida está na credencial Deriv do usuário? */
  accountAvailable: boolean;
  /** Automação original ligada? (override não desvia este interruptor) */
  automationEnabled: boolean;
  /** Espelho ligado = Aura só analisa, quem executa é o interno. */
  mirrorMode: boolean;
}

async function writeOriginalOverrideState(
  userId: UserId,
  state: OriginalOverrideState,
): Promise<void> {
  await ensureTerminalTables();
  await query(
    `INSERT INTO terminal_original_session_override
       (user_id, active, started_at, ends_at, updated_at)
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (user_id) DO UPDATE SET
       active = EXCLUDED.active,
       started_at = EXCLUDED.started_at,
       ends_at = EXCLUDED.ends_at,
       updated_at = now()`,
    [userId, state.active, state.startedAt, state.endsAt],
  );
}

/**
 * Lê o override persistido. Expirado = auto-restaura para o padrão na
 * hora, persistido e LOGADO uma única vez (o UPDATE condicional garante
 * que leituras concorrentes não duplicam o log nem estendem a janela).
 * Banco fora/ilegível lê como padrão — nunca abre sessão por dúvida.
 */
async function readOriginalOverrideState(
  userId: UserId,
): Promise<OriginalOverrideState> {
  const inactive: OriginalOverrideState = {
    active: false, startedAt: null, endsAt: null, updatedAt: null,
  };
  if (!terminalDbAvailable()) return inactive;
  try {
    await ensureTerminalTables();
    const rows = await query<Row>(
      "SELECT active, started_at, ends_at, updated_at FROM terminal_original_session_override WHERE user_id = $1 LIMIT 1",
      [userId],
    );
    if (!rows || rows.length === 0) return inactive;
    const row = asRecord(rows[0]);
    const state: OriginalOverrideState = {
      active: pickBool(row, ["active"]) ?? false,
      startedAt: dateValueToIso(row.started_at),
      endsAt: dateValueToIso(row.ends_at),
      updatedAt: dateValueToIso(row.updated_at),
    };
    if (state.active && !isOverrideActiveAt(state)) {
      const restored = await query<Row>(
        `UPDATE terminal_original_session_override
            SET active = false, started_at = NULL, ends_at = NULL, updated_at = now()
          WHERE user_id = $1 AND active = true
            AND (ends_at IS NULL OR ends_at <= now())
          RETURNING user_id`,
        [userId],
      );
      if (Array.isArray(restored) && restored.length > 0) {
        await log(userId, "BTC", "info",
          `${ORIGINAL_OVERRIDE_NAME} expirou às ${state.endsAt ? brasiliaClockLabel(new Date(state.endsAt)) : brasiliaClockLabel(new Date())} (Brasília) — sessão RESTAURADA automaticamente para o padrão do sócio (${ORIGINAL_OVERRIDE_STANDARD_LABEL}). Conta e sizing normais voltam a valer; posição aberta sob o override, se houver, segue gerenciada e fechada pelo monitor.`);
      }
      return { ...inactive, updatedAt: new Date().toISOString() };
    }
    return state;
  } catch {
    return inactive;
  }
}

/** A DEMO exigida está utilizável nesta credencial? (tipo demo + id exato) */
function overrideAccountAvailable(cred: DerivCredential | null): boolean {
  if (!cred) return false;
  if (
    cred.accounts.some(
      (a) =>
        a.id === ORIGINAL_OVERRIDE_ACCOUNT_ID &&
        String(a.type ?? "").toLowerCase() === "demo",
    )
  ) {
    return true;
  }
  // Credencial antiga sem lista de contas: só aceita se a conta gravada
  // for exatamente a DEMO exigida (prefixo demo conferido na execução).
  return cred.accounts.length === 0 && cred.accountId === ORIGINAL_OVERRIDE_ACCOUNT_ID;
}

export async function getOriginalSessionOverride(
  userId: UserId,
): Promise<OriginalSessionOverrideStatus> {
  const state = await readOriginalOverrideState(userId);
  const [cred, settings, mirrorMode] = await Promise.all([
    loadDerivCredential(userId).catch(() => null),
    loadSettings(userId).catch(() => null),
    isMirrorMode(Number(userId)).catch(() => false),
  ]);
  return {
    ...originalOverrideView(state),
    accountAvailable: overrideAccountAvailable(cred),
    automationEnabled: settings?.enabled ?? false,
    mirrorMode,
  };
}

/** Ativa a janela de teste AGORA (default 15min, 5–30), persistida+logada. */
export async function activateOriginalSessionOverride(
  userId: UserId,
  durationMinutes?: number,
): Promise<OriginalSessionOverrideStatus> {
  const minutes = normalizeOverrideDurationMinutes(durationMinutes);
  const now = new Date();
  const state: OriginalOverrideState = {
    active: true,
    startedAt: now.toISOString(),
    endsAt: new Date(now.getTime() + minutes * 60_000).toISOString(),
    updatedAt: now.toISOString(),
  };
  await writeOriginalOverrideState(userId, state);
  await log(userId, "BTC", "warn",
    `${ORIGINAL_OVERRIDE_NAME} ATIVADO às ${brasiliaClockLabel(now)} (Brasília) — janela de teste aberta IMEDIATAMENTE por ${minutes} min, até às ${brasiliaClockLabel(new Date(state.endsAt as string))}, tempo de uma rodada inteira BTC+ETH até a execução/gestão. Durante o override: SOMENTE conta DEMO (${ORIGINAL_OVERRIDE_ACCOUNT_ID}), teto rígido USD ${ORIGINAL_OVERRIDE_STAKE_CAP_USD.toFixed(2)} (2×USD ${(ORIGINAL_OVERRIDE_STAKE_CAP_USD / 2).toFixed(2)}), conta real recusada mesmo se selecionada, sem Binance; checklist 7/7, guardas, claim único e monitor idênticos. O padrão do sócio (${ORIGINAL_OVERRIDE_STANDARD_LABEL}) NÃO foi alterado e volta sozinho ao expirar — ou restaure na hora. Cópia de teste, Estratégia de Teste e Sola Action intocadas. Rode a análise BTC/ETH dentro da janela para testar a original ponta a ponta.`);
  return getOriginalSessionOverride(userId);
}

/** Restaura o padrão do sócio na hora (seguro chamar já inativo). */
export async function restoreOriginalSessionOverride(
  userId: UserId,
): Promise<OriginalSessionOverrideStatus> {
  const current = await readOriginalOverrideState(userId);
  const now = new Date();
  await writeOriginalOverrideState(userId, {
    active: false, startedAt: null, endsAt: null, updatedAt: now.toISOString(),
  });
  await log(userId, "BTC", "info",
    current.active
      ? `${ORIGINAL_OVERRIDE_NAME} RESTAURADO manualmente às ${brasiliaClockLabel(now)} (Brasília), antes do fim previsto (${current.endsAt ? brasiliaClockLabel(new Date(current.endsAt)) : "—"}) — sessão de volta ao padrão do sócio (${ORIGINAL_OVERRIDE_STANDARD_LABEL}), conta e sizing normais voltam a valer. Posição aberta sob o override, se houver, segue gerenciada e fechada pelo monitor.`
      : `Restauração do override temporário da Bit Action ORIGINAL solicitada às ${brasiliaClockLabel(now)} (Brasília) — ele já estava inativo; a sessão já estava no padrão do sócio (${ORIGINAL_OVERRIDE_STANDARD_LABEL}). Nada foi alterado.`);
  return getOriginalSessionOverride(userId);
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
  /** Modo espelho: interno é a fonte; Aura pública não executa. */
  mirrorMode: boolean;
  /** false = guardas do dia não verificáveis; execução/análise pesada barradas. */
  guardsVerified: boolean;
}

const SP_DAY_START =
  "(date_trunc('day', now() AT TIME ZONE 'America/Sao_Paulo') AT TIME ZONE 'America/Sao_Paulo')";

export async function getStrategyState(
  userId: UserId,
  options?: {
    testStrategy?: boolean;
    /** Cópia de teste: sessão avaliada pelo modo alternável da cópia. */
    copyTestSession?: CopySessionState;
    /**
     * Bit Action original sob override temporário: sessão efetiva
     * (padrão OU janela de teste) SÓ p/ BTC/ETH — quem chama p/ SOL
     * nunca passa isto, então a Sola segue no padrão.
     */
    originalOverrideSession?: OriginalOverrideSession;
  },
): Promise<StrategyState> {
  // Estratégia de Teste: só a guarda de sessão é desviada (prova rotulada
  // na DEMO) e o toggle próprio substitui o da automação; stake fixo não
  // depende de banca/capital. Risco do dia, pausa, limites, espelho e
  // guardas não verificáveis continuam barrando exatamente igual.
  // Cópia de teste: a sessão é a do modo alternável (normal/janela de
  // teste/sempre operável, só na cópia DEMO) e o interruptor próprio
  // substitui o da automação; stake com teto não depende de banca.
  // Risco do dia, pausa, limites, espelho e guardas não verificáveis
  // continuam barrando exatamente igual nas duas.
  const testStrategy = options?.testStrategy === true;
  const copyTest = options?.copyTestSession !== undefined;
  const originalOverride =
    options?.originalOverrideSession?.overrideActive === true;
  const session =
    options?.copyTestSession ??
    options?.originalOverrideSession ??
    isSessionOpen(new Date());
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
      mirrorMode: false,
      guardsVerified: false,
    };
  }

  try {
    await ensureTerminalTables();
    // Contagem POR OPERAÇÃO, nunca por perna/contrato (paridade
    // 22/12/2026): operação Bit Action/cópia abre 2 contratos; o
    // fechamento líquido negativo das 2 pernas é UM loss p/ a pausa
    // de 1h (2 seguidos) e p/ o limite do dia (3 = para o dia).
    // Linhas do dia + recentes (p/ a sequência) são agrupadas por
    // signal_key em guardCounting.ts; duplicatas entre as consultas
    // são ignoradas pelo id. Prova excluída como antes.
    const guardColumns =
      "id, signal_key, status, pnl, opened_at, closed_at";
    const todayRows = await query<Row>(
      `SELECT ${guardColumns} FROM terminal_positions
        WHERE user_id = $1
          AND (opened_at >= ${SP_DAY_START} OR closed_at >= ${SP_DAY_START})
          AND ${RISK_GUARD_EXCLUDE_PROOF_SQL}`,
      [userId],
    );
    const recentRows = await query<Row>(
      `SELECT ${guardColumns} FROM terminal_positions
        WHERE user_id = $1 AND ${RISK_GUARD_EXCLUDE_PROOF_SQL}
        ORDER BY COALESCE(closed_at, opened_at) DESC LIMIT 200`,
      [userId],
    );
    const guardRows: GuardPositionRow[] = [
      ...(todayRows ?? []),
      ...(recentRows ?? []),
    ].map((rawRow) => {
      const row = asRecord(rawRow);
      return {
        id: (row.id as string | number | null) ?? null,
        signalKey: pickString(row, ["signal_key"]),
        status: pickString(row, ["status"]),
        pnl: pickNumber(row, ["pnl"]),
        openedAt: (row.opened_at as Date | string | null) ?? null,
        closedAt: (row.closed_at as Date | string | null) ?? null,
      };
    });
    const guardSummary = summarizeGuardOperations(
      guardRows,
      saoPauloDayStartMs(),
    );
    opsToday = guardSummary.opsToday;
    lossesToday = guardSummary.lossesToday;
    pnlToday = guardSummary.pnlToday;
    const consecutiveLosses = guardSummary.consecutiveLosses;
    const lastLossAt = guardSummary.lastLossAt;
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

  const mirrorMode = await isMirrorMode(Number(userId));
  if (mirrorMode) {
    reasons.push("modo espelho ligado — quem executa é o ambiente interno (fonte única); Aura pública só espelha");
  }

  const settings = await loadSettings(userId);
  if (!settings && !testStrategy && !copyTest) reasons.push("sem settings da estratégia (terminal_strategy_settings) para o usuário");
  else if (settings && !settings.enabled && !testStrategy && !copyTest) reasons.push("automação desativada — ative nas configurações da estratégia");

  // Banca atual + limite de perda diária recomendado (3% da banca).
  // No manual, a base é o capital explícito; no automático, o saldo ao vivo
  // da conta selecionada (cache curto p/ não martelar a corretora).
  let bankroll: number | null = null;
  let dailyLossLimit: number | null = null;
  if (settings) {
    // Fonte única (bankroll.ts): mesma banca de settings/metas.
    bankroll = settings.autoConfig
      ? (await cachedCurrentBankroll(Number(userId)))?.balance ?? null
      : settings.capital;
    const recommended = recommendedFromBankroll(bankroll, settings.riskPct);
    dailyLossLimit = recommended.dailyLossLimit;
    if (!testStrategy && !copyTest && !originalOverride && settings.autoConfig && recommended.status === "aguardando-banca") {
      reasons.push("aguardando banca: conecte uma corretora com saldo na conta selecionada para a autoconfiguração dimensionar");
    }
    if (dailyLossLimit !== null && pnlToday <= -dailyLossLimit) {
      reasons.push(
        `limite de perda diária atingido (${fmt(pnlToday)} de ${fmt(-dailyLossLimit)} = 3% da banca) — para o dia, sem martingale`,
      );
    }
  }

  if (!session.open && !testStrategy) {
    reasons.push(
      copyTest
        ? `sessão da cópia fechada (${session.label})`
        : "fora das sessões de Brasília (04h–07h, 09h30–12h, 14h–17h)",
    );
  }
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
    mirrorMode,
    guardsVerified,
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

// Cache curto de candles (18/12/2026): original, cópia e retry da mesma
// rodada reusam o mesmo payload compacto em vez de buscar 2-3x na rede —
// menos contenção/timeout, mesma vela fechada para as duas estratégias.
// TTL curto (30s) para o preço de referência não envelhecer.
const candleCache = new Map<string, { atMs: number; value: TimeframeCandles }>();
const CANDLE_CACHE_TTL_MS = 30_000;

async function fetchCandles(
  asset: AssetCode,
  now: Date,
  limits: CandleLimits = FULL_CANDLE_LIMITS,
): Promise<TimeframeCandles> {
  const cacheKey = `${asset}|${limits.h4},${limits.h1},${limits.m15},${limits.m5},${limits.m1}`;
  const cached = candleCache.get(cacheKey);
  if (cached && now.getTime() - cached.atMs <= CANDLE_CACHE_TTL_MS) {
    return cached.value;
  }
  const fresh = await fetchCandlesUncached(asset, now, limits);
  // Só cacheia payload utilizável (algum timeframe com velas); falha de
  // rede não fica grudada no cache envenenando o retry.
  if (fresh.h4.length + fresh.h1.length + fresh.m15.length + fresh.m5.length > 0) {
    candleCache.set(cacheKey, { atMs: now.getTime(), value: fresh });
  }
  return fresh;
}

async function fetchCandlesUncached(
  asset: AssetCode,
  now: Date,
  limits: CandleLimits = FULL_CANDLE_LIMITS,
): Promise<TimeframeCandles> {
  const symbol = binanceSymbol(asset);
  const result: Record<string, Candle[]> = {};
  let binanceOk = true;
  // Payload reduzido (17/12/2026): menos candles por timeframe e números
  // arredondados — a estratégia lê no máximo EMA50/janela de 50/volume
  // de 20, então nenhuma regra muda. Timeframe com limite 0 (resumo
  // determinístico) nem é buscado.
  const wanted = TIMEFRAMES.filter((tf) => limits[tf.key] > 0);
  for (const tf of TIMEFRAMES) result[tf.key] = [];

  const settled = await Promise.allSettled(
    wanted.map((tf) => binanceKlines(symbol, tf.binance, limits[tf.key])),
  );
  settled.forEach((entry, index) => {
    const tf = wanted[index];
    const minCandles = Math.min(30, limits[tf.key]);
    if (entry.status === "fulfilled" && Array.isArray(entry.value) && entry.value.length >= minCandles) {
      result[tf.key] = closedOnly(entry.value, tf.ms, now).map(compactCandle);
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
    wanted.map((tf) => derivPublicCandles(derivSym, tf.derivGranularity, limits[tf.key])),
  );
  derivSettled.forEach((entry, index) => {
    const tf = wanted[index];
    if (entry.status === "fulfilled" && Array.isArray(entry.value) && entry.value.length > 0) {
      // Prefere Binance onde ela respondeu (tem volume); Deriv cobre o resto.
      if (result[tf.key].length < Math.min(30, limits[tf.key])) {
        result[tf.key] = closedOnly(entry.value, tf.ms, now).map(compactCandle);
      }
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
  /** Conta onde a ordem saiu (a prova DEMO grava e só fecha nela). */
  accountId: string | null;
}

/** Erro de execução com contratos já abertos (compra dividida parcial). */
interface PartialExecutionError extends Error {
  contractIds?: string[];
  accountId?: string | null;
  multiplier?: number | null;
}


/**
 * Pós-fill (19/12/2026): lê o entrySpot REAL do contrato e recalcula os
 * valores do limit_order (TP no alvo absoluto, SL no stop absoluto) a
 * partir dele, calibrando o offset comissão/spread do limit_order
 * vigente, e aplica via contract_update no canal persistente. Sem isso o
 * TP calculado da entrada teórica exigia spot acima do alvo 1 e a
 * parcial só liquidava muito depois (posição #7). Falha aqui NÃO desfaz
 * a compra: loga e o monitor reconcilia no próximo ciclo.
 */
async function reconcileContractToEntrySpot(args: {
  userId: UserId;
  cred: DerivCredential;
  accountId: string;
  contractId: string;
  asset: AssetCode;
  direction: Direction;
  halfStake: number;
  multiplier: number;
  targetPrice: number;
  stopPrice: number;
  theoreticalEntry: number;
}): Promise<number | null> {
  try {
    let detail: Row = {};
    let entrySpot: number | null = null;
    // entry_spot pode vir null no primeiro detalhe logo após o buy
    // (medido na demo 19/12/2026); relê poucas vezes em ~1s.
    for (let attempt = 0; attempt < 5 && entrySpot === null; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 250));
      detail = asRecord(
        await (derivContractDetail as AnyFn)(
          args.cred.pat, args.cred.appId, args.accountId, args.contractId,
        ),
      );
      entrySpot = pickNumber(detail, ["entry_spot", "entrySpot", "entry_tick"]);
    }
    if (entrySpot === null || entrySpot <= 0) {
      await log(args.userId, args.asset, "warn",
        `contrato #${args.contractId}: entrySpot ainda indisponível pós-fill — TP/SL seguem os da entrada teórica ${fmt(args.theoreticalEntry)} até o monitor reconciliar`);
      return null;
    }
    const limitOrder = asRecord(detail.limit_order);
    const leg = (key: string) => {
      const raw = asRecord(limitOrder[key]);
      return {
        value: pickNumber(raw, ["value"]),
        orderAmount: pickNumber(raw, ["order_amount", "orderAmount"]),
      };
    };
    const offset =
      limitOrderOffsetUsd({
        stake: args.halfStake,
        multiplier: args.multiplier,
        entrySpot,
        takeProfit: leg("take_profit"),
        stopLoss: leg("stop_loss"),
      }) ?? pickNumber(detail, ["commission"]);
    const recalc = recalculateLimitOrderFromEntrySpot({
      direction: args.direction,
      stake: args.halfStake,
      multiplier: args.multiplier,
      entrySpot,
      targetPrice: args.targetPrice,
      stopPrice: args.stopPrice,
      offsetUsd: offset,
    });
    await (derivContractUpdate as AnyFn)(args.cred.pat, args.cred.appId, args.accountId, {
      contractId: args.contractId,
      takeProfitAmount: recalc.takeProfitAmount,
      stopLossAmount: recalc.stopLossAmount,
    });
    await log(args.userId, args.asset, "info",
      `contrato #${args.contractId}: fill real entrySpot ${fmt(entrySpot)} (teórica ${fmt(args.theoreticalEntry)}, deslocamento ${fmt(entrySpot - args.theoreticalEntry)}) — TP/SL recalculados do entrySpot (TP USD ${recalc.takeProfitAmount.toFixed(2)} p/ liquidar no alvo ${fmt(args.targetPrice)}, SL USD ${recalc.stopLossAmount.toFixed(2)} p/ liquidar no stop ${fmt(args.stopPrice)}, offset comissão/spread USD ${recalc.offsetUsd.toFixed(3)}); break-even = entrySpot`);
    return entrySpot;
  } catch (error) {
    await log(args.userId, args.asset, "warn",
      `contrato #${args.contractId}: recálculo TP/SL do entrySpot falhou (${error instanceof Error ? error.message : "erro"}) — monitor reconcilia no próximo ciclo; posição segue protegida pelo limit_order vigente e pelo monitor`);
    return null;
  }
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
  options?: {
    forcedAccountId?: string;
    fixedMultiplier?: number;
    /** Rótulo da trava DEMO (Estratégia de Teste / cópia de teste). */
    demoOnlyLabel?: string;
  },
): Promise<ExecutionOutcome> {
  const symbol = derivSymbol(signal.asset);
  if (!symbol) throw new Error(`${signal.asset} não existe na Deriv`);
  // Estratégia de Teste: conta forçada é a DEMO da credencial, conferida
  // aqui de novo (defesa em profundidade) — conta real nunca recebe a
  // ordem da prova, mesmo se o painel estiver com ela selecionada.
  const accountId = options?.forcedAccountId ?? (await resolveDerivAccount(cred));
  if (!accountId) throw new Error("conta Deriv não resolvida a partir da credencial");
  if (options?.forcedAccountId && !isDemoAccountId(accountId)) {
    throw new Error(
      `${options.demoOnlyLabel ?? TEST_STRATEGY_NAME} recusada fora da conta DEMO: conta alvo ${accountId} não é demo. A conta real nunca é tocada por ela.`,
    );
  }
  // Override da original: não basta ser demo — tem que ser EXATAMENTE a
  // DEMO DOT93175186, mesmo se algum chamador forçar outra conta demo.
  if (
    options?.demoOnlyLabel === ORIGINAL_OVERRIDE_NAME &&
    accountId !== ORIGINAL_OVERRIDE_ACCOUNT_ID
  ) {
    throw new Error(
      `${ORIGINAL_OVERRIDE_NAME} recusado fora da conta DEMO ${ORIGINAL_OVERRIDE_ACCOUNT_ID}: conta alvo ${accountId}. A conta real nunca é tocada durante o override.`,
    );
  }

  const stopPct = Math.abs(signal.entry - signal.stop) / signal.entry;
  const multiplier =
    options?.fixedMultiplier ??
    Math.min(500, Math.max(10, Math.floor(0.99 / Math.max(stopPct, 0.0001))));
  const half = round2(stake / 2);
  const targets = [signal.tp1, signal.tp2];
  const contractIds: string[] = [];
  const details: string[] = [];

  const entrySpots: number[] = [];
  try {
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

    // Abertura como unidade serializada no canal persistente pré-aquecido
    // (proposal+buy no mesmo socket já aberto; preparação medida à parte).
    // Canal pronto = abertura sub-segundo (demo 19/12/2026: 265-340ms);
    // canal frio paga OTP+handshake uma vez e fica pronto p/ as próximas.
    let opened: Row;
    try {
      opened = asRecord(
        await (derivProposalAndBuy as AnyFn)(cred.pat, cred.appId, accountId, {
          ...baseParams,
          limitOrder: { take_profit: takeProfit, stop_loss: stopLoss },
        }),
      );
    } catch (error) {
      // limit_order recusado na proposal: tenta sem TP/SL embutido pela
      // mesma unidade (monitor + recálculo pós-fill protegem). Buy já
      // enviado nunca é repetido: derivProposalAndBuy só lança antes do
      // buy ou com erro definitivo da Deriv nesta unidade.
      await log(userId, signal.asset, "warn",
        `abertura Deriv ${i + 1}/2 com limit_order falhou (${error instanceof Error ? error.message : "erro"}); tentando sem TP/SL embutido — monitoramento protege`);
      opened = asRecord(
        await (derivProposalAndBuy as AnyFn)(cred.pat, cred.appId, accountId, baseParams),
      );
    }
    const buyRecord = asRecord(opened.buy);
    const contractId =
      pickString(buyRecord, ["contract_id", "contractId", "id"]) ??
      pickString(asRecord(buyRecord.buy), ["contract_id", "contractId", "id"]);
    if (!contractId) throw new Error(`compra Deriv ${i + 1}/2 sem contract_id na resposta`);
    contractIds.push(contractId);
    const timings = asRecord(opened.timings);
    const proposalMs = pickNumber(timings, ["proposalMs"]);
    const buyMs = pickNumber(timings, ["buyMs"]);
    const preparationMs = pickNumber(timings, ["preparationMs"]);
    const channelReadyBefore = pickBool(timings, ["channelReadyBefore"]);
    details.push(
      `contrato ${i + 1}/2 ${signal.direction === "buy" ? "MULTUP" : "MULTDOWN"} ${symbol} stake ${half} x${multiplier} TP ${takeProfit} SL ${stopLoss} (alvo ${fmt(targets[i])}) abertura ${proposalMs !== null && buyMs !== null ? `${Math.round(proposalMs + buyMs)}ms (proposal ${Math.round(proposalMs)}ms + buy ${Math.round(buyMs)}ms, canal ${channelReadyBefore ? "já pronto" : `preparado em ${Math.round(preparationMs ?? 0)}ms`})` : "sem timings"}`,
    );
    // Recálculo imediato do entrySpot real (alvo/stop absolutos do sinal).
    const entrySpot = await reconcileContractToEntrySpot({
      userId,
      cred,
      accountId,
      contractId,
      asset: signal.asset,
      direction: signal.direction,
      halfStake: half,
      multiplier,
      targetPrice: targets[i],
      stopPrice: signal.stop,
      theoreticalEntry: signal.entry,
    });
    if (entrySpot !== null) entrySpots.push(entrySpot);
  }
  } catch (error) {
    // Compra dividida parcial: quem chamou precisa saber que já existe
    // contrato aberto para gravar a posição gerenciada e o monitor
    // fechar — nunca deixar contrato órfão sem monitoramento.
    const err = (error instanceof Error ? error : new Error(String(error))) as PartialExecutionError;
    err.contractIds = contractIds;
    err.accountId = accountId;
    err.multiplier = multiplier;
    throw err;
  }

  return {
    broker: "deriv",
    // Entrada gerenciada = entrySpot real do fill (média dos contratos),
    // nunca a teórica do sinal: break-even/1R/trailing partem daqui.
    entryPrice:
      entrySpots.length > 0
        ? entrySpots.reduce((a, b) => a + b, 0) / entrySpots.length
        : signal.entry,
    quantity: null,
    contractIds,
    multiplier,
    detail: details.join("; "),
    accountId,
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
    accountId: null,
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
): Promise<number | null> {
  const rows = await query<Row>(
    `INSERT INTO terminal_positions
       (user_id, asset, symbol, account_id, strategy, broker, direction,
        entry_price, stop_price, tp1_price, tp2_price, stake, quantity,
        contract_ids, signal_key, status, partial_done, breakeven_done,
        opened_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'open',false,false,now(),now())
     RETURNING id`,
    [
      userId,
      signal.asset,
      outcome.broker === "deriv" ? derivSymbol(signal.asset) : binanceSymbol(signal.asset),
      outcome.accountId,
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
  return pickNumber(asRecord(rows?.[0]), ["id"]);
}

export interface ExecuteSignalResult {
  executed: boolean;
  contractIds: string[];
  operationIds: number[];
  positionId: number | null;
  accountId: string | null;
  reason: string;
}

const notExecuted = (reason: string): ExecuteSignalResult => ({
  executed: false,
  contractIds: [],
  operationIds: [],
  positionId: null,
  accountId: null,
  reason,
});

/**
 * Pipeline único sinal -> claim no ledger -> operações divididas -> buy
 * -> posição gerenciada (monitor assume). A Estratégia de Teste entra
 * aqui com testStrategy=true: só mudam sinal/conta/dimensionamento
 * (DEMO forçada, stake fixo USD 4, x100, sem fallback Binance, sem
 * banca) — claim, divisão em 2 contratos e monitoramento são os mesmos.
 * Bit Action original sob override temporário entra com
 * originalOverride (contexto capturado na perna): DEMO DOT93175186
 * forçada, teto USD 4, sem Binance — e a trava final relê o estado aqui,
 * então ativar no meio da análise também teta, e expirar no meio não
 * des-teta a perna que começou dentro da janela.
 */
async function executeSignal(
  userId: UserId,
  signal: Signal,
  settings: StrategySettingsRow,
  isAbandoned?: () => boolean,
  options?: {
    testStrategy?: boolean;
    copyTest?: boolean;
    forcedAccountId?: string;
    /** Contexto do override capturado no início da perna (BTC/ETH). */
    originalOverride?: OriginalOverrideContext;
  },
): Promise<ExecuteSignalResult> {
  const asset = signal.asset;
  if (!asset) {
    // Signal.asset é opcional no tipo; sem ativo não há execução (guard
    // de tipagem, comportamento idêntico: nunca executar sinal sem ativo).
    const reason = "execução abortada: sinal sem ativo — nenhuma ordem enviada";
    await log(userId, "desconhecido", "error", reason);
    return notExecuted(reason);
  }
  const testStrategy = options?.testStrategy === true;
  const copyTest = options?.copyTest === true;
  // Trava final do override (só Bit Action BTC/ETH, nunca cópia/teste/
  // SOL): vale o contexto capturado na perna OU o estado fresco relido
  // agora — qualquer um ativo teta a execução na DEMO com USD 4.
  let overrideContext: OriginalOverrideContext | null =
    !testStrategy && !copyTest && isOverrideAsset(asset) &&
    options?.originalOverride?.active === true
      ? options.originalOverride
      : null;
  if (!testStrategy && !copyTest && isOverrideAsset(asset) && !overrideContext) {
    const fresh = await readOriginalOverrideState(userId).catch(() => null);
    if (fresh && isOverrideActiveAt(fresh)) {
      overrideContext = originalOverrideContext(fresh);
    }
  }
  const originalOverride = overrideContext !== null;
  if (originalOverride && overrideContext) {
    // Claim/posição identificáveis como override (monitor lê o fim de
    // sessão da chave e só fecha na DEMO gravada).
    signal = {
      ...signal,
      signalKey: originalOverrideSignalKey(
        signal.signalKey,
        overrideContext.sessionEndAtMs,
      ),
    };
  }
  const forcedAccountId = originalOverride
    ? ORIGINAL_OVERRIDE_ACCOUNT_ID
    : options?.forcedAccountId;
  // Trava DEMO em camadas (prova, cópia e override): sem Binance, conta
  // demo forçada e reconferida aqui e de novo em executeOnDeriv/monitor.
  const demoOnly = testStrategy || copyTest || originalOverride;
  const demoLabel = originalOverride
    ? ORIGINAL_OVERRIDE_NAME
    : copyTest
      ? COPY_TEST_NAME
      : TEST_STRATEGY_NAME;
  let derivCred = asset === "SOL" ? null : await loadDerivCredential(userId);
  const binanceCred = demoOnly ? null : await loadBinanceCredential(userId);

  if (derivCred?.needsReconnect) {
    // Login OAuth vencido (sem refresh token): nunca falhar em silêncio
    // nem tentar operar com token morto. Demo-only/sem Binance barra
    // aqui com o motivo exato; com Binance no modo normal, segue só pela
    // Binance e o log deixa a troca explícita.
    const reason =
      "login Deriv expirou, reconecte em Renda Variável tocando em \u201cEntrar com a Deriv\u201d.";
    if (demoOnly || !binanceCred) {
      await log(userId, asset, "error", `${reason} Nenhuma ordem enviada.`);
      return notExecuted(reason);
    }
    await log(userId, asset, "error",
      `${reason} Sinal seguirá somente pela Binance nesta rodada.`);
    derivCred = null;
  }

  if (copyTest && asset === "SOL") {
    const reason = `${COPY_TEST_NAME} não executa SOL: ${copyAssetTradability("SOL").reason} Nenhuma ordem enviada.`;
    await log(userId, asset, "warn", reason);
    return notExecuted(reason);
  }
  if (demoOnly && !derivCred) {
    const reason = `${demoLabel} não disparou: Deriv não conectada — só roda na conta DEMO da Deriv, sem fallback. Nenhuma ordem enviada.`;
    await log(userId, asset, "warn", reason);
    return notExecuted(reason);
  }
  if (demoOnly && !forcedAccountId) {
    const reason = `${demoLabel} não disparou: conta DEMO não resolvida — nenhuma ordem enviada.`;
    await log(userId, asset, "error", reason);
    return notExecuted(reason);
  }
  if (demoOnly && !isDemoAccountId(forcedAccountId)) {
    const reason = `${demoLabel} recusada fora da conta DEMO: conta alvo ${forcedAccountId} não é demo. A conta real nunca é tocada. Nenhuma ordem enviada.`;
    await log(userId, asset, "error", reason);
    return notExecuted(reason);
  }
  if (originalOverride) {
    // Conta selecionada diferente (ex.: real) é RECUSADA durante o
    // override — a execução só pode ir para a DEMO exigida, e só se ela
    // estiver de fato na credencial (sem fallback p/ outra conta).
    if (derivCred?.accountId && derivCred.accountId !== ORIGINAL_OVERRIDE_ACCOUNT_ID) {
      await log(userId, asset, "warn",
        `${ORIGINAL_OVERRIDE_NAME} ativo: conta selecionada ${derivCred.accountId} RECUSADA durante o override — a execução só pode ir para a DEMO (${ORIGINAL_OVERRIDE_ACCOUNT_ID}) com teto USD ${ORIGINAL_OVERRIDE_STAKE_CAP_USD.toFixed(2)}. A conta real nunca é tocada enquanto o override estiver ativo; ao restaurar o padrão (${ORIGINAL_OVERRIDE_STANDARD_LABEL}), conta e sizing normais voltam.`);
    }
    const guardReasons = originalOverrideGuardReasons(signal, forcedAccountId);
    if (!overrideAccountAvailable(derivCred) || guardReasons.length > 0) {
      const reason =
        `${ORIGINAL_OVERRIDE_NAME} não disparou: ` +
        (guardReasons.join(" ") ||
          `conta DEMO ${ORIGINAL_OVERRIDE_ACCOUNT_ID} não encontrada na credencial Deriv.`) +
        " Nenhuma ordem enviada.";
      await log(userId, asset, "error", reason);
      return notExecuted(reason);
    }
  }
  if (asset === "SOL" && !binanceCred) {
    await log(userId, asset, "warn", "sinal válido, mas SOL só executa na Binance e não há credencial Binance — sem execução");
    return notExecuted("SOL sem credencial Binance");
  }
  if (!derivCred && !binanceCred) {
    await log(userId, asset, "warn", "sinal válido, mas nenhuma credencial (Deriv/Binance) encontrada — sem execução");
    return notExecuted("nenhuma credencial encontrada");
  }

  let stake: number;
  let capitalLabel: string;
  if (originalOverride) {
    // Override: teto rígido minúsculo, nunca % da banca/autoconfiguração.
    // Multiplicador pela regra original (stop consome ~o stake da metade).
    stake = clampOverrideStake(ORIGINAL_OVERRIDE_STAKE_CAP_USD);
    capitalLabel = `stake com TETO de USD ${stake.toFixed(2)} no total (2 contratos de USD ${(stake / 2).toFixed(2)}), conta DEMO ${forcedAccountId} (conta real intocada durante o override)`;
    await log(userId, asset, "info", `${ORIGINAL_OVERRIDE_NAME}: ${capitalLabel}.`);
  } else if (copyTest) {
    // Cópia: teto duro minúsculo, nunca % da banca/autoconfiguração. O
    // multiplicador segue a regra original (stop consome ~o stake da
    // metade) — mesma estrutura da Bit Action, só o tamanho é de teste.
    stake = clampCopyStake(COPY_TEST_STAKE_CAP_USD);
    capitalLabel = `stake com TETO de USD ${stake.toFixed(2)} no total (2 contratos de USD ${(stake / 2).toFixed(2)}), conta DEMO ${forcedAccountId} (conta real intocada)`;
    await log(userId, asset, "info", `${COPY_TEST_NAME}: ${capitalLabel}.`);
  } else if (testStrategy) {
    // Stake fixo da prova: nunca % da banca, nunca autoconfiguração.
    stake = TEST_STRATEGY_STAKE_TOTAL;
    capitalLabel = `stake FIXO USD ${stake.toFixed(2)} em 2 contratos de USD ${TEST_STRATEGY_HALF_STAKE.toFixed(2)} x${TEST_STRATEGY_MULTIPLIER}, conta DEMO ${forcedAccountId} (conta real intocada)`;
    await log(userId, asset, "info",
      `${TEST_STRATEGY_NAME}: ${capitalLabel}; fechamento por tempo em até ${TEST_STRATEGY_MAX_HOLD_MS / 60000} min pelo monitor.`);
  } else {
    // Autoconfiguração pela banca (13/12/2026): no automático, o capital é o
    // saldo atual ao vivo da conta selecionada na corretora de execução,
    // recalculado a cada sinal (conexão, troca demo/real, operação fechada).
    // No manual explícito, vale o capital informado. Banca zerada/ausente =
    // aguardando banca: aborta sem inventar valor.
    const executionBroker: "deriv" | "binance" = derivCred ? "deriv" : "binance";
    let capital: number | null;
    let capitalSource: string;
    if (settings.autoConfig) {
      const found = await currentBankroll(Number(userId), executionBroker);
      capital = found?.balance ?? null;
      capitalSource = found
        ? `banca atual da conta selecionada (${found.broker})`
        : "aguardando banca";
      if (capital !== null) invalidateBankroll(Number(userId));
    } else {
      capital = settings.capital;
      capitalSource = "capital manual explícito";
    }
    if (capital === null || capital <= 0) {
      const reason = settings.autoConfig
        ? "execução abortada: aguardando banca — nenhuma corretora conectada com saldo na conta selecionada"
        : "execução abortada: capital manual não definido (null/zero) nas settings da estratégia";
      await log(userId, asset, "error", reason);
      return notExecuted(reason);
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
      const reason = `execução abortada: não foi possível dimensionar stake (capital ${fmt(capital)}, entrada ${fmt(signal.entry)}, stop ${fmt(signal.stop)})`;
      await log(userId, asset, "error", reason);
      return notExecuted(reason);
    }
    stake = sizing.stake;
    if (stake < 1) {
      const reason = `execução abortada: stake calculado ${stake} abaixo do mínimo operacional (capital ${fmt(capital)}, risco ${settings.riskPct}%)`;
      await log(userId, asset, "error", reason);
      return notExecuted(reason);
    }
    capitalLabel = `capital ${fmt(capital)} x ${settings.riskPct}%`;
    await log(userId, asset, "info",
      `autoconfiguração (${settings.autoConfig ? "automático" : "manual"}): capital ${fmt(capital)} (${capitalSource}), risco ${recommended.riskPct}% = ${fmt(sizing.riskAmount)}, stop ${(sizing.stopDistancePct * 100).toFixed(2)}%, stake ${stake} via ${executionBroker}, limite de perda diária ${fmt(recommended.dailyLossLimit ?? 0)}`);
  }

  if (!terminalDbAvailable()) {
    const reason = "execução abortada: banco indisponível, claim idempotente impossível — não arriscar duplicar ordem";
    await log(userId, asset, "error", reason);
    return notExecuted(reason);
  }
  // Último ponto antes do claim/ordem: tentativa abandonada por timeout
  // (ou rodada substituída pelo watchdog) nunca executa tarde. Depois do
  // claim quem protege contra duplicação é o signal_key único.
  if (isAbandoned?.()) {
    const reason = "execução abortada: tentativa abandonada por timeout/rodada substituída — nenhuma ordem enviada";
    await log(userId, asset, "warn", reason);
    return notExecuted(reason);
  }
  let claimed = false;
  try {
    claimed = await claimSignal(userId, signal.signalKey);
  } catch (error) {
    const reason = `execução abortada: claim idempotente falhou (${error instanceof Error ? error.message : "erro"}) — não executar sem garantia anti-duplicação`;
    await log(userId, asset, "error", reason);
    return notExecuted(reason);
  }
  if (!claimed) {
    const reason = `sinal já executado antes (signal_key ${signal.signalKey}) — não duplicar`;
    await log(userId, asset, "info", reason);
    return notExecuted(reason);
  }

  await log(userId, asset, "signal",
    originalOverride
      ? `EXECUÇÃO AUTOMÁTICA Bit Action ORIGINAL sob OVERRIDE TEMPORÁRIO de sessão (conta DEMO ${forcedAccountId}, sem confirmação — conta real intocada durante o override): ${signal.direction.toUpperCase()} ${asset} entrada ~${fmt(signal.entry)} stop ${fmt(signal.stop)} TP1 ${fmt(signal.tp1)} TP2 ${fmt(signal.tp2)} RR ${signal.rr.toFixed(2)} ${capitalLabel}. Mesma estrutura da Bit Action original: checklist 7/7, claim único no ledger, operações divididas, posição gerenciada e monitoramento contínuo (parcial, break-even após 1:1, trailing, fechamento 5min antes do fim da janela de teste). O padrão do sócio (${ORIGINAL_OVERRIDE_STANDARD_LABEL}) volta sozinho ao expirar o override. Enviando proposal + buy dos dois contratos…`
      : copyTest
      ? `EXECUÇÃO AUTOMÁTICA ${COPY_TEST_NAME} (conta DEMO ${forcedAccountId}, sem confirmação, conta real intocada): ${signal.direction.toUpperCase()} ${asset} entrada ~${fmt(signal.entry)} stop ${fmt(signal.stop)} TP1 ${fmt(signal.tp1)} TP2 ${fmt(signal.tp2)} RR ${signal.rr.toFixed(2)} ${capitalLabel}. Mesma estrutura da estratégia original: claim único no ledger, operações divididas, posição gerenciada e monitoramento contínuo (parcial, break-even após 1:1, trailing). Enviando proposal + buy dos dois contratos…`
      : testStrategy
        ? `EXECUÇÃO AUTOMÁTICA ${TEST_STRATEGY_NAME} (conta DEMO ${forcedAccountId}, sem confirmação — prova da estrutura autônoma, conta real intocada): ${signal.direction.toUpperCase()} ${TEST_STRATEGY_SYMBOL} entrada ~${fmt(signal.entry)} stop ${fmt(signal.stop)} TP1 ${fmt(signal.tp1)} TP2 ${fmt(signal.tp2)} RR ${signal.rr.toFixed(2)} ${capitalLabel}. Mesma estrutura da Bit Action: claim único no ledger, operações divididas, posição gerenciada e monitoramento contínuo (parcial, break-even após 1:1, trailing) + fechamento por tempo em até ${TEST_STRATEGY_MAX_HOLD_MS / 60000} min. Enviando proposal + buy dos dois contratos…`
        : `EXECUTANDO AUTOMATICAMENTE (sem confirmação): ${signal.direction.toUpperCase()} ${asset} entrada ~${fmt(signal.entry)} stop ${fmt(signal.stop)} TP1 ${fmt(signal.tp1)} TP2 ${fmt(signal.tp2)} RR ${signal.rr.toFixed(2)} stake ${stake} (${capitalLabel}) via ${derivCred ? "Deriv" : "Binance"}`);

  // Grava posição gerenciada + operações divididas (uma por contrato na
  // Deriv, como no interno; Binance é uma ordem só). Usado também na
  // compra parcial: contrato aberto nunca fica sem monitoramento.
  const recordOutcome = async (
    outcome: ExecutionOutcome,
  ): Promise<{ positionId: number | null; operationIds: number[] }> => {
    let positionId: number | null = null;
    try {
      positionId = await persistPosition(userId, signal, outcome, stake);
    } catch (error) {
      await log(userId, asset, "error",
        `posição executada mas falhou ao gravar em terminal_positions (${error instanceof Error ? error.message : "erro"}) — verificar manualmente: ${outcome.detail}`);
    }
    const operationIds: number[] = [];
    try {
      const symbol =
        outcome.broker === "deriv"
          ? (derivSymbol(signal.asset) ?? signal.asset)
          : binanceSymbol(signal.asset);
      const legs =
        outcome.contractIds.length > 0
          ? outcome.contractIds.map((contractId) => ({
              externalId: contractId,
              stake: round2(stake / outcome.contractIds.length),
            }))
          : [{ externalId: null as string | null, stake }];
      for (const leg of legs) {
        const id = await recordOperation({
          userId: Number(userId),
          broker: outcome.broker,
          accountId: outcome.accountId,
          symbol,
          strategy: signal.strategy,
          direction: signal.direction,
          stake: leg.stake,
          status: "open",
          externalId: leg.externalId,
          meta: {
            signalKey: signal.signalKey,
            entry: outcome.entryPrice,
            stop: signal.stop,
            tp1: signal.tp1,
            tp2: signal.tp2,
            contractIds: outcome.contractIds,
            multiplier: outcome.multiplier,
            testStrategy,
            copyTest,
            originalOverride,
            reason: signal.reason,
          },
        });
        operationIds.push(id);
      }
    } catch (error) {
      await log(userId, asset, "error",
        `falhou ao registrar operação (${error instanceof Error ? error.message : "erro"}) — posição segue monitorada`);
    }
    return { positionId, operationIds };
  };

  try {
    const outcome = derivCred
      ? await executeOnDeriv(userId, derivCred, signal, stake, {
          forcedAccountId: demoOnly ? forcedAccountId : undefined,
          fixedMultiplier: testStrategy ? TEST_STRATEGY_MULTIPLIER : undefined,
          demoOnlyLabel: demoOnly ? demoLabel : undefined,
        })
      : await executeOnBinance(binanceCred as BinanceCredential, signal, stake);

    const { positionId, operationIds } = await recordOutcome(outcome);
    await log(userId, asset, "signal",
      originalOverride
        ? `Bit Action ORIGINAL ABRIU na DEMO sob override temporário de sessão: contrato(s) ${outcome.contractIds.map((id) => `#${id}`).join(" e ")} (operações ${operationIds.map((id) => `#${id}`).join(" e ")}), posição gerenciada #${positionId ?? "—"} sob monitoramento contínuo — parcial no alvo 1, break-even após 1:1, trailing e fechamento 5min antes do fim da janela de teste.`
        : copyTest
        ? `${COPY_TEST_NAME} ABRIU na DEMO pela mesma estrutura da original: contrato(s) ${outcome.contractIds.map((id) => `#${id}`).join(" e ")} (operações ${operationIds.map((id) => `#${id}`).join(" e ")}), posição gerenciada #${positionId ?? "—"} sob monitoramento contínuo — parcial no alvo 1, break-even após 1:1 e trailing.`
        : testStrategy
          ? `${TEST_STRATEGY_NAME} ABRIU na DEMO pela estrutura autônoma: contrato(s) ${outcome.contractIds.map((id) => `#${id}`).join(" e ")} (operações ${operationIds.map((id) => `#${id}`).join(" e ")}), posição gerenciada #${positionId ?? "—"} sob monitoramento contínuo — parcial no alvo 1, break-even após 1:1, trailing e fechamento por tempo em até ${TEST_STRATEGY_MAX_HOLD_MS / 60000} min.`
          : `execução concluída via ${outcome.broker}: ${outcome.detail}`);
    return {
      executed: true,
      contractIds: outcome.contractIds,
      operationIds,
      positionId,
      accountId: outcome.accountId,
      reason: originalOverride
        ? "Bit Action original disparada na DEMO sob override temporário de sessão (teto USD 4)"
        : copyTest
        ? `${COPY_TEST_NAME} disparada na DEMO pela mesma estrutura da original`
        : testStrategy
          ? `${TEST_STRATEGY_NAME} disparada na DEMO pela mesma estrutura autônoma`
          : "execução disparada",
    };
  } catch (error) {
    // O claim permanece: o mesmo sinal não será reexecutado (anti-duplicação
    // vale também para falha parcial — melhor perder o trade que duplicar).
    const partial = error as PartialExecutionError;
    const message = error instanceof Error ? error.message : "erro desconhecido";
    if (partial.contractIds && partial.contractIds.length > 0) {
      const outcome: ExecutionOutcome = {
        broker: "deriv",
        entryPrice: signal.entry,
        quantity: null,
        contractIds: partial.contractIds,
        multiplier: partial.multiplier ?? null,
        detail: `compra dividida parcial: ${partial.contractIds.length} contrato(s) aberto(s) antes da falha (${message})`,
        accountId: partial.accountId ?? forcedAccountId ?? null,
      };
      const { positionId, operationIds } = await recordOutcome(outcome);
      await log(userId, asset, "error",
        `execução parcial (${message}); contrato(s) ${partial.contractIds.join(", ")} gravado(s) na posição gerenciada #${positionId ?? "—"} para o monitor fechar — signal_key ${signal.signalKey} permanece reivindicado`);
      return {
        executed: true,
        contractIds: partial.contractIds,
        operationIds,
        positionId,
        accountId: outcome.accountId,
        reason: `compra parcial registrada e monitorada (${message})`,
      };
    }
    await log(userId, asset, "error",
      `execução falhou (${message}); signal_key ${signal.signalKey} permanece reivindicado para não duplicar`);
    return notExecuted(message);
  }
}

// ---------------------------------------------------------------------------
// Análise de um ativo (com logs detalhados e execução automática)
// ---------------------------------------------------------------------------

export interface AnalyzeAssetOptions {
  /**
   * Tentativa abandonada (timeout do ativo ou rodada substituída pelo
   * watchdog): pode terminar de logar, mas não grava veredito velho nem
   * executa. É o que torna timeout+retry seguros contra ordem tardia.
   */
  isAbandoned?: () => boolean;
  /**
   * false = só analisa e grava, nunca executa (modo espelho detectado
   * pelo ciclo). Defesa em profundidade além do getStrategyState, que
   * também barra espelho/fora de sessão na hora do sinal.
   */
  allowExecution?: boolean;
  executionBlockReason?: string;
  /**
   * "Analisar agora" manual: força a análise pesada mesmo fora de sessão
   * ou com limite atingido. Forçar análise NUNCA força trade — sessão,
   * checklist 7/7, stop<=1,5%, RR>=1:2, risco e limites continuam
   * barrando a execução exatamente como antes.
   */
  forceAnalysis?: boolean;
  /**
   * Motivos determinísticos pré-computados pelo ciclo (uma leitura de
   * guardas por usuário/rodada, não por ativo). undefined = computar
   * aqui; [] = nada bloqueia, análise pesada liberada.
   */
  guardBlockReasons?: string[];
  /** Circuit breaker aberto: pular a análise pesada com este motivo. */
  circuitBreakerReason?: string;
}

// Execução serializada por usuário: a rodada analisa em sequência, mas
// uma ordem por vez sai — assim análises simultâneas (manual + rodada, ou
// retry ao lado da tentativa abandonada) não furam juntas o limite de
// operações/losses do dia nem duplicam entrada. Quem espera na fila e
// foi abandonado no meio desiste ao adquirir a trava (checagem abaixo).
const executionChains = new Map<string, Promise<void>>();

async function withUserExecutionLock<T>(
  userId: UserId,
  fn: () => Promise<T>,
): Promise<T> {
  const key = String(userId);
  const previous = executionChains.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => current);
  executionChains.set(key, chained);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (executionChains.get(key) === chained) executionChains.delete(key);
  }
}

/** Grava a análise (best-effort: schema de análises é do módulo de banco). */
async function storeAnalysis(
  userId: UserId,
  asset: AssetCode,
  strategy: string,
  analysis: AnalysisResult,
): Promise<void> {
  if (!terminalDbAvailable()) return;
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

/**
 * Caminho determinístico (17/12/2026): a guarda já barra qualquer sinal
 * (ou o circuit breaker abriu), então a análise pesada NÃO é chamada.
 * Busca só os candles leves do resumo (tendência/níveis), grava veredito
 * sem sinal com o motivo e loga a frase exata. Nunca executa ordem.
 */
async function guardVerdictAnalysis(
  userId: UserId,
  asset: AssetCode,
  strategy: string,
  now: Date,
  blockReasons: string[],
  abandoned: () => boolean,
  sessionOpenOverride?: boolean,
): Promise<AnalysisResult> {
  const session = isSessionOpen(now);
  let summary;
  try {
    const candles = await fetchCandles(asset, now, LIGHT_CANDLE_LIMITS);
    summary = summarizeCandles(candles);
  } catch {
    summary = summarizeCandles({ h4: [], h1: [], m15: [], m5: [], m1: [] });
  }
  const analysis = buildGuardVerdict({
    asset,
    sessionOpen: sessionOpenOverride ?? session.open,
    blockReasons,
    summary,
    strategyOverride: strategy,
  });
  if (abandoned()) {
    console.warn(`[terminal][${asset}] tentativa abandonada descartada antes de gravar/executar`);
    return analysis;
  }
  await log(userId, asset, "info",
    `IA não chamada: guarda determinística já bloqueia (${blockReasons.join("; ")})`);
  await log(userId, asset, "info",
    `resumo determinístico ${strategy} ${asset}: ${summary.summary}`);
  await storeAnalysis(userId, asset, strategy, analysis);
  await log(userId, asset, "info",
    `resultado final: ${analysis.verdict} — nenhuma ordem enviada`);
  return analysis;
}

export async function analyzeAsset(
  userId: UserId,
  assetInput: string,
  options: AnalyzeAssetOptions = {},
): Promise<AnalysisResult | null> {
  const asset = normalizeAsset(assetInput);
  if (!asset) {
    await log(userId, String(assetInput), "error", `ativo desconhecido: ${assetInput} (esperado BTC, ETH ou SOL)`);
    return null;
  }
  const strategy = strategyForAsset(asset);
  const now = new Date();
  const abandoned = (): boolean => options.isAbandoned?.() === true;

  try {
    if (terminalDbAvailable()) await ensureTerminalTables();
  } catch {
    // segue: análise é possível sem banco; execução é que exige o claim
  }

  // Override temporário da original: veredito capturado no INÍCIO da
  // perna, só p/ Bit Action BTC/ETH (SOL/Sola nunca lê o override).
  // Expirar durante a análise não mata nem des-teta esta perna; ativar
  // durante a análise teta na trava final da execução (executeSignal).
  const overrideContext: OriginalOverrideContext | null = isOverrideAsset(asset)
    ? originalOverrideContext(
        await readOriginalOverrideState(userId).catch(() => ({
          active: false, startedAt: null, endsAt: null, updatedAt: null,
        })),
        now,
      )
    : null;
  const effectiveSession: OriginalOverrideSession | null = overrideContext
    ? sessionFromOverrideContext(overrideContext, now)
    : null;
  const stateOptions = effectiveSession
    ? { originalOverrideSession: effectiveSession }
    : undefined;

  // Pré-checagem determinística ANTES da análise pesada (17/12/2026):
  // fora de sessão / limite diário / pausa / guardas não verificáveis /
  // circuit breaker aberto => IA não chamada, veredito determinístico.
  // Manual ("analisar agora") força a análise; execução segue barrada
  // pelas mesmas guardas de sempre.
  if (!options.forceAnalysis) {
    let blockReasons = options.guardBlockReasons;
    if (blockReasons === undefined) {
      try {
        // Teto de 20s na leitura das guardas: ela não pode comer o
        // orçamento da rodada nem travar a pré-checagem (watchdog é a
        // última linha, não a primeira).
        const state = await Promise.race([
          getStrategyState(userId, stateOptions),
          new Promise<never>((_resolve, reject) => {
            const timer = setTimeout(
              () => reject(new Error("timeout de 20s lendo guardas de risco")),
              20 * 1000,
            );
            timer.unref?.();
          }),
        ]);
        blockReasons = deterministicBlockReasons(state, {
          maxOpsPerDay: MAX_OPS_PER_DAY,
          maxLossesPerDay: MAX_LOSSES_PER_DAY,
        });
      } catch (error) {
        blockReasons = [
          `guardas de risco não verificáveis (${error instanceof Error ? error.message : "erro desconhecido"}) — execução bloqueada por segurança`,
        ];
      }
    }
    // Motivos pré-computados podem ter sido lidos antes de ativar/expirar
    // o override: reconcilia só a guarda de sessão com o veredito desta
    // perna (BTC/ETH), recomputando as guardas quando ela abre.
    if (effectiveSession?.open && blockReasons.some((r) => r.includes("fora das sessões"))) {
      try {
        const state = await getStrategyState(userId, stateOptions);
        blockReasons = deterministicBlockReasons(state, {
          maxOpsPerDay: MAX_OPS_PER_DAY,
          maxLossesPerDay: MAX_LOSSES_PER_DAY,
        });
      } catch (error) {
        blockReasons = [
          `guardas de risco não verificáveis (${error instanceof Error ? error.message : "erro desconhecido"}) — execução bloqueada por segurança`,
        ];
      }
    } else if (
      effectiveSession &&
      !effectiveSession.open &&
      !blockReasons.some((r) => r.includes("fora das sessões"))
    ) {
      blockReasons = [
        ...blockReasons,
        `fora das sessões de Brasília (${ORIGINAL_OVERRIDE_STANDARD_LABEL})`,
      ];
    }
    const skipReasons = [
      ...blockReasons,
      ...(options.circuitBreakerReason ? [options.circuitBreakerReason] : []),
    ];
    if (skipReasons.length > 0) {
      return guardVerdictAnalysis(
        userId, asset, strategy, now, skipReasons, abandoned,
        effectiveSession?.open,
      );
    }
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
    // Só sob override ativo a sessão da análise difere do padrão; sem
    // override, nenhum campo é passado e a original é idêntica à de antes.
    sessionOverride: overrideContext?.active ? (effectiveSession ?? undefined) : undefined,
  });
  if (overrideContext?.active) {
    const prefix =
      `[${ORIGINAL_OVERRIDE_NAME} · DEMO ${ORIGINAL_OVERRIDE_ACCOUNT_ID} · ` +
      `teto USD ${ORIGINAL_OVERRIDE_STAKE_CAP_USD.toFixed(2)}] `;
    analysis.summary = prefix + analysis.summary;
    if (analysis.signal) {
      analysis.signal = {
        ...analysis.signal,
        signalKey: originalOverrideSignalKey(
          analysis.signal.signalKey,
          overrideContext.sessionEndAtMs,
        ),
        reason: prefix + analysis.signal.reason,
      };
    }
  }

  if (abandoned()) {
    // Timeout/retry já assumiu este ativo: não logar nem gravar veredito
    // velho por cima do novo, e jamais executar a partir daqui.
    console.warn(`[terminal][${asset}] tentativa abandonada descartada antes de gravar/executar`);
    return analysis;
  }

  // Logs detalhados, linha a linha.
  const session = effectiveSession ?? isSessionOpen(now);
  const volumeAvailable = [...candles.m5, ...candles.m1].some(
    (c) => Number.isFinite(c.volume) && c.volume > 0,
  );
  await log(userId, asset, "info",
    `${strategy} ${asset}: fonte ${candles.source}; candles fechados 4H=${candles.h4.length} 1H=${candles.h1.length} 15M=${candles.m15.length} 5M=${candles.m5.length} 1M=${candles.m1.length}; payload compacto ~${Math.round(compactPayloadBytes(candles) / 1024)} KB; preço ${fmt(analysis.price)}`);
  await log(userId, asset, "info", `volume disponível na fonte: ${volumeAvailable ? "SIM" : "NÃO"}`);
  await log(userId, asset, "info",
    overrideContext?.active
      ? `sessão da ${strategy} ORIGINAL aberta por OVERRIDE TEMPORÁRIO de teste até às ${overrideContext.endsAt ? brasiliaClockLabel(new Date(overrideContext.endsAt)) : "—"} (Brasília), agora ${brasiliaClockLabel(now)} — o padrão do sócio (${ORIGINAL_OVERRIDE_STANDARD_LABEL}) está intacto e volta sozinho ao expirar. Durante o override: SOMENTE conta DEMO (${ORIGINAL_OVERRIDE_ACCOUNT_ID}), teto rígido USD ${ORIGINAL_OVERRIDE_STAKE_CAP_USD.toFixed(2)} (2×USD ${(ORIGINAL_OVERRIDE_STAKE_CAP_USD / 2).toFixed(2)}), conta real recusada; checklist/guards/claim/monitor idênticos.`
      : `sessão: ${session.open ? `ABERTA (${session.label}, fecha em ${session.minutesToClose} min)` : "FECHADA (fora de 04h–07h, 09h30–12h, 14h–17h Brasília)"}`);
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

  if (abandoned()) {
    console.warn(`[terminal][${asset}] tentativa abandonada descartada antes de gravar/executar`);
    return analysis;
  }

  await storeAnalysis(userId, asset, strategy, analysis);

  const signal = analysis.signal;
  if (!signal) {
    await log(userId, asset, "info", `resultado final: ${analysis.verdict} — nenhuma ordem enviada`);
    return analysis;
  }

  // Análise 24h/espelho grava o sinal, mas não executa: trava explícita
  // do ciclo, além das guardas abaixo (sessão/espelho/risco).
  if (options.allowExecution === false) {
    await log(userId, asset, "warn",
      `sinal válido registrado SEM execução: ${options.executionBlockReason ?? "execução desativada para esta análise"}`);
    return analysis;
  }
  if (abandoned()) {
    console.warn(`[terminal][${asset}] tentativa abandonada descartada antes de executar`);
    return analysis;
  }

  // Guardas de risco do dia antes de qualquer ordem. Inclui sessão
  // fechada e modo espelho: fora de sessão/espelho canTrade é sempre
  // false, então analisar 24h nunca vira ordem fora de hora. Sob o
  // override (capturado na perna OU ativado durante a análise) a sessão
  // efetiva da Bit Action é a da janela de teste — execução tetada na
  // DEMO pela trava final do executeSignal.
  const freshOverrideContext: OriginalOverrideContext | null =
    isOverrideAsset(asset)
      ? originalOverrideContext(
          await readOriginalOverrideState(userId).catch(() => ({
            active: false, startedAt: null, endsAt: null, updatedAt: null,
          })),
        )
      : null;
  const executionOverrideContext =
    overrideContext?.active === true
      ? overrideContext
      : freshOverrideContext?.active === true
        ? freshOverrideContext
        : null;
  const executionSession = executionOverrideContext
    ? sessionFromOverrideContext(executionOverrideContext)
    : effectiveSession;
  const state = await getStrategyState(
    userId,
    executionSession ? { originalOverrideSession: executionSession } : undefined,
  );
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

  // Serializa a execução por usuário e reconfere abandono + guardas já
  // dentro da trava: enquanto esperava, outra ordem pode ter consumido
  // o limite do dia, a sessão pode ter fechado, o espelho pode ter
  // ligado ou esta tentativa pode ter sido abandonada por timeout.
  const executed = await withUserExecutionLock(userId, async () => {
    if (abandoned()) {
      await log(userId, asset, "warn", "execução abortada: tentativa abandonada por timeout/rodada substituída — nenhuma ordem enviada");
      return false;
    }
    const freshState = await getStrategyState(
      userId,
      executionSession ? { originalOverrideSession: executionSession } : undefined,
    );
    if (!freshState.canTrade) {
      await log(userId, asset, "warn",
        `sinal válido BLOQUEADO pelas guardas (rechecagem na execução): ${freshState.reasons.join("; ")}`);
      return false;
    }
    return (
      await executeSignal(userId, signal, settings, options.isAbandoned, {
        originalOverride: executionOverrideContext ?? undefined,
        forcedAccountId: executionOverrideContext
          ? ORIGINAL_OVERRIDE_ACCOUNT_ID
          : undefined,
      })
    ).executed;
  });
  await log(userId, asset, executed ? "signal" : "warn",
    `resultado final: ${executed ? "SINAL EXECUTADO AUTOMATICAMENTE" : "sinal não executado (ver motivo acima)"}`);
  return analysis;
}

// ---------------------------------------------------------------------------
// Estratégia de Teste (paridade 17/12/2026): prova DEMO na mesma estrutura
// autônoma. Claim singleton em terminal_test_strategy + claim único no
// ledger (executeSignal) tornam a invocação duplicada idempotente: com
// prova ativa, devolve a evidência existente e não abre nada de novo.
// ---------------------------------------------------------------------------

export interface TestStrategyManaged {
  id: number | null;
  state: string;
  direction: string;
  entry: number | null;
  tp1: number | null;
  tp2: number | null;
  contractIds: string[];
  openedAt: string | null;
  closedReason: string | null;
}

export interface TestStrategyState {
  enabled: boolean;
  /** Conta DEMO que a prova usaria (null = sem demo na credencial). */
  accountId: string | null;
  symbol: string;
  stakeTotal: number;
  maxHoldMinutes: number;
  claimActive: boolean;
  openManaged: TestStrategyManaged | null;
  lastManaged: TestStrategyManaged | null;
}

export interface TestStrategyRun {
  ok: boolean;
  status: "disparada" | "ja_aberta" | "bloqueada" | "falhou";
  reason: string;
  accountId: string | null;
  symbol: string;
  signal: {
    direction: "buy" | "sell";
    entry: number;
    stop: number;
    tp1: number;
    tp2: number;
    rr1: number;
    rr2: number;
    movingAverage: number;
    reason: string;
  } | null;
  guardReasons: string[];
  sessionOpen: boolean;
  sessionBypassed: boolean;
  claimKey: string | null;
  operationIds: number[];
  contractIds: string[];
  managedId: number | null;
  managedState: string | null;
  stakeTotal: number;
  latencyMs: number;
  startedAt: string;
  finishedAt: string;
}

function mapTestManaged(row: Row): TestStrategyManaged {
  const pos = rowToPosition(row);
  return {
    id: pickNumber(row, ["id"]),
    state: pickString(row, ["status"]) === "closed" ? "closed" : "open",
    direction: pos?.direction ?? "buy",
    entry: pos?.entryPrice ?? null,
    tp1: pos?.tp1Price ?? null,
    tp2: pos?.tp2Price ?? null,
    contractIds: pos?.contractIds ?? [],
    openedAt: dateValueToIso(row.opened_at),
    closedReason: pickString(row, ["close_reason"]),
  };
}

async function testManagedRows(userId: UserId): Promise<Row[]> {
  if (!terminalDbAvailable()) return [];
  await ensureTerminalTables();
  return query<Row>(
    `SELECT * FROM terminal_positions
      WHERE user_id = $1 AND strategy = $2
      ORDER BY opened_at DESC, id DESC LIMIT 5`,
    [userId, TEST_STRATEGY_NAME],
  );
}

async function openTestManaged(userId: UserId): Promise<TestStrategyManaged | null> {
  const rows = await testManagedRows(userId);
  const open = rows.find((r) => pickString(asRecord(r), ["status"]) !== "closed");
  return open ? mapTestManaged(asRecord(open)) : null;
}

export async function getTestStrategyState(userId: UserId): Promise<TestStrategyState> {
  let enabled = true;
  let claimActive = false;
  if (terminalDbAvailable()) {
    try {
      await ensureTerminalTables();
      const rows = await query<Row>(
        "SELECT enabled, claim_at FROM terminal_test_strategy WHERE user_id = $1 LIMIT 1",
        [userId],
      );
      const row = asRecord(rows?.[0]);
      if (rows && rows.length > 0) {
        enabled = pickBool(row, ["enabled"]) ?? true;
        const claimAt = row.claim_at;
        const claimMs =
          claimAt instanceof Date ? claimAt.getTime() : Date.parse(String(claimAt ?? ""));
        claimActive =
          Number.isFinite(claimMs) && Date.now() - claimMs <= TEST_STRATEGY_CLAIM_STALE_MS;
      }
    } catch {
      // estado é diagnóstico; sem leitura, default ativada como no interno
    }
  }
  const cred = await loadDerivCredential(userId).catch(() => null);
  const demo = pickDemoAccount(cred?.accounts);
  const rows = await testManagedRows(userId).catch(() => [] as Row[]);
  const openRow = rows.find((r) => pickString(asRecord(r), ["status"]) !== "closed");
  return {
    enabled,
    accountId: demo?.id ?? null,
    symbol: TEST_STRATEGY_SYMBOL,
    stakeTotal: TEST_STRATEGY_STAKE_TOTAL,
    maxHoldMinutes: TEST_STRATEGY_MAX_HOLD_MS / 60000,
    claimActive: claimActive || openRow !== undefined,
    openManaged: openRow ? mapTestManaged(asRecord(openRow)) : null,
    lastManaged: rows[0] ? mapTestManaged(asRecord(rows[0])) : null,
  };
}

export async function setTestStrategyEnabled(
  userId: UserId,
  enabled: boolean,
): Promise<TestStrategyState> {
  await ensureTerminalTables();
  await query(
    `INSERT INTO terminal_test_strategy (user_id, enabled, updated_at)
     VALUES ($1, $2, now())
     ON CONFLICT (user_id) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now()`,
    [userId, enabled],
  );
  await log(userId, "BTC", "info",
    enabled
      ? `${TEST_STRATEGY_NAME} ativada — pronta para rodar a prova na DEMO.`
      : `${TEST_STRATEGY_NAME} desativada — nenhuma nova prova dispara (posição de prova já aberta segue gerenciada e fechada pelo monitor).`);
  return getTestStrategyState(userId);
}

/** Claim singleton atômico; claim velho (>90s) sem prova aberta é retomado. */
async function acquireTestClaim(userId: UserId): Promise<string | null> {
  const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const rows = await query<Row>(
    `INSERT INTO terminal_test_strategy (user_id, claim_run_id, claim_at, updated_at)
     VALUES ($1, $2, now(), now())
     ON CONFLICT (user_id) DO UPDATE SET
       claim_run_id = EXCLUDED.claim_run_id, claim_at = now(),
       managed_position_id = NULL, updated_at = now()
     WHERE terminal_test_strategy.claim_at IS NULL
        OR terminal_test_strategy.claim_at < now() - ($3::text || ' milliseconds')::interval
     RETURNING claim_run_id`,
    [userId, runId, String(TEST_STRATEGY_CLAIM_STALE_MS)],
  );
  return rows && rows.length > 0 ? runId : null;
}

async function releaseTestClaim(userId: UserId, runId: string): Promise<void> {
  await query(
    `UPDATE terminal_test_strategy
        SET claim_run_id = NULL, claim_at = NULL, updated_at = now()
      WHERE user_id = $1 AND claim_run_id = $2`,
    [userId, runId],
  ).catch(() => undefined);
}

export async function runTestStrategy(userId: UserId): Promise<TestStrategyRun> {
  const startedAt = new Date();
  const session = isSessionOpen(startedAt);
  const base = {
    accountId: null as string | null,
    symbol: TEST_STRATEGY_SYMBOL,
    signal: null as TestStrategyRun["signal"],
    guardReasons: [] as string[],
    sessionOpen: session.open,
    sessionBypassed: !session.open,
    claimKey: null as string | null,
    operationIds: [] as number[],
    contractIds: [] as string[],
    managedId: null as number | null,
    managedState: null as string | null,
    stakeTotal: TEST_STRATEGY_STAKE_TOTAL,
    startedAt: startedAt.toISOString(),
  };
  const finish = (partial: Partial<TestStrategyRun>): TestStrategyRun => ({
    ok: false,
    status: "falhou",
    reason: "",
    ...base,
    ...partial,
    latencyMs: Date.now() - startedAt.getTime(),
    finishedAt: new Date().toISOString(),
  });

  if (!terminalDbAvailable()) {
    const reason = `${TEST_STRATEGY_NAME} não disparou: banco do terminal indisponível — claim idempotente impossível, nenhuma ordem enviada.`;
    return finish({ status: "bloqueada", reason, guardReasons: [reason] });
  }
  await ensureTerminalTables();

  const state = await getTestStrategyState(userId);
  base.accountId = state.accountId;
  if (!state.enabled) {
    const reason = `${TEST_STRATEGY_NAME} desativada — nenhuma ordem disparada. Reative para rodar a prova na DEMO.`;
    await log(userId, "BTC", "warn", `${TEST_STRATEGY_NAME}: ${reason}`);
    return finish({ status: "bloqueada", reason });
  }
  if (state.openManaged) {
    const reason = `${TEST_STRATEGY_NAME} já tem uma prova ativa (posição gerenciada #${state.openManaged.id ?? "—"}) — invocação duplicada ignorada, nada foi aberto de novo.`;
    await log(userId, "BTC", "warn", reason);
    return finish({
      ok: true,
      status: "ja_aberta",
      reason,
      managedId: state.openManaged.id,
      managedState: state.openManaged.state,
      contractIds: state.openManaged.contractIds,
    });
  }

  const runId = await acquireTestClaim(userId).catch(() => null);
  if (!runId) {
    const open = await openTestManaged(userId).catch(() => null);
    const reason = open
      ? `${TEST_STRATEGY_NAME} já tem uma prova ativa (posição gerenciada #${open.id ?? "—"}) — invocação duplicada ignorada, nada foi aberto de novo.`
      : `${TEST_STRATEGY_NAME} já está rodando (claim ativo) — invocação duplicada ignorada, nada foi aberto de novo.`;
    await log(userId, "BTC", "warn", reason);
    return finish({
      ok: open !== null,
      status: "ja_aberta",
      reason,
      managedId: open?.id ?? null,
      managedState: open?.state ?? null,
      contractIds: open?.contractIds ?? [],
    });
  }

  let managedCreated = false;
  try {
    // Conta DEMO da credencial, nunca a selecionada se for real.
    const cred = await loadDerivCredential(userId);
    const demo = pickDemoAccount(cred?.accounts);
    if (!cred || !demo) {
      const reason = `${TEST_STRATEGY_NAME} não disparou: nenhuma conta DEMO encontrada na credencial Deriv conectada (a prova nunca usa a conta real). Nenhuma ordem enviada.`;
      await log(userId, "BTC", "error", reason);
      await releaseTestClaim(userId, runId);
      return finish({ status: "bloqueada", reason, guardReasons: [reason] });
    }
    base.accountId = demo.id;

    await log(userId, "BTC", "info",
      `${TEST_STRATEGY_NAME} acionada: sinal simples e determinístico em ${TEST_STRATEGY_SYMBOL} (último fechamento 1M vs média móvel curta de 5 velas, sem IA) pela MESMA estrutura autônoma da Bit Action — guardas, claim único no ledger, 2 operações divididas, posição gerenciada e monitoramento contínuo. Conta DEMO ${demo.id} apenas (conta real nunca tocada), stake fixo USD ${TEST_STRATEGY_STAKE_TOTAL.toFixed(2)} total. Buscando velas ao vivo…`);

    // Guardas de risco/espelho (sessão desviada só aqui, logado abaixo).
    const risk = await getStrategyState(userId, { testStrategy: true });
    if (!risk.canTrade) {
      const reason = `${TEST_STRATEGY_NAME} não disparou: ${risk.reasons.join("; ")}. Nenhuma ordem foi enviada.`;
      await log(userId, "BTC", "warn", reason);
      await releaseTestClaim(userId, runId);
      return finish({ status: "bloqueada", reason, guardReasons: risk.reasons });
    }

    // Velas 1M ao vivo da Deriv (mesma fonte do símbolo operado), 1 retry.
    let candles: Candle[] = [];
    let fetchError = "";
    for (let attempt = 0; attempt < 2 && candles.length < 5; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 1500));
      try {
        const raw = await derivPublicCandles(TEST_STRATEGY_SYMBOL, 60, 10);
        candles = closedOnly(raw, 60_000, new Date());
      } catch (error) {
        fetchError = error instanceof Error ? error.message : "erro desconhecido buscando velas";
      }
    }
    const built = buildTestSignal(candles, demo.id, new Date());
    if (!("signal" in built)) {
      const reason = `${TEST_STRATEGY_NAME} não disparou: ${built.guardReasons.join(" ")}${fetchError ? ` (${fetchError})` : ""}`;
      await log(userId, "BTC", "error", reason);
      await releaseTestClaim(userId, runId);
      return finish({ status: "falhou", reason, guardReasons: built.guardReasons });
    }
    const signalInfo: TestStrategyRun["signal"] = {
      direction: built.signal.direction,
      entry: built.signal.entry,
      stop: built.signal.stop,
      tp1: built.signal.tp1,
      tp2: built.signal.tp2,
      rr1: built.rr1,
      rr2: built.rr2,
      movingAverage: built.movingAverage,
      reason: built.signal.reason,
    };
    base.signal = signalInfo;
    await log(userId, "BTC", "info",
      `${TEST_STRATEGY_NAME} — SINAL SIMPLES ${built.signal.direction.toUpperCase()} ${TEST_STRATEGY_SYMBOL}: entrada ${fmt(built.signal.entry)} · média curta ${fmt(built.movingAverage)} · stop ${fmt(built.signal.stop)} (0,12%) · alvo 1 ${fmt(built.signal.tp1)} (RR 1:${built.rr1.toFixed(1)}) · alvo 2 ${fmt(built.signal.tp2)} (RR 1:${built.rr2.toFixed(1)}). ${built.signal.reason}`);
    await log(userId, "BTC", session.open ? "info" : "warn",
      session.open
        ? `${TEST_STRATEGY_NAME} — guarda de sessão: aprovada (dentro da janela de Brasília). Coerência aprovada, stop ${(built.stopPct * 100).toFixed(2)}% (máx. 1,5%), RR alvo 2 1:${built.rr2.toFixed(1)} (mín. 1:2), risco do dia livre (${risk.opsToday} operações, ${risk.lossesToday} losses), conta DEMO conferida (${demo.id}).`
        : `${TEST_STRATEGY_NAME} — guarda de sessão DESVIADA só para esta prova rotulada na DEMO (fora das janelas 04h–07h, 09h30–12h, 14h–17h; a Bit Action segue bloqueada fora de sessão). Todas as outras guardas valem: coerência aprovada, stop ${(built.stopPct * 100).toFixed(2)}% (máx. 1,5%), RR alvo 2 1:${built.rr2.toFixed(1)} (mín. 1:2), risco do dia livre, frescor da vela, claim único e conta DEMO conferida (${demo.id}).`);
    if (built.guardReasons.length > 0) {
      const reason = `${TEST_STRATEGY_NAME} não disparou: ${built.guardReasons.join(" ")} Nenhuma ordem foi enviada.`;
      await log(userId, "BTC", "warn", reason);
      await releaseTestClaim(userId, runId);
      return finish({ status: "bloqueada", reason, guardReasons: built.guardReasons });
    }

    const settings =
      (await loadSettings(userId)) ??
      { capital: null, riskPct: 1, autoConfig: true, enabled: true };
    // Serializa com as execuções da Bit Action e reconfere prova aberta +
    // guardas dentro da trava (nada abre duas vezes, limite não fura).
    const result = await withUserExecutionLock(userId, async () => {
      const open = await openTestManaged(userId);
      if (open) return null;
      const fresh = await getStrategyState(userId, { testStrategy: true });
      if (!fresh.canTrade) {
        return {
          ...notExecuted(fresh.reasons.join("; ")),
          guardReasons: fresh.reasons,
        } as ExecuteSignalResult & { guardReasons?: string[] };
      }
      return executeSignal(userId, built.signal, settings, undefined, {
        testStrategy: true,
        forcedAccountId: demo.id,
      });
    });
    if (result === null) {
      const open = await openTestManaged(userId);
      const reason = `${TEST_STRATEGY_NAME} já tem uma prova ativa (posição gerenciada #${open?.id ?? "—"}) — nada foi aberto de novo.`;
      await log(userId, "BTC", "warn", reason);
      return finish({
        ok: true,
        status: "ja_aberta",
        reason,
        managedId: open?.id ?? null,
        managedState: open?.state ?? null,
        contractIds: open?.contractIds ?? [],
      });
    }
    if (!result.executed) {
      const guardReasons =
        (result as { guardReasons?: string[] }).guardReasons ?? [result.reason];
      const reason = `${TEST_STRATEGY_NAME} não disparou: ${result.reason}. Nenhuma posição de prova foi aberta.`;
      await log(userId, "BTC", "warn", reason);
      await releaseTestClaim(userId, runId);
      return finish({ status: "bloqueada", reason, guardReasons, claimKey: built.signal.signalKey });
    }
    managedCreated = true;
    await query(
      `UPDATE terminal_test_strategy SET managed_position_id = $3, updated_at = now()
        WHERE user_id = $1 AND claim_run_id = $2`,
      [userId, runId, result.positionId],
    ).catch(() => undefined);
    const reason =
      result.contractIds.length > 0
        ? `${TEST_STRATEGY_NAME} ABRIU na DEMO pela estrutura autônoma: contrato(s) ${result.contractIds.map((id) => `#${id}`).join(" e ")} (operações ${result.operationIds.map((id) => `#${id}`).join(" e ")}), posição gerenciada #${result.positionId ?? "—"} sob monitoramento contínuo — parcial no alvo 1, break-even após 1:1, trailing e fechamento por tempo em até ${TEST_STRATEGY_MAX_HOLD_MS / 60000} min.`
        : `${TEST_STRATEGY_NAME} disparou na DEMO pela estrutura autônoma (operações ${result.operationIds.map((id) => `#${id}`).join(" e ")}, posição gerenciada #${result.positionId ?? "—"}); o monitoramento contínuo fecha por tempo em até ${TEST_STRATEGY_MAX_HOLD_MS / 60000} min.`;
    await log(userId, "BTC", "signal", reason);
    return finish({
      ok: true,
      status: "disparada",
      reason,
      claimKey: built.signal.signalKey,
      operationIds: result.operationIds,
      contractIds: result.contractIds,
      managedId: result.positionId,
      managedState: "open",
    });
  } catch (error) {
    const reason = `${TEST_STRATEGY_NAME} falhou antes de concluir: ${error instanceof Error ? error.message : "erro desconhecido"}.`;
    await log(userId, "BTC", "error", reason);
    if (!managedCreated) await releaseTestClaim(userId, runId);
    return finish({ status: "falhou", reason });
  }
}

// ---------------------------------------------------------------------------
// Cópia de teste — sessões alternáveis (18/12/2026): cópia fiel de Bit
// Action BTC/ETH e Sola Action SOL na MESMA estrutura (analyzeTimeframes
// com checklist 7/7/stop/RR idênticos -> guardas de risco -> claim ->
// 2 contratos -> posição gerenciada -> monitor). Só mudam: modo de
// sessão alternável (normal / janela de teste ~1min / sempre operável,
// só na cópia), DEMO forçada em camadas, teto duro de stake USD 4 e
// interruptor próprio (default desligada). SOL só analisa (sem Deriv,
// sem Binance na cópia). Originais nunca leem esta configuração.
// ---------------------------------------------------------------------------

export interface CopyTestVerdict {
  asset: string;
  strategy: string | null;
  verdict: string | null;
  summary: string | null;
  sessionOpen: boolean;
  createdAt: string | null;
}

export interface CopyTestOpenPosition {
  id: number | null;
  asset: string;
  direction: string;
  entry: number | null;
  tp1: number | null;
  tp2: number | null;
  contractIds: string[];
  openedAt: string | null;
}

export interface CopyTestState {
  name: string;
  enabled: boolean;
  sessionMode: CopySessionMode;
  sessionModeLabel: string;
  sessionOpen: boolean;
  sessionLabel: string;
  windowEndsAt: string | null;
  windowSecondsRemaining: number;
  /** Conta DEMO que a cópia usaria (null = sem demo na credencial). */
  accountId: string | null;
  stakeCapUsd: number;
  running: boolean;
  assets: ReturnType<typeof copyAssetTradability>[];
  openPositions: CopyTestOpenPosition[];
  lastVerdicts: CopyTestVerdict[];
  updatedAt: string | null;
}

interface CopyConfig {
  enabled: boolean;
  sessionMode: CopySessionMode;
  windowEndsAtMs: number | null;
  updatedAt: string | null;
}

const copyRunningUsers = new Set<string>();

async function loadCopyConfig(userId: UserId): Promise<CopyConfig> {
  const fallback: CopyConfig = {
    enabled: false,
    sessionMode: "normal",
    windowEndsAtMs: null,
    updatedAt: null,
  };
  if (!terminalDbAvailable()) return fallback;
  try {
    await ensureTerminalTables();
    const rows = await query<Row>(
      "SELECT enabled, session_mode, window_ends_at, updated_at FROM terminal_copy_test_strategy WHERE user_id = $1 LIMIT 1",
      [userId],
    );
    if (!rows || rows.length === 0) return fallback;
    const row = asRecord(rows[0]);
    const windowRaw = row.window_ends_at;
    const windowMs =
      windowRaw instanceof Date
        ? windowRaw.getTime()
        : Date.parse(String(windowRaw ?? ""));
    return {
      enabled: pickBool(row, ["enabled"]) ?? false,
      sessionMode: isCopySessionMode(row.session_mode) ? row.session_mode : "normal",
      windowEndsAtMs: Number.isFinite(windowMs) ? windowMs : null,
      updatedAt: dateValueToIso(row.updated_at),
    };
  } catch {
    return fallback;
  }
}

export async function getCopyTestState(userId: UserId): Promise<CopyTestState> {
  const config = await loadCopyConfig(userId);
  const session = evaluateCopySession({
    mode: config.sessionMode,
    windowEndsAtMs: config.windowEndsAtMs,
  });
  const cred = await loadDerivCredential(userId).catch(() => null);
  const demo = pickDemoAccount(cred?.accounts);

  let openPositions: CopyTestOpenPosition[] = [];
  let lastVerdicts: CopyTestVerdict[] = [];
  if (terminalDbAvailable()) {
    try {
      await ensureTerminalTables();
      const rows = await query<Row>(
        `SELECT * FROM terminal_positions
          WHERE user_id = $1 AND status = 'open' AND strategy LIKE $2
          ORDER BY opened_at DESC, id DESC LIMIT 10`,
        [userId, `${COPY_TEST_NAME}%`],
      );
      openPositions = (rows ?? []).map((raw) => {
        const row = asRecord(raw);
        const pos = rowToPosition(row);
        return {
          id: pickNumber(row, ["id"]),
          asset: pickString(row, ["asset"]) ?? pos?.asset ?? "—",
          direction: pos?.direction ?? "buy",
          entry: pos?.entryPrice ?? null,
          tp1: pos?.tp1Price ?? null,
          tp2: pos?.tp2Price ?? null,
          contractIds: pos?.contractIds ?? [],
          openedAt: dateValueToIso(row.opened_at),
        };
      });
    } catch {
      openPositions = [];
    }
    try {
      const rows = await query<Row>(
        `SELECT DISTINCT ON (asset)
                asset, strategy, verdict, summary, session_open, created_at
           FROM terminal_strategy_analyses
          WHERE user_id = $1 AND strategy LIKE $2
          ORDER BY asset, created_at DESC, id DESC`,
        [userId, `${COPY_TEST_NAME}%`],
      );
      lastVerdicts = (rows ?? []).map((raw) => {
        const row = asRecord(raw);
        return {
          asset: pickString(row, ["asset"]) ?? "—",
          strategy: pickString(row, ["strategy"]),
          verdict: pickString(row, ["verdict"]),
          summary: pickString(row, ["summary"]),
          sessionOpen: pickBool(row, ["session_open"]) ?? false,
          createdAt: dateValueToIso(row.created_at),
        };
      });
    } catch {
      lastVerdicts = [];
    }
  }

  return {
    name: COPY_TEST_NAME,
    enabled: config.enabled,
    sessionMode: config.sessionMode,
    sessionModeLabel: copySessionModeLabel(config.sessionMode),
    sessionOpen: session.open,
    sessionLabel: session.label,
    windowEndsAt: session.windowEndsAt,
    windowSecondsRemaining: session.windowSecondsRemaining,
    accountId: demo?.id ?? null,
    stakeCapUsd: COPY_TEST_STAKE_CAP_USD,
    running: copyRunningUsers.has(String(userId)),
    assets: ASSETS.map((asset) => copyAssetTradability(asset)),
    openPositions,
    lastVerdicts,
    updatedAt: config.updatedAt,
  };
}

/**
 * Alterna interruptor/modo da cópia com efeito IMEDIATO (próxima análise
 * já lê daqui; a rota dispara uma rodada da cópia na hora quando ligada)
 * e LOG visível de cada troca. Selecionar "janela-teste" (re)arma a
 * janela operável agora por ~1 minuto a partir deste instante.
 */
export async function setCopyTestConfig(
  userId: UserId,
  input: { enabled?: boolean; sessionMode?: CopySessionMode },
): Promise<CopyTestState> {
  await ensureTerminalTables();
  const current = await loadCopyConfig(userId);
  const enabled = input.enabled ?? current.enabled;
  const sessionMode = input.sessionMode ?? current.sessionMode;
  const windowEndsAtMs =
    sessionMode === "janela-teste"
      ? input.sessionMode === "janela-teste"
        ? Date.now() + COPY_TEST_WINDOW_MS
        : current.windowEndsAtMs
      : null;
  await query(
    `INSERT INTO terminal_copy_test_strategy (user_id, enabled, session_mode, window_ends_at, updated_at)
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (user_id) DO UPDATE SET
       enabled = EXCLUDED.enabled,
       session_mode = EXCLUDED.session_mode,
       window_ends_at = EXCLUDED.window_ends_at,
       updated_at = now()`,
    [
      userId,
      enabled,
      sessionMode,
      windowEndsAtMs === null ? null : new Date(windowEndsAtMs).toISOString(),
    ],
  );
  const session = evaluateCopySession({ mode: sessionMode, windowEndsAtMs });
  await log(userId, "BTC", "warn",
    `${COPY_TEST_NAME}: configuração alterada com efeito imediato — ` +
      `${enabled ? "LIGADA" : "DESLIGADA (interruptor próprio; nenhuma nova análise/execução da cópia, posição já aberta segue gerenciada)"}; ` +
      `modo de sessão: ${copySessionModeLabel(sessionMode)}; sessão da cópia agora: ${session.open ? "ABERTA" : "FECHADA"} (${session.label}). ` +
      `DEMO apenas, teto de stake USD ${COPY_TEST_STAKE_CAP_USD.toFixed(2)} no total, conta real intocada, estratégias originais inalteradas.`);
  return getCopyTestState(userId);
}

export interface AnalyzeCopyOptions {
  isAbandoned?: () => boolean;
  guardBlockReasons?: string[];
  circuitBreakerReason?: string;
}

/**
 * Análise de um ativo na CÓPIA: mesma analyzeTimeframes/checklist da
 * original (só a sessão vem do modo alternável), mesmas guardas de
 * risco do dia, execução DEMO com teto. SOL grava veredito e não executa.
 */
export async function analyzeCopyAsset(
  userId: UserId,
  assetInput: string,
  options: AnalyzeCopyOptions = {},
): Promise<AnalysisResult | null> {
  const asset = normalizeAsset(assetInput);
  if (!asset) return null;
  const strategy = copyStrategyName(asset);
  const now = new Date();
  const abandoned = (): boolean => options.isAbandoned?.() === true;

  const config = await loadCopyConfig(userId);
  if (!config.enabled) {
    await log(userId, asset, "warn",
      `${COPY_TEST_NAME} DESLIGADA — análise da cópia não disparou (interruptor próprio). Nenhuma ordem enviada.`);
    return null;
  }
  const session = evaluateCopySession({
    mode: config.sessionMode,
    windowEndsAtMs: config.windowEndsAtMs,
    now,
  });

  // Pré-checagem determinística antes da análise pesada (igual à original).
  let blockReasons = options.guardBlockReasons;
  if (blockReasons === undefined) {
    try {
      const state = await Promise.race([
        getStrategyState(userId, { copyTestSession: session }),
        new Promise<never>((_resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error("timeout de 20s lendo guardas de risco")),
            20 * 1000,
          );
          timer.unref?.();
        }),
      ]);
      blockReasons = deterministicBlockReasons(state, {
        maxOpsPerDay: MAX_OPS_PER_DAY,
        maxLossesPerDay: MAX_LOSSES_PER_DAY,
      });
    } catch (error) {
      blockReasons = [
        `guardas de risco não verificáveis (${error instanceof Error ? error.message : "erro desconhecido"}) — execução bloqueada por segurança`,
      ];
    }
  }
  // Modo alternado para aberto depois da leitura da rodada: guardas
  // recomputadas na hora (efeito imediato do toggle, sem esperar rodada).
  if (
    session.open &&
    blockReasons.some((r) => r.includes("sessão da cópia fechada"))
  ) {
    blockReasons = undefined;
    try {
      const state = await getStrategyState(userId, { copyTestSession: session });
      blockReasons = deterministicBlockReasons(state, {
        maxOpsPerDay: MAX_OPS_PER_DAY,
        maxLossesPerDay: MAX_LOSSES_PER_DAY,
      });
    } catch (error) {
      blockReasons = [
        `guardas de risco não verificáveis (${error instanceof Error ? error.message : "erro desconhecido"}) — execução bloqueada por segurança`,
      ];
    }
  }
  // Janela de teste pode ter expirado entre a leitura da rodada e agora.
  if (!session.open && !blockReasons.some((r) => r.includes("sessão da cópia"))) {
    blockReasons = [...blockReasons, `sessão da cópia fechada (${session.label})`];
  }
  const skipReasons = [
    ...blockReasons,
    ...(options.circuitBreakerReason ? [options.circuitBreakerReason] : []),
  ];
  if (skipReasons.length > 0) {
    return guardVerdictAnalysis(
      userId, asset, strategy, now, skipReasons, abandoned, session.open,
    );
  }

  let candles: TimeframeCandles;
  try {
    candles = await fetchCandles(asset, now);
  } catch (error) {
    await log(userId, asset, "error",
      `${COPY_TEST_NAME}: falha ao buscar candles (${error instanceof Error ? error.message : "erro"}) — análise da cópia abortada neste ciclo`);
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
    sessionOverride: session,
  });
  // Rotula como cópia sem tocar na lógica: estratégia, chave de claim
  // (independente da original) e motivo carregam modo/DEMO/teto.
  analysis.strategy = strategy;
  analysis.summary =
    `[${COPY_TEST_NAME} · ${copySessionModeLabel(config.sessionMode)} · DEMO · teto USD ${COPY_TEST_STAKE_CAP_USD.toFixed(2)}] ` +
    analysis.summary;
  if (analysis.signal) {
    analysis.signal = {
      ...analysis.signal,
      strategy,
      signalKey: copySignalKey(analysis.signal.signalKey, config.sessionMode),
      reason:
        `[${COPY_TEST_NAME} · ${copySessionModeLabel(config.sessionMode)} · conta DEMO · teto USD ${COPY_TEST_STAKE_CAP_USD.toFixed(2)}] ` +
        analysis.signal.reason,
    };
  }

  if (abandoned()) {
    console.warn(`[terminal][${asset}] tentativa da cópia abandonada descartada antes de gravar/executar`);
    return analysis;
  }

  await log(userId, asset, "info",
    `${strategy}: fonte ${candles.source}; candles fechados 4H=${candles.h4.length} 1H=${candles.h1.length} 15M=${candles.m15.length} 5M=${candles.m5.length} 1M=${candles.m1.length}; payload compacto ~${Math.round(compactPayloadBytes(candles) / 1024)} KB; preço ${fmt(analysis.price)}`);
  await log(userId, asset, "info",
    `sessão da cópia: ${session.open ? `ABERTA (${session.label})` : `FECHADA (${session.label})`} — modo ${copySessionModeLabel(config.sessionMode)}; original segue nas sessões normais`);
  await log(userId, asset, "info", `viés: ${analysis.bias ?? "neutro"} — ${analysis.summary}`);
  for (const item of analysis.checklist) {
    await log(userId, asset, "info",
      `checklist cópia [${item.ok ? "SIM" : "NÃO"}] ${item.label} — ${item.detail}`);
  }
  if (analysis.signal) {
    await log(userId, asset, "signal", `SINAL CÓPIA: ${analysis.signal.reason}`);
  } else {
    await log(userId, asset, "info",
      `sem sinal na cópia: ${analysis.missingTrigger ?? analysis.verdict}`);
  }
  if (abandoned()) return analysis;
  await storeAnalysis(userId, asset, strategy, analysis);

  const signal = analysis.signal;
  if (!signal) {
    await log(userId, asset, "info",
      `resultado final cópia: ${analysis.verdict} — nenhuma ordem enviada`);
    return analysis;
  }

  const tradability = copyAssetTradability(asset);
  if (!tradability.tradable) {
    await log(userId, asset, "warn",
      `sinal válido na cópia SEM execução: ${tradability.reason}`);
    return analysis;
  }
  if (abandoned()) return analysis;

  // Guardas frescas + sessão da cópia ainda aberta + conta DEMO, tudo
  // reconferido dentro da trava de execução (janela de ~1min pode
  // expirar entre o sinal e a ordem: expirada = sem ordem).
  const settings =
    (await loadSettings(userId)) ??
    { capital: null, riskPct: 1, autoConfig: true, enabled: true };
  const executed = await withUserExecutionLock(userId, async () => {
    if (abandoned()) {
      await log(userId, asset, "warn",
        `${COPY_TEST_NAME}: execução abortada — tentativa abandonada por timeout/rodada substituída, nenhuma ordem enviada`);
      return false;
    }
    const freshConfig = await loadCopyConfig(userId);
    if (!freshConfig.enabled) {
      await log(userId, asset, "warn",
        `${COPY_TEST_NAME} desligada durante a análise — sinal não executado, nenhuma ordem enviada`);
      return false;
    }
    const freshSession = evaluateCopySession({
      mode: freshConfig.sessionMode,
      windowEndsAtMs: freshConfig.windowEndsAtMs,
    });
    if (!freshSession.open) {
      await log(userId, asset, "warn",
        `${COPY_TEST_NAME}: sessão da cópia fechou antes da ordem (${freshSession.label}) — sinal não executado, nenhuma ordem enviada`);
      return false;
    }
    const freshState = await getStrategyState(userId, {
      copyTestSession: freshSession,
    });
    if (!freshState.canTrade) {
      await log(userId, asset, "warn",
        `sinal da cópia BLOQUEADO pelas guardas: ${freshState.reasons.join("; ")}`);
      return false;
    }
    const cred = await loadDerivCredential(userId);
    const demo = pickDemoAccount(cred?.accounts);
    const guardReasons = copyGuardReasons(signal, demo?.id ?? null);
    if (!cred || !demo || guardReasons.length > 0) {
      await log(userId, asset, "error",
        `${COPY_TEST_NAME} não disparou: ${guardReasons.join(" ") || "nenhuma conta DEMO na credencial Deriv"} Nenhuma ordem enviada.`);
      return false;
    }
    return (
      await executeSignal(userId, signal, settings, options.isAbandoned, {
        copyTest: true,
        forcedAccountId: demo.id,
      })
    ).executed;
  });
  await log(userId, asset, executed ? "signal" : "warn",
    `resultado final cópia: ${executed ? "SINAL EXECUTADO NA DEMO (teto USD " + COPY_TEST_STAKE_CAP_USD.toFixed(2) + ")" : "sinal não executado (ver motivo acima)"}`);
  return analysis;
}

export interface CopyTestRun {
  ok: boolean;
  started: boolean;
  reason: string;
  state: CopyTestState;
}

/**
 * Dispara uma rodada da cópia AGORA (BTC -> ETH -> SOL em sequência, com
 * timeout/retry/breaker por símbolo e fallback determinístico — mesmo
 * caminho robusto da rodada automática). Retorna na hora com o estado;
 * a rodada roda em segundo plano e os vereditos/logs aparecem na aba.
 * É o que torna a janela de teste de ~1min operável de verdade.
 */
export async function startCopyTestRun(
  userId: UserId,
  asset?: AssetCode,
): Promise<CopyTestRun> {
  const state = await getCopyTestState(userId);
  if (!state.enabled) {
    const reason = `${COPY_TEST_NAME} DESLIGADA — ligue o interruptor da cópia para rodar. Nenhuma ordem enviada.`;
    await log(userId, asset ?? "BTC", "warn", reason);
    return { ok: false, started: false, reason, state };
  }
  const key = String(userId);
  if (copyRunningUsers.has(key)) {
    return {
      ok: true,
      started: false,
      reason: `${COPY_TEST_NAME} já está rodando — acompanhe os vereditos/logs na aba.`,
      state,
    };
  }
  const assets = asset ? [asset] : ASSETS;
  const reason =
    `${COPY_TEST_NAME} rodando agora (${assets.join(" -> ")}), modo ${state.sessionModeLabel}, ` +
    `sessão da cópia ${state.sessionOpen ? "ABERTA" : "FECHADA"} (${state.sessionLabel}), ` +
    `DEMO apenas, teto USD ${COPY_TEST_STAKE_CAP_USD.toFixed(2)}.`;
  await log(userId, assets[0], "warn", reason);
  void runCopyAssets(userId, assets, {
    roundDeadlineMs:
      Date.now() + assets.length * (ANALYSIS_TIMEOUT_MS + ANALYSIS_RETRY_TIMEOUT_MS + 5000),
    generation: analysisRoundGeneration,
    manual: true,
  }).catch((error) => {
    console.error("[terminal] erro na rodada manual da cópia:", error instanceof Error ? error.message : error);
  });
  return { ok: true, started: true, reason, state: await getCopyTestState(userId) };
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
  /** Conta onde abriu (prova DEMO só fecha nela); null em linhas antigas. */
  accountId: string | null;
  openedAtMs: number | null;
}

// Estado em memória que sobrevive a falha de UPDATE no banco: impede fechar
// a mesma posição duas vezes e nunca deixa o stop piorar entre ciclos.
const positionOverrides = new Map<
  string,
  {
    stopPrice: number;
    partialDone: boolean;
    breakevenDone: boolean;
    closed: boolean;
    /** entrySpot real já reconciliado (entrada/TP/SL) nesta sessão. */
    entryReconciled?: boolean;
  }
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
    accountId: pickString(row, ["account_id", "accountId"]),
    openedAtMs: (() => {
      const raw = row.opened_at ?? row.openedAt;
      const ms = raw instanceof Date ? raw.getTime() : Date.parse(String(raw ?? ""));
      return Number.isFinite(ms) ? ms : null;
    })(),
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
function estimatePnl(
  pos: ManagedPosition,
  exitPrice: number,
  fraction: number,
  riskDistanceOverride?: number,
): number {
  const dir = pos.direction === "buy" ? 1 : -1;
  const move = dir * (exitPrice - pos.entryPrice);
  if (isTestStrategyPosition(pos)) {
    // Prova: stake fixo x100 — PnL real é stake x multiplicador x
    // movimento%, não stake inteiro no stop (stop de 0,12% = USD 0,48).
    return pos.entryPrice > 0
      ? round2(pos.stake * fraction * TEST_STRATEGY_MULTIPLIER * (move / pos.entryPrice))
      : 0;
  }
  if (pos.broker === "binance" && pos.quantity !== null && pos.quantity > 0) {
    return round2(pos.quantity * fraction * move);
  }
  // Deriv multiplicador: stake dimensionado para o stop consumir ~o stake,
  // então PnL ≈ stake fechado x (movimento / distância do stop original).
  // Quem moveu o stop neste ciclo (parcial/break-even/trailing) passa a
  // distância de antes da transição: com stop em break-even ela seria 0
  // e o PnL do fechamento forçado do mesmo ciclo sairia zerado.
  const riskDistance = riskDistanceOverride ?? Math.abs(pos.entryPrice - pos.stopPrice);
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
    entryPrice?: number;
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
         entry_price = COALESCE($9, entry_price),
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
        fields.entryPrice ?? null,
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
  riskDistanceOverride?: number,
): Promise<boolean> {
  try {
    if (
      (isCopyTestPosition(pos) ||
        isTestStrategyPosition(pos) ||
        isOriginalOverridePosition(pos)) &&
      pos.broker !== "deriv"
    ) {
      throw new Error(
        "posição DEMO de teste/cópia/override fora da Deriv — fechamento recusado, Binance nunca é usada por ela",
      );
    }
    if (pos.broker === "deriv") {
      const cred = await loadDerivCredential(pos.userId);
      if (!cred) throw new Error("credencial Deriv não encontrada para fechar posição");
      // Fecha na conta onde abriu, não na selecionada agora (trocar
      // demo/real no painel não pode mandar o sell para a conta errada).
      // Prova de teste: só fecha com account_id DEMO gravado — sem ele
      // ou com conta real, recusa em vez de tocar a conta real.
      const demoOnlyLabel = isOriginalOverridePosition(pos)
        ? ORIGINAL_OVERRIDE_NAME
        : isCopyTestPosition(pos)
          ? COPY_TEST_NAME
          : isTestStrategyPosition(pos)
            ? TEST_STRATEGY_NAME
            : null;
      if (demoOnlyLabel && !isDemoAccountId(pos.accountId)) {
        throw new Error(
          `${demoOnlyLabel}: fechamento recusado — posição sem conta DEMO gravada (${pos.accountId ?? "sem account_id"}); a conta real nunca é tocada.`,
        );
      }
      // Override: só fecha EXATAMENTE na DEMO exigida gravada na abertura.
      if (
        isOriginalOverridePosition(pos) &&
        pos.accountId !== ORIGINAL_OVERRIDE_ACCOUNT_ID
      ) {
        throw new Error(
          `${ORIGINAL_OVERRIDE_NAME}: fechamento recusado — posição gravada fora da conta DEMO ${ORIGINAL_OVERRIDE_ACCOUNT_ID} (${pos.accountId ?? "sem account_id"}); a conta real nunca é tocada.`,
        );
      }
      const accountId = pos.accountId ?? (await resolveDerivAccount(cred));
      if (!accountId) throw new Error("conta Deriv não resolvida para fechar posição");
      // Parcial fecha o 1º contrato (o do TP1); fechamento total fecha os
      // restantes (se a parcial já saiu, só o 2º).
      const remaining = pos.partialDone ? pos.contractIds.slice(1) : pos.contractIds;
      const toClose = fraction < 1 ? remaining.slice(0, 1) : remaining;
      if (toClose.length === 0) throw new Error("sem contract_id para fechar na Deriv");
      const sellFn = derivSell as AnyFn;
      for (const contractId of toClose) {
        // Liquidação confirmada (19/12/2026): parcial/fechamento só conta
        // com evidência da corretora — sold_for da venda, transação de
        // venda no statement ou contrato vendido no detalhe. Se o TP da
        // corretora liquidou antes, o sell falha ("já fechado") mas a
        // evidência confirma; sem evidência, lança e o monitor tenta de
        // novo — nunca marca partial_done só pelo preço no alvo.
        let confirmed = false;
        try {
          const sold = asRecord(
            await sellFn(cred.pat, cred.appId, accountId, { contractId, price: 0 }),
          );
          confirmed = partialLiquidationConfirmed({
            soldFor: pickNumber(sold, ["sold_for", "soldFor"]),
            balanceAfter: pickNumber(sold, ["balance_after", "balanceAfter"]),
          });
        } catch (sellError) {
          const detail = asRecord(
            await (derivContractDetail as AnyFn)(
              cred.pat, cred.appId, accountId, contractId,
            ).catch(() => ({})),
          );
          const txs = (await (derivStatement as AnyFn)(
            cred.pat, cred.appId, accountId, 50,
          ).catch(() => [])) as unknown[];
          const sellTx = (Array.isArray(txs) ? txs : [])
            .map((t) => asRecord(t))
            .find(
              (t) =>
                String(t.contract_id ?? t.contractId ?? "") === String(contractId) &&
                String(t.action_type ?? t.actionType ?? "").toLowerCase() === "sell",
            );
          confirmed = partialLiquidationConfirmed({
            isSold: pickNumber(detail, ["is_sold", "isSold"]),
            status: pickString(detail, ["status"]),
            sellPrice: pickNumber(detail, ["sell_price", "sellPrice"]),
            statementSellAmount: sellTx
              ? pickNumber(sellTx, ["amount"])
              : null,
            statementBalanceAfter: sellTx
              ? pickNumber(sellTx, ["balance_after", "balanceAfter"])
              : null,
          });
          if (!confirmed) throw sellError;
          await log(pos.userId, pos.asset, "info",
            `contrato #${contractId} já liquidado na Deriv (TP/stop da corretora) — liquidação confirmada no statement/detalhe, parcial conta a partir da evidência, não do preço`);
        }
        if (!confirmed) {
          throw new Error(
            `venda do contrato #${contractId} sem liquidação confirmada (sem sold_for/statement/contrato vendido) — parcial NÃO marcada`,
          );
        }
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

  const pnl = estimatePnl(pos, exitPrice, fraction, riskDistanceOverride);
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
      entryReconciled: override?.entryReconciled,
    });
  };

  // Reconciliação do fill real (19/12/2026): posição gravada com entrada
  // teórica (legado ou recálculo pós-fill falhou) é corrigida pelo
  // entrySpot do contrato A/B — entrada gerenciada, break-even/1R e
  // TP/SL em valor passam a partir do fill real, alvos/stop absolutos.
  if (
    pos.broker === "deriv" &&
    !pos.partialDone &&
    pos.contractIds.length > 0 &&
    !override?.entryReconciled
  ) {
    try {
      const cred = await loadDerivCredential(pos.userId);
      const accountId = pos.accountId ?? (cred ? await resolveDerivAccount(cred) : null);
      if (cred && accountId) {
        void warmDerivChannelForUser(pos.userId);
        const targets = [pos.tp1Price, pos.tp2Price];
        const spots: number[] = [];
        for (let i = 0; i < Math.min(2, pos.contractIds.length); i++) {
          const spot = await reconcileContractToEntrySpot({
            userId: pos.userId,
            cred,
            accountId,
            contractId: pos.contractIds[i],
            asset: pos.asset,
            direction: pos.direction,
            halfStake: round2(pos.stake / 2),
            multiplier: isTestStrategyPosition(pos) ? TEST_STRATEGY_MULTIPLIER : 100,
            targetPrice: targets[i],
            stopPrice: pos.stopPrice,
            theoreticalEntry: pos.entryPrice,
          });
          if (spot !== null) spots.push(spot);
        }
        if (spots.length > 0) {
          const realEntry = spots.reduce((a, b) => a + b, 0) / spots.length;
          if (Math.abs(realEntry - pos.entryPrice) / pos.entryPrice > 0.0001) {
            await log(pos.userId, pos.asset, "info",
              `entrada gerenciada corrigida da teórica ${fmt(pos.entryPrice)} p/ entrySpot real ${fmt(realEntry)} — break-even/1R/trailing e TP/SL recalculados do fill`);
            pos.entryPrice = realEntry;
            await updatePositionRow(pos, { entryPrice: realEntry });
          }
          positionOverrides.set(key, {
            stopPrice: pos.stopPrice,
            partialDone: pos.partialDone,
            breakevenDone: pos.breakevenDone,
            closed: false,
            entryReconciled: true,
          });
        }
      }
    } catch {
      // Reconciliação é best-effort por ciclo; monitor segue protegendo.
    }
  }

  const dir = pos.direction === "buy" ? 1 : -1;
  const riskDistance = Math.abs(pos.entryPrice - pos.stopPrice);
  const moved = dir * (price - pos.entryPrice);
  const stopHit = dir * (price - pos.stopPrice) <= 0;
  const tp2Hit = dir * (price - pos.tp2Price) >= 0;
  const tp1Hit = dir * (price - pos.tp1Price) >= 0;
  // Estratégia de Teste roda fora de sessão de propósito: o fim de sessão
  // NÃO fecha a prova; quem fecha é o relógio de 4min (depois das
  // transições parcial/break-even/trailing do mesmo ciclo).
  const isTest = isTestStrategyPosition(pos);
  const timeClose = isTest && testTimeCloseDue(pos.openedAtMs);
  // Cópia aberta em janela-teste/sempre-operável: o fim da janela NÃO
  // força fechamento (quem fecha é stop/TP/trailing, como na original
  // dentro da sessão). Cópia em modo normal fecha 5min antes do fim da
  // sessão, idêntico à original.
  const copyMode = isCopyTestPosition(pos) ? copyModeFromKey(pos.signalKey) : null;
  // Posição aberta sob o override: fecha 5min antes do fim de sessão do
  // override (maior entre fim da janela, abertura+15min e fim da janela
  // padrão, embutido na signalKey) — expirar/restaurar o override não
  // fecha a posição na hora; stop/TP/trailing seguem mandando até lá.
  const overrideSessionEndMs = isOriginalOverridePosition(pos)
    ? (originalOverrideSessionEndFromKey(pos.signalKey) ??
      (pos.openedAtMs !== null ? pos.openedAtMs + 15 * 60_000 : null))
    : null;
  const sessionEnding = isOriginalOverridePosition(pos)
    ? overrideSessionEndMs !== null &&
      Date.now() >= overrideSessionEndMs - CLOSE_BEFORE_SESSION_END_MIN * 60_000
    : isTest || (copyMode !== null && copyMode !== "normal")
      ? false
      : !session.open || session.minutesToClose <= CLOSE_BEFORE_SESSION_END_MIN;

  // Ordem do ciclo (monitorOrder.ts): stop fecha tudo; parcial TP1 /
  // break-even / trailing ANTES do fechamento forçado (TP2 ou fim de
  // sessão), que fecha o restante no mesmo ciclo. Antes o forçado
  // disparava primeiro e retornava, pulando as transições.
  const plan = planMonitorActions({
    stopHit, tp1Hit, tp2Hit, sessionEnding, timeClose,
    partialDone: pos.partialDone, breakevenDone: pos.breakevenDone,
    moved, riskDistance,
  });
  const forcedClose = plan.includes("forced-close");
  const forcedReason = tp2Hit
    ? `TP2 atingido em ${fmt(pos.tp2Price)}`
    : timeClose
      ? `tempo máximo da ${TEST_STRATEGY_NAME} atingido (${TEST_STRATEGY_MAX_HOLD_MS / 60000} min) — fechamento automático de prova na DEMO`
      : isOriginalOverridePosition(pos)
        ? "fechamento 5min antes do fim da janela de teste do override temporário da Bit Action original"
        : "fechamento 5min antes do fim da sessão";

  // Fechamento total no stop: proteção máxima, nenhuma transição antes.
  if (plan.includes("close-stop")) {
    const reason = `stop atingido em ${fmt(pos.stopPrice)}`;
    const fraction = pos.partialDone ? 0.5 : 1;
    const closed = await closePositionFraction(pos, fraction, price, reason, riskDistance);
    if (closed) {
      remember(true);
      await updatePositionRow(pos, {
        status: "closed",
        currentPrice: price,
        pnl: estimatePnl(pos, price, fraction, riskDistance) + (pos.partialDone ? estimatePnl(pos, pos.tp1Price, 0.5, riskDistance) : 0),
        closeReason: reason,
      });
    }
    return;
  }

  // Parcial de 50% no TP1 + break-even (TP1 ~1,5R já passou de 1:1).
  // Com fechamento forçado no mesmo ciclo, não retorna: o forçado abaixo
  // fecha o restante (ou tudo, se a parcial falhar na corretora).
  if (plan.includes("partial-tp1")) {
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
        `parcial realizada com liquidação confirmada na corretora; stop movido para break-even ${fmt(pos.stopPrice)} (entrySpot real)`);
    }
    if (!forcedClose) return;
  }

  // Break-even após andar 1:1 a favor.
  if (plan.includes("breakeven")) {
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
  if (plan.includes("trailing")) {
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

  // Fechamento forçado (TP2 ou 5min antes do fim da sessão): depois das
  // transições acima, fecha o restante no mesmo ciclo. riskDistance é a
  // de antes das transições, para o PnL estimado não zerar/inflar com o
  // stop já em break-even/trailing.
  if (forcedClose) {
    const fraction = pos.partialDone ? 0.5 : 1;
    const closed = await closePositionFraction(pos, fraction, price, forcedReason, riskDistance);
    if (closed) {
      remember(true);
      await updatePositionRow(pos, {
        status: "closed",
        currentPrice: price,
        pnl: estimatePnl(pos, price, fraction, riskDistance) + (pos.partialDone ? estimatePnl(pos, pos.tp1Price, 0.5, riskDistance) : 0),
        closeReason: forcedReason,
      });
    }
    return;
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
  const mirrorCache = new Map<string, boolean>();
  const priceCache = new Map<AssetCode, number | null>();
  const m5Cache = new Map<AssetCode, Candle[]>();
  for (const rawRow of rows) {
    try {
      const pos = rowToPosition(asRecord(rawRow));
      if (!pos) continue;
      // Modo espelho: posição é gerida pelo interno; Aura não fecha nem move stop.
      const mirrorKey = String(pos.userId);
      if (!mirrorCache.has(mirrorKey)) {
        mirrorCache.set(mirrorKey, await isMirrorMode(Number(pos.userId)));
      }
      if (mirrorCache.get(mirrorKey)) continue;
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
// Loops do engine (análise 24h a cada 15min, watchdog, monitoramento)
// ---------------------------------------------------------------------------

let analysisRunning = false;
let analysisRoundGeneration = 0;
let analysisRoundStartedAtMs: number | null = null;
let lastRoundStartedAtMs: number | null = null;
let lastRoundCompletedAtMs: number | null = null;
let lastRoundError: string | null = null;
let analysisRecoveries = 0;
let masterKeyMissingLogged = false;
// Circuit breaker da análise pesada POR SÍMBOLO (18/12/2026; antes
// global): BTC estourando timeout não pula ETH/SOL nem a cópia.
const analysisCircuitBreaker = new PerSymbolCircuitBreaker();

let monitorRunning = false;
let monitorLastCycleAtMs: number | null = null;

let analysisTimer: ReturnType<typeof setInterval> | null = null;
let monitorTimer: ReturnType<typeof setInterval> | null = null;
let watchdogTimer: ReturnType<typeof setInterval> | null = null;
let channelWarmTimer: ReturnType<typeof setInterval> | null = null;
let channelWarmRunning = false;
let channelWarmLastCycleAtMs: number | null = null;

function toIso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

function dateValueToIso(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  }
  if (typeof value === "string" || typeof value === "number") {
    const parsed = new Date(value);
    return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
  }
  return null;
}

type AnalysisKind = "original" | "copia";

function breakerKey(kind: AnalysisKind, asset: AssetCode): string {
  return kind === "copia" ? `copia:${asset}` : asset;
}

/**
 * Fallback determinístico gravado quando a análise pesada falha de vez
 * (18/12/2026): veredito sem sinal + resumo dos candles leves, com teto
 * próprio de 8s para o fallback não virar outro timeout. Nunca executa.
 */
async function storeFallbackVerdict(
  userId: UserId,
  asset: AssetCode,
  kind: AnalysisKind,
  failureReason: string,
): Promise<void> {
  const strategy =
    kind === "copia" ? copyStrategyName(asset) : strategyForAsset(asset);
  let summary;
  try {
    const candles = await Promise.race([
      fetchCandles(asset, new Date(), LIGHT_CANDLE_LIMITS),
      new Promise<never>((_resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("timeout de 8s no resumo do fallback")),
          8000,
        );
        timer.unref?.();
      }),
    ]);
    summary = summarizeCandles(candles);
  } catch {
    summary = summarizeCandles({ h4: [], h1: [], m15: [], m5: [], m1: [] });
  }
  let sessionOpen = isSessionOpen(new Date()).open;
  if (kind === "original" && isOverrideAsset(asset)) {
    const overrideState = await readOriginalOverrideState(userId).catch(() => null);
    if (overrideState) {
      sessionOpen = evaluateOriginalSession(overrideState).open;
    }
  }
  if (kind === "copia") {
    const config = await loadCopyConfig(userId).catch(() => null);
    if (config) {
      sessionOpen = evaluateCopySession({
        mode: config.sessionMode,
        windowEndsAtMs: config.windowEndsAtMs,
      }).open;
    }
  }
  const analysis = buildFallbackVerdict({
    asset,
    sessionOpen,
    failureReason,
    summary,
    strategyOverride: strategy,
  });
  await log(userId, asset, "error",
    `fallback determinístico ${strategy} ${asset}: análise pesada indisponível (${failureReason}) — veredito sem sinal gravado, nenhuma ordem enviada, próxima rodada sonda de novo`);
  await storeAnalysis(userId, asset, strategy, analysis);
}

/**
 * Uma tentativa de análise com timeout duro. Ao estourar, a tentativa é
 * marcada abandonada: se o await travado (DB/log/corretora sem timeout)
 * um dia destravar, a análise descarta antes de gravar/executar e
 * executeSignal reconfere antes do claim — retry nunca duplica ordem.
 * Rodada manual da cópia não é abandonada pela geração da rodada
 * automática (só pelo próprio timeout).
 */
async function analyzeAttempt(
  userId: UserId,
  asset: AssetCode,
  kind: AnalysisKind,
  timeoutMs: number,
  roundGeneration: number,
  allowExecution: boolean,
  guardBlockReasons: string[],
  circuitBreakerReason?: string,
  manual = false,
): Promise<AnalysisResult | null> {
  const token = { abandoned: false };
  const isAbandoned = (): boolean =>
    token.abandoned ||
    (!manual && roundGeneration !== analysisRoundGeneration);
  const attempt =
    kind === "copia"
      ? analyzeCopyAsset(userId, asset, {
          isAbandoned,
          guardBlockReasons,
          circuitBreakerReason,
        })
      : analyzeAsset(userId, asset, {
          isAbandoned,
          allowExecution,
          executionBlockReason: allowExecution
            ? undefined
            : "modo espelho ligado — quem executa é o ambiente interno (fonte única); Aura pública só analisa e grava",
          guardBlockReasons,
          circuitBreakerReason,
        });
  // A tentativa abandonada pode rejeitar muito depois do timeout.
  void attempt.catch(() => undefined);

  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      attempt,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          token.abandoned = true;
          const error = new Error(
            `timeout de ${Math.round(timeoutMs / 1000)}s analisando ${kind === "copia" ? "cópia " : ""}${asset}`,
          );
          error.name = "AnalysisTimeoutError";
          reject(error);
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Uma tarefa por vez (sequencial, sem contenção paralela): 45s + 1 retry
 * de 30s após jitter, dentro do prazo JUSTO da tarefa (fatia do
 * orçamento da rodada — um símbolo travando não come o tempo dos
 * outros). Falha final grava fallback determinístico e alimenta o
 * breaker DAQUELE símbolo. Nunca lança.
 */
async function analyzeWithRetry(input: {
  userId: UserId;
  asset: AssetCode;
  kind: AnalysisKind;
  taskDeadlineMs: number;
  roundGeneration: number;
  allowExecution: boolean;
  guardBlockReasons: string[];
  circuitBreakerReason?: string;
  manual?: boolean;
}): Promise<boolean> {
  const { userId, asset, kind } = input;
  const label = kind === "copia" ? `cópia ${asset}` : asset;
  const attemptTimeouts = [ANALYSIS_TIMEOUT_MS, ANALYSIS_RETRY_TIMEOUT_MS];
  let lastFailure = "sem resultado";
  for (let attemptIndex = 0; attemptIndex < attemptTimeouts.length; attemptIndex++) {
    if (attemptIndex > 0) {
      const jitterMs = retryJitterMs();
      if (input.taskDeadlineMs - Date.now() > jitterMs) {
        await new Promise((resolve) => setTimeout(resolve, jitterMs));
      }
    }
    const remainingMs = input.taskDeadlineMs - Date.now();
    if (remainingMs <= 0) {
      lastFailure = `orçamento justo da tarefa esgotado antes de analisar ${label}`;
      console.error(`[terminal] ${lastFailure} — fallback determinístico`);
      break;
    }
    try {
      const result = await analyzeAttempt(
        userId,
        asset,
        kind,
        Math.min(attemptTimeouts[attemptIndex], remainingMs),
        input.roundGeneration,
        input.allowExecution,
        input.guardBlockReasons,
        input.circuitBreakerReason,
        input.manual,
      );
      if (result !== null) return true;
      lastFailure = `análise de ${label} sem resultado (candles indisponíveis)`;
      if (attemptIndex === 0) {
        console.error(
          `[terminal] ${lastFailure}; retry de ${ANALYSIS_RETRY_TIMEOUT_MS / 1000}s após jitter`,
        );
        continue;
      }
    } catch (error) {
      lastFailure = error instanceof Error ? error.message : "erro desconhecido";
      if (attemptIndex === 0) {
        console.error(
          `[terminal] ${lastFailure}; retry de ${ANALYSIS_RETRY_TIMEOUT_MS / 1000}s após jitter para ${label} (tentativa anterior abandonada, sem execução tardia)`,
        );
        continue;
      }
      console.error(`[terminal] erro analisando ${label}: ${lastFailure}`);
    }
  }
  if (input.roundGeneration === analysisRoundGeneration) {
    lastRoundError = `${label}: ${lastFailure}`;
  }
  // Rodada nunca fica sem veredito do ativo: fallback determinístico
  // (sem sinal/sem ordem), isolado por símbolo.
  await storeFallbackVerdict(userId, asset, kind, lastFailure).catch(() => undefined);
  return false;
}

/** Guardas determinísticas de um usuário p/ original ou cópia (1 leitura).
 * Original é por ativo: BTC/ETH leem o override temporário; SOL nunca —
 * a sessão efetiva do override não pode liberar a Sola/Binance. */
async function guardReasonsFor(
  userId: UserId,
  kind: AnalysisKind,
  asset?: AssetCode,
): Promise<{ mirrorMode: boolean; guardBlockReasons: string[] }> {
  try {
    const copySession =
      kind === "copia"
        ? await loadCopyConfig(userId).then((config) =>
            evaluateCopySession({
              mode: config.sessionMode,
              windowEndsAtMs: config.windowEndsAtMs,
            }),
          )
        : undefined;
    const overrideSession =
      kind === "original" && asset !== undefined && isOverrideAsset(asset)
        ? evaluateOriginalSession(await readOriginalOverrideState(userId))
        : undefined;
    const state = await Promise.race([
      getStrategyState(
        userId,
        copySession
          ? { copyTestSession: copySession }
          : overrideSession
            ? { originalOverrideSession: overrideSession }
            : undefined,
      ),
      new Promise<never>((_resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("timeout de 20s lendo guardas de risco")),
          20 * 1000,
        );
        timer.unref?.();
      }),
    ]);
    return {
      mirrorMode: state.mirrorMode,
      guardBlockReasons: deterministicBlockReasons(state, {
        maxOpsPerDay: MAX_OPS_PER_DAY,
        maxLossesPerDay: MAX_LOSSES_PER_DAY,
      }),
    };
  } catch (error) {
    return {
      mirrorMode: true, // na dúvida, não executa
      guardBlockReasons: [
        `guardas de risco não verificáveis (${error instanceof Error ? error.message : "erro desconhecido"}) — execução bloqueada por segurança`,
      ],
    };
  }
}

/**
 * Roda as tarefas de um tipo (original ou cópia) para um usuário:
 * sequencial BTC -> ETH -> SOL, prazo justo por tarefa, breaker por
 * símbolo, fallback por ativo. Retorna quantas tarefas restam no
 * orçamento global (para a alocação justa entre usuários/tipos).
 */
async function runAssetTasks(input: {
  userId: UserId;
  kind: AnalysisKind;
  assets: AssetCode[];
  roundDeadlineMs: number;
  generation: number;
  tasksRemaining: number;
  manual?: boolean;
}): Promise<number> {
  let tasksRemaining = input.tasksRemaining;
  // Guardas por grupo de sessão: cópia = sessão da cópia p/ todos;
  // original BTC/ETH = padrão OU override; original SOL = só padrão.
  const guardCache = new Map<
    string,
    { mirrorMode: boolean; guardBlockReasons: string[] }
  >();
  const guardsForAsset = async (asset: AssetCode) => {
    const group =
      input.kind === "copia" ? "copia" : isOverrideAsset(asset) ? "bit" : "sola";
    const cached = guardCache.get(group);
    if (cached) return cached;
    const fresh = await guardReasonsFor(input.userId, input.kind, asset);
    guardCache.set(group, fresh);
    return fresh;
  };
  for (const asset of input.assets) {
    const { mirrorMode, guardBlockReasons } = await guardsForAsset(asset);
    if (!input.manual && input.generation !== analysisRoundGeneration) {
      return tasksRemaining; // watchdog substituiu a rodada
    }
    const key = breakerKey(input.kind, asset);
    const breakerOpen = analysisCircuitBreaker.shouldSkip(key, input.generation);
    const circuitBreakerReason = breakerOpen
      ? `circuit breaker de ${asset} aberto após falhas consecutivas deste símbolo — veredito determinístico nesta rodada, half-open na próxima (outros símbolos não são pulados)`
      : undefined;
    if (breakerOpen) {
      console.error(
        `[terminal] circuit breaker de ${key} aberto: análise pesada pulada só neste símbolo, veredito determinístico`,
      );
    }
    const taskDeadlineMs = allocateTaskDeadlineMs({
      nowMs: Date.now(),
      roundDeadlineMs: input.roundDeadlineMs,
      tasksRemaining,
    });
    tasksRemaining = Math.max(0, tasksRemaining - 1);
    const ok = await analyzeWithRetry({
      userId: input.userId,
      asset,
      kind: input.kind,
      taskDeadlineMs,
      roundGeneration: input.generation,
      allowExecution: !mirrorMode,
      guardBlockReasons,
      circuitBreakerReason,
      manual: input.manual,
    });
    // Veredito determinístico (guarda/breaker) não é falha da análise
    // pesada: só ela alimenta/fecha o breaker daquele símbolo.
    if (guardBlockReasons.length === 0 && !breakerOpen) {
      if (ok) analysisCircuitBreaker.recordSuccess(key);
      else analysisCircuitBreaker.recordFailure(key, input.generation);
    }
  }
  return tasksRemaining;
}

/** Rodada manual da cópia (botão/modo alternado): mesma robustez. */
async function runCopyAssets(
  userId: UserId,
  assets: AssetCode[],
  input: { roundDeadlineMs: number; generation: number; manual: boolean },
): Promise<void> {
  const key = String(userId);
  if (copyRunningUsers.has(key)) return;
  copyRunningUsers.add(key);
  try {
    await runAssetTasks({
      userId,
      kind: "copia",
      assets,
      roundDeadlineMs: input.roundDeadlineMs,
      generation: input.generation,
      tasksRemaining: assets.length,
      manual: input.manual,
    });
  } finally {
    copyRunningUsers.delete(key);
  }
}

async function runAnalysisCycle(force = false): Promise<void> {
  if (analysisRunning) return; // trava anti-sobreposição
  // Banco fora não consome a rodada: tenta de novo no próximo tick (60s).
  if (!terminalDbAvailable()) {
    lastRoundError = "banco do terminal indisponível — rodada de análise não iniciada";
    return;
  }
  // Aparelho só com fontes (PC/tablet) não tem TERMINAL_MASTER_KEY:
  // credencial não descriptografa e execução é impossível por desenho.
  // Rodar BTC/ETH/SOL a cada rodada só enchia o log com o mesmo bloqueio
  // (logs PC 23/12, 60 linhas). Pausa o ciclo automático com um aviso;
  // análise manual e rotas seguem disponíveis.
  if (!isMasterKeyConfigured()) {
    lastRoundError = "TERMINAL_MASTER_KEY não configurada neste aparelho — ciclo automático do terminal pausado";
    if (!masterKeyMissingLogged) {
      masterKeyMissingLogged = true;
      console.log("[terminal] TERMINAL_MASTER_KEY ausente neste aparelho; ciclo automático pausado (análise manual segue disponível).");
    }
    return;
  }
  masterKeyMissingLogged = false;
  const nowMs = Date.now();
  if (
    !force &&
    lastRoundStartedAtMs !== null &&
    nowMs - lastRoundStartedAtMs < ANALYSIS_ROUND_INTERVAL_MS
  ) {
    return; // cadência de 15min desde o início da última rodada
  }

  const generation = ++analysisRoundGeneration;
  analysisRunning = true;
  analysisRoundStartedAtMs = nowMs;
  lastRoundStartedAtMs = nowMs;
  lastRoundError = null;
  const roundDeadlineMs = nowMs + ANALYSIS_ROUND_BUDGET_MS;

  try {
    // Rodada 24h a cada 15min: originais (usuários com automação ligada)
    // e cópia de teste (interruptor próprio ligado) na mesma rodada
    // sequencial, com cache de candles compartilhado, prazo justo por
    // tarefa e breaker por símbolo. Guarda determinística decide ANTES
    // da análise pesada; executar segue barrado por sessão/espelho/
    // risco/enabled (original) e sessão da cópia/DEMO/teto (cópia).
    await ensureTerminalTables();
    const rows = await query<Row>(
      `SELECT COALESCE(s.user_id, c.user_id) AS user_id,
              COALESCE(s.enabled, false) AS settings_enabled,
              COALESCE(c.enabled, false) AS copy_enabled
         FROM terminal_strategy_settings s
         FULL OUTER JOIN terminal_copy_test_strategy c ON c.user_id = s.user_id
        WHERE s.enabled = true OR c.enabled = true`,
      [],
    );
    const users = (rows ?? [])
      .map((raw) => {
        const row = asRecord(raw);
        return {
          userId: row.user_id as UserId,
          settingsEnabled: pickBool(row, ["settings_enabled"]) ?? false,
          copyEnabled: pickBool(row, ["copy_enabled"]) ?? false,
        };
      })
      .filter((u) => u.userId !== undefined && u.userId !== null);
    let tasksRemaining = users.reduce(
      (sum, u) =>
        sum +
        (u.settingsEnabled ? ASSETS.length : 0) +
        (u.copyEnabled ? ASSETS.length : 0),
      0,
    );
    // Pré-aquece o canal instantâneo em paralelo à análise pesada: quando
    // o sinal validar (~minutos depois), proposal+buy saem no socket já
    // aberto (sub-segundo), sem pagar OTP+handshake na hora da ordem.
    for (const user of users) void warmDerivChannelForUser(user.userId);
    for (const user of users) {
      if (generation !== analysisRoundGeneration) return; // watchdog substituiu
      if (user.settingsEnabled) {
        tasksRemaining = await runAssetTasks({
          userId: user.userId,
          kind: "original",
          assets: ASSETS,
          roundDeadlineMs,
          generation,
          tasksRemaining,
        });
      }
      if (generation !== analysisRoundGeneration) return;
      if (user.copyEnabled && !copyRunningUsers.has(String(user.userId))) {
        copyRunningUsers.add(String(user.userId));
        try {
          tasksRemaining = await runAssetTasks({
            userId: user.userId,
            kind: "copia",
            assets: ASSETS,
            roundDeadlineMs,
            generation,
            tasksRemaining,
          });
        } finally {
          copyRunningUsers.delete(String(user.userId));
        }
      } else if (user.copyEnabled) {
        tasksRemaining = Math.max(0, tasksRemaining - ASSETS.length);
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "erro desconhecido";
    console.error("[terminal] erro no ciclo de análise:", message);
    if (generation === analysisRoundGeneration) lastRoundError = message;
  } finally {
    // Rodada substituída pelo watchdog não mexe no estado da nova.
    if (generation === analysisRoundGeneration) {
      analysisRunning = false;
      analysisRoundStartedAtMs = null;
      lastRoundCompletedAtMs = Date.now();
    }
  }
}


/**
 * Watchdog de 1min: rodada rodando há mais de 6min30s sem concluir é
 * considerada travada (await sem timeout). Abandona a geração dela —
 * qualquer destravamento tardio não grava nem executa —, registra a
 * recuperação e dispara uma rodada nova na hora, fora da cadência.
 */
function runWatchdog(): void {
  if (!analysisRunning || analysisRoundStartedAtMs === null) return;
  const ageMs = Date.now() - analysisRoundStartedAtMs;
  if (ageMs <= ANALYSIS_STUCK_MS) return;

  analysisRecoveries += 1;
  const message =
    `watchdog: rodada de análise travada há ${Math.round(ageMs / 1000)}s ` +
    `(limite ${ANALYSIS_STUCK_MS / 1000}s) — geração abandonada e rodada de ` +
    `recuperação disparada (recuperação nº ${analysisRecoveries})`;
  console.error(`[terminal] ${message}`);
  lastRoundError = message;
  analysisRoundGeneration += 1; // abandona a rodada travada
  analysisRunning = false;
  analysisRoundStartedAtMs = null;
  // Se a recuperação não conseguir começar (ex.: banco fora), o próximo
  // tick tenta de novo em 60s em vez de esperar a cadência de 15min.
  lastRoundStartedAtMs = null;
  void runAnalysisCycle(true);
}

/**
 * Monitor de 1min do canal instantâneo: mantém o WS autenticado pronto
 * p/ a abertura sair sub-segundo quando o sinal validar. Hibernando não
 * faz nada (import dinâmico: engine não arrasta o módulo de hibernação
 * no boot; se a leitura falhar, não aquece — hibernação é economia).
 * Usuários: automação OU cópia OU teste ligados, ou posição aberta.
 */
async function runChannelWarmCycle(): Promise<void> {
  if (channelWarmRunning || !terminalDbAvailable()) return;
  channelWarmRunning = true;
  channelWarmLastCycleAtMs = Date.now();
  try {
    const { isHibernating } = await import("../hibernation.js");
    if (isHibernating()) return;
    await ensureTerminalTables();
    const rows = await query<Row>(
      `SELECT user_id FROM terminal_strategy_settings WHERE enabled = true
       UNION
       SELECT user_id FROM terminal_copy_test_strategy WHERE enabled = true
       UNION
       SELECT user_id FROM terminal_test_strategy WHERE enabled = true
       UNION
       SELECT DISTINCT user_id FROM terminal_positions WHERE status = 'open'`,
      [],
    );
    for (const raw of rows ?? []) {
      const userId = asRecord(raw).user_id as UserId | undefined;
      if (userId !== undefined && userId !== null) {
        await warmDerivChannelForUser(userId);
      }
    }
  } catch (error) {
    console.error(
      "[terminal] erro no monitor de pré-aquecimento do canal:",
      error instanceof Error ? error.message : error,
    );
  } finally {
    channelWarmRunning = false;
  }
}

async function runMonitorCycle(): Promise<void> {
  if (monitorRunning) return; // trava anti-sobreposição
  monitorRunning = true;
  monitorLastCycleAtMs = Date.now();
  try {
    await monitorOpenPositions();
  } catch (error) {
    console.error("[terminal] erro no ciclo de monitoramento:", error instanceof Error ? error.message : error);
  } finally {
    monitorRunning = false;
  }
}

// ---------------------------------------------------------------------------
// Saúde da automação (diagnóstico das rodadas/monitor/risco)
// ---------------------------------------------------------------------------

export interface AutomationHealth {
  generatedAt: string;
  analysis: {
    running: boolean;
    lastRoundStartedAt: string | null;
    lastRoundCompletedAt: string | null;
    lastRoundError: string | null;
    nextRoundAt: string | null;
    stuck: boolean;
    recoveries: number;
    circuitBreaker: {
      state: "closed" | "open" | "half-open";
      consecutiveFailures: number;
      threshold: number;
    };
    /** Breaker por símbolo (BTC/ETH/SOL/copia:*): isolamento 18/12/2026. */
    circuitBreakersBySymbol: Record<
      string,
      { state: "closed" | "open" | "half-open"; consecutiveFailures: number; threshold: number }
    >;
    lastVerdicts: Array<{
      asset: string;
      strategy: string | null;
      verdict: string | null;
      summary: string | null;
      sessionOpen: boolean;
      createdAt: string | null;
    }>;
  };
  monitor: {
    alive: boolean;
    lastCycleAt: string | null;
    running: boolean;
    /** Monitor de 1min que pré-aquece o canal Deriv autenticado. */
    channelWarm: {
      tickMs: number;
      alive: boolean;
      lastCycleAt: string | null;
      running: boolean;
    };
  };
  risk: StrategyState;
  positions: {
    openManaged: number;
  };
  /** Estratégia de Teste (prova DEMO): toggle, claim e prova aberta/última. */
  testStrategy: TestStrategyState | null;
  /** Cópia de teste — sessões alternáveis: modo, sessão, DEMO, vereditos. */
  copyTest: CopyTestState | null;
  /** Override temporário da Bit Action original: janela/contagem/DEMO/teto. */
  sessionOverride: OriginalSessionOverrideStatus | null;
}

export async function getAutomationHealth(
  userId: number,
): Promise<AutomationHealth> {
  const nowMs = Date.now();
  const stuck =
    analysisRunning &&
    analysisRoundStartedAtMs !== null &&
    nowMs - analysisRoundStartedAtMs > ANALYSIS_STUCK_MS;

  let lastVerdicts: AutomationHealth["analysis"]["lastVerdicts"] = [];
  let openManaged = 0;
  if (terminalDbAvailable()) {
    try {
      await ensureTerminalTables();
      const rows = await query<Row>(
        `SELECT DISTINCT ON (asset)
                asset, strategy, verdict, summary, session_open, created_at
           FROM terminal_strategy_analyses
          WHERE user_id = $1 AND asset IN ('BTC', 'ETH', 'SOL')
            AND (strategy IS NULL OR strategy NOT LIKE $2)
          ORDER BY asset, created_at DESC, id DESC`,
        [userId, `${COPY_TEST_NAME}%`],
      );
      const byAsset = new Map<string, Row>();
      for (const rawRow of rows ?? []) {
        const row = asRecord(rawRow);
        const asset = pickString(row, ["asset"]);
        if (asset) byAsset.set(asset, row);
      }
      lastVerdicts = ASSETS.filter((asset) => byAsset.has(asset)).map(
        (asset) => {
          const row = byAsset.get(asset) as Row;
          return {
            asset,
            strategy: pickString(row, ["strategy"]),
            verdict: pickString(row, ["verdict"]),
            summary: pickString(row, ["summary"]),
            sessionOpen: pickBool(row, ["session_open"]) ?? false,
            createdAt: dateValueToIso(row.created_at),
          };
        },
      );
    } catch {
      lastVerdicts = []; // diagnóstico nunca derruba quem chamou
    }
    try {
      const rows = await query<Row>(
        "SELECT COUNT(*)::int AS open_managed FROM terminal_positions WHERE user_id = $1 AND status = 'open'",
        [userId],
      );
      openManaged = pickNumber(asRecord(rows?.[0]), ["open_managed"]) ?? 0;
    } catch {
      openManaged = 0;
    }
  }

  let risk: StrategyState;
  try {
    risk = await getStrategyState(userId);
  } catch (error) {
    risk = {
      sessionOpen: isSessionOpen(new Date()).open,
      opsToday: 0,
      lossesToday: 0,
      pausedUntil: null,
      canTrade: false,
      reasons: [
        `guardas não verificáveis (${error instanceof Error ? error.message : "erro desconhecido"}) — execução bloqueada`,
      ],
      autoConfig: true,
      configSource: "automatico",
      bankroll: null,
      bankrollStatus: "aguardando-banca",
      pnlToday: 0,
      dailyLossLimit: null,
      mirrorMode: false,
      guardsVerified: false,
    };
  }

  const testStrategy = await getTestStrategyState(userId).catch(() => null);
  const copyTest = await getCopyTestState(userId).catch(() => null);
  const sessionOverride = await getOriginalSessionOverride(userId).catch(
    () => null,
  );

  return {
    generatedAt: new Date(nowMs).toISOString(),
    analysis: {
      running: analysisRunning,
      lastRoundStartedAt: toIso(lastRoundStartedAtMs),
      lastRoundCompletedAt: toIso(lastRoundCompletedAtMs),
      lastRoundError,
      nextRoundAt:
        lastRoundStartedAtMs === null
          ? null
          : toIso(lastRoundStartedAtMs + ANALYSIS_ROUND_INTERVAL_MS),
      stuck,
      recoveries: analysisRecoveries,
      circuitBreaker: analysisCircuitBreaker.aggregate(analysisRoundGeneration),
      circuitBreakersBySymbol: analysisCircuitBreaker.snapshot(analysisRoundGeneration),
      lastVerdicts,
    },
    monitor: {
      alive:
        monitorTimer !== null &&
        (monitorLastCycleAtMs === null ||
          nowMs - monitorLastCycleAtMs <= WATCHDOG_TICK_MS),
      lastCycleAt: toIso(monitorLastCycleAtMs),
      running: monitorRunning,
      channelWarm: {
        tickMs: CHANNEL_WARM_TICK_MS,
        alive: channelWarmTimer !== null,
        lastCycleAt: toIso(channelWarmLastCycleAtMs),
        running: channelWarmRunning,
      },
    },
    risk,
    positions: { openManaged },
    testStrategy,
    copyTest,
    sessionOverride,
  };
}

/**
 * Sobe os loops: tick de análise a cada 60s (rodada só a cada 15min,
 * 24h; primeira rodada no primeiro tick), watchdog a cada 1min,
 * monitoramento a cada 5s e pré-aquecimento do canal Deriv a cada 1min.
 * Sem usuários habilitados os loops
 * simplesmente não fazem nada. Idempotente: chamar de novo não
 * duplica timers.
 */
export function startTerminalEngine(): { stop: () => void } {
  if (!analysisTimer) {
    analysisTimer = setInterval(() => void runAnalysisCycle(), ANALYSIS_TICK_MS);
    analysisTimer.unref?.();
    // 12/12/2026: sem ciclo imediato no boot (processo morria segundos
    // após o ready); primeira rodada no tick de 60s.
  }
  if (!watchdogTimer) {
    watchdogTimer = setInterval(runWatchdog, WATCHDOG_TICK_MS);
    watchdogTimer.unref?.();
  }
  if (!monitorTimer) {
    monitorTimer = setInterval(() => void runMonitorCycle(), MONITOR_TICK_MS);
    monitorTimer.unref?.();
  }
  if (!channelWarmTimer) {
    channelWarmTimer = setInterval(
      () => void runChannelWarmCycle(),
      CHANNEL_WARM_TICK_MS,
    );
    channelWarmTimer.unref?.();
  }
  return { stop: stopTerminalEngine };
}

export function stopTerminalEngine(): void {
  if (analysisTimer) clearInterval(analysisTimer);
  if (watchdogTimer) clearInterval(watchdogTimer);
  if (monitorTimer) clearInterval(monitorTimer);
  if (channelWarmTimer) clearInterval(channelWarmTimer);
  analysisTimer = null;
  watchdogTimer = null;
  monitorTimer = null;
  channelWarmTimer = null;
  // Tentativa em andamento é abandonada: não grava nem executa depois
  // do stop (a trava de execução e o claim seguem valendo).
  analysisRoundGeneration += 1;
  analysisRunning = false;
  analysisRoundStartedAtMs = null;
  lastRoundStartedAtMs = null; // restart roda já no primeiro tick
}
