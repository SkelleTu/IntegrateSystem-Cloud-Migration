// server/cashier-sqlite.ts — NOVO ARQUIVO (push direto para server/)
// Caixa completo: rotas autenticadas, isoladas por empresa (enterprise_id da
// sessão, nunca do body), valores em centavos. Segue o padrão dos módulos
// SQLite do repo (credit-internal-sqlite.ts / account-branches-sqlite.ts):
// SQL direto no localSqlite + persistLocalSqlite() + espelho PG assíncrono.
//
// Registro (patch em server/routes.ts, ao lado de registerAccountBranchesSqliteRoutes,
// ou seja, DEPOIS do middleware de sessão/permissões por módulo):
//   import { registerCashierRoutes } from "./cashier-sqlite";
//   registerCashierRoutes(app);
// E em moduleForApiPath():  if (p.startsWith("/api/cashier")) return "cashier";
//
// NÃO substitui as rotas legadas /api/cash-register/* e /api/sales (compat do
// front atual); o fechamento legado precisa do patch de esperado em
// patches/storage-close-expected.patch.md para incluir as movimentações.
import type { Express, Request, Response } from "express";
import { localSqlite, persistLocalSqlite } from "./db.js";
import { requestDurableCheckpoint } from "./googleDriveBackup.js";
import { queueDurableRow, flushDurableRows } from "./durability.js";
import {
  ensureCashierSchema, ensureCashierPgSchema, startCashierMirrorScheduler,
  mirrorCashierRow, flushCashierMirror, DEFAULT_CASHIER_CONFIG, MOVEMENT_TYPES,
  movementDrawerSign, movementFinancial, paymentFeeCents,
  normalizeDenominationBreakdown, denominationBreakdownTotalCents,
  type CashierConfig, type PaymentMethodConfig, type DenominationCount,
} from "./cashier-schema.js";

// ── helpers ──────────────────────────────────────────────────────────────────
const now = () => Date.now();
const isAdmin = (u: any) =>
  ["owner", "admin"].includes(String(u?.role || "").toLowerCase()) ||
  String(u?.username || "").toLowerCase() === "skelletu" ||
  u?.__masterAccessAuthorized === true;
const eid = (req: Request) => Number((req.user as any)?.enterpriseId || 0);

function rows(sql: string, params: any[] = []): any[] {
  const q = localSqlite.exec(sql, params);
  if (!q[0]) return [];
  return q[0].values.map((r: any[]) => {
    const o: any = {};
    q[0].columns.forEach((c: string, i: number) => { o[c] = r[i]; });
    return o;
  });
}
const one = (sql: string, params: any[] = []) => rows(sql, params)[0] || null;
const scalar = (sql: string, params: any[] = []) =>
  Number(localSqlite.exec(sql, params)[0]?.values?.[0]?.[0] || 0);
const lastId = () => scalar("SELECT last_insert_rowid()");

/** Transação SQLite síncrona (sql.js): tudo ou nada, depois persiste. */
function tx<T>(fn: () => T): T {
  localSqlite.exec("BEGIN TRANSACTION");
  try {
    const out = fn();
    localSqlite.exec("COMMIT");
    persistLocalSqlite();
    requestDurableCheckpoint("cashier-tx"); // caixa/platform_state: flush ~1,5s, nao 5min
    return out;
  } catch (err) {
    try { localSqlite.exec("ROLLBACK"); } catch { /* já revertido */ }
    throw err;
  }
}

class HttpError extends Error { constructor(public status: number, message: string, public code?: string) { super(message); } }
const bad = (m: string, code?: string) => new HttpError(400, m, code);
const forbidden = (m: string) => new HttpError(403, m, "CASHIER_FORBIDDEN");
const notFound = (m: string) => new HttpError(404, m, "CASHIER_NOT_FOUND");
const conflict = (m: string, code?: string) => new HttpError(409, m, code);

function requireAuth(req: Request): any {
  if (!req.isAuthenticated?.() || !req.user) throw new HttpError(401, "Não autenticado.");
  if (!eid(req)) throw forbidden("Usuário sem empresa vinculada.");
  return req.user as any;
}
function can(req: Request, config: CashierConfig, action: string): boolean {
  const u = req.user as any;
  if (isAdmin(u)) return true;
  const roles = config.permissions?.[action] || [];
  return roles.includes(String(u?.role || "").toLowerCase());
}
function requireCan(req: Request, config: CashierConfig, action: string) {
  if (!can(req, config, action)) throw forbidden(`Sem permissão de caixa para: ${action}.`);
}
const centsInt = (v: any, field: string, { min = 0 } = {}): number => {
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < min) throw bad(`${field} deve ser inteiro em centavos (>= ${min}).`);
  return n;
};
const parseJson = (v: any, fallback: any) => { try { return v ? JSON.parse(String(v)) : fallback; } catch { return fallback; } };

/**
 * Contagem por denominação (abertura/fechamento): normaliza p/ a forma
 * canônica e valida a soma contra o valor esperado (abertura ou contado).
 * Sem contagem informada -> null (compat: abertura/Z sem partição seguem).
 */
function parseDenominationBreakdown(
  input: any, expectedCents: number | null, field: string,
): DenominationCount[] | null {
  let breakdown: DenominationCount[] | null;
  try { breakdown = normalizeDenominationBreakdown(input); }
  catch (err: any) { throw bad(`${field}: ${err?.message || err}`, "DENOMINATION_BREAKDOWN_INVALID"); }
  if (breakdown && expectedCents !== null) {
    const total = denominationBreakdownTotalCents(breakdown);
    if (total !== expectedCents) {
      throw bad(
        `${field}: soma das denominações (${total} centavos) difere do valor informado (${expectedCents} centavos).`,
        "DENOMINATION_BREAKDOWN_MISMATCH");
    }
  }
  return breakdown;
}
/** Extrai a contagem por denominação de qualquer alias aceito no body. */
const denominationInputOf = (body: any) =>
  body?.denominationBreakdown ?? body?.countBreakdown ?? body?.countedDenominations ??
  body?.openingBreakdown ?? body?.openingDenominations ??
  (Array.isArray(body?.countedBreakdown) ? body.countedBreakdown
    : body?.countedBreakdown?.denominations);
/** Contagem gravada (JSON) -> forma canônica; legado ilegível vira null. */
function storedDenominations(raw: any): DenominationCount[] | null {
  const parsed = typeof raw === "string" ? parseJson(raw, null) : raw;
  if (!parsed) return null;
  try { return normalizeDenominationBreakdown(parsed); } catch { return null; }
}
/** Operador {id,name} p/ summary/relatório (name = username, única coluna). */
function operatorRef(userId: any): { id: number; name: string | null } | null {
  const id = Number(userId);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const u = one("SELECT id, username FROM users WHERE id=?", [id]);
  return { id, name: u?.username ?? null };
}
/** Movimentações detalhadas do turno (sangria/suprimento e demais), c/ operador. */
function detailedMovements(registerId: number) {
  return rows(
    `SELECT m.*, u.username AS operator_name FROM cashier_movements m
       LEFT JOIN users u ON u.id=m.user_id
      WHERE m.cash_register_id=? ORDER BY m.created_at, m.id`, [registerId])
    .map((m) => ({
      id: m.id, kind: m.type, type: m.type,
      amountCents: Number(m.amount_cents || 0),
      drawerDeltaCents: Number(m.drawer_sign || 0) * Number(m.amount_cents || 0),
      reason: m.reason || "", status: m.status,
      userId: m.user_id, operator: m.operator_name
        ? { id: m.user_id, name: m.operator_name } : operatorRef(m.user_id),
      reversalOfId: m.reversal_of_id ?? null,
      createdAt: Number(m.created_at)
        ? new Date(Number(m.created_at) < 1e11 ? Number(m.created_at) * 1000 : Number(m.created_at)).toISOString()
        : null,
    }));
}
const validCpfCnpj = (v: string) => {
  const d = String(v || "").replace(/\D/g, "");
  if (d.length === 11) { // CPF
    if (/^(\d)\1+$/.test(d)) return false;
    const chk = (len: number) => {
      let s = 0; for (let i = 0; i < len; i++) s += Number(d[i]) * (len + 1 - i);
      const r = (s * 10) % 11; return (r === 10 ? 0 : r) === Number(d[len]);
    };
    return chk(9) && chk(10);
  }
  if (d.length === 14) { // CNPJ
    if (/^(\d)\1+$/.test(d)) return false;
    const chk = (len: number) => {
      let s = 0, w = len - 7;
      for (let i = 0; i < len; i++) { s += Number(d[i]) * w; w = w === 2 ? 9 : w - 1; }
      const r = s % 11; return (r < 2 ? 0 : 11 - r) === Number(d[len]);
    };
    return chk(12) && chk(13);
  }
  return false;
};

// ── configuração ─────────────────────────────────────────────────────────────
function deepMerge(base: any, over: any): any {
  if (!over || typeof over !== "object" || Array.isArray(over)) return over === undefined ? base : over;
  const out = { ...base };
  for (const k of Object.keys(over)) out[k] = deepMerge(base?.[k], over[k]);
  return out;
}
/** Config efetiva: padrão <- empresa <- terminal (se houver). */
export function getCashierConfig(enterpriseId: number, terminalId?: number | null): CashierConfig {
  ensureCashierSchema();
  const ent = one("SELECT config FROM cashier_settings WHERE enterprise_id=? AND terminal_id IS NULL", [enterpriseId]);
  let config = deepMerge(structuredClone(DEFAULT_CASHIER_CONFIG), parseJson(ent?.config, {}));
  if (terminalId) {
    const term = one("SELECT config FROM cashier_settings WHERE enterprise_id=? AND terminal_id=?", [enterpriseId, terminalId]);
    if (term) config = deepMerge(config, parseJson(term.config, {}));
  }
  return config;
}
const methodOf = (config: CashierConfig, code: string): PaymentMethodConfig | undefined =>
  config.paymentMethods.find((m) => m.code === code);
const drawerMethods = (config: CashierConfig) =>
  config.paymentMethods.filter((m) => m.drawer).map((m) => m.code);

// ── núcleo: esperado da gaveta / resumo do turno ─────────────────────────────
/**
 * Esperado em gaveta (centavos) =
 *   abertura
 * + pagamentos em métodos de gaveta (dinheiro) de vendas concluídas
 * - estornos em métodos de gaveta
 * + suprimentos + ajustes(+)
 * - sangrias - despesas - vales - depósitos - estornos de venda - ajustes(-)
 * Movimentações estornadas (status='reversed') e a movimentação de reversão
 * (reversal_of_id) se anulam: ambas ficam 'active'/'reversed' conforme abaixo —
 * a original vira 'reversed' (sai da conta) e a reversão entra com sinal
 * invertido... para não contar duas vezes, a reversão é gravada já com o
 * drawer_sign invertido e a original permanece 'active'. Ver reverseMovement.
 */
export function registerExpectedCash(registerId: number, config: CashierConfig): number {
  const reg = one("SELECT opening_amount FROM cash_register WHERE id=?", [registerId]);
  if (!reg) throw notFound("Caixa não encontrado.");
  const dm = drawerMethods(config);
  const inList = dm.length ? dm.map(() => "?").join(",") : "''";
  const cashIn = dm.length ? scalar(
    `SELECT COALESCE(SUM(p.amount),0) FROM payments p JOIN sales s ON s.id=p.sale_id
      WHERE s.cash_register_id=? AND s.status='completed' AND p.method IN (${inList})`,
    [registerId, ...dm]) : 0;
  const cashReversed = dm.length ? scalar(
    `SELECT COALESCE(SUM(amount_cents),0) FROM sale_reversals
      WHERE cash_register_id=? AND method IN (${inList})`, [registerId, ...dm]) : 0;
  // estorno_venda já está em cashier_movements; sale_reversals em dinheiro
  // gera a movimentação correspondente — contar os dois duplicaria. A fonte
  // da gaveta é cashier_movements; sale_reversals só entra p/ métodos sem
  // movimentação (não-gaveta) no resumo por método. Logo:
  void cashReversed;
  const movements = scalar(
    "SELECT COALESCE(SUM(drawer_sign * amount_cents),0) FROM cashier_movements WHERE cash_register_id=? AND status='active'",
    [registerId]);
  return Number(reg.opening_amount || 0) + cashIn + movements;
}

