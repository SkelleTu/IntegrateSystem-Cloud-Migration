// server/cashier-schema.ts — NOVO ARQUIVO (push direto para server/)
// Caixa completo: DDL SQLite (autoridade, padrão do repo: localSqlite sql.js)
// + DDL PostgreSQL espelho (Neon, via neonPool) + tipos + cálculo puro.
// Convenções do repo respeitadas:
//   - valores monetários SEMPRE em centavos (INTEGER/BIGINT), nunca float;
//   - SQLite guarda timestamps em epoch ms (INTEGER); PG em TIMESTAMPTZ;
//   - JSON em TEXT no SQLite e JSONB no PG (espelho converte na escrita);
//   - enterprise_id em toda tabela nova (isolamento por empresa);
//   - nenhuma tabela existente é recriada: só ADD COLUMN idempotente.
import { localSqlite, persistLocalSqlite } from "./db.js";
import { neonPool } from "./neon-db.js";
import { queueDurableRow } from "./durability.js";

export const MOVEMENT_TYPES = [
  "sangria",      // retirada de dinheiro da gaveta p/ cofre/gestão  (gaveta -, financeiro transferência)
  "suprimento",   // reforço de troco que entra na gaveta            (gaveta +, financeiro transferência)
  "despesa",      // despesa paga com dinheiro da gaveta             (gaveta -, financeiro despesa real)
  "vale",         // adiantamento a funcionário                      (gaveta -, financeiro adiantamento)
  "deposito",     // depósito bancário do dinheiro da gaveta         (gaveta -, financeiro transferência)
  "estorno_venda",// devolução em dinheiro de venda estornada        (gaveta -, financeiro reversão de receita)
  "ajuste",       // ajuste manual autorizado (sinal livre)          (gaveta ±, financeiro transferência)
] as const;
export type MovementType = (typeof MOVEMENT_TYPES)[number];

/** Sinal do movimento na gaveta física. `ajuste` usa o sinal gravado. */
export function movementDrawerSign(type: string, storedSign?: number | null): 1 | -1 {
  if (type === "suprimento") return 1;
  if (type === "ajuste") return storedSign === -1 ? -1 : 1;
  return -1; // sangria, despesa, vale, deposito, estorno_venda
}

/** Como o movimento entra no financeiro (transactions). */
export function movementFinancial(type: string): {
  txType: "income" | "expense"; category: string; affectsResult: 0 | 1;
} {
  switch (type) {
    case "suprimento":    return { txType: "income",  category: "suprimento_caixa",  affectsResult: 0 };
    case "sangria":       return { txType: "expense", category: "sangria_caixa",     affectsResult: 0 };
    case "deposito":      return { txType: "expense", category: "deposito_bancario", affectsResult: 0 };
    case "vale":          return { txType: "expense", category: "vale_funcionario",  affectsResult: 0 };
    case "despesa":       return { txType: "expense", category: "despesa_caixa",     affectsResult: 1 };
    case "estorno_venda": return { txType: "expense", category: "vendas",            affectsResult: 1 };
    default:              return { txType: "expense", category: "ajuste_caixa",      affectsResult: 0 };
  }
}

export interface PaymentMethodConfig {
  code: string;                 // "cash" | "pix" | "card_credit" | "card_debit" | "credit_internal" | custom
  label: string;
  enabled: boolean;
  drawer: boolean;              // entra na gaveta física (só dinheiro, em regra)
  feeBps: number;               // taxa percentual em basis points (299 = 2,99%)
  feeFixedCents: number;        // taxa fixa por transação, centavos
  settlementDays: number;       // D+n do recebimento
  maxInstallments: number;      // 1 = à vista
  requiresAuthorizationCode: boolean; // NSU/autorização obrigatórios (cartão)
}

