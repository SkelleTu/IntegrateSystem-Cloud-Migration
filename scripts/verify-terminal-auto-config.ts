// Verificação da autoconfiguração pela banca (regra 13/12/2026).
// Rodar: npm run test:terminal-auto-config
import assert from "node:assert/strict";
import {
  clampRiskPct,
  recommendedFromBankroll,
  selectDerivBankroll,
  stakeForSignal,
} from "../server/terminal/autoConfig.ts";

// Exemplo calculado: banca USD 8.215,87
const cfg = recommendedFromBankroll(8215.87);
assert.equal(cfg.status, "ok");
assert.equal(cfg.capital, 8215.87);
assert.equal(cfg.riskPct, 1);
assert.equal(cfg.riskAmount, 82.16);
assert.equal(cfg.stake, 82.16);
assert.equal(cfg.dailyLossLimit, 246.48);
assert.deepEqual(cfg.goals, { daily: 164.32, weekly: 410.79, monthly: 1232.38 });

// Banca zerada/ausente: aguardando banca, nada inventado
for (const banca of [0, -10, null, undefined]) {
  const c = recommendedFromBankroll(banca as never);
  assert.equal(c.status, "aguardando-banca");
  assert.equal(c.capital, null);
  assert.equal(c.stake, null);
  assert.equal(c.goals.daily, null);
}

// Risco manual explícito respeitado com clamp 1–2%
assert.equal(clampRiskPct(2), 2);
assert.equal(clampRiskPct(5), 2);
assert.equal(clampRiskPct(0.5), 1);
assert.equal(clampRiskPct(0.015), 1.5);
assert.equal(recommendedFromBankroll(1000, 2).riskAmount, 20);

// Stake milimétrica pelo stop
const deriv = stakeForSignal({ capital: 8215.87, riskPct: 1, entry: 100, stop: 98.5, broker: "deriv" });
assert.equal(deriv?.stake, 82.16); // multiplicador consome o stake no stop
const binance = stakeForSignal({ capital: 8215.87, riskPct: 1, entry: 100, stop: 98.5, broker: "binance" });
assert.equal(binance?.stake, 5477.33); // 82,16 / 1,5% (arredondado)
assert.equal(binance?.stopDistancePct, 0.015);
// Stake nunca passa do capital
const capped = stakeForSignal({ capital: 100, riskPct: 2, entry: 100, stop: 99.9, broker: "binance" });
assert.equal(capped?.stake, 100);
// Sem capital/stop válido: não dimensiona
assert.equal(stakeForSignal({ capital: null, riskPct: 1, entry: 100, stop: 99, broker: "deriv" }), null);
assert.equal(stakeForSignal({ capital: 100, riskPct: 1, entry: 100, stop: 100, broker: "deriv" }), null);

// Regressão 13/12/2026: Deriv demo conectada e selecionada com saldo,
// real zerada — settings/metas e RISCO E SESSÃO (mesma fonte única via
// selectDerivBankroll/currentBankroll) enxergam banca 8.215,87, limite
// 246,48 e NÃO ficam em "aguardando banca".
const contas = [
  { id: "ROT91873242", balance: 0, currency: "USD" },
  { id: "DOT93175186", balance: 8215.87, currency: "USD" },
];
const bancaRisco = selectDerivBankroll(contas, "DOT93175186");
assert.equal(bancaRisco?.balance, 8215.87);
assert.equal(bancaRisco?.accountId, "DOT93175186");
const estadoRisco = recommendedFromBankroll(bancaRisco?.balance ?? null);
assert.equal(estadoRisco.status, "ok");
assert.equal(estadoRisco.dailyLossLimit, 246.48);
// Conta selecionada zerada continua aguardando banca, mesmo com outra
// conta com saldo; sem contas também.
assert.equal(selectDerivBankroll(contas, "ROT91873242"), null);
assert.equal(selectDerivBankroll([], "DOT93175186"), null);
assert.equal(
  recommendedFromBankroll(selectDerivBankroll(contas, "ROT91873242")?.balance ?? null).status,
  "aguardando-banca",
);

console.log("verify-terminal-auto-config: OK", cfg);
