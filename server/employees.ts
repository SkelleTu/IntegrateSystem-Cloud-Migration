// server/employees.ts — Seção Funcionários + crédito mensal (Victor, 21/12/2026).
// Funcionário acessa a própria página (menu Funcionários → Meu Crédito):
// dados pessoais (nome completo, CPF, endereço), salário, crédito mensal
// gerado do salário, compras e quanto será descontado. Master vê todos.
// Compra no caixa por CPF cai no crédito interno existente; aqui ela vira
// desconto de folha (employee_payroll_deductions) por competência, com
// fechamento no dia configurado (default 25) e limite default 30% do
// salário — ambos configuráveis pelo master na tela.
// Durabilidade igual contas/caixa: write-through Neon antes de responder +
// checkpoint Drive; CPF nunca vai para log/chat, só fica no sistema.
import type { Express, Request } from "express";
import { localSqlite, persistLocalSqlite } from "./db.js";
import { queueDurableRow, flushDurableRows } from "./durability.js";
import { requestDurableCheckpoint } from "./googleDriveBackup.js";

const master = (req: Request) => Boolean(req.isAuthenticated?.() && req.user &&
  (String((req.user as any).role || "").toLowerCase() === "owner" ||
   String((req.user as any).username || "").toLowerCase() === "skelletu" ||
   (req.user as any).__masterAccessAuthorized === true));
const eid = (req: Request) => Number((req.user as any)?.enterpriseId || 0);
const uid = (req: Request) => Number((req.user as any)?.id || 0);
const cents = (v: any) => Math.max(0, Math.round((typeof v === "number" ? v : Number(String(v ?? 0).includes(",") ? String(v).replace(/\./g, "").replace(",", ".") : v)) * 100));
const money = (v: any) => Number(v || 0) / 100;
const txt = (v: any, max = 200) => { const t = String(v ?? "").trim().slice(0, max); return t || null; };

function cpfValido(v: any) {
  const d = String(v || "").replace(/\D/g, "");
  if (d.length !== 11 || /^(\d)\1{10}$/.test(d)) return null;
  for (const t of [9, 10]) {
    let sum = 0;
    for (let i = 0; i < t; i++) sum += Number(d[i]) * (t + 1 - i);
    if (((sum * 10) % 11) % 10 !== Number(d[t])) return null;
  }
  return d.replace(/(\d{3})(\d{3})(\d{3})(\d{2})/, "$1.$2.$3-$4");
}
const cpfDigits = (v: any) => String(v || "").replace(/\D/g, "");

