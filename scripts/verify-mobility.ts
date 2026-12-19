// Verificação do Duzzy Mobility: agregação dia/semana(seg–dom)/mês no fuso
// America/Sao_Paulo, bordas [start,end), cancelado fora, centavos inteiros,
// parse de valor e permissões owner-only. Rodar: npm run test:mobility
import assert from "node:assert/strict";
import {
  mobilityWindow, summarizeMobility, parseMoneyToCents, spMidnightMs,
} from "../shared/mobility-core.ts";
import { defaultPermissionsForRole } from "../server/account-permissions.ts";

// 19/12/2026 é sábado. 15:00 SP = 18:00 UTC.
const sat = Date.parse("2026-12-19T18:00:00Z");
const day = mobilityWindow("day", sat);
assert.equal(day.startDate, "2026-12-19");
assert.equal(day.endDate, "2026-12-19");
assert.equal(day.startMs, Date.parse("2026-12-19T03:00:00Z")); // meia-noite SP
assert.equal(day.endMs, Date.parse("2026-12-20T03:00:00Z"));

const week = mobilityWindow("week", sat);
assert.equal(week.startDate, "2026-12-14"); // segunda
assert.equal(week.endDate, "2026-12-20"); // domingo
// Domingo pertence à mesma semana; segunda seguinte abre outra.
assert.equal(mobilityWindow("week", Date.parse("2026-12-20T15:00:00Z")).startDate, "2026-12-14");
assert.equal(mobilityWindow("week", Date.parse("2026-12-21T15:00:00Z")).startDate, "2026-12-21");

const month = mobilityWindow("month", sat);
assert.equal(month.startDate, "2026-12-01");
assert.equal(month.endDate, "2026-12-31");
assert.equal(mobilityWindow("month", Date.parse("2027-01-01T02:00:00Z")).startDate, "2026-12-01"); // ainda 31/12 23h SP
assert.equal(spMidnightMs(2026, 12, 19), day.startMs);

const ride = (ms: number, cents = 1500) => ({
  kind: "income" as const, category: "corrida", amountCents: cents, occurredAtMs: ms,
});
const fuel = (ms: number, cents = 10000) => ({
  kind: "expense" as const, category: "combustivel", amountCents: cents, occurredAtMs: ms,
});
const entries = [
  ride(day.startMs), // borda inicial: dentro
  ride(day.endMs - 1, 2000), // último ms do dia: dentro
  ride(day.endMs, 9999), // borda final exclusiva: fora do dia, dentro da semana/mês
  ride(day.startMs - 1, 8888), // ontem: fora do dia, dentro da semana/mês
  fuel(sat, 12000),
  { ...ride(sat, 7777), cancelledAt: sat }, // cancelado: nunca conta
  { kind: "expense" as const, category: "manutencao", amountCents: 5000, occurredAtMs: sat },
];

const d = summarizeMobility(entries, "day", sat);
assert.equal(d.rides, 2);
assert.equal(d.incomeCents, 3500);
assert.equal(d.expenseCents, 17000);
assert.equal(d.balanceCents, -13500);
assert.equal(d.avgTicketCents, 1750);
assert.equal(d.fuelCents, 12000);
assert.equal(d.maintenanceCents, 5000);
assert.equal(d.series.length, 24);
assert.equal(d.series.reduce((a, b) => a + b.incomeCents, 0), d.incomeCents);
assert.equal(d.series.reduce((a, b) => a + b.expenseCents, 0), d.expenseCents);

const w = summarizeMobility(entries, "week", sat);
assert.equal(w.series.length, 7);
assert.deepEqual(w.series.map((b) => b.label), ["seg", "ter", "qua", "qui", "sex", "sáb", "dom"]);
assert.equal(w.rides, 4); // inclui ontem (sex) e domingo 00:00
assert.equal(w.incomeCents, 1500 + 2000 + 9999 + 8888);

const m = summarizeMobility(entries, "month", sat);
assert.equal(m.series.length, 31);
assert.equal(m.rides, 4);
assert.equal(m.balanceCents, m.incomeCents - m.expenseCents);

// Mês curto e virada de ano.
assert.equal(summarizeMobility([], "month", Date.parse("2027-02-10T15:00:00Z")).series.length, 28);
assert.equal(summarizeMobility([], "day", sat).avgTicketCents, 0);

// Centavos: parse aceita formato BR e número; rejeita zero/negativo/lixo.
assert.equal(parseMoneyToCents(15), 1500);
assert.equal(parseMoneyToCents(15.5), 1550);
assert.equal(parseMoneyToCents("15"), 1500);
assert.equal(parseMoneyToCents("15,50"), 1550);
assert.equal(parseMoneyToCents("R$ 15,00"), 1500);
assert.equal(parseMoneyToCents("1.234,56"), 123456);
assert.equal(parseMoneyToCents("15.00"), 1500);
assert.equal(parseMoneyToCents(0), null);
assert.equal(parseMoneyToCents(-15), null);
assert.equal(parseMoneyToCents("-15,00"), null);
assert.equal(parseMoneyToCents("abc"), null);
assert.equal(parseMoneyToCents("15,999"), null);
assert.equal(parseMoneyToCents(""), null);

// Idempotência é do banco (UNIQUE enterprise+key); aqui a regra de permissão:
// mobility só owner — admin/trader/staff sem nada.
const owner = defaultPermissionsForRole("owner");
assert.equal(owner.mobility.view, true);
assert.equal(owner.mobility.create, true);
for (const role of ["admin", "trader", "barber"]) {
  const p = defaultPermissionsForRole(role);
  assert.equal(p.mobility.view, false, `${role} não pode ver Duzzy Mobility`);
  assert.equal(p.mobility.create, false, `${role} não pode lançar no Duzzy Mobility`);
}

console.log("verify-mobility: OK (bordas SP, semana seg–dom, cancelado fora, centavos, owner-only)");
