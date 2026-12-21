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
import { randomBytes, scryptSync, timingSafeEqual, createHash, createPublicKey, verify as cryptoVerify } from "node:crypto";
import { localSqlite, persistLocalSqlite } from "./db.js";
import { queueDurableRow, flushDurableRows } from "./durability.js";
import { requestDurableCheckpoint } from "./googleDriveBackup.js";

const master = (req: Request) => Boolean(req.isAuthenticated?.() && req.user &&
  (String((req.user as any).role || "").toLowerCase() === "owner" ||
   String((req.user as any).username || "").toLowerCase() === "skelletu" ||
   (req.user as any).__masterAccessAuthorized === true));
// Master de verdade vs funcionário com elevação temporária pela senha
// mestre (/api/auth/authorize-master, 5 min): elevação só edita o próprio
// perfil/calendário, nunca o de outro funcionário.
const realMaster = (req: Request) => Boolean(req.isAuthenticated?.() && req.user &&
  (String((req.user as any).role || "").toLowerCase() === "owner" ||
   String((req.user as any).username || "").toLowerCase() === "skelletu"));
const masterElevated = (req: Request) => Boolean((req.user as any)?.__masterAccessAuthorized === true);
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
    "CREATE TABLE IF NOT EXISTS employee_audit(id INTEGER PRIMARY KEY AUTOINCREMENT,enterprise_id INTEGER NOT NULL,employee_id INTEGER,actor_user_id INTEGER,action TEXT NOT NULL,details TEXT NOT NULL DEFAULT '{}',created_at INTEGER NOT NULL DEFAULT 0);" +
    // Ponto do funcionário freelancer (21/12/2026): batidas entrada/saída
    // no aparelho mestre com foto de presença + prova de vida (piscar) +
    // PIN; cadastro de referência com consentimento, apagável pelo master.
    // Nenhum template biométrico é gerado/guardado: só a foto de presença
    // para conferência visual do master e auditoria de cada batida.
    "CREATE TABLE IF NOT EXISTS employee_time_punches(id INTEGER PRIMARY KEY AUTOINCREMENT,enterprise_id INTEGER NOT NULL,employee_id INTEGER NOT NULL,type TEXT NOT NULL,punched_at INTEGER NOT NULL,method TEXT NOT NULL DEFAULT 'camera_pin',photo_data TEXT,liveness_blinks INTEGER,actor_user_id INTEGER,status TEXT NOT NULL DEFAULT 'confirmed',note TEXT,created_at INTEGER NOT NULL DEFAULT 0);" +
    "CREATE TABLE IF NOT EXISTS employee_face_enrollments(id INTEGER PRIMARY KEY AUTOINCREMENT,enterprise_id INTEGER NOT NULL,employee_id INTEGER NOT NULL UNIQUE,photo_data TEXT NOT NULL,consent_at INTEGER NOT NULL,consent_version TEXT NOT NULL DEFAULT 'v1',created_by INTEGER,created_at INTEGER NOT NULL DEFAULT 0,updated_at INTEGER NOT NULL DEFAULT 0);" +
    // Digital (WebAuthn) do funcionário no aparelho mestre: só a chave
    // pública fica no servidor; nada biométrico sai do aparelho.
    "CREATE TABLE IF NOT EXISTS employee_webauthn_credentials(id INTEGER PRIMARY KEY AUTOINCREMENT,enterprise_id INTEGER NOT NULL,employee_id INTEGER NOT NULL,credential_id TEXT NOT NULL UNIQUE,public_key TEXT NOT NULL,sign_count INTEGER NOT NULL DEFAULT 0,transports TEXT,created_by INTEGER,created_at INTEGER NOT NULL DEFAULT 0,last_used_at INTEGER);" +
    // Calendário do funcionário (21/12/2026 19:32): master marca/desmarca
    // folga por dia, por dia da semana no mês ou no ano inteiro. Salário
    // freelancer com base em 30 dias: dia marcado conta, folga não conta;
    // ponto continua valendo para as horas reais do dia.
    "CREATE TABLE IF NOT EXISTS employee_day_schedule(id INTEGER PRIMARY KEY AUTOINCREMENT,enterprise_id INTEGER NOT NULL,employee_id INTEGER NOT NULL,date TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'off',scope TEXT NOT NULL DEFAULT 'day',actor_user_id INTEGER,created_at INTEGER NOT NULL DEFAULT 0,updated_at INTEGER NOT NULL DEFAULT 0,UNIQUE(employee_id,date))",
  );
  const cols = rows("PRAGMA table_info(employees)").map((c: any) => c.name);
  const add = (name: string, ddl: string) => { if (!cols.includes(name)) localSqlite.exec(`ALTER TABLE employees ADD COLUMN ${ddl}`); };
  add("pay_mode", "pay_mode TEXT NOT NULL DEFAULT 'hourly'");
  add("hourly_rate_cents", "hourly_rate_cents INTEGER NOT NULL DEFAULT 0");
  add("daily_rate_cents", "daily_rate_cents INTEGER NOT NULL DEFAULT 0");
  add("tolerance_minutes", "tolerance_minutes INTEGER NOT NULL DEFAULT 15");
  add("expected_start", "expected_start TEXT");
  add("expected_end", "expected_end TEXT");
  add("pin_hash", "pin_hash TEXT");
  // Cadastro em cadeia (21/12/2026): wizard passo a passo com rascunho
  // salvo se interromper; digital sem leitor é etapa pulada com registro.
  add("onboarding_step", "onboarding_step INTEGER NOT NULL DEFAULT 1");
  add("onboarding_draft", "onboarding_draft TEXT");
  add("fingerprint_skipped_at", "fingerprint_skipped_at INTEGER");
  add("fingerprint_skip_reason", "fingerprint_skip_reason TEXT");
  add("registration_completed_at", "registration_completed_at INTEGER");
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
  for (const d of rows("SELECT id FROM employee_time_punches WHERE employee_id=? ORDER BY id DESC LIMIT 50", [employeeId]))
    queueDurableRow("employee_time_punches", Number(d.id));
  const enr = one("SELECT id FROM employee_face_enrollments WHERE employee_id=?", [employeeId]);
  if (enr) queueDurableRow("employee_face_enrollments", Number(enr.id));
  for (const c of rows("SELECT id FROM employee_webauthn_credentials WHERE employee_id=?", [employeeId]))
    queueDurableRow("employee_webauthn_credentials", Number(c.id));
  for (const s of rows("SELECT id FROM employee_day_schedule WHERE employee_id=?", [employeeId]))
    queueDurableRow("employee_day_schedule", Number(s.id));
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


// ===== Ponto freelancer: horas/dias reais -> salário da competência =====
// Tolerância (default 15 min, configurável): com horário combinado, chegar
// até 15 min atrasado ou sair até 15 min cedo não penaliza; chegar até 15
// min cedo ou ficar até 15 min a mais não paga além do combinado. Sem
// horário combinado, o dia é arredondado ao bloco de tolerância mais
// próximo. Sem batida no dia = sem salário do dia, sem crédito.
const spParts = (ts: number) => {
  const f = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
  const o: any = {}; for (const x of f.formatToParts(new Date(ts))) o[x.type] = x.value;
  return { date: `${o.year}-${o.month}-${o.day}`, minutes: (Number(o.hour) % 24) * 60 + Number(o.minute) };
};
const hm = (v: any) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(v || "")); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };

export function payableMinutes(emp: any, inTs: number, outTs: number): number {
  const tol = Math.max(0, Number(emp.tolerance_minutes ?? 15));
  const worked = Math.max(0, Math.round((outTs - inTs) / 60000));
  const es = hm(emp.expected_start), ee = hm(emp.expected_end);
  if (es === null || ee === null || ee <= es) {
    if (!tol) return worked;
    return Math.round(worked / tol) * tol;
  }
  let start = spParts(inTs).minutes, end = spParts(outTs).minutes;
  if (end < start) end += 24 * 60;
  if (start > es && start - es <= tol) start = es;       // atraso dentro da tolerância
  if (start < es && es - start <= tol) start = es;       // cedo dentro da tolerância não soma
  if (end < ee && ee - end <= tol) end = ee;             // saída cedo dentro da tolerância
  if (end > ee && end - ee <= tol) end = ee;             // extra dentro da tolerância não soma
  return Math.max(0, end - start);
}

function competenceRange(closingDay: number, comp?: string) {
  const c = comp || currentCompetence(closingDay);
  const [y, m] = c.split("-").map(Number);
  const end = new Date(Date.UTC(y, m - 1, closingDay, 23, 59, 59)).getTime() + 3 * 3600e3;
  const start = new Date(Date.UTC(m === 1 ? y - 1 : y, m === 1 ? 11 : m - 2, closingDay, 0, 0, 0)).getTime() + 3 * 3600e3 + 86400e3;
  return { competence: c, start, end };
}

function timeSummary(emp: any, comp?: string) {
  const { competence, start, end } = competenceRange(Number(emp.closing_day || 25), comp);
  const punches = rows(
    "SELECT id,type,punched_at,method,status,note,liveness_blinks,actor_user_id,created_at FROM employee_time_punches WHERE employee_id=? AND status='confirmed' AND punched_at>=? AND punched_at<=? ORDER BY punched_at,id",
    [emp.id, start, end]);
  const days = new Map<string, any>();
  let openIn: any = null, totalMinutes = 0;
  for (const p of punches) {
    const d = spParts(Number(p.punched_at)).date;
    if (!days.has(d)) days.set(d, { date: d, punches: [], minutes: 0, worked: false });
    days.get(d).punches.push({ id: p.id, type: p.type, at: Number(p.punched_at), method: p.method });
    if (p.type === "in") openIn = p;
    else if (p.type === "out" && openIn) {
      const mins = payableMinutes(emp, Number(openIn.punched_at), Number(p.punched_at));
      const day = days.get(spParts(Number(openIn.punched_at)).date);
      day.minutes += mins; day.worked = true; totalMinutes += mins; openIn = null;
    }
  }
  const daysWorked = [...days.values()].filter((d: any) => d.worked).length;
  const mode = String(emp.pay_mode || "hourly");
  const accruedCents = mode === "monthly" ? Number(emp.salary_cents || 0)
    : mode === "daily" ? daysWorked * Number(emp.daily_rate_cents || 0)
    : Math.round(totalMinutes / 60 * Number(emp.hourly_rate_cents || 0));
  const last = rows("SELECT id,type,punched_at FROM employee_time_punches WHERE employee_id=? AND status='confirmed' ORDER BY punched_at DESC,id DESC LIMIT 1", [emp.id])[0] || null;
  return {
    competence, payMode: mode, toleranceMinutes: Number(emp.tolerance_minutes ?? 15),
    expectedStart: emp.expected_start || null, expectedEnd: emp.expected_end || null,
    hourlyRate: money(emp.hourly_rate_cents), dailyRate: money(emp.daily_rate_cents),
    totalMinutes, totalHours: Math.round(totalMinutes / 60 * 100) / 100,
    daysWorked, accruedSalary: money(accruedCents), accruedCents,
    openShift: Boolean(openIn), lastPunch: last ? { type: last.type, at: Number(last.punched_at) } : null,
    days: [...days.values()].sort((a: any, b: any) => a.date.localeCompare(b.date)),
  };
}
// ===== Calendário do funcionário: folgas negociadas, base 30 dias =====
// Dia marcado trabalhado conta, folga desmarcada não conta. Valor do dia:
// mensal = salário/30; diária = valor da diária; hora = valor-hora × horas
// combinadas do dia (sem horário combinado, 8h). Ponto continua valendo:
// dia com batida completa paga as horas reais (modo hora) mesmo se estava
// marcado folga — trabalhou, conta. Clicar numa folga recalcula na hora
// salário do mês, crédito (percentual) e salário após desconto.
const BASE_DAYS = 30;
const spToday = () => spParts(Date.now()).date;
export function calendarDayValueCents(emp: any): number {
  const mode = String(emp.pay_mode || "hourly");
  if (mode === "monthly") return Math.round(Number(emp.salary_cents || 0) / BASE_DAYS);
  if (mode === "daily") return Number(emp.daily_rate_cents || 0);
  const es = hm(emp.expected_start), ee = hm(emp.expected_end);
  const hours = es !== null && ee !== null && ee > es ? (ee - es) / 60 : 8;
  return Math.round(Number(emp.hourly_rate_cents || 0) * hours);
}
function punchMinutesByDate(emp: any, year: number, month: number) {
  const start = Date.UTC(year, month - 1, 1) + 3 * 3600e3;
  const end = Date.UTC(year, month, 1) + 3 * 3600e3 - 1;
  const punches = rows(
    "SELECT id,type,punched_at FROM employee_time_punches WHERE employee_id=? AND status='confirmed' AND punched_at>=? AND punched_at<=? ORDER BY punched_at,id",
    [emp.id, start - 86400e3, end]);
  const byDate = new Map<string, number>();
  let openIn: any = null;
  for (const p of punches) {
    if (p.type === "in") openIn = p;
    else if (p.type === "out" && openIn) {
      const d = spParts(Number(openIn.punched_at)).date;
      byDate.set(d, (byDate.get(d) || 0) + payableMinutes(emp, Number(openIn.punched_at), Number(p.punched_at)));
      openIn = null;
    }
  }
  return byDate;
}
export function calendarSummary(emp: any, year: number, month: number) {
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const prefix = `${year}-${String(month).padStart(2, "0")}-`;
  const schedule = new Map<string, any>(
    rows("SELECT date,status,scope FROM employee_day_schedule WHERE employee_id=? AND date LIKE ?", [emp.id, `${prefix}%`])
      .map((s: any) => [s.date, s]));
  const punched = punchMinutesByDate(emp, year, month);
  const dayValue = calendarDayValueCents(emp);
  const mode = String(emp.pay_mode || "hourly");
  const today = spToday();
  let salaryCents = 0, workedDays = 0, offDays = 0;
  const days = [];
  for (let d = 1; d <= daysInMonth; d++) {
    const date = `${prefix}${String(d).padStart(2, "0")}`;
    const weekday = new Date(Date.UTC(year, month - 1, d)).getUTCDay();
    const off = schedule.get(date)?.status === "off";
    const minutes = punched.get(date) || 0;
    const hasPunch = minutes > 0;
    let valueCents = 0;
    if (hasPunch) valueCents = mode === "hourly"
      ? Math.round(minutes / 60 * Number(emp.hourly_rate_cents || 0)) : dayValue;
    else if (!off) valueCents = dayValue;
    salaryCents += valueCents;
    if (off && !hasPunch) offDays++; else workedDays++;
    days.push({ date, day: d, weekday, status: off ? "off" : "worked", scope: schedule.get(date)?.scope || null,
      hasPunch, punchMinutes: minutes, value: money(valueCents), isToday: date === today });
  }
  const creditLimitCents = Math.round(salaryCents * Number(emp.credit_pct || 30) / 100);
  return {
    year, month, baseDays: BASE_DAYS, daysInMonth, workedDays, offDays,
    dayValue: money(dayValue), salary: money(salaryCents), salaryCents,
    creditPct: Number(emp.credit_pct || 30), creditLimit: money(creditLimitCents),
    payMode: mode, days,
  };
}
const currentCalendar = (emp: any) => {
  const [y, m] = spToday().split("-").map(Number);
  return calendarSummary(emp, y, m);
};
// Salário que sustenta o crédito = calendário do mês (base 30 dias).
const effectiveSalaryCents = (emp: any) => currentCalendar(emp).salaryCents;

