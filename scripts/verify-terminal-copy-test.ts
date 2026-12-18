// Selftest puro da cópia de teste — sessões alternáveis + robustez da
// análise (18/12/2026). Sem banco, sem corretora, nenhuma ordem:
// modos de sessão, teto de stake, guardas DEMO/SOL, identidade com a
// análise original (mesmo checklist/sinal, só a sessão muda), breaker
// por símbolo, orçamento justo, payload compacto e fallback.
import assert from "node:assert/strict";
import {
  COPY_TEST_NAME,
  COPY_TEST_STAKE_CAP_USD,
  COPY_TEST_WINDOW_MS,
  clampCopyStake,
  copyAssetTradability,
  copyGuardReasons,
  copyModeFromKey,
  copySignalKey,
  copyStrategyName,
  evaluateCopySession,
  isCopyTestPosition,
} from "../server/terminal/copyTest.js";
import {
  ANALYSIS_RETRY_TIMEOUT_MS,
  ANALYSIS_TIMEOUT_MS,
  FULL_CANDLE_LIMITS,
  PerSymbolCircuitBreaker,
  allocateTaskDeadlineMs,
  buildFallbackVerdict,
  compactPayloadBytes,
  deterministicBlockReasons,
  summarizeCandles,
} from "../server/terminal/analysisGuard.js";
import { analyzeTimeframes } from "../server/terminal/strategies.js";
import type { Candle, Signal } from "../server/terminal/types.js";

// 08:45 BRT = 11:45 UTC: fora das sessões normais (04-07, 09:30-12 é
// 12:30-15 UTC... 11:45 UTC = 08:45 BRT, entre 07h e 09h30).
const foraDeSessao = new Date("2026-12-18T11:45:00.000Z");
const dentroDeSessao = new Date("2026-12-18T13:00:00.000Z"); // 10:00 BRT

// Modo normal = sessões originais, sem desvio.
assert.equal(evaluateCopySession({ mode: "normal", now: foraDeSessao }).open, false);
assert.equal(evaluateCopySession({ mode: "normal", now: dentroDeSessao }).open, true);

// Janela de teste: operável agora por ~1min, depois fecha sozinha.
const janela = evaluateCopySession({
  mode: "janela-teste",
  windowEndsAtMs: foraDeSessao.getTime() + COPY_TEST_WINDOW_MS,
  now: foraDeSessao,
});
assert.equal(janela.open, true);
assert.equal(janela.windowSecondsRemaining, 60);
const janelaExpirada = evaluateCopySession({
  mode: "janela-teste",
  windowEndsAtMs: foraDeSessao.getTime() - 1000,
  now: foraDeSessao,
});
assert.equal(janelaExpirada.open, false);
assert.equal(
  evaluateCopySession({ mode: "janela-teste", windowEndsAtMs: null, now: foraDeSessao }).open,
  false,
  "janela sem armação nunca abre sozinha",
);

// Sempre operável: só a cópia; normal continua fechado no mesmo instante.
assert.equal(evaluateCopySession({ mode: "sempre-operavel", now: foraDeSessao }).open, true);
assert.equal(evaluateCopySession({ mode: "normal", now: foraDeSessao }).open, false);

// Teto duro de stake.
assert.equal(clampCopyStake(1000), COPY_TEST_STAKE_CAP_USD);
assert.equal(clampCopyStake(2), 2);
assert.equal(clampCopyStake(null), COPY_TEST_STAKE_CAP_USD);
assert.equal(clampCopyStake(0), COPY_TEST_STAKE_CAP_USD);
assert.equal(COPY_TEST_STAKE_CAP_USD, 4);

// Honestidade por ativo: BTC/ETH DEMO, SOL só análise.
assert.equal(copyAssetTradability("BTC").tradable, true);
assert.equal(copyAssetTradability("ETH").symbol, "cryETHUSD");
assert.equal(copyAssetTradability("SOL").tradable, false);
assert.match(copyAssetTradability("SOL").reason, /não existe na Deriv/);
assert.equal(copyStrategyName("BTC"), `${COPY_TEST_NAME} (Bit Action BTC)`);
assert.equal(copyStrategyName("SOL"), `${COPY_TEST_NAME} (Sola Action SOL)`);

