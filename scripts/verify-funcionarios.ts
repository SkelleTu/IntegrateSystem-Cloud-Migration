// verify-funcionarios.ts — seção Funcionários + crédito mensal (21/12/2026).
import { readFileSync } from "node:fs";
const read = (p: string) => readFileSync(p, "utf8");
let fails = 0;
const check = (name: string, ok: boolean) => { console.log(`${ok ? "OK " : "FAIL"} ${name}`); if (!ok) fails++; };

const emp = read("server/employees.ts");
check("tabelas employees/deductions/audit", emp.includes("CREATE TABLE IF NOT EXISTS employees") &&
  emp.includes("employee_payroll_deductions") && emp.includes("employee_audit"));
check("defaults 30% e fechamento dia 25", emp.includes("credit_pct REAL NOT NULL DEFAULT 30") &&
  emp.includes("closing_day INTEGER NOT NULL DEFAULT 25"));
check("funcionário só próprios dados (/me por user_id)", emp.includes('"/api/employees/me"') &&
  emp.includes("WHERE user_id=? AND enterprise_id=?"));
check("master vê todos, subordinada não lista", emp.includes('app.get("/api/employees"') &&
  emp.includes("Acesso exclusivo da Conta Mestre"));
check("subordinada vinculada nasce funcionária (Nataly)", emp.includes("ensureLinkedEmployees"));
check("limite = salário × percentual no crédito interno", emp.includes("syncCreditCustomer") &&
  emp.includes("effectiveSalaryCents(emp) * Number(emp.credit_pct"));
check("compra caixa por CPF vira desconto de folha", emp.includes("syncDeductions") &&
  emp.includes("competenceFor"));
check("fechamento de folha baixa compras", emp.includes("/settle") && emp.includes("paid_cents=amount_cents"));
check("durabilidade write-through + checkpoint", emp.includes("flushDurableRows") &&
  emp.includes('requestDurableCheckpoint("employees")'));
check("CPF validado e único por empresa", emp.includes("cpfValido") && emp.includes("CPF_DUPLICATE"));

const app = read("server/app.ts");
check("rotas registradas no app", app.includes("registerEmployeeRoutes(app)"));
const routes = read("server/routes.ts");
check("RBAC self-service /api/employees", routes.includes('p.startsWith("/api/employees")'));
const dur = read("server/durability.ts");
check("tabelas duráveis", dur.includes('"employees","employee_payroll_deductions","employee_audit"') &&
  dur.includes('"credit_internal_customers"'));

const credit = read("server/credit-internal-sqlite.ts");
check("dívida não conta cancelada", !credit.includes("status<>'paid'") &&
  credit.includes("status NOT IN ('paid','cancelled')"));
check("DELETE cliente corrigido", credit.includes('DELETE FROM credit_internal_customers WHERE id=?'));
check("busca caixa exige termo e não vaza cadastro", credit.includes("return res.json([])") &&
  !credit.includes("x.phone"));
const storage = read("server/storage.ts");
check("venda: dívida não conta cancelada", storage.includes("status NOT IN ('paid','cancelled')"));

const navbar = read("client/src/components/layout/Navbar.tsx");
check("menu opção única Funcionários/Meu Perfil", navbar.includes('"/funcionarios"') &&
  navbar.includes('"Meu Perfil"'));
const appTsx = read("client/src/App.tsx");
check("rota /funcionarios", appTsx.includes('path="/funcionarios"'));
const page = read("client/src/pages/Funcionarios.tsx");
check("página funcionário + master", page.includes("Meu Perfil") && page.includes("Fechar folha") &&
  page.includes("somente leitura"));
const sw = read("client/public/sw.js");
check("SW bump v18", /aura-system-pwa-v(1[89]|[2-9][0-9]+)/.test(sw));

if (fails) { console.error(`${fails} falhas`); process.exit(1); }
console.log("verify-funcionarios OK");
