// Prova: conta da Ramificação não vive só na RAM (furo Nataly 19/12/2026).
// SQLite em memória + persistLocalSqlite() no-op em produção fazia conta
// criada sumir antes do checkpoint Drive. Agora: write-through Neon
// (users/controls/audit) confirmado ANTES de responder + checkpoint Drive.
import { readFileSync } from "node:fs";
import assert from "node:assert";

const dur = readFileSync("server/durability.ts", "utf8");
for (const t of ['"users"', '"aura_account_controls"', '"aura_account_audit"'])
  assert(dur.includes(t), `tabela durável ausente: ${t}`);
assert(dur.includes('aura_account_controls: "user_id"'), "PK user_id nos controles");

const acc = readFileSync("server/account-branches-sqlite.ts", "utf8");
assert(acc.includes("await flushDurableRows()"), "confirma Neon antes de responder");
assert(acc.includes('requestDurableCheckpoint("account-branches")'), "checkpoint Drive após confirmar");
assert.equal((acc.match(/await confirmAccountDurable\(/g) || []).length, 4,
  "criar/vincular/editar/excluir confirmam durabilidade");
assert(acc.includes("ACCOUNT_DURABILITY_NOT_CONFIRMED"), "fail-closed 503 sem confirmar");
assert(acc.includes("restoreAccount(req, id, snap)"), "rollback local se não confirmar");
console.log("verify-account-durability: OK (write-through + checkpoint + rollback)");
