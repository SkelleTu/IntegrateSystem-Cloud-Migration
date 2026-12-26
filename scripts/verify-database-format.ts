// scripts/verify-database-format.ts — PROVA do formatar/limpar banco
// (Victor, 25/12/2026) em banco de TESTE isolado (sql.js em memória +
// checkpoints em diretório temporário). NUNCA toca no banco real nem no
// Drive real. Roda com: npx tsx scripts/verify-database-format.ts
//
// Fluxo provado: popular -> funcionário 403 -> prévia com contagens ->
// frase errada não apaga -> checkpoint automático -> formatar escopo ->
// contagens zeradas só no escopo -> restaurar checkpoint -> dados voltam.
// Também: alcance tudo preserva mestre/estrutura/checkpoints/auditoria,
// checkpoint manual por dia e exclusão só explícita do dono do sistema.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import initSqlJs from "sql.js";
import {
  DatabaseFormatter, FormatError, EXTERNAL_TABLE_OWNERS,
  type CheckpointStorage, type ExternalTablesAdapter, type FormatActor,
} from "../server/database-format.js";

let failures = 0;
function check(name: string, cond: boolean, detail = "") {
  if (!cond) failures++;
  console.log(`${cond ? "OK  " : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
}
async function expectError(name: string, status: number, fn: () => Promise<unknown>) {
  try {
    await fn();
    check(name, false, "não lançou erro");
  } catch (e: any) {
    check(name, e instanceof FormatError && e.status === status,
      `status=${e?.status} code=${e?.code} ${e?.message || e}`);
  }
}

const SQL = await initSqlJs();
const db = new SQL.Database();
db.exec(`
  CREATE TABLE users(id INTEGER PRIMARY KEY, username TEXT, email TEXT, password TEXT, role TEXT, enterprise_id INTEGER);
  CREATE TABLE enterprises(id INTEGER PRIMARY KEY, name TEXT, owner_id INTEGER, status TEXT);
  CREATE TABLE settings(id INTEGER PRIMARY KEY, enterprise_id INTEGER, key TEXT, value TEXT);
  CREATE TABLE fiscal_settings(id INTEGER PRIMARY KEY, enterprise_id INTEGER, certificate TEXT);
  CREATE TABLE sales(id INTEGER PRIMARY KEY, user_id INTEGER, enterprise_id INTEGER, total_amount INTEGER, status TEXT);
  CREATE TABLE sale_items(id INTEGER PRIMARY KEY, sale_id INTEGER, item_id INTEGER, quantity INTEGER, total_price INTEGER);
  CREATE TABLE payments(id INTEGER PRIMARY KEY, sale_id INTEGER, enterprise_id INTEGER, method TEXT, amount INTEGER);
  CREATE TABLE cash_register(id INTEGER PRIMARY KEY, user_id INTEGER, enterprise_id INTEGER, status TEXT);
  CREATE TABLE tickets(id INTEGER PRIMARY KEY, ticket_number INTEGER, status TEXT);
  CREATE TABLE products(id INTEGER PRIMARY KEY, enterprise_id INTEGER, name TEXT);
  CREATE TABLE categories(id INTEGER PRIMARY KEY, name TEXT);
  CREATE TABLE batches(id INTEGER PRIMARY KEY, enterprise_id INTEGER, product_id INTEGER, quantity INTEGER);
  CREATE TABLE transactions(id INTEGER PRIMARY KEY, enterprise_id INTEGER, type TEXT, amount INTEGER);
  CREATE TABLE financial_entries(id INTEGER PRIMARY KEY, enterprise_id INTEGER, kind TEXT, amount_cents INTEGER, created_by INTEGER);
  CREATE TABLE financial_settlements(id INTEGER PRIMARY KEY, enterprise_id INTEGER, entry_id INTEGER, amount_cents INTEGER, created_by INTEGER);
  CREATE TABLE employees(id INTEGER PRIMARY KEY, enterprise_id INTEGER, user_id INTEGER, full_name TEXT);
  CREATE TABLE employee_time_punches(id INTEGER PRIMARY KEY, enterprise_id INTEGER, employee_id INTEGER, type TEXT);
  CREATE TABLE time_clock(id INTEGER PRIMARY KEY, user_id INTEGER, enterprise_id INTEGER, type TEXT);
  CREATE TABLE credit_internal_customers(id INTEGER PRIMARY KEY, enterprise_id INTEGER, full_name TEXT);
  CREATE TABLE credit_internal_purchases(id INTEGER PRIMARY KEY, enterprise_id INTEGER, customer_id INTEGER, amount_cents INTEGER);
  CREATE TABLE aura_marketing_records(id INTEGER PRIMARY KEY, enterprise_id INTEGER, actor_user_id INTEGER, title TEXT);
  CREATE TABLE mobility_entries(id INTEGER PRIMARY KEY, enterprise_id INTEGER, user_id INTEGER, kind TEXT, amount_cents INTEGER);
  CREATE TABLE platform_state(enterprise_id INTEGER, user_id INTEGER, state_json TEXT, PRIMARY KEY(enterprise_id,user_id));
  CREATE TABLE aura_account_controls(user_id INTEGER PRIMARY KEY, status TEXT, permissions TEXT);
  CREATE TABLE user_sessions(id INTEGER PRIMARY KEY, user_id INTEGER, type TEXT);
  INSERT INTO enterprises VALUES(1,'Empresa Teste',1,'active'),(2,'Outra Empresa',6,'active');
  INSERT INTO settings VALUES(1,1,'tema','escuro');
  INSERT INTO fiscal_settings VALUES(1,1,'CERTIFICADO-SECRETO');
  INSERT INTO users VALUES
    (1,'SkelleTu',NULL,'hash','owner',1),
    (2,'nataly',NULL,'hash','barber',1),
    (3,'outro',NULL,'hash','barber',1),
    (4,'dona',NULL,'hash','owner',1),
    (5,'gerente',NULL,'hash','admin',1),
    (6,'externo',NULL,'hash','barber',2);
  INSERT INTO employees VALUES(1,1,2,'Nataly Teste'),(2,1,3,'Outro Teste');
  INSERT INTO sales VALUES
    (1,2,1,1000,'completed'),(2,2,1,2000,'completed'),(3,2,1,3000,'completed'),
    (4,1,1,4000,'completed'),(5,1,1,5000,'completed'),(6,3,1,6000,'completed');
  INSERT INTO sale_items VALUES(1,1,1,1,1000),(2,2,1,1,2000),(3,4,1,1,4000),(4,6,1,1,6000);
  INSERT INTO payments VALUES(1,1,1,'pix',1000),(2,3,1,'cash',3000),(3,5,1,'pix',5000);
  INSERT INTO cash_register VALUES(1,2,1,'closed'),(2,1,1,'open');
  INSERT INTO tickets VALUES(1,1,'pending'),(2,2,'pending');
  INSERT INTO products VALUES(1,1,'Produto A'),(2,1,'Produto B'),(3,1,'Produto C'),(4,1,'Produto D');
  INSERT INTO categories VALUES(1,'Geral');
  INSERT INTO batches VALUES(1,1,1,10),(2,1,2,20);
  INSERT INTO transactions VALUES(1,1,'income',100),(2,1,'income',200),(3,1,'expense',50),(4,1,'income',300),(5,1,'expense',70);
  INSERT INTO financial_entries VALUES(1,1,'payable',1000,2),(2,1,'receivable',2000,2),(3,1,'payable',500,1);
  INSERT INTO financial_settlements VALUES(1,1,1,1000,2);
  INSERT INTO employee_time_punches VALUES(1,1,1,'in'),(2,1,1,'out'),(3,1,2,'in');
  INSERT INTO time_clock VALUES(1,2,1,'in'),(2,2,1,'out'),(3,2,1,'in'),(4,2,1,'out'),(5,1,1,'in');
  INSERT INTO credit_internal_customers VALUES(1,1,'Cliente A'),(2,1,'Cliente B');
  INSERT INTO credit_internal_purchases VALUES(1,1,1,1000),(2,1,1,2000),(3,1,2,3000);
  INSERT INTO aura_marketing_records VALUES(1,1,2,'Post A'),(2,1,2,'Post B'),(3,1,1,'Post Mestre');
  INSERT INTO mobility_entries VALUES(1,1,1,'income',2000),(2,1,NULL,'income',2500),(3,1,2,'income',1500);
  INSERT INTO platform_state VALUES(1,2,'{}'),(1,1,'{}');
  INSERT INTO aura_account_controls VALUES(2,'active','{}'),(3,'active','{}');
  INSERT INTO user_sessions VALUES(1,2,'login'),(2,1,'login');
`);

// Externo (Neon) falso em memória, mesma semântica do adaptador PG.
const externalData: Record<string, any[]> = {
  terminal_operations: [
    { id: 1, user_id: 2 }, { id: 2, user_id: 2 },
    { id: 3, user_id: 1 }, { id: 4, user_id: 1 }, { id: 5, user_id: 1 },
    { id: 6, user_id: 3 },
  ],
  terminal_positions: [{ id: 1, user_id: 2 }],
  aura_marketing_agent_runs: [
    { id: 1, enterprise_id: 1, actor_user_id: 2 },
    { id: 2, enterprise_id: 1, actor_user_id: 1 },
  ],
};
function externalMatch(table: string, row: any, ctx: any): boolean {
  const owner = EXTERNAL_TABLE_OWNERS[table] || "shared";
  if (ctx.kind === "all") {
    if (ctx.systemMaster) return true;
    if (row.enterprise_id !== undefined) return row.enterprise_id === ctx.enterpriseId;
    return ctx.enterpriseUserIds.includes(row.user_id);
  }
  if (owner === "user_id" || owner === "actor_user_id") return row[owner] === ctx.targetUserId;
  return false;
}
const external: ExternalTablesAdapter = {
  configured: () => true,
  async previewCounts(tables, ctx) {
    const out: Record<string, number> = {};
    for (const tb of tables) out[tb] = (externalData[tb] || []).filter((r) => externalMatch(tb, r, ctx)).length;
    return out;
  },
  async snapshot(tables) {
    const out: Record<string, any[]> = {};
    for (const tb of tables) out[tb] = JSON.parse(JSON.stringify(externalData[tb] || []));
    return out;
  },
  async deleteScope(tables, ctx) {
    const out: Record<string, number> = {};
    for (const tb of tables) {
      const before = (externalData[tb] || []).length;
      externalData[tb] = (externalData[tb] || []).filter((r) => !externalMatch(tb, r, ctx));
      out[tb] = before - externalData[tb].length;
    }
    return out;
  },
  async restoreAll(snapshot) {
    const out: Record<string, number> = {};
    for (const [tb, rows] of Object.entries(snapshot)) {
      externalData[tb] = JSON.parse(JSON.stringify(rows));
      out[tb] = rows.length;
    }
    return out;
  },
};

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aura-format-test-"));
const storage: CheckpointStorage = {
  describe: () => `teste isolado (${tmpDir})`,
  async save(name, bytes) {
    const data = bytes();
    fs.writeFileSync(path.join(tmpDir, name), data);
    return {
      storage: "local", ref: name, sizeBytes: data.byteLength,
      sha256: createHash("sha256").update(data).digest("hex"),
    };
  },
  async load(_s, ref) { return new Uint8Array(fs.readFileSync(path.join(tmpDir, path.basename(ref)))); },
  async remove(_s, ref) { fs.unlinkSync(path.join(tmpDir, path.basename(ref))); },
};

const formatter = new DatabaseFormatter({
  db: db as any,
  storage,
  external,
  openSqlite: (bytes) => new SQL.Database(bytes),
  systemOwnerUsernames: new Set(["skelletu", "orquideas"]),
});
const master: FormatActor = { id: 1, username: "SkelleTu", role: "owner", enterpriseId: 1, systemMaster: true };
const ownerTenant: FormatActor = { id: 4, username: "dona", role: "owner", enterpriseId: 1, systemMaster: false };
const employee: FormatActor = { id: 2, username: "nataly", role: "barber", enterpriseId: 1, systemMaster: false };
const count = (sql: string) => Number(db.exec(sql)[0]?.values?.[0]?.[0] || 0);
const DURABLE = new Set(["sales", "sale_items", "payments", "users", "aura_account_controls", "platform_state", "products", "transactions"]);

// 1) Funcionário subordinado: 403 em tudo.
await expectError("funcionário preview 403", 403, () => formatter.preview(employee, { scope: { kind: "all" } }));
await expectError("funcionário formatar 403", 403, () =>
  formatter.format(employee, { scope: { kind: "all" } }, "FORMATAR TUDO"));
await expectError("funcionário checkpoint 403", 403, () =>
  formatter.createCheckpoint(employee, { kind: "manual" }));
check("funcionário não apagou nada", count("SELECT COUNT(*) FROM sales") === 6);

// 2) Owner de tenant não alcança funcionário de outra empresa.
await expectError("owner tenant x outra empresa 403", 403, () =>
  formatter.preview(ownerTenant, { scope: { kind: "employee", userId: 6 } }));

// 3) Prévia funcionário específico (Nataly, id 2), todos os setores.
const previewEmp = await formatter.preview(master, { scope: { kind: "employee", userId: 2 } });
const tableCount = (preview: any, table: string, external = false) =>
  preview.sectors.flatMap((s: any) => s.subscopes.flatMap((sub: any) => sub.tables))
    .find((x: any) => x.table === table && x.external === external);
console.log(`\nPrévia funcionário nataly: total=${previewEmp.totalToDelete} frase="${previewEmp.confirmationPhrase}"`);
check("prévia sales da funcionária = 3", tableCount(previewEmp, "sales").count === 3);
check("prévia sale_items via venda = 2", tableCount(previewEmp, "sale_items").count === 2);
check("prévia payments via venda = 2", tableCount(previewEmp, "payments").count === 2);
check("prévia products compartilhado pulado", tableCount(previewEmp, "products").skipped === true);
check("prévia transactions compartilhado pulado", tableCount(previewEmp, "transactions").skipped === true);
check("prévia financial_entries dela = 2", tableCount(previewEmp, "financial_entries").count === 2);
check("prévia time_clock dela = 4", tableCount(previewEmp, "time_clock").count === 4);
check("prévia conta dela = 1", tableCount(previewEmp, "users").count === 1);
check("prévia terminal_operations dela = 2", tableCount(previewEmp, "terminal_operations", true).count === 2);
check("prévia mobilidade dela = 1 (NULL é do mestre)", tableCount(previewEmp, "mobility_entries").count === 1);

// 4) Frase errada não apaga; prévia velha também não.
await expectError("frase errada 400", 400, () =>
  formatter.format(master, { scope: { kind: "employee", userId: 2 } }, "formatar"));
await expectError("prévia velha 409", 409, () =>
  formatter.format(master, { scope: { kind: "employee", userId: 2 } },
    previewEmp.confirmationPhrase, previewEmp.totalToDelete + 1));
check("nada apagado nas recusas", count("SELECT COUNT(*) FROM sales") === 6 &&
  count("SELECT COUNT(*) FROM users WHERE id=2") === 1);

// 5) Formatar funcionário: checkpoint automático + só o escopo zera.
const fmtEmp = await formatter.format(master, { scope: { kind: "employee", userId: 2 } },
  previewEmp.confirmationPhrase, previewEmp.totalToDelete, DURABLE);
console.log(`Formatado funcionário: total=${fmtEmp.totalDeleted} checkpoint=${fmtEmp.checkpoint.id} (${fmtEmp.checkpoint.day}, ${fmtEmp.checkpoint.sizeBytes} bytes)`);
check("checkpoint automático criado e pronto", fmtEmp.checkpoint.kind === "auto-pre-format" &&
  fmtEmp.checkpoint.status === "ready" && fs.existsSync(path.join(tmpDir, fmtEmp.checkpoint.ref)));
check("total apagado = prévia", fmtEmp.totalDeleted === previewEmp.totalToDelete,
  `${fmtEmp.totalDeleted} vs ${previewEmp.totalToDelete}`);
check("vendas dela zeradas, mestre/outro intactos",
  count("SELECT COUNT(*) FROM sales WHERE user_id=2") === 0 &&
  count("SELECT COUNT(*) FROM sales WHERE user_id=1") === 2 &&
  count("SELECT COUNT(*) FROM sales WHERE user_id=3") === 1);
check("produtos/transações compartilhados intactos",
  count("SELECT COUNT(*) FROM products") === 4 && count("SELECT COUNT(*) FROM transactions") === 5);
check("conta dela apagada, mestre intacto",
  count("SELECT COUNT(*) FROM users WHERE id=2") === 0 &&
  count("SELECT COUNT(*) FROM users WHERE id=1") === 1);
check("terminal dela zerado, mestre intacto",
  externalData.terminal_operations.filter((r) => r.user_id === 2).length === 0 &&
  externalData.terminal_operations.filter((r) => r.user_id === 1).length === 3);
check("tombstones duráveis das vendas dela", (fmtEmp.deletedDurableKeys.sales || []).length === 3);
check("auditoria da formatação registrada",
  count(`SELECT COUNT(*) FROM aura_format_audit WHERE action='format' AND checkpoint_id='${fmtEmp.checkpoint.id}'`) === 1);

// 6) Restaurar checkpoint: dados voltam, checkpoint de segurança criado.
const restore1 = await formatter.restoreCheckpoint(master, fmtEmp.checkpoint.id,
  `RESTAURAR ${fmtEmp.checkpoint.day}`, DURABLE);
console.log(`Restaurado: safety=${restore1.safetyCheckpoint.id} tabelas=${JSON.stringify(restore1.restoredTables)}`);
check("checkpoint de segurança pré-restauração", restore1.safetyCheckpoint.kind === "auto-pre-restore");
check("vendas dela voltaram (3)", count("SELECT COUNT(*) FROM sales WHERE user_id=2") === 3);
check("conta dela voltou", count("SELECT COUNT(*) FROM users WHERE id=2") === 1);
check("terminal dela voltou (2)", externalData.terminal_operations.filter((r) => r.user_id === 2).length === 2);
check("mestre intacto na restauração", count("SELECT COUNT(*) FROM users WHERE id=1 AND role='owner'") === 1);

// 7) Modo detalhado: só vendas + catálogo, alcance tudo.
const previewDetail = await formatter.preview(master, {
  scope: { kind: "all" }, subscopes: ["vendas_caixa.vendas", "estoque.catalogo"],
});
console.log(`\nPrévia detalhada (vendas+catálogo, tudo): total=${previewDetail.totalToDelete}`);
const fmtDetail = await formatter.format(master, {
  scope: { kind: "all" }, subscopes: ["vendas_caixa.vendas", "estoque.catalogo"],
}, "FORMATAR TUDO", previewDetail.totalToDelete, DURABLE);
check("detalhado: vendas/itens/pagamentos/produtos zerados",
  count("SELECT COUNT(*) FROM sales") === 0 && count("SELECT COUNT(*) FROM sale_items") === 0 &&
  count("SELECT COUNT(*) FROM payments") === 0 && count("SELECT COUNT(*) FROM products") === 0);
check("detalhado: financeiro/clientes intactos",
  count("SELECT COUNT(*) FROM transactions") === 5 &&
  count("SELECT COUNT(*) FROM credit_internal_customers") === 2);
await formatter.restoreCheckpoint(master, fmtDetail.checkpoint.id, `RESTAURAR ${fmtDetail.checkpoint.day}`, DURABLE);
check("detalhado restaurado: vendas=6 produtos=4",
  count("SELECT COUNT(*) FROM sales") === 6 && count("SELECT COUNT(*) FROM products") === 4);

// 8) Checkpoint manual por dia + exclusão só explícita do dono do sistema.
const manual = await formatter.createCheckpoint(master, { kind: "manual", label: "Manual de teste" });
const days = formatter.listCheckpoints(master);
const today = days[0];
console.log(`\nCheckpoints por dia: ${days.map((d) => `${d.day} (${d.checkpoints.length})`).join(", ")}`);
check("lista por dia com manual+automáticos", today.checkpoints.length >= 5 &&
  today.checkpoints.some((c) => c.id === manual.id && c.kind === "manual"));
await expectError("apagar checkpoint sem frase 400", 400, () =>
  formatter.deleteCheckpoint(master, manual.id, "apagar"));
await expectError("owner tenant apagar checkpoint 403", 403, () =>
  formatter.deleteCheckpoint(ownerTenant, manual.id, "APAGAR CHECKPOINT"));
await expectError("owner tenant restaurar 403", 403, () =>
  formatter.restoreCheckpoint(ownerTenant, manual.id, `RESTAURAR ${manual.day}`));
const beforeDelete = formatter.listCheckpoints(master)[0].checkpoints.filter((c) => !c.deletedAt).length;
await formatter.deleteCheckpoint(master, manual.id, "APAGAR CHECKPOINT");
check("checkpoint apagado só na escolha explícita",
  !fs.existsSync(path.join(tmpDir, manual.ref)) &&
  formatter.listCheckpoints(master)[0].checkpoints.filter((c) => !c.deletedAt).length === beforeDelete - 1);

// 9) Formatar TUDO: mestre/estrutura/segredo/checkpoints/auditoria sobrevivem.
const previewAll = await formatter.preview(master, { scope: { kind: "all" } });
console.log(`\nPrévia tudo: total=${previewAll.totalToDelete}`);
const fmtAll = await formatter.format(master, { scope: { kind: "all" } },
  "FORMATAR TUDO", previewAll.totalToDelete, DURABLE);
console.log(`Formatado tudo: total=${fmtAll.totalDeleted} checkpoint=${fmtAll.checkpoint.id}`);
check("tudo: vendas/produtos/transações/clientes zerados",
  count("SELECT COUNT(*) FROM sales") === 0 && count("SELECT COUNT(*) FROM products") === 0 &&
  count("SELECT COUNT(*) FROM transactions") === 0 &&
  count("SELECT COUNT(*) FROM credit_internal_customers") === 0);
check("tudo: terminal zerado", externalData.terminal_operations.length === 0);
check("tudo: contas subordinadas apagadas, mestre/owner/admin preservados",
  count("SELECT COUNT(*) FROM users WHERE role IN ('owner','admin')") === 3 &&
  count("SELECT COUNT(*) FROM users") === 3);
check("tudo: estrutura e segredo fiscal preservados",
  count("SELECT COUNT(*) FROM enterprises") === 2 &&
  count("SELECT COUNT(*) FROM settings") === 1 &&
  count("SELECT COUNT(*) FROM fiscal_settings") === 1);
check("tudo: checkpoints e auditoria NÃO apagados",
  count("SELECT COUNT(*) FROM aura_checkpoints WHERE status='ready'") >= 5 &&
  count("SELECT COUNT(*) FROM aura_format_audit WHERE action='format'") >= 3);
await formatter.restoreCheckpoint(master, fmtAll.checkpoint.id, `RESTAURAR ${fmtAll.checkpoint.day}`, DURABLE);
check("tudo restaurado: vendas=6 produtos=4 usuários=6 terminal=6",
  count("SELECT COUNT(*) FROM sales") === 6 && count("SELECT COUNT(*) FROM products") === 4 &&
  count("SELECT COUNT(*) FROM users") === 6 && externalData.terminal_operations.length === 6);

console.log(`\nArquivos de checkpoint no temp: ${fs.readdirSync(tmpDir).join(", ")}`);
fs.rmSync(tmpDir, { recursive: true, force: true });
if (failures) { console.error(`\n${failures} falha(s)`); process.exit(1); }
console.log("\ndatabase-format: todos os casos OK");
