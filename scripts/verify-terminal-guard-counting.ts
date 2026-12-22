/**
 * Regressão 22/12/2026 — guardas contam OPERAÇÃO, nunca perna/contrato.
 *
 * Operação Bit Action / cópia de teste = 2 contratos. Fechamento
 * líquido negativo das 2 pernas é UM loss: não pode sozinho disparar
 * a pausa de 1h (2 losses seguidos) nem consumir 2/3 do limite do dia
 * (3 losses = para o dia). Puro, sem banco/corretora: nenhuma ordem,
 * contas demo/real intocadas, Aura hibernando não é acordada.
 * Rodar: npm run test:terminal-guard-counting
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  saoPauloDayStartMs,
  summarizeGuardOperations,
  type GuardPositionRow,
} from "../server/terminal/guardCounting.js";

const dayStart = Date.parse("2026-12-22T03:00:00.000Z"); // 00:00 BRT
const at = (hhmm: string) => `2026-12-22T${hhmm}:00.000Z`;
const leg = (
  id: number,
  signalKey: string,
  pnl: number | null,
  closedHhmm: string,
  status = "closed",
): GuardPositionRow => ({
  id,
  signalKey,
  status,
  pnl,
  openedAt: at("12:00"),
  closedAt: status === "closed" ? at(closedHhmm) : null,
});

// 1) UMA operação, 2 pernas negativas: 1 loss no dia, 1 consecutivo
//    (sem pausa de 1h), 1 operação no dia, PnL líquido somado.
const oneOpTwoLegs = summarizeGuardOperations(
  [leg(1, "op-a", -2, "13:00"), leg(2, "op-a", -2, "13:01")],
  dayStart,
);
assert.equal(oneOpTwoLegs.opsToday, 1);
assert.equal(oneOpTwoLegs.lossesToday, 1);
assert.equal(oneOpTwoLegs.consecutiveLosses, 1);
assert.equal(oneOpTwoLegs.pnlToday, -4);
assert.equal(oneOpTwoLegs.lastLossAt, Date.parse(at("13:01")));

// 2) Linha única agregada (formato atual da Aura: contract_ids com os
//    2 contratos, pnl líquido) conta igual: 1 loss.
const aggregated = summarizeGuardOperations(
  [leg(1, "op-a", -4, "13:01")],
  dayStart,
);
assert.deepEqual(aggregated, oneOpTwoLegs);

// 3) Parcial positiva + restante negativo com líquido POSITIVO: não é
//    loss e quebra a sequência (julgamento é pelo líquido da operação).
const netPositive = summarizeGuardOperations(
  [
    leg(1, "op-a", -2, "12:30"),
    leg(2, "op-a", -2, "12:31"),
    leg(3, "op-b", 3, "13:00"), // parcial 50% no TP1
    leg(4, "op-b", -1, "13:20"), // restante no break-even/trailing
  ],
  dayStart,
);
assert.equal(netPositive.opsToday, 2);
assert.equal(netPositive.lossesToday, 1);
assert.equal(netPositive.consecutiveLosses, 0);
assert.equal(netPositive.pnlToday, -2);

// 4) Perna ainda aberta: operação não fechou, não conta loss nem
//    entra na sequência (parcial sozinha nunca vira loss).
const stillOpen = summarizeGuardOperations(
  [leg(1, "op-a", -2, "13:00"), leg(2, "op-a", null, "13:00", "open")],
  dayStart,
);
assert.equal(stillOpen.opsToday, 1);
assert.equal(stillOpen.lossesToday, 0);
assert.equal(stillOpen.consecutiveLosses, 0);
assert.equal(stillOpen.pnlToday, 0);

// 5) DUAS operações líquidas negativas seguidas (4 pernas): aí sim
//    2 consecutivos = pausa de 1h a partir do fechamento mais recente.
const twoOps = summarizeGuardOperations(
  [
    leg(1, "op-a", -2, "12:30"),
    leg(2, "op-a", -2, "12:31"),
    leg(3, "op-b", -1.5, "13:00"),
    leg(4, "op-b", -1.5, "13:02"),
  ],
  dayStart,
);
assert.equal(twoOps.opsToday, 2);
assert.equal(twoOps.lossesToday, 2);
assert.equal(twoOps.consecutiveLosses, 2);
assert.equal(twoOps.lastLossAt, Date.parse(at("13:02")));

// 6) TRÊS operações negativas no dia (6 pernas): 3 losses = para o
//    dia; uma quarta linha duplicada da mesma perna não infla nada.
const threeOps = summarizeGuardOperations(
  [
    leg(1, "op-a", -2, "12:10"),
    leg(2, "op-a", -2, "12:11"),
    leg(3, "op-b", -2, "12:30"),
    leg(4, "op-b", -2, "12:31"),
    leg(5, "op-c", -2, "13:00"),
    leg(6, "op-c", -2, "13:01"),
    leg(6, "op-c", -2, "13:01"), // duplicata da consulta: ignorada
  ],
  dayStart,
);
assert.equal(threeOps.opsToday, 3);
assert.equal(threeOps.lossesToday, 3);
assert.equal(threeOps.consecutiveLosses, 3);
assert.equal(threeOps.pnlToday, -12);

// 7) Sem signal_key (legado/manual): cada linha é a própria operação;
//    PnL desconhecido nunca vira loss e quebra a sequência.
const legacy = summarizeGuardOperations(
  [
    { id: 1, status: "closed", pnl: -2, openedAt: at("12:00"), closedAt: at("12:30") },
    { id: 2, status: "closed", pnl: null, openedAt: at("12:40"), closedAt: at("13:00") },
  ],
  dayStart,
);
assert.equal(legacy.opsToday, 2);
assert.equal(legacy.lossesToday, 1);
assert.equal(legacy.consecutiveLosses, 0);

// 8) Início do dia em São Paulo: 22/12 16:20 BRT -> 22/12 03:00 UTC.
assert.equal(
  saoPauloDayStartMs(new Date("2026-12-22T19:20:00.000Z")),
  Date.parse("2026-12-22T03:00:00.000Z"),
);

// 9) O engine usa a contagem por operação (não COUNT(*) de linhas) e
//    as guardas de execução seguem as mesmas: stop/RR/parcial intactos.
const engine = readFileSync("server/terminal/engine.ts", "utf8");
assert.match(engine, /summarizeGuardOperations\(/);
assert.doesNotMatch(
  engine,
  /COUNT\(\*\)::int AS losses FROM terminal_positions/,
);
assert.match(engine, /const MAX_LOSSES_PER_DAY = 3;/);
assert.match(engine, /const PAUSE_AFTER_CONSECUTIVE_LOSSES = 2;/);
assert.match(engine, /const PAUSE_MS = 60 \* 60 \* 1000;/);

console.log("verify-terminal-guard-counting: OK");
