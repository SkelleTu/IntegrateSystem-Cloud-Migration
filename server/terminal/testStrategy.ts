// Estratégia de Teste (paridade Aura, 17/12/2026 — provada no terminal
// interno às 23:31 BRT): sinal deliberadamente simples e determinístico
// (último fechamento 1M do cryBTCUSD vs média móvel curta de 5 velas, sem
// IA) sobre a MESMA estrutura autônoma da Bit Action — guardas, claim
// único no ledger, 2 operações divididas, posição gerenciada e monitor
// (parcial 50% no alvo 1, break-even após 1:1, trailing, fechamento por
// tempo em até 4min). Limites duros em código: conta DEMO apenas (a real
// nunca é tocada), stake fixo USD 4 total (2 contratos de USD 2,
// multiplicador x100 como no interno — nunca % da banca), guarda de
// sessão desviada SÓ para esta prova rotulada na DEMO (todas as outras
// guardas valem) e toggle próprio para desativar/remover após a prova.
// Módulo puro (sem banco/corretora) para o selftest rodar sem ordem.

import type { Candle, Signal } from "./types.js";

export const TEST_STRATEGY_NAME = "Estratégia de Teste";
export const TEST_STRATEGY_KEY_PREFIX = "estrategia-teste:";
export const TEST_STRATEGY_ASSET = "BTC" as const;
export const TEST_STRATEGY_SYMBOL = "cryBTCUSD";
export const TEST_STRATEGY_STAKE_TOTAL = 4; // USD 2 + USD 2
export const TEST_STRATEGY_HALF_STAKE = 2;
export const TEST_STRATEGY_MULTIPLIER = 100;
export const TEST_STRATEGY_MAX_HOLD_MS = 4 * 60_000;
export const TEST_STRATEGY_CLAIM_STALE_MS = 90_000;
export const TEST_STRATEGY_CANDLE_MAX_AGE_MS = 180_000;
// Níveis apertados (interno): stop 0,12%, alvo 1 0,18% (RR 1:1,5),
// alvo 2 0,36% (RR 1:3) — parcial/break-even/trailing exercitam em
// minutos e o fechamento por tempo garante o encerramento da prova.
export const TEST_STRATEGY_STOP_PCT = 0.0012;
export const TEST_STRATEGY_TP1_PCT = 0.0018;
export const TEST_STRATEGY_TP2_PCT = 0.0036;

export function isTestStrategyKey(signalKey: string | null | undefined): boolean {
  return typeof signalKey === "string" && signalKey.startsWith(TEST_STRATEGY_KEY_PREFIX);
}

export function isTestStrategyPosition(pos: {
  strategy?: string | null;
  signalKey?: string | null;
}): boolean {
  return pos.strategy === TEST_STRATEGY_NAME || isTestStrategyKey(pos.signalKey);
}

/** Prefixos de conta demo/virtual da Deriv (DOT=demo options, VRTC/VR=virtual). */
const DEMO_ACCOUNT_PREFIX = /^(DOT|VRTC|VR)/i;

export function isDemoAccountId(accountId: string | null | undefined): boolean {
  return typeof accountId === "string" && DEMO_ACCOUNT_PREFIX.test(accountId.trim());
}

export interface TestAccountLike {
  id: string;
  type?: string | null;
}

/**
 * Escolhe a conta DEMO da credencial — nunca a selecionada no painel se
 * ela for real. Exige tipo demo E prefixo demo (defesa dupla, igual à
 * prova demo): qualquer dúvida = null = nenhuma ordem.
 */
