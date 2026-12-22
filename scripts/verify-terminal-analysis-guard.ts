/**
 * Regressão dos timeouts da análise Bit Action (17/12/2026 17:58, 18:43,
 * 19:58, 20:13, 20:43 Brasília — todos fora de sessão): guarda
 * determinística ANTES da análise pesada, veredito sem sinal com resumo
 * determinístico, payload reduzido/compactado, timeout 45s + retry 30s
 * com jitter e circuit breaker com half-open (18/12/2026; o assert
 * antigo de 60s/45s ficou defasado e foi corrigido na auditoria de
 * paridade de 22/12/2026 — ver analysisGuard.ts: a Aura não tem
 * pipeline de IA/LLM no terminal, a análise é determinística). Puro, sem banco/corretora:
 * nenhuma ordem é colocada, contas demo/real intocadas.
 * Rodar: npm run test:terminal-analysis-guard
 */
import assert from "node:assert/strict";
import {
  ANALYSIS_RETRY_TIMEOUT_MS,
  ANALYSIS_ROUND_BUDGET_MS,
  ANALYSIS_TIMEOUT_MS,
  AnalysisCircuitBreaker,
  FULL_CANDLE_LIMITS,
  LIGHT_CANDLE_LIMITS,
  buildGuardVerdict,
  compactCandles,
  deterministicBlockReasons,
  retryJitterMs,
  summarizeCandles,
  type DeterministicGuardState,
} from "../server/terminal/analysisGuard.js";
import type { Candle } from "../server/terminal/types.js";

const limits = { maxOpsPerDay: 5, maxLossesPerDay: 3 };
const inSession: DeterministicGuardState = {
  sessionOpen: true,
  opsToday: 0,
  lossesToday: 0,
  pausedUntil: null,
  pnlToday: 0,
  dailyLossLimit: 100,
  guardsVerified: true,
};

// 1) Dentro da sessão, sem limite atingido: nada bloqueia, IA roda.
assert.deepEqual(deterministicBlockReasons(inSession, limits), []);

// 2) Fora de sessão (episódios de 17/12): bloqueia antes da IA.
const outside = deterministicBlockReasons(
  { ...inSession, sessionOpen: false },
  limits,
);
assert.equal(outside.length, 1);
assert.match(outside[0], /fora das sessões de Brasília/);

// 3) Limites diários/pausa/perda/guardas não verificáveis também pulam a IA.
assert.match(
  deterministicBlockReasons({ ...inSession, opsToday: 5 }, limits)[0],
  /limite de 5 operações/,
);
assert.match(
  deterministicBlockReasons({ ...inSession, lossesToday: 3 }, limits)[0],
  /limite de 3 losses/,
);
assert.match(
  deterministicBlockReasons(
    { ...inSession, pausedUntil: "2026-12-17T21:00:00.000Z" },
    limits,
  )[0],
  /pausa após losses/,
);
assert.match(
  deterministicBlockReasons({ ...inSession, pnlToday: -100 }, limits)[0],
  /limite de perda diária/,
);
assert.match(
  deterministicBlockReasons({ ...inSession, guardsVerified: false }, limits)[0],
  /não verificáveis/,
);

// 4) Candles sintéticos em alta: resumo determinístico lê tendência/níveis.
function risingCandles(count: number, start: number, step: number): Candle[] {
  return Array.from({ length: count }, (_, i) => {
    const close = start + i * step + (i % 5 === 4 ? -step * 1.5 : 0);
    return {
      time: 1_700_000_000 + i * 3600,
      open: close - step / 2,
      high: close + step,
      low: close - step,
      close,
      volume: 10 + i,
    };
  });
}
const summary = summarizeCandles({
  h4: risingCandles(60, 100, 1),
  h1: risingCandles(60, 100, 1),
  m15: risingCandles(40, 140, 0.5),
  m5: risingCandles(40, 150, 0.25),
  m1: [],
});
assert.ok(summary.price > 0);
assert.match(summary.summary, /tendência 4H/);
assert.match(summary.summary, /suporte ~/);
assert.match(summary.summary, /resistência ~/);
assert.ok(summary.support !== null && summary.support < summary.price);
assert.ok(summary.resistance !== null && summary.resistance >= summary.price);