function ensure() {
  localSqlite.exec(
    "CREATE TABLE IF NOT EXISTS employees(id INTEGER PRIMARY KEY AUTOINCREMENT,enterprise_id INTEGER NOT NULL,user_id INTEGER UNIQUE,credit_customer_id INTEGER,full_name TEXT,cpf TEXT,address TEXT,address_number TEXT,complement TEXT,neighborhood TEXT,city TEXT,state TEXT,zip_code TEXT,phone TEXT,email TEXT,salary_cents INTEGER NOT NULL DEFAULT 0,credit_pct REAL NOT NULL DEFAULT 30,closing_day INTEGER NOT NULL DEFAULT 25,active INTEGER NOT NULL DEFAULT 1,created_at INTEGER NOT NULL DEFAULT 0,updated_at INTEGER NOT NULL DEFAULT 0);" +
    "CREATE TABLE IF NOT EXISTS employee_payroll_deductions(id INTEGER PRIMARY KEY AUTOINCREMENT,enterprise_id INTEGER NOT NULL,employee_id INTEGER NOT NULL,purchase_id INTEGER UNIQUE,sale_id INTEGER,description TEXT NOT NULL,amount_cents INTEGER NOT NULL,competence TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'open',source TEXT NOT NULL DEFAULT 'caixa',actor_user_id INTEGER,created_at INTEGER NOT NULL DEFAULT 0,settled_at INTEGER);" +
    "CREATE TABLE IF NOT EXISTS employee_audit(id INTEGER PRIMARY KEY AUTOINCREMENT,enterprise_id INTEGER NOT NULL,employee_id INTEGER,actor_user_id INTEGER,action TEXT NOT NULL,details TEXT NOT NULL DEFAULT '{}',created_at INTEGER NOT NULL DEFAULT 0)",
  );
}
function rows(sql: string, params: any[] = []): any[] {
  const q = localSqlite.exec(sql, params);
  if (!q[0]) return [];
  return q[0].values.map((r: any[]) => { const o: any = {}; q[0].columns.forEach((k: string, i: number) => o[k] = r[i]); return o; });
}
const one = (sql: string, params: any[] = []) => rows(sql, params)[0] || null;
function audit(req: Request, employeeId: number | null, action: string, details: any = {}) {
  localSqlite.run("INSERT INTO employee_audit(enterprise_id,employee_id,actor_user_id,action,details,created_at) VALUES(?,?,?,?,?,?)",
    [eid(req), employeeId, uid(req) || null, action, JSON.stringify(details), Date.now()]);
  return Number(localSqlite.exec("SELECT last_insert_rowid()")[0]?.values?.[0]?.[0] || 0);
}
async function confirmDurable(employeeId: number, auditId = 0) {
  queueDurableRow("employees", employeeId);
  if (auditId > 0) queueDurableRow("employee_audit", auditId);
  const emp = one("SELECT credit_customer_id FROM employees WHERE id=?", [employeeId]);
  if (emp?.credit_customer_id) queueDurableRow("credit_internal_customers", Number(emp.credit_customer_id));
  for (const d of rows("SELECT id FROM employee_payroll_deductions WHERE employee_id=?", [employeeId]))
    queueDurableRow("employee_payroll_deductions", Number(d.id));
  await flushDurableRows();
  requestDurableCheckpoint("employees");
  persistLocalSqlite();
}
const durableError = (res: any) => res.status(503).json({
  message: "Não foi possível confirmar a gravação durável. Tente de novo.",
  code: "EMPLOYEE_DURABILITY_NOT_CONFIRMED",
});

// Competência (YYYY-MM) da compra pelo dia de fechamento, fuso de Araras/SP.
function competenceFor(ts: number, closingDay: number): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ts));
  let [y, m, d] = parts.split("-").map(Number);
  if (d > closingDay) { m += 1; if (m > 12) { m = 1; y += 1; } }
  return `${y}-${String(m).padStart(2, "0")}`;
}
const currentCompetence = (closingDay: number) => competenceFor(Date.now(), closingDay);

// Vincula/cria o cliente de crédito interno do funcionário pelo CPF e
// sincroniza o limite mensal = salário × percentual.
function syncCreditCustomer(emp: any): number | null {
  if (!emp.cpf) return emp.credit_customer_id ? Number(emp.credit_customer_id) : null;
  const limit = Math.round(Number(emp.salary_cents || 0) * Number(emp.credit_pct || 30) / 100);
  let cust = emp.credit_customer_id
    ? one("SELECT id FROM credit_internal_customers WHERE id=? AND enterprise_id=?", [emp.credit_customer_id, emp.enterprise_id])
    : null;
  if (!cust) cust = one(
    "SELECT id FROM credit_internal_customers WHERE enterprise_id=? AND REPLACE(REPLACE(REPLACE(cpf,'.',''),'-',''),' ','')=?",
    [emp.enterprise_id, cpfDigits(emp.cpf)]);
  const now = Date.now();
  if (cust) {
    localSqlite.run(
      "UPDATE credit_internal_customers SET full_name=?,cpf=?,address=?,address_number=?,complement=?,neighborhood=?,city=?,state=?,zip_code=?,phone=?,email=?,credit_limit_cents=?,original_limit_cents=?,updated_at=? WHERE id=? AND enterprise_id=?",
      [emp.full_name || "Funcionário", emp.cpf, emp.address || "Não informado", emp.address_number, emp.complement,
       emp.neighborhood, emp.city, emp.state, emp.zip_code, emp.phone, emp.email, limit, limit, now, cust.id, emp.enterprise_id]);
  } else {
    localSqlite.run(
      "INSERT INTO credit_internal_customers(enterprise_id,full_name,cpf,address,address_number,complement,neighborhood,city,state,zip_code,phone,email,credit_limit_cents,original_limit_cents,payment_cycle_days,notes,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,30,'Crédito mensal de funcionário',?,?)",
      [emp.enterprise_id, emp.full_name || "Funcionário", emp.cpf, emp.address || "Não informado", emp.address_number,
       emp.complement, emp.neighborhood, emp.city, emp.state, emp.zip_code, emp.phone, emp.email, limit, limit, now, now]);
    cust = { id: Number(localSqlite.exec("SELECT last_insert_rowid()")[0]?.values?.[0]?.[0]) };
  }
  if (Number(emp.credit_customer_id || 0) !== Number(cust.id))
    localSqlite.run("UPDATE employees SET credit_customer_id=?,updated_at=? WHERE id=?", [cust.id, now, emp.id]);
  return Number(cust.id);
}

