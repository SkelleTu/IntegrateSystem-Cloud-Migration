// PostgreSQL schema for the Neon primary database.
// Kept separate from shared/schema.ts so the local SQLite adapter remains available.
import { pgTable, text, integer, serial, doublePrecision as real, boolean, timestamp, numeric, bigint, index, jsonb } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod";

export const auraSessions = pgTable("aura_sessions", {
  sid: text("sid").primaryKey(),
  sess: text("sess").notNull(),
  expire: bigint("expire", { mode: "number" }).notNull(),
}, (table) => [index("aura_sessions_expire_idx").on(table.expire)]);

export const runtimeEvents = pgTable("runtime_events", {
  id: serial("id").primaryKey(),
  sequence: integer("sequence").notNull(),
  sessionId: text("session_id").notNull(),
  timestamp: timestamp("timestamp", { mode: "date" }).notNull(),
  process: text("process").notNull().default("server"),
  pid: integer("pid"),
  event: text("event").notNull(),
  message: text("message").notNull(),
  traceId: text("trace_id"),
  requestId: text("request_id"),
  source: text("source"),
  severity: text("severity").notNull().default("info"),
  data: text("data"),
});

export const userSessions = pgTable("user_sessions", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull(),
  type: text("type").notNull(), // "login", "logout"
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  createdAt: timestamp("created_at", { mode: "date" }).notNull().$defaultFn(() => new Date()),
});

export const users = pgTable("users", {
  id: serial("id").primaryKey(),
  username: text("username").notNull().unique(),
  email: text("email"),
  password: text("password").notNull(),
  role: text("role").notNull().default("barber"), // "admin", "barber", "owner"
  fingerprintId: text("fingerprint_id").unique(), // ID da digital vinculada
  enterpriseId: integer("enterprise_id"),
});

export const services = pgTable("services", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  price: integer("price").notNull(), // in cents
  imageUrl: text("image_url").notNull(),
  isActive: boolean("is_active").default(true).notNull(),
});

export const tickets = pgTable("tickets", {
  id: serial("id").primaryKey(),
  ticketNumber: integer("ticket_number").notNull(),
  serviceId: integer("service_id"),
  status: text("status").default("pending").notNull(),
  items: text("items"), // Store as JSON string since SQLite doesn't have native arrays
  createdAt: timestamp("created_at", { mode: "date" }).notNull().$defaultFn(() => new Date()),
});

export const queueState = pgTable("queue_state", {
  id: serial("id").primaryKey(),
  currentNumber: integer("current_number").default(0).notNull(), 
  servingNumber: integer("serving_number").default(0).notNull(), 
});

export const categories = pgTable("categories", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  icon: text("icon").notNull(), // Lucide icon name
  order: integer("order").notNull().default(0),
});

export const menuItems = pgTable("menu_items", {
  id: serial("id").primaryKey(),
  categoryId: integer("category_id").notNull(),
  name: text("name").notNull(),
  description: text("description").notNull(),
  price: integer("price").notNull(), // in cents
  imageUrl: text("image_url").notNull(),
  isAvailable: boolean("is_available").default(true).notNull(),
  barcode: text("barcode"), // Código de barras para busca
  codigoProduto: text("codigo_produto"), // Código interno do produto
  tags: text("tags"), // Store as JSON string
  ncm: text("ncm"), // Nomenclatura Comum do Mercosul
  cfop: text("cfop"), // Código Fiscal de Operações e Prestações
  icmsOrigem: integer("icms_origem").default(0), // 0-Nacional, 1-Estrangeira, etc
  icmsSituacaoTributaria: text("icms_st"), // CSOSN ou CST
  cest: text("cest"),
  icmsAliquota: real("icms_aliquota"), // % — configurável, sem padrão no código
  pisCst: text("pis_cst"), pisAliquota: real("pis_aliquota"),
  cofinsCst: text("cofins_cst"), cofinsAliquota: real("cofins_aliquota"),
  ipiCst: text("ipi_cst"), ipiAliquota: real("ipi_aliquota"),
  fcpAliquota: real("fcp_aliquota"),
  unitType: text("unit_type").default("unit").notNull(), // "unit" or "kg"
  rotation: integer("rotation").default(0).notNull(),
  imageScale: integer("image_scale").default(100).notNull(),
});

