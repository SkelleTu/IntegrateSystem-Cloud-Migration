// Selftest puro do override temporário de sessão da Bit Action ORIGINAL
// (18/12/2026). Sem banco, sem corretora, nenhuma ordem: janela de 15min,
// auto-expiração/restauração do padrão, DEMO DOT93175186 exclusiva, teto
// USD 4, guardas finais, chave/fim de sessão do monitor e identidade com
// a análise original (mesmo checklist/sinal, só a sessão muda).
import assert from "node:assert/strict";
import {
  ORIGINAL_OVERRIDE_ACCOUNT_ID,
  ORIGINAL_OVERRIDE_DEFAULT_MINUTES,
  ORIGINAL_OVERRIDE_STAKE_CAP_USD,
  clampOverrideStake,
  evaluateOriginalSession,
  isOriginalOverridePosition,
  isOverrideActiveAt,
  isOverrideAsset,
  isOverrideExpiredAt,
  normalizeOverrideDurationMinutes,
  originalOverrideContext,
  originalOverrideGuardReasons,
  originalOverrideSessionEndFromKey,
  originalOverrideSessionEndMs,
  originalOverrideSignalKey,
  originalOverrideView,
  sessionFromOverrideContext,
  type OriginalOverrideState,
} from "../server/terminal/sessionOverride.js";
import { analyzeTimeframes, isSessionOpen } from "../server/terminal/strategies.js";
import type { Candle, Signal } from "../server/terminal/types.js";

// 08:45 BRT = 11:45 UTC: fora das sessões padrão (entre 07h e 09h30).
const foraDeSessao = new Date("2026-12-18T11:45:00.000Z");
const dentroDeSessao = new Date("2026-12-18T13:00:00.000Z"); // 10:00 BRT
assert.equal(isSessionOpen(foraDeSessao).open, false);
assert.equal(isSessionOpen(dentroDeSessao).open, true);

// Duração: default 15, faixa 5–30.
assert.equal(normalizeOverrideDurationMinutes(undefined), 15);
assert.equal(normalizeOverrideDurationMinutes(15), 15);
assert.equal(normalizeOverrideDurationMinutes(1), 5);
assert.equal(normalizeOverrideDurationMinutes(999), 30);
assert.equal(ORIGINAL_OVERRIDE_DEFAULT_MINUTES, 15);

const ativo: OriginalOverrideState = {
  active: true,
  startedAt: foraDeSessao.toISOString(),
  endsAt: new Date(foraDeSessao.getTime() + 15 * 60_000).toISOString(),
  updatedAt: foraDeSessao.toISOString(),
};
const inativo: OriginalOverrideState = {
  active: false, startedAt: null, endsAt: null, updatedAt: null,
};

// Ativo fora de sessão: sessão efetiva aberta só na janela de teste.
const sessaoOverride = evaluateOriginalSession(ativo, foraDeSessao);
assert.equal(sessaoOverride.open, true);
assert.equal(sessaoOverride.overrideActive, true);
assert.equal(sessaoOverride.remainingSeconds, 15 * 60);
assert.match(sessaoOverride.label, /DOT93175186/);
assert.match(sessaoOverride.label, /04h–07h, 09h30–12h, 14h–17h/);

// Inativo = padrão intacto, dentro e fora de sessão.
assert.equal(evaluateOriginalSession(inativo, foraDeSessao).open, false);
assert.equal(evaluateOriginalSession(inativo, dentroDeSessao).open, true);
assert.equal(evaluateOriginalSession(inativo, foraDeSessao).overrideActive, false);

// Expiração: ativo vencido não abre e é detectado p/ auto-restaurar+logar.
const depoisDoFim = new Date(foraDeSessao.getTime() + 16 * 60_000);
assert.equal(isOverrideActiveAt(ativo, depoisDoFim), false);
assert.equal(isOverrideExpiredAt(ativo, depoisDoFim), true);
assert.equal(evaluateOriginalSession(ativo, depoisDoFim).open, false);
assert.equal(isOverrideExpiredAt(inativo, depoisDoFim), false);
// Ativo sem endsAt nunca abre (dúvida = padrão).
assert.equal(isOverrideActiveAt({ ...ativo, endsAt: null }, foraDeSessao), false);

// View get/activate/restore/health.
const view = originalOverrideView(ativo, foraDeSessao);
assert.equal(view.active, true);
assert.equal(view.sessionOpen, true);
assert.equal(view.normalSessionOpen, false);
assert.equal(view.accountId, "DOT93175186");
assert.equal(view.stakeCapTotal, 4);
assert.equal(view.standardWindows, "04h–07h, 09h30–12h, 14h–17h (Brasília)");
const viewPadrao = originalOverrideView(inativo, foraDeSessao);
assert.equal(viewPadrao.active, false);
assert.equal(viewPadrao.sessionOpen, false);
assert.match(viewPadrao.sessionLabel, /padrão do sócio/);

// Contexto capturado na perna: expirar no meio não fecha a perna.
const contexto = originalOverrideContext(ativo, foraDeSessao);
assert.equal(contexto.active, true);
assert.equal(sessionFromOverrideContext(contexto, depoisDoFim).open, true);
assert.equal(sessionFromOverrideContext(contexto, depoisDoFim).overrideActive, true);

