// shared/cashier-pg-schema.ts — NOVO ARQUIVO (push direto para shared/)
// Espelho Drizzle/PostgreSQL (Neon) das tabelas do caixa completo, no estilo
// de shared/pg-schema.ts. DDL executável em server/cashier-schema.ts
// (PG_DDL / ensureCashierPgSchema). IDs são os MESMOS do SQLite (autoridade),
// por isso bigint sem serial: o espelho faz upsert ON CONFLICT (id).
import { pgTable, text, integer, bigint, boolean, timestamp, jsonb, index, uniqueIndex } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

export const cashierTerminals = pgTable("cashier_terminals", {
  id: bigint("id", { mode: "number" }).primaryKey(),
  enterpriseId: bigint("enterprise_id", { mode: "number" }).notNull(),
  code: text("code").notNull(),
  name: text("name").notNull(),
  peripherals: jsonb("peripherals"),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at", { mode: "date" }).notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).notNull(),
}, (t) => [uniqueIndex("cashier_terminals_ent_code").on(t.enterpriseId, t.code)]);

export const cashierSettings = pgTable("cashier_settings", {
  id: bigint("id", { mode: "number" }).primaryKey(),
  enterpriseId: bigint("enterprise_id", { mode: "number" }).notNull(),
  terminalId: bigint("terminal_id", { mode: "number" }),
  config: jsonb("config").notNull(),
  updatedByUserId: bigint("updated_by_user_id", { mode: "number" }),
  createdAt: timestamp("created_at", { mode: "date" }).notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).notNull(),
}, (t) => [uniqueIndex("cashier_settings_ent_terminal").on(t.enterpriseId, t.terminalId)]);

export const cashierMovements = pgTable("cashier_movements", {
  id: bigint("id", { mode: "number" }).primaryKey(),
  enterpriseId: bigint("enterprise_id", { mode: "number" }).notNull(),
  cashRegisterId: bigint("cash_register_id", { mode: "number" }).notNull(),
  terminalId: bigint("terminal_id", { mode: "number" }),
  userId: bigint("user_id", { mode: "number" }).notNull(),
  type: text("type").notNull(),
  amountCents: bigint("amount_cents", { mode: "number" }).notNull(),
  drawerSign: integer("drawer_sign").notNull(),
  reason: text("reason"),
  category: text("category"),
  employeeName: text("employee_name"),
  documentRef: text("document_ref"),
  saleId: bigint("sale_id", { mode: "number" }),
  reversalOfId: bigint("reversal_of_id", { mode: "number" }),
  authorizedByUserId: bigint("authorized_by_user_id", { mode: "number" }),
  transactionId: bigint("transaction_id", { mode: "number" }),
  idempotencyKey: text("idempotency_key"),
  status: text("status").notNull().default("active"),
  createdAt: timestamp("created_at", { mode: "date" }).notNull(),
}, (t) => [
  index("idx_cashier_movements_register_pg").on(t.cashRegisterId, t.status),
  uniqueIndex("idx_cashier_movements_idem_pg").on(t.enterpriseId, t.idempotencyKey)
    .where(sql`${t.idempotencyKey} IS NOT NULL`),
]);

export const cashierSummaries = pgTable("cashier_summaries", {
  id: bigint("id", { mode: "number" }).primaryKey(),
  enterpriseId: bigint("enterprise_id", { mode: "number" }).notNull(),
  cashRegisterId: bigint("cash_register_id", { mode: "number" }).notNull(),
  terminalId: bigint("terminal_id", { mode: "number" }),
  userId: bigint("user_id", { mode: "number" }).notNull(),
  type: text("type").notNull(),
  sequence: bigint("sequence", { mode: "number" }).notNull(),
  payload: jsonb("payload").notNull(),
  idempotencyKey: text("idempotency_key"),
  createdAt: timestamp("created_at", { mode: "date" }).notNull(),
}, (t) => [uniqueIndex("cashier_summaries_seq").on(t.enterpriseId, t.terminalId, t.type, t.sequence)]);

export const suspendedSales = pgTable("suspended_sales", {
  id: bigint("id", { mode: "number" }).primaryKey(),
  enterpriseId: bigint("enterprise_id", { mode: "number" }).notNull(),
  terminalId: bigint("terminal_id", { mode: "number" }),
  cashRegisterId: bigint("cash_register_id", { mode: "number" }),
  userId: bigint("user_id", { mode: "number" }).notNull(),
  label: text("label"),
  customerName: text("customer_name"),
  customerTaxId: text("customer_tax_id"),
  payload: jsonb("payload").notNull(),
  totalCents: bigint("total_cents", { mode: "number" }).notNull().default(0),
  status: text("status").notNull().default("suspended"),
  resumedByUserId: bigint("resumed_by_user_id", { mode: "number" }),
  resumedAt: timestamp("resumed_at", { mode: "date" }),
  completedSaleId: bigint("completed_sale_id", { mode: "number" }),
  idempotencyKey: text("idempotency_key"),
  expiresAt: timestamp("expires_at", { mode: "date" }),
  createdAt: timestamp("created_at", { mode: "date" }).notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).notNull(),
});

export const saleReversals = pgTable("sale_reversals", {
  id: bigint("id", { mode: "number" }).primaryKey(),
  enterpriseId: bigint("enterprise_id", { mode: "number" }).notNull(),
  saleId: bigint("sale_id", { mode: "number" }).notNull(),
  cashRegisterId: bigint("cash_register_id", { mode: "number" }),
  userId: bigint("user_id", { mode: "number" }).notNull(),
  method: text("method").notNull(),
  amountCents: bigint("amount_cents", { mode: "number" }).notNull(),
  feeReversedCents: bigint("fee_reversed_cents", { mode: "number" }).notNull().default(0),
  reason: text("reason"),
  movementId: bigint("movement_id", { mode: "number" }),
  transactionId: bigint("transaction_id", { mode: "number" }),
  idempotencyKey: text("idempotency_key"),
  createdAt: timestamp("created_at", { mode: "date" }).notNull(),
}, (t) => [index("idx_sale_reversals_sale_pg").on(t.saleId)]);

export const platformState = pgTable("platform_state", {
  enterpriseId: bigint("enterprise_id", { mode: "number" }).notNull().default(0),
  userId: bigint("user_id", { mode: "number" }).notNull(),
  stateJson: jsonb("state_json").notNull(),
  revision: bigint("revision", { mode: "number" }).notNull().default(1),
  updatedAt: timestamp("updated_at", { mode: "date" }).notNull(),
});
