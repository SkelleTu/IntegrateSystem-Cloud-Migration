/**
 * Paridade abertura instantânea Aura × interno (20/12/2026), puro e sem
 * rede/banco/corretora — nenhuma ordem, Aura não é acordada/sondada:
 * 1) canal autenticado persistente pré-aquecido por monitor de 1min
 *    (antes só na rodada de análise de 15min);
 * 2) OTP cunhado só no servidor (derivGetOtp; rota nunca recebe a URL);
 * 3) health com ready/serverReady (bootstrap starting=false, app=appReady);
 * 4) trade de prova pré-registrado ANTES de abrir e excluído do guarda
 *    de risco (ops/losses/P&L/pausa);
 * 5) parcial só com liquidação confirmada (PR #85, partialEntry).
 * Rodar: npm run test:terminal-instant-opening
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  CHANNEL_WARM_THROTTLE_MS,
  CHANNEL_WARM_TICK_MS,
  DEMO_PROOF_STRATEGY,
  RISK_GUARD_EXCLUDE_PROOF_SQL,
  demoProofPreRegistrationMeta,
  healthReadyFields,
  isProofRow,
  shouldWarmChannel,
} from "../server/terminal/instantOpening.js";
import { partialLiquidationConfirmed } from "../server/terminal/partialEntry.js";

const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

// 1) Monitor de 1min + decisão de aquecimento.
assert.equal(CHANNEL_WARM_TICK_MS, 60_000);
assert.equal(CHANNEL_WARM_THROTTLE_MS, 60_000);
const now = 1_000_000;
assert.equal(shouldWarmChannel({ ready: false, hibernating: false, lastAttemptMs: 0, nowMs: now }), true);
assert.equal(shouldWarmChannel({ ready: true, hibernating: false, lastAttemptMs: 0, nowMs: now }), false);
assert.equal(shouldWarmChannel({ ready: false, hibernating: true, lastAttemptMs: 0, nowMs: now }), false);
assert.equal(
  shouldWarmChannel({ ready: false, hibernating: false, lastAttemptMs: now - 30_000, nowMs: now }),
  false,
);
const engine = src("server/terminal/engine.ts");
assert.match(engine, /runChannelWarmCycle/);
assert.match(engine, /setInterval\(\s*\(\) => void runChannelWarmCycle\(\),\s*CHANNEL_WARM_TICK_MS/);
assert.match(engine, /isHibernating\(\)/);
assert.match(engine, /channelWarm: \{/);

// 2) OTP só no servidor: deriv.ts cunha, routes.ts nem importa a função.
const deriv = src("server/terminal/deriv.ts");
assert.match(deriv, /export async function derivGetOtp/);
assert.match(deriv, /\/trading\/v1\/options\/accounts\/\$\{encodeURIComponent\(accountId\)\}\/otp/);
assert.match(deriv, /const wsUrl = await derivGetOtp\(pat, appId, id\)/);
const routes = src("server/terminal/routes.ts");
assert.doesNotMatch(routes, /derivGetOtp/);

// 3) Health ready/serverReady.
assert.deepEqual(healthReadyFields(false), { status: "starting", ready: false, serverReady: false });
assert.deepEqual(healthReadyFields(true), { status: "ok", ready: true, serverReady: true });
assert.match(src("server/app.ts"), /ready: appReady,\s*\n\s*serverReady: appReady,/);
assert.match(src("server/index.ts"), /ready: false,\s*\n\s*serverReady: false,/);
assert.match(routes, /serverReady: true,/);

// 4) Pré-registro antes de abrir + exclusão do guarda.
const preIdx = routes.indexOf("proof_pre_registered");
const openIdx = routes.indexOf("await derivDemoProof(");
assert.ok(preIdx > 0 && openIdx > preIdx, "pré-registro tem que vir antes de derivDemoProof");
assert.match(routes, /proof_open_unclosed/);
const meta = demoProofPreRegistrationMeta({
  accountId: "DOT00000000",
  stakeUsd: 1,
  preRegisteredAt: "2026-12-20T04:00:00.000Z",
});
assert.equal(meta.demoProof, true);
assert.equal(meta.proofPreRegistered, true);
assert.equal(meta.excludeFromRiskGuard, true);
assert.equal(isProofRow(DEMO_PROOF_STRATEGY, null), true);
assert.equal(isProofRow("Bit Action", meta), true);
assert.equal(isProofRow("Bit Action", {}), false);
assert.match(RISK_GUARD_EXCLUDE_PROOF_SQL, /demoProof/);
assert.match(RISK_GUARD_EXCLUDE_PROOF_SQL, /excludeFromRiskGuard/);
const exclusions = engine.match(/RISK_GUARD_EXCLUDE_PROOF_SQL/g) ?? [];
// Refatoração guardCounting (22/12/2026): import + linhas do dia +
// recentes = 3 usos; ops/pnl/losses/pausa derivam dessas 2 consultas
// (prova em verify-terminal-guard-counting), sem consulta sem exclusão.
assert.ok(exclusions.length >= 3, `exclusões no guarda: ${exclusions.length}`);

// 5) Parcial só com liquidação (regressão PR #85 continua valendo).
assert.equal(partialLiquidationConfirmed({}), false);
assert.equal(partialLiquidationConfirmed({ status: "open", isSold: 0 }), false);
assert.equal(partialLiquidationConfirmed({ soldFor: 0.97, balanceAfter: 8186.39 }), true);
assert.match(engine, /partialLiquidationConfirmed\(/);

console.log("verify-terminal-instant-opening: OK");