export const cashRegisters = pgTable("cash_register", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull(),
  openedAt: timestamp("opened_at", { mode: "date" }),
  closedAt: timestamp("closed_at", { mode: "date" }),
  openingAmount: integer("opening_amount"), // in cents
  closingAmount: integer("closing_amount"), // in cents
  difference: integer("difference"), // in cents
  status: text("status").notNull(), // "open", "closed", "closed_pending_review"
  timezone: text("timezone").notNull().default("America/Sao_Paulo"),
  enterpriseId: integer("enterprise_id"),
  terminalId: integer("terminal_id"),
  expectedAmount: integer("expected_amount"),
  countedBreakdown: jsonb("counted_breakdown"),
  zSequence: integer("z_sequence"),
  notes: text("notes"),
  reviewedAt: timestamp("reviewed_at", { mode: "date" }),
  reviewedByUserId: integer("reviewed_by_user_id"),
});

export const sales = pgTable("sales", {
  id: serial("id").primaryKey(),
  cashRegisterId: integer("cash_register_id"),
  userId: integer("user_id"),
  totalAmount: integer("total_amount").notNull(), // in cents
  customerTaxId: text("customer_tax_id"), 
  customerName: text("customer_name"),
  customerEmail: text("customer_email"),
  customerAddress: text("customer_address"), 
  customerCity: text("customer_city"),
  customerState: text("customer_state"),
  customerZip: text("customer_zip"),
  fiscalStatus: text("fiscal_status").notNull().default("pending"), 
  fiscalKey: text("fiscal_key"), 
  fiscalXml: text("fiscal_xml"), 
  fiscalError: text("fiscal_error"), 
  fiscalType: text("fiscal_type").default("NFCe"), 
  status: text("status").notNull().default("completed"),
  enterpriseId: integer("enterprise_id"),
  terminalId: integer("terminal_id"),
  grossAmount: integer("gross_amount"),
  discountAmount: integer("discount_amount").notNull().default(0),
  discountReason: text("discount_reason"),
  discountAuthorizedBy: integer("discount_authorized_by"),
  createdAt: timestamp("created_at", { mode: "date" }).notNull().$defaultFn(() => new Date()),
});

export const saleItems = pgTable("sale_items", {
  id: serial("id").primaryKey(),
  saleId: integer("sale_id").notNull(),
  itemType: text("item_type").notNull(), 
  itemId: integer("item_id").notNull(),
  quantity: integer("quantity").notNull(),
  unitPrice: integer("unit_price").notNull(), // in cents
  totalPrice: integer("total_price").notNull(), // in cents
  costTotal: integer("cost_total"), // historical total acquisition cost for this sold item, in cents
  unitType: text("unit_type").default("unit").notNull(),
  discountAmount: integer("discount_amount").notNull().default(0),
});

export const payments = pgTable("payments", {
  id: serial("id").primaryKey(),
  saleId: integer("sale_id").notNull(),
  method: text("method").notNull(), // "cash", "card", "pix"
  amount: integer("amount").notNull(), // in cents
  enterpriseId: integer("enterprise_id"),
  feeAmount: integer("fee_amount").notNull().default(0),
  netAmount: integer("net_amount"),
  brand: text("brand"),
  installments: integer("installments").notNull().default(1),
  authorizationCode: text("authorization_code"),
  nsu: text("nsu"),
  tenderedAmount: integer("tendered_amount"),
  changeAmount: integer("change_amount").notNull().default(0),
  cardKind: text("card_kind"),
  pixTxid: text("pix_txid"),
  creditCustomerId: integer("credit_customer_id"),
  createdAt: timestamp("created_at", { mode: "date" }).notNull().$defaultFn(() => new Date()),
});