export const epochMs = (v:any):number|null=>{ if(v==null||v==="")return null; const n=Number(v); if(Number.isFinite(n))return n>0&&n<1e11?n*1000:n; const t=Date.parse(String(v)); return Number.isFinite(t)?t:null; };
const isoOrNull=(v:any)=>{const ms=epochMs(v);return ms==null?null:new Date(ms).toISOString();};
function buildShiftSummary(enterpriseId: number, registerId: number) {
  const reg = one("SELECT * FROM cash_register WHERE id=? AND enterprise_id=?", [registerId, enterpriseId]);
  if (!reg) throw notFound("Caixa não encontrado para esta empresa.");
  const config = getCashierConfig(enterpriseId, reg.terminal_id);
  const operator = one("SELECT id, username, role FROM users WHERE id=?", [reg.user_id]);
  const openedBy = operator ? { id: operator.id, name: operator.username ?? null } : operatorRef(reg.user_id);
  const closedBy = operatorRef(reg.closed_by_user_id);
  const openingBreakdown = storedDenominations(reg.opening_breakdown);
  const countedBreakdown = parseJson(reg.counted_breakdown, null);
  const countedDenominations = storedDenominations(countedBreakdown?.denominations ?? null);
  const movements = detailedMovements(registerId);
  const terminal = reg.terminal_id
    ? one("SELECT id, code, name FROM cashier_terminals WHERE id=? AND enterprise_id=?", [reg.terminal_id, enterpriseId])
    : null;

  const salesAgg = one(
    `SELECT COUNT(*) AS n, COALESCE(SUM(total_amount),0) AS total,
            COALESCE(SUM(COALESCE(gross_amount,total_amount)),0) AS gross,
            COALESCE(SUM(COALESCE(discount_amount,0)),0) AS discount
       FROM sales WHERE cash_register_id=? AND status='completed'`, [registerId]);
  const cancelledAgg = one(
    "SELECT COUNT(*) AS n, COALESCE(SUM(total_amount),0) AS total FROM sales WHERE cash_register_id=? AND status='cancelled'",
    [registerId]);

  // Por método: recebido, taxa, líquido, estornado, esperado (conferência).
  const payRows = rows(
    `SELECT p.method AS method, COUNT(*) AS n, COALESCE(SUM(p.amount),0) AS amount,
            COALESCE(SUM(COALESCE(p.fee_amount,0)),0) AS fees
       FROM payments p JOIN sales s ON s.id=p.sale_id
      WHERE s.cash_register_id=? AND s.status='completed' GROUP BY p.method`, [registerId]);
  const revRows = rows(
    `SELECT method, COUNT(*) AS n, COALESCE(SUM(amount_cents),0) AS amount,
            COALESCE(SUM(fee_reversed_cents),0) AS fees
       FROM sale_reversals WHERE cash_register_id=? GROUP BY method`, [registerId]);
  const byMethodMap = new Map<string, any>();
  for (const m of config.paymentMethods) {
    byMethodMap.set(m.code, { code: m.code, label: m.label, drawer: m.drawer, count: 0,
      receivedCents: 0, feeCents: 0, netCents: 0, reversedCents: 0, expectedCents: 0 });
  }
  for (const r of payRows) {
    const e = byMethodMap.get(r.method) || { code: r.method, label: r.method, drawer: false,
      count: 0, receivedCents: 0, feeCents: 0, netCents: 0, reversedCents: 0, expectedCents: 0 };
    e.count += Number(r.n); e.receivedCents += Number(r.amount); e.feeCents += Number(r.fees);
    byMethodMap.set(r.method, e);
  }
  for (const r of revRows) {
    const e = byMethodMap.get(r.method);
    if (e) { e.reversedCents += Number(r.amount); e.feeCents -= Number(r.fees); }
  }
  for (const e of byMethodMap.values()) {
    e.netCents = e.receivedCents - e.feeCents - e.reversedCents;
    e.expectedCents = e.receivedCents - e.reversedCents; // conferência do método
  }
  // Método de gaveta: o esperado conferível é o da gaveta física inteira
  // (abertura + dinheiro + movimentações), não só o recebido no método.
  const drawerEntry = [...byMethodMap.values()].find((e) => e.drawer);
  if (drawerEntry) drawerEntry.expectedCents = registerExpectedCash(registerId, config);

  const movRows = rows(
    `SELECT type, COUNT(*) AS n, COALESCE(SUM(amount_cents),0) AS amount,
            COALESCE(SUM(drawer_sign*amount_cents),0) AS drawer_delta
       FROM cashier_movements WHERE cash_register_id=? AND status='active' GROUP BY type`, [registerId]);
  const movementsByType: Record<string, any> = {};
  for (const t of MOVEMENT_TYPES) movementsByType[t] = { count: 0, amountCents: 0, drawerDeltaCents: 0 };
  for (const r of movRows) movementsByType[r.type] = {
    count: Number(r.n), amountCents: Number(r.amount), drawerDeltaCents: Number(r.drawer_delta) };

  const expectedCashCents = registerExpectedCash(registerId, config);
  const threshold = config.drawerAlertThresholdCents || 0;
  const drawerAlert = threshold > 0 && expectedCashCents > threshold
    ? { active: true, thresholdCents: threshold, expectedCashCents,
        suggestedSangriaCents: Math.max(0, expectedCashCents - Math.max(threshold, config.sangria.keepInDrawerCents)) }
    : { active: false, thresholdCents: threshold, expectedCashCents, suggestedSangriaCents: 0 };

  const hourly = rows(
    `SELECT CAST(CASE WHEN typeof(created_at)='text' THEN strftime('%H',created_at,'localtime') WHEN created_at<100000000000 THEN strftime('%H',created_at,'unixepoch','localtime') ELSE strftime('%H',created_at/1000,'unixepoch','localtime') END AS INTEGER) AS hour,
            COUNT(*) AS n, COALESCE(SUM(total_amount),0) AS total
       FROM sales WHERE cash_register_id=? AND status='completed' GROUP BY hour ORDER BY hour`, [registerId])
    .map((r) => ({ hour: Number(r.hour), sales: Number(r.n), totalCents: Number(r.total) }));

  return {
    register: {
      id: reg.id, enterpriseId: reg.enterprise_id, terminalId: reg.terminal_id, terminal,
      userId: reg.user_id, operator: operator?.username || null,
      openedBy, closedBy, closedByUserId: reg.closed_by_user_id ?? null,
      status: reg.status, timezone: reg.timezone || "America/Sao_Paulo",
      openedAt: isoOrNull(reg.opened_at),
      closedAt: isoOrNull(reg.closed_at),
      openingCents: Number(reg.opening_amount || 0),
      openingBreakdown,
      closingCents: reg.closing_amount === null ? null : Number(reg.closing_amount),
      expectedCents: reg.expected_amount === null || reg.expected_amount === undefined
        ? expectedCashCents : Number(reg.expected_amount),
      differenceCents: reg.difference === null ? null : Number(reg.difference),
      countedBreakdown,
      denominationBreakdown: countedDenominations,
      zSequence: reg.z_sequence ?? null, notes: reg.notes ?? null,
    },
    sales: {
      count: Number(salesAgg.n), grossCents: Number(salesAgg.gross),
      discountCents: Number(salesAgg.discount), totalCents: Number(salesAgg.total),
      averageTicketCents: Number(salesAgg.n) ? Math.round(Number(salesAgg.total) / Number(salesAgg.n)) : 0,
      cancelledCount: Number(cancelledAgg.n), cancelledCents: Number(cancelledAgg.total),
    },
    byMethod: [...byMethodMap.values()].filter((e) => e.count || e.reversedCents || e.receivedCents),
    openingBreakdown, countedBreakdown, denominationBreakdown: countedDenominations,
    openedBy, closedBy,
    movements,
    sangrias: movements.filter((m) => m.kind === "sangria"),
    suprimentos: movements.filter((m) => m.kind === "suprimento"),
    movementsByType,
    expectedCashCents,
    drawerAlert,
    hourly,
    generatedAt: new Date().toISOString(),
  };
}

function audit(enterpriseId: number, registerId: number | null, userId: number, action: string, details: any) {
  try {
  localSqlite.run(
    "INSERT INTO cashier_audit (enterprise_id, cash_register_id, user_id, action, details, created_at) VALUES (?,?,?,?,?,?)",
    [enterpriseId, registerId, userId, action, JSON.stringify(details ?? {}), now()]);
  mirrorCashierRow("cashier_audit", lastId());
  } catch (err) { console.warn("[CASHIER] auditoria falhou (operação mantida):", err); }
}

function getRegisterForEnterprise(enterpriseId: number, id: number) {
  const reg = one("SELECT * FROM cash_register WHERE id=? AND enterprise_id=?", [id, enterpriseId]);
  if (!reg) throw notFound("Caixa não encontrado para esta empresa.");
  return reg;
}
function requireOpenRegister(enterpriseId: number, id: number) {
  const reg = getRegisterForEnterprise(enterpriseId, id);
  if (reg.status !== "open" || reg.closed_at) throw conflict("Caixa não está aberto.", "REGISTER_NOT_OPEN");
  return reg;
}
const businessTypeOf = (enterpriseId: number) =>
  String(one("SELECT business_type FROM enterprises WHERE id=?", [enterpriseId])?.business_type || "outro");

