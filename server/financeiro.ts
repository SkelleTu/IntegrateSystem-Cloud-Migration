// server/financeiro.ts — Financeiro completo (18/12/2026, base main 29c0e3a).
// Contas a pagar/receber (CRUD + baixa parcial/total + estorno de baixa +
// vencimento), DRE e fluxo de caixa CALCULADOS NO SERVIDOR, export CSV no
// servidor. O cliente só exibe — nenhum total nasce no navegador.
//
// Semântica contábil (uma só, sem penalizar 2x):
// - DRE = competência. Receita de vendas = vendas 'completed' do período;
//   dedução = estorno PARCIAL (sale_reversals) de venda que continua
//   'completed'. Venda cancelada/estornada por inteiro já saiu da receita,
//   então o lançamento de estorno dela (source sale_cancel, ou sale_reversal
//   de venda cancelled) NÃO entra como despesa — era a dupla penalidade do
//   cálculo antigo no cliente (excluía a venda e ainda somava o estorno).
// - Conta a pagar/receber entra no DRE na competência (affects_result=1);
//   a BAIXA é caixa, não resultado: o lançamento da baixa nasce com
//   affects_result=0 e source_type='financial_settlement', senão contaria 2x.
// - affects_result=0 (sangria/suprimento/depósito/vale/baixa/estorno de
//   cancelamento) nunca entra no DRE; no fluxo realizado aparece na seção
//   própria (transferências/estornos), porque o dinheiro se moveu.
// - Lançamento manual (transactions) affects_result=1 conta no DRE e no fluxo.
//
// Durabilidade igual ao caixa: toda mutação grava no SQLite, enfileira as
// linhas em durability.ts e só responde depois do flushDurableRows()
// (write-through Neon, fail-closed 503). IDs vêm de sequência Neon quando
// disponível p/ não colidirem entre revisões no merge de boot.
//
// Registro em routes.ts (depois do middleware de permissões; /api/financial
// já cai no módulo "finance" em moduleForApiPath):
//   import { registerFinanceiroRoutes } from "./financeiro";
//   registerFinanceiroRoutes(app, isAuthenticated);
import type { Express, Request, Response } from "express";
import { localSqlite, persistLocalSqlite } from "./db.js";
import { neonPool } from "./neon-db.js";
import { queueDurableRow, flushDurableRows } from "./durability.js";
import { requestDurableCheckpoint } from "./googleDriveBackup.js";

const now = () => Date.now();
const eid = (req: Request) => Number((req.user as any)?.enterpriseId || 0);
const uid = (req: Request) => Number((req.user as any)?.id || 0) || null;

function rows(sql: string, params: any[] = []): any[] {
  const q = localSqlite.exec(sql, params);
  if (!q[0]) return [];
  return q[0].values.map((r: any[]) =>
    Object.fromEntries(q[0].columns.map((c: string, i: number) => [c, r[i]])));
}
const one = (sql: string, params: any[] = []) => rows(sql, params)[0] || null;
const scalar = (sql: string, params: any[] = []) =>
  Number(localSqlite.exec(sql, params)[0]?.values?.[0]?.[0] || 0);
const lastId = () => scalar("SELECT last_insert_rowid()");

class HttpError extends Error {
  status: number; code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message); this.status = status; this.code = code;
  }
}
const bad = (m: string, c?: string) => new HttpError(400, m, c);
const notFound = (m: string) => new HttpError(404, m, "NOT_FOUND");
const conflict = (m: string, c?: string) => new HttpError(409, m, c);

export function ensureFinanceiroSchema() {
  localSqlite.exec(`
    CREATE TABLE IF NOT EXISTS financial_entries (
      id INTEGER PRIMARY KEY,
      enterprise_id INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('payable','receivable')),
      description TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'outros',
      counterparty TEXT,
      amount_cents INTEGER NOT NULL CHECK(amount_cents > 0),
      due_date TEXT NOT NULL,
      competence_date TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open'
        CHECK(status IN ('open','partial','settled','cancelled')),
      affects_result INTEGER NOT NULL DEFAULT 1,
      source_type TEXT, source_id INTEGER,
      notes TEXT,
      created_by INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      cancelled_at INTEGER, cancel_reason TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_fin_entries_ent_due
      ON financial_entries(enterprise_id, kind, status, due_date);
    CREATE TABLE IF NOT EXISTS financial_settlements (
      id INTEGER PRIMARY KEY,
      enterprise_id INTEGER NOT NULL,
      entry_id INTEGER NOT NULL,
      amount_cents INTEGER NOT NULL CHECK(amount_cents > 0),
      method TEXT NOT NULL DEFAULT 'cash',
      settled_date TEXT NOT NULL,
      transaction_id INTEGER,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','reversed')),
      reversed_at INTEGER, reverse_reason TEXT, reversal_transaction_id INTEGER,
      idempotency_key TEXT,
      created_by INTEGER, created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_fin_settle_entry
      ON financial_settlements(entry_id, status);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_fin_settle_idem
      ON financial_settlements(enterprise_id, idempotency_key)
      WHERE idempotency_key IS NOT NULL;
  `);
}