export const transactions = pgTable("transactions", {
  id: serial("id").primaryKey(),
  businessType: text("business_type").notNull(), // "padaria"
  type: text("type").notNull(), // "income", "expense"
  category: text("category").notNull(), 
  description: text("description").notNull(),
  amount: integer("amount").notNull(), // in cents
  enterpriseId: integer("enterprise_id"),
  cashRegisterId: integer("cash_register_id"),
  sourceType: text("source_type"),
  sourceId: integer("source_id"),
  method: text("method"),
  affectsResult: integer("affects_result").notNull().default(1),
  createdAt: timestamp("created_at", { mode: "date" }).notNull().$defaultFn(() => new Date()),
});

export const timeClock = pgTable("time_clock", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull(),
  type: text("type").notNull(), // "in", "break_start", "break_end", "out"
  timestamp: timestamp("timestamp", { mode: "date" }).notNull().$defaultFn(() => new Date()),
  fingerprintId: text("fingerprint_id"),
  createdAt: timestamp("created_at", { mode: "date" }).notNull().$defaultFn(() => new Date()),
});

export const enterprises = pgTable("enterprises", {
  id: serial("id").primaryKey(),
  ownerId: integer("owner_id"), // usuário que criou este estabelecimento
  name: text("name").notNull(),
  businessType: text("business_type").default("barbearia"), // tipo do negócio
  taxId: text("tax_id"), 
  email: text("email"),
  phone: text("phone"),
  address: text("address"),
  city: text("city"),
  state: text("state"),
  addressProofUrl: text("address_proof_url"),
  rgFrontUrl: text("rg_front_url"),
  rgBackUrl: text("rg_back_url"),
  slug: text("slug").notNull().unique(), 
  status: text("status").notNull().default("active"), 
  createdAt: timestamp("created_at", { mode: "date" }).notNull().$defaultFn(() => new Date()),
});

export const settings = pgTable("settings", {
  id: serial("id").primaryKey(),
  enterpriseId: integer("enterprise_id"),
  siteName: text("site_name").default("Padaria").notNull(),
  logoUrl: text("logo_url").default(""),
  primaryColor: text("primary_color").default("#00FF66").notNull(), 
  secondaryColor: text("secondary_color").default("#10b981").notNull(),
  accentColor: text("accent_color").default("#00FF66").notNull(),
  backgroundColor: text("background_color").default("#0a0a0b").notNull(),
  bgImageUrl: text("bg_image_url").default(""),
  borderRadius: text("border_radius").default("1rem").notNull(),
  glassOpacity: text("glass_opacity").default("0.1").notNull(),
});

export const inventory = pgTable("inventory", {
  id: serial("id").primaryKey(),
  itemId: integer("item_id"), // Can be null for custom items
  itemType: text("item_type").notNull(), // "product", "service", or "custom"
  customName: text("custom_name"), // Name for custom items
  quantity: integer("quantity").notNull().default(0),
  unit: text("unit").notNull(), 
  itemsPerUnit: integer("items_per_unit").notNull().default(1),
  costPrice: integer("cost_price").notNull().default(0), // in cents
  salePrice: integer("sale_price"), // in cents
  barcode: text("barcode"), // Barcode or internal ID
  codigoBalanca: text("codigo_balanca"), // Scale PLU code for Urano POP-S integration
  expiryDate: timestamp("expiry_date", { mode: "date" }),
  minStock: integer("min_stock").notNull().default(5),
  imageUrl: text("image_url"), // Campo de imagem adicionado
  rotation: integer("rotation").default(0).notNull(),
  imageScale: integer("image_scale").default(100).notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).notNull().$defaultFn(() => new Date()),
});

export const inventoryLogs = pgTable("inventory_logs", {
  id: serial("id").primaryKey(),
  inventoryId: integer("inventory_id").notNull(),
  type: text("type").notNull(), // "in" or "out"
  quantity: integer("quantity").notNull(),
  reason: text("reason"),
  userId: integer("user_id").notNull(),
  createdAt: timestamp("created_at", { mode: "date" }).notNull().$defaultFn(() => new Date()),
});