/** Lança no financeiro (transactions) com rastreio de origem. Retorna o id. */
function insertFinancial(args: {
  enterpriseId: number; registerId: number | null; txType: string; category: string;
  description: string; amountCents: number; sourceType: string; sourceId: number;
  method?: string | null; affectsResult: 0 | 1;
}): number {
  localSqlite.run(
    `INSERT INTO transactions (business_type, type, category, description, amount, created_at,
       enterprise_id, cash_register_id, source_type, source_id, method, affects_result)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    [businessTypeOf(args.enterpriseId), args.txType, args.category, args.description,
     args.amountCents, now(), args.enterpriseId, args.registerId, args.sourceType,
     args.sourceId, args.method ?? null, args.affectsResult]);
  return lastId();
}

// ── validação de venda contra a configuração (desconto/CPF/estoque/métodos) ──
export interface SaleValidationInput {
  enterpriseId: number; terminalId?: number | null; user: any;
  sale: any; items: any[]; payments: any[];
}
/**
 * Usada pelo POST /api/sales legado (patch) e pela rota de pré-validação.
 * Retorna os valores normalizados p/ gravar: bruto, desconto, taxas por
 * pagamento. Lança HttpError 400/403 com code estável quando viola a config.
 * Estoque: replica a resolução de ID virtual do storage.createSale
 * (lote = 500000+batch.id; inventário legado = 10000+inventory.id).
 */
export function validateSaleAgainstConfig(input: SaleValidationInput) {
  ensureCashierSchema();
  const { enterpriseId, user, sale, items, payments } = input;
  const config = getCashierConfig(enterpriseId, input.terminalId);
  const totalCents = centsInt(sale?.totalAmount, "totalAmount", { min: 1 });
  const itemsGross = items.reduce((s, i) => s + Number(i.totalPrice || 0), 0);
  const itemDiscount = items.reduce((s, i) => s + Number(i.discountAmount || 0), 0);
  const discountRaw = sale?.discountAmount ?? sale?.discount?.amountCents;
  const discountCents = discountRaw === undefined
    ? itemsGross - totalCents
    : centsInt(discountRaw, "discountAmount");
  if (discountCents < 0 || itemsGross - discountCents !== totalCents) {
    throw bad("Bruto dos itens menos desconto deve igualar o total da venda.", "DISCOUNT_MISMATCH");
  }
  if (itemDiscount > 0 && !config.discount.allowItemDiscount) {
    throw bad("Desconto por item desativado nas configurações do caixa.", "ITEM_DISCOUNT_DISABLED");
  }
  if (itemDiscount > discountCents) throw bad("Desconto por item maior que o desconto total.", "DISCOUNT_MISMATCH");

  // Desconto controlado
  const discountBps = itemsGross > 0 ? Math.round((discountCents * 10000) / itemsGross) : 0;
  const admin = isAdmin(user);
  const maxBps = admin ? config.discount.adminMaxBps : config.discount.operatorMaxBps;
  if (discountBps > maxBps) {
    if (!admin && can({ user } as Request, config, "discount_above_limit")) { /* papel autorizado */ }
    else throw new HttpError(403,
      `Desconto de ${(discountBps / 100).toFixed(2)}% acima do limite de ${(maxBps / 100).toFixed(2)}% para este operador. Requer aprovação de administrador.`,
      "DISCOUNT_ABOVE_LIMIT");
  }
  if (!admin && config.discount.operatorMaxCents > 0 && discountCents > config.discount.operatorMaxCents) {
    throw new HttpError(403, "Desconto acima do teto absoluto do operador. Requer aprovação de administrador.", "DISCOUNT_ABOVE_LIMIT");
  }
  if (discountBps > (config.discount.requireReasonAboveBps || 0) && discountCents > 0 &&
      !String(sale?.discountReason || sale?.discount?.reason || "").trim()) {
    throw bad("Informe o motivo do desconto.", "DISCOUNT_REASON_REQUIRED");
  }

  // Cliente / CPF-CNPJ obrigatórios
  const taxId = String(sale?.customerTaxId || "").replace(/\D/g, "");
  const taxIdRequired = config.requireCustomerTaxId === "always" ||
    (config.requireCustomerTaxId === "above_amount" && totalCents >= config.requireCustomerTaxIdAboveCents);
  if (taxIdRequired && !taxId) throw bad("CPF/CNPJ do cliente é obrigatório nesta venda.", "CUSTOMER_TAX_ID_REQUIRED");
  if (taxId && !validCpfCnpj(taxId)) throw bad("CPF/CNPJ inválido.", "CUSTOMER_TAX_ID_INVALID");
  if (config.requireCustomer && !String(sale?.customerName || "").trim() && !taxId) {
    throw bad("Cliente identificado é obrigatório nesta venda.", "CUSTOMER_REQUIRED");
  }

  // Métodos, taxas, parcelas, autorização
  const normalizedPayments = payments.map((p, idx) => {
    const method = methodOf(config, String(p.method));
    if (!method || !method.enabled) {
      throw bad(`Método de pagamento não habilitado: ${p.method}.`, "PAYMENT_METHOD_DISABLED");
    }
    const amount = centsInt(p.amount, `payments[${idx}].amount`, { min: 1 });
    const installments = Math.max(1, Number(p.installments || 1));
    if (!Number.isSafeInteger(installments) || installments > method.maxInstallments) {
      throw bad(`Parcelas acima do máximo (${method.maxInstallments}) para ${method.label}.`, "INSTALLMENTS_ABOVE_MAX");
    }
    if (method.requiresAuthorizationCode && !String(p.authorizationCode || p.nsu || "").trim()) {
      throw bad(`Código de autorização/NSU obrigatório para ${method.label}.`, "AUTHORIZATION_CODE_REQUIRED");
    }
    const feeCents = paymentFeeCents(method, amount);
    const tenderedRaw = p.tenderedAmount ?? p.tenderedCents;
    const tendered = tenderedRaw === undefined || tenderedRaw === null ? null : centsInt(tenderedRaw, "tenderedAmount");
    if (tendered !== null && tendered < amount) throw bad("Valor recebido menor que o pagamento.", "TENDERED_BELOW_AMOUNT");
    const { amountCents: _amountCents, tenderedCents: _tenderedCents, authCode, pixStatus: _pixStatus, creditCustomerName: _ccn, id: _draftId, ...rest } = p;
    return { ...rest, amount, installments: p.cardKind === "debit" ? 1 : installments,
             feeAmount: feeCents, netAmount: amount - feeCents,
             authorizationCode: p.authorizationCode ?? authCode ?? null,
             brand: p.brand ?? null, nsu: p.nsu ?? null,
             cardKind: p.cardKind ?? null, pixTxid: p.pixTxid ?? null,
             creditCustomerId: p.creditCustomerId ?? null,
             tenderedAmount: tendered, changeAmount: tendered === null ? 0 : tendered - amount };
  });

  // Venda sem estoque
  const stockShortages: Array<{ itemId: number; available: number; requested: number }> = [];
  for (const item of items) {
    const itemId = Number(item.itemId), qty = Number(item.quantity);
    if (String(item.itemType).toLowerCase() === "product" && itemId >= 500000) {
      const batch = one("SELECT quantity FROM batches WHERE id=?", [itemId - 500000]);
      if (batch && Number(batch.quantity) < qty) stockShortages.push({ itemId, available: Number(batch.quantity), requested: qty });
    } else if (itemId >= 10000 && itemId < 500000) {
      const inv = one("SELECT quantity FROM inventory WHERE id=?", [itemId - 10000]);
      if (inv && Number(inv.quantity) < qty) stockShortages.push({ itemId, available: Number(inv.quantity), requested: qty });
    }
  }
  if (stockShortages.length) {
    if (!config.allowSaleWithoutStock) {
      throw conflict(`Estoque insuficiente para ${stockShortages.length} item(ns) e venda sem estoque está desativada.`, "INSUFFICIENT_STOCK");
    }
    if (config.saleWithoutStockRequiresApproval && !admin) {
      throw new HttpError(403, "Venda sem estoque requer aprovação de administrador.", "SALE_WITHOUT_STOCK_APPROVAL");
    }
  }

  return { config, grossCents: itemsGross, discountCents, discountBps,
           payments: normalizedPayments, stockShortages,
           feesCents: normalizedPayments.reduce((s, p) => s + p.feeAmount, 0) };
}

// ── rotas ────────────────────────────────────────────────────────────────────
export function registerCashierRoutes(app: Express): void {
  ensureCashierSchema();
  void ensureCashierPgSchema();
  startCashierMirrorScheduler();

  const handle = (fn: (req: Request, res: Response) => any) => async (req: Request, res: Response) => {
    // Mutação crítica: segura a resposta até o write-through Neon commitar.
    // mirrorCashierRow/platform_state enfileiram em durability; sem commit, 503.
    if (!["GET","HEAD","OPTIONS"].includes(req.method)) {
      const origJson = res.json.bind(res);
      let sent = false;
      (res as any).json = (body: any) => {
        if (sent) return res; sent = true;
        flushDurableRows()
          .then(() => origJson(body))
          .catch((e: any) => { console.error("[DURABILITY]", req.method, req.path, e?.message || e);
            res.status(503); origJson({ message: "Gravação durável não confirmada; confira o estado antes de repetir.", code: "DURABILITY_NOT_CONFIRMED" }); });
        return res;
      };
    }
    try { await fn(req, res); }
    catch (err: any) {
      if (err instanceof HttpError) return res.status(err.status).json({ message: err.message, code: err.code });
      console.error("[CASHIER]", req.method, req.path, err);
      return res.status(500).json({ message: "Erro interno do caixa.", code: "CASHIER_INTERNAL" });
    }
  };

  // Configurações ------------------------------------------------------------
  app.get("/api/cashier/settings", handle((req, res) => {
    requireAuth(req);
    const terminalId = req.query.terminalId ? Number(req.query.terminalId) : null;
    const stored = one("SELECT * FROM cashier_settings WHERE enterprise_id=? AND terminal_id IS NULL", [eid(req)]);
    res.json({ config: getCashierConfig(eid(req), terminalId), defaults: DEFAULT_CASHIER_CONFIG,
               updatedAt: stored ? new Date(Number(stored.updated_at)).toISOString() : null });
  }));
  app.put("/api/cashier/settings", handle((req, res) => {
    const user = requireAuth(req);
    const config = getCashierConfig(eid(req));
    requireCan(req, config, "settings");
    const terminalId = req.body?.terminalId ? Number(req.body.terminalId) : null;
    if (terminalId && !one("SELECT id FROM cashier_terminals WHERE id=? AND enterprise_id=?", [terminalId, eid(req)])) {
      throw notFound("Terminal não encontrado para esta empresa.");
    }
    const merged = deepMerge(structuredClone(DEFAULT_CASHIER_CONFIG), req.body?.config ?? req.body);
    // validações mínimas que protegem o fechamento
    if (!Array.isArray(merged.paymentMethods) || !merged.paymentMethods.some((m: any) => m.enabled && m.drawer)) {
      throw bad("É preciso ao menos um método habilitado que entre na gaveta (dinheiro).");
    }
    const codes = merged.paymentMethods.map((m: any) => String(m.code));
    if (new Set(codes).size !== codes.length) throw bad("Códigos de método duplicados.");
    const existing = terminalId
      ? one("SELECT id FROM cashier_settings WHERE enterprise_id=? AND terminal_id=?", [eid(req), terminalId])
      : one("SELECT id FROM cashier_settings WHERE enterprise_id=? AND terminal_id IS NULL", [eid(req)]);
    const id = tx(() => {
      if (existing) {
        localSqlite.run("UPDATE cashier_settings SET config=?, updated_by_user_id=?, updated_at=? WHERE id=?",
          [JSON.stringify(merged), user.id, now(), existing.id]);
        return existing.id;
      }
      localSqlite.run(
        "INSERT INTO cashier_settings (enterprise_id, terminal_id, config, updated_by_user_id, created_at, updated_at) VALUES (?,?,?,?,?,?)",
        [eid(req), terminalId, JSON.stringify(merged), user.id, now(), now()]);
      return lastId();
    });
    mirrorCashierRow("cashier_settings", id);
    audit(eid(req), null, user.id, "settings_updated", { terminalId });
    res.json({ config: getCashierConfig(eid(req), terminalId) });
  }));

  // Terminais (múltiplos caixas físicos) ------------------------------------
  app.get("/api/cashier/terminals", handle((req, res) => {
    requireAuth(req);
    const list = rows("SELECT * FROM cashier_terminals WHERE enterprise_id=? ORDER BY code", [eid(req)])
      .map((t) => ({ ...t, peripherals: parseJson(t.peripherals, null),
        openRegister: one("SELECT id, user_id, opened_at FROM cash_register WHERE enterprise_id=? AND terminal_id=? AND status='open' AND closed_at IS NULL",
          [eid(req), t.id]) }));
    res.json(list);
  }));
  app.post("/api/cashier/terminals", handle((req, res) => {
    const user = requireAuth(req);
    requireCan(req, getCashierConfig(eid(req)), "terminals");
    const code = String(req.body?.code || "").trim().toUpperCase();
    const name = String(req.body?.name || "").trim();
    if (!code || !name) throw bad("Código e nome do terminal são obrigatórios.");
    const id = tx(() => {
      localSqlite.run(
        "INSERT INTO cashier_terminals (enterprise_id, code, name, peripherals, is_active, created_at, updated_at) VALUES (?,?,?,?,1,?,?)",
        [eid(req), code, name, req.body?.peripherals ? JSON.stringify(req.body.peripherals) : null, now(), now()]);
      return lastId();
    });
    mirrorCashierRow("cashier_terminals", id);
    audit(eid(req), null, user.id, "terminal_created", { code });
    res.status(201).json(one("SELECT * FROM cashier_terminals WHERE id=?", [id]));
  }));
  app.patch("/api/cashier/terminals/:id", handle((req, res) => {
    requireAuth(req);
    requireCan(req, getCashierConfig(eid(req)), "terminals");
    const t = one("SELECT * FROM cashier_terminals WHERE id=? AND enterprise_id=?", [Number(req.params.id), eid(req)]);
    if (!t) throw notFound("Terminal não encontrado para esta empresa.");
    tx(() => localSqlite.run(
      "UPDATE cashier_terminals SET name=?, peripherals=?, is_active=?, updated_at=? WHERE id=?",
      [String(req.body?.name ?? t.name),
       req.body?.peripherals === undefined ? t.peripherals : JSON.stringify(req.body.peripherals),
       req.body?.isActive === undefined ? t.is_active : (req.body.isActive ? 1 : 0), now(), t.id]));
    mirrorCashierRow("cashier_terminals", t.id);
    res.json(one("SELECT * FROM cashier_terminals WHERE id=?", [t.id]));
  }));

  // Abertura / caixas abertos -------------------------------------------------
  app.get("/api/cashier/registers/open", handle((req, res) => {
    requireAuth(req);
    const list = rows(
      `SELECT r.*, u.username AS operator, t.code AS terminal_code
         FROM cash_register r LEFT JOIN users u ON u.id=r.user_id
         LEFT JOIN cashier_terminals t ON t.id=r.terminal_id
        WHERE r.enterprise_id=? AND r.status='open' AND r.closed_at IS NULL ORDER BY r.opened_at`, [eid(req)]);
    res.json(list.map((r) => ({ ...r, expectedCashCents: registerExpectedCash(r.id, getCashierConfig(eid(req), r.terminal_id)) })));
  }));
  app.post("/api/cashier/registers/open", handle((req, res) => {
    const user = requireAuth(req);
    const terminalId = req.body?.terminalId ? Number(req.body.terminalId) : null;
    const config = getCashierConfig(eid(req), terminalId);
    requireCan(req, config, "open");
    // Contagem por denominação: valida soma = abertura; sem valor informado,
    // a abertura é a soma da contagem.
    const openingBreakdownInput = denominationInputOf(req.body);
    const openingRaw = req.body?.openingAmountCents ?? req.body?.openingAmount;
    const openingBreakdown = parseDenominationBreakdown(
      openingBreakdownInput,
      openingRaw === undefined || openingRaw === null ? null : centsInt(openingRaw, "openingAmountCents"),
      "openingBreakdown");
    const openingCents = openingRaw === undefined || openingRaw === null
      ? denominationBreakdownTotalCents(openingBreakdown)
      : centsInt(openingRaw, "openingAmountCents");
    if (terminalId) {
      const t = one("SELECT * FROM cashier_terminals WHERE id=? AND enterprise_id=? AND is_active=1", [terminalId, eid(req)]);
      if (!t) throw notFound("Terminal ativo não encontrado para esta empresa.");
    }
    const openCount = scalar("SELECT COUNT(*) FROM cash_register WHERE enterprise_id=? AND status='open' AND closed_at IS NULL", [eid(req)]);
    if (!config.multipleRegisters.enabled && openCount > 0) throw conflict("Múltiplos caixas desativados e já há um caixa aberto.", "MULTIPLE_REGISTERS_DISABLED");
    if (config.multipleRegisters.maxOpenRegisters > 0 && openCount >= config.multipleRegisters.maxOpenRegisters) {
      throw conflict("Limite de caixas abertos da empresa atingido.", "MAX_OPEN_REGISTERS");
    }
    if (config.multipleRegisters.oneOpenPerUser &&
        one("SELECT id FROM cash_register WHERE enterprise_id=? AND user_id=? AND status='open' AND closed_at IS NULL", [eid(req), user.id])) {
      throw conflict("Você já tem um caixa aberto.", "REGISTER_ALREADY_OPEN");
    }
    if (terminalId && config.multipleRegisters.oneOpenPerTerminal &&
        one("SELECT id FROM cash_register WHERE enterprise_id=? AND terminal_id=? AND status='open' AND closed_at IS NULL", [eid(req), terminalId])) {
      throw conflict("Este terminal já tem um caixa aberto.", "TERMINAL_ALREADY_OPEN");
    }
    const id = tx(() => {
      localSqlite.run(
        `INSERT INTO cash_register (user_id, enterprise_id, terminal_id, opened_at, opening_amount, opening_breakdown, status, timezone, notes)
         VALUES (?,?,?,?,?,?,'open',?,?)`,
        [user.id, eid(req), terminalId, now(), openingCents,
         openingBreakdown ? JSON.stringify(openingBreakdown) : null,
         String(req.body?.timeZone || "America/Sao_Paulo"), req.body?.notes ?? null]);
      return lastId();
    });
    queueDurableRow("cash_register", id);
    audit(eid(req), id, user.id, "register_opened", { openingCents, terminalId, openingBreakdown });
    res.status(201).json(buildShiftSummary(eid(req), id).register);
  }));

  // Resumo do turno / X / Z / relatório ---------------------------------------
  const summaryFor = (req: Request, registerId: number) => {
    const summary = buildShiftSummary(eid(req), registerId);
    const config = getCashierConfig(eid(req), summary.register.terminalId);
    // Fechamento cego: quem não pode ver o esperado recebe o resumo sem ele.
    if (config.blindClose && summary.register.status === "open" && !can(req, config, "view_expected")) {
      return { ...summary, expectedCashCents: null, drawerAlert: { active: false },
               register: { ...summary.register, expectedCents: null },
               byMethod: summary.byMethod.map((m: any) => ({ ...m, expectedCents: null })) };
    }
    return summary;
  };
  app.get("/api/cashier/registers/:id/summary", handle((req, res) => {
    requireAuth(req);
    res.json(summaryFor(req, Number(req.params.id)));
  }));
  app.post("/api/cashier/registers/:id/summary-x", handle((req, res) => {
    const user = requireAuth(req);
    const reg = requireOpenRegister(eid(req), Number(req.params.id));
    const config = getCashierConfig(eid(req), reg.terminal_id);
    requireCan(req, config, "summary_x");
    const payload = summaryFor(req, reg.id);
    const sequence = scalar(
      "SELECT COALESCE(MAX(sequence),0)+1 FROM cashier_summaries WHERE enterprise_id=? AND terminal_id IS ? AND type='X'",
      [eid(req), reg.terminal_id]);
    const id = tx(() => {
      localSqlite.run(
        "INSERT INTO cashier_summaries (enterprise_id, cash_register_id, terminal_id, user_id, type, sequence, payload, created_at) VALUES (?,?,?,?,'X',?,?,?)",
        [eid(req), reg.id, reg.terminal_id, user.id, sequence, JSON.stringify(payload), now()]);
      return lastId();
    });
    mirrorCashierRow("cashier_summaries", id);
    audit(eid(req), reg.id, user.id, "summary_x", { sequence });
    res.status(201).json({ id, type: "X", sequence, autoPrint: config.peripherals.printer.autoPrintX, payload });
  }));
  app.get("/api/cashier/registers/:id/summaries", handle((req, res) => {
    requireAuth(req);
    getRegisterForEnterprise(eid(req), Number(req.params.id));
    res.json(rows("SELECT id, type, sequence, user_id, created_at FROM cashier_summaries WHERE enterprise_id=? AND cash_register_id=? ORDER BY created_at",
      [eid(req), Number(req.params.id)]));
  }));
  app.get("/api/cashier/summaries/:id", handle((req, res) => {
    requireAuth(req);
    const s = one("SELECT * FROM cashier_summaries WHERE id=? AND enterprise_id=?", [Number(req.params.id), eid(req)]);
    if (!s) throw notFound("Resumo não encontrado para esta empresa.");
    res.json({ ...s, payload: parseJson(s.payload, null) }); // reimpressão = reler o snapshot imutável
  }));

  // Movimentações de gaveta ----------------------------------------------------
  app.get("/api/cashier/registers/:id/movements", handle((req, res) => {
    requireAuth(req);
    getRegisterForEnterprise(eid(req), Number(req.params.id));
    res.json(rows(
      `SELECT m.*, u.username AS operator FROM cashier_movements m
         LEFT JOIN users u ON u.id=m.user_id
        WHERE m.enterprise_id=? AND m.cash_register_id=? ORDER BY m.created_at, m.id`,
      [eid(req), Number(req.params.id)]));
  }));
  app.post("/api/cashier/registers/:id/movements", handle((req, res) => {
    const user = requireAuth(req);
    const reg = requireOpenRegister(eid(req), Number(req.params.id));
    const config = getCashierConfig(eid(req), reg.terminal_id);
    requireCan(req, config, "movement");
    const type = String(req.body?.type || "");
    if (!(MOVEMENT_TYPES as readonly string[]).includes(type) || type === "estorno_venda") {
      throw bad("Tipo de movimentação inválido (estorno de venda usa a rota de estorno).", "MOVEMENT_TYPE_INVALID");
    }
    const amountCents = centsInt(req.body?.amountCents, "amountCents", { min: 1 });
    const reason = String(req.body?.reason || "").trim();
    if (config.requireMovementReason && !reason) throw bad("Motivo da movimentação é obrigatório.", "MOVEMENT_REASON_REQUIRED");
    if (type === "vale" && !String(req.body?.employeeName || "").trim()) throw bad("Vale exige o nome do funcionário.", "VALE_EMPLOYEE_REQUIRED");
    if (type === "despesa" && !String(req.body?.category || "").trim()) throw bad("Despesa exige categoria.", "EXPENSE_CATEGORY_REQUIRED");

    const idem = String(req.get("idempotency-key") || req.body?.idempotencyKey || "") || null;
    if (idem) {
      const dup = one("SELECT * FROM cashier_movements WHERE enterprise_id=? AND idempotency_key=?", [eid(req), idem]);
      if (dup) return res.json({ movement: dup, idempotentReplay: true });
    }
    // Limites de sangria / gaveta
    if (type === "sangria") {
      if (config.sangria.maxPerOperationCents > 0 && amountCents > config.sangria.maxPerOperationCents) {
        throw conflict("Sangria acima do limite por operação.", "SANGRIA_LIMIT");
      }
      const todayTotal = scalar(
        "SELECT COALESCE(SUM(amount_cents),0) FROM cashier_movements WHERE cash_register_id=? AND type='sangria' AND status='active' AND reversal_of_id IS NULL",
        [reg.id]);
      if (config.sangria.maxPerDayCents > 0 && todayTotal + amountCents > config.sangria.maxPerDayCents) {
        throw conflict("Sangria acima do limite do turno.", "SANGRIA_DAILY_LIMIT");
      }
      if (config.sangria.approvalAboveCents > 0 && amountCents > config.sangria.approvalAboveCents && !isAdmin(user)) {
        throw new HttpError(403, "Sangria neste valor requer aprovação de administrador.", "SANGRIA_APPROVAL");
      }
    }
    const sign = type === "ajuste"
      ? (Number(req.body?.drawerSign) === -1 ? -1 : 1)
      : movementDrawerSign(type);
    if (type === "ajuste" && !isAdmin(user)) throw forbidden("Ajuste de gaveta é exclusivo de administrador.");
    const expectedBefore = registerExpectedCash(reg.id, config);
    if (sign === -1 && amountCents > expectedBefore) {
      throw conflict("Valor maior que o esperado em gaveta.", "MOVEMENT_ABOVE_DRAWER");
    }
    if (type === "sangria" && config.sangria.keepInDrawerCents > 0 &&
        expectedBefore - amountCents < config.sangria.keepInDrawerCents && !isAdmin(user)) {
      throw conflict("Sangria deixaria a gaveta abaixo do fundo mínimo configurado.", "SANGRIA_KEEP_MINIMUM");
    }
    const fin = movementFinancial(type);
    const labels: Record<string, string> = { sangria: "Sangria", suprimento: "Suprimento", despesa: "Despesa",
      vale: "Vale", deposito: "Depósito bancário", ajuste: "Ajuste de gaveta" };
    const movementId = tx(() => {
      localSqlite.run(
        `INSERT INTO cashier_movements (enterprise_id, cash_register_id, terminal_id, user_id, type,
           amount_cents, drawer_sign, reason, category, employee_name, document_ref,
           authorized_by_user_id, idempotency_key, status, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'active',?)`,
        [eid(req), reg.id, reg.terminal_id, user.id, type, amountCents, sign, reason || null,
         req.body?.category ?? fin.category, req.body?.employeeName ?? null,
         req.body?.documentRef ?? null, isAdmin(user) ? user.id : null, idem, now()]);
      const id = lastId();
      const txId = insertFinancial({
        enterpriseId: eid(req), registerId: reg.id, txType: sign === 1 && type === "ajuste" ? "income" : fin.txType,
        category: type === "despesa" ? String(req.body.category) : fin.category,
        description: `${labels[type]} — Caixa #${reg.id}${reason ? `: ${reason}` : ""}` +
          (type === "vale" ? ` (${req.body.employeeName})` : ""),
        amountCents, sourceType: "cashier_movement", sourceId: id, method: "cash",
        affectsResult: fin.affectsResult,
      });
      localSqlite.run("UPDATE cashier_movements SET transaction_id=? WHERE id=?", [txId, id]);
      return id;
    });
    mirrorCashierRow("cashier_movements", movementId);
    audit(eid(req), reg.id, user.id, `movement_${type}`, { movementId, amountCents });
    const summary = buildShiftSummary(eid(req), reg.id);
    res.status(201).json({
      movement: one("SELECT * FROM cashier_movements WHERE id=?", [movementId]),
      expectedCashCents: summary.expectedCashCents, drawerAlert: summary.drawerAlert,
      drawerKick: config.peripherals.drawer.enabled && config.peripherals.drawer.kickOnMovement,
    });
  }));
  app.post("/api/cashier/movements/:id/reverse", handle((req, res) => {
    const user = requireAuth(req);
    const original = one("SELECT * FROM cashier_movements WHERE id=? AND enterprise_id=?",
      [Number(req.params.id), eid(req)]);
    if (!original) throw notFound("Movimentação não encontrada para esta empresa.");
    const config = getCashierConfig(eid(req), original.terminal_id);
    requireCan(req, config, "movement_reverse");
    if (original.reversal_of_id) throw conflict("Uma reversão não pode ser revertida.", "MOVEMENT_IS_REVERSAL");
    if (one("SELECT id FROM cashier_movements WHERE reversal_of_id=?", [original.id])) {
      throw conflict("Movimentação já revertida.", "MOVEMENT_ALREADY_REVERSED");
    }
    const reg = requireOpenRegister(eid(req), original.cash_register_id);
    const fin = movementFinancial(original.type);
    // Reversão = nova movimentação com sinal invertido (original fica ativa e
    // as duas se anulam no esperado); financeiro recebe o lançamento inverso.
    const reversalId = tx(() => {
      localSqlite.run(
        `INSERT INTO cashier_movements (enterprise_id, cash_register_id, terminal_id, user_id, type,
           amount_cents, drawer_sign, reason, category, employee_name, reversal_of_id,
           authorized_by_user_id, status, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?, 'active',?)`,
        [eid(req), reg.id, reg.terminal_id, user.id, original.type, original.amount_cents,
         -Number(original.drawer_sign), `Reversão da movimentação #${original.id}: ${String(req.body?.reason || "")}`.trim(),
         original.category, original.employee_name, original.id, user.id, now()]);
      const id = lastId();
      const txId = insertFinancial({
        enterpriseId: eid(req), registerId: reg.id,
        txType: fin.txType === "income" ? "expense" : "income", category: fin.category,
        description: `ESTORNO movimentação #${original.id} (${original.type}) — Caixa #${reg.id}`,
        amountCents: Number(original.amount_cents), sourceType: "cashier_movement_reversal",
        sourceId: id, method: "cash", affectsResult: fin.affectsResult,
      });
      localSqlite.run("UPDATE cashier_movements SET transaction_id=? WHERE id=?", [txId, id]);
      return id;
    });
    mirrorCashierRow("cashier_movements", reversalId);
    audit(eid(req), reg.id, user.id, "movement_reversed", { originalId: original.id, reversalId });
    res.status(201).json({ movement: one("SELECT * FROM cashier_movements WHERE id=?", [reversalId]),
      expectedCashCents: registerExpectedCash(reg.id, config) });
  }));

  // Fechamento (Z) --------------------------------------------------------------
  app.post("/api/cashier/registers/:id/close", handle((req, res) => {
    const user = requireAuth(req);
    const reg = requireOpenRegister(eid(req), Number(req.params.id));
    const config = getCashierConfig(eid(req), reg.terminal_id);
    requireCan(req, config, "close");
    if (reg.user_id !== user.id && !isAdmin(user)) throw forbidden("Só o operador do caixa ou um administrador pode fechá-lo.");
    const suspended = scalar("SELECT COUNT(*) FROM suspended_sales WHERE cash_register_id=? AND status='suspended'", [reg.id]);
    if (suspended > 0 && req.body?.force !== true) {
      throw conflict(`Há ${suspended} venda(s) suspensa(s) neste caixa. Retome/descarte ou feche com force=true.`, "SUSPENDED_SALES_OPEN");
    }
    const summary = buildShiftSummary(eid(req), reg.id);
    // Conferência por método: countedBreakdown = { cash: centavos, pix: ... }
    // Contagem física por denominação: denominationBreakdown/countBreakdown
    // (ou countedBreakdown.denominations / countedBreakdown como lista).
    const counted: Record<string, any> = {};
    if (req.body?.countedBreakdown && typeof req.body.countedBreakdown === "object" &&
        !Array.isArray(req.body.countedBreakdown)) {
      for (const [k, v] of Object.entries(req.body.countedBreakdown)) {
        if (k === "denominations") continue;
        counted[k] = centsInt(v, `countedBreakdown.${k}`);
      }
    }
    const denominationInput = denominationInputOf(req.body);
    const denominationsPre = parseDenominationBreakdown(denominationInput, null, "denominationBreakdown");
    const closingCents = req.body?.closingAmountCents !== undefined
      ? centsInt(req.body.closingAmountCents, "closingAmountCents")
      : counted.cash !== undefined ? counted.cash
      : denominationsPre ? denominationBreakdownTotalCents(denominationsPre)
      : (() => { throw bad("Informe closingAmountCents, countedBreakdown.cash ou denominationBreakdown."); })();
    const denominations = parseDenominationBreakdown(denominationInput, closingCents, "denominationBreakdown");
    counted.cash = closingCents;
    counted.denominations = denominations;
    const expectedCents = summary.expectedCashCents;
    const differenceCents = closingCents - expectedCents;
    const byMethodCounted = summary.byMethod.map((m: any) => ({
      ...m, countedCents: counted[m.code] ?? null,
      differenceCents: counted[m.code] === undefined ? null : counted[m.code] - m.expectedCents,
    }));
    const zSequence = scalar(
      "SELECT COALESCE(MAX(sequence),0)+1 FROM cashier_summaries WHERE enterprise_id=? AND terminal_id IS ? AND type='Z'",
      [eid(req), reg.terminal_id]);
    const closedBy = operatorRef(user.id) || { id: user.id, name: user.username ?? null };
    const payload = { ...summary, byMethod: byMethodCounted,
      countedBreakdown: counted, denominationBreakdown: denominations, closedBy,
      register: { ...summary.register, status: "closed", closedAt: new Date().toISOString(),
                  closingCents, expectedCents,
                  differenceCents, countedBreakdown: counted,
                  denominationBreakdown: denominations, closedBy, closedByUserId: user.id },
      closing: { countedCents: closingCents, expectedCents, differenceCents, countedBreakdown: counted,
                 denominationBreakdown: denominations,
                 closedBy, closedByUserId: user.id, notes: req.body?.notes ?? null, zSequence } };
    const summaryId = tx(() => {
      localSqlite.run(
        `UPDATE cash_register SET status='closed', closed_at=?, closing_amount=?, expected_amount=?,
           difference=?, counted_breakdown=?, closed_by_user_id=?, z_sequence=?, notes=COALESCE(?, notes) WHERE id=? AND status='open'`,
        [now(), closingCents, expectedCents, differenceCents, JSON.stringify(counted), user.id, zSequence,
         req.body?.notes ?? null, reg.id]);
      if (scalar("SELECT changes()") !== 1) throw conflict("Caixa já fechado.", "REGISTER_ALREADY_CLOSED");
      localSqlite.run(
        "INSERT INTO cashier_summaries (enterprise_id, cash_register_id, terminal_id, user_id, type, sequence, payload, created_at) VALUES (?,?,?,?,'Z',?,?,?)",
        [eid(req), reg.id, reg.terminal_id, user.id, zSequence, JSON.stringify(payload), now()]);
      return lastId();
    });
    mirrorCashierRow("cashier_summaries", summaryId);
    queueDurableRow("cash_register", reg.id);
    audit(eid(req), reg.id, user.id, "register_closed_z",
      { zSequence, closingCents, expectedCents, differenceCents, denominations });
    // Fechamento NÃO lança receita no financeiro: o dinheiro já entrou pelas
    // vendas/movimentações (mesma regra do closeCashRegister legado).
    res.json({ summaryId, type: "Z", sequence: zSequence,
      autoPrint: config.peripherals.printer.autoPrintZ,
      drawerKick: config.peripherals.drawer.enabled && config.peripherals.drawer.kickOnOpenClose,
      payload });
  }));

  // Abertura de gaveta (comando p/ o cliente/periférico + auditoria) ----------
  app.post("/api/cashier/registers/:id/open-drawer", handle((req, res) => {
    const user = requireAuth(req);
    const reg = requireOpenRegister(eid(req), Number(req.params.id));
    const config = getCashierConfig(eid(req), reg.terminal_id);
    requireCan(req, config, "drawer_open");
    audit(eid(req), reg.id, user.id, "drawer_opened", { reason: req.body?.reason ?? null });
    res.json({ ok: true, drawerKick: config.peripherals.drawer.enabled, peripherals: config.peripherals });
  }));

  // Venda suspensa / retomar ----------------------------------------------------
  app.post("/api/cashier/suspended-sales", handle((req, res) => {
    const user = requireAuth(req);
    const config = getCashierConfig(eid(req), req.body?.terminalId ?? null);
    requireCan(req, config, "suspended");
    const payload = req.body?.payload;
    if (!payload || !Array.isArray(payload.items) || payload.items.length === 0) {
      throw bad("Venda suspensa exige payload com itens.");
    }
    const totalCents = payload.items.reduce((s: number, i: any) => s + Number(i.totalPrice || 0), 0)
      - Number(payload.discountAmount || 0);
    const id = tx(() => {
      localSqlite.run(
        `INSERT INTO suspended_sales (enterprise_id, terminal_id, cash_register_id, user_id, label,
           customer_name, customer_tax_id, payload, total_cents, status, expires_at, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,'suspended',?,?,?)`,
        [eid(req), req.body?.terminalId ?? null, req.body?.cashRegisterId ?? null, user.id,
         req.body?.label ?? payload.customerName ?? null, payload.customerName ?? null,
         payload.customerTaxId ?? null, JSON.stringify(payload), totalCents,
         req.body?.expiresAt ? new Date(req.body.expiresAt).getTime() : null, now(), now()]);
      return lastId();
    });
    mirrorCashierRow("suspended_sales", id);
    audit(eid(req), req.body?.cashRegisterId ?? null, user.id, "sale_suspended", { suspendedId: id, totalCents });
    res.status(201).json({ id, totalCents, status: "suspended" });
  }));
  app.get("/api/cashier/suspended-sales", handle((req, res) => {
    requireAuth(req);
    const status = String(req.query.status || "suspended");
    res.json(rows(
      `SELECT s.id, s.terminal_id, s.cash_register_id, s.user_id, u.username AS operator, s.label,
              s.customer_name, s.total_cents, s.status, s.expires_at, s.created_at
         FROM suspended_sales s LEFT JOIN users u ON u.id=s.user_id
        WHERE s.enterprise_id=? AND s.status=? ORDER BY s.created_at DESC`, [eid(req), status]));
  }));
  app.post("/api/cashier/suspended-sales/:id/resume", handle((req, res) => {
    const user = requireAuth(req);
    const s = one("SELECT * FROM suspended_sales WHERE id=? AND enterprise_id=?", [Number(req.params.id), eid(req)]);
    if (!s) throw notFound("Venda suspensa não encontrada para esta empresa.");
    if (s.status !== "suspended") throw conflict(`Venda suspensa está '${s.status}', não pode ser retomada.`, "SUSPENDED_NOT_RESUMABLE");
    if (s.expires_at && Number(s.expires_at) < now()) throw conflict("Venda suspensa expirada.", "SUSPENDED_EXPIRED");
    tx(() => localSqlite.run(
      "UPDATE suspended_sales SET status='resumed', resumed_by_user_id=?, resumed_at=?, updated_at=? WHERE id=? AND status='suspended'",
      [user.id, now(), now(), s.id]));
    mirrorCashierRow("suspended_sales", s.id);
    audit(eid(req), s.cash_register_id, user.id, "sale_resumed", { suspendedId: s.id });
    // O front recarrega o carrinho com o payload e finaliza pelo POST /api/sales;
    // depois chama /complete com o saleId. Estoque NÃO é reservado ao suspender.
    res.json({ id: s.id, payload: parseJson(s.payload, {}), totalCents: s.total_cents });
  }));
  app.post("/api/cashier/suspended-sales/:id/complete", handle((req, res) => {
    const user = requireAuth(req);
    const s = one("SELECT * FROM suspended_sales WHERE id=? AND enterprise_id=?", [Number(req.params.id), eid(req)]);
    if (!s) throw notFound("Venda suspensa não encontrada para esta empresa.");
    const saleId = centsInt(req.body?.saleId, "saleId", { min: 1 });
    if (!one(`SELECT s.id FROM sales s LEFT JOIN users u ON u.id=s.user_id
               WHERE s.id=? AND COALESCE(s.enterprise_id, u.enterprise_id)=?`, [saleId, eid(req)])) {
      throw notFound("Venda não encontrada para esta empresa.");
    }
    tx(() => localSqlite.run(
      "UPDATE suspended_sales SET status='completed', completed_sale_id=?, updated_at=? WHERE id=?",
      [saleId, now(), s.id]));
    mirrorCashierRow("suspended_sales", s.id);
    audit(eid(req), s.cash_register_id, user.id, "suspended_completed", { suspendedId: s.id, saleId });
    res.json({ ok: true, id: s.id, completedSaleId: saleId });
  }));
  app.delete("/api/cashier/suspended-sales/:id", handle((req, res) => {
    const user = requireAuth(req);
    const s = one("SELECT * FROM suspended_sales WHERE id=? AND enterprise_id=?", [Number(req.params.id), eid(req)]);
    if (!s) throw notFound("Venda suspensa não encontrada para esta empresa.");
    if (s.user_id !== user.id && !isAdmin(user)) throw forbidden("Só quem suspendeu ou um administrador pode descartar.");
    tx(() => localSqlite.run("UPDATE suspended_sales SET status='discarded', updated_at=? WHERE id=?", [now(), s.id]));
    mirrorCashierRow("suspended_sales", s.id);
    audit(eid(req), s.cash_register_id, user.id, "suspended_discarded", { suspendedId: s.id });
    res.json({ ok: true, id: s.id, status: "discarded" });
  }));

  // Pré-validação de venda (front chama antes de finalizar) --------------------
  app.post("/api/cashier/sales/validate", handle((req, res) => {
    const user = requireAuth(req);
    const { sale, items, payments, terminalId } = req.body || {};
    if (!sale || !Array.isArray(items) || !items.length || !Array.isArray(payments) || !payments.length) {
      throw bad("Informe sale, items e payments.");
    }
    const v = validateSaleAgainstConfig({ enterpriseId: eid(req), terminalId, user, sale, items, payments });
    res.json({ ok: true, grossCents: v.grossCents, discountCents: v.discountCents,
      discountBps: v.discountBps, feesCents: v.feesCents, payments: v.payments,
      stockShortages: v.stockShortages,
      drawerKick: v.config.peripherals.drawer.enabled && v.config.peripherals.drawer.kickOnCashSale &&
        v.payments.some((p: any) => methodOf(v.config, p.method)?.drawer) });
  }));

  // Estorno por método (parcial ou total) ---------------------------------------
  app.get("/api/cashier/sales/:id/reversals", handle((req, res) => {
    requireAuth(req);
    const sale = one("SELECT id FROM sales WHERE id=? AND enterprise_id=?", [Number(req.params.id), eid(req)]);
    if (!sale) throw notFound("Venda não encontrada para esta empresa.");
    res.json(rows("SELECT * FROM sale_reversals WHERE enterprise_id=? AND sale_id=? ORDER BY created_at",
      [eid(req), sale.id]));
  }));
  app.post("/api/cashier/sales/:id/reverse", handle((req, res) => {
    const user = requireAuth(req);
    const config = getCashierConfig(eid(req));
    requireCan(req, config, "sale_reverse");
    const sale = one(`SELECT s.* FROM sales s LEFT JOIN users u ON u.id=s.user_id
                       WHERE s.id=? AND COALESCE(s.enterprise_id, u.enterprise_id)=?`,
      [Number(req.params.id), eid(req)]);
    if (!sale) throw notFound("Venda não encontrada para esta empresa.");
    if (sale.status === "cancelled") throw conflict("Venda já cancelada/estornada.", "SALE_ALREADY_CANCELLED");
    const reason = String(req.body?.reason || "").trim();
    if (!reason) throw bad("Motivo do estorno é obrigatório.", "REVERSAL_REASON_REQUIRED");
    // body: { payments: [{method, amountCents}], cashRegisterId?, returnStock? }
    // Sem payments = estorno total de todos os métodos.
    const salePayments = rows("SELECT * FROM payments WHERE sale_id=?", [sale.id]);
    const already = rows("SELECT method, COALESCE(SUM(amount_cents),0) AS amount FROM sale_reversals WHERE sale_id=? GROUP BY method", [sale.id]);
    const alreadyByMethod = new Map(already.map((r) => [r.method, Number(r.amount)]));
    const requested: Array<{ method: string; amountCents: number }> = Array.isArray(req.body?.payments) && req.body.payments.length
      ? req.body.payments.map((p: any) => ({ method: String(p.method), amountCents: centsInt(p.amountCents, "amountCents", { min: 1 }) }))
      : salePayments.map((p) => ({ method: p.method, amountCents: Number(p.amount) - (alreadyByMethod.get(p.method) || 0) }))
          .filter((p) => p.amountCents > 0);
    if (!requested.length) throw conflict("Nada a estornar nesta venda.", "NOTHING_TO_REVERSE");
    for (const r of requested) {
      const paid = salePayments.filter((p) => p.method === r.method).reduce((s, p) => s + Number(p.amount), 0);
      if (!paid) throw bad(`Método ${r.method} não existe nesta venda.`, "REVERSAL_METHOD_NOT_FOUND");
      if (r.amountCents > paid - (alreadyByMethod.get(r.method) || 0)) {
        throw conflict(`Estorno de ${r.method} maior que o saldo estornável.`, "REVERSAL_ABOVE_PAID");
      }
    }
    const totalReversedAfter = [...alreadyByMethod.values()].reduce((s, v) => s + v, 0)
      + requested.reduce((s, r) => s + r.amountCents, 0);
    const isFullReversal = totalReversedAfter >= Number(sale.total_amount);
    // Gaveta: estorno em dinheiro sai do caixa aberto informado (ou do caixa
    // da venda, se ainda aberto; se fechado, exige um caixa aberto da empresa).
    const drawerRequested = requested.filter((r) => methodOf(config, r.method)?.drawer);
    let drawerRegister: any = null;
    if (drawerRequested.length) {
      const wantedId = req.body?.cashRegisterId ? Number(req.body.cashRegisterId) : sale.cash_register_id;
      const candidate = wantedId ? one("SELECT * FROM cash_register WHERE id=? AND enterprise_id=?", [wantedId, eid(req)]) : null;
      if (candidate && candidate.status === "open" && !candidate.closed_at) drawerRegister = candidate;
      else if (req.body?.cashRegisterId) throw conflict("Caixa informado para o estorno em dinheiro não está aberto.", "REGISTER_NOT_OPEN");
      else throw conflict("Estorno em dinheiro exige cashRegisterId de um caixa aberto (o caixa da venda já fechou).", "REVERSAL_REGISTER_REQUIRED");
      const drawerTotal = drawerRequested.reduce((s, r) => s + r.amountCents, 0);
      if (drawerTotal > registerExpectedCash(drawerRegister.id, config)) {
        throw conflict("Gaveta sem saldo suficiente para o estorno em dinheiro.", "MOVEMENT_ABOVE_DRAWER");
      }
    }
    const idem = String(req.get("idempotency-key") || req.body?.idempotencyKey || "") || null;
    if (idem && one("SELECT id FROM sale_reversals WHERE enterprise_id=? AND idempotency_key=?", [eid(req), idem])) {
      return res.json({ idempotentReplay: true,
        reversals: rows("SELECT * FROM sale_reversals WHERE enterprise_id=? AND idempotency_key=?", [eid(req), idem]) });
    }
    // Crédito interno já pago bloqueia, igual ao cancelSale legado.
    const credit = one("SELECT id, paid_cents FROM credit_internal_purchases WHERE sale_id=?", [sale.id]);
    const reversingCredit = requested.some((r) => r.method === "credit_internal");
    if (credit && reversingCredit && Number(credit.paid_cents) > 0) {
      throw conflict("Crédito Interno já pago: estorne o recebimento antes de estornar a venda.", "CREDIT_ALREADY_PAID");
    }

    const reversalIds = tx(() => {
      const ids: number[] = [];
      for (const r of requested) {
        const method = methodOf(config, r.method);
        const feeReversed = paymentFeeCents(method, r.amountCents);
        const registerIdForMethod = method?.drawer ? drawerRegister.id : sale.cash_register_id;
        localSqlite.run(
          `INSERT INTO sale_reversals (enterprise_id, sale_id, cash_register_id, user_id, method,
             amount_cents, fee_reversed_cents, reason, idempotency_key, created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?)`,
          [eid(req), sale.id, registerIdForMethod, user.id, r.method, r.amountCents,
           feeReversed, reason, ids.length === 0 ? idem : null, now()]);
        const reversalId = lastId();
        let movementId: number | null = null;
        if (method?.drawer) {
          localSqlite.run(
            `INSERT INTO cashier_movements (enterprise_id, cash_register_id, terminal_id, user_id, type,
               amount_cents, drawer_sign, reason, category, sale_id, authorized_by_user_id, status, created_at)
             VALUES (?,?,?,?,'estorno_venda',?,-1,?,'vendas',?,?,'active',?)`,
            [eid(req), drawerRegister.id, drawerRegister.terminal_id, user.id, r.amountCents,
             `Estorno venda #${sale.id}: ${reason}`, sale.id, user.id, now()]);
          movementId = lastId();
        }
        const txId = insertFinancial({
          enterpriseId: eid(req), registerId: registerIdForMethod, txType: "expense",
          category: r.method === "credit_internal" ? "contas_a_receber" : "vendas",
          description: `ESTORNO: Venda PDV #${sale.id} — ${method?.label || r.method}`,
          amountCents: r.amountCents, sourceType: "sale_reversal", sourceId: reversalId,
          method: r.method, affectsResult: 1,
        });
        localSqlite.run("UPDATE sale_reversals SET movement_id=?, transaction_id=? WHERE id=?",
          [movementId, txId, reversalId]);
        if (movementId) localSqlite.run("UPDATE cashier_movements SET transaction_id=? WHERE id=?", [txId, movementId]);
        ids.push(reversalId);
      }
      if (credit && reversingCredit) {
        localSqlite.run("UPDATE credit_internal_purchases SET status='cancelled' WHERE id=?", [credit.id]);
      }
      if (isFullReversal) {
        localSqlite.run("UPDATE sales SET status='cancelled', fiscal_status='cancelled' WHERE id=?", [sale.id]);
        try { localSqlite.run("UPDATE nfce SET status='cancelled', motivo=? WHERE sale_id=?",
          [`Venda PDV #${sale.id} estornada`, sale.id]); } catch { /* nfce pode não existir */ }
        if (req.body?.returnStock !== false) returnStockForSale(sale, user.id);
      }
      return ids;
    });
    for (const id of reversalIds) mirrorCashierRow("sale_reversals", id);
    audit(eid(req), drawerRegister?.id ?? sale.cash_register_id, user.id, "sale_reversed",
      { saleId: sale.id, requested, isFullReversal });
    res.status(201).json({ saleId: sale.id, fullReversal: isFullReversal,
      reversals: rows(`SELECT * FROM sale_reversals WHERE id IN (${reversalIds.map(() => "?").join(",")})`, reversalIds) });
  }));

  // Relatórios de turno / período ----------------------------------------------
  app.get("/api/cashier/registers/:id/report", handle((req, res) => {
    requireAuth(req);
    const config = getCashierConfig(eid(req));
    requireCan(req, config, "reports");
    const summary = summaryFor(req, Number(req.params.id));
    const movements = detailedMovements(Number(req.params.id));
    if (String(req.query.format) === "text") {
      const widthRaw = req.query.width ?? req.query.columns ?? req.query.paperWidth;
      const width = widthRaw === undefined ? undefined : Number(widthRaw);
      if (width !== undefined && ![32, 40, 48].includes(width)) {
        throw bad("width deve ser 32, 40 ou 48 colunas.", "REPORT_WIDTH_INVALID");
      }
      const kind = String(req.query.kind || "") || undefined;
      res.type("text/plain; charset=utf-8")
        .send(renderShiftReportText(summary, movements, { width, kind }));
      return;
    }
    res.json({ ...summary, movements });
  }));
  app.get("/api/cashier/reports/shifts", handle((req, res) => {
    requireAuth(req);
    requireCan(req, getCashierConfig(eid(req)), "reports");
    const from = req.query.from ? new Date(String(req.query.from)).getTime() : 0;
    const to = req.query.to ? new Date(String(req.query.to)).getTime() : now();
    const filters: string[] = ["r.enterprise_id=?", "r.opened_at>=?", "r.opened_at<=?"];
    const params: any[] = [eid(req), from, to];
    if (req.query.terminalId) { filters.push("r.terminal_id=?"); params.push(Number(req.query.terminalId)); }
    if (req.query.userId) { filters.push("r.user_id=?"); params.push(Number(req.query.userId)); }
    const registers = rows(
      `SELECT r.id FROM cash_register r WHERE ${filters.join(" AND ")} ORDER BY r.opened_at`, params);
    const shifts = registers.map((r) => buildShiftSummary(eid(req), r.id));
    const totals = shifts.reduce((acc: any, s: any) => ({
      salesCount: acc.salesCount + s.sales.count, grossCents: acc.grossCents + s.sales.grossCents,
      discountCents: acc.discountCents + s.sales.discountCents, totalCents: acc.totalCents + s.sales.totalCents,
      cancelledCents: acc.cancelledCents + s.sales.cancelledCents,
      differenceCents: acc.differenceCents + (s.register.differenceCents || 0),
      feesCents: acc.feesCents + s.byMethod.reduce((x: number, m: any) => x + m.feeCents, 0),
      reversedCents: acc.reversedCents + s.byMethod.reduce((x: number, m: any) => x + m.reversedCents, 0),
    }), { salesCount: 0, grossCents: 0, discountCents: 0, totalCents: 0, cancelledCents: 0,
          differenceCents: 0, feesCents: 0, reversedCents: 0 });
    res.json({ from: new Date(from).toISOString(), to: new Date(to).toISOString(), totals, shifts });
  }));


  // ── Contrato do frontend (API-CONTRACT.md) ────────────────────────────────
  // O front entregue fala /api/platform-state, /api/cash-register/drawer/*,
  // /api/cash-register/shift-report*, /api/cash-register/suspended-sales e
  // /api/payments/pix/*; o módulo acima fala /api/cashier/*. Este bloco é o
  // adaptador entre os dois contratos sobre as MESMAS tabelas/regras — sem
  // ele, sangria/X/Z/suspensa do PDV chamariam rotas inexistentes (404).
  const requireSessionUser = (req: Request): any => {
    if (!req.isAuthenticated?.() || !req.user) throw new HttpError(401, "Não autenticado.");
    return req.user as any;
  };
  const openRegisterForUser = (req: Request) => {
    const user = requireAuth(req);
    const reg = one(
      "SELECT * FROM cash_register WHERE user_id=? AND status='open' AND closed_at IS NULL ORDER BY opened_at DESC LIMIT 1",
      [user.id]);
    if (!reg) throw conflict("Nenhum caixa aberto para este operador.", "REGISTER_NOT_OPEN");
    if (reg.enterprise_id === null || reg.enterprise_id === undefined) {
      tx(() => localSqlite.run("UPDATE cash_register SET enterprise_id=? WHERE id=?", [eid(req), reg.id]));
      reg.enterprise_id = eid(req);
    } else if (Number(reg.enterprise_id) !== eid(req)) {
      throw conflict("Caixa aberto pertence a outra empresa.", "REGISTER_ENTERPRISE_MISMATCH");
    }
    return reg;
  };
  const toDrawerMovement = (m: any) => ({
    id: m.id, kind: m.type, amountCents: Number(m.amount_cents || 0),
    reason: m.reason || "", userId: m.user_id,
    createdAt: new Date(Number(m.created_at)).toISOString(),
  });
  const toShiftReport = (summary: any, kind: "x" | "z", counted?: number | null) => {
    const byMethod: Record<string, number> = { cash: 0, card: 0, pix: 0, credit_internal: 0 };
    for (const m of summary.byMethod || []) {
      const key = String(m.code).startsWith("card") ? "card" : String(m.code);
      if (key in byMethod) byMethod[key] += Number(m.receivedCents || 0) - Number(m.reversedCents || 0);
    }
    const countedDrawerCents = counted ?? summary.register.closingCents ?? null;
    const movements = summary.movements || detailedMovements(summary.register.id);
    return {
      kind, registerId: summary.register.id,
      openedAt: summary.register.openedAt, closedAt: summary.register.closedAt,
      openedBy: summary.register.openedBy ?? summary.openedBy ?? null,
      closedBy: summary.register.closedBy ?? summary.closedBy ?? null,
      operatorName: summary.register.openedBy?.name ?? summary.openedBy?.name ?? null,
      openedByName: summary.register.openedBy?.name ?? summary.openedBy?.name ?? null,
      closedByName: summary.register.closedBy?.name ?? summary.closedBy?.name ?? null,
      openingAmountCents: summary.register.openingCents,
      openingBreakdown: summary.register.openingBreakdown ?? summary.openingBreakdown ?? null,
      countedBreakdown: summary.register.denominationBreakdown ??
        summary.denominationBreakdown ?? summary.register.countedBreakdown?.denominations ??
        summary.countedBreakdown?.denominations ?? null,
      denominationBreakdown: summary.register.denominationBreakdown ??
        summary.denominationBreakdown ?? null,
      salesCount: summary.sales.count, grossCents: summary.sales.grossCents,
      discountCents: summary.sales.discountCents, netCents: summary.sales.totalCents,
      byMethod,
      sangriaCents: Number(summary.movementsByType?.sangria?.amountCents || 0),
      suprimentoCents: Number(summary.movementsByType?.suprimento?.amountCents || 0),
      movements,
      sangrias: movements.filter((m: any) => m.kind === "sangria"),
      suprimentos: movements.filter((m: any) => m.kind === "suprimento"),
      movementsByType: summary.movementsByType,
      expectedDrawerCents: summary.expectedCashCents,
      countedDrawerCents,
      differenceCents: countedDrawerCents === null ? null : countedDrawerCents - summary.expectedCashCents,
      cancelledCount: summary.sales.cancelledCount,
      generatedAt: new Date().toISOString(),
    };
  };

  // Estado da plataforma: servidor é a fonte da verdade, chave (empresa,usuário)
  // da sessão. Empresa ausente usa 0 (envelope devolve enterpriseId null) para
  // o provider não travar contas ainda sem estabelecimento.
  const platformEnvelope = (enterpriseId: number, userId: number, row: any) => ({
    state: parseJson(row.state_json, null), revision: Number(row.revision),
    updatedAt: new Date(Number(row.updated_at)).toISOString(),
    enterpriseId: enterpriseId || null, userId,
  });
  const defaultPlatformState = () => {
    const t = new Date().toISOString();
    return { version: 1, screen: { route: "/app", cashierTab: "venda" }, filters: {},
      cashier: { registerId: null, cart: [], discount: null, payments: [],
        customer: { name: "", taxId: "", email: "" }, showFiscalFields: false,
        searchTerm: "", searchTicket: "", categoryId: null, activeSuspendedId: null },
      settings: { cashier: { viewMode: "cards", maxDiscountPercent: 5,
        requireDiscountReason: true, requireDrawerReason: true, maxInstallments: 12,
        minInstallmentCents: 500, printReceiptOnSale: true, openDrawerOnCashSale: true,
        closeToleranceCents: 300, confirmBeforeClearCart: true } },
      sectionUpdatedAt: { screen: t, filters: t, cashier: t, settings: t } };
  };
  app.get("/api/platform-state", handle((req, res) => {
    const user = requireSessionUser(req);
    const enterpriseId = eid(req);
    let row = one("SELECT * FROM platform_state WHERE enterprise_id=? AND user_id=?", [enterpriseId, user.id]);
    if (!row) {
      tx(() => localSqlite.run(
        "INSERT INTO platform_state (enterprise_id, user_id, state_json, revision, updated_at) VALUES (?,?,?,?,?)",
        [enterpriseId, user.id, JSON.stringify(defaultPlatformState()), 1, now()]));
      queueDurableRow("platform_state", `${enterpriseId}:${user.id}`);
      row = one("SELECT * FROM platform_state WHERE enterprise_id=? AND user_id=?", [enterpriseId, user.id]);
    }
    res.json(platformEnvelope(enterpriseId, user.id, row));
  }));
  app.put("/api/platform-state", handle((req, res) => {
    const user = requireSessionUser(req);
    const enterpriseId = eid(req);
    const state = req.body?.state;
    if (!state || typeof state !== "object" || state.version !== 1) {
      throw bad("Estado inválido: esperado objeto PlatformState version 1.", "PLATFORM_STATE_INVALID");
    }
    const serialized = JSON.stringify(state);
    if (serialized.length > 256 * 1024) throw bad("Estado maior que 256 KB.", "PLATFORM_STATE_TOO_LARGE");
    if (Array.isArray(state.cashier?.cart) && state.cashier.cart.length > 500) {
      throw bad("Carrinho maior que 500 linhas.", "PLATFORM_STATE_CART_TOO_LARGE");
    }
    if (Array.isArray(state.cashier?.payments) && state.cashier.payments.length > 20) {
      throw bad("Mais de 20 pagamentos em composição.", "PLATFORM_STATE_PAYMENTS_TOO_LARGE");
    }
    if (/"(cardNumber|card_number|cvv|securityCode)"/i.test(serialized)) {
      throw bad("Dados de cartão não podem ser salvos no estado.", "PLATFORM_STATE_CARD_DATA");
    }
    const ifMatch = Number(String(req.get("if-match") || "").replace(/"/g, ""));
    const row = one("SELECT * FROM platform_state WHERE enterprise_id=? AND user_id=?", [enterpriseId, user.id]);
    if (!row) {
      if (Number.isSafeInteger(ifMatch) && ifMatch > 0) {
        // Cliente achava que existia estado, mas a linha sumiu: devolve 409
        // com defaults p/ o merge do cliente decidir, nunca sobrescreve calado.
        return res.status(409).json(platformEnvelope(enterpriseId, user.id,
          { state_json: JSON.stringify(defaultPlatformState()), revision: 1, updated_at: now() }));
      }
      tx(() => localSqlite.run(
        "INSERT INTO platform_state (enterprise_id, user_id, state_json, revision, updated_at) VALUES (?,?,?,?,?)",
        [enterpriseId, user.id, serialized, 1, now()]));
      queueDurableRow("platform_state", `${enterpriseId}:${user.id}`);
      return res.json(platformEnvelope(enterpriseId, user.id,
        one("SELECT * FROM platform_state WHERE enterprise_id=? AND user_id=?", [enterpriseId, user.id])));
    }
    if (!Number.isSafeInteger(ifMatch) || ifMatch !== Number(row.revision)) {
      return res.status(409).json(platformEnvelope(enterpriseId, user.id, row));
    }
    tx(() => localSqlite.run(
      "UPDATE platform_state SET state_json=?, revision=revision+1, updated_at=? WHERE enterprise_id=? AND user_id=? AND revision=?",
      [serialized, now(), enterpriseId, user.id, ifMatch]));
    queueDurableRow("platform_state", `${enterpriseId}:${user.id}`);
    res.json(platformEnvelope(enterpriseId, user.id,
      one("SELECT * FROM platform_state WHERE enterprise_id=? AND user_id=?", [enterpriseId, user.id])));
  }));

  // Gaveta (aliases do contrato do front sobre cashier_movements)
  app.post("/api/cash-register/drawer/open", handle((req, res) => {
    const user = requireAuth(req);
    const reg = openRegisterForUser(req);
    const config = getCashierConfig(eid(req), reg.terminal_id);
    requireCan(req, config, "drawer_open");
    const reason = String(req.body?.reason || "").trim();
    if (config.requireMovementReason && !reason) throw bad("Motivo da abertura de gaveta é obrigatório.", "MOVEMENT_REASON_REQUIRED");
    const idem = String(req.get("idempotency-key") || "") || null;
    if (idem) {
      const dup = one("SELECT * FROM cashier_movements WHERE enterprise_id=? AND idempotency_key=?", [eid(req), idem]);
      if (dup) return res.json({ ok: true, movement: toDrawerMovement(dup), drawerKick: config.peripherals.drawer.enabled });
    }
    const id = tx(() => {
      localSqlite.run(
        `INSERT INTO cashier_movements (enterprise_id, cash_register_id, terminal_id, user_id, type,
           amount_cents, drawer_sign, reason, idempotency_key, status, created_at)
         VALUES (?,?,?,?, 'abertura_manual', 0, 0, ?, ?, 'active', ?)`,
        [eid(req), reg.id, reg.terminal_id, user.id, reason || null, idem, now()]);
      return lastId();
    });
    mirrorCashierRow("cashier_movements", id);
    audit(eid(req), reg.id, user.id, "drawer_opened", { reason: reason || null, movementId: id });
    res.status(201).json({ ok: true,
      movement: toDrawerMovement(one("SELECT * FROM cashier_movements WHERE id=?", [id])),
      drawerKick: config.peripherals.drawer.enabled });
  }));
  app.get("/api/cash-register/drawer/movements", handle((req, res) => {
    requireAuth(req);
    const reg = openRegisterForUser(req);
    res.json(rows(
      "SELECT * FROM cashier_movements WHERE enterprise_id=? AND cash_register_id=? ORDER BY created_at, id",
      [eid(req), reg.id]).map(toDrawerMovement));
  }));
  app.post("/api/cash-register/drawer/movements", handle((req, res) => {
    const user = requireAuth(req);
    const reg = openRegisterForUser(req);
    const config = getCashierConfig(eid(req), reg.terminal_id);
    requireCan(req, config, "movement");
    const kind = String(req.body?.kind || "");
    if (kind !== "sangria" && kind !== "suprimento") {
      throw bad("kind deve ser sangria ou suprimento.", "MOVEMENT_TYPE_INVALID");
    }
    const amountCents = centsInt(req.body?.amountCents, "amountCents", { min: 1 });
    const reason = String(req.body?.reason || "").trim();
    if (config.requireMovementReason && !reason) throw bad("Motivo da movimentação é obrigatório.", "MOVEMENT_REASON_REQUIRED");
    const idem = String(req.get("idempotency-key") || "") || null;
    if (idem) {
      const dup = one("SELECT * FROM cashier_movements WHERE enterprise_id=? AND idempotency_key=?", [eid(req), idem]);
      if (dup) return res.json(toDrawerMovement(dup));
    }
    const sign = movementDrawerSign(kind);
    const expectedBefore = registerExpectedCash(reg.id, config);
    if (kind === "sangria") {
      if (amountCents > expectedBefore) {
        throw new HttpError(422, "Sangria maior que o esperado na gaveta.", "MOVEMENT_ABOVE_DRAWER");
      }
      if (config.sangria.maxPerOperationCents > 0 && amountCents > config.sangria.maxPerOperationCents) {
        throw conflict("Sangria acima do limite por operação.", "SANGRIA_LIMIT");
      }
      const todayTotal = scalar(
        "SELECT COALESCE(SUM(amount_cents),0) FROM cashier_movements WHERE cash_register_id=? AND type='sangria' AND status='active' AND reversal_of_id IS NULL",
        [reg.id]);
      if (config.sangria.maxPerDayCents > 0 && todayTotal + amountCents > config.sangria.maxPerDayCents) {
        throw conflict("Sangria acima do limite do turno.", "SANGRIA_DAILY_LIMIT");
      }
      if (config.sangria.approvalAboveCents > 0 && amountCents > config.sangria.approvalAboveCents && !isAdmin(user)) {
        throw new HttpError(403, "Sangria neste valor requer aprovação de administrador.", "SANGRIA_APPROVAL");
      }
      if (config.sangria.keepInDrawerCents > 0 &&
          expectedBefore - amountCents < config.sangria.keepInDrawerCents && !isAdmin(user)) {
        throw conflict("Sangria deixaria a gaveta abaixo do fundo mínimo configurado.", "SANGRIA_KEEP_MINIMUM");
      }
    }
    const fin = movementFinancial(kind);
    const movementId = tx(() => {
      localSqlite.run(
        `INSERT INTO cashier_movements (enterprise_id, cash_register_id, terminal_id, user_id, type,
           amount_cents, drawer_sign, reason, category, authorized_by_user_id, idempotency_key, status, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,'active',?)`,
        [eid(req), reg.id, reg.terminal_id, user.id, kind, amountCents, sign, reason || null,
         fin.category, isAdmin(user) ? user.id : null, idem, now()]);
      const id = lastId();
      const txId = insertFinancial({
        enterpriseId: eid(req), registerId: reg.id, txType: fin.txType, category: fin.category,
        description: `${kind === "sangria" ? "Sangria" : "Suprimento"} — Caixa #${reg.id}${reason ? `: ${reason}` : ""}`,
        amountCents, sourceType: "cashier_movement", sourceId: id, method: "cash",
        affectsResult: fin.affectsResult,
      });
      localSqlite.run("UPDATE cashier_movements SET transaction_id=? WHERE id=?", [txId, id]);
      return id;
    });
    mirrorCashierRow("cashier_movements", movementId);
    audit(eid(req), reg.id, user.id, `movement_${kind}`, { movementId, amountCents });
    res.status(201).json(toDrawerMovement(one("SELECT * FROM cashier_movements WHERE id=?", [movementId])));
  }));

  // Leitura X / Redução Z no formato ShiftReport do front
  app.get("/api/cash-register/shift-report", handle((req, res) => {
    requireAuth(req);
    const reg = openRegisterForUser(req);
    res.json(toShiftReport(summaryFor(req, reg.id), "x"));
  }));
  app.post("/api/cash-register/shift-report/z", handle((req, res) => {
    const user = requireAuth(req);
    const idem = String(req.get("idempotency-key") || "") || null;
    if (idem) {
      const dup = one(
        "SELECT * FROM cashier_summaries WHERE enterprise_id=? AND type='Z' AND idempotency_key=?",
        [eid(req), idem]);
      if (dup) {
        const payload = parseJson(dup.payload, {});
        return res.json(payload.frontendReport || toShiftReport(payload, "z", payload.closing?.countedCents));
      }
    }
    const reg = openRegisterForUser(req);
    const config = getCashierConfig(eid(req), reg.terminal_id);
    requireCan(req, config, "close");
    if (reg.user_id !== user.id && !isAdmin(user)) throw forbidden("Só o operador do caixa ou um administrador pode fechá-lo.");
    const suspended = scalar("SELECT COUNT(*) FROM suspended_sales WHERE cash_register_id=? AND status='suspended'", [reg.id]);
    if (suspended > 0 && req.body?.force !== true) {
      throw conflict(`Há ${suspended} venda(s) suspensa(s) neste caixa. Retome/descarte antes da Redução Z.`, "SUSPENDED_SALES_OPEN");
    }
    const denominationInput = denominationInputOf(req.body);
    const denominationsPre = parseDenominationBreakdown(denominationInput, null, "denominationBreakdown");
    const countedRaw = req.body?.countedDrawerCents ?? req.body?.closingAmountCents ??
      (req.body?.countedBreakdown && !Array.isArray(req.body.countedBreakdown)
        ? req.body.countedBreakdown.cash : undefined);
    const counted = countedRaw === undefined || countedRaw === null
      ? (denominationsPre ? denominationBreakdownTotalCents(denominationsPre)
         : centsInt(countedRaw, "countedDrawerCents"))
      : centsInt(countedRaw, "countedDrawerCents");
    const denominations = parseDenominationBreakdown(denominationInput, counted, "denominationBreakdown");
    const countedBreakdown = { cash: counted, denominations };
    const closedBy = operatorRef(user.id) || { id: user.id, name: user.username ?? null };
    const summary = buildShiftSummary(eid(req), reg.id);
    const expectedCents = summary.expectedCashCents;
    const differenceCents = counted - expectedCents;
    const zSequence = scalar(
      "SELECT COALESCE(MAX(sequence),0)+1 FROM cashier_summaries WHERE enterprise_id=? AND terminal_id IS ? AND type='Z'",
      [eid(req), reg.terminal_id]);
    const frontendReport = { ...toShiftReport(summary, "z", counted),
      closedAt: new Date().toISOString(), closedBy,
      countedBreakdown, denominationBreakdown: denominations };
    const payload = { ...summary, frontendReport,
      countedBreakdown, denominationBreakdown: denominations, closedBy,
      register: { ...summary.register, status: "closed", closedAt: frontendReport.closedAt,
                  closingCents: counted,
                  expectedCents, differenceCents, countedBreakdown,
                  denominationBreakdown: denominations, closedBy, closedByUserId: user.id },
      closing: { countedCents: counted, expectedCents, differenceCents,
        countedBreakdown, denominationBreakdown: denominations,
        closedBy, closedByUserId: user.id, notes: req.body?.notes ?? null, zSequence } };
    const summaryId = tx(() => {
      localSqlite.run(
        `UPDATE cash_register SET status='closed', closed_at=?, closing_amount=?, expected_amount=?,
           difference=?, counted_breakdown=?, closed_by_user_id=?, z_sequence=? WHERE id=? AND status='open'`,
        [now(), counted, expectedCents, differenceCents, JSON.stringify(countedBreakdown), user.id, zSequence, reg.id]);
      if (scalar("SELECT changes()") !== 1) throw conflict("Caixa já fechado.", "REGISTER_ALREADY_CLOSED");
      localSqlite.run(
        "INSERT INTO cashier_summaries (enterprise_id, cash_register_id, terminal_id, user_id, type, sequence, payload, idempotency_key, created_at) VALUES (?,?,?,?,'Z',?,?,?,?)",
        [eid(req), reg.id, reg.terminal_id, user.id, zSequence, JSON.stringify(payload), idem, now()]);
      return lastId();
    });
    mirrorCashierRow("cashier_summaries", summaryId);
    queueDurableRow("cash_register", reg.id);
    audit(eid(req), reg.id, user.id, "register_closed_z",
      { zSequence, counted, expectedCents, differenceCents, denominations });
    res.json(frontendReport);
  }));

  // Vendas suspensas no formato do front (draft = CashierDraft). O payload
  // gravado também leva items derivados p/ a rota /api/cashier continuar legível.
  const toSuspendedSale = (s: any) => {
    const payload = parseJson(s.payload, {});
    const draft = payload.draft || payload;
    const cart = Array.isArray(draft?.cart) ? draft.cart : [];
    return {
      id: s.id, label: s.label || "Venda suspensa",
      registerId: s.cash_register_id ?? null,
      createdAt: new Date(Number(s.created_at)).toISOString(),
      updatedAt: new Date(Number(s.updated_at)).toISOString(),
      itemCount: cart.reduce((sum: number, l: any) => sum + Number(l.quantity || 0), 0),
      subtotalCents: Number(s.total_cents || 0),
      draft,
    };
  };
  app.post("/api/cash-register/suspended-sales", handle((req, res) => {
    const user = requireAuth(req);
    const config = getCashierConfig(eid(req));
    requireCan(req, config, "suspended");
    const draft = req.body?.draft;
    if (!draft || !Array.isArray(draft.cart) || draft.cart.length === 0) {
      throw bad("Venda suspensa exige draft com itens no carrinho.");
    }
    const idem = String(req.get("idempotency-key") || "") || null;
    if (idem) {
      const dup = one("SELECT * FROM suspended_sales WHERE enterprise_id=? AND idempotency_key=?", [eid(req), idem]);
      if (dup) return res.json(toSuspendedSale(dup));
    }
    const subtotalCents = draft.cart.reduce(
      (sum: number, l: any) => sum + Math.round(Number(l.unitPriceCents || 0) * Number(l.quantity || 0)), 0);
    const items = draft.cart.map((l: any) => ({
      itemType: "product", itemId: l.itemId,
      quantity: l.unitType === "kg" ? Math.round(Number(l.quantity) * 1000) : Math.round(Number(l.quantity)),
      unitPrice: l.unitPriceCents,
      totalPrice: Math.round(Number(l.unitPriceCents || 0) * Number(l.quantity || 0)),
      unitType: l.unitType || "unit",
    }));
    const payload = { draft, items, customerName: draft.customer?.name || null,
      customerTaxId: draft.customer?.taxId || null };
    const id = tx(() => {
      localSqlite.run(
        `INSERT INTO suspended_sales (enterprise_id, terminal_id, cash_register_id, user_id, label,
           customer_name, customer_tax_id, payload, total_cents, status, idempotency_key, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,'suspended',?,?,?)`,
        [eid(req), null, draft.registerId ?? null, user.id,
         String(req.body?.label || "Venda suspensa"), draft.customer?.name || null,
         draft.customer?.taxId || null, JSON.stringify(payload), subtotalCents, idem, now(), now()]);
      return lastId();
    });
    mirrorCashierRow("suspended_sales", id);
    audit(eid(req), draft.registerId ?? null, user.id, "sale_suspended", { suspendedId: id, subtotalCents });
    res.status(201).json(toSuspendedSale(one("SELECT * FROM suspended_sales WHERE id=?", [id])));
  }));
  app.get("/api/cash-register/suspended-sales", handle((req, res) => {
    requireAuth(req);
    res.json(rows(
      "SELECT * FROM suspended_sales WHERE enterprise_id=? AND user_id=? AND status='suspended' ORDER BY created_at DESC",
      [eid(req), (req.user as any).id]).map(toSuspendedSale));
  }));
  app.post("/api/cash-register/suspended-sales/:id/resume", handle((req, res) => {
    const user = requireAuth(req);
    const s = one("SELECT * FROM suspended_sales WHERE id=? AND enterprise_id=? AND user_id=?",
      [Number(req.params.id), eid(req), user.id]);
    if (!s) throw notFound("Venda suspensa não encontrada para este usuário/empresa.");
    if (s.status !== "suspended") throw conflict(`Venda suspensa está '${s.status}', não pode ser retomada.`, "SUSPENDED_NOT_RESUMABLE");
    if (s.expires_at && Number(s.expires_at) < now()) throw conflict("Venda suspensa expirada.", "SUSPENDED_EXPIRED");
    tx(() => {
      localSqlite.run(
        "UPDATE suspended_sales SET status='resumed', resumed_by_user_id=?, resumed_at=?, updated_at=? WHERE id=? AND status='suspended'",
        [user.id, now(), now(), s.id]);
      if (scalar("SELECT changes()") !== 1) throw conflict("Venda suspensa já retomada.", "SUSPENDED_NOT_RESUMABLE");
    });
    mirrorCashierRow("suspended_sales", s.id);
    audit(eid(req), s.cash_register_id, user.id, "sale_resumed", { suspendedId: s.id });
    res.json(toSuspendedSale(one("SELECT * FROM suspended_sales WHERE id=?", [s.id])));
  }));
  app.delete("/api/cash-register/suspended-sales/:id", handle((req, res) => {
    const user = requireAuth(req);
    const s = one("SELECT * FROM suspended_sales WHERE id=? AND enterprise_id=?", [Number(req.params.id), eid(req)]);
    if (!s) throw notFound("Venda suspensa não encontrada para esta empresa.");
    if (s.user_id !== user.id && !isAdmin(user)) throw forbidden("Só quem suspendeu ou um administrador pode descartar.");
    tx(() => localSqlite.run(
      "UPDATE suspended_sales SET status='discarded', updated_at=? WHERE id=?", [now(), s.id]));
    mirrorCashierRow("suspended_sales", s.id);
    audit(eid(req), s.cash_register_id, user.id, "suspended_discarded", { suspendedId: s.id });
    res.json({ ok: true });
  }));

  // Pix QR dinâmico: sem PSP configurado neste módulo, 501 explícito (o front
  // mostra o erro e oferece registro manual; nunca finge confirmação).
  app.post("/api/payments/pix/qr", handle((req, res) => {
    requireAuth(req);
    centsInt(req.body?.amountCents, "amountCents", { min: 1 });
    res.status(501).json({ message: "Pix QR dinâmico não configurado para esta empresa. Registre o Pix manualmente após conferir o recebimento.", code: "PIX_PSP_NOT_CONFIGURED" });
  }));
  app.get("/api/payments/pix/:txid/status", handle((req, res) => {
    requireAuth(req);
    res.status(501).json({ message: "Pix QR dinâmico não configurado para esta empresa.", code: "PIX_PSP_NOT_CONFIGURED" });
  }));

  app.get("/api/cashier/mirror/status", handle(async (req, res) => {
    requireAuth(req);
    if (!isAdmin(req.user)) throw forbidden("Restrito a administrador.");
    const flushed = await flushCashierMirror();
    res.json({ pendingOutbox: scalar("SELECT COUNT(*) FROM cashier_mirror_outbox"), flushed });
  }));
}

/** Devolve estoque de uma venda estornada por completo (IDs virtuais do PDV). */
function returnStockForSale(sale: any, userId: number): void {
  const items = rows("SELECT * FROM sale_items WHERE sale_id=?", [sale.id]);
  for (const item of items) {
    const itemId = Number(item.item_id), qty = Number(item.quantity);
    if (String(item.item_type).toLowerCase() === "product" && itemId >= 500000) {
      const batchId = itemId - 500000;
      const batch = one("SELECT * FROM batches WHERE id=?", [batchId]);
      if (!batch) throw conflict(`Lote ${batchId} não encontrado para devolver o estoque.`, "BATCH_NOT_FOUND");
      localSqlite.run("UPDATE batches SET quantity = quantity + ? WHERE id=?", [qty, batchId]);
      try { localSqlite.run(
        "INSERT INTO batch_logs (product_id, batch_id, type, quantity, reason, user_id, created_at) VALUES (?,?, 'cancel', ?, ?, ?, ?)",
        [batch.product_id, batchId, qty, `Estorno Venda #${sale.id}`, userId, now()]); } catch { /* log opcional */ }
    } else if (itemId >= 10000 && itemId < 500000) {
      const invId = itemId - 10000;
      if (one("SELECT id FROM inventory WHERE id=?", [invId])) {
        localSqlite.run("UPDATE inventory SET quantity = quantity + ? WHERE id=?", [qty, invId]);
        try { localSqlite.run(
          "INSERT INTO inventory_logs (inventory_id, type, quantity, reason, user_id, created_at) VALUES (?, 'in', ?, ?, ?, ?)",
          [invId, qty, `Estorno Venda #${sale.id}`, userId, now()]); } catch { /* log opcional */ }
      }
    }
  }
}

/**
 * Relatório de turno em texto p/ impressora térmica.
 * Largura configurável: 32 (58mm), 40 (padrão/compat) ou 48 (80mm) colunas;
 * outro valor cai p/ 40. `kind`: "open"|"x"|"z"|"close"|"shift-change"
 * (troca de turno = Z de quem sai + abertura de quem entra; operadores em
 * summary.closedBy/openedBy ou options.outgoingOperator/incomingOperator).
 * Inclui operadores, contagens por denominação (notas e moedas separadas,
 * com subtotais), sangria/suprimento detalhados e diferenças. Texto ASCII
 * (sem acento) p/ não depender da página de código da térmica.
 */
export function renderShiftReportText(
  summary: any,
  movements: any[] = [],
  options: {
    width?: number; kind?: string;
    outgoingOperator?: { id?: number; name?: string | null } | null;
    incomingOperator?: { id?: number; name?: string | null } | null;
  } = {},
): string {
  const width = [32, 40, 48].includes(Number(options.width)) ? Number(options.width) : 40;
  const r = summary?.register || {};
  const ascii = (v: any) => String(v ?? "")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const brl = (c: number | null | undefined) => c === null || c === undefined ? "--"
    : (Number(c) / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
  const cut = (t: string) => ascii(t).slice(0, width);
  const center = (t: string) => {
    const v = cut(t);
    return " ".repeat(Math.max(0, Math.floor((width - v.length) / 2))) + v;
  };
  const line = (a: string, b: string) => {
    const value = ascii(b);
    const label = ascii(a).slice(0, Math.max(0, width - value.length - 1));
    return label + " ".repeat(Math.max(1, width - label.length - value.length)) + value;
  };
  const wrap = (t: string, indent = ""): string[] => {
    const words = ascii(t).split(/\s+/).filter(Boolean);
    const out: string[] = [];
    let cur = indent;
    for (const w of words) {
      if (cur.trim() && cur.length + 1 + w.length > width) { out.push(cur); cur = indent + w; }
      else cur = cur.trim() ? `${cur} ${w}` : indent + w;
      while (cur.length > width) { out.push(cur.slice(0, width)); cur = indent + cur.slice(width); }
    }
    if (cur.trim()) out.push(cur);
    return out;
  };
  const fmtDate = (v: any) => {
    if (!v) return "-";
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) return cut(String(v));
    try {
      return new Intl.DateTimeFormat("pt-BR", {
        timeZone: r.timezone || "America/Sao_Paulo",
        day: "2-digit", month: "2-digit", year: "numeric",
        hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
      }).format(d).replace(",", "");
    } catch { return d.toISOString(); }
  };
  const fmtTime = (v: any) => {
    const d = v ? new Date(v) : null;
    if (!d || Number.isNaN(d.getTime())) return "--:--";
    try {
      return new Intl.DateTimeFormat("pt-BR", {
        timeZone: r.timezone || "America/Sao_Paulo",
        hour: "2-digit", minute: "2-digit", hour12: false,
      }).format(d);
    } catch { return "--:--"; }
  };
  const opLabel = (op: any) => !op ? "-"
    : ascii(op.name || (op.id ? `#${op.id}` : "-")) + (op.id && op.name ? ` (#${op.id})` : "");
  const denominationsOf = (raw: any): DenominationCount[] | null => {
    if (!raw) return null;
    try { return normalizeDenominationBreakdown(raw?.denominations ?? raw); }
    catch { return null; }
  };
  const openingBreakdown = denominationsOf(r.openingBreakdown ?? summary?.openingBreakdown);
  const countedBreakdown = denominationsOf(
    r.denominationBreakdown ?? summary?.denominationBreakdown ??
    r.countedBreakdown ?? summary?.countedBreakdown ?? summary?.closing?.countedBreakdown);

  const kind = String(options.kind || "").toLowerCase();
  const isShiftChange = kind === "shift-change" || kind === "shift_change" || kind === "troca-turno";
  const title = isShiftChange ? "TROCA DE TURNO"
    : kind === "open" || kind === "abertura" ? "ABERTURA DE CAIXA"
    : kind === "x" ? "LEITURA X"
    : kind === "z" || kind === "close" || kind === "fechamento" || r.status === "closed"
      ? "REDUCAO Z - FECHAMENTO" : "LEITURA X";
  const openedBy = r.openedBy ?? summary?.openedBy ??
    (r.operator || r.userId ? { id: r.userId, name: r.operator } : null);
  const closedBy = r.closedBy ?? summary?.closedBy ?? summary?.closing?.closedBy ?? null;
  const outgoing = options.outgoingOperator ?? closedBy ?? openedBy;
  const incoming = options.incomingOperator ?? (isShiftChange ? openedBy : null);

  const out: string[] = ["=".repeat(width), center(title),
    cut(`CAIXA #${r.id ?? "-"}${r.terminal ? ` - ${r.terminal.code || r.terminal.name || ""}` : ""}`)];
  if (isShiftChange) {
    out.push(...wrap(`Sai: ${opLabel(outgoing)}`), ...wrap(`Entra: ${opLabel(incoming)}`));
  }
  out.push(...wrap(`Abertura: ${opLabel(openedBy)}`), cut(`  ${fmtDate(r.openedAt)}`));
  if (closedBy || r.closedAt) {
    out.push(...wrap(`Fechamento: ${opLabel(closedBy)}`), cut(`  ${fmtDate(r.closedAt)}`));
  }
  out.push(cut(`Status: ${r.status || "-"}${r.zSequence ? `  Z-${r.zSequence}` : ""}`));

  const denominationSection = (heading: string, breakdown: DenominationCount[] | null, totalCents: any) => {
    if (!breakdown?.length) return;
    out.push("-".repeat(width), cut(heading));
    for (const [label, kindName] of [["NOTAS", "note"], ["MOEDAS", "coin"]] as const) {
      const part = breakdown.filter((d) => d.kind === kindName);
      if (!part.length) continue;
      out.push(cut(` ${label}`));
      for (const d of part) {
        out.push(line(`  ${brl(d.denominationCents)} x ${d.quantity}`, brl(d.amountCents)));
      }
      out.push(line(`  Subtotal ${label.toLowerCase()}`,
        brl(part.reduce((sum, d) => sum + d.amountCents, 0))));
    }
    void totalCents;
    out.push(line("  TOTAL CONTADO", brl(denominationBreakdownTotalCents(breakdown))));
  };

  out.push("-".repeat(width),
    line("Fundo de abertura", brl(r.openingCents)));
  denominationSection("CONTAGEM DE ABERTURA", openingBreakdown, r.openingCents);
  out.push("-".repeat(width),
    line(`Vendas (${summary?.sales?.count ?? 0})`, brl(summary?.sales?.totalCents)),
    line("Bruto", brl(summary?.sales?.grossCents)),
    line("Descontos", brl(-Number(summary?.sales?.discountCents || 0))),
    line("Ticket medio", brl(summary?.sales?.averageTicketCents)),
    line(`Canceladas (${summary?.sales?.cancelledCount ?? 0})`, brl(summary?.sales?.cancelledCents)),
    "-".repeat(width), "POR METODO");
  for (const m of summary?.byMethod || []) {
    out.push(line(`${m.label} (${m.count})`, brl(m.receivedCents)));
    if (m.feeCents) out.push(line("  taxas", brl(-m.feeCents)));
    if (m.reversedCents) out.push(line("  estornos", brl(-m.reversedCents)));
    out.push(line("  esperado", brl(m.expectedCents)));
    if (m.countedCents !== undefined && m.countedCents !== null) {
      out.push(line("  conferido", brl(m.countedCents)));
      out.push(line("  diferenca", brl(m.differenceCents)));
    }
  }

  const movs = (movements?.length ? movements : summary?.movements || [])
    .map((m: any) => ({
      kind: m.kind ?? m.type,
      amountCents: Number(m.amountCents ?? m.amount_cents ?? 0),
      drawerDeltaCents: Number(m.drawerDeltaCents ??
        (Number(m.drawer_sign || 0) * Number(m.amount_cents || 0))),
      reason: m.reason || "",
      operator: m.operator?.name ?? m.operator_name ?? null,
      createdAt: m.createdAt ?? (m.created_at
        ? new Date(Number(m.created_at) < 1e11 ? Number(m.created_at) * 1000 : Number(m.created_at)).toISOString()
        : null),
      status: m.status,
    }));
  out.push("-".repeat(width), "MOVIMENTACOES");
  for (const [type, v] of Object.entries<any>(summary?.movementsByType || {})) {
    if (v.count) out.push(line(`${type} (${v.count})`, brl(v.drawerDeltaCents)));
  }
  const detailed = movs.filter((m: any) => m.kind === "sangria" || m.kind === "suprimento");
  if (detailed.length) {
    out.push(cut(" SANGRIA/SUPRIMENTO DETALHADO"));
    for (const m of detailed) {
      out.push(line(` ${fmtTime(m.createdAt)} ${m.kind}`, brl(m.drawerDeltaCents)));
      const who = [m.operator, m.reason].filter(Boolean).join(" - ");
      if (who) out.push(...wrap(who, "   "));
    }
  }
  for (const m of movs.filter((x: any) => x.kind !== "sangria" && x.kind !== "suprimento")) {
    out.push(line(` ${m.kind}`, brl(m.drawerDeltaCents)));
    if (m.reason) out.push(...wrap(m.reason, "   "));
  }

  const expected = summary?.expectedCashCents ?? r.expectedCents;
  const counted = r.closingCents ?? summary?.closing?.countedCents ?? null;
  const difference = r.differenceCents ?? summary?.closing?.differenceCents ??
    (counted === null || expected === null || expected === undefined ? null : counted - expected);
  out.push("-".repeat(width),
    line("ESPERADO EM GAVETA", brl(expected)),
    line("Contado", brl(counted)));
  denominationSection("CONTAGEM DE FECHAMENTO", countedBreakdown, counted);
  if (difference !== null && difference !== undefined) {
    const tag = difference > 0 ? " (SOBRA)" : difference < 0 ? " (FALTA)" : " (OK)";
    out.push(line(`Diferenca${tag}`, brl(difference)));
  } else {
    out.push(line("Diferenca", brl(null)));
  }
  out.push("-".repeat(width),
    cut(`Assinatura abertura: ${"_".repeat(Math.max(4, width - 22))}`));
  if (closedBy || r.closedAt || isShiftChange) {
    out.push(cut(`Assinatura fechamento: ${"_".repeat(Math.max(4, width - 24))}`));
  }
  if (isShiftChange) {
    out.push(cut(`Assinatura entrada: ${"_".repeat(Math.max(4, width - 21))}`));
  }
  out.push("=".repeat(width));
  return out.map((l) => ascii(l).slice(0, width)).join("\n");
}