export function pickDemoAccount(
  accounts: TestAccountLike[] | null | undefined,
): TestAccountLike | null {
  if (!Array.isArray(accounts)) return null;
  return (
    accounts.find(
      (a) =>
        a &&
        typeof a.id === "string" &&
        String(a.type ?? "").toLowerCase() === "demo" &&
        isDemoAccountId(a.id),
    ) ?? null
  );
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

export interface TestSignalBuild {
  signal: Signal;
  movingAverage: number;
  rr1: number;
  rr2: number;
  stopPct: number;
  candleEpochMs: number;
  /** Motivos de guarda determinística (coerência/stop/RR/frescor). */
  guardReasons: string[];
}

/**
 * Sinal simples: direção segue o fechamento vs MA5 (empate = direção da
 * vela), então sempre existe sinal com velas frescas suficientes.
 * `candles1m` devem ser velas FECHADAS em ordem cronológica.
 */
export function buildTestSignal(
  candles1m: Candle[],
  accountId: string,
  now: Date = new Date(),
): TestSignalBuild | { guardReasons: string[] } {
  const closed = candles1m.filter(
    (c) => Number.isFinite(c.close) && c.close > 0 && Number.isFinite(c.open),
  );
  const lastCandle = closed[closed.length - 1];
  if (closed.length < 5 || !lastCandle) {
    return {
      guardReasons: [
        `sem velas 1M suficientes de ${TEST_STRATEGY_SYMBOL} (${closed.length}/5) — nenhuma ordem enviada`,
      ],
    };
  }
  const candleEpochMs =
    lastCandle.time < 1e12 ? lastCandle.time * 1000 : lastCandle.time;
  const candleAgeMs = now.getTime() - candleEpochMs;
  if (!Number.isFinite(candleEpochMs) || candleAgeMs > TEST_STRATEGY_CANDLE_MAX_AGE_MS) {
    return {
      guardReasons: [
        `última vela 1M velha (${Math.round(candleAgeMs / 60000)} min) — sinal velho nunca executa, nenhuma ordem enviada`,
      ],
    };
  }

  const entry = round2(lastCandle.close);
  const last5 = closed.slice(-5);
  const ma = last5.reduce((sum, c) => sum + c.close, 0) / last5.length;
  const direction: "buy" | "sell" =
    entry > ma ? "buy" : entry < ma ? "sell" : lastCandle.close >= lastCandle.open ? "buy" : "sell";
  const sign = direction === "buy" ? 1 : -1;
  const stop = round2(entry * (1 - sign * TEST_STRATEGY_STOP_PCT));
  const tp1 = round2(entry * (1 + sign * TEST_STRATEGY_TP1_PCT));
  const tp2 = round2(entry * (1 + sign * TEST_STRATEGY_TP2_PCT));
  const riskDist = Math.abs(entry - stop);
  const rr1 = riskDist > 0 ? Math.abs(tp1 - entry) / riskDist : 0;
  const rr2 = riskDist > 0 ? Math.abs(tp2 - entry) / riskDist : 0;
  const stopPct = entry > 0 ? riskDist / entry : 0;

  const guardReasons: string[] = [];
  const directionOk =
    (direction === "buy" && stop < entry && tp1 > entry && tp2 > entry) ||
    (direction === "sell" && stop > entry && tp1 < entry && tp2 < entry);
  if (!directionOk) guardReasons.push("Sinal descartado: stop/alvos incoerentes com a direção.");
  if (stopPct > 0.015)
    guardReasons.push(
      `Sinal descartado: stop de ${(stopPct * 100).toFixed(2)}% ultrapassa o máximo de 1,5% do preço.`,
    );
  if (rr2 < 2)
    guardReasons.push(
      `Sinal descartado: risco/retorno até o alvo 2 de 1:${rr2.toFixed(1)} abaixo do mínimo 1:2.`,
    );

  const pattern = "fechamento 1M vs média móvel curta (5 velas)";
  const reason =
    `${TEST_STRATEGY_NAME}: último fechamento 1M ${entry.toFixed(2)} ` +
    `${entry >= ma ? "acima" : "abaixo"} da média móvel curta ${ma.toFixed(2)} — ` +
    `direção ${direction === "buy" ? "COMPRA" : "VENDA"} pela regra simples (sem IA). ` +
    `Stop apertado de 0,12%, alvo 1 a 0,18% (parcial de 50%), alvo 2 a 0,36%, ` +
    `fechamento por tempo em até ${TEST_STRATEGY_MAX_HOLD_MS / 60000} min pelo monitor. ` +
    `Padrão: ${pattern}.`;
  const signal: Signal = {
    asset: TEST_STRATEGY_ASSET,
    strategy: TEST_STRATEGY_NAME,
    direction,
    entry,
    stop,
    tp1,
    tp2,
    // RR do alvo 2 (runner), como no interno (rr2); rr1 vai no retorno.
    rr: Math.round(rr2 * 100) / 100,
    reason,
    signalKey:
      `${TEST_STRATEGY_KEY_PREFIX}deriv:${accountId}:${TEST_STRATEGY_SYMBOL}:` +
      `${now.toISOString()}:${entry}`,
  };
  return {
    signal,
    movingAverage: round2(ma),
    rr1: Math.round(rr1 * 100) / 100,
    rr2: Math.round(rr2 * 100) / 100,
    stopPct,
    candleEpochMs,
    guardReasons,
  };
}

/** Fechamento por tempo da prova: posição de teste aberta há >= 4min. */
export function testTimeCloseDue(
  openedAtMs: number | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  return (
    typeof openedAtMs === "number" &&
    Number.isFinite(openedAtMs) &&
    nowMs - openedAtMs >= TEST_STRATEGY_MAX_HOLD_MS
  );
}

/**
 * Claim singleton velho pode ser retomado só sem posição de teste aberta
 * (prova encerrada/crash não trava a estratégia; claim fresco nunca é
 * roubado — invocação duplicada devolve a prova ativa).
 */
export function testClaimRetakable(input: {
  claimAtMs: number | null;
  hasOpenTestPosition: boolean;
  nowMs?: number;
}): boolean {
  if (input.hasOpenTestPosition) return false;
  if (input.claimAtMs === null) return true;
  return (input.nowMs ?? Date.now()) - input.claimAtMs > TEST_STRATEGY_CLAIM_STALE_MS;
}