export const inventoryRestocks = pgTable("inventory_restocks", {
  id: serial("id").primaryKey(),
  inventoryId: integer("inventory_id").notNull(),
  quantity: integer("quantity").notNull(),
  unit: text("unit").notNull(),
  itemsPerUnit: integer("items_per_unit").notNull().default(1),
  costPrice: integer("cost_price").notNull().default(0),
  expiryDate: timestamp("expiry_date", { mode: "date" }),
  createdAt: timestamp("created_at", { mode: "date" }).notNull().$defaultFn(() => new Date()),
});

// ─── Novo sistema Produto → Lotes ─────────────────────────────────────────────

export const products = pgTable("products", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  brand: text("brand"),
  category: text("category"),
  flavor: text("flavor"),
  unit: text("unit").notNull().default("Unidade"),
  weight: text("weight"), // ex: "500g", "1L", "2kg"
  description: text("description"),
  imageUrl: text("image_url"),
  minStock: integer("min_stock").notNull().default(5),
  salePrice: integer("sale_price"), // in cents
  salePriceUnit: text("sale_price_unit").notNull().default("unit"), // "unit" or "package"
  packageQuantity: numeric("package_quantity").default("1"), // quantity contained in one package when applicable
  emLiquidacao: boolean("em_liquidacao").default(false),
  ncm: text("ncm"),
  cfop: text("cfop"),
  icmsOrigem: integer("icms_origem").default(0),
  icmsSituacaoTributaria: text("icms_st"),
  cest: text("cest"),
  icmsAliquota: real("icms_aliquota"), // % — configurável, sem padrão no código
  pisCst: text("pis_cst"), pisAliquota: real("pis_aliquota"),
  cofinsCst: text("cofins_cst"), cofinsAliquota: real("cofins_aliquota"),
  ipiCst: text("ipi_cst"), ipiAliquota: real("ipi_aliquota"),
  fcpAliquota: real("fcp_aliquota"),
  codigoBalanca: text("codigo_balanca"),
  codigoProduto: text("codigo_produto"), // Código interno do produto
  createdAt: timestamp("created_at", { mode: "date" }).notNull().$defaultFn(() => new Date()),
  updatedAt: timestamp("updated_at", { mode: "date" }).notNull().$defaultFn(() => new Date()),
});

export const batches = pgTable("batches", {
  id: serial("id").primaryKey(),
  productId: integer("product_id").notNull(),
  // ── Identidade da variante (obrigatório por regra de negócio ERP/PDV) ────────
  sku: text("sku"),                       // Código interno/SKU exclusivo por variante
  variantName: text("variant_name"),      // Nome descritivo da variante (ex: "Coca-Cola Zero 2L")
  barcode: text("barcode"),              // Código de barras EAN/GTIN por variante
  // ── Lote / rastreabilidade ───────────────────────────────────────────────────
  batchNumber: text("batch_number"),     // Número do lote do fabricante (rastreabilidade)
  supplierCode: text("supplier_code"),   // Código do fornecedor
  supplier: text("supplier"),
  // ── Datas ────────────────────────────────────────────────────────────────────
  manufactureDate: timestamp("manufacture_date", { mode: "date" }),
  expiryDate: timestamp("expiry_date", { mode: "date" }),
  entryDate: timestamp("entry_date", { mode: "date" }).notNull().$defaultFn(() => new Date()),
  // ── Estoque e preços ─────────────────────────────────────────────────────────
  quantity: integer("quantity").notNull().default(0),
  costPrice: integer("cost_price").notNull().default(0), // in cents
  costPriceUnit: text("cost_price_unit").notNull().default("unit"), // "unit" or "package"
  salePrice: integer("sale_price"),                      // Preço de venda em centavos por variante (sobrepõe produto)
  salePriceUnit: text("sale_price_unit").notNull().default("unit"), // "unit" or "package"
  packageQuantity: numeric("package_quantity").default("1"), // quantity contained in one package when applicable
  createdAt: timestamp("created_at", { mode: "date" }).notNull().$defaultFn(() => new Date()),
});