// 5) Veredito da guarda: sem sinal, checklist 7/7 presente e nenhum item
//    de entrada aprovado, frase exata do log no resumo.
const verdict = buildGuardVerdict({
  asset: "BTC",
  sessionOpen: false,
  blockReasons: outside,
  summary,
});
assert.equal(verdict.signal, null);
assert.equal(verdict.verdict, "SEM TRADE (fora de sessão)");
assert.equal(verdict.checklist.length, 7);
assert.ok(verdict.checklist.every((item) => !item.ok));
assert.match(verdict.summary, /IA não chamada: guarda determinística já bloqueia/);
assert.match(verdict.missingTrigger ?? "", /fora das sessões/);

// 6) Payload reduzido e compactado: menos candles que os 200/timeframe
//    de antes, tuplas arredondadas.
assert.ok(FULL_CANDLE_LIMITS.h4 < 200 && FULL_CANDLE_LIMITS.m1 < 200);
assert.ok(LIGHT_CANDLE_LIMITS.m1 === 0);
const compact = compactCandles(
  [
    {
      time: 1_700_000_000.9,
      open: 100.123456789,
      high: 101.123456789,
      low: 99.123456789,
      close: 100.987654321,
      volume: 12.34567,
    },
  ],
  10,
);
assert.deepEqual(compact, [[1_700_000_000, 100.123457, 101.123457, 99.123457, 100.987654, 12.346]]);

// 7) Timeouts/orçamento/jitter do desenho vigente (18/12/2026).
assert.equal(ANALYSIS_TIMEOUT_MS, 45_000);
assert.equal(ANALYSIS_RETRY_TIMEOUT_MS, 30_000);
// Paridade 22/12/2026 com o fix de tail-latency da IA interna (teto
// total de 110s/ativo): sem IA/LLM na Aura, o teto sequencial por
// ativo (45s + jitter máx. 2s + retry 30s = 77s) já fica abaixo dos
// 110s, sem hedge paralelo — tentativa paralela aqui só duplicaria
// fetch/DB/execução de uma análise determinística de milissegundos.
assert.ok(ANALYSIS_TIMEOUT_MS + 2_000 + ANALYSIS_RETRY_TIMEOUT_MS <= 110_000);
// Candles da Aura são entrada de cálculo determinístico (EMA50,
// range de 50, zonas), não payload de prompt: 380 no total, e
// reduzir p/ os 132 tuplas do prompt interno mudaria o sinal.
assert.equal(
  FULL_CANDLE_LIMITS.h4 + FULL_CANDLE_LIMITS.h1 + FULL_CANDLE_LIMITS.m15 +
    FULL_CANDLE_LIMITS.m5 + FULL_CANDLE_LIMITS.m1,
  380,
);
assert.ok(ANALYSIS_TIMEOUT_MS + ANALYSIS_RETRY_TIMEOUT_MS < ANALYSIS_ROUND_BUDGET_MS);
assert.equal(retryJitterMs(() => 0), 500);
assert.ok(retryJitterMs(() => 0.999) <= 2000);

// 8) Circuit breaker: 2 falhas consecutivas abrem na rodada, half-open
//    na seguinte, sucesso fecha, nova falha na sonda reabre.
const breaker = new AnalysisCircuitBreaker(2);
assert.equal(breaker.shouldSkip(1), false);
breaker.recordFailure(1);
assert.equal(breaker.shouldSkip(1), false);
breaker.recordFailure(1);
assert.equal(breaker.state(1), "open");
assert.equal(breaker.shouldSkip(1), true);
assert.equal(breaker.state(2), "half-open");
assert.equal(breaker.shouldSkip(2), false);
breaker.recordFailure(2); // sonda falhou: reabre pela rodada 2
assert.equal(breaker.shouldSkip(2), true);
assert.equal(breaker.state(3), "half-open");
breaker.recordSuccess(); // sonda passou: fecha e zera
assert.equal(breaker.state(3), "closed");
assert.equal(breaker.snapshot(3).consecutiveFailures, 0);
// Sucesso no meio zera a sequência (não abre com falhas intercaladas).
breaker.recordFailure(4);
breaker.recordSuccess();
breaker.recordFailure(4);
assert.equal(breaker.shouldSkip(4), false);

console.log("verify-terminal-analysis-guard: OK");