const pinHash = (pin: string) => { const salt = randomBytes(16).toString("hex"); return `${salt}:${scryptSync(pin, salt, 32).toString("hex")}`; };
function pinOk(emp: any, pin: any) {
  const stored = String(emp.pin_hash || ""); if (!stored.includes(":")) return false;
  const [salt, hash] = stored.split(":");
  const calc = scryptSync(String(pin || ""), salt, 32);
  const orig = Buffer.from(hash, "hex");
  return calc.length === orig.length && timingSafeEqual(calc, orig);
}

// ===== Digital do funcionário (WebAuthn no aparelho mestre) =====
// Cadastro uma vez por funcionário neste aparelho; chave pública no
// servidor, biometria nunca sai do aparelho. Batida com sensor exige
// digital + PIN + foto/prova de vida; sem sensor, PIN + foto seguem.
const b64u = (b: Buffer) => b.toString("base64url");
const unb64u = (v: any) => Buffer.from(String(v || ""), "base64url");
const waChallenges = new Map<string, { employeeId: number; purpose: string; exp: number }>();
function waChallenge(employeeId: number, purpose: string) {
  const c = b64u(randomBytes(32));
  waChallenges.set(c, { employeeId, purpose, exp: Date.now() + 5 * 60000 });
  return c;
}
function waTakeChallenge(c: any, employeeId: number, purpose: string) {
  const e = waChallenges.get(String(c || ""));
  if (e) waChallenges.delete(String(c));
  return Boolean(e && e.employeeId === employeeId && e.purpose === purpose && e.exp > Date.now());
}
const rpIdOf = (req: Request) => String(req.headers.host || "").split(":")[0].toLowerCase();
// CBOR mínimo (mapa/array/texto/bytes/int) p/ attestationObject e chave COSE.
function cbor(buf: Buffer, off = 0): [any, number] {
  const ib = buf[off++], major = ib >> 5; let ai = ib & 31, len = ai;
  if (ai === 24) len = buf[off++];
  else if (ai === 25) { len = buf.readUInt16BE(off); off += 2; }
  else if (ai === 26) { len = buf.readUInt32BE(off); off += 4; }
  else if (ai === 27) { len = Number(buf.readBigUInt64BE(off)); off += 8; }
  if (major === 0) return [len, off];
  if (major === 1) return [-1 - len, off];
  if (major === 2) return [buf.subarray(off, off + len), off + len];
  if (major === 3) return [buf.subarray(off, off + len).toString("utf8"), off + len];
  if (major === 4) { const a: any[] = []; for (let i = 0; i < len; i++) { const [v, o] = cbor(buf, off); a.push(v); off = o; } return [a, off]; }
  if (major === 5) { const m = new Map(); for (let i = 0; i < len; i++) { const [k, o1] = cbor(buf, off); const [v, o2] = cbor(buf, o1); m.set(k, v); off = o2; } return [m, off]; }
  if (major === 7) return [ai === 20 ? false : ai === 21 ? true : null, off];
  throw new Error("CBOR não suportado");
}
function parseClientData(req: Request, raw: any, type: string) {
  const cd = JSON.parse(unb64u(raw).toString("utf8"));
  if (cd.type !== type) throw new Error("tipo");
  const host = new URL(String(cd.origin || "")).hostname.toLowerCase();
  if (host !== rpIdOf(req)) throw new Error("origem");
  return cd;
}
function verifyAssertion(req: Request, emp: any, wa: any): boolean {
  try {
    if (!wa?.credentialId) return false;
    const cred = one("SELECT * FROM employee_webauthn_credentials WHERE credential_id=? AND employee_id=? AND enterprise_id=?",
      [String(wa.credentialId), emp.id, emp.enterprise_id]);
    if (!cred) return false;
    const cd = parseClientData(req, wa.clientDataJSON, "webauthn.get");
    if (!waTakeChallenge(cd.challenge, emp.id, "auth")) return false;
    const authData = unb64u(wa.authenticatorData);
    if (authData.length < 37) return false;
    if (!timingSafeEqual(authData.subarray(0, 32), createHash("sha256").update(rpIdOf(req)).digest())) return false;
    const flags = authData[32];
    if (!(flags & 0x01) || !(flags & 0x04)) return false; // presença + verificação do usuário (digital)
    const signed = Buffer.concat([authData, createHash("sha256").update(unb64u(wa.clientDataJSON)).digest()]);
    const key = createPublicKey({ key: JSON.parse(cred.public_key), format: "jwk" });
    if (!cryptoVerify("sha256", signed, { key, dsaEncoding: "der" }, unb64u(wa.signature))) return false;
    const count = authData.readUInt32BE(33);
    localSqlite.run("UPDATE employee_webauthn_credentials SET sign_count=?,last_used_at=? WHERE id=?",
      [Math.max(count, Number(cred.sign_count || 0)), Date.now(), cred.id]);
    queueDurableRow("employee_webauthn_credentials", Number(cred.id));
    return true;
  } catch { return false; }
}
const fingerprintCreds = (emp: any) =>
  rows("SELECT credential_id FROM employee_webauthn_credentials WHERE employee_id=? AND enterprise_id=?", [emp.id, emp.enterprise_id]);

const validPhoto = (v: any) => typeof v === "string" && /^data:image\/(jpeg|png|webp);base64,/.test(v) && v.length < 400000;