export const batchLogs = pgTable("batch_logs", {
  id: serial("id").primaryKey(),
  productId: integer("product_id").notNull(),
  batchId: integer("batch_id"),
  type: text("type").notNull(), // "in","out","adjust","loss","cancel"
  quantity: integer("quantity").notNull(),
  reason: text("reason"),
  userId: integer("user_id").notNull(),
  createdAt: timestamp("created_at", { mode: "date" }).notNull().$defaultFn(() => new Date()),
});


export const stockSnapshots = pgTable("stock_snapshots", {
  id: serial("id").primaryKey(),
  createdAt: timestamp("created_at", { mode: "date" }).notNull().$defaultFn(() => new Date()),
  createdBy: text("created_by").notNull(),
  productsJson: text("products_json").notNull(),
  batchesJson: text("batches_json").notNull(),
  productCount: integer("product_count").notNull(),
});

export const auditEvents = pgTable("audit_events", {
  id: serial("id").primaryKey(),
  enterpriseId: integer("enterprise_id"), actorUserId: integer("actor_user_id"),
  action: text("action").notNull(), module: text("module").notNull(), entityType: text("entity_type").notNull(),
  entityId: text("entity_id"), status: text("status").notNull().default("active"),
  occurredAt: timestamp("occurred_at", { mode: "date" }).notNull().$defaultFn(() => new Date()),
  details: text("details"), oldData: text("old_data"), newData: text("new_data"), ipAddress: text("ip_address"), userAgent: text("user_agent"),
});
export type AuditEvent = typeof auditEvents.$inferSelect;

export const insertProductSchema = createInsertSchema(products, {
  name: z.string().trim().min(1, "Nome do produto é obrigatório"),
  unit: z.string().trim().min(1, "Unidade é obrigatória"),
  minStock: z.number().int().min(0, "Estoque mínimo não pode ser negativo"),
}).omit({ id: true, createdAt: true, updatedAt: true });

export const insertBatchSchema = createInsertSchema(batches, {
  quantity: z.number().positive("Quantidade deve ser maior que zero"),
  costPrice: z.number().int().min(0, "Custo não pode ser negativo"),
}).omit({ id: true, createdAt: true });
export const insertBatchLogSchema = createInsertSchema(batchLogs).omit({ id: true, createdAt: true });

export type Product       = typeof products.$inferSelect;
export type Batch         = typeof batches.$inferSelect;
export type BatchLog      = typeof batchLogs.$inferSelect;
export type InsertProduct = z.infer<typeof insertProductSchema>;
export type InsertBatch   = z.infer<typeof insertBatchSchema>;
export type InsertBatchLog = z.infer<typeof insertBatchLogSchema>;

// ─── Fim do sistema Produto → Lotes ───────────────────────────────────────────