export interface CashierConfig {
  paymentMethods: PaymentMethodConfig[];
  discount: {
    operatorMaxBps: number;     // desconto máx. do operador sem aprovação (bps sobre o bruto)
    operatorMaxCents: number;   // teto absoluto do operador (0 = sem teto absoluto)
    adminMaxBps: number;        // teto do admin/owner
    requireReasonAboveBps: number; // acima disto, motivo obrigatório
    allowItemDiscount: boolean;
  };
  sangria: {
    maxPerOperationCents: number;  // 0 = sem limite
    maxPerDayCents: number;        // por caixa/turno, 0 = sem limite
    approvalAboveCents: number;    // acima disto exige admin/master (0 = nunca)
    keepInDrawerCents: number;     // fundo mínimo que deve restar na gaveta
  };
  drawerAlertThresholdCents: number; // alerta de gaveta cheia (0 = desligado)
  requireCustomerTaxId: "never" | "always" | "above_amount";
  requireCustomerTaxIdAboveCents: number;
  requireCustomer: boolean;          // cliente identificado obrigatório
  allowSaleWithoutStock: boolean;    // venda sem estoque (estoque pode negativar)
  saleWithoutStockRequiresApproval: boolean;
  blindClose: boolean;               // fechamento cego: operador não vê o esperado
  requireMovementReason: boolean;
  multipleRegisters: {
    enabled: boolean;                // vários caixas/terminais abertos ao mesmo tempo
    maxOpenRegisters: number;        // por empresa (0 = ilimitado)
    oneOpenPerUser: boolean;
    oneOpenPerTerminal: boolean;
  };
  // Permissões por papel: ação -> papéis autorizados. Owner/master sempre pode.
  permissions: Record<string, string[]>;
  peripherals: {
    printer: { enabled: boolean; type: "thermal_80" | "thermal_58" | "a4" | "none"; copies: number; autoPrintReceipt: boolean; autoPrintX: boolean; autoPrintZ: boolean };
    drawer: { enabled: boolean; kickOnCashSale: boolean; kickOnMovement: boolean; kickOnOpenClose: boolean };
    scale: { enabled: boolean; protocol: string };
    barcodeReader: { enabled: boolean };
    pinpad: { enabled: boolean; provider: string };
    customerDisplay: { enabled: boolean };
  };
}

export const DEFAULT_CASHIER_CONFIG: CashierConfig = {
  paymentMethods: [
    { code: "cash",            label: "Dinheiro",        enabled: true, drawer: true,  feeBps: 0,   feeFixedCents: 0, settlementDays: 0,  maxInstallments: 1,  requiresAuthorizationCode: false },
    { code: "pix",             label: "PIX",             enabled: true, drawer: false, feeBps: 0,   feeFixedCents: 0, settlementDays: 0,  maxInstallments: 1,  requiresAuthorizationCode: false },
    { code: "card_debit",      label: "Cartão Débito",   enabled: true, drawer: false, feeBps: 149, feeFixedCents: 0, settlementDays: 1,  maxInstallments: 1,  requiresAuthorizationCode: true },
    { code: "card_credit",     label: "Cartão Crédito",  enabled: true, drawer: false, feeBps: 299, feeFixedCents: 0, settlementDays: 30, maxInstallments: 12, requiresAuthorizationCode: true },
    { code: "card",            label: "Cartão (legado)", enabled: true, drawer: false, feeBps: 299, feeFixedCents: 0, settlementDays: 30, maxInstallments: 12, requiresAuthorizationCode: false },
    { code: "credit_internal", label: "Crédito Interno", enabled: true, drawer: false, feeBps: 0,   feeFixedCents: 0, settlementDays: 30, maxInstallments: 1,  requiresAuthorizationCode: false },
  ],
  discount: { operatorMaxBps: 500, operatorMaxCents: 0, adminMaxBps: 10000, requireReasonAboveBps: 0, allowItemDiscount: true },
  sangria: { maxPerOperationCents: 0, maxPerDayCents: 0, approvalAboveCents: 0, keepInDrawerCents: 0 },
  drawerAlertThresholdCents: 0,
  requireCustomerTaxId: "never",
  requireCustomerTaxIdAboveCents: 0,
  requireCustomer: false,
  allowSaleWithoutStock: false,
  saleWithoutStockRequiresApproval: false,
  blindClose: false,
  requireMovementReason: true,
  multipleRegisters: { enabled: true, maxOpenRegisters: 0, oneOpenPerUser: true, oneOpenPerTerminal: true },
  permissions: {
    open: ["owner", "admin", "barber", "cashier", "operator"],
    close: ["owner", "admin", "barber", "cashier", "operator"],
    movement: ["owner", "admin", "barber", "cashier", "operator"],
    movement_reverse: ["owner", "admin"],
    discount_above_limit: ["owner", "admin"],
    sale_reverse: ["owner", "admin"],
    suspended: ["owner", "admin", "barber", "cashier", "operator"],
    settings: ["owner", "admin"],
    terminals: ["owner", "admin"],
    reports: ["owner", "admin", "barber", "cashier", "operator"],
    summary_x: ["owner", "admin", "barber", "cashier", "operator"],
    drawer_open: ["owner", "admin", "barber", "cashier", "operator"],
    view_expected: ["owner", "admin", "barber", "cashier", "operator"],
  },
  peripherals: {
    printer: { enabled: true, type: "thermal_80", copies: 1, autoPrintReceipt: true, autoPrintX: false, autoPrintZ: true },
    drawer: { enabled: true, kickOnCashSale: true, kickOnMovement: true, kickOnOpenClose: true },
    scale: { enabled: false, protocol: "urano_pop_s" },
    barcodeReader: { enabled: true },
    pinpad: { enabled: false, provider: "" },
    customerDisplay: { enabled: false },
  },
};