// Guardas finais: DEMO, coerência, stop <=1,5%, RR >=1:2, SOL barrado.
const sinalOk: Signal = {
  asset: "BTC", strategy: copyStrategyName("BTC"), direction: "buy",
  entry: 100, stop: 99, tp1: 101.5, tp2: 103, rr: 2.25,
  reason: "teste", signalKey: copySignalKey("BTC|buy|zona|1|2|t", "janela-teste"),
};
assert.deepEqual(copyGuardReasons(sinalOk, "DOT12345"), []);
assert.ok(copyGuardReasons(sinalOk, "ROT12345").length > 0, "conta real barrada");
assert.ok(copyGuardReasons(sinalOk, null).length > 0, "sem conta barrado");
assert.ok(copyGuardReasons({ ...sinalOk, stop: 98 }, "DOT1").length > 0, "stop >1,5% barrado");
assert.ok(copyGuardReasons({ ...sinalOk, rr: 1.5 }, "DOT1").length > 0, "RR <1:2 barrado");
assert.ok(
  copyGuardReasons({ ...sinalOk, asset: "SOL" }, "DOT1").length > 0,
  "SOL nunca executa na cópia",
);
assert.ok(copyGuardReasons({ ...sinalOk, tp1: 99.5 }, "DOT1").length > 0, "incoerência barrada");

// Identidade da posição/chave da cópia (monitor e claim independentes).
assert.equal(copyModeFromKey(sinalOk.signalKey), "janela-teste");
assert.equal(copyModeFromKey("BTC|buy|zona"), null);
assert.ok(isCopyTestPosition({ strategy: copyStrategyName("ETH"), signalKey: null }));
assert.ok(isCopyTestPosition({ strategy: "Bit Action", signalKey: sinalOk.signalKey }));
assert.ok(!isCopyTestPosition({ strategy: "Bit Action", signalKey: "BTC|buy|x" }));

// Mesma análise da original: fora de sessão a original não sinaliza e a
// cópia em janela/sempre avalia o MESMO checklist (7 itens); dentro de
// sessão, com e sem override aberto, o resultado é idêntico.
const mkCandles = (n: number, base: number, stepMs: number): Candle[] =>
  Array.from({ length: n }, (_, i) => {
    const close = base + i * 0.1;
    return {
      time: Math.floor(foraDeSessao.getTime() / 1000) - (n - i) * (stepMs / 1000),
      open: close, high: close + 0.2, low: close - 0.2, close, volume: 100 + i,
    };
  });
const candles = {
  h4: mkCandles(100, 90, 4 * 3600_000),
  h1: mkCandles(100, 95, 3600_000),
  m15: mkCandles(60, 99, 900_000),
  m5: mkCandles(60, 99.5, 300_000),
  m1: mkCandles(60, 99.8, 60_000),
};
const originalFora = analyzeTimeframes({ ...candles, asset: "BTC", now: foraDeSessao });
assert.equal(originalFora.sessionOpen, false);
assert.equal(originalFora.signal, null, "original fora de sessão nunca sinaliza");
const copiaJanela = analyzeTimeframes({
  ...candles, asset: "BTC", now: foraDeSessao,
  sessionOverride: janela,
});
assert.equal(copiaJanela.sessionOpen, true);
assert.equal(copiaJanela.checklist.length, 7);
assert.deepEqual(
  copiaJanela.checklist.map((i) => [i.key, i.ok]),
  originalFora.checklist.map((i) => [i.key, i.ok]),
  "checklist da cópia é idêntico ao da original (só a sessão muda)",
);
const originalDentro = analyzeTimeframes({ ...candles, asset: "BTC", now: dentroDeSessao });
const copiaNormalDentro = analyzeTimeframes({
  ...candles, asset: "BTC", now: dentroDeSessao,
  sessionOverride: evaluateCopySession({ mode: "normal", now: dentroDeSessao }),
});
assert.deepEqual(
  copiaNormalDentro.checklist.map((i) => [i.key, i.ok]),
  originalDentro.checklist.map((i) => [i.key, i.ok]),
);
assert.equal(copiaNormalDentro.signal?.signalKey, originalDentro.signal?.signalKey);