// Helper types and schemas
export const fiscalSettings = pgTable("fiscal_settings", {
  id: serial("id").primaryKey(),
  enterpriseId: integer("enterprise_id").notNull(),
  razaoSocial: text("razao_social").notNull(),
  nomeFantasia: text("nome_fantasia").notNull(),
  cnpj: text("cnpj").notNull(),
  inscricaoEstadual: text("inscricao_estadual").notNull(),
  logradouro: text("logradouro").notNull(),
  numero: text("numero").notNull(),
  bairro: text("bairro").notNull(),
  municipio: text("municipio").notNull(),
  codigoIbge: text("codigo_ibge").notNull(),
  uf: text("uf").notNull(),
  cep: text("cep").notNull(),
  regimeTributario: text("regime_tributario").notNull(), // "1" for Simples Nacional
  cscToken: text("csc_token"),
  cscId: text("csc_id"),
  serieNfce: integer("serie_nfce").notNull().default(1),
  ultimoNumeroNfce: integer("ultimo_numero_nfce").notNull().default(0),
  ambiente: text("ambiente").notNull().default("homologacao"), // "homologacao" or "producao"
  simulacaoReal: boolean("simulacao_real").default(false).notNull(),
  certificadoA1: text("certificado_a1"), // Base64 or path
  certificadoSenha: text("certificado_senha"),
  serieContingencia: integer("serie_contingencia"), // série própria p/ contingência offline (recomendado por terminal)
  serieNfe: integer("serie_nfe").notNull().default(1),
  ultimoNumeroNfe: integer("ultimo_numero_nfe").notNull().default(0),
  taxConfig: text("tax_config"), // JSON tributos/endpoints (Fiscal > Tributos)
  certificadoTitular: text("certificado_titular"),
  certificadoValidade: text("certificado_validade"),
  certificadoSerial: text("certificado_serial"),
  printerWidth: text("printer_width").default("58mm").notNull(), // "58mm" or "80mm"
});

export const nfce = pgTable("nfce", {
  id: serial("id").primaryKey(),
  saleId: integer("sale_id").notNull(),
  numero: integer("numero").notNull(),
  serie: integer("serie").notNull(),
  chaveAcesso: text("chave_acesso").notNull(),
  xmlEnviado: text("xml_enviado"),
  xmlAutorizado: text("xml_autorizado"),
  protocolo: text("protocolo"),
  status: text("status").notNull(), // authorized, rejected, contingency
  motivo: text("motivo"),
  dataEmissao: timestamp("data_emissao", { mode: "date" }).notNull().$defaultFn(() => new Date()),
  enterpriseId: integer("enterprise_id"),
  modelo: text("modelo").default("65"),
  tpEmis: text("tp_emis").default("1"),
  cStat: text("c_stat"), recibo: text("recibo"),
  dhCont: text("dh_cont"), xJust: text("x_just"),
  allocationSource: text("allocation_source"),
  cancelProtocolo: text("cancel_protocolo"),
  qrCode: text("qr_code"), ambiente: text("ambiente"),
  valorTotal: integer("valor_total").notNull(),
});

export const fiscalEvents = pgTable("fiscal_events", {
  id: serial("id").primaryKey(),
  enterpriseId: integer("enterprise_id"), nfceId: integer("nfce_id"), saleId: integer("sale_id"),
  chaveAcesso: text("chave_acesso"), tipo: text("tipo").notNull(),
  sequencia: integer("sequencia").default(1), protocolo: text("protocolo"),
  cStat: text("c_stat"), motivo: text("motivo"), justificativa: text("justificativa"),
  xml: text("xml"), xmlRetorno: text("xml_retorno"),
  status: text("status").notNull().default("registered"),
  createdAt: integer("created_at").notNull().$defaultFn(() => Date.now()),
});

export const insertNfceSchema = createInsertSchema(nfce);
export type Nfce = typeof nfce.$inferSelect;
export type InsertNfce = z.infer<typeof insertNfceSchema>;

export const insertFiscalSettingsSchema = createInsertSchema(fiscalSettings);
export type FiscalSettings = typeof fiscalSettings.$inferSelect;
export type InsertFiscalSettings = z.infer<typeof insertFiscalSettingsSchema>;

