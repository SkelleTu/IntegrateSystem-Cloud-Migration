// Selftest puro da Estratégia de Teste (paridade Aura 17/12/2026).
// Sem banco, sem corretora, nenhuma ordem: só o sinal determinístico,
// a trava DEMO, o fechamento por tempo e a ordem do monitor com ele.
import assert from "node:assert/strict";
import {
  TEST_STRATEGY_MAX_HOLD_MS,
  TEST_STRATEGY_NAME,
  buildTestSignal,
  isDemoAccountId,
  isTestStrategyKey,
  pickDemoAccount,
  testClaimRetakable,
  testTimeCloseDue,
} from "../server/terminal/testStrategy.js";
import { planMonitorActions } from "../server/terminal/monitorOrder.js";
import type { Candle } from "../server/terminal/types.js";

const now = new Date("2026-12-18T02:31:00.000Z");
const candle = (minAgo: number, close: number, open = close): Candle => ({
  time: Math.floor(now.getTime() / 1000) - minAgo * 60,
  open, high: Math.max(open, close), low: Math.min(open, close), close, volume: 0,
});

// Alta: fechamento acima da MA5 => compra, níveis 0,12/0,18/0,36%.
const up = buildTestSignal(
  [candle(5, 100), candle(4, 100), candle(3, 100), candle(2, 100), candle(1, 101)],
  "DOT12345", now,
);
assert.ok("signal" in up, "sinal de alta deveria existir");
if ("signal" in up) {
  assert.equal(up.signal.direction, "buy");
  assert.equal(up.signal.strategy, TEST_STRATEGY_NAME);
  assert.ok(isTestStrategyKey(up.signal.signalKey));
  assert.ok(up.signal.stop < up.signal.entry && up.signal.tp1 > up.signal.entry);
  assert.ok(Math.abs(up.rr1 - 1.5) < 0.05 && Math.abs(up.rr2 - 3) < 0.05);
  assert.deepEqual(up.guardReasons, []);
}
// Baixa: fechamento abaixo da MA5 => venda.
const down = buildTestSignal(
  [candle(5, 100), candle(4, 100), candle(3, 100), candle(2, 100), candle(1, 99)],
  "DOT12345", now,
);
assert.ok("signal" in down && down.signal.direction === "sell");
// Vela velha / poucas velas: guarda barra, sem sinal executável.
const stale = buildTestSignal(
  [candle(9, 100), candle(8, 100), candle(7, 100), candle(6, 100), candle(5, 101)],
  "DOT12345", now,
);
assert.ok(!("signal" in stale) && stale.guardReasons.length > 0);
const few = buildTestSignal([candle(1, 100)], "DOT12345", now);
assert.ok(!("signal" in few));

// Trava DEMO: prefixo + tipo; real nunca é escolhida.
assert.ok(isDemoAccountId("DOT12345") && isDemoAccountId("VRTC123"));
assert.ok(!isDemoAccountId("ROT12345") && !isDemoAccountId("CR123") && !isDemoAccountId(null));
assert.equal(pickDemoAccount([{ id: "ROT1", type: "real" }, { id: "DOT2", type: "demo" }])?.id, "DOT2");
assert.equal(pickDemoAccount([{ id: "ROT1", type: "real" }]), null);
assert.equal(pickDemoAccount([{ id: "ROT1", type: "demo" }]), null, "tipo demo sem prefixo demo não basta");
assert.equal(pickDemoAccount(null), null);

// Fechamento por tempo: 4min, nem antes.
const opened = now.getTime();
assert.equal(testTimeCloseDue(opened, opened + TEST_STRATEGY_MAX_HOLD_MS - 1), false);
assert.equal(testTimeCloseDue(opened, opened + TEST_STRATEGY_MAX_HOLD_MS), true);
assert.equal(testTimeCloseDue(null, opened + TEST_STRATEGY_MAX_HOLD_MS), false);

// Claim: fresco ou com prova aberta nunca é roubado; velho sem prova, sim.
assert.equal(testClaimRetakable({ claimAtMs: opened, hasOpenTestPosition: false, nowMs: opened + 1000 }), false);
assert.equal(testClaimRetakable({ claimAtMs: opened, hasOpenTestPosition: true, nowMs: opened + 10 * 60_000 }), false);
assert.equal(testClaimRetakable({ claimAtMs: opened, hasOpenTestPosition: false, nowMs: opened + 91_000 }), true);
assert.equal(testClaimRetakable({ claimAtMs: null, hasOpenTestPosition: false }), true);

// Monitor: tempo vencido força fechamento DEPOIS da parcial/break-even;
// fora de sessão sem tempo vencido NÃO fecha a prova (sessão desviada).
const base = {
  stopHit: false, tp1Hit: true, tp2Hit: false, sessionEnding: false,
  partialDone: false, breakevenDone: false, moved: 2, riskDistance: 1,
};
assert.deepEqual(planMonitorActions({ ...base, timeClose: true }), ["partial-tp1", "forced-close"]);
assert.deepEqual(planMonitorActions({ ...base, timeClose: false }), ["partial-tp1"]);
assert.deepEqual(
  planMonitorActions({ ...base, tp1Hit: false, moved: 0, timeClose: true }),
  ["forced-close"],
);
assert.deepEqual(planMonitorActions({ ...base, stopHit: true, timeClose: true }), ["close-stop"]);

console.log("verify-terminal-test-strategy: OK");