/** ID de sequência Neon (produção) p/ merge sem colisão; autoincrement local fora dela. */
async function nextId(table: "financial_entries" | "financial_settlements"): Promise<number | null> {
  if (!neonPool) return null;
  const seq = `public.aura_${table}_id_seq`;
  await neonPool.query(`CREATE SEQUENCE IF NOT EXISTS ${seq}`);
  const r = await neonPool.query(`SELECT nextval($1) AS id`, [seq]);
  return Number(r.rows[0].id);
}

function tx<T>(fn: () => T): T {
  localSqlite.exec("BEGIN TRANSACTION");
  try {
    const out = fn();
    localSqlite.exec("COMMIT");
    persistLocalSqlite();
    return out;
  } catch (err) {
    try { localSqlite.exec("ROLLBACK"); } catch { /* já revertido */ }
    throw err;
  }
}

/** Responde só após write-through confirmado; falha = 503 honesto. */
async function durable(res: Response, status: number, payload: any) {
  try {
    await flushDurableRows();
  } catch (e: any) {
    return res.status(503).json({
      code: "DURABILITY_NOT_CONFIRMED",
      message: "Gravado localmente, mas a confirmação durável falhou; tente de novo antes de considerar concluído.",
      detail: e?.message || String(e),
    });
  }
  requestDurableCheckpoint("financeiro");
  return res.status(status).json(payload);
}

// ── validação ────────────────────────────────────────────────────────────────
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
function validDate(v: any, field: string): string {
  const s = String(v || "").trim();
  if (!DATE_RE.test(s) || Number.isNaN(Date.parse(s + "T12:00:00Z")))
    throw bad(`${field} deve ser uma data válida (AAAA-MM-DD).`, "INVALID_DATE");
  return s;
}
function cents(v: any, field = "amountCents"): number {
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n <= 0)
    throw bad(`${field} deve ser um inteiro positivo em centavos.`, "INVALID_AMOUNT");
  return n;
}
function text(v: any, field: string, max = 200, required = true): string | null {
  const s = String(v ?? "").trim();
  if (required && !s) throw bad(`${field} é obrigatório.`, "REQUIRED");
  return s ? s.slice(0, max) : null;
}
const todaySP = () => new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit",
}).format(new Date());

/** created_at legado mistura segundos, ms e texto: normaliza p/ ms. */
const normMs = (col: string) =>
  `(CASE WHEN typeof(${col})='text' THEN CAST(strftime('%s',${col}) AS INTEGER)*1000
         WHEN ${col} < 100000000000 THEN ${col}*1000 ELSE ${col} END)`;
/** Janela [start,end] AAAA-MM-DD (fuso -03:00) em ms; null = aberta. */
function periodMs(req: Request) {
  const start = String(req.query.start || ""), end = String(req.query.end || "");
  if (start && !DATE_RE.test(start)) throw bad("start deve ser AAAA-MM-DD.", "INVALID_DATE");
  if (end && !DATE_RE.test(end)) throw bad("end deve ser AAAA-MM-DD.", "INVALID_DATE");
  if (start && end && start > end) throw bad("Data inicial posterior à final.", "INVALID_RANGE");
  return {
    start, end,
    fromMs: start ? Date.parse(start + "T00:00:00-03:00") : null,
    toMs: end ? Date.parse(end + "T23:59:59.999-03:00") : null,
  };
}
/**
 * Escopo de empresa fail-closed (P1 PR #70): lançamento sem enterprise_id
 * NÃO entra em relatório de tenant nenhum — antes o NULL vazava p/ todas as
 * empresas. Legado sem dono só volta a contar depois de carimbado pelo
 * master. Vendas legadas resolvem pela empresa do vendedor (escopado).
 */
const txScope = "t.enterprise_id=?";
const saleScope = "COALESCE(s.enterprise_id, u.enterprise_id)=?";

