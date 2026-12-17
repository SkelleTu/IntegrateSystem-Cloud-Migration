/**
 * Regressão da ordem do monitor de posições (17/12/2026): fechamento
 * forçado de fim de sessão/TP2 nunca antes das transições do mesmo ciclo
 * (parcial 50% TP1, break-even 1:1, trailing). Puro, sem banco/corretora:
 * nenhuma ordem é colocada, conta real/demo intocadas.
 * Rodar: npm run test:terminal-monitor-order
 */
import assert from "node:assert/strict";
import { planMonitorActions } from "../server/terminal/monitorOrder.js";

const base = {
  stopHit: false,
  tp1Hit: false,
  tp2Hit: false,
  sessionEnding: false,
  partialDone: false,
  breakevenDone: false,
  moved: 0,
  riskDistance: 2,
};

// 1) Bug original: TP1 atingido + fim de sessão no mesmo ciclo ->
//    parcial primeiro, forçado fecha o restante depois, mesmo ciclo.
assert.deepEqual(
  planMonitorActions({ ...base, tp1Hit: true, sessionEnding: true, moved: 3 }),
  ["partial-tp1", "forced-close"],
);

// 2) TP2 implica TP1: parcial registrada antes de fechar o restante.
assert.deepEqual(
  planMonitorActions({ ...base, tp1Hit: true, tp2Hit: true, moved: 5 }),
  ["partial-tp1", "forced-close"],
);

// 3) Fim de sessão com 1:1 a favor e sem TP1: break-even + trailing
//    antes do forçado (se o forçado falhar, stop já está protegido).
assert.deepEqual(
  planMonitorActions({ ...base, sessionEnding: true, moved: 2 }),
  ["breakeven", "trailing", "forced-close"],
);

// 4) Fim de sessão já em break-even: trailing antes do forçado.
assert.deepEqual(
  planMonitorActions({ ...base, sessionEnding: true, breakevenDone: true, moved: 2.5 }),
  ["trailing", "forced-close"],
);

// 5) Fim de sessão sem nenhuma transição devida: só o forçado.
assert.deepEqual(
  planMonitorActions({ ...base, sessionEnding: true, moved: 0.5 }),
  ["forced-close"],
);

// 6) Stop atingido vence tudo, mesmo com TP1/sessão no mesmo ciclo.
assert.deepEqual(
  planMonitorActions({ ...base, stopHit: true, tp1Hit: true, sessionEnding: true, moved: -2 }),
  ["close-stop"],
);

// 7) Sem forçado, comportamento anterior preservado: parcial retorna o
//    ciclo (trailing só no próximo); 1:1 faz break-even + trailing.
assert.deepEqual(planMonitorActions({ ...base, tp1Hit: true, moved: 3 }), ["partial-tp1"]);
assert.deepEqual(planMonitorActions({ ...base, moved: 2 }), ["breakeven", "trailing"]);
assert.deepEqual(planMonitorActions({ ...base, breakevenDone: true, moved: 2.5 }), ["trailing"]);
assert.deepEqual(planMonitorActions({ ...base, moved: 0.5 }), []);

// 8) Parcial já feita + fim de sessão: trailing e depois o restante.
assert.deepEqual(
  planMonitorActions({
    ...base,
    tp1Hit: true,
    sessionEnding: true,
    partialDone: true,
    breakevenDone: true,
    moved: 3,
  }),
  ["trailing", "forced-close"],
);

console.log("verify-terminal-monitor-order: OK");