// Fim de sessão do monitor: maior entre fim do override, abertura+15min
// e fim da janela padrão (quando aberta).
assert.equal(
  originalOverrideSessionEndMs(ativo.endsAt, foraDeSessao),
  foraDeSessao.getTime() + 15 * 60_000,
);
const fimPadrao = originalOverrideSessionEndMs(
  new Date(dentroDeSessao.getTime() + 5 * 60_000).toISOString(),
  dentroDeSessao,
);
assert.ok(fimPadrao >= dentroDeSessao.getTime() + 15 * 60_000);

// Teto rígido USD 4.
assert.equal(clampOverrideStake(1000), ORIGINAL_OVERRIDE_STAKE_CAP_USD);
assert.equal(clampOverrideStake(2), 2);
assert.equal(clampOverrideStake(null), 4);
assert.equal(clampOverrideStake(0), 4);

// Só BTC/ETH; SOL nunca entra no override.
assert.equal(isOverrideAsset("BTC"), true);
assert.equal(isOverrideAsset("ETH"), true);
assert.equal(isOverrideAsset("SOL"), false);

// Chave da posição: prefixo + fim de sessão do monitor embutido.
const chave = originalOverrideSignalKey("BTC|buy|zona|1|2|t", contexto.sessionEndAtMs);
assert.ok(isOriginalOverridePosition({ signalKey: chave }));
assert.equal(originalOverrideSessionEndFromKey(chave), contexto.sessionEndAtMs);
assert.equal(originalOverrideSignalKey(chave, 123), chave, "prefixo não duplica");
assert.ok(!isOriginalOverridePosition({ signalKey: "BTC|buy|zona" }));
assert.equal(originalOverrideSessionEndFromKey("BTC|buy|zona"), null);

// Guardas finais: conta EXATA, coerência, stop ≤1,5%, RR ≥1:2, SOL fora.
const sinalOk: Signal = {
  asset: "BTC", strategy: "Bit Action", direction: "buy",
  entry: 100, stop: 99, tp1: 101.5, tp2: 103, rr: 2.25,
  reason: "teste", signalKey: chave,
};
assert.deepEqual(originalOverrideGuardReasons(sinalOk, ORIGINAL_OVERRIDE_ACCOUNT_ID), []);
assert.ok(originalOverrideGuardReasons(sinalOk, "ROT91873242").length > 0, "conta real barrada");
assert.ok(originalOverrideGuardReasons(sinalOk, "DOT99999999").length > 0, "outra demo barrada");
assert.ok(originalOverrideGuardReasons(sinalOk, null).length > 0, "sem conta barrado");
assert.ok(
  originalOverrideGuardReasons({ ...sinalOk, asset: "SOL" }, ORIGINAL_OVERRIDE_ACCOUNT_ID).length > 0,
  "SOL nunca executa sob override",
);
assert.ok(originalOverrideGuardReasons({ ...sinalOk, stop: 98 }, ORIGINAL_OVERRIDE_ACCOUNT_ID).length > 0);
assert.ok(originalOverrideGuardReasons({ ...sinalOk, rr: 1.5 }, ORIGINAL_OVERRIDE_ACCOUNT_ID).length > 0);
assert.ok(originalOverrideGuardReasons({ ...sinalOk, tp1: 99.5 }, ORIGINAL_OVERRIDE_ACCOUNT_ID).length > 0);

// Mesma análise da original: fora de sessão sem override não sinaliza;
// com override avalia o MESMO checklist (7 itens); dentro de sessão, com
// e sem override aberto, checklist/veredito idênticos.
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
  m1: mkCandles(60, 99.9, 60_000),
};
const semOverride = analyzeTimeframes({ ...candles, asset: "BTC", now: foraDeSessao });
assert.equal(semOverride.sessionOpen, false);
assert.equal(semOverride.signal, null);
const comOverride = analyzeTimeframes({
  ...candles, asset: "BTC", now: foraDeSessao, sessionOverride: sessaoOverride,
});
assert.equal(comOverride.sessionOpen, true);
assert.equal(comOverride.checklist.length, semOverride.checklist.length);
assert.deepEqual(
  comOverride.checklist.map((c) => [c.key, c.ok]),
  semOverride.checklist.map((c) => [c.key, c.ok]),
  "checklist idêntico com/sem override — só a sessão muda",
);
const dentroPadrao = analyzeTimeframes({ ...candles, asset: "BTC", now: dentroDeSessao });
const dentroOverride = analyzeTimeframes({
  ...candles,
  asset: "BTC",
  now: dentroDeSessao,
  sessionOverride: evaluateOriginalSession(
    { ...ativo, endsAt: new Date(dentroDeSessao.getTime() + 15 * 60_000).toISOString() },
    dentroDeSessao,
  ),
});
assert.deepEqual(
  dentroOverride.checklist.map((c) => [c.key, c.ok]),
  dentroPadrao.checklist.map((c) => [c.key, c.ok]),
);

console.log("verify-terminal-session-override: OK");