// Compra do caixa (crédito interno por CPF) vira desconto de folha;
// cancelamento da venda cancela o desconto; pagamento fora da folha baixa.
function syncDeductions(emp: any) {
  if (!emp.credit_customer_id) return;
  const purchases = rows(
    "SELECT id,sale_id,description,amount_cents,paid_cents,status,purchased_at FROM credit_internal_purchases WHERE enterprise_id=? AND customer_id=?",
    [emp.enterprise_id, emp.credit_customer_id]);
  for (const p of purchases) {
    const ded = one("SELECT id,status FROM employee_payroll_deductions WHERE purchase_id=?", [p.id]);
    if (!ded) {
      if (p.status === "cancelled") continue;
      localSqlite.run(
        "INSERT INTO employee_payroll_deductions(enterprise_id,employee_id,purchase_id,sale_id,description,amount_cents,competence,status,source,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
        [emp.enterprise_id, emp.id, p.id, p.sale_id, p.description, Number(p.amount_cents),
         competenceFor(Number(p.purchased_at || Date.now()), Number(emp.closing_day || 25)),
         p.status === "paid" ? "settled" : "open", p.sale_id ? "caixa" : "credito", Number(p.purchased_at || Date.now())]);
    } else if (ded.status === "open" && p.status === "cancelled") {
      localSqlite.run("UPDATE employee_payroll_deductions SET status='cancelled' WHERE id=?", [ded.id]);
    } else if (ded.status === "open" && p.status === "paid") {
      localSqlite.run("UPDATE employee_payroll_deductions SET status='settled',settled_at=? WHERE id=?", [Date.now(), ded.id]);
    }
  }
}

// Conta subordinada (ex.: Nataly) já nasce funcionária vinculada.
function ensureLinkedEmployees(enterpriseId: number) {
  const users = rows(
    "SELECT id,username,role FROM users WHERE enterprise_id=? AND LOWER(COALESCE(role,''))<>'owner' AND LOWER(username)<>'skelletu'",
    [enterpriseId]);
  for (const u of users) {
    if (!one("SELECT id FROM employees WHERE user_id=?", [u.id])) {
      const now = Date.now();
      localSqlite.run(
        "INSERT INTO employees(enterprise_id,user_id,full_name,created_at,updated_at) VALUES(?,?,?,?,?)",
        [enterpriseId, u.id, u.username, now, now]);
    }
  }
}
function ensureOwnEmployee(req: Request) {
  ensureLinkedEmployees(eid(req));
  let emp = one("SELECT * FROM employees WHERE user_id=? AND enterprise_id=?", [uid(req), eid(req)]);
  if (!emp && !master(req)) {
    const now = Date.now();
    localSqlite.run("INSERT INTO employees(enterprise_id,user_id,full_name,created_at,updated_at) VALUES(?,?,?,?,?)",
      [eid(req), uid(req), txt((req.user as any)?.username, 120), now, now]);
    emp = one("SELECT * FROM employees WHERE user_id=?", [uid(req)]);
  }
  return emp;
}

