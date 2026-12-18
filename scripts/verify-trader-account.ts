// Verificação da conta trader (sócio): só Renda Variável, vinculada à
// empresa do master (aparece no painel) e com senha de login de verdade.
// Rodar: npm run test:trader-account
import assert from "node:assert/strict";
import {
  ACCOUNT_MODULES,
  defaultPermissionsForRole,
  emptyPermissions,
  hasAnyPermission,
  isValidPasswordForRole,
  planBranchAccountCreation,
} from "../server/account-permissions.ts";

// Trader: dashboard só visualizar + Renda Variável operacional; resto nada.
const trader = defaultPermissionsForRole("trader");
assert.deepEqual(trader.dashboard, { view: true, create: false, edit: false, delete: false, approve: false, administer: false });
assert.deepEqual(trader.variable_income, { view: true, create: true, edit: true, delete: true, approve: true, administer: false });
for (const m of ACCOUNT_MODULES) {
  if (m === "dashboard" || m === "variable_income") continue;
  assert.equal(hasAnyPermission({ [m]: trader[m] }), false, `trader não pode ter acesso a ${m}`);
}
// Sem caixa/ponto (o default antigo de subordinada não vale para trader).
assert.equal(trader.cashier.view, false);
assert.equal(trader.timeclock.view, false);
assert.equal(trader.master.view, false);
assert.equal(trader.account_branches.view, false);

// Senha: trader >= 8; equipe continua PIN de 4 dígitos.
assert.equal(isValidPasswordForRole("trader", "1234567"), false);
assert.equal(isValidPasswordForRole("trader", "12345678"), true);
assert.equal(isValidPasswordForRole("trader", "senha-do-socio"), true);
assert.equal(isValidPasswordForRole("barber", "1234"), true);
assert.equal(isValidPasswordForRole("barber", "12345"), false);
assert.equal(isValidPasswordForRole("owner", "abcd"), false);

// Vínculo com a empresa do master: é o que faz aparecer no painel.
const plan = planBranchAccountCreation({
  accountType: "trader", masterEnterpriseId: 7,
  username: "socio", email: "Socio@Exemplo.com", password: "senha-forte-1",
});
assert.equal(plan.ok, true);
if (plan.ok) {
  assert.equal(plan.role, "trader");
  assert.equal(plan.enterpriseId, 7);
  assert.equal(plan.email, "socio@exemplo.com");
  assert.deepEqual(plan.permissions, trader);
}
// Sem empresa do master, não cria conta órfã (enterprise_id NULL some do painel).
assert.equal(planBranchAccountCreation({ accountType: "trader", masterEnterpriseId: null, username: "socio", email: "s@e.com", password: "senha-forte-1" }).ok, false);
assert.equal(planBranchAccountCreation({ accountType: "trader", masterEnterpriseId: 0, username: "socio", email: "s@e.com", password: "senha-forte-1" }).ok, false);
// Trader sem e-mail ou com senha curta não cria.
assert.equal(planBranchAccountCreation({ accountType: "trader", masterEnterpriseId: 7, username: "socio", email: "", password: "senha-forte-1" }).ok, false);
assert.equal(planBranchAccountCreation({ accountType: "trader", masterEnterpriseId: 7, username: "socio", email: "s@e.com", password: "1234" }).ok, false);
// Tipo desconhecido não vira subordinada silenciosamente.
assert.equal(planBranchAccountCreation({ accountType: "superadmin", masterEnterpriseId: 7, username: "xpto", password: "1234" }).ok, false);
// Staff/master seguem como antes.
const staff = planBranchAccountCreation({ accountType: "staff", masterEnterpriseId: 7, username: "equipe", password: "1234" });
assert.equal(staff.ok && staff.role, "barber");
const master = planBranchAccountCreation({ accountType: "master", masterEnterpriseId: 7, username: "outro", password: "1234" });
assert.equal(master.ok && master.role, "owner");

// Cadastro público pendente: nenhum módulo até o master aprovar.
assert.equal(hasAnyPermission(emptyPermissions()), false);

console.log("verify-trader-account: OK (trader só Renda Variável, empresa herdada do master, senha >= 8)");
