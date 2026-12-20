/**
 * Regressão dos furos de 19/12/2026 (posição #7 da cópia de teste):
 * 1) parcial marcada partial_done só pelo preço teórico, sem liquidação
 *    confirmada na Deriv (liquidou 48min depois);
 * 2) TP em valor calculado da entrada teórica deslocado do fill real
 *    (entrySpot), exigindo spot acima do alvo 1.
 * Puro, sem banco/corretora: nenhuma ordem, demo/real intocadas.
 * Rodar: npm run test:terminal-partial-entry
 */
import assert from "node:assert/strict";
import {
  limitOrderOffsetUsd,
  partialLiquidationConfirmed,
  recalculateLimitOrderFromEntrySpot,
} from "../server/terminal/partialEntry.js";

// --- 1) Preço no alvo NÃO confirma parcial; liquidação sim. ---
assert.equal(partialLiquidationConfirmed({}), false);
assert.equal(partialLiquidationConfirmed({ status: "open", isSold: 0 }), false);
assert.equal(partialLiquidationConfirmed({ status: "expired" }), false);
assert.equal(partialLiquidationConfirmed({ statementSellAmount: 2.67, statementBalanceAfter: 8186.45 }), true);
assert.equal(partialLiquidationConfirmed({ isSold: 1, status: "sold", sellPrice: 0.97 }), true);
assert.equal(partialLiquidationConfirmed({ soldFor: 0.97, balanceAfter: 8186.39 }), true);

// --- 2) Calibração comissão/spread medida ao vivo na demo (19/12/2026):
// stake USD 1 x100, entrySpot 46994.003, TP USD 0,17 exigia spot
// 47089.210 e SL USD 0,13 exigia 46948.227 -> offset ~USD 0,033.
const offset = limitOrderOffsetUsd({
  stake: 1,
  multiplier: 100,
  entrySpot: 46994.003,
  takeProfit: { value: 47089.21, orderAmount: 0.17 },
  stopLoss: { value: 46948.227, orderAmount: -0.13 },
});
assert.ok(offset !== null && Math.abs(offset - 0.0326) < 0.002, `offset=${offset}`);

// --- 3) Posição #7: entrada teórica 47120,9, alvo1 47274,7, fill real
// 47181,279, metade USD 2 x100. Sem recálculo o TP (USD ~0,65 da teórica)
// exigia ~47335+; recalculado do entrySpot, o spot implícito volta ao alvo.
const recalc = recalculateLimitOrderFromEntrySpot({
  direction: "buy",
  stake: 2,
  multiplier: 100,
  entrySpot: 47181.279,
  targetPrice: 47274.7,
  stopPrice: 47000,
  offsetUsd: 0.065,
});
assert.ok(
  Math.abs(recalc.impliedTakeProfitSpot - 47274.7) < 3,
  `spot implícito TP=${recalc.impliedTakeProfitSpot} (alvo 47274.7)`,
);
assert.ok(Math.abs(recalc.impliedStopSpot - 47000) < 3, `spot implícito SL=${recalc.impliedStopSpot}`);
assert.equal(recalc.breakEvenPrice, 47181.279);
assert.ok(Math.abs(recalc.riskDistance - 181.279) < 0.001);
// TP recalculado é MENOR que o da teórica (fill pior, alvo absoluto igual):
// bruto do alvo a partir do fill = 2*100*93.421/47181.279 ≈ 0,396 - offset.
assert.ok(recalc.takeProfitAmount < 0.4, `tp=${recalc.takeProfitAmount}`);

// --- 4) Venda (MULTDOWN) espelha: alvo abaixo, stop acima. ---
const sell = recalculateLimitOrderFromEntrySpot({
  direction: "sell",
  stake: 2,
  multiplier: 100,
  entrySpot: 47181.279,
  targetPrice: 47080,
  stopPrice: 47360,
  offsetUsd: 0.065,
});
assert.ok(Math.abs(sell.impliedTakeProfitSpot - 47080) < 3);
assert.ok(Math.abs(sell.impliedStopSpot - 47360) < 3);

console.log("verify-terminal-partial-entry: OK");