function dashboard(emp: any) {
  syncCreditCustomer(emp);
  emp = one("SELECT * FROM employees WHERE id=?", [emp.id]) || emp;
  syncDeductions(emp);
  const limit = Math.round(Number(emp.salary_cents || 0) * Number(emp.credit_pct || 30) / 100);
  const openDebt = emp.credit_customer_id ? Number(one(
    "SELECT COALESCE(SUM(amount_cents-paid_cents),0) s FROM credit_internal_purchases WHERE enterprise_id=? AND customer_id=? AND status NOT IN ('paid','cancelled')",
    [emp.enterprise_id, emp.credit_customer_id])?.s || 0) : 0;
  const deductions = rows(
    "SELECT id,purchase_id,sale_id,description,amount_cents,competence,status,source,created_at,settled_at FROM employee_payroll_deductions WHERE employee_id=? ORDER BY created_at DESC LIMIT 100",
    [emp.id]).map((d: any) => ({ ...d, amount: money(d.amount_cents) }));
  const comp = currentCompetence(Number(emp.closing_day || 25));
  const competenceTotal = deductions
    .filter((d: any) => d.competence === comp && d.status === "open")
    .reduce((n: number, d: any) => n + Number(d.amount_cents), 0);
  const username = emp.user_id ? one("SELECT username,role FROM users WHERE id=?", [emp.user_id]) : null;
  return {
    id: emp.id, userId: emp.user_id, username: username?.username || null,
    fullName: emp.full_name, cpf: emp.cpf, address: emp.address, addressNumber: emp.address_number,
    complement: emp.complement, neighborhood: emp.neighborhood, city: emp.city, state: emp.state,
    zipCode: emp.zip_code, phone: emp.phone, email: emp.email,
    salary: money(emp.salary_cents), creditPct: Number(emp.credit_pct || 30),
    closingDay: Number(emp.closing_day || 25), active: Number(emp.active) === 1,
    creditLimit: money(limit), openDebt: money(openDebt),
    available: money(Math.max(0, limit - openDebt)),
    competence: comp, competenceTotal: money(competenceTotal),
    salaryAfterDeductions: money(Math.max(0, Number(emp.salary_cents || 0) - competenceTotal)),
    profileComplete: Boolean(emp.full_name && emp.cpf && emp.address),
    deductions,
  };
}

const PERSONAL = ["fullName", "address", "addressNumber", "complement", "neighborhood", "city", "state", "zipCode", "phone", "email"] as const;
const COL: Record<string, string> = { fullName: "full_name", address: "address", addressNumber: "address_number", complement: "complement", neighborhood: "neighborhood", city: "city", state: "state", zipCode: "zip_code", phone: "phone", email: "email" };

function applyPersonal(req: Request, emp: any, b: any): { error?: any } {
  const sets: string[] = [], params: any[] = [];
  for (const k of PERSONAL) if (b[k] !== undefined) { sets.push(`${COL[k]}=?`); params.push(txt(b[k], k === "state" ? 2 : 200)); }
  if (b.cpf !== undefined && String(b.cpf || "").trim()) {
    const cpf = cpfValido(b.cpf);
    if (!cpf) return { error: { status: 400, body: { message: "CPF inválido: confira os 11 dígitos.", field: "cpf", code: "CPF_INVALID" } } };
    const dup = one("SELECT id FROM employees WHERE enterprise_id=? AND id<>? AND REPLACE(REPLACE(REPLACE(COALESCE(cpf,''),'.',''),'-',''),' ','')=?",
      [emp.enterprise_id, emp.id, cpfDigits(cpf)]);
    if (dup) return { error: { status: 409, body: { message: "CPF já vinculado a outro funcionário.", field: "cpf", code: "CPF_DUPLICATE" } } };
    sets.push("cpf=?"); params.push(cpf);
  }
  if (sets.length) {
    localSqlite.run(`UPDATE employees SET ${sets.join(",")},updated_at=? WHERE id=?`, [...params, Date.now(), emp.id]);
  }
  return {};
}
function applyMasterFields(emp: any, b: any) {
  const sets: string[] = [], params: any[] = [];
  if (b.salary !== undefined) { sets.push("salary_cents=?"); params.push(cents(b.salary)); }
  if (b.creditPct !== undefined) { sets.push("credit_pct=?"); params.push(Math.min(100, Math.max(0, Number(b.creditPct) || 0))); }
  if (b.closingDay !== undefined) { sets.push("closing_day=?"); params.push(Math.min(28, Math.max(1, Math.round(Number(b.closingDay) || 25)))); }
  if (b.active !== undefined) { sets.push("active=?"); params.push(b.active ? 1 : 0); }
  if (sets.length) localSqlite.run(`UPDATE employees SET ${sets.join(",")},updated_at=? WHERE id=?`, [...params, Date.now(), emp.id]);
}

