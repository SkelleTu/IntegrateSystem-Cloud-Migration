// shared/cashier-schema.ts — NOVO ARQUIVO (push direto para shared/)
// Espelho Drizzle/SQLite das tabelas do caixa completo, no mesmo estilo de
// shared/schema.ts (sqliteTable aliased). O DDL executável vive em
// server/cashier-schema.ts (ensureCashierSchema); este arquivo é p/ tipagem
// e consultas futuras via Drizzle. Valores em centavos; *_at em epoch ms.
import { sqliteTable, text, integer } from "drizzle-orm/sqlite-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod";

export const cashierTerminals = sqliteTable("cashier_terminals", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  enterpriseId: integer("enterprise_id").notNull(),
  code: text("code").notNull(),
  name: text("name").notNull(),
  peripherals: text("peripherals"), // JSON (override por terminal)
  isActive: integer("is_active", { mode: "boolean" }).notNull().default(true),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
});

export const cashierSettings = sqliteTable("cashier_settings", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  enterpriseId: integer("enterprise_id").notNull(),
  terminalId: integer("terminal_id"), // NULL = config da empresa
  config: text("config").notNull(),   // JSON CashierConfig
  updatedByUserId: integer("updated_by_user_id"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
});

export const cashierMovements = sqliteTable("cashier_movements", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  enterpriseId: integer("enterprise_id").notNull(),
  cashRegisterId: integer("cash_register_id").notNull(),
  terminalId: integer("terminal_id"),
  userId: integer("user_id").notNull(),
  type: text("type").notNull(), // sangria|suprimento|despesa|vale|deposito|estorno_venda|ajuste
  amountCents: integer("amount_cents").notNull(),
  drawerSign: integer("drawer_sign").notNull(), // +1 entra, -1 sai da gaveta
  reason: text("reason"),
  category: text("category"),
  employeeName: text("employee_name"),
  documentRef: text("document_ref"),
  saleId: integer("sale_id"),
  reversalOfId: integer("reversal_of_id"),
  authorizedByUserId: integer("authorized_by_user_id"),
  transactionId: integer("transaction_id"),
  idempotencyKey: text("idempotency_key"),
  status: text("status").notNull().default("active"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
});

export const cashierSummaries = sqliteTable("cashier_summaries", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  enterpriseId: integer("enterprise_id").notNull(),
  cashRegisterId: integer("cash_register_id").notNull(),
  terminalId: integer("terminal_id"),
  userId: integer("user_id").notNull(),
  type: text("type").notNull(), // "X" | "Z"
  sequence: integer("sequence").notNull(),
  payload: text("payload").notNull(), // JSON imutável do resumo
  idempotencyKey: text("idempotency_key"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
});

export const suspendedSales = sqliteTable("suspended_sales", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  enterpriseId: integer("enterprise_id").notNull(),
  terminalId: integer("terminal_id"),
  cashRegisterId: integer("cash_register_id"),
  userId: integer("user_id").notNull(),
  label: text("label"),
  customerName: text("customer_name"),
  customerTaxId: text("customer_tax_id"),
  payload: text("payload").notNull(), // JSON {items, payments?, discountAmount, customer...}
  totalCents: integer("total_cents").notNull().default(0),
  status: text("status").notNull().default("suspended"), // suspended|resumed|completed|discarded
  resumedByUserId: integer("resumed_by_user_id"),
  resumedAt: integer("resumed_at", { mode: "timestamp" }),
  completedSaleId: integer("completed_sale_id"),
  idempotencyKey: text("idempotency_key"),
  expiresAt: integer("expires_at", { mode: "timestamp" }),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
});

export const saleReversals = sqliteTable("sale_reversals", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  enterpriseId: integer("enterprise_id").notNull(),
  saleId: integer("sale_id").notNull(),
  cashRegisterId: integer("cash_register_id"),
  userId: integer("user_id").notNull(),
  method: text("method").notNull(),
  amountCents: integer("amount_cents").notNull(),
  feeReversedCents: integer("fee_reversed_cents").notNull().default(0),
  reason: text("reason"),
  movementId: integer("movement_id"),
  transactionId: integer("transaction_id"),
  idempotencyKey: text("idempotency_key"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
});

export const platformState = sqliteTable("platform_state", {
  enterpriseId: integer("enterprise_id").notNull().default(0), // 0 = sem empresa vinculada
  userId: integer("user_id").notNull(),
  stateJson: text("state_json").notNull(), // JSON PlatformState v1 (front)
  revision: integer("revision").notNull().default(1),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
});

export const insertCashierMovementSchema = createInsertSchema(cashierMovements, {
  type: z.enum(["sangria", "suprimento", "despesa", "vale", "deposito", "ajuste"]),
  amountCents: z.number().int().positive(),
}).omit({ id: true, createdAt: true });

export type CashierTerminal = typeof cashierTerminals.$inferSelect;
export type CashierMovement = typeof cashierMovements.$inferSelect;
export type CashierSummary = typeof cashierSummaries.$inferSelect;
export type SuspendedSale = typeof suspendedSales.$inferSelect;
export type SaleReversal = typeof saleReversals.$inferSelect;