// ─────────────────────────────────────────────────────────────────────────────
// Contagem de gaveta por denominação (BRL). Forma canônica persistida/retornada:
//   [{ denominationCents, quantity, amountCents, kind: "note" | "coin" }]
// ordenada da maior p/ a menor, só quantidades > 0. A entrada é flexível
// (array de itens, mapa denominação->quantidade, {denominations:[...]},
// {notes:[...],coins:[...]}); a soma é SEMPRE validada pelo chamador contra
// o valor de abertura/contado — interpretação errada vira erro, nunca grava.
// Convenção de entrada: campos *Cents são centavos; denomination/value e
// chaves de mapa <= 200 são reais (200 = nota de R$ 200; 0.5 = moeda de
// R$ 0,50); chaves de mapa > 200 são centavos (20000 = R$ 200, 500 = R$ 5).
// ─────────────────────────────────────────────────────────────────────────────
export const BRL_DENOMINATIONS_CENTS = [
  20000, 10000, 5000, 2000, 1000, 500, 200, // notas R$ 200..2
  100, 50, 25, 10, 5, 1,                    // moedas R$ 1..0,01
] as const;

export interface DenominationCount {
  denominationCents: number;
  quantity: number;
  amountCents: number;
  kind: "note" | "coin";
}

const denomError = (message: string) => {
  const err = new Error(message) as Error & { code?: string };
  err.code = "DENOMINATION_BREAKDOWN_INVALID";
  return err;
};