export function registerEmployeeRoutes(app: Express) {
  ensure();
  const auth = (req: Request, res: any) => {
    if (!req.isAuthenticated?.() || !req.user) { res.sendStatus(401); return false; }
    return true;
  };

  // Funcionário: própria página/dashboard (só os próprios dados).
  app.get("/api/employees/me", (req, res) => {
    if (!auth(req, res)) return;
    if (master(req)) return res.json({ master: true });
    const emp = ensureOwnEmployee(req);
    if (!emp) return res.status(404).json({ message: "Funcionário não vinculado." });
    res.json({ master: false, employee: dashboard(emp) });
  });
  app.put("/api/employees/me", async (req, res) => {
    if (!auth(req, res)) return;
    if (master(req)) return res.status(403).json({ message: "Conta Mestre edita funcionários pela lista." });
    const emp = ensureOwnEmployee(req);
    if (!emp) return res.status(404).json({ message: "Funcionário não vinculado." });
    const { error } = applyPersonal(req, emp, req.body || {});
    if (error) return res.status(error.status).json(error.body);
    const fresh = one("SELECT * FROM employees WHERE id=?", [emp.id]);
    syncCreditCustomer(fresh);
    const auditId = audit(req, emp.id, "employee.profile_updated", {});
    try { await confirmDurable(emp.id, auditId); } catch { return durableError(res); }
    res.json({ employee: dashboard(fresh) });
  });
  // Funcionário lança a própria compra no crédito (auditado), dentro do limite.
  app.post("/api/employees/me/purchases", async (req, res) => {
    if (!auth(req, res)) return;
    if (master(req)) return res.status(403).json({ message: "Conta Mestre lança pela ficha do funcionário." });
    const emp = ensureOwnEmployee(req);
    if (!emp) return res.status(404).json({ message: "Funcionário não vinculado." });
    const amount = cents(req.body?.amount);
    const description = txt(req.body?.description, 200) || "Compra do funcionário";
    if (amount <= 0) return res.status(400).json({ message: "Informe o valor da compra." });
    const dash = dashboard(emp);
    if (!dash.profileComplete) return res.status(409).json({ message: "Complete nome, CPF e endereço antes de usar o crédito.", code: "PROFILE_INCOMPLETE" });
    if (amount > Math.round(dash.available * 100)) return res.status(409).json({ message: "Limite de crédito mensal insuficiente." });
    const fresh = one("SELECT * FROM employees WHERE id=?", [emp.id]);
    const custId = syncCreditCustomer(fresh);
    const now = Date.now();
    const comp = currentCompetence(Number(fresh.closing_day || 25));
    const [cy, cm] = comp.split("-").map(Number);
    const due = new Date(cy, cm - 1, Number(fresh.closing_day || 25), 23, 59, 59).getTime();
    localSqlite.run(
      "INSERT INTO credit_internal_purchases(enterprise_id,customer_id,description,amount_cents,due_at,status,notes,purchased_at) VALUES(?,?,?,?,?,'open','Lançado pelo próprio funcionário',?)",
      [eid(req), custId, description, amount, due, now]);
    const purchaseId = Number(localSqlite.exec("SELECT last_insert_rowid()")[0]?.values?.[0]?.[0]);
    localSqlite.run(
      "INSERT INTO employee_payroll_deductions(enterprise_id,employee_id,purchase_id,description,amount_cents,competence,status,source,actor_user_id,created_at) VALUES(?,?,?,?,?,?,'open','funcionario',?,?)",
      [eid(req), emp.id, purchaseId, description, amount, comp, uid(req), now]);
    queueDurableRow("credit_internal_purchases", purchaseId);
    const auditId = audit(req, emp.id, "employee.purchase_created", { purchaseId, amountCents: amount, competence: comp });
    try { await confirmDurable(emp.id, auditId); } catch { return durableError(res); }
    res.status(201).json({ employee: dashboard(fresh) });
  });

  // Master: lista de todos os funcionários com crédito/compras/salário.
  app.get("/api/employees", (req, res) => {
    if (!auth(req, res)) return;
    if (!master(req)) return res.status(403).json({ message: "Acesso exclusivo da Conta Mestre." });
    ensureLinkedEmployees(eid(req));
    const list = rows("SELECT * FROM employees WHERE enterprise_id=? ORDER BY full_name,id", [eid(req)])
      .map((e: any) => dashboard(e));
    res.json({ employees: list });
  });
  app.post("/api/employees", async (req, res) => {
    if (!auth(req, res)) return;
    if (!master(req)) return res.status(403).json({ message: "Acesso exclusivo da Conta Mestre." });
    const now = Date.now();
    localSqlite.run("INSERT INTO employees(enterprise_id,full_name,created_at,updated_at) VALUES(?,?,?,?)",
      [eid(req), txt(req.body?.fullName, 200) || "Novo funcionário", now, now]);
    const id = Number(localSqlite.exec("SELECT last_insert_rowid()")[0]?.values?.[0]?.[0]);
    const emp = one("SELECT * FROM employees WHERE id=?", [id]);
    const { error } = applyPersonal(req, emp, req.body || {});
    if (error) { localSqlite.run("DELETE FROM employees WHERE id=?", [id]); return res.status(error.status).json(error.body); }
    applyMasterFields(emp, req.body || {});
    syncCreditCustomer(one("SELECT * FROM employees WHERE id=?", [id]));
    const auditId = audit(req, id, "employee.created", {});
    try { await confirmDurable(id, auditId); } catch { return durableError(res); }
    res.status(201).json({ employee: dashboard(one("SELECT * FROM employees WHERE id=?", [id])) });
  });
  app.put("/api/employees/:id", async (req, res) => {
    if (!auth(req, res)) return;
    if (!master(req)) return res.status(403).json({ message: "Acesso exclusivo da Conta Mestre." });
    const emp = one("SELECT * FROM employees WHERE id=? AND enterprise_id=?", [Number(req.params.id), eid(req)]);
    if (!emp) return res.status(404).json({ message: "Funcionário não encontrado." });
    const { error } = applyPersonal(req, emp, req.body || {});
    if (error) return res.status(error.status).json(error.body);
    applyMasterFields(emp, req.body || {});
    syncCreditCustomer(one("SELECT * FROM employees WHERE id=?", [emp.id]));
    const auditId = audit(req, emp.id, "employee.updated", {
      salarySet: req.body?.salary !== undefined, creditPct: req.body?.creditPct, closingDay: req.body?.closingDay,
    });
    try { await confirmDurable(emp.id, auditId); } catch { return durableError(res); }
    res.json({ employee: dashboard(one("SELECT * FROM employees WHERE id=?", [emp.id])) });
  });
  // Fechamento de folha: desconta a competência do salário e baixa as compras.
  app.post("/api/employees/:id/settle", async (req, res) => {
    if (!auth(req, res)) return;
    if (!master(req)) return res.status(403).json({ message: "Acesso exclusivo da Conta Mestre." });
    const emp = one("SELECT * FROM employees WHERE id=? AND enterprise_id=?", [Number(req.params.id), eid(req)]);
    if (!emp) return res.status(404).json({ message: "Funcionário não encontrado." });
    syncDeductions(emp);
    const comp = txt(req.body?.competence, 7) || currentCompetence(Number(emp.closing_day || 25));
    const open = rows("SELECT * FROM employee_payroll_deductions WHERE employee_id=? AND competence=? AND status='open'", [emp.id, comp]);
    const total = open.reduce((n: number, d: any) => n + Number(d.amount_cents), 0);
    const now = Date.now();
    for (const d of open) {
      localSqlite.run("UPDATE employee_payroll_deductions SET status='settled',settled_at=? WHERE id=?", [now, d.id]);
      if (d.purchase_id) {
        localSqlite.run("UPDATE credit_internal_purchases SET paid_cents=amount_cents,status='paid' WHERE id=? AND status<>'cancelled'", [d.purchase_id]);
        queueDurableRow("credit_internal_purchases", Number(d.purchase_id));
      }
    }
    const auditId = audit(req, emp.id, "employee.payroll_settled", { competence: comp, totalCents: total, count: open.length });
    try { await confirmDurable(emp.id, auditId); } catch { return durableError(res); }
    res.json({ settled: open.length, total: money(total), competence: comp, employee: dashboard(emp) });
  });
}