// Robustez: timeouts 45s + retry 30s (falha rápida, rodada continua).
assert.equal(ANALYSIS_TIMEOUT_MS, 45_000);
assert.equal(ANALYSIS_RETRY_TIMEOUT_MS, 30_000);

// Breaker POR SÍMBOLO: BTC abrindo não pula ETH/SOL/cópia.
const breaker = new PerSymbolCircuitBreaker(2);
breaker.recordFailure("BTC", 1);
breaker.recordFailure("BTC", 1);
assert.equal(breaker.shouldSkip("BTC", 1), true, "BTC aberto na rodada");
assert.equal(breaker.shouldSkip("ETH", 1), false, "ETH isolado do BTC");
assert.equal(breaker.shouldSkip("SOL", 1), false, "SOL isolado do BTC");
assert.equal(breaker.shouldSkip("copia:BTC", 1), false, "cópia isolada da original");
assert.equal(breaker.shouldSkip("BTC", 2), false, "half-open sonda na rodada seguinte");
breaker.recordSuccess("BTC");
assert.equal(breaker.snapshot(2).BTC.state, "closed");
assert.equal(breaker.aggregate(1).state, "closed");

// Orçamento justo: cada tarefa pega sua fatia, ninguém come a rodada.
const t0 = 1_000_000;
const deadline = t0 + 330_000;
assert.equal(
  allocateTaskDeadlineMs({ nowMs: t0, roundDeadlineMs: deadline, tasksRemaining: 6 }),
  t0 + 55_000,
);
assert.equal(
  allocateTaskDeadlineMs({ nowMs: t0, roundDeadlineMs: deadline, tasksRemaining: 1 }),
  deadline,
);
assert.equal(
  allocateTaskDeadlineMs({ nowMs: deadline, roundDeadlineMs: deadline, tasksRemaining: 3 }),
  deadline,
);

// Payload compacto medido e limitado pelos tetos de candles.
const bytes = compactPayloadBytes(candles);
assert.ok(bytes > 0 && bytes < 60_000, `payload compacto enxuto (${bytes} bytes)`);
assert.equal(
  FULL_CANDLE_LIMITS.h4 + FULL_CANDLE_LIMITS.h1 + FULL_CANDLE_LIMITS.m15 +
    FULL_CANDLE_LIMITS.m5 + FULL_CANDLE_LIMITS.m1,
  380,
);

// Fallback determinístico: sem sinal, checklist não avaliado, sem ordem.
const fallback = buildFallbackVerdict({
  asset: "BTC",
  sessionOpen: true,
  failureReason: "timeout de 45s analisando BTC",
  summary: summarizeCandles(candles),
  strategyOverride: copyStrategyName("BTC"),
});
assert.equal(fallback.signal, null);
assert.equal(fallback.strategy, copyStrategyName("BTC"));
assert.equal(fallback.checklist.length, 7);
assert.ok(fallback.checklist.every((i) => !i.ok), "fallback nunca aprova entrada");
assert.match(fallback.verdict, /fallback determinístico/);

// Guarda determinística da cópia usa o motivo da sessão da cópia.
const motivos = deterministicBlockReasons(
  {
    sessionOpen: false, opsToday: 0, lossesToday: 0, pausedUntil: null,
    pnlToday: 0, dailyLossLimit: null, guardsVerified: true,
    sessionBlockReason: "sessão da cópia fechada (janela de teste encerrada)",
  },
  { maxOpsPerDay: 5, maxLossesPerDay: 3 },
);
assert.deepEqual(motivos, ["sessão da cópia fechada (janela de teste encerrada)"]);

console.log("verify-terminal-copy-test: OK");