function denominationCentsOf(raw: any): number {
  // "R$ 200,00" / "0,50" -> reais
  if (typeof raw === "string" && /[R$,.]/.test(raw)) {
    const n = Number(raw.replace(/R\$/gi, "").trim().replace(/\.(?=\d{3}(\D|$))/g, "").replace(",", "."));
    if (!Number.isFinite(n)) throw denomError(`Denominação inválida: ${raw}.`);
    raw = n;
    const cents = Math.round(raw * 100);
    if (Math.abs(raw * 100 - cents) > 1e-9) throw denomError(`Denominação inválida: ${raw}.`);
    return cents;
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw denomError(`Denominação inválida: ${raw}.`);
  // denomination/value "pelados" são reais (200, 0.5); acima de 200, centavos.
  const cents = n > 200 ? n : Math.round(n * 100);
  if (!Number.isSafeInteger(cents)) throw denomError(`Denominação inválida: ${raw}.`);
  return cents;
}

/**
 * Normaliza uma contagem por denominação. Retorna null se não informada
 * (null/undefined); lança Error com code DENOMINATION_BREAKDOWN_INVALID se
 * malformada ou com denominação fora do BRL. Não valida a soma (o chamador
 * compara com abertura/contado e decide o erro HTTP).
 */
export function normalizeDenominationBreakdown(input: any): DenominationCount[] | null {
  if (input === null || input === undefined) return null;
  let items: any[] | null = null;
  if (Array.isArray(input)) {
    items = input;
  } else if (typeof input === "object") {
    if (Array.isArray(input.denominations)) items = input.denominations;
    else if (Array.isArray(input.items)) items = input.items;
    else if (Array.isArray(input.notes) || Array.isArray(input.coins)) {
      items = [...(input.notes || []), ...(input.coins || [])];
    } else {
      // Mapa denominação -> quantidade (ignora chaves de metadado conhecidas).
      items = Object.entries(input)
        .filter(([k]) => !["cash", "totalCents", "total"].includes(k))
        .map(([k, v]) => ({ denomination: k, quantity: v }));
      if (!items.length) throw denomError("Contagem por denominação vazia.");
    }
  }
  if (!items) throw denomError("Contagem por denominação deve ser lista ou mapa denominação/quantidade.");

  const byDenom = new Map<number, number>();
  for (const item of items) {
    if (!item || typeof item !== "object") throw denomError("Item de contagem inválido.");
    const centsRaw = item.denominationCents ?? item.valueCents ?? item.denomCents ?? item.cents;
    const reaisRaw = item.denominationReais ?? item.valueReais ?? item.reais;
    const denominationCents = centsRaw !== undefined && centsRaw !== null
      ? Number(centsRaw)
      : reaisRaw !== undefined && reaisRaw !== null
        ? Math.round(Number(reaisRaw) * 100)
        : denominationCentsOf(item.denomination ?? item.value ?? item.label);
    if (!(BRL_DENOMINATIONS_CENTS as readonly number[]).includes(denominationCents)) {
      throw denomError(`Denominação fora do BRL: ${denominationCents} centavos.`);
    }
    let quantity = item.quantity ?? item.count ?? item.qty ?? item.quantidade ?? item.qtd;
    if (quantity === undefined || quantity === null) {
      const amount = item.amountCents ?? item.totalCents;
      if (amount === undefined || amount === null || Number(amount) % denominationCents !== 0) {
        throw denomError(`Quantidade ausente para a denominação de ${denominationCents} centavos.`);
      }
      quantity = Number(amount) / denominationCents;
    }
    quantity = Number(quantity);
    if (!Number.isSafeInteger(quantity) || quantity < 0) {
      throw denomError(`Quantidade inválida para a denominação de ${denominationCents} centavos.`);
    }
    if (quantity > 0) byDenom.set(denominationCents, (byDenom.get(denominationCents) || 0) + quantity);
  }
  return [...byDenom.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([denominationCents, quantity]) => ({
      denominationCents,
      quantity,
      amountCents: denominationCents * quantity,
      kind: denominationCents >= 200 ? "note" as const : "coin" as const,
    }));
}

export function denominationBreakdownTotalCents(
  breakdown: DenominationCount[] | null | undefined,
): number {
  return (breakdown || []).reduce((sum, d) => sum + d.amountCents, 0);
}

/** Taxa de um pagamento, em centavos (arredondamento bancário simples: round). */
export function paymentFeeCents(method: PaymentMethodConfig | undefined, amountCents: number): number {
  if (!method) return 0;
  return Math.round((amountCents * (method.feeBps || 0)) / 10000) + (method.feeFixedCents || 0);
}

// ─────────────────────────────────────────────────────────────────────────────
// SQLite (autoridade) — tabelas novas + colunas novas em tabelas existentes.
// ─────────────────────────────────────────────────────────────────────────────
const SQLITE_TABLES = `
CREATE TABLE IF NOT EXISTS cashier_terminals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  enterprise_id INTEGER NOT NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  peripherals TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (enterprise_id, code)
);
CREATE TABLE IF NOT EXISTS cashier_settings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  enterprise_id INTEGER NOT NULL,
  terminal_id INTEGER,
  config TEXT NOT NULL,
  updated_by_user_id INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (enterprise_id, terminal_id)
);
CREATE TABLE IF NOT EXISTS cashier_movements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  enterprise_id INTEGER NOT NULL,
  cash_register_id INTEGER NOT NULL,
  terminal_id INTEGER,
  user_id INTEGER NOT NULL,
  type TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  drawer_sign INTEGER NOT NULL,
  reason TEXT,
  category TEXT,
  employee_name TEXT,
  document_ref TEXT,
  sale_id INTEGER,
  reversal_of_id INTEGER,
  authorized_by_user_id INTEGER,
  transaction_id INTEGER,
  idempotency_key TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cashier_movements_idem
  ON cashier_movements (enterprise_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_cashier_movements_register ON cashier_movements (cash_register_id, status);
CREATE TABLE IF NOT EXISTS cashier_summaries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  enterprise_id INTEGER NOT NULL,
  cash_register_id INTEGER NOT NULL,
  terminal_id INTEGER,
  user_id INTEGER NOT NULL,
  type TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  payload TEXT NOT NULL,
  idempotency_key TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (enterprise_id, terminal_id, type, sequence)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cashier_summaries_idem
  ON cashier_summaries (enterprise_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE TABLE IF NOT EXISTS suspended_sales (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  enterprise_id INTEGER NOT NULL,
  terminal_id INTEGER,
  cash_register_id INTEGER,
  user_id INTEGER NOT NULL,
  label TEXT,
  customer_name TEXT,
  customer_tax_id TEXT,
  payload TEXT NOT NULL,
  total_cents INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'suspended',
  resumed_by_user_id INTEGER,
  resumed_at INTEGER,
  completed_sale_id INTEGER,
  idempotency_key TEXT,
  expires_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_suspended_sales_ent ON suspended_sales (enterprise_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_suspended_sales_idem
  ON suspended_sales (enterprise_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE TABLE IF NOT EXISTS sale_reversals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  enterprise_id INTEGER NOT NULL,
  sale_id INTEGER NOT NULL,
  cash_register_id INTEGER,
  user_id INTEGER NOT NULL,
  method TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  fee_reversed_cents INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  movement_id INTEGER,
  transaction_id INTEGER,
  idempotency_key TEXT,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sale_reversals_idem
  ON sale_reversals (enterprise_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sale_reversals_sale ON sale_reversals (sale_id);
CREATE TABLE IF NOT EXISTS platform_state (
  enterprise_id BIGINT NOT NULL DEFAULT 0, user_id BIGINT NOT NULL,
  state_json JSONB NOT NULL, revision BIGINT NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL, PRIMARY KEY (enterprise_id, user_id));
CREATE TABLE IF NOT EXISTS cashier_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  enterprise_id INTEGER NOT NULL,
  cash_register_id INTEGER,
  user_id INTEGER,
  action TEXT NOT NULL,
  details TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS platform_state (
  enterprise_id INTEGER NOT NULL DEFAULT 0,
  user_id INTEGER NOT NULL,
  state_json TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (enterprise_id, user_id)
);
CREATE TABLE IF NOT EXISTS cashier_mirror_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  table_name TEXT NOT NULL,
  row_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cashier_outbox_row ON cashier_mirror_outbox (table_name, row_id);
`;

// Colunas novas em tabelas existentes (ADD COLUMN idempotente, padrão do db.ts).
// cash_register/sales/payments/transactions NÃO têm enterprise_id hoje — o
// isolamento atual é via users.enterprise_id. Adicionamos e fazemos backfill.
const SQLITE_ALTERS: Array<[string, string, string]> = [
  ["cash_register", "enterprise_id", "INTEGER"],
  ["cash_register", "terminal_id", "INTEGER"],
  ["cash_register", "expected_amount", "INTEGER"],
  ["cash_register", "counted_breakdown", "TEXT"],
  ["cash_register", "opening_breakdown", "TEXT"],
  ["cash_register", "closed_by_user_id", "INTEGER"],
  ["cash_register", "z_sequence", "INTEGER"],
  ["cash_register", "notes", "TEXT"],
  ["cash_register", "reviewed_at", "INTEGER"],
  ["sales", "enterprise_id", "INTEGER"],
  ["sales", "terminal_id", "INTEGER"],
  ["sales", "gross_amount", "INTEGER"],
  ["sales", "discount_amount", "INTEGER NOT NULL DEFAULT 0"],
  ["sales", "discount_reason", "TEXT"],
  ["sales", "discount_authorized_by", "INTEGER"],
  ["sale_items", "discount_amount", "INTEGER NOT NULL DEFAULT 0"],
  ["payments", "enterprise_id", "INTEGER"],
  ["payments", "fee_amount", "INTEGER NOT NULL DEFAULT 0"],
  ["payments", "net_amount", "INTEGER"],
  ["payments", "brand", "TEXT"],
  ["payments", "installments", "INTEGER NOT NULL DEFAULT 1"],
  ["payments", "authorization_code", "TEXT"],
  ["payments", "nsu", "TEXT"],
  ["payments", "tendered_amount", "INTEGER"],
  ["payments", "change_amount", "INTEGER NOT NULL DEFAULT 0"],
  ["payments", "card_kind", "TEXT"],
  ["payments", "pix_txid", "TEXT"],
  ["payments", "credit_customer_id", "INTEGER"],
  ["cashier_summaries", "idempotency_key", "TEXT"],
  ["suspended_sales", "idempotency_key", "TEXT"],
  ["transactions", "enterprise_id", "INTEGER"],
  ["transactions", "cash_register_id", "INTEGER"],
  ["transactions", "source_type", "TEXT"],
  ["transactions", "source_id", "INTEGER"],
  ["transactions", "method", "TEXT"],
  ["transactions", "affects_result", "INTEGER NOT NULL DEFAULT 1"],
];

let ensured = false;
export function ensureCashierSchema(): void {
  if (ensured) return;
  localSqlite.exec(SQLITE_TABLES);
  for (const [table, column, type] of SQLITE_ALTERS) {
    const cols = new Set<string>(
      (localSqlite.exec(`PRAGMA table_info("${table}")`)[0]?.values || []).map((r: any[]) => String(r[1])),
    );
    if (cols.size && !cols.has(column)) {
      localSqlite.exec(`ALTER TABLE "${table}" ADD COLUMN "${column}" ${type}`);
    }
  }
  // Datas legadas ISO texto/segundos -> epoch ms (caixa) ; demais tabelas -> segundos.
  for (const [table, column] of [["cash_register","opened_at"],["cash_register","closed_at"],["cash_register","reviewed_at"],["sales","created_at"],["payments","created_at"],["transactions","created_at"]] as const) {
    try { localSqlite.exec(`UPDATE "${table}" SET "${column}"=CAST((julianday("${column}")-2440587.5)*86400000 AS INTEGER) WHERE typeof("${column}")='text' AND julianday("${column}") IS NOT NULL`); } catch {}
    try { localSqlite.exec(`UPDATE "${table}" SET "${column}"="${column}"*1000 WHERE typeof("${column}") IN ('integer','real') AND "${column}">0 AND "${column}"<100000000000`); } catch {}
  }
  const TS_SEC: Record<string,string[]> = { runtime_events:["timestamp"],user_sessions:["created_at"],tickets:["created_at"],time_clock:["timestamp","created_at"],enterprises:["created_at"],inventory:["expiry_date","updated_at"],inventory_logs:["created_at"],inventory_restocks:["expiry_date","created_at"],products:["created_at","updated_at"],batches:["manufacture_date","expiry_date","entry_date","created_at"],batch_logs:["created_at"],stock_snapshots:["created_at"],audit_events:["occurred_at"],nfce:["data_emissao"] };
  for (const [table, cols] of Object.entries(TS_SEC)) for (const column of cols) {
    try { localSqlite.exec(`UPDATE "${table}" SET "${column}"=CAST(strftime('%s',"${column}") AS INTEGER) WHERE typeof("${column}")='text' AND strftime('%s',"${column}") IS NOT NULL`); } catch {}
  }
  // Backfill enterprise_id a partir do usuário (só onde ainda é NULL).
  localSqlite.exec(`
    UPDATE cash_register SET enterprise_id = (SELECT enterprise_id FROM users WHERE users.id = cash_register.user_id)
      WHERE enterprise_id IS NULL;
    UPDATE sales SET enterprise_id = (SELECT enterprise_id FROM users WHERE users.id = sales.user_id)
      WHERE enterprise_id IS NULL AND user_id IS NOT NULL;
    UPDATE payments SET enterprise_id = (SELECT enterprise_id FROM sales WHERE sales.id = payments.sale_id)
      WHERE enterprise_id IS NULL;
    UPDATE sales SET gross_amount = total_amount + COALESCE(discount_amount,0) WHERE gross_amount IS NULL;
    UPDATE payments SET net_amount = amount - COALESCE(fee_amount,0) WHERE net_amount IS NULL;
  `);
  ensured = true;
  persistLocalSqlite();
}

// ─────────────────────────────────────────────────────────────────────────────
// PostgreSQL espelho (Neon). Mesmas tabelas/colunas; cents BIGINT, *_at
// TIMESTAMPTZ, JSON JSONB, booleanos BOOLEAN. Criação idempotente; falha aqui
// NUNCA derruba o caixa (SQLite é a autoridade, PG é espelho — regra do repo).
// ─────────────────────────────────────────────────────────────────────────────
export const PG_DDL = `
CREATE TABLE IF NOT EXISTS cashier_terminals (
  id BIGINT PRIMARY KEY, enterprise_id BIGINT NOT NULL, code TEXT NOT NULL, name TEXT NOT NULL,
  peripherals JSONB, is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL,
  UNIQUE (enterprise_id, code));
CREATE TABLE IF NOT EXISTS cashier_settings (
  id BIGINT PRIMARY KEY, enterprise_id BIGINT NOT NULL, terminal_id BIGINT,
  config JSONB NOT NULL, updated_by_user_id BIGINT,
  created_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL,
  UNIQUE (enterprise_id, terminal_id));
CREATE TABLE IF NOT EXISTS cashier_movements (
  id BIGINT PRIMARY KEY, enterprise_id BIGINT NOT NULL, cash_register_id BIGINT NOT NULL,
  terminal_id BIGINT, user_id BIGINT NOT NULL, type TEXT NOT NULL,
  amount_cents BIGINT NOT NULL, drawer_sign INTEGER NOT NULL, reason TEXT, category TEXT,
  employee_name TEXT, document_ref TEXT, sale_id BIGINT, reversal_of_id BIGINT,
  authorized_by_user_id BIGINT, transaction_id BIGINT, idempotency_key TEXT,
  status TEXT NOT NULL DEFAULT 'active', created_at TIMESTAMPTZ NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cashier_movements_idem_pg
  ON cashier_movements (enterprise_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_cashier_movements_register_pg ON cashier_movements (cash_register_id, status);
CREATE TABLE IF NOT EXISTS cashier_summaries (
  id BIGINT PRIMARY KEY, enterprise_id BIGINT NOT NULL, cash_register_id BIGINT NOT NULL,
  terminal_id BIGINT, user_id BIGINT NOT NULL, type TEXT NOT NULL, sequence BIGINT NOT NULL,
  payload JSONB NOT NULL, idempotency_key TEXT, created_at TIMESTAMPTZ NOT NULL,
  UNIQUE (enterprise_id, terminal_id, type, sequence));
CREATE UNIQUE INDEX IF NOT EXISTS idx_cashier_summaries_idem_pg
  ON cashier_summaries (enterprise_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE TABLE IF NOT EXISTS suspended_sales (
  id BIGINT PRIMARY KEY, enterprise_id BIGINT NOT NULL, terminal_id BIGINT,
  cash_register_id BIGINT, user_id BIGINT NOT NULL, label TEXT, customer_name TEXT,
  customer_tax_id TEXT, payload JSONB NOT NULL, total_cents BIGINT NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'suspended', resumed_by_user_id BIGINT,
  resumed_at TIMESTAMPTZ, completed_sale_id BIGINT, idempotency_key TEXT, expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL);
CREATE TABLE IF NOT EXISTS sale_reversals (
  id BIGINT PRIMARY KEY, enterprise_id BIGINT NOT NULL, sale_id BIGINT NOT NULL,
  cash_register_id BIGINT, user_id BIGINT NOT NULL, method TEXT NOT NULL,
  amount_cents BIGINT NOT NULL, fee_reversed_cents BIGINT NOT NULL DEFAULT 0, reason TEXT,
  movement_id BIGINT, transaction_id BIGINT, idempotency_key TEXT,
  created_at TIMESTAMPTZ NOT NULL);
CREATE TABLE IF NOT EXISTS cashier_audit (
  id BIGINT PRIMARY KEY, enterprise_id BIGINT NOT NULL, cash_register_id BIGINT,
  user_id BIGINT, action TEXT NOT NULL, details JSONB, created_at TIMESTAMPTZ NOT NULL);
-- Colunas espelho nas tabelas existentes do PG (se existirem neste banco):
DO $$ DECLARE t TEXT; c TEXT; ty TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['cash_register','sales','payments','transactions','sale_items'] LOOP
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name=t) THEN
      FOR c, ty IN SELECT * FROM (VALUES
        ('enterprise_id','BIGINT'),('terminal_id','BIGINT'),('expected_amount','BIGINT'),
        ('counted_breakdown','JSONB'),('opening_breakdown','JSONB'),
        ('closed_by_user_id','BIGINT'),('z_sequence','BIGINT'),('notes','TEXT'),
        ('gross_amount','BIGINT'),('discount_amount','BIGINT DEFAULT 0'),
        ('discount_reason','TEXT'),('discount_authorized_by','BIGINT'),
        ('fee_amount','BIGINT DEFAULT 0'),('net_amount','BIGINT'),('brand','TEXT'),
        ('installments','INTEGER DEFAULT 1'),('authorization_code','TEXT'),('nsu','TEXT'),
        ('tendered_amount','BIGINT'),('change_amount','BIGINT DEFAULT 0'),
        ('cash_register_id','BIGINT'),('source_type','TEXT'),('source_id','BIGINT'),
        ('method','TEXT'),('affects_result','INTEGER DEFAULT 1'),
        ('card_kind','TEXT'),('pix_txid','TEXT'),('credit_customer_id','BIGINT'),
        ('idempotency_key','TEXT')
      ) AS v(c,ty) LOOP
        BEGIN
          EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS %I %s', t, c, ty);
        EXCEPTION WHEN others THEN NULL; -- coluna não aplicável a esta tabela
        END;
      END LOOP;
    END IF;
  END LOOP;
END $$;
`;

let pgEnsured = false;
export async function ensureCashierPgSchema(): Promise<boolean> {
  if (!neonPool || pgEnsured) return pgEnsured;
  try {
    await neonPool.query(PG_DDL);
    pgEnsured = true;
  } catch (err: any) {
    console.warn("[CASHIER] DDL PG espelho falhou (caixa segue no SQLite):", err?.message || err);
  }
  return pgEnsured;
}

/** Tabelas espelhadas SQLite -> PG por esta camada (upsert por id). */
export const MIRRORED_TABLES = [
  "cashier_terminals", "cashier_settings", "cashier_movements",
  "cashier_summaries", "suspended_sales", "sale_reversals", "cashier_audit",
] as const;

const JSON_COLUMNS = new Set(["peripherals", "config", "payload", "details", "counted_breakdown", "opening_breakdown"]);
const BOOL_COLUMNS = new Set(["is_active"]);
const TS_COLUMNS = new Set(["created_at", "updated_at", "resumed_at", "expires_at"]);

function sqliteRow(table: string, id: number): Record<string, any> | null {
  const q = localSqlite.exec(`SELECT * FROM "${table}" WHERE id = ?`, [id]);
  const row = q[0]?.values?.[0];
  if (!row) return null;
  const out: Record<string, any> = {};
  q[0].columns.forEach((c: string, i: number) => { out[c] = row[i]; });
  return out;
}

/**
 * Enfileira a linha no outbox (durável no SQLite) e tenta espelhar já.
 * Nunca lança: espelho é assíncrono e o caixa não pode travar por rede.
 */
export function mirrorCashierRow(table: string, id: number): void {
  queueDurableRow(table, id); // write-through: handle aguarda commit antes de responder
  try {
    localSqlite.run(
      "INSERT INTO cashier_mirror_outbox (table_name, row_id, created_at) VALUES (?,?,?) " +
      "ON CONFLICT(table_name, row_id) DO NOTHING",
      [table, id, Date.now()],
    );
  } catch { /* outbox indisponível não bloqueia a operação */ }
  void flushCashierMirror();
}

let flushing = false;
export async function flushCashierMirror(limit = 100): Promise<{ sent: number; pending: number }> {
  if (!neonPool || flushing) return { sent: 0, pending: -1 };
  if (!(await ensureCashierPgSchema())) return { sent: 0, pending: -1 };
  flushing = true;
  let sent = 0;
  try {
    const q = localSqlite.exec(
      "SELECT id, table_name, row_id FROM cashier_mirror_outbox ORDER BY id LIMIT ?", [limit],
    );
    for (const [outboxId, table, rowId] of q[0]?.values || []) {
      try {
        const row = sqliteRow(String(table), Number(rowId));
        if (!row) { // linha apagada no SQLite: remove do espelho também
          await neonPool.query(`DELETE FROM public."${table}" WHERE id = $1`, [rowId]);
        } else {
          const cols = Object.keys(row);
          const values = cols.map((c) => {
            const v = row[c];
            if (v === null || v === undefined) return null;
            if (JSON_COLUMNS.has(c)) { try { return JSON.stringify(JSON.parse(String(v))); } catch { return JSON.stringify(String(v)); } }
            if (BOOL_COLUMNS.has(c)) return Number(v) !== 0;
            if (TS_COLUMNS.has(c)) return new Date(Number(v)).toISOString();
            return v;
          });
          const placeholders = cols.map((_, i) => `$${i + 1}`).join(",");
          const updates = cols.filter((c) => c !== "id").map((c) => `"${c}" = EXCLUDED."${c}"`).join(",");
          await neonPool.query(
            `INSERT INTO public."${table}" (${cols.map((c) => `"${c}"`).join(",")}) VALUES (${placeholders}) ` +
            `ON CONFLICT (id) DO UPDATE SET ${updates}`,
            values,
          );
        }
        localSqlite.run("DELETE FROM cashier_mirror_outbox WHERE id = ?", [outboxId]);
        sent++;
      } catch (err: any) {
        localSqlite.run(
          "UPDATE cashier_mirror_outbox SET attempts = attempts + 1, last_error = ? WHERE id = ?",
          [String(err?.message || err).slice(0, 500), outboxId],
        );
      }
    }
    if (sent) persistLocalSqlite();
  } finally {
    flushing = false;
  }
  const pending = Number(localSqlite.exec("SELECT COUNT(*) FROM cashier_mirror_outbox")[0]?.values?.[0]?.[0] || 0);
  return { sent, pending };
}

let mirrorTimer: ReturnType<typeof setInterval> | null = null;
export function startCashierMirrorScheduler(): void {
  if (mirrorTimer) return;
  void flushCashierMirror();
  mirrorTimer = setInterval(() => { void flushCashierMirror(); }, 60_000);
  mirrorTimer.unref?.();
}