function entryView(e: any) {
  const settled = scalar(
    "SELECT COALESCE(SUM(amount_cents),0) FROM financial_settlements WHERE entry_id=? AND status='active'",
    [e.id]);
  const today = todaySP();
  const open = e.status === "open" || e.status === "partial";
  return {
    id: e.id, enterpriseId: e.enterprise_id, kind: e.kind,
    description: e.description, category: e.category, counterparty: e.counterparty,
    amountCents: e.amount_cents, settledCents: settled,
    openCents: Math.max(0, e.amount_cents - settled),
    dueDate: e.due_date, competenceDate: e.competence_date, status: e.status,
    affectsResult: Number(e.affects_result) === 1,
    overdue: open && e.due_date < today,
    daysToDue: Math.round((Date.parse(e.due_date + "T12:00:00Z") -
      Date.parse(today + "T12:00:00Z")) / 86400000),
    sourceType: e.source_type, sourceId: e.source_id, notes: e.notes,
    createdAt: e.created_at, updatedAt: e.updated_at,
    cancelledAt: e.cancelled_at, cancelReason: e.cancel_reason,
  };
}
function getEntry(req: Request, id: number) {
  const e = one("SELECT * FROM financial_entries WHERE id=? AND enterprise_id=?", [id, eid(req)]);
  if (!e) throw notFound("Conta não encontrada para esta empresa.");
  return e;
}
function refreshEntryStatus(entryId: number) {
  const e = one("SELECT * FROM financial_entries WHERE id=?", [entryId]);
  if (!e || e.status === "cancelled") return;
  const settled = scalar(
    "SELECT COALESCE(SUM(amount_cents),0) FROM financial_settlements WHERE entry_id=? AND status='active'",
    [entryId]);
  const status = settled <= 0 ? "open" : settled >= e.amount_cents ? "settled" : "partial";
  localSqlite.run("UPDATE financial_entries SET status=?, updated_at=? WHERE id=?",
    [status, now(), entryId]);
}
function insertTransaction(args: {
  enterpriseId: number; type: "income" | "expense"; category: string;
  description: string; amountCents: number; sourceType: string; sourceId: number;
  method?: string | null; affectsResult: 0 | 1;
}): number {
  const businessType = String(
    one("SELECT business_type FROM enterprises WHERE id=?", [args.enterpriseId])?.business_type || "outro");
  localSqlite.run(
    `INSERT INTO transactions (business_type,type,category,description,amount,created_at,
       enterprise_id,cash_register_id,source_type,source_id,method,affects_result)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    [businessType, args.type, args.category, args.description, args.amountCents, now(),
     args.enterpriseId, null, args.sourceType, args.sourceId, args.method ?? null,
     args.affectsResult]);
  const id = lastId();
  queueDurableRow("transactions", id);
  return id;
}

// ── DRE / fluxo (servidor) ───────────────────────────────────────────────────
function computeDre(enterpriseId: number, fromMs: number | null, toMs: number | null, start = "", end = "") {
  const inPeriod = (col: string) => {
    const parts: string[] = [], params: any[] = [];
    if (fromMs !== null) { parts.push(`${normMs(col)}>=?`); params.push(fromMs); }
    if (toMs !== null) { parts.push(`${normMs(col)}<=?`); params.push(toMs); }
    return { sql: parts.length ? " AND " + parts.join(" AND ") : "", params };
  };
  const sp = inPeriod("s.created_at");
  const salesRow = one(
    `SELECT COALESCE(SUM(s.total_amount),0) revenue, COUNT(*) cnt
       FROM sales s LEFT JOIN users u ON u.id=s.user_id
      WHERE s.status='completed' AND ${saleScope}${sp.sql}`,
    [enterpriseId, ...sp.params]) || {};
  const cmvRow = one(
    `SELECT COALESCE(SUM(si.cost_total),0) cmv, COUNT(*) items,
            SUM(CASE WHEN si.cost_total IS NULL THEN 1 ELSE 0 END) untracked
       FROM sales s LEFT JOIN users u ON u.id=s.user_id
       JOIN sale_items si ON si.sale_id=s.id
      WHERE s.status='completed' AND ${saleScope}${sp.sql}`,
    [enterpriseId, ...sp.params]) || {};
  // Dedução: só estorno parcial de venda que segue concluída. Estorno de
  // venda cancelada não deduz de novo (a venda já não está na receita).
  let deductions = 0;
  try {
    const rp = inPeriod("r.created_at");
    deductions = scalar(
      `SELECT COALESCE(SUM(r.amount_cents),0) FROM sale_reversals r
         JOIN sales s ON s.id=r.sale_id LEFT JOIN users u ON u.id=s.user_id
        WHERE s.status='completed' AND ${saleScope}${rp.sql}`,
      [enterpriseId, ...rp.params]);
  } catch { deductions = 0; } // sale_reversals pode não existir em base antiga
  const tp = inPeriod("t.created_at");
  // Manuais e operacionais: fora vendas/estornos/baixas (tratados à parte).
  const txRows = rows(
    `SELECT t.type, t.category, COALESCE(SUM(t.amount),0) total
       FROM transactions t
      WHERE ${txScope} AND COALESCE(t.affects_result,1)=1
        AND COALESCE(t.source_type,'') NOT IN ('sale','sale_cancel','sale_reversal','financial_settlement','financial_settlement_reversal')
        AND t.category NOT IN ('vendas','contas_a_receber')${tp.sql}
      GROUP BY t.type, t.category`,
    [enterpriseId, ...tp.params]);
  // Competência das contas a pagar/receber (a baixa não conta: affects=0).
  const comp = (kind: string) => {
    const parts = ["enterprise_id=?", "kind=?", "status<>'cancelled'", "affects_result=1"];
    const params: any[] = [enterpriseId, kind];
    if (start) { parts.push("competence_date>=?"); params.push(start); }
    if (end) { parts.push("competence_date<=?"); params.push(end); }
    return rows(
      `SELECT category, COALESCE(SUM(amount_cents),0) total FROM financial_entries
        WHERE ${parts.join(" AND ")} GROUP BY category`, params);
  };
  const sum = (list: any[]) => list.reduce((a, r) => a + Number(r.total || 0), 0);
  const otherIncome = txRows.filter((r) => r.type === "income");
  const manualExpenses = txRows.filter((r) => r.type === "expense");
  const receivableIncome = comp("receivable");
  const payableExpenses = comp("payable");
  const revenueGross = Number(salesRow.revenue || 0);
  const revenueNet = revenueGross - deductions;
  const cmv = Number(cmvRow.cmv || 0);
  const grossProfit = revenueNet - cmv;
  const expensesByCategory = [...manualExpenses, ...payableExpenses]
    .reduce((m: Map<string, number>, r: any) =>
      m.set(r.category, (m.get(r.category) || 0) + Number(r.total || 0)), new Map());
  const totalExpenses = sum(manualExpenses) + sum(payableExpenses);
  const totalOtherIncome = sum(otherIncome) + sum(receivableIncome);
  return {
    basis: "competencia",
    revenueGrossCents: revenueGross,
    deductionsCents: deductions,
    revenueNetCents: revenueNet,
    cmvCents: cmv,
    grossProfitCents: grossProfit,
    otherIncomeCents: totalOtherIncome,
    expensesCents: totalExpenses,
    expensesByCategory: [...expensesByCategory].map(([category, totalCents]) => ({ category, totalCents }))
      .sort((a, b) => b.totalCents - a.totalCents),
    resultCents: grossProfit + totalOtherIncome - totalExpenses,
    salesCount: Number(salesRow.cnt || 0),
    cmvUntrackedItems: Number(cmvRow.untracked || 0),
    inventoryValueCents: inventoryValue(enterpriseId),
  };
}
function inventoryValue(enterpriseId: number): number {
  // Base gramas (P1 PR #70): quantity de produto kg está em GRAMAS e
  // cost_price é por kg (ou por pacote de package_quantity kg/un) — sem
  // ÷1000 o valor inflava 1000×. Escopado por empresa (NULL fora).
  let v = 0;
  try {
    v += scalar(`SELECT COALESCE(SUM(CASE WHEN lower(COALESCE(b.cost_price_unit,'unit'))='package'
      THEN b.quantity*b.cost_price/MAX(COALESCE(b.package_quantity,1),0.000001)/(CASE WHEN lower(p.unit)='kg' THEN 1000 ELSE 1 END)
      WHEN lower(p.unit)='kg' THEN b.quantity*b.cost_price/1000
      ELSE b.quantity*b.cost_price END),0)
      FROM batches b JOIN products p ON p.id=b.product_id
      WHERE b.quantity>0 AND b.enterprise_id=?`, [enterpriseId]);
  } catch { /* batches/products pode não existir */ }
  try {
    v += scalar(`SELECT COALESCE(SUM(CASE WHEN lower(unit)='kg'
      THEN quantity*cost_price/1000 ELSE quantity*cost_price END),0)
      FROM inventory WHERE quantity>0 AND enterprise_id=?`, [enterpriseId]);
  } catch { /* idem */ }
  return Math.round(v);
}
function computeCashflow(enterpriseId: number, p: ReturnType<typeof periodMs>) {
  const parts = [txScope], params: any[] = [enterpriseId];
  if (p.fromMs !== null) { parts.push(`${normMs("t.created_at")}>=?`); params.push(p.fromMs); }
  if (p.toMs !== null) { parts.push(`${normMs("t.created_at")}<=?`); params.push(p.toMs); }
  const txs = rows(
    `SELECT t.type, t.category, t.amount, COALESCE(t.affects_result,1) affects,
            COALESCE(t.source_type,'') source_type, ${normMs("t.created_at")} ms
       FROM transactions t WHERE ${parts.join(" AND ")} ORDER BY ms`, params);
  const dayKey = (ms: number) => new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date(ms));
  type Day = { date: string; operationalInCents: number; operationalOutCents: number;
    transfersCents: number; reversalsCents: number; settlementsCents: number;
    netCents: number; projectedInCents: number; projectedOutCents: number };
  const days = new Map<string, Day>();
  const day = (d: string): Day => days.get(d) || days.set(d, {
    date: d, operationalInCents: 0, operationalOutCents: 0, transfersCents: 0,
    reversalsCents: 0, settlementsCents: 0, netCents: 0,
    projectedInCents: 0, projectedOutCents: 0,
  }).get(d)!;
  for (const t of txs) {
    const d = day(dayKey(Number(t.ms)));
    const signed = (t.type === "income" ? 1 : -1) * Number(t.amount || 0);
    d.netCents += signed;
    if (t.source_type === "financial_settlement" || t.source_type === "financial_settlement_reversal")
      d.settlementsCents += signed;
    else if (t.source_type === "sale_cancel" || t.source_type === "sale_reversal")
      d.reversalsCents += signed;
    else if (Number(t.affects) !== 1) d.transfersCents += signed;
    else if (signed >= 0) d.operationalInCents += signed;
    else d.operationalOutCents += -signed;
  }
  // Previsto: saldo aberto das contas vencendo na janela (sem baixa ainda).
  const open = rows(
    `SELECT e.kind, e.due_date, e.amount_cents -
       COALESCE((SELECT SUM(s.amount_cents) FROM financial_settlements s
                  WHERE s.entry_id=e.id AND s.status='active'),0) open_cents
       FROM financial_entries e
      WHERE e.enterprise_id=? AND e.status IN ('open','partial')
        ${p.start ? "AND e.due_date>=?" : ""} ${p.end ? "AND e.due_date<=?" : ""}`,
    [enterpriseId, ...(p.start ? [p.start] : []), ...(p.end ? [p.end] : [])]);
  for (const e of open) {
    if (Number(e.open_cents) <= 0) continue;
    const d = day(e.due_date);
    if (e.kind === "receivable") d.projectedInCents += Number(e.open_cents);
    else d.projectedOutCents += Number(e.open_cents);
  }
  const list = [...days.values()].sort((a, b) => a.date.localeCompare(b.date));
  let balance = 0;
  const withBalance = list.map((d) => ({ ...d, balanceCents: (balance += d.netCents) }));
  const total = (k: keyof Day) => list.reduce((a, d) => a + Number(d[k] || 0), 0);
  return {
    days: withBalance,
    totals: {
      operationalInCents: total("operationalInCents"),
      operationalOutCents: total("operationalOutCents"),
      transfersCents: total("transfersCents"),
      reversalsCents: total("reversalsCents"),
      settlementsCents: total("settlementsCents"),
      netCents: total("netCents"),
      projectedInCents: total("projectedInCents"),
      projectedOutCents: total("projectedOutCents"),
      projectedNetCents: total("projectedInCents") - total("projectedOutCents"),
    },
  };
}

// ── CSV (servidor) ───────────────────────────────────────────────────────────
const csvCell = (v: any) => {
  let s = String(v ?? "");
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // anti-injeção de fórmula
  return /[";\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};
const brl = (centsValue: number) => (Number(centsValue || 0) / 100)
  .toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
function sendCsv(res: Response, filename: string, header: string[], lines: any[][]) {
  const body = "\uFEFF" + [header, ...lines].map((l) => l.map(csvCell).join(";")).join("\r\n") + "\r\n";
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  return res.status(200).send(body);
}

// ── rotas ────────────────────────────────────────────────────────────────────
export function registerFinanceiroRoutes(app: Express, isAuthenticated: any) {
  ensureFinanceiroSchema();
  const wrap = (fn: (req: Request, res: Response) => Promise<any>) =>
    async (req: Request, res: Response) => {
      try {
        if (!eid(req)) throw new HttpError(403, "Usuário sem empresa vinculada.", "NO_ENTERPRISE");
        return await fn(req, res);
      } catch (e: any) {
        if (e instanceof HttpError)
          return res.status(e.status).json({ code: e.code, message: e.message });
        console.error("[FINANCEIRO]", e?.message || e);
        return res.status(500).json({ message: "Falha no financeiro." });
      }
    };

  // Contas a pagar/receber — listar (vencimento calculado no servidor)
  app.get("/api/financial/entries", isAuthenticated, wrap(async (req, res) => {
    const parts = ["enterprise_id=?"], params: any[] = [eid(req)];
    const kind = String(req.query.kind || "");
    if (kind) {
      if (!["payable", "receivable"].includes(kind)) throw bad("kind inválido.", "INVALID_KIND");
      parts.push("kind=?"); params.push(kind);
    }
    const status = String(req.query.status || "");
    if (status) { parts.push("status=?"); params.push(status); }
    if (req.query.overdue === "1") {
      parts.push("status IN ('open','partial') AND due_date<?"); params.push(todaySP());
    }
    if (req.query.dueFrom) { parts.push("due_date>=?"); params.push(validDate(req.query.dueFrom, "dueFrom")); }
    if (req.query.dueTo) { parts.push("due_date<=?"); params.push(validDate(req.query.dueTo, "dueTo")); }
    const q = String(req.query.q || "").trim();
    if (q) {
      parts.push("(description LIKE ? OR counterparty LIKE ? OR category LIKE ?)");
      params.push(`%${q}%`, `%${q}%`, `%${q}%`);
    }
    const list = rows(
      `SELECT * FROM financial_entries WHERE ${parts.join(" AND ")}
        ORDER BY due_date, id LIMIT 1000`, params).map(entryView);
    return res.json(list);
  }));

  app.get("/api/financial/entries/:id", isAuthenticated, wrap(async (req, res) => {
    const e = getEntry(req, Number(req.params.id));
    const settlements = rows(
      "SELECT * FROM financial_settlements WHERE entry_id=? ORDER BY created_at, id", [e.id])
      .map((s: any) => ({
        id: s.id, entryId: s.entry_id, amountCents: s.amount_cents, method: s.method,
        settledDate: s.settled_date, transactionId: s.transaction_id, status: s.status,
        reversedAt: s.reversed_at, reverseReason: s.reverse_reason, createdAt: s.created_at,
      }));
    return res.json({ ...entryView(e), settlements });
  }));

  app.post("/api/financial/entries", isAuthenticated, wrap(async (req, res) => {
    const b = req.body || {};
    if (!["payable", "receivable"].includes(b.kind))
      throw bad("kind deve ser 'payable' ou 'receivable'.", "INVALID_KIND");
    const dueDate = validDate(b.dueDate, "dueDate");
    const competence = b.competenceDate ? validDate(b.competenceDate, "competenceDate") : dueDate;
    const id = await nextId("financial_entries");
    const created = tx(() => {
      localSqlite.run(
        `INSERT INTO financial_entries (id,enterprise_id,kind,description,category,counterparty,
           amount_cents,due_date,competence_date,status,affects_result,source_type,source_id,
           notes,created_by,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,'open',?,?,?,?,?,?,?)`,
        [id, eid(req), b.kind, text(b.description, "description"), text(b.category || "outros", "category", 60),
         text(b.counterparty, "counterparty", 200, false), cents(b.amountCents), dueDate, competence,
         b.affectsResult === false || b.affectsResult === 0 ? 0 : 1,
         text(b.sourceType, "sourceType", 60, false),
         Number.isSafeInteger(Number(b.sourceId)) && b.sourceId != null ? Number(b.sourceId) : null,
         text(b.notes, "notes", 500, false), uid(req), now(), now()]);
      const newId = id ?? lastId();
      queueDurableRow("financial_entries", newId);
      return newId;
    });
    return durable(res, 201, entryView(getEntry(req, created)));
  }));

  app.patch("/api/financial/entries/:id", isAuthenticated, wrap(async (req, res) => {
    const e = getEntry(req, Number(req.params.id));
    if (e.status === "cancelled") throw conflict("Conta cancelada não pode ser editada.", "ENTRY_CANCELLED");
    const b = req.body || {};
    const settled = scalar(
      "SELECT COALESCE(SUM(amount_cents),0) FROM financial_settlements WHERE entry_id=? AND status='active'",
      [e.id]);
    if (b.kind && b.kind !== e.kind && settled > 0)
      throw conflict("Tipo não muda depois de baixa registrada.", "KIND_LOCKED");
    const amount = b.amountCents !== undefined ? cents(b.amountCents) : e.amount_cents;
    if (amount < settled)
      throw conflict("Valor menor que o já baixado; estorne a baixa antes.", "AMOUNT_BELOW_SETTLED");
    tx(() => {
      localSqlite.run(
        `UPDATE financial_entries SET kind=?,description=?,category=?,counterparty=?,
           amount_cents=?,due_date=?,competence_date=?,affects_result=?,notes=?,updated_at=?
         WHERE id=? AND enterprise_id=?`,
        [b.kind || e.kind,
         b.description !== undefined ? text(b.description, "description") : e.description,
         b.category !== undefined ? text(b.category, "category", 60) : e.category,
         b.counterparty !== undefined ? text(b.counterparty, "counterparty", 200, false) : e.counterparty,
         amount,
         b.dueDate !== undefined ? validDate(b.dueDate, "dueDate") : e.due_date,
         b.competenceDate !== undefined ? validDate(b.competenceDate, "competenceDate") : e.competence_date,
         b.affectsResult !== undefined ? (b.affectsResult === false || b.affectsResult === 0 ? 0 : 1) : e.affects_result,
         b.notes !== undefined ? text(b.notes, "notes", 500, false) : e.notes,
         now(), e.id, eid(req)]);
      refreshEntryStatus(e.id);
      queueDurableRow("financial_entries", e.id);
    });
    return durable(res, 200, entryView(getEntry(req, e.id)));
  }));

  // Excluir = cancelar (soft): histórico e auditoria permanecem.
  app.delete("/api/financial/entries/:id", isAuthenticated, wrap(async (req, res) => {
    const e = getEntry(req, Number(req.params.id));
    if (e.status === "cancelled") return res.json(entryView(e));
    const settled = scalar(
      "SELECT COALESCE(SUM(amount_cents),0) FROM financial_settlements WHERE entry_id=? AND status='active'",
      [e.id]);
    if (settled > 0)
      throw conflict("Conta com baixa ativa: estorne a baixa antes de cancelar.", "ENTRY_HAS_SETTLEMENTS");
    tx(() => {
      localSqlite.run(
        `UPDATE financial_entries SET status='cancelled',cancelled_at=?,cancel_reason=?,updated_at=?
          WHERE id=? AND enterprise_id=?`,
        [now(), text(req.body?.reason, "reason", 500, false), now(), e.id, eid(req)]);
      queueDurableRow("financial_entries", e.id);
    });
    return durable(res, 200, entryView(getEntry(req, e.id)));
  }));

  // Baixa (parcial ou total), idempotente por Idempotency-Key.
  app.post("/api/financial/entries/:id/settle", isAuthenticated, wrap(async (req, res) => {
    const e = getEntry(req, Number(req.params.id));
    if (e.status === "cancelled") throw conflict("Conta cancelada não recebe baixa.", "ENTRY_CANCELLED");
    const idem = String(req.get("idempotency-key") || req.body?.idempotencyKey || "").trim() || null;
    if (idem) {
      const prev = one(
        "SELECT * FROM financial_settlements WHERE enterprise_id=? AND idempotency_key=?",
        [eid(req), idem]);
      if (prev) return res.json({ idempotentReplay: true, entry: entryView(e), settlementId: prev.id });
    }
    const amount = cents(req.body?.amountCents);
    const settled = scalar(
      "SELECT COALESCE(SUM(amount_cents),0) FROM financial_settlements WHERE entry_id=? AND status='active'",
      [e.id]);
    if (amount > e.amount_cents - settled)
      throw conflict("Baixa maior que o saldo aberto da conta.", "SETTLEMENT_ABOVE_OPEN");
    const method = text(req.body?.method || "cash", "method", 40)!;
    const settledDate = req.body?.settledDate
      ? validDate(req.body.settledDate, "settledDate") : todaySP();
    const settlementId = await nextId("financial_settlements");
    const out = tx(() => {
      localSqlite.run(
        `INSERT INTO financial_settlements (id,enterprise_id,entry_id,amount_cents,method,
           settled_date,status,idempotency_key,created_by,created_at)
         VALUES (?,?,?,?,?,?,'active',?,?,?)`,
        [settlementId, eid(req), e.id, amount, method, settledDate, idem, uid(req), now()]);
      const sid = settlementId ?? lastId();
      const txId = insertTransaction({
        enterpriseId: eid(req),
        type: e.kind === "receivable" ? "income" : "expense",
        category: e.category,
        description: `${e.kind === "receivable" ? "Recebimento" : "Pagamento"}: ${e.description}`,
        amountCents: amount, sourceType: "financial_settlement", sourceId: sid,
        method, affectsResult: 0, // competência já contou no DRE; baixa é caixa
      });
      localSqlite.run("UPDATE financial_settlements SET transaction_id=? WHERE id=?", [txId, sid]);
      refreshEntryStatus(e.id);
      queueDurableRow("financial_settlements", sid);
      queueDurableRow("financial_entries", e.id);
      return sid;
    });
    return durable(res, 201, { entry: entryView(getEntry(req, e.id)), settlementId: out });
  }));

  // Estorno de baixa: compensação no caixa, conta reabre no valor estornado.
  app.post("/api/financial/settlements/:id/reverse", isAuthenticated, wrap(async (req, res) => {
    const s = one("SELECT * FROM financial_settlements WHERE id=? AND enterprise_id=?",
      [Number(req.params.id), eid(req)]);
    if (!s) throw notFound("Baixa não encontrada para esta empresa.");
    if (s.status === "reversed") throw conflict("Baixa já estornada.", "SETTLEMENT_ALREADY_REVERSED");
    const e = getEntry(req, s.entry_id);
    tx(() => {
      const txId = insertTransaction({
        enterpriseId: eid(req),
        type: e.kind === "receivable" ? "expense" : "income",
        category: e.category,
        description: `ESTORNO DE BAIXA: ${e.description}`,
        amountCents: s.amount_cents, sourceType: "financial_settlement_reversal",
        sourceId: s.id, method: s.method, affectsResult: 0,
      });
      localSqlite.run(
        `UPDATE financial_settlements SET status='reversed',reversed_at=?,reverse_reason=?,
           reversal_transaction_id=? WHERE id=?`,
        [now(), text(req.body?.reason, "reason", 500, false), txId, s.id]);
      refreshEntryStatus(e.id);
      queueDurableRow("financial_settlements", s.id);
      queueDurableRow("financial_entries", e.id);
    });
    return durable(res, 200, { entry: entryView(getEntry(req, e.id)), settlementId: s.id });
  }));

  // Resumo de vencimentos (servidor)
  app.get("/api/financial/summary", isAuthenticated, wrap(async (req, res) => {
    const today = todaySP();
    const bucket = (kind: string, cond: string, params: any[]) => scalar(
      `SELECT COALESCE(SUM(e.amount_cents - COALESCE(
         (SELECT SUM(s.amount_cents) FROM financial_settlements s
           WHERE s.entry_id=e.id AND s.status='active'),0)),0)
         FROM financial_entries e
        WHERE e.enterprise_id=? AND e.kind=? AND e.status IN ('open','partial') AND ${cond}`,
      [eid(req), kind, ...params]);
    const inDays = (n: number) => new Date(Date.parse(today + "T12:00:00Z") + n * 86400000)
      .toISOString().slice(0, 10);
    const side = (kind: string) => ({
      overdueCents: bucket(kind, "e.due_date<?", [today]),
      todayCents: bucket(kind, "e.due_date=?", [today]),
      next7Cents: bucket(kind, "e.due_date>? AND e.due_date<=?", [today, inDays(7)]),
      next30Cents: bucket(kind, "e.due_date>? AND e.due_date<=?", [today, inDays(30)]),
      openCents: bucket(kind, "1=1", []),
    });
    return res.json({ today, payable: side("payable"), receivable: side("receivable") });
  }));

  app.get("/api/financial/dre", isAuthenticated, wrap(async (req, res) => {
    const p = periodMs(req);
    return res.json({ start: p.start || null, end: p.end || null,
      ...computeDre(eid(req), p.fromMs, p.toMs, p.start, p.end) });
  }));

  app.get("/api/financial/cashflow", isAuthenticated, wrap(async (req, res) => {
    const p = periodMs(req);
    return res.json({ start: p.start || null, end: p.end || null,
      ...computeCashflow(eid(req), p) });
  }));

  // Export CSV gerado no servidor (mesmos números do DRE/fluxo/contas).
  app.get("/api/financial/export.csv", isAuthenticated, wrap(async (req, res) => {
    const p = periodMs(req);
    const type = String(req.query.type || "entries");
    const stamp = `${p.start || "inicio"}_${p.end || "fim"}`;
    if (type === "dre") {
      const d = computeDre(eid(req), p.fromMs, p.toMs, p.start, p.end);
      return sendCsv(res, `dre-${stamp}.csv`, ["linha", "valor_rs"], [
        ["Receita bruta de vendas", brl(d.revenueGrossCents)],
        ["Deduções (estornos parciais)", brl(-d.deductionsCents)],
        ["Receita líquida", brl(d.revenueNetCents)],
        ["CMV", brl(-d.cmvCents)],
        ["Lucro bruto", brl(d.grossProfitCents)],
        ["Outras receitas", brl(d.otherIncomeCents)],
        ["Despesas operacionais", brl(-d.expensesCents)],
        ...d.expensesByCategory.map((c) => [`  despesa: ${c.category}`, brl(-c.totalCents)]),
        ["Resultado do período", brl(d.resultCents)],
      ]);
    }
    if (type === "transactions") {
      const parts = [txScope], params: any[] = [eid(req)];
      if (p.fromMs !== null) { parts.push(`${normMs("t.created_at")}>=?`); params.push(p.fromMs); }
      if (p.toMs !== null) { parts.push(`${normMs("t.created_at")}<=?`); params.push(p.toMs); }
      const list = rows(
        `SELECT t.id,t.type,t.category,t.description,t.amount,t.method,
                t.source_type,t.source_id,COALESCE(t.affects_result,1) affects,
                ${normMs("t.created_at")} ms
           FROM transactions t WHERE ${parts.join(" AND ")} ORDER BY ms, t.id LIMIT 20000`,
        params);
      return sendCsv(res, `lancamentos-${stamp}.csv`,
        ["id", "data", "tipo", "categoria", "descricao", "valor_rs", "metodo", "origem", "origem_id", "afeta_resultado"],
        list.map((t: any) => [t.id, new Date(Number(t.ms)).toISOString(),
          t.type === "income" ? "entrada" : "saida", t.category, t.description,
          brl(t.type === "income" ? t.amount : -t.amount), t.method || "",
          t.source_type || "", t.source_id ?? "", Number(t.affects) === 1 ? "sim" : "nao"]));
    }
    if (type !== "entries") throw bad("type deve ser entries, transactions ou dre.", "INVALID_TYPE");
    const list = rows(
      `SELECT * FROM financial_entries WHERE enterprise_id=?
        ${p.start ? "AND due_date>=?" : ""} ${p.end ? "AND due_date<=?" : ""}
        ORDER BY due_date, id LIMIT 20000`,
      [eid(req), ...(p.start ? [p.start] : []), ...(p.end ? [p.end] : [])]).map(entryView);
    return sendCsv(res, `contas-${stamp}.csv`,
      ["id", "tipo", "descricao", "categoria", "contraparte", "vencimento", "competencia",
       "status", "vencida", "valor_rs", "baixado_rs", "aberto_rs", "afeta_resultado"],
      list.map((e: any) => [e.id, e.kind === "payable" ? "pagar" : "receber", e.description,
        e.category, e.counterparty || "", e.dueDate, e.competenceDate, e.status,
        e.overdue ? "sim" : "nao", brl(e.amountCents), brl(e.settledCents),
        brl(e.openCents), e.affectsResult ? "sim" : "nao"]));
  }));
}