// Vincula/cria o cliente de crédito interno do funcionário pelo CPF e
// sincroniza o limite mensal = salário × percentual.
function syncCreditCustomer(emp: any): number | null {
  if (!emp.cpf) return emp.credit_customer_id ? Number(emp.credit_customer_id) : null;
  const limit = Math.round(effectiveSalaryCents(emp) * Number(emp.credit_pct || 30) / 100);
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

// Etapas do cadastro em cadeia, na ordem do wizard. Funcionário já
// existente (ex.: Nataly) aparece com as faltantes para completar, sem
// duplicar. Digital pulada sem leitor conta como etapa registrada.
function onboarding(emp: any) {
  const mode = String(emp.pay_mode || "hourly");
  const payment = mode === "monthly" ? Number(emp.salary_cents || 0) > 0
    : mode === "daily" ? Number(emp.daily_rate_cents || 0) > 0
    : Number(emp.hourly_rate_cents || 0) > 0;
  const fingerprint = Boolean(one("SELECT id FROM employee_webauthn_credentials WHERE employee_id=?", [emp.id]));
  const steps = {
    personal: Boolean(emp.full_name && emp.cpf && emp.address),
    payment,
    photo: Boolean(one("SELECT id FROM employee_face_enrollments WHERE employee_id=?", [emp.id])),
    pin: Boolean(emp.pin_hash),
    fingerprint: fingerprint || Boolean(emp.fingerprint_skipped_at),
    linkCredit: Boolean(emp.user_id && emp.credit_customer_id),
  };
  const order = ["personal", "payment", "photo", "pin", "fingerprint", "linkCredit"] as const;
  const done = order.filter((k) => steps[k]).length;
  let draft: any = null;
  try { draft = emp.onboarding_draft ? JSON.parse(emp.onboarding_draft) : null; } catch { draft = null; }
  return {
    steps, done, total: order.length, complete: done === order.length,
    nextStep: order.findIndex((k) => !steps[k]) + 1 || order.length + 1,
    savedStep: Math.min(7, Math.max(1, Number(emp.onboarding_step || 1))),
    draft, fingerprintSkipped: Boolean(emp.fingerprint_skipped_at) && !fingerprint,
    fingerprintSkipReason: emp.fingerprint_skip_reason || null,
    completedAt: emp.registration_completed_at || null,
  };
}

function dashboard(emp: any) {
  syncCreditCustomer(emp);
  emp = one("SELECT * FROM employees WHERE id=?", [emp.id]) || emp;
  syncDeductions(emp);
  const time = timeSummary(emp);
  const calendar = currentCalendar(emp);
  const limit = Math.round(calendar.salaryCents * Number(emp.credit_pct || 30) / 100);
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
    salary: money(calendar.salaryCents), accruedSalary: money(time.accruedCents),
    fixedSalary: money(emp.salary_cents), calendar,
    payMode: time.payMode, hourlyRate: time.hourlyRate, dailyRate: time.dailyRate,
    toleranceMinutes: time.toleranceMinutes, expectedStart: time.expectedStart, expectedEnd: time.expectedEnd,
    timeClock: { totalMinutes: time.totalMinutes, totalHours: time.totalHours, daysWorked: time.daysWorked,
      openShift: time.openShift, lastPunch: time.lastPunch, days: time.days },
    faceEnrolled: Boolean(one("SELECT id FROM employee_face_enrollments WHERE employee_id=?", [emp.id])),
    pinSet: Boolean(emp.pin_hash),
    fingerprintEnrolled: Boolean(one("SELECT id FROM employee_webauthn_credentials WHERE employee_id=?", [emp.id])),
    creditPct: Number(emp.credit_pct || 30),
    closingDay: Number(emp.closing_day || 25), active: Number(emp.active) === 1,
    creditLimit: money(limit), openDebt: money(openDebt),
    available: money(Math.max(0, limit - openDebt)),
    competence: comp, competenceTotal: money(competenceTotal),
    salaryAfterDeductions: money(Math.max(0, calendar.salaryCents - competenceTotal)),
    profileComplete: Boolean(emp.full_name && emp.cpf && emp.address),
    onboarding: onboarding(emp),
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
  if (b.payMode !== undefined && ["hourly", "daily", "monthly"].includes(b.payMode)) { sets.push("pay_mode=?"); params.push(b.payMode); }
  if (b.hourlyRate !== undefined) { sets.push("hourly_rate_cents=?"); params.push(cents(b.hourlyRate)); }
  if (b.dailyRate !== undefined) { sets.push("daily_rate_cents=?"); params.push(cents(b.dailyRate)); }
  if (b.toleranceMinutes !== undefined) { sets.push("tolerance_minutes=?"); params.push(Math.min(60, Math.max(0, Math.round(Number(b.toleranceMinutes) || 0)))); }
  if (b.expectedStart !== undefined) { sets.push("expected_start=?"); params.push(hm(b.expectedStart) === null ? null : String(b.expectedStart)); }
  if (b.expectedEnd !== undefined) { sets.push("expected_end=?"); params.push(hm(b.expectedEnd) === null ? null : String(b.expectedEnd)); }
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
  // Perfil do funcionário é SOMENTE LEITURA (Victor, 21/12/2026 19:09):
  // ele vê salário/horas/crédito/compras/dados, sem mexer em nada.
  // Edição só pela Conta Mestre, no cadastro em cadeia ou na ficha.
  app.put("/api/employees/me", async (req, res) => {
    if (!auth(req, res)) return;
    // Sem a senha da Conta Mestre é impossível editar (21/12/2026 19:34):
    // a elevação temporária vem de /api/auth/authorize-master, validada no
    // servidor contra a conta mestre, e só alcança o próprio perfil.
    if (!masterElevated(req) && !realMaster(req))
      return res.status(403).json({ message: "Perfil somente leitura: informe a senha da Conta Mestre para editar.", code: "EMPLOYEE_READ_ONLY" });
    const emp = ensureOwnEmployee(req);
    if (!emp) return res.status(404).json({ message: "Funcionário não vinculado." });
    const { error } = applyPersonal(req, emp, req.body || {});
    if (error) return res.status(error.status).json(error.body);
    applyMasterFields(emp, req.body || {});
    syncCreditCustomer(one("SELECT * FROM employees WHERE id=?", [emp.id]));
    const auditId = audit(req, emp.id, "employee.profile_edited_with_master_password", {});
    try { await confirmDurable(emp.id, auditId); } catch { return durableError(res); }
    res.json({ employee: dashboard(one("SELECT * FROM employees WHERE id=?", [emp.id])) });
  });
  // Sessão de edição temporária na conta do funcionário: registra o início
  // (auditoria) depois da senha mestre validada; encerrar limpa a elevação.
  app.post("/api/employees/me/edit-session", async (req, res) => {
    if (!auth(req, res)) return;
    if (!masterElevated(req))
      return res.status(403).json({ message: "Informe a senha da Conta Mestre para editar.", code: "MASTER_PASSWORD_REQUIRED" });
    const emp = ensureOwnEmployee(req);
    if (!emp) return res.status(404).json({ message: "Funcionário não vinculado." });
    const expiresAt = Number((req as any).session?.masterAccessUntil || 0) || null;
    const auditId = audit(req, emp.id, "employee.edit_session_started", { expiresAt });
    try { await confirmDurable(emp.id, auditId); } catch { return durableError(res); }
    res.json({ ok: true, expiresAt, employee: dashboard(emp) });
  });
  app.post("/api/employees/me/edit-session/end", async (req, res) => {
    if (!auth(req, res)) return;
    const emp = ensureOwnEmployee(req);
    if ((req as any).session) (req as any).session.masterAccessUntil = 0;
    await new Promise<void>((resolve) => (req as any).session?.save?.(() => resolve()) ?? resolve());
    if (emp) {
      const auditId = audit(req, emp.id, "employee.edit_session_ended", {});
      try { await confirmDurable(emp.id, auditId); } catch { return durableError(res); }
    }
    res.json({ ok: true });
  });
  app.post("/api/employees/me/purchases", async (req, res) => {
    if (!auth(req, res)) return;
    return res.status(403).json({ message: "Perfil somente leitura: compras no crédito são lançadas no caixa pelo CPF.", code: "EMPLOYEE_READ_ONLY" });
  });

  // Calendário do funcionário: master edita qualquer um; funcionário vê o
  // dele somente leitura e só edita com a senha da Conta Mestre (elevação).
  const calendarTarget = (req: Request, res: any, write: boolean) => {
    if (!auth(req, res)) return null;
    const emp = one("SELECT * FROM employees WHERE id=? AND enterprise_id=?", [Number(req.params.id), eid(req)]);
    if (!emp) { res.status(404).json({ message: "Funcionário não encontrado." }); return null; }
    if (realMaster(req)) return emp;
    if (Number(emp.user_id || 0) !== uid(req)) {
      res.status(403).json({ message: "Calendário restrito ao próprio funcionário e à Conta Mestre." }); return null;
    }
    if (write && !masterElevated(req)) {
      res.status(403).json({ message: "Informe a senha da Conta Mestre para editar o calendário.", code: "MASTER_PASSWORD_REQUIRED" });
      return null;
    }
    return emp;
  };
  app.get("/api/employees/:id/calendar", (req, res) => {
    const emp = calendarTarget(req, res, false);
    if (!emp) return;
    const [ty, tm] = spToday().split("-").map(Number);
    const year = Math.min(2100, Math.max(2000, Math.round(Number(req.query.year) || ty)));
    const month = Math.min(12, Math.max(1, Math.round(Number(req.query.month) || tm)));
    res.json({ calendar: calendarSummary(emp, year, month), editable: realMaster(req) || masterElevated(req) });
  });
  // Clicar num dia marca/desmarca folga: só o dia, o mesmo dia da semana
  // no mês ou no ano inteiro, conforme a opção selecionada. Recalcula
  // salário/crédito na mesma resposta.
  app.post("/api/employees/:id/calendar/toggle", async (req, res) => {
    const emp = calendarTarget(req, res, true);
    if (!emp) return;
    const date = String(req.body?.date || "");
    const scope = ["day", "month", "year"].includes(req.body?.scope) ? req.body.scope : "day";
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
    if (!m) return res.status(400).json({ message: "Data inválida." });
    const [y, mo, d] = m.slice(1).map(Number);
    const base = new Date(Date.UTC(y, mo - 1, d));
    if (base.getUTCMonth() !== mo - 1 || base.getUTCDate() !== d)
      return res.status(400).json({ message: "Data inválida." });
    const weekday = base.getUTCDay();
    const current = one("SELECT status FROM employee_day_schedule WHERE employee_id=? AND date=?", [emp.id, date]);
    const status = current?.status === "off" ? "worked" : "off";
    const dates: string[] = [];
    if (scope === "day") dates.push(date);
    else {
      const from = scope === "month" ? Date.UTC(y, mo - 1, 1) : Date.UTC(y, 0, 1);
      const to = scope === "month" ? Date.UTC(y, mo, 1) : Date.UTC(y + 1, 0, 1);
      for (let t = from; t < to; t += 86400e3) {
        const dt = new Date(t);
        if (dt.getUTCDay() === weekday) dates.push(dt.toISOString().slice(0, 10));
      }
    }
    const now = Date.now();
    for (const dt of dates) {
      localSqlite.run(
        "INSERT INTO employee_day_schedule(enterprise_id,employee_id,date,status,scope,actor_user_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?) " +
        "ON CONFLICT(employee_id,date) DO UPDATE SET status=excluded.status,scope=excluded.scope,actor_user_id=excluded.actor_user_id,updated_at=excluded.updated_at",
        [emp.enterprise_id, emp.id, dt, status, scope, uid(req) || null, now, now]);
    }
    syncCreditCustomer(emp);
    const auditId = audit(req, emp.id, "employee.calendar_changed",
      { date, scope, status, weekday, count: dates.length, viaMasterPassword: !realMaster(req) && masterElevated(req) });
    try { await confirmDurable(emp.id, auditId); } catch { return durableError(res); }
    const fresh = one("SELECT * FROM employees WHERE id=?", [emp.id]);
    res.json({ calendar: calendarSummary(fresh, y, mo), employee: dashboard(fresh),
      applied: { date, scope, status, count: dates.length } });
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
  // Contas subordinadas disponíveis para vincular no cadastro em cadeia.
  app.get("/api/employees/linkable-users", (req, res) => {
    if (!auth(req, res)) return;
    if (!master(req)) return res.status(403).json({ message: "Acesso exclusivo da Conta Mestre." });
    const users = rows(
      "SELECT u.id,u.username,u.role,e.id AS employee_id FROM users u LEFT JOIN employees e ON e.user_id=u.id " +
      "WHERE u.enterprise_id=? AND LOWER(COALESCE(u.role,''))<>'owner' AND LOWER(u.username)<>'skelletu' ORDER BY u.username",
      [eid(req)]);
    res.json({ users: users.map((u: any) => ({ id: u.id, username: u.username, role: u.role, employeeId: u.employee_id || null })) });
  });
  // Rascunho do wizard: etapa atual + campos das etapas 1-2 (nunca PIN/foto).
  app.post("/api/employees/:id/onboarding", async (req, res) => {
    if (!auth(req, res)) return;
    if (!master(req)) return res.status(403).json({ message: "Acesso exclusivo da Conta Mestre." });
    const emp = one("SELECT * FROM employees WHERE id=? AND enterprise_id=?", [Number(req.params.id), eid(req)]);
    if (!emp) return res.status(404).json({ message: "Funcionário não encontrado." });
    const step = Math.min(7, Math.max(1, Math.round(Number(req.body?.step) || 1)));
    let draftJson: string | null = emp.onboarding_draft || null;
    if (req.body?.draft !== undefined) {
      const d = req.body.draft && typeof req.body.draft === "object" ? { ...req.body.draft } : null;
      if (d) { delete d.pin; delete d.photo; delete d.newPin; }
      draftJson = d ? JSON.stringify(d).slice(0, 8000) : null;
    }
    localSqlite.run("UPDATE employees SET onboarding_step=?,onboarding_draft=?,updated_at=? WHERE id=?",
      [step, draftJson, Date.now(), emp.id]);
    try { await confirmDurable(emp.id); } catch { return durableError(res); }
    res.json({ employee: dashboard(one("SELECT * FROM employees WHERE id=?", [emp.id])) });
  });
  // Digital sem leitor neste aparelho: etapa pulada automaticamente, registrada.
  app.post("/api/employees/:id/onboarding/skip-fingerprint", async (req, res) => {
    if (!auth(req, res)) return;
    if (!master(req)) return res.status(403).json({ message: "Acesso exclusivo da Conta Mestre." });
    const emp = one("SELECT * FROM employees WHERE id=? AND enterprise_id=?", [Number(req.params.id), eid(req)]);
    if (!emp) return res.status(404).json({ message: "Funcionário não encontrado." });
    const reason = txt(req.body?.reason, 120) || "sem_leitor_neste_aparelho";
    localSqlite.run("UPDATE employees SET fingerprint_skipped_at=?,fingerprint_skip_reason=?,updated_at=? WHERE id=?",
      [Date.now(), reason, Date.now(), emp.id]);
    const auditId = audit(req, emp.id, "employee.fingerprint_skipped_no_sensor", { reason });
    try { await confirmDurable(emp.id, auditId); } catch { return durableError(res); }
    res.json({ employee: dashboard(one("SELECT * FROM employees WHERE id=?", [emp.id])) });
  });
  // Vínculo com a conta subordinada (etapa 6) + crédito mensal pelo CPF.
  app.post("/api/employees/:id/link", async (req, res) => {
    if (!auth(req, res)) return;
    if (!master(req)) return res.status(403).json({ message: "Acesso exclusivo da Conta Mestre." });
    const emp = one("SELECT * FROM employees WHERE id=? AND enterprise_id=?", [Number(req.params.id), eid(req)]);
    if (!emp) return res.status(404).json({ message: "Funcionário não encontrado." });
    const userId = req.body?.userId ? Number(req.body.userId) : null;
    if (userId) {
      const u = one("SELECT id,username,role FROM users WHERE id=? AND enterprise_id=?", [userId, eid(req)]);
      if (!u || String(u.role || "").toLowerCase() === "owner" || String(u.username).toLowerCase() === "skelletu")
        return res.status(400).json({ message: "Conta subordinada inválida para vínculo." });
      const other = one("SELECT id FROM employees WHERE user_id=? AND id<>?", [userId, emp.id]);
      if (other) return res.status(409).json({ message: "Esta conta já está vinculada a outro funcionário." });
    }
    localSqlite.run("UPDATE employees SET user_id=?,updated_at=? WHERE id=?", [userId, Date.now(), emp.id]);
    syncCreditCustomer(one("SELECT * FROM employees WHERE id=?", [emp.id]));
    const auditId = audit(req, emp.id, "employee.linked_account", { linked: Boolean(userId) });
    try { await confirmDurable(emp.id, auditId); } catch { return durableError(res); }
    res.json({ employee: dashboard(one("SELECT * FROM employees WHERE id=?", [emp.id])) });
  });
  // Conclusão da cadeia: só fecha com todas as etapas registradinhas.
  app.post("/api/employees/:id/onboarding/complete", async (req, res) => {
    if (!auth(req, res)) return;
    if (!master(req)) return res.status(403).json({ message: "Acesso exclusivo da Conta Mestre." });
    const emp = one("SELECT * FROM employees WHERE id=? AND enterprise_id=?", [Number(req.params.id), eid(req)]);
    if (!emp) return res.status(404).json({ message: "Funcionário não encontrado." });
    syncCreditCustomer(emp);
    const fresh = one("SELECT * FROM employees WHERE id=?", [emp.id]);
    const ob = onboarding(fresh);
    if (!ob.complete) {
      const names: Record<string, string> = { personal: "dados pessoais", payment: "pagamento/valor", photo: "foto de referência", pin: "PIN", fingerprint: "digital", linkCredit: "vínculo e crédito" };
      const missing = Object.entries(ob.steps).filter(([, v]) => !v).map(([k]) => names[k]);
      return res.status(409).json({ message: `Cadastro incompleto. Falta: ${missing.join(", ")}.`, code: "ONBOARDING_INCOMPLETE", onboarding: ob });
    }
    localSqlite.run("UPDATE employees SET registration_completed_at=?,onboarding_step=7,onboarding_draft=NULL,updated_at=? WHERE id=?",
      [Date.now(), Date.now(), emp.id]);
    const auditId = audit(req, emp.id, "employee.registration_completed", { fingerprintSkipped: ob.fingerprintSkipped });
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

  // ===== Ponto no aparelho mestre (padaria) =====
  const masterOnly = (req: Request, res: any) => {
    if (!auth(req, res)) return false;
    if (!master(req)) { res.status(403).json({ message: "Ponto é batido no aparelho da Conta Mestre." }); return false; }
    return true;
  };
  const empById = (req: Request, id: any) =>
    one("SELECT * FROM employees WHERE id=? AND enterprise_id=?", [Number(id), eid(req)]);

  app.get("/api/employees/timeclock/board", (req, res) => {
    if (!masterOnly(req, res)) return;
    ensureLinkedEmployees(eid(req));
    const list = rows("SELECT * FROM employees WHERE enterprise_id=? AND active=1 ORDER BY full_name,id", [eid(req)])
      .map((e: any) => {
        const t = timeSummary(e);
        const enr = one("SELECT photo_data,consent_at FROM employee_face_enrollments WHERE employee_id=?", [e.id]);
        return { id: e.id, fullName: e.full_name, username: e.user_id ? one("SELECT username FROM users WHERE id=?", [e.user_id])?.username : null,
          faceEnrolled: Boolean(enr), referencePhoto: enr?.photo_data || null, pinSet: Boolean(e.pin_hash),
          fingerprintEnrolled: Boolean(one("SELECT id FROM employee_webauthn_credentials WHERE employee_id=?", [e.id])),
          openShift: t.openShift, lastPunch: t.lastPunch, totalHours: t.totalHours, daysWorked: t.daysWorked,
          accruedSalary: t.accruedSalary, toleranceMinutes: t.toleranceMinutes };
      });
    res.json({ employees: list, now: Date.now() });
  });

  // Cadastro de referência (foto) com consentimento registrado; master apaga.
  app.post("/api/employees/:id/face-enroll", async (req, res) => {
    if (!masterOnly(req, res)) return;
    const emp = empById(req, req.params.id);
    if (!emp) return res.status(404).json({ message: "Funcionário não encontrado." });
    if (req.body?.consent !== true) return res.status(400).json({ message: "Registre o consentimento do funcionário para guardar a foto de referência." });
    if (!validPhoto(req.body?.photo)) return res.status(400).json({ message: "Foto inválida: capture pela câmera." });
    const now = Date.now();
    localSqlite.run(
      "INSERT INTO employee_face_enrollments(enterprise_id,employee_id,photo_data,consent_at,consent_version,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(employee_id) DO UPDATE SET photo_data=excluded.photo_data,consent_at=excluded.consent_at,updated_at=excluded.updated_at",
      [eid(req), emp.id, req.body.photo, now, "v1", uid(req), now, now]);
    const auditId = audit(req, emp.id, "employee.face_enrolled", { consentVersion: "v1" });
    try { await confirmDurable(emp.id, auditId); } catch { return durableError(res); }
    res.json({ ok: true, faceEnrolled: true });
  });
  app.delete("/api/employees/:id/face-enroll", async (req, res) => {
    if (!masterOnly(req, res)) return;
    const emp = empById(req, req.params.id);
    if (!emp) return res.status(404).json({ message: "Funcionário não encontrado." });
    const enr = one("SELECT id FROM employee_face_enrollments WHERE employee_id=?", [emp.id]);
    localSqlite.run("DELETE FROM employee_face_enrollments WHERE employee_id=?", [emp.id]);
    if (enr) queueDurableRow("employee_face_enrollments", Number(enr.id));
    const auditId = audit(req, emp.id, "employee.face_enrollment_deleted", {});
    try { await confirmDurable(emp.id, auditId); } catch { return durableError(res); }
    res.json({ ok: true, faceEnrolled: false });
  });

  // PIN do funcionário (master define; funcionário troca com o atual).
  app.post("/api/employees/:id/pin", async (req, res) => {
    if (!masterOnly(req, res)) return;
    const emp = empById(req, req.params.id);
    if (!emp) return res.status(404).json({ message: "Funcionário não encontrado." });
    const pin = String(req.body?.pin || "");
    if (!/^\d{4,6}$/.test(pin)) return res.status(400).json({ message: "PIN deve ter de 4 a 6 dígitos." });
    localSqlite.run("UPDATE employees SET pin_hash=?,updated_at=? WHERE id=?", [pinHash(pin), Date.now(), emp.id]);
    const auditId = audit(req, emp.id, "employee.pin_set", {});
    try { await confirmDurable(emp.id, auditId); } catch { return durableError(res); }
    res.json({ ok: true, pinSet: true });
  });


  // Cadastro da digital do funcionário neste aparelho mestre (uma vez).
  app.post("/api/employees/:id/webauthn/register/options", (req, res) => {
    if (!masterOnly(req, res)) return;
    const emp = empById(req, req.params.id);
    if (!emp) return res.status(404).json({ message: "Funcionário não encontrado." });
    res.json({ challenge: waChallenge(emp.id, "register"),
      rp: { id: rpIdOf(req), name: "Aura System" },
      user: { id: b64u(Buffer.from(`employee-${emp.id}`)), name: emp.full_name || `funcionario-${emp.id}`,
        displayName: emp.full_name || "Funcionário" },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      excludeCredentials: fingerprintCreds(emp).map((c: any) => ({ type: "public-key", id: c.credential_id })),
      authenticatorSelection: { authenticatorAttachment: "platform", userVerification: "required", residentKey: "preferred" },
      attestation: "none", timeout: 120000 });
  });
  app.post("/api/employees/:id/webauthn/register/verify", async (req, res) => {
    if (!masterOnly(req, res)) return;
    const emp = empById(req, req.params.id);
    if (!emp) return res.status(404).json({ message: "Funcionário não encontrado." });
    try {
      const cd = parseClientData(req, req.body?.clientDataJSON, "webauthn.create");
      if (!waTakeChallenge(cd.challenge, emp.id, "register"))
        return res.status(400).json({ message: "Desafio expirado: tente cadastrar de novo." });
      const [att] = cbor(unb64u(req.body?.attestationObject));
      const authData: Buffer = att.get("authData");
      if (!timingSafeEqual(authData.subarray(0, 32), createHash("sha256").update(rpIdOf(req)).digest()))
        return res.status(400).json({ message: "Origem da digital não confere." });
      const flags = authData[32];
      if (!(flags & 0x01) || !(flags & 0x04) || !(flags & 0x40))
        return res.status(400).json({ message: "Digital não verificada pelo aparelho." });
      const credLen = authData.readUInt16BE(53);
      const credentialId = b64u(authData.subarray(55, 55 + credLen));
      const [cose] = cbor(authData, 55 + credLen);
      if (cose.get(3) !== -7 || !cose.get(-2) || !cose.get(-3))
        return res.status(400).json({ message: "Tipo de chave não suportado (use a digital do aparelho)." });
      const jwk = { kty: "EC", crv: "P-256", x: b64u(cose.get(-2)), y: b64u(cose.get(-3)) };
      localSqlite.run(
        "INSERT INTO employee_webauthn_credentials(enterprise_id,employee_id,credential_id,public_key,sign_count,transports,created_by,created_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(credential_id) DO UPDATE SET employee_id=excluded.employee_id,public_key=excluded.public_key",
        [eid(req), emp.id, credentialId, JSON.stringify(jwk), authData.readUInt32BE(33),
         Array.isArray(req.body?.transports) ? req.body.transports.join(",") : null, uid(req), Date.now()]);
      localSqlite.run("UPDATE employees SET fingerprint_skipped_at=NULL,fingerprint_skip_reason=NULL,updated_at=? WHERE id=?", [Date.now(), emp.id]);
      const auditId = audit(req, emp.id, "employee.fingerprint_enrolled", {});
      try { await confirmDurable(emp.id, auditId); } catch { return durableError(res); }
      res.json({ ok: true, fingerprintEnrolled: true });
    } catch { return res.status(400).json({ message: "Não foi possível cadastrar a digital. Tente de novo neste aparelho." }); }
  });
  app.delete("/api/employees/:id/webauthn", async (req, res) => {
    if (!masterOnly(req, res)) return;
    const emp = empById(req, req.params.id);
    if (!emp) return res.status(404).json({ message: "Funcionário não encontrado." });
    for (const c of rows("SELECT id FROM employee_webauthn_credentials WHERE employee_id=?", [emp.id])) {
      localSqlite.run("DELETE FROM employee_webauthn_credentials WHERE id=?", [c.id]);
      queueDurableRow("employee_webauthn_credentials", Number(c.id));
    }
    const auditId = audit(req, emp.id, "employee.fingerprint_deleted", {});
    try { await confirmDurable(emp.id, auditId); } catch { return durableError(res); }
    res.json({ ok: true, fingerprintEnrolled: false });
  });
  app.post("/api/employees/timeclock/webauthn/options", (req, res) => {
    if (!masterOnly(req, res)) return;
    const emp = empById(req, req.body?.employeeId);
    if (!emp) return res.status(404).json({ message: "Funcionário não encontrado." });
    const creds = fingerprintCreds(emp);
    if (!creds.length) return res.status(409).json({ message: "Digital não cadastrada para este funcionário.", code: "FINGERPRINT_NOT_ENROLLED" });
    res.json({ challenge: waChallenge(emp.id, "auth"), rpId: rpIdOf(req),
      allowCredentials: creds.map((c: any) => ({ type: "public-key", id: c.credential_id })),
      userVerification: "required", timeout: 120000 });
  });

  // Batida: digital (onde houver sensor) + câmera (foto + piscar) + PIN.
  // Sem sensor no aparelho: PIN + foto seguem, método registrado.
  // Fallback sem câmera: só com aprovação do master e motivo, auditado.
  app.post("/api/employees/timeclock/punch", async (req, res) => {
    if (!masterOnly(req, res)) return;
    const emp = empById(req, req.body?.employeeId);
    if (!emp) return res.status(404).json({ message: "Funcionário não encontrado." });
    if (!emp.pin_hash) return res.status(409).json({ message: "Defina o PIN do funcionário antes de bater o ponto.", code: "PIN_NOT_SET" });
    if (!pinOk(emp, req.body?.pin)) {
      audit(req, emp.id, "employee.punch_pin_rejected", {});
      return res.status(403).json({ message: "PIN incorreto.", code: "PIN_INVALID" });
    }
    const fallback = req.body?.fallback === true;
    const sensorAvailable = req.body?.sensorAvailable === true;
    let method = "camera_pin";
    if (fallback) {
      if (!txt(req.body?.reason, 200)) return res.status(400).json({ message: "Informe o motivo da exceção aprovada pelo master." });
      method = "pin_master_fallback";
    } else {
      if (!one("SELECT id FROM employee_face_enrollments WHERE employee_id=?", [emp.id]))
        return res.status(409).json({ message: "Cadastre a foto de referência do funcionário primeiro.", code: "FACE_NOT_ENROLLED" });
      if (!validPhoto(req.body?.photo)) return res.status(400).json({ message: "Capture a foto de presença pela câmera." });
      if (Number(req.body?.blinks || 0) < 1)
        return res.status(400).json({ message: "Prova de vida: pisque olhando para a câmera.", code: "LIVENESS_REQUIRED" });
      if (sensorAvailable) {
        if (!fingerprintCreds(emp).length)
          return res.status(409).json({ message: "Cadastre a digital do funcionário neste aparelho antes de bater o ponto.", code: "FINGERPRINT_NOT_ENROLLED" });
        if (!verifyAssertion(req, emp, req.body?.webauthn)) {
          audit(req, emp.id, "employee.punch_fingerprint_rejected", {});
          return res.status(403).json({ message: "Digital não conferiu. Tente de novo com o dedo do funcionário.", code: "FINGERPRINT_INVALID" });
        }
        method = "fingerprint_camera_pin";
      } else {
        method = "camera_pin_no_sensor";
      }
    }
    const last = rows("SELECT type,punched_at FROM employee_time_punches WHERE employee_id=? AND status='confirmed' ORDER BY punched_at DESC,id DESC LIMIT 1", [emp.id])[0];
    const now = Date.now();
    if (last && now - Number(last.punched_at) < 2 * 60000)
      return res.status(409).json({ message: "Ponto já registrado há menos de 2 minutos." });
    const type = last?.type === "in" ? "out" : "in";
    localSqlite.run(
      "INSERT INTO employee_time_punches(enterprise_id,employee_id,type,punched_at,method,photo_data,liveness_blinks,actor_user_id,status,note,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
      [eid(req), emp.id, type, now, method,
       fallback ? null : req.body.photo, fallback ? null : Number(req.body.blinks), uid(req),
       "confirmed", fallback ? txt(req.body.reason, 200) : null, now]);
    const punchId = Number(localSqlite.exec("SELECT last_insert_rowid()")[0]?.values?.[0]?.[0]);
    syncCreditCustomer(emp);
    const auditId = audit(req, emp.id, "employee.punch", { punchId, type, method, sensorAvailable });
    try { await confirmDurable(emp.id, auditId); } catch { return durableError(res); }
    const t = timeSummary(emp);
    res.status(201).json({ punch: { id: punchId, type, at: now, method }, employeeName: emp.full_name,
      totalHours: t.totalHours, daysWorked: t.daysWorked, accruedSalary: t.accruedSalary, openShift: t.openShift });
  });

  // Correção manual do master (auditada) e anulação de batida.
  app.post("/api/employees/:id/timeclock/manual", async (req, res) => {
    if (!masterOnly(req, res)) return;
    const emp = empById(req, req.params.id);
    if (!emp) return res.status(404).json({ message: "Funcionário não encontrado." });
    const type = req.body?.type === "out" ? "out" : "in";
    const at = Number(req.body?.at || Date.now());
    if (!Number.isFinite(at) || at > Date.now() + 60000) return res.status(400).json({ message: "Horário inválido." });
    localSqlite.run(
      "INSERT INTO employee_time_punches(enterprise_id,employee_id,type,punched_at,method,actor_user_id,status,note,created_at) VALUES(?,?,?,?,?,?,?,?)",
      [eid(req), emp.id, type, at, "master_manual", uid(req), "confirmed", txt(req.body?.note, 200), Date.now()]);
    const punchId = Number(localSqlite.exec("SELECT last_insert_rowid()")[0]?.values?.[0]?.[0]);
    syncCreditCustomer(emp);
    const auditId = audit(req, emp.id, "employee.punch_manual", { punchId, type, at });
    try { await confirmDurable(emp.id, auditId); } catch { return durableError(res); }
    res.status(201).json({ ok: true, timeClock: timeSummary(emp) });
  });
  app.post("/api/employees/timeclock/punches/:punchId/void", async (req, res) => {
    if (!masterOnly(req, res)) return;
    const punch = one("SELECT * FROM employee_time_punches WHERE id=? AND enterprise_id=?", [Number(req.params.punchId), eid(req)]);
    if (!punch) return res.status(404).json({ message: "Batida não encontrada." });
    localSqlite.run("UPDATE employee_time_punches SET status='void' WHERE id=?", [punch.id]);
    queueDurableRow("employee_time_punches", Number(punch.id));
    const auditId = audit(req, punch.employee_id, "employee.punch_voided", { punchId: punch.id });
    try { await confirmDurable(punch.employee_id, auditId); } catch { return durableError(res); }
    res.json({ ok: true });
  });

  // Funcionário vê só as próprias horas; master vê as de cada um.
  app.get("/api/employees/me/timeclock", (req, res) => {
    if (!auth(req, res)) return;
    if (master(req)) return res.json({ master: true });
    const emp = ensureOwnEmployee(req);
    if (!emp) return res.status(404).json({ message: "Funcionário não vinculado." });
    res.json({ timeClock: timeSummary(emp, txt(req.query?.competence, 7) || undefined) });
  });
  app.get("/api/employees/:id/timeclock", (req, res) => {
    if (!masterOnly(req, res)) return;
    const emp = empById(req, req.params.id);
    if (!emp) return res.status(404).json({ message: "Funcionário não encontrado." });
    res.json({ timeClock: timeSummary(emp, txt(req.query?.competence, 7) || undefined) });
  });
}