export const insertUserSchema = createInsertSchema(users);
export const insertServiceSchema = createInsertSchema(services);
export const insertTicketSchema = createInsertSchema(tickets);
export const insertQueueStateSchema = createInsertSchema(queueState);
export const insertCategorySchema = createInsertSchema(categories);
export const insertCashRegisterSchema = createInsertSchema(cashRegisters, {
  openingAmount: z.number().transform(v => Math.round(v * 100)),
  closingAmount: z.number().transform(v => Math.round(v * 100)).optional(),
});
export const insertSaleSchema = createInsertSchema(sales);
export const insertSaleItemSchema = createInsertSchema(saleItems).omit({ saleId: true });
export const insertPaymentSchema = createInsertSchema(payments).omit({ saleId: true });
export const insertMenuItemSchema = createInsertSchema(menuItems, {
  tags: z.union([z.string(), z.array(z.string())]).optional().nullable(),
});
export const insertTransactionSchema = createInsertSchema(transactions, {
  businessType: z.string().trim().min(1, "Unidade é obrigatória"),
  type: z.enum(["income", "expense"]),
  category: z.string().trim().min(1, "Categoria é obrigatória"),
  description: z.string().trim().min(1, "Descrição é obrigatória"),
  amount: z.number().int().positive("Valor deve ser maior que zero"),
});
export const insertTimeClockSchema = createInsertSchema(timeClock);
export const insertEnterpriseSchema = createInsertSchema(enterprises);
export const insertSettingsSchema = createInsertSchema(settings);
export const insertInventorySchema = createInsertSchema(inventory, {
  costPrice: z.number().transform(v => Math.round(v * 100)),
  salePrice: z.number().transform(v => Math.round(v * 100)).optional(),
  codigoBalanca: z.string().optional().nullable(),
}).omit({ id: true, updatedAt: true });
export const insertInventoryLogSchema = createInsertSchema(inventoryLogs).omit({ id: true, createdAt: true });
export const insertInventoryRestockSchema = createInsertSchema(inventoryRestocks).omit({ id: true, createdAt: true });

export type User = typeof users.$inferSelect;
export type Service = typeof services.$inferSelect;
export type Ticket = typeof tickets.$inferSelect;
export type QueueState = typeof queueState.$inferSelect;
export type Category = typeof categories.$inferSelect;
export type MenuItem = typeof menuItems.$inferSelect;
export type CashRegister = typeof cashRegisters.$inferSelect;
export type Sale = typeof sales.$inferSelect;
export type SaleItem = typeof saleItems.$inferSelect;
export type Payment = typeof payments.$inferSelect;
export type Transaction = typeof transactions.$inferSelect;
export type TimeClock = typeof timeClock.$inferSelect;
export type Enterprise = typeof enterprises.$inferSelect;
export type Settings = typeof settings.$inferSelect;
export type Inventory = typeof inventory.$inferSelect;
export type InventoryLog = typeof inventoryLogs.$inferSelect;
export type InventoryRestock = typeof inventoryRestocks.$inferSelect;

export type InsertUser = z.infer<typeof insertUserSchema>;
export type InsertService = z.infer<typeof insertServiceSchema>;
export type InsertTicket = z.infer<typeof insertTicketSchema>;
export type InsertQueueState = z.infer<typeof insertQueueStateSchema>;
export type InsertCategory = z.infer<typeof insertCategorySchema>;
export type InsertMenuItem = z.infer<typeof insertMenuItemSchema>;
export type InsertCashRegister = z.infer<typeof insertCashRegisterSchema>;
export type InsertSale = z.infer<typeof insertSaleSchema>;
export type InsertSaleItem = z.infer<typeof insertSaleItemSchema>;
export type InsertPayment = z.infer<typeof insertPaymentSchema>;
export type InsertTransaction = z.infer<typeof insertTransactionSchema>;
export type InsertTimeClock = z.infer<typeof insertTimeClockSchema>;
export type InsertEnterprise = z.infer<typeof insertEnterpriseSchema>;
export type InsertSettings = z.infer<typeof insertSettingsSchema>;
export type InsertInventory = z.infer<typeof insertInventorySchema>;
export type InsertInventoryLog = z.infer<typeof insertInventoryLogSchema>;
export type InsertInventoryRestock = z.infer<typeof insertInventoryRestockSchema>;
export type UserSession = typeof userSessions.$inferSelect;
export type CreateServiceRequest = Omit<InsertService, "id">;
export type UpdateServiceRequest = Partial<CreateServiceRequest>;
export type LoginRequest = z.infer<typeof insertUserSchema>;
