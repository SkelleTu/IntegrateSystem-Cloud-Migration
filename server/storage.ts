import { db, dbRemote, dbLocal, multiWrite, localSqlite, persistLocalSqlite, getAllDatabases, tursoClient } from "./db.js";
import { neonDb, neonPool } from "./neon-db.js";
import { scheduleAutoBackup } from "./backup.js";
import {
  users, services, tickets, queueState, categories, menuItems,
  cashRegisters, sales, saleItems, payments, transactions,
  inventory, inventoryLogs, inventoryRestocks, settings, enterprises, timeClock,
  userSessions, fiscalSettings, nfce,
  products, batches, batchLogs, stockSnapshots,
} from "../shared/schema.js";
import type {
  User, InsertUser, Service, InsertService, UpdateServiceRequest, Ticket, InsertTicket,
  QueueState, InsertQueueState, Category, InsertCategory, MenuItem, InsertMenuItem,
  CashRegister, InsertCashRegister, Sale, InsertSale, SaleItem, InsertSaleItem,
  Payment, InsertPayment, Transaction, Inventory, InsertInventory, InventoryLog,
  InsertInventoryLog, InventoryRestock, InsertInventoryRestock, Settings, Enterprise,
  InsertEnterprise, TimeClock, InsertTimeClock, UserSession, FiscalSettings,
  InsertFiscalSettings, Nfce, InsertNfce, Product, InsertProduct, Batch, InsertBatch,
  BatchLog, InsertBatchLog,
} from "../shared/schema.js";
import { eq, desc, asc, and, isNull, gte, lte, or, sql, like, gt, ne, getTableName } from "drizzle-orm";
import { runtimeEvent } from "./runtimeMonitor";

// sql.js rejects undefined bind values. Remove only undefined optional fields before writes.
function withoutUndefined<T extends Record<string, any>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}


// ─── Leitura legada/autoritativa (P0 telas zeradas, 14/12/2026) ────────────
// O checkpoint restaurado guarda os dados reais em tabelas legadas
// (financial_transactions, inventory_batches) e created_at em segundos
// inteiros, enquanto as telas leem transactions/batches via Drizzle
// pg-schema (timestamp Date). Resultado: Financeiro/Relatórios/Estoque
// zerados com ~786 mil registros no banco. As leituras abaixo caem para o
// SQLite autoritativo bruto quando a consulta Drizzle volta vazia/falha, e
// o filtro de período é aplicado em JS com data normalizada.
function rawTableRows(table: string): any[] {
  try {
    const res = localSqlite.exec(`SELECT * FROM "${table}"`);
    if (!res?.length) return [];
    const cols: string[] = res[0].columns;
    return res[0].values.map((v: any[]) => {
      const row: any = {};
      cols.forEach((c, i) => {
        const camel = c.replace(/_([a-z0-9])/g, (_m, ch) => ch.toUpperCase());
        row[camel] = v[i];
        if (!(c in row)) row[c] = v[i];
      });
      return row;
    });
  } catch { return []; }
}
function toEpochMs(value: any): number | null {
  if (value == null) return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  if (typeof value === "number") return value < 1e11 ? value * 1000 : value;
  const n = Number(value);
  if (Number.isFinite(n) && String(value).trim() !== "") return n < 1e11 ? n * 1000 : n;
  const t = Date.parse(String(value));
  return Number.isFinite(t) ? t : null;
}
function normalizeRowDates(row: any): any {
  for (const k of ["createdAt", "updatedAt", "expiryDate", "openedAt", "closedAt"]) {
    if (k in row) { const ms = toEpochMs(row[k]); row[k] = ms == null ? null : new Date(ms); }
  }
  return row;
}
function inPeriod(row: any, filters: { startDate?: Date; endDate?: Date }): boolean {
  const ms = toEpochMs(row.createdAt);
  if (ms == null) return !filters.startDate && !filters.endDate;
  if (filters.startDate && ms < filters.startDate.getTime()) return false;
  if (filters.endDate && ms > filters.endDate.getTime()) return false;
  return true;
}

function timeZoneParts(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const values = Object.fromEntries(parts.filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
  return {
    year: Number(values.year),
    month: Number(values.month),
    day: Number(values.day),
  };
}

function timeZoneOffsetMinutes(date: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const values = Object.fromEntries(parts.filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
  const asUtc = Date.UTC(
    Number(values.year),
    Number(values.month) - 1,
    Number(values.day),
    Number(values.hour),
    Number(values.minute),
    Number(values.second),
  );
  return (asUtc - date.getTime()) / 60000;
}

function zonedMidnightUtc(year: number, month: number, day: number, timeZone: string): Date {
  let guess = Date.UTC(year, month - 1, day);
  for (let attempt = 0; attempt < 4; attempt++) {
    guess = Date.UTC(year, month - 1, day) - timeZoneOffsetMinutes(new Date(guess), timeZone) * 60_000;
  }
  return new Date(guess);
}

// Helper de escrita no banco autoritativo ativo.
// Em modo Neon/Turso, getAllDatabases() contém apenas o banco remoto; SQLite local
// não é tratado como réplica de dados comerciais nem como backup de produção.
// O backup remoto precisa ser implementado separadamente antes de habilitar exports.
async function dualWrite(operation: (database: any) => Promise<any>) {
  const result = await multiWrite(operation);
  scheduleAutoBackup(); // salva snapshot JSON automaticamente
  return result;
}

async function dualWriteTransaction(operation: (database: any) => Promise<any>) {
  return dualWrite((database) => {
    if (typeof database.transaction !== "function") throw new Error("O banco ativo não oferece transações; operação crítica cancelada.");
    return database.transaction((transaction: any) => operation(transaction));
  });
}


// Generate one identifier shared by all active databases before mirrored inserts.
async function nextSharedId(table: any): Promise<number> {
  if (neonPool && dbRemote) {
    const tableName = getTableName(table);
    const result = await neonPool.query(
      "SELECT nextval(pg_get_serial_sequence($1, 'id')) AS id",
      [`public.${tableName}`],
    );
    const allocatedId = Number(result.rows[0]?.id);
    if (!Number.isSafeInteger(allocatedId) || allocatedId <= 0) {
      throw new Error(`Não foi possível reservar um ID PostgreSQL para a tabela ${tableName}.`);
    }
    return allocatedId;
  }
  const maxima = await Promise.all(getAllDatabases().map(async (database) => {
    const rows = await database.select({ id: table.id }).from(table).orderBy(desc(table.id)).limit(1);
    const value = Number(rows[0]?.id ?? 0);
    return Number.isSafeInteger(value) && value > 0 ? value : 0;
  }));
  return Math.max(0, ...maxima) + 1;
}

async function getBusinessTypeForUser(database: any, userId: number | null | undefined): Promise<string> {
  if (!userId) return "outro";
  const [user] = await database.select({ enterpriseId: users.enterpriseId })
    .from(users).where(eq(users.id, userId)).limit(1);
  if (!user?.enterpriseId) return "outro";
  const [enterprise] = await database.select({ businessType: enterprises.businessType })
    .from(enterprises).where(eq(enterprises.id, user.enterpriseId)).limit(1);
  return String(enterprise?.businessType || "outro");
}

/** Delta de gaveta das movimentações (sangria/suprimento/...) de um caixa. */
function cashierMovementsDelta(registerId: number): number {
  try {
    const row = localSqlite.exec(
      "SELECT COALESCE(SUM(drawer_sign * amount_cents),0) FROM cashier_movements WHERE cash_register_id=? AND status='active'",
      [registerId])[0]?.values?.[0];
    return Number(row?.[0] || 0);
  } catch { return 0; } // tabela ainda não criada: comportamento legado
}

/** Config do caixa permite vender sem estoque? (lê direto p/ não criar ciclo) */
function cashierAllowsSaleWithoutStock(enterpriseId: number | null | undefined): boolean {
  try {
    const row = localSqlite.exec(
      "SELECT config FROM cashier_settings WHERE enterprise_id=? AND terminal_id IS NULL",
      [Number(enterpriseId || 0)])[0]?.values?.[0];
    return row ? JSON.parse(String(row[0]))?.allowSaleWithoutStock === true : false;
  } catch { return false; }
}

export interface IStorage {
  // Enterprise
  getEnterprises(): Promise<Enterprise[]>;
  getEnterprise(id: number): Promise<Enterprise | undefined>;
  getEnterpriseBySlug(slug: string): Promise<Enterprise | undefined>;
  getEnterprisesByOwner(ownerId: number): Promise<Enterprise[]>;
  createEnterprise(enterprise: InsertEnterprise, adminData?: any): Promise<Enterprise>;
  createAndActivateEnterprise(ownerId: number, enterprise: InsertEnterprise): Promise<Enterprise>;
  updateEnterprise(id: number, update: Partial<Enterprise>): Promise<Enterprise>;
  deleteEnterprise(id: number): Promise<void>;

  // User
  getUser(id: number): Promise<User | undefined>;
  getUserByUsername(username: string): Promise<User | undefined>;
  createUser(user: InsertUser): Promise<User>;
  updateUser(id: number, update: Partial<User>): Promise<User>;

  // Services
  getServices(): Promise<Service[]>;
  getService(id: number): Promise<Service | undefined>;
  createService(service: InsertService): Promise<Service>;
  updateService(id: number, service: UpdateServiceRequest): Promise<Service>;
  deleteService(id: number): Promise<void>;

  // User Management
  getUsers(): Promise<User[]>;
  deleteUser(id: number): Promise<void>;

  // Queue & Tickets
  getQueueState(): Promise<QueueState>;
  updateQueueState(state: Partial<QueueState>): Promise<QueueState>;
  createTicket(ticket: InsertTicket): Promise<Ticket>;
  getTicketByNumber(number: number): Promise<Ticket | undefined>;
  getLatestTicket(): Promise<Ticket | undefined>;

  // Digital Menu
  getCategories(): Promise<Category[]>;
  createCategory(category: InsertCategory): Promise<Category>;
  getMenuItems(): Promise<MenuItem[]>;
  getMenuItemsByCategory(categoryId: number): Promise<MenuItem[]>;
  createMenuItem(item: InsertMenuItem): Promise<MenuItem>;

  // Cashier
  getOpenCashRegister(userId: number): Promise<CashRegister | undefined>;
  getPendingCashRegisterReviews(userId: number): Promise<CashRegister[]>;
  openCashRegister(register: InsertCashRegister): Promise<CashRegister>;
  closeCashRegister(id: number, closingAmount: number): Promise<CashRegister>;
  reviewCashRegister(id: number, closingAmount: number, reviewerUserId: number): Promise<CashRegister>;
  autoCloseExpiredCashRegisters(now?: Date): Promise<CashRegister[]>;
  createSale(sale: InsertSale, items: InsertSaleItem[], paymentsData: InsertPayment[], creditContext?: { customerId: number; enterpriseId: number }): Promise<Sale>;
  getSales(filters: { startDate?: Date; endDate?: Date }): Promise<Sale[]>;
  cancelSale(id: number): Promise<Sale>;

  // Financial Transactions
  getTransactions(filters: { startDate?: Date; endDate?: Date }): Promise<Transaction[]>;
  createTransaction(transaction: any): Promise<Transaction>;
  deleteTransaction(id: number): Promise<void>;
  
  // Inventory
  getInventory(): Promise<Inventory[]>;
  getInventoryItem(id: number): Promise<Inventory | undefined>;
  getInventoryItemByBarcode(barcode: string): Promise<Inventory | undefined>;
  updateInventory(id: number, quantity: number): Promise<Inventory>;
  deleteInventoryItem(id: number): Promise<void>;
  upsertInventory(data: any): Promise<Inventory>;
  createInventoryLog(log: InsertInventoryLog): Promise<InventoryLog>;
  updateTicketItems(id: number, items: string[]): Promise<Ticket>;

  // Time Clock
  getTimeClockHistory(userId: number): Promise<TimeClock[]>;
  getLatestTimeClock(userId: number): Promise<TimeClock | undefined>;
  createTimeClock(data: InsertTimeClock): Promise<TimeClock>;
  updateTimeClock(id: number, data: Partial<TimeClock>): Promise<TimeClock>;

  // Settings
  getSettings(enterpriseId?: number): Promise<Settings>;
  updateSettings(update: Partial<Settings>): Promise<Settings>;
  
  // User Sessions
  logUserSession(data: { userId: number; type: string; ipAddress?: string; userAgent?: string }): Promise<UserSession>;
  getAdminMonitoringData(): Promise<{ 
    sessions: (UserSession & { username: string })[], 
    enterprises: Enterprise[] 
  }>;

  // Fiscal
  getFiscalSettings(enterpriseId: number): Promise<FiscalSettings | undefined>;
  upsertFiscalSettings(settings: InsertFiscalSettings): Promise<FiscalSettings>;
  getLogsFiscais(enterpriseId: number): Promise<any[]>;
  updateSaleFiscal(id: number, update: Partial<Pick<Sale, 'fiscalStatus' | 'fiscalKey' | 'fiscalXml' | 'fiscalError' | 'fiscalType'>>): Promise<Sale>;
  getSale(id: number): Promise<Sale | undefined>;
  getSaleItems(saleId: number): Promise<SaleItem[]>;
  getPayments(saleId: number): Promise<Payment[]>;
  getNextNfceNumber(enterpriseId: number): Promise<number>;
  createNfce(data: InsertNfce): Promise<Nfce>;
  getNfceHistory(enterpriseId: number): Promise<Nfce[]>;
  getNfce(id: number): Promise<Nfce | undefined>;
  
  // New Methods for Reports
  getCashRegisters(filters: { startDate?: Date; endDate?: Date }): Promise<CashRegister[]>;
  getSalesByRegisterId(registerId: number): Promise<Sale[]>;
  
  getAllInventoryRestocks(): Promise<InventoryRestock[]>;
  getInventoryRestocks(inventoryId: number): Promise<InventoryRestock[]>;
  restockInventory(id: number, data: any): Promise<Inventory>;
  updateMenuItem(id: number, update: Partial<MenuItem>): Promise<MenuItem>;
  getInventoryItemByCodigoBalanca(codigoBalanca: string): Promise<Inventory | undefined>;
  getMenuItemByCodigoBalanca(codigoBalanca: string): Promise<MenuItem | undefined>;

  // Produto → Lotes
  getProducts(): Promise<(Product & { totalQuantity: number; nearestExpiry: Date | null })[]>;
  getProduct(id: number): Promise<Product | undefined>;
  findDuplicateProduct(data: { name: string; brand?: string; flavor?: string; weight?: string; category?: string }): Promise<Product | undefined>;
  createProduct(data: InsertProduct): Promise<Product>;
  updateProduct(id: number, data: Partial<InsertProduct>): Promise<Product>;
  deleteProduct(id: number): Promise<void>;
  clearAllProducts(clearedBy: string): Promise<void>;
  zeroAllBatchQuantities(zeroedBy: string): Promise<number>;
  getLatestStockSnapshot(): Promise<{ id: number; createdAt: Date; createdBy: string; productCount: number } | null>;
  restoreStockSnapshot(): Promise<{ productsRestored: number }>;
  getProductBatches(productId: number): Promise<Batch[]>;
  createBatch(data: InsertBatch): Promise<Batch>;
  updateBatch(id: number, data: Partial<InsertBatch>): Promise<Batch>;
  deleteBatch(id: number): Promise<void>;
  searchProducts(q: string): Promise<(Product & { totalQuantity: number; nearestExpiry: Date | null })[]>;
  deductBatchesFefo(productId: number, qty: number, userId: number, reason: string): Promise<void>;
  getBatchLogs(productId: number): Promise<BatchLog[]>;
  createBatchLog(data: InsertBatchLog): Promise<BatchLog>;
  findProductByVariantSku(sku: string): Promise<(Product & { totalQuantity: number; nearestExpiry: Date | null; matchedBatch?: Batch }) | null>;
}

export class DatabaseStorage implements IStorage {
  private lastAction: string = "Sistema iniciado";

  private logAction(action: string) {
    this.lastAction = `${action} em ${new Date().toLocaleTimeString('pt-BR')}`;
    console.log(`[DB ACTION]: ${this.lastAction}`);
    runtimeEvent("db-action", action, { phase: "database", operation: action });
  }

  getLastAction(): string {
    return this.lastAction;
  }

  async getEnterprises(): Promise<Enterprise[]> {
    this.logAction("Consulta de instituições");
    return await db.select().from(enterprises);
  }

  async getEnterprise(id: number): Promise<Enterprise | undefined> {
    this.logAction(`Consulta instituição ID:${id}`);
    const [enterprise] = await db.select().from(enterprises).where(eq(enterprises.id, id));
    return enterprise;
  }

  async getEnterpriseBySlug(slug: string): Promise<Enterprise | undefined> {
    this.logAction(`Busca instituição por slug: ${slug}`);
    const [enterprise] = await db.select().from(enterprises).where(eq(enterprises.slug, slug));
    return enterprise;
  }

  async getEnterprisesByOwner(ownerId: number): Promise<Enterprise[]> {
    this.logAction(`Busca estabelecimentos do usuário ID:${ownerId}`);
    return await db.select().from(enterprises).where(eq(enterprises.ownerId, ownerId));
  }

  async updateUser(id: number, update: Partial<User>): Promise<User> {
    this.logAction(`Atualização usuário ID:${id}`);
    const [updated] = await dualWrite(async (database: any) => {
      await database.update(users).set(update).where(eq(users.id, id));
      const [rec] = await database.select().from(users).where(eq(users.id, id));
      return rec;
    });
    return updated;
  }

  async createEnterprise(enterprise: InsertEnterprise, adminData?: any): Promise<Enterprise> {
    this.logAction(`Criação de instituição: ${enterprise.name}`);
    const sharedEnterpriseId = await nextSharedId(enterprises);
    const sharedAdminId = adminData ? await nextSharedId(users) : undefined;

    return await dualWrite(async (database: any) => {
      await database.insert(enterprises).values({ ...enterprise, id: sharedEnterpriseId } as any);
      const [newEnterprise] = await database.select().from(enterprises)
        .where(eq(enterprises.id, sharedEnterpriseId)).limit(1);
      if (!newEnterprise) {
        throw new Error("Não foi possível verificar a instituição recém-criada.");
      }

      await database.insert(settings).values({ enterpriseId: newEnterprise.id });
      if (adminData) {
        await database.insert(users).values({
          ...adminData,
          id: sharedAdminId,
          enterpriseId: newEnterprise.id,
          role: "admin",
        } as any);
      }
      return newEnterprise;
    });
  }


  // Atomically create and activate an establishment. Locking the owner row
  // serializes concurrent submissions; an identical retry reuses its result.
  async createAndActivateEnterprise(ownerId: number, enterprise: InsertEnterprise): Promise<Enterprise> {
    this.logAction(`Criação e ativação de estabelecimento: ${enterprise.name}`);
    return await dualWriteTransaction(async (database: any) => {
      // sql.js does not implement PostgreSQL row-locking clauses (.for("update")).
      // Keep this operation inside the SQLite transaction and rely on its serialized writer.
      const [owner] = await database.select({ id: users.id }).from(users)
        .where(eq(users.id, ownerId)).limit(1);
      if (!owner) throw new Error("Conta master não encontrada para ativação do estabelecimento.");

      const [existing] = await database.select().from(enterprises)
        .where(and(
          eq(enterprises.ownerId, ownerId),
          eq(enterprises.name, enterprise.name),
          enterprise.taxId ? eq(enterprises.taxId, enterprise.taxId) : isNull(enterprises.taxId),
        )).limit(1);

      if (existing) {
        await database.update(users).set({ enterpriseId: existing.id }).where(eq(users.id, ownerId));
        return existing;
      }

      const owned = await database.select({ id: enterprises.id }).from(enterprises)
        .where(eq(enterprises.ownerId, ownerId));
      if (owned.length >= 5) throw new Error("Limite de 5 estabelecimentos por conta atingido.");

      const baseSlug = enterprise.slug;
      let slug = baseSlug;
      let attempt = 1;
      while (true) {
        const [taken] = await database.select({ id: enterprises.id }).from(enterprises)
          .where(eq(enterprises.slug, slug)).limit(1);
        if (!taken) break;
        slug = `${baseSlug}-${attempt++}`;
      }

      const id = await nextSharedId(enterprises);
      await database.insert(enterprises).values({ ...enterprise, id, slug } as any);
      await database.insert(settings).values({ enterpriseId: id });
      await database.update(users).set({ enterpriseId: id }).where(eq(users.id, ownerId));

      const [created] = await database.select().from(enterprises)
        .where(eq(enterprises.id, id)).limit(1);
      if (!created) throw new Error("Não foi possível confirmar o estabelecimento criado.");
      return created;
    });
  }

  async updateEnterprise(id: number, update: Partial<Enterprise>): Promise<Enterprise> {
    this.logAction(`Atualização instituição ID:${id}`);
    await db.update(enterprises).set(update).where(eq(enterprises.id, id));
      const [updated] = await db.select().from(enterprises).where(eq(enterprises.id, id));
    return updated;
  }

  async deleteEnterprise(id: number): Promise<void> {
    this.logAction(`Exclusão instituição ID:${id}`);
    await db.delete(settings).where(eq(settings.enterpriseId, id));
    await db.delete(enterprises).where(eq(enterprises.id, id));
  }

  async getUser(id: number): Promise<User | undefined> {
    this.logAction(`Consulta usuário ID:${id}`);
    const [user] = await db.select().from(users).where(eq(users.id, id));
    return user;
  }

  async getUserByUsername(username: string): Promise<User | undefined> {
    this.logAction(`Login/Busca usuário: ${username}`);
    const [user] = await db.select().from(users).where(eq(users.username, username));
    return user;
  }

  async createUser(user: InsertUser): Promise<User> {
    this.logAction(`Novo usuário cadastrado: ${user.username}`);
    const sharedUserId = await nextSharedId(users);
    return await dualWrite(async (database) => {
      const email = String((user as any).email || `aura-user-${sharedUserId}@localhost.invalid`).trim();
      let newUser: any;
      if (database === dbRemote && tursoClient) {
        // Use an explicit SQL insert for Turso's legacy users table. This avoids
        // Drizzle silently omitting columns when the remote table has evolved
        // independently from the shared SQLite schema.
        const schemaResult = await tursoClient.execute({ sql: 'PRAGMA table_info("users")' });
        const schemaRows = schemaResult.rows as any[];
        const remoteColumns = new Map(schemaRows.map((row: any) => [
          String(row.name ?? row[1]),
          { notNull: Number(row.notnull ?? row[3]) === 1, defaultValue: row.dflt_value ?? row[4] ?? null },
        ]));
        const availableValues: Record<string, any> = {
          id: String(sharedUserId),
          username: user.username,
          email,
          password: user.password,
          role: user.role || "barber",
          fingerprint_id: (user as any).fingerprintId ?? null,
          enterprise_id: (user as any).enterpriseId ?? null,
        };
        const now = Date.now();
        const legacyRequiredValues: Record<string, any> = {
          password_hash: user.password,
          nome_completo: (user as any).nomeCompleto || user.username,
          cpf: (user as any).cpf || `PENDENTE-${sharedUserId}`,
          telefone: (user as any).telefone || `PENDENTE-${sharedUserId}`,
          endereco: (user as any).endereco || "Não informado",
          cidade: (user as any).cidade || "Não informado",
          estado: (user as any).estado || "Não informado",
          cep: (user as any).cep || "Não informado",
          chave_pix: (user as any).chavePix || "Não configurada",
          tipo_chave_pix: (user as any).tipoChavePix || "não configurado",
          telefone_verificado: 0,
          conta_aprovada: 0,
          aprovada_por: null,
          aprovada_em: null,
          documentos_verificados: 0,
          documentos_aprovados_em: null,
          is_admin: user.role === "admin" ? 1 : 0,
          senha_fallback: null,
          usar_senha_fallback: 0,
          biometria_configurada: 0,
          saldo: 0,
          deposito_data: null,
          rendimento_saque_automatico: 0,
          codigo_verificacao: null,
          codigo_expires_at: null,
          password_reset_token: null,
          password_reset_token_expires_at: null,
          created_at: now,
          updated_at: now,
        };
        for (const [name, meta] of remoteColumns.entries()) {
          if (meta.notNull && meta.defaultValue === null && !(name in availableValues) && name in legacyRequiredValues) {
            availableValues[name] = legacyRequiredValues[name];
          }
        }
        const missingRequired = [...remoteColumns.entries()]
          .filter(([name, meta]) => meta.notNull && meta.defaultValue === null && !(name in availableValues))
          .map(([name]) => name);
        if (missingRequired.length) {
          throw new Error("Turso users table has unsupported required columns: " + missingRequired.join(", "));
        }
        const columns = Object.keys(availableValues).filter((name) => remoteColumns.has(name));
        const quotedColumns = columns.map((name) => '"' + name.replace(/"/g, '""') + '"').join(", ");
        const placeholders = columns.map(() => "?").join(", ");
        await tursoClient.execute({
          sql: `INSERT INTO users (${quotedColumns}) VALUES (${placeholders})`,
          args: columns.map((name) => availableValues[name]),
        });
        const verification = await tursoClient.execute({
          sql: "SELECT * FROM users WHERE username = ? LIMIT 1",
          args: [user.username],
        });
        newUser = verification.rows[0] as any;
      } else {
        await database.insert(users).values({ ...user, email, id: sharedUserId } as any);
        const [localUser] = await database.select().from(users)
          .where(eq(users.id, sharedUserId)).limit(1);
        newUser = localUser;
      }
      if (!newUser) throw new Error(`Não foi possível verificar o usuário recém-criado: ${user.username}`);
      return newUser;
    });
  }

  async getServices(): Promise<Service[]> {
    this.logAction("Consulta lista de serviços");
    return await db.select().from(services).where(eq(services.isActive, true));
  }

  async getService(id: number): Promise<Service | undefined> {
    this.logAction(`Consulta serviço ID:${id}`);
    const [service] = await db.select().from(services).where(eq(services.id, id));
    return service;
  }

  async createService(service: InsertService): Promise<Service> {
    this.logAction(`Criação de serviço: ${service.name}`);
    return await dualWrite(async (database) => {
      const [newService] = await database.insert(services).values(service).returning();
      return newService;
    });
  }

  async updateService(id: number, update: UpdateServiceRequest): Promise<Service> {
    this.logAction(`Atualização serviço ID:${id}`);
    return await dualWrite(async (database) => {
      await database.update(services).set(update).where(eq(services.id, id));
      const [updated] = await database.select().from(services).where(eq(services.id, id));
      return updated;
    });
  }

  async deleteService(id: number): Promise<void> {
    this.logAction(`Desativação serviço ID:${id}`);
    await dualWrite(async (database) => {
      await database.update(services).set({ isActive: false }).where(eq(services.id, id));
    });
  }

  async getUsers(): Promise<User[]> {
    this.logAction("Consulta lista de usuários");
    return await db.select().from(users);
  }

  async deleteUser(id: number): Promise<void> {
    this.logAction(`Exclusão usuário ID:${id}`);
    await db.delete(users).where(eq(users.id, id));
  }
  async getQueueState(): Promise<QueueState> {
    this.logAction("Consulta estado da fila");
    let [state] = await db.select().from(queueState);
    if (!state) {
      [state] = await db.insert(queueState).values({ currentNumber: 0, servingNumber: 0 }).returning();
    }
    return state;
  }

  async updateQueueState(update: Partial<QueueState>): Promise<QueueState> {
    this.logAction("Atualização da fila");
    let [state] = await db.select().from(queueState);
    if (!state) {
      [state] = await db.insert(queueState).values({ currentNumber: 0, servingNumber: 0 }).returning();
    }
    await db.update(queueState)
      .set(update)
      .where(eq(queueState.id, state.id));
    const [updated] = await db.select().from(queueState).where(eq(queueState.id, state.id));
    return updated;
  }

  async createTicket(ticket: InsertTicket): Promise<Ticket> {
    this.logAction(`Novo ticket gerado: #${ticket.ticketNumber}`);
    return await dualWrite(async (database) => {
      const [newTicket] = await database.insert(tickets).values(ticket).returning();
      return newTicket;
    });
  }

  async getTicketByNumber(number: number): Promise<Ticket | undefined> {
    this.logAction(`Busca ticket #${number}`);
    const [ticket] = await db.select().from(tickets).where(and(eq(tickets.ticketNumber, number), eq(tickets.status, "pending"))).orderBy(desc(tickets.createdAt)).limit(1);
    if (ticket && typeof ticket.items === 'string') {
      try {
        (ticket as any).items = JSON.parse(ticket.items);
      } catch (e) {
        (ticket as any).items = [];
      }
    } else if (ticket && !ticket.items) {
      (ticket as any).items = [];
    }
    return ticket;
  }

  async getLatestTicket(): Promise<Ticket | undefined> {
    this.logAction("Consulta último ticket");
    const [ticket] = await db.select().from(tickets).orderBy(desc(tickets.createdAt)).limit(1);
    if (ticket && typeof ticket.items === 'string') {
      try {
        (ticket as any).items = JSON.parse(ticket.items);
      } catch (e) {
        (ticket as any).items = [];
      }
    } else if (ticket && !ticket.items) {
      (ticket as any).items = [];
    }
    return ticket;
  }

  async getCategories(): Promise<Category[]> {
    this.logAction("Consulta categorias menu");
    return await db.select().from(categories).orderBy(asc(categories.order));
  }

  async createCategory(category: InsertCategory): Promise<Category> {
    this.logAction(`Nova categoria: ${category.name}`);
    return await dualWrite(async (database) => {
      const [newCategory] = await database.insert(categories).values(category).returning();
      return newCategory;
    });
  }

  async getMenuItems(): Promise<MenuItem[]> {
    this.logAction("Consulta itens menu");
    const items = await db.select().from(menuItems).where(eq(menuItems.isAvailable, true));
    return items;
  }

  async getMenuItemsByCategory(categoryId: number): Promise<MenuItem[]> {
    this.logAction(`Busca itens categoria ID:${categoryId}`);
    return await db.select().from(menuItems).where(eq(menuItems.categoryId, categoryId));
  }

  async createMenuItem(item: InsertMenuItem): Promise<MenuItem> {
    this.logAction(`Novo item menu: ${item.name}`);
    const itemToInsert = {
      ...item,
      tags: Array.isArray(item.tags) ? JSON.stringify(item.tags) : item.tags
    };
    const [newItem] = await db.insert(menuItems).values(itemToInsert).returning();
    return newItem;
  }

  // Cashier
  async getOpenCashRegister(userId: number): Promise<CashRegister | undefined> {
    this.logAction(`Verificação caixa aberto usuário ID:${userId}`);
    // A verificação é defensiva: mesmo que o serviço principal tenha dormido,
    // o primeiro acesso depois da virada do dia encerra o caixa no instante
    // lógico da meia-noite do fuso em que ele foi aberto.
    await this.autoCloseExpiredCashRegisters();
    const [register] = await db.select()
      .from(cashRegisters)
      .where(and(eq(cashRegisters.userId, userId), eq(cashRegisters.status, "open"), isNull(cashRegisters.closedAt)));
    return register;
  }

  async getPendingCashRegisterReviews(userId: number): Promise<CashRegister[]> {
    const [user] = await db.select({ enterpriseId: users.enterpriseId })
      .from(users).where(eq(users.id, userId)).limit(1);
    if (!user?.enterpriseId) return [];
    const rows = await db.select({ register: cashRegisters })
      .from(cashRegisters)
      .innerJoin(users, eq(users.id, cashRegisters.userId))
      .where(and(
        eq(cashRegisters.status, "closed_pending_review"),
        eq(users.enterpriseId, user.enterpriseId),
      ))
      .orderBy(desc(cashRegisters.closedAt));
    return rows.map((row: { register: CashRegister }) => row.register);
  }

  async autoCloseExpiredCashRegisters(now = new Date()): Promise<CashRegister[]> {
    const openRegisters = await db.select().from(cashRegisters)
      .where(and(eq(cashRegisters.status, "open"), isNull(cashRegisters.closedAt)));
    const closed: CashRegister[] = [];

    for (const register of openRegisters) {
      const timeZone = String((register as any).timezone || "America/Sao_Paulo");
      let openedAt = register.openedAt ? new Date(register.openedAt) : null;
      if (!openedAt || Number.isNaN(openedAt.getTime())) continue;

      const openedLocal = timeZoneParts(openedAt, timeZone);
      const midnightAfterOpening = zonedMidnightUtc(
        openedLocal.year,
        openedLocal.month,
        openedLocal.day + 1,
        timeZone,
      );

      if (now.getTime() < midnightAfterOpening.getTime()) continue;

      await dualWriteTransaction(async (database) => {
        const [current] = await database.select().from(cashRegisters)
          .where(eq(cashRegisters.id, register.id)).limit(1);
        if (!current || current.status !== "open" || current.closedAt) return current;

        await database.update(cashRegisters).set({
          closedAt: midnightAfterOpening,
          status: "closed_pending_review",
          closingAmount: null,
          difference: null,
        }).where(eq(cashRegisters.id, register.id));

        runtimeEvent("cash-register-auto-closed", `Caixa #${register.id} fechado automaticamente na meia-noite`, {
          phase: "cash",
          cashRegisterId: register.id,
          userId: register.userId,
          timezone: timeZone,
          closedAt: midnightAfterOpening.toISOString(),
          reviewRequired: true,
        });

        const [updated] = await database.select().from(cashRegisters)
          .where(eq(cashRegisters.id, register.id)).limit(1);
        return updated;
      }).then((updated) => {
        if (updated) closed.push(updated as CashRegister);
      });
    }

    return closed;
  }

  async openCashRegister(register: InsertCashRegister): Promise<CashRegister> {
    this.logAction(`Abertura de caixa usuário ID:${register.userId}`);
    const sharedRegisterId = await nextSharedId(cashRegisters);
    return await dualWriteTransaction(async (database) => {
      const [existingRegister] = await database.select().from(cashRegisters)
        .where(and(eq(cashRegisters.userId, register.userId), isNull(cashRegisters.closedAt))).limit(1);
      if (existingRegister) throw new Error("Já existe um caixa aberto para este usuário.");
      const [newRegister]: any[] = await database.insert(cashRegisters).values({
        ...register,
        id: sharedRegisterId,
        timezone: String((register as any).timezone || "America/Sao_Paulo"),
      } as any).returning();
      if (!newRegister) throw new Error("Não foi possível obter o caixa recém-aberto.");
      runtimeEvent("cash-register-opened", `Caixa #${newRegister.id} aberto`, {
        phase: "cash", cashRegisterId: newRegister.id, userId: register.userId,
        openingAmount: newRegister.openingAmount ?? 0,
      });
      
      // Opening cash is a float, not revenue. It belongs to cash reconciliation only.
      return newRegister;
    });
  }

  async closeCashRegister(id: number, closingAmount: number): Promise<CashRegister> {
    this.logAction(`Fechamento de caixa ID:${id}`);
    return await dualWriteTransaction(async (database) => {
      const [register] = await database.select().from(cashRegisters).where(eq(cashRegisters.id, id));
      if (!register) throw new Error("Caixa não encontrado");
      if (register.status === "closed" || register.closedAt) return register;

      const salesList = await database.select().from(sales).where(eq(sales.cashRegisterId, id));
      const completedSales = salesList.filter((s: any) => s.status === "completed");
      const cashPayments = await Promise.all(
        completedSales.map(async (sale: any) => {
          const salePayments = await database
            .select()
            .from(payments)
            .where(and(eq(payments.saleId, sale.id), eq(payments.method, "cash")));
          return salePayments.reduce((sum: number, payment: any) => sum + Number(payment.amount || 0), 0);
        })
      );
      const totalCashSales = cashPayments.reduce((sum, amount) => sum + amount, 0);
      const expectedAmount = (register.openingAmount || 0) + totalCashSales + cashierMovementsDelta(id);
      const difference = closingAmount - expectedAmount;

      await database.update(cashRegisters)
        .set({
          closingAmount,
          expectedAmount,
          difference,
          closedAt: new Date(),
          status: "closed"
        })
        .where(eq(cashRegisters.id, id));
      const [updated] = await database.select().from(cashRegisters).where(eq(cashRegisters.id, id)).limit(1);

      // Closing cash is a physical count, not a second income entry.

      runtimeEvent("cash-register-closed", `Caixa #${id} fechado`, {
        phase: "cash", cashRegisterId: id, closingAmount, expectedAmount, difference,
      });
      return updated;
    });
  }

  async reviewCashRegister(id: number, closingAmount: number, reviewerUserId: number): Promise<CashRegister> {
    return await dualWriteTransaction(async (database) => {
      const [register] = await database.select().from(cashRegisters).where(eq(cashRegisters.id, id)).limit(1);
      if (!register) throw new Error("Caixa não encontrado");
      if (register.status !== "closed_pending_review") throw new Error("Este fechamento não está pendente de revisão.");

      const salesList = await database.select().from(sales).where(eq(sales.cashRegisterId, id));
      const completedSales = salesList.filter((s: any) => s.status === "completed");
      const cashPayments = await Promise.all(completedSales.map(async (sale: any) => {
        const salePayments = await database.select().from(payments)
          .where(and(eq(payments.saleId, sale.id), eq(payments.method, "cash")));
        return salePayments.reduce((sum: number, payment: any) => sum + Number(payment.amount || 0), 0);
      }));
      const totalCashSales = cashPayments.reduce((sum, amount) => sum + amount, 0);
      const expectedAmount = Number(register.openingAmount || 0) + totalCashSales + cashierMovementsDelta(id);
      const difference = closingAmount - expectedAmount;

      await database.update(cashRegisters).set({
        closingAmount,
        expectedAmount,
        difference,
        status: "closed",
        reviewedAt: new Date(),
        reviewedByUserId: reviewerUserId,
      }).where(eq(cashRegisters.id, id));

      runtimeEvent("cash-register-review-completed", `Fechamento automático do caixa #${id} revisado`, {
        phase: "cash",
        cashRegisterId: id,
        reviewerUserId,
        closingAmount,
        expectedAmount,
        difference,
      });
      const [updated] = await database.select().from(cashRegisters).where(eq(cashRegisters.id, id)).limit(1);
      return updated;
    });
  }

  async createSale(sale: InsertSale, items: InsertSaleItem[], paymentsData: InsertPayment[], creditContext?: { customerId: number; enterpriseId: number }): Promise<Sale> {
    this.logAction(`Nova venda registrada. Total: R$ ${sale.totalAmount / 100}`);
    const sharedSaleId = await nextSharedId(sales);
    const isSimulation = String((sale as any).status || "") === "simulation";
    return await dualWriteTransaction(async (database) => {
      if (!items.length || !paymentsData.length) throw new Error("Venda exige itens e pagamentos.");
      const paymentTotal = paymentsData.reduce((sum, payment) => sum + Number(payment.amount || 0), 0);
      if (!Number.isSafeInteger(paymentTotal) || paymentTotal !== Number(sale.totalAmount)) throw new Error("A soma dos pagamentos deve corresponder exatamente ao total da venda.");
      if (sale.cashRegisterId) {
        const [register] = await database.select().from(cashRegisters).where(eq(cashRegisters.id, sale.cashRegisterId)).limit(1);
        if (!register || register.status !== "open" || register.closedAt) throw new Error("A venda exige um caixa aberto.");
      }
      const creditPayments = isSimulation ? [] : paymentsData.filter((payment: any) => String(payment.method) === "credit_internal");
      let creditCustomer: any = null;
      let creditDueAt: number | null = null;
      if (creditPayments.length > 0) {
        if (!creditContext?.customerId) throw new Error("Crédito Interno exige cliente vinculado.");
        if (creditPayments.length !== 1) throw new Error("A venda pode ter somente um lançamento de Crédito Interno.");
        const creditAmount = Number(creditPayments[0].amount || 0);
        const enterpriseId = Number(creditContext.enterpriseId || 0);
        const customerResult = localSqlite.exec(
          "SELECT credit_limit_cents,status,payment_cycle_days FROM credit_internal_customers WHERE id=? AND enterprise_id=? LIMIT 1",
          [creditContext.customerId, enterpriseId],
        );
        const customerRow = customerResult[0]?.values?.[0];
        if (!customerRow) throw new Error("Cliente de Crédito Interno não encontrado para este estabelecimento.");
        creditCustomer = {
          credit_limit_cents: Number(customerRow[0] || 0),
          status: String(customerRow[1] || "good"),
          payment_cycle_days: Number(customerRow[2] || 30),
        };
        const openDebt = Number(localSqlite.exec(
          "SELECT COALESCE(SUM(amount_cents-paid_cents),0) FROM credit_internal_purchases WHERE enterprise_id=? AND customer_id=? AND status <> 'paid'",
          [enterpriseId, creditContext.customerId],
        )[0]?.values?.[0]?.[0] || 0);
        const extraLimit = Number(localSqlite.exec(
          "SELECT COALESCE(SUM(extra_limit_cents),0) FROM credit_internal_authorizations WHERE enterprise_id=? AND customer_id=? AND valid_until>=?",
          [enterpriseId, creditContext.customerId, Date.now()],
        )[0]?.values?.[0]?.[0] || 0);
        const available = Math.max(0, creditCustomer.credit_limit_cents + extraLimit - openDebt);
        if (creditCustomer.status === "blocked" && extraLimit <= 0) throw new Error("Crédito bloqueado. É necessária autorização excepcional da Conta Mestre.");
        if (creditAmount <= 0 || creditAmount > available) throw new Error(`Limite de Crédito Interno insuficiente. Disponível: R$ ${(available / 100).toFixed(2)}`);
        creditDueAt = Date.now() + creditCustomer.payment_cycle_days * 86400000;
      }
      for (const item of items) {
        const numericItemId = Number(item.itemId);
        const normalizedItemType = String(item.itemType || "").trim().toLowerCase();
        const batchId = normalizedItemType === "product" && Number.isSafeInteger(numericItemId) && numericItemId >= 500000
          ? numericItemId - 500000
          : null;
        if (batchId !== null) {
          const [batch] = await database.select().from(batches).where(eq(batches.id, batchId)).limit(1);
          if (!batch) throw new Error(`Lote ${batchId} não encontrado para a venda.`);
          if (!isSimulation && Number(batch.quantity) < Number(item.quantity) &&
              !cashierAllowsSaleWithoutStock((sale as any).enterpriseId)) throw new Error(`Estoque insuficiente para o lote ${batchId}: disponível ${batch.quantity}, solicitado ${item.quantity}`);
        }
      }
      const [insertedSale]: any[] = await database.insert(sales).values({ ...sale, id: sharedSaleId } as any).returning();
      if (!insertedSale) throw new Error("Não foi possível obter a venda recém-criada.");
      if (creditCustomer && creditDueAt) {
        const creditAmount = Number(creditPayments[0].amount);
        const enterpriseId = Number(creditContext?.enterpriseId || 0);
        localSqlite.run(
          "INSERT INTO credit_internal_purchases (enterprise_id,customer_id,sale_id,description,amount_cents,due_at,status,notes,purchased_at) VALUES (?,?,?,?,?,?,?,?,?)",
          [enterpriseId, creditContext!.customerId, insertedSale.id, "Venda PDV #" + insertedSale.id, creditAmount, creditDueAt, "open", "Forma de pagamento: Crédito Interno", Date.now()],
        );
        const creditPurchaseId = Number(localSqlite.exec("SELECT last_insert_rowid()")[0]?.values?.[0]?.[0] || 0);
        if (!creditPurchaseId) throw new Error("Não foi possível criar a obrigação de Crédito Interno.");
        localSqlite.run(
          "INSERT INTO credit_internal_audit (enterprise_id,customer_id,actor_user_id,action,details,created_at) VALUES (?,?,?,?,?,?)",
          [enterpriseId, creditContext!.customerId, sale.userId || null, "credit.purchase_created", JSON.stringify({purchaseId:creditPurchaseId,saleId:insertedSale.id,amountCents:creditAmount,dueAt:creditDueAt}), Date.now()],
        );
      }
      runtimeEvent("sale-created", `Venda #${insertedSale.id} criada`, {
        phase: "sale", saleId: insertedSale.id, cashRegisterId: sale.cashRegisterId ?? null,
        userId: sale.userId ?? null, totalAmount: insertedSale.totalAmount,
      });
      
      const itemsWithSaleId = [];
      for (const item of items) {
        let costTotal: number | null = null;
        const numericItemId = Number(item.itemId);
        const batchId = String(item.itemType || "").toLowerCase() === "product" && numericItemId >= 500000 ? numericItemId - 500000 : null;
        if (batchId !== null) {
          const [batch] = await database.select().from(batches).where(eq(batches.id, batchId)).limit(1);
          if (batch) {
            const qty = Number(item.quantity || 0);
            const packageQty = Math.max(Number(batch.packageQuantity || 1), 0.000001);
            const unitCost = String(batch.costPriceUnit || "unit") === "package" ? Number(batch.costPrice || 0) / packageQty : Number(batch.costPrice || 0);
            costTotal = String(batch.unit || "").toLowerCase() === "kg" || String(item.unitType || "").toLowerCase() === "kg"
              ? Math.round(qty * unitCost / 1000)
              : Math.round(qty * unitCost);
          }
        } else {
          const legacyId = numericItemId >= 10000 && numericItemId < 500000 ? numericItemId - 10000 : null;
          const [legacy] = await database.select().from(inventory).where(
            legacyId !== null ? eq(inventory.id, legacyId) : and(eq(inventory.itemId, numericItemId), eq(inventory.itemType, item.itemType))
          ).limit(1);
          if (legacy) costTotal = Math.round(Number(item.quantity || 0) * Number(legacy.costPrice || 0));
        }
        itemsWithSaleId.push({ ...item, saleId: insertedSale.id, costTotal });
      }
      await database.insert(saleItems).values(itemsWithSaleId as any);
      runtimeEvent("sale-items-created", `Itens da venda #${insertedSale.id} gravados`, {
        phase: "sale", saleId: insertedSale.id, itemCount: itemsWithSaleId.length,
      });
      
      const paymentsWithSaleId = paymentsData.map(payment => ({ ...payment, saleId: insertedSale.id }));
      await database.insert(payments).values(paymentsWithSaleId);
      runtimeEvent("sale-payments-created", `Pagamentos da venda #${insertedSale.id} gravados`, {
        phase: "finance", saleId: insertedSale.id, paymentCount: paymentsWithSaleId.length,
        paymentTotal: paymentsWithSaleId.reduce((sum, payment) => sum + Number(payment.amount || 0), 0),
      });

      for (const item of isSimulation ? [] : items) {
        // Itens vindos do catálogo Produto → Lote usam um ID virtual
        // (500000 + batch.id) no PDV. A tabela antiga `inventory` não
        // conhece esse ID, então a baixa precisa atingir o lote real.
        const batchId = item.itemType === "product" && item.itemId >= 500000
          ? item.itemId - 500000
          : null;

        if (batchId !== null) {
          const [batch] = await database.select()
            .from(batches)
            .where(eq(batches.id, batchId))
            .limit(1);

          if (!batch) {
            throw new Error(`Lote ${batchId} não encontrado para a venda #${insertedSale.id}`);
          }

          if (batch.quantity < item.quantity && !cashierAllowsSaleWithoutStock((sale as any).enterpriseId)) {
            throw new Error(
              `Estoque insuficiente para o lote ${batchId}: disponível ${batch.quantity}, solicitado ${item.quantity}`
            );
          }

          const updatedBatchRows = await database.update(batches)
            .set({ quantity: Number(batch.quantity) - Number(item.quantity) })
            .where(eq(batches.id, batchId))
            .returning({ id: batches.id, quantity: batches.quantity });
          if (updatedBatchRows.length !== 1) {
            throw new Error("Falha ao baixar o lote " + batchId + " na venda #" + insertedSale.id + ": nenhuma linha foi atualizada.");
          }
          console.log("[SALE_STOCK] Venda #" + insertedSale.id + ": lote " + batchId + " baixado de " + batch.quantity + " para " + updatedBatchRows[0].quantity + ".");

          runtimeEvent("sale-batch-deduction", `Baixa do lote ${batch.id} na venda #${insertedSale.id}`, {
            phase: "inventory", saleId: insertedSale.id, batchId: batch.id,
            productId: batch.productId, quantity: item.quantity,
          });
          await database.insert(batchLogs).values({
            productId: batch.productId,
            batchId: batch.id,
            type: "out",
            quantity: item.quantity,
            reason: `Venda #${insertedSale.id}`,
            userId: sale.userId || 0,
            createdAt: new Date(),
          } as any);
          continue;
        }

        // Itens do inventário antigo também chegam ao PDV com um ID virtual
        // (10000 + inventory.id). Resolva para a linha real antes de baixar.
        const legacyInventoryId = item.itemId >= 10000 && item.itemId < 500000
          ? item.itemId - 10000
          : null;
        const [inventoryItem] = await database.select()
          .from(inventory)
          .where(
            legacyInventoryId !== null
              ? eq(inventory.id, legacyInventoryId)
              : item.itemType === 'product'
              ? eq(inventory.itemId, item.itemId)
              : eq(inventory.customName, item.itemId.toString())
          )
          .limit(1);

        if (legacyInventoryId !== null && !inventoryItem) {
          throw new Error(`Item de estoque ${legacyInventoryId} não encontrado para a venda #${insertedSale.id}`);
        }

        if (inventoryItem) {
          if (Number(inventoryItem.quantity) < Number(item.quantity) &&
              !cashierAllowsSaleWithoutStock((sale as any).enterpriseId)) throw new Error(`Estoque insuficiente para o item ${inventoryItem.id}: disponível ${inventoryItem.quantity}, solicitado ${item.quantity}`);
          await database.update(inventory)
            .set({ 
              quantity: inventoryItem.quantity - item.quantity,
              updatedAt: new Date()
            })
            .where(eq(inventory.id, inventoryItem.id));
          
          runtimeEvent("sale-inventory-deduction", `Baixa do estoque ${inventoryItem.id} na venda #${insertedSale.id}`, {
            phase: "inventory", saleId: insertedSale.id, inventoryId: inventoryItem.id, quantity: item.quantity,
          });
          await database.insert(inventoryLogs).values({
            inventoryId: inventoryItem.id,
            type: "out",
            quantity: item.quantity,
            reason: `Venda #${insertedSale.id}`,
            userId: sale.userId || 0,
            createdAt: new Date()
          });
        }
      }

      const businessType = await getBusinessTypeForUser(database, sale.userId);
      // Cada forma de pagamento gera seu próprio lançamento financeiro.
      // A venda continua sendo única (saleId), mas o Financeiro preserva a
      // composição exata do recebimento para conciliação e relatórios.
      const paymentLabels: Record<string, string> = {
        cash: "Dinheiro",
        card: "Cartão",
        pix: "PIX",
        credit_internal: "Crédito Interno",
      };
      for (const payment of isSimulation ? [] : paymentsData) {
        const method = String(payment.method);
        const amount = Number(payment.amount || 0);
        if (amount <= 0) continue;
        const label = paymentLabels[method] || method;
        await database.insert(transactions).values({
          businessType,
          type: "income",
          category: method === "credit_internal" ? "contas_a_receber" : "vendas",
          description: `Venda PDV #${insertedSale.id} — ${label}`,
          amount,
          enterpriseId: (sale as any).enterpriseId ?? null,
          cashRegisterId: sale.cashRegisterId ?? null,
          sourceType: "sale",
          sourceId: insertedSale.id,
          method,
          affectsResult: 1,
          createdAt: new Date()
        } as any);
      }
      runtimeEvent("sale-financial-transaction", `Receita financeira da venda #${insertedSale.id} gravada`, {
        phase: "finance", saleId: insertedSale.id, amount: insertedSale.totalAmount, category: "vendas",
      });
      runtimeEvent("sale-completed", `Fluxo da venda #${insertedSale.id} concluído`, {
        phase: "sale", saleId: insertedSale.id, cashRegisterId: sale.cashRegisterId ?? null,
        totalAmount: insertedSale.totalAmount,
      });
      return insertedSale;
    });
  }

  async getSales(filters: { startDate?: Date; endDate?: Date }): Promise<Sale[]> {
    this.logAction("Consulta histórico de vendas");
    let rows: any[] = [];
    try { rows = await db.select().from(sales); } catch { rows = []; }
    if (rows.length === 0) rows = rawTableRows("sales");
    return rows.map(normalizeRowDates)
      .filter((r: any) => inPeriod(r, filters))
      .sort((a: any, b: any) => (toEpochMs(b.createdAt) ?? 0) - (toEpochMs(a.createdAt) ?? 0)) as Sale[];
  }

  async cancelSale(id: number): Promise<Sale> {
    this.logAction(`Cancelamento venda ID:${id}`);
    return await dualWriteTransaction(async (database) => {
      // A reversão é feita em uma transação para não deixar a venda cancelada
      // sem o estoque/financeiro correspondente se algum item estiver inválido.
      const transaction = database;
        const [sale] = await transaction.select().from(sales).where(eq(sales.id, id));
        if (!sale) throw new Error("Venda não encontrada");
        if (sale.status === "cancelled") return sale;

        const items = await transaction.select().from(saleItems).where(eq(saleItems.saleId, id));
        const stockReversals: Array<
          | { kind: "batch"; item: SaleItem; stock: Batch }
          | { kind: "inventory"; item: SaleItem; stock: Inventory }
        > = [];

        // Primeiro resolve todas as origens de estoque. Itens de serviço/menu
        // sem estoque continuam válidos e não geram movimentação.
        for (const item of items) {
          const batchId = item.itemType === "product" && item.itemId >= 500000
            ? item.itemId - 500000
            : null;

          if (batchId !== null) {
            const [batch] = await transaction.select()
              .from(batches)
              .where(eq(batches.id, batchId))
              .limit(1);
            if (!batch) {
              throw new Error(`Lote ${batchId} não encontrado para estornar a venda #${id}`);
            }
            stockReversals.push({ kind: "batch", item, stock: batch });
            continue;
          }

          const legacyInventoryId = item.itemId >= 10000 && item.itemId < 500000
            ? item.itemId - 10000
            : null;
          const [inventoryItem] = await transaction.select()
            .from(inventory)
            .where(
              legacyInventoryId !== null
                ? eq(inventory.id, legacyInventoryId)
                : and(
                    eq(inventory.itemId, item.itemId),
                    eq(inventory.itemType, item.itemType === "product" ? "product" : "service")
                  )
            )
            .limit(1);

          if (legacyInventoryId !== null && !inventoryItem) {
            throw new Error(`Item de estoque ${legacyInventoryId} não encontrado para estornar a venda #${id}`);
          }
          if (inventoryItem) {
            stockReversals.push({ kind: "inventory", item, stock: inventoryItem });
          }
        }

        runtimeEvent("sale-cancellation-start", `Iniciando estorno da venda #${id}`, {
          phase: "sale", saleId: id, userId: sale.userId ?? null, totalAmount: sale.totalAmount,
        });

        await transaction.update(sales)
          .set({ status: "cancelled" })
          .where(eq(sales.id, id));
        await transaction.update(sales)
          .set({ status: "cancelled", fiscalStatus: "cancelled" })
          .where(eq(sales.id, id));
        const [updatedSale] = await transaction.select().from(sales).where(eq(sales.id, id)).limit(1);

        // A venda cancelada não deve permanecer como documento fiscal ativo no módulo Fiscal.
        // O XML/chave são preservados para auditoria, enquanto o estado do documento passa a cancelled.
        await transaction.update(nfce)
          .set({ status: "cancelled", motivo: `Venda PDV #${id} cancelada` })
          .where(eq(nfce.saleId, id));

        for (const reversal of stockReversals) {
          const { item, stock } = reversal;
          if (reversal.kind === "batch") {
            await transaction.update(batches)
              .set({ quantity: stock.quantity + item.quantity })
              .where(eq(batches.id, stock.id));

            await transaction.insert(batchLogs).values({
              productId: (stock as Batch).productId,
              batchId: stock.id,
              type: "cancel",
              quantity: item.quantity,
              reason: `Estorno Venda Cancelada #${id}`,
              userId: sale.userId || 0,
              createdAt: new Date(),
            } as any);
          } else {
            await transaction.update(inventory)
              .set({
                quantity: stock.quantity + item.quantity,
                updatedAt: new Date()
              })
              .where(eq(inventory.id, stock.id));

            await transaction.insert(inventoryLogs).values({
              inventoryId: stock.id,
              type: "in",
              quantity: item.quantity,
              reason: `Estorno Venda Cancelada #${id}`,
              userId: sale.userId || 0,
              createdAt: new Date()
            });
          }
        }

        const creditPurchaseRow = localSqlite.exec(
          "SELECT id,paid_cents,status FROM credit_internal_purchases WHERE sale_id=? LIMIT 1",
          [id],
        )[0]?.values?.[0];
        const creditPurchase = creditPurchaseRow
          ? { id: Number(creditPurchaseRow[0]), paid_cents: Number(creditPurchaseRow[1] || 0), status: String(creditPurchaseRow[2] || "") }
          : null;
        if (creditPurchase && creditPurchase.paid_cents > 0) {
          throw new Error("A venda possui Crédito Interno já pago; faça o estorno financeiro do recebimento antes de cancelar esta venda.");
        }
        if (creditPurchase) {
          localSqlite.run("UPDATE credit_internal_purchases SET status='cancelled' WHERE id=?", [creditPurchase.id]);
        }
        const salePayments = await transaction.select().from(payments).where(eq(payments.saleId, id));
        const businessType = await getBusinessTypeForUser(transaction, sale.userId);
        const paymentLabels: Record<string, string> = {
          cash: "Dinheiro",
          card: "Cartão",
          pix: "PIX",
          credit_internal: "Crédito Interno",
        };
        // O cancelamento estorna cada componente separadamente, preservando
        // a composição original da venda no Financeiro.
        const alreadyReversed = (() => {
          try {
            const rows = localSqlite.exec(
              "SELECT method, COALESCE(SUM(amount_cents),0) FROM sale_reversals WHERE sale_id=? GROUP BY method",
              [id])[0]?.values || [];
            return new Map<string, number>(rows.map((r: any[]): [string, number] => [String(r[0]), Number(r[1])]));
          } catch { return new Map<string, number>(); }
        })();
        for (const payment of salePayments) {
          const method = String(payment.method);
          const amount = Number(payment.amount || 0) - (alreadyReversed.get(method) || 0);
          if (amount <= 0) continue;
          const label = paymentLabels[method] || method;
          await transaction.insert(transactions).values({
            businessType,
            type: "expense",
            category: method === "credit_internal" ? "contas_a_receber" : "vendas",
            description: `ESTORNO: Venda PDV #${id} — ${label}`,
            amount,
            enterpriseId: (sale as any).enterpriseId ?? null,
            cashRegisterId: sale.cashRegisterId ?? null,
            sourceType: "sale_cancel",
            sourceId: id,
            method,
            affectsResult: 1,
            createdAt: new Date()
          } as any);
        }
        runtimeEvent("sale-cancelled", `Venda #${id} cancelada e estorno financeiro gravado`, {
          phase: "sale", saleId: id, amount: sale.totalAmount,
        });

        return updatedSale;
    });
  }

  async getTransactions(filters: { startDate?: Date; endDate?: Date }): Promise<Transaction[]> {
    this.logAction("Consulta financeiro");
    // Sem filtro businessType (P0 dados zerados): o rótulo gravado na venda
    // nem sempre é "outro"; escopo por empresa entra com enterprise_id (P1).

    let rows: any[] = [];
    try { rows = await db.select().from(transactions); } catch { rows = []; }
    if (rows.length === 0) rows = rawTableRows("financial_transactions");
    return rows.map((r: any) => normalizeRowDates({
        businessType: "outro", category: "geral", description: "", affectsResult: 1, ...r,
      }))
      .filter((r: any) => inPeriod(r, filters))
      .sort((a: any, b: any) => (toEpochMs(b.createdAt) ?? 0) - (toEpochMs(a.createdAt) ?? 0)) as Transaction[];
  }

  // Inventory
  async getInventory(): Promise<Inventory[]> {
    this.logAction("Consulta estoque completo");
    let rows: any[] = [];
    try { rows = await db.select().from(inventory); } catch { rows = []; }
    if (rows.length === 0) rows = rawTableRows("inventory");
    return rows.map(normalizeRowDates) as Inventory[];
  }

  async getInventoryItem(id: number): Promise<Inventory | undefined> {
    this.logAction(`Busca item estoque ID:${id}`);
    const [item] = await db.select().from(inventory).where(eq(inventory.id, id)).limit(1);
    return item;
  }

  async getInventoryItemByBarcode(barcode: string): Promise<Inventory | undefined> {
    this.logAction(`Busca item por código: ${barcode}`);
    const [item] = await db.select().from(inventory).where(eq(inventory.barcode, barcode)).limit(1);
    return item;
  }

  async getInventoryItemByCodigoBalanca(codigoBalanca: string): Promise<Inventory | undefined> {
    this.logAction(`Busca item estoque por código balança: ${codigoBalanca}`);
    const items = await db.select().from(inventory);
    return (items as any[]).find((item: any) => item.codigoBalanca === codigoBalanca);
  }

  async getMenuItemByCodigoBalanca(codigoBalanca: string): Promise<MenuItem | undefined> {
    this.logAction(`Busca item menu por código balança: ${codigoBalanca}`);
    const items = await db.select().from(menuItems);
    return (items as any[]).find((item: any) => item.codigoBalanca === codigoBalanca);
  }


  async updateInventory(id: number, quantity: number): Promise<Inventory> {
    this.logAction(`Ajuste manual estoque ID:${id}`);
    const [updated] = await db.update(inventory)
      .set({ quantity, updatedAt: new Date() })
      .where(eq(inventory.id, id))
      .returning();
    return updated;
  }

  async deleteInventoryItem(id: number): Promise<void> {
    this.logAction(`Exclusão item estoque ID:${id}`);
    await db.delete(inventory).where(eq(inventory.id, id));
  }

  async upsertInventory(data: any): Promise<Inventory> {
    this.logAction(`Cadastro/Atualização estoque: ${data.customName || data.itemId}`);
    
    const { id, ...itemData } = data;
    const itemToUpsert = {
      ...itemData,
      quantity: itemData.quantity !== undefined && itemData.quantity !== "" ? parseFloat(itemData.quantity) : 0,
      itemsPerUnit: itemData.itemsPerUnit ? parseInt(itemData.itemsPerUnit) : 1,
      expiryDate: itemData.expiryDate ? new Date(itemData.expiryDate) : null,
      updatedAt: new Date(),
      codigoBalanca: itemData.codigoBalanca || null,
      ncm: itemData.ncm || null,
      cfop: itemData.cfop || null,
    };

    return await dualWrite(async (database) => {
      if (id) {
        const [existing] = await database.select().from(inventory).where(eq(inventory.id, id)).limit(1);
        if (existing) {
          const [updated] = await database.update(inventory)
            .set(itemToUpsert)
            .where(eq(inventory.id, id))
          return updated;
        }
      }
      
      // If no ID or item doesn't exist, try to find by itemId and itemType
      if (itemData.itemId && itemData.itemType) {
        const [existing] = await database.select()
          .from(inventory)
          .where(and(eq(inventory.itemId, itemData.itemId), eq(inventory.itemType, itemData.itemType)))
          .limit(1);
          
        if (existing) {
          const [updated] = await database.update(inventory)
            .set(itemToUpsert)
            .where(eq(inventory.id, existing.id))
          return updated;
        }
      }

      const [inserted] = await database.insert(inventory)
        .values(itemToUpsert).returning()
      return inserted;
    });
  }

  async createInventoryLog(log: InsertInventoryLog): Promise<InventoryLog> {
    this.logAction(`Log movimento estoque ID:${log.inventoryId}`);
    return await dualWrite(async (database) => {
      const [newLog] = await database.insert(inventoryLogs).values(log).returning();
      return newLog;
    });
  }

  async updateCashRegisterOpeningAmount(id: number, amount: number) {
    this.logAction(`Ajuste abertura caixa ID:${id}`);
    return await dualWrite(async (database) => {
      return await database
        .update(cashRegisters)
        .set({ openingAmount: amount })
        .where(eq(cashRegisters.id, id));
    });
  }

  async restockInventory(id: number, data: any): Promise<Inventory> {
    this.logAction(`Reposição estoque ID:${id} (+${data.quantity})`);
    return await dualWrite(async (database) => {
      const [item] = await database.select().from(inventory).where(eq(inventory.id, id)).limit(1);
      if (!item) throw new Error("Item de inventário não encontrado");

      const [updated] = await database.update(inventory)
        .set({ 
          quantity: item.quantity + data.quantity,
          updatedAt: new Date()
        })
        .where(eq(inventory.id, id))

      await database.insert(inventoryRestocks).values({
        inventoryId: id,
        quantity: data.quantity,
        unit: data.unit || item.unit,
        itemsPerUnit: data.itemsPerUnit || item.itemsPerUnit,
        costPrice: data.costPrice || 0,
        expiryDate: data.expiryDate,
        createdAt: new Date()
      });

      return updated;
    });
  }

  async updateInventoryItem(id: number, update: any): Promise<Inventory> {
    this.logAction(`Atualização item inventário ID:${id}`);
    await db.update(inventory).set(update).where(eq(inventory.id, id));
      const [updated] = await db.select().from(inventory).where(eq(inventory.id, id));
    return updated;
  }

  async updateMenuItem(id: number, update: Partial<MenuItem>): Promise<MenuItem> {
    this.logAction(`Atualização item menu ID:${id}`);
    await db.update(menuItems).set(update).where(eq(menuItems.id, id));
      const [updated] = await db.select().from(menuItems).where(eq(menuItems.id, id));
    return updated;
  }

  async createTransaction(transaction: any): Promise<Transaction> {
    return await dualWrite(async (database) => {
      const [newTransaction] = await database.insert(transactions).values(transaction).returning();
      return newTransaction;
    });
  }

  async deleteTransaction(id: number): Promise<void> {
    await dualWrite(async (database) => {
      await database.delete(transactions).where(eq(transactions.id, id));
    });
  }

  async updateTicketItems(id: number, items: string[]): Promise<Ticket> {
    const [updated] = await db.update(tickets)
      .set({ items: JSON.stringify(items) })
      .where(eq(tickets.id, id))
      .returning();
    return updated;
  }

  // Time Clock
  async getTimeClockHistory(userId: number): Promise<TimeClock[]> {
    return await db.select().from(timeClock).where(eq(timeClock.userId, userId)).orderBy(desc(timeClock.timestamp));
  }

  async getLatestTimeClock(userId: number): Promise<TimeClock | undefined> {
    const [latest] = await db.select().from(timeClock).where(eq(timeClock.userId, userId)).orderBy(desc(timeClock.timestamp)).limit(1);
    return latest;
  }

  async createTimeClock(data: InsertTimeClock): Promise<TimeClock> {
    const [clock] = await db.insert(timeClock).values(data).returning();
    return clock;
  }

  async updateTimeClock(id: number, data: Partial<TimeClock>): Promise<TimeClock> {
    await db.update(timeClock).set(data).where(eq(timeClock.id, id));
      const [updated] = await db.select().from(timeClock).where(eq(timeClock.id, id));
    return updated;
  }

  // Settings
  async getSettings(enterpriseId?: number): Promise<Settings> {
    let query = db.select().from(settings);
    if (enterpriseId) {
      query = query.where(eq(settings.enterpriseId, enterpriseId)) as any;
    }
    const [s] = await query.limit(1);
    if (!s) {
      const [newSettings] = await db.insert(settings).values({ enterpriseId }).returning();
      return newSettings;
    }
    return s;
  }

  async updateSettings(update: Partial<Settings>): Promise<Settings> {
    const { enterpriseId, ...rest } = update;
    let query = db.update(settings).set(rest);
    if (enterpriseId) {
      query = query.where(eq(settings.enterpriseId, enterpriseId)) as any;
    }
    await query;
    const [updated] = await db.select().from(settings).where(eq(settings.enterpriseId, enterpriseId || 1));
    return updated;
  }

  // User Sessions
  async logUserSession(data: { userId: number; type: string; ipAddress?: string; userAgent?: string }): Promise<UserSession> {
    const [session] = await db.insert(userSessions).values({ ...data, createdAt: new Date() }).returning();
    if (neonPool) void neonPool.query("INSERT INTO user_sessions (user_id,type,ip_address,user_agent,created_at) VALUES ($1,$2,$3,$4,NOW())",[data.userId,data.type,data.ipAddress??null,data.userAgent??null]).catch((e:any)=>console.error("[AUTH] user_sessions Neon falhou:",e?.message||e));
    return session;
  }

  async getAdminMonitoringData(): Promise<{ sessions: (UserSession & { username: string })[], enterprises: Enterprise[] }> {
    // The canonical SQLite file stores this legacy timestamp column as ISO text.
    // The PostgreSQL Drizzle timestamp decoder treats it as an incompatible value
    // and returned null; read the SQLite source directly and normalize it explicitly.
    const result = localSqlite.exec(`
      SELECT us.id, us.user_id, us.type, us.ip_address, us.user_agent, us.created_at, u.username
      FROM user_sessions AS us
      INNER JOIN users AS u ON u.id = us.user_id
      ORDER BY datetime(us.created_at) DESC, us.id DESC
      LIMIT 50
    `);
    const sessionsList = (result[0]?.values || []).map((row: any[]) => {
      const rawCreatedAt = row[5];
      const createdAt = rawCreatedAt instanceof Date
        ? rawCreatedAt
        : typeof rawCreatedAt === "number"
          ? new Date(rawCreatedAt < 1_000_000_000_000 ? rawCreatedAt * 1000 : rawCreatedAt)
          : rawCreatedAt != null && String(rawCreatedAt).trim()
            ? new Date(String(rawCreatedAt))
            : null;
      return {
        id: Number(row[0]),
        userId: Number(row[1]),
        type: String(row[2] || ""),
        ipAddress: row[3] == null ? null : String(row[3]),
        userAgent: row[4] == null ? null : String(row[4]),
        createdAt: createdAt && Number.isFinite(createdAt.getTime()) ? createdAt : null,
        username: String(row[6] || ""),
      };
    }) as unknown as (UserSession & { username: string })[];

    const enterprisesList = await db.select().from(enterprises);

    return {
      sessions: sessionsList,
      enterprises: enterprisesList
    };
  }

  // Fiscal
  async getFiscalSettings(enterpriseId: number): Promise<FiscalSettings | undefined> {
    this.logAction(`Consulta configurações fiscais empresa ID:${enterpriseId}`);
    const idToUse = enterpriseId || 1;
    try {
      const [settings] = await db.select().from(fiscalSettings).where(eq(fiscalSettings.enterpriseId, idToUse)).limit(1);
      return settings || undefined;
    } catch (e: any) {
      console.warn(`Aviso: Falha na consulta de fiscal_settings (Empresa ${idToUse}). Tentando fallback raw.`);
      try {
        const result = await (db as any).execute(sql.raw(`SELECT * FROM fiscal_settings WHERE enterprise_id = ${idToUse} LIMIT 1`));
        
        if (result.rows && result.rows.length > 0) {
          const row = result.rows[0] as any;
          return {
            id: Number(row.id ?? row[0]),
            enterpriseId: Number(row.enterprise_id ?? row.enterpriseId ?? row[1] ?? idToUse),
            razaoSocial: String(row.razao_social ?? row.razaoSocial ?? row[2] ?? ""),
            nomeFantasia: String(row.nome_fantasia ?? row.nomeFantasia ?? row[3] ?? ""),
            cnpj: String(row.cnpj ?? ""),
            inscricaoEstadual: String(row.inscricao_estadual ?? row.inscricaoEstadual ?? ""),
            logradouro: String(row.logradouro ?? ""),
            numero: String(row.numero ?? ""),
            bairro: String(row.bairro ?? ""),
            municipio: String(row.municipio ?? ""),
            codigoIbge: String(row.codigo_ibge ?? row.codigoIbge ?? ""),
            uf: String(row.uf ?? "SP"),
            cep: String(row.cep ?? ""),
            regimeTributario: String(row.regime_tributario ?? row.regimeTributario ?? "1"),
            serieNfce: Number(row.serie_nfce ?? row.serieNfce ?? 1),
            ultimoNumeroNfce: Number(row.ultimo_numero_nfce ?? row.ultimoNumeroNfce ?? 0),
            ambiente: String(row.ambiente ?? "homologacao"),
            simulacaoReal: !!(row.simulacao_real ?? row.simulacaoReal ?? false),
            printerWidth: String(row.printer_width ?? row.printerWidth ?? "58mm")
          } as any;
        }
      } catch (e2: any) {
        console.error("Erro fatal no fallback de fiscal_settings:", e2.message);
      }
      return undefined;
    }
  }

  async upsertFiscalSettings(settingsData: InsertFiscalSettings): Promise<FiscalSettings> {
    this.logAction(`Upsert configurações fiscais empresa ID:${settingsData.enterpriseId}`);
    const enterpriseId = settingsData.enterpriseId || 1;
    const dataToSave = {
      ...settingsData,
      enterpriseId,
      simulacaoReal: !!settingsData.simulacaoReal
    };

    // Fiscal settings are operational configuration, not a local-only preference.
    // Keep the remote database and local mirror on the same enterprise record.
    return await dualWrite(async (database) => {
      const [existing] = await database.select().from(fiscalSettings)
        .where(eq(fiscalSettings.enterpriseId, enterpriseId)).limit(1);
      if (existing) {
        const { id: _id, ...updateData } = dataToSave as any;
        const [updated] = await database.update(fiscalSettings)
          .set(updateData)
          .where(eq(fiscalSettings.id, existing.id))
          .returning();
        if (!updated) throw new Error(`Não foi possível atualizar configurações fiscais da empresa ${enterpriseId}.`);
        return updated;
      }
      const [inserted] = await database.insert(fiscalSettings).values(dataToSave).returning();
      if (!inserted) throw new Error(`Não foi possível criar configurações fiscais da empresa ${enterpriseId}.`);
      return inserted;
    });
  }

  async getLogsFiscais(enterpriseId: number): Promise<any[]> {
    return await db.select().from(sales)
      .where(and(
        eq(sales.status, "completed"), 
        or(
          eq(sales.fiscalStatus, "authorized"), 
          eq(sales.fiscalStatus, "simulated")
        )
      ))
      .orderBy(desc(sales.createdAt));
  }

  async updateSaleFiscal(id: number, update: Partial<Pick<Sale, 'fiscalStatus' | 'fiscalKey' | 'fiscalXml' | 'fiscalError' | 'fiscalType'>>): Promise<Sale> {
    return await dualWrite(async (database) => {
      const [updated] = await database.update(sales).set(update)
        .where(eq(sales.id, id)).returning();
      if (!updated) throw new Error(`Venda ${id} não encontrada ao atualizar o estado fiscal.`);
      return updated;
    });
  }

  async getSale(id: number): Promise<Sale | undefined> {
    const [sale] = await db.select().from(sales).where(eq(sales.id, id));
    return sale;
  }

  async getSaleItems(saleId: number): Promise<SaleItem[]> {
    return await db.select().from(saleItems).where(eq(saleItems.saleId, saleId));
  }

  /** Retorna itens da venda enriquecidos com nome, NCM, CFOP e outros campos fiscais */
  async getSaleItemsWithNames(saleId: number): Promise<(SaleItem & {
    name: string;
    barcode?: string | null;
    ncm?: string | null;
    cfop?: string | null;
    icmsOrigem?: number | null;
    icmsSituacaoTributaria?: string | null;
  })[]> {
    const items: any[] = await db.select().from(saleItems).where(eq(saleItems.saleId, saleId));
    if (items.length === 0) return [];

    const ids = Array.from(new Set(items.map((i: any) => Number(i.itemId))));

    // Busca em menuItems e products em paralelo
    const [menuList, productList] = await Promise.all([
      db.select().from(menuItems).where(
        ids.length === 1
          ? eq(menuItems.id, Number(ids[0]))
          : sql`${menuItems.id} IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`
      ),
      db.select().from(products).where(
        ids.length === 1
          ? eq(products.id, ids[0])
          : sql`${products.id} IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`
      ),
    ]);

    const batchRows:any[] = await db.select().from(batches).catch(()=>[]);
    const invRows:any[] = await db.select().from(inventory).catch(()=>[]);
    return items.map((item: any) => {
      const batch = item.itemId>=500000 ? batchRows.find((b:any)=>b.id===item.itemId-500000) : null;
      const batchProd = batch ? productList.find((p:any)=>p.id===batch.productId) : null;
      const inv = item.itemId>=10000 && item.itemId<500000 ? invRows.find((i:any)=>i.id===item.itemId-10000) : null;
      if (batch || inv) return { ...item, cProd: batch?.sku || (batchProd as any)?.codigoProduto || String(batch?.id ?? inv?.id ?? item.itemId),
        name: batch ? ((batchProd?.name||"Produto")+(batch.variantName?" – "+batch.variantName:"")) : (inv.customName||inv.name||`Produto ${item.itemId}`),
        barcode: batch?.barcode ?? inv?.barcode ?? null, ncm:(batchProd as any)?.ncm ?? inv?.ncm ?? null, cfop:(batchProd as any)?.cfop ?? inv?.cfop ?? null,
        icmsOrigem:(batchProd as any)?.icmsOrigem ?? 0, icmsSituacaoTributaria:(batchProd as any)?.icmsSituacaoTributaria ?? "400" };
      const mi = menuList.find((m: any) => m.id === item.itemId);
      const pr = productList.find((p: any) => p.id === item.itemId);
      const src = mi || pr;
      return {
        ...item,
        name: src?.name || `Produto ${item.itemId}`,
        barcode: (mi as any)?.barcode ?? null,
        ncm: (mi as any)?.ncm ?? (pr as any)?.ncm ?? null,
        cfop: (mi as any)?.cfop ?? (pr as any)?.cfop ?? null,
        icmsOrigem: (mi as any)?.icmsOrigem ?? 0,
        icmsSituacaoTributaria: (mi as any)?.icmsSituacaoTributaria ?? "400",
      };
    });
  }

  async getPayments(saleId: number): Promise<Payment[]> {
    return await db.select().from(payments).where(eq(payments.saleId, saleId));
  }

  async getNextNfceNumber(enterpriseId: number): Promise<number> {
    const settingsData = await this.getFiscalSettings(enterpriseId);
    if (!settingsData) throw new Error("Configurações fiscais não encontradas");
    
    // Fallback manual se a coluna não existir no objeto
    const currentNumber = (settingsData as any).ultimoNumeroNfce || 0;
    const nextNumber = currentNumber + 1;
    
    try {
      await db.update(fiscalSettings)
        .set({ ultimoNumeroNfce: nextNumber } as any)
        .where(eq(fiscalSettings.id, settingsData.id));
    } catch (e) {
      console.warn("Aviso: Não foi possível atualizar ultimoNumeroNfce (coluna ausente?)");
    }
    
    return nextNumber;
  }

  async createNfce(data: InsertNfce): Promise<Nfce> {
    return await dualWrite(async (database) => {
      const [inserted] = await database.insert(nfce).values(data).returning();
      if (!inserted) throw new Error("Não foi possível obter o documento fiscal recém-criado.");
      return inserted;
    });
  }

  async getNfceHistory(enterpriseId: number): Promise<Nfce[]> {
    return await db.select().from(nfce).orderBy(desc(nfce.dataEmissao));
  }

  async getNfce(id: number): Promise<Nfce | undefined> {
    const [item] = await db.select().from(nfce).where(eq(nfce.id, id));
    return item;
  }

  async getCashRegisters(filters: { startDate?: Date; endDate?: Date }): Promise<CashRegister[]> {
    let conditions = [];
    if (filters.startDate) conditions.push(gte(cashRegisters.openedAt, filters.startDate));
    if (filters.endDate) conditions.push(lte(cashRegisters.openedAt, filters.endDate));
    
    return await db.select()
      .from(cashRegisters)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(cashRegisters.openedAt));
  }

  async getSalesByRegisterId(registerId: number): Promise<Sale[]> {
    return await db.select().from(sales).where(eq(sales.cashRegisterId, registerId));
  }

  async getAllInventoryRestocks(): Promise<InventoryRestock[]> {
    return await db.select().from(inventoryRestocks).orderBy(desc(inventoryRestocks.createdAt));
  }

  async getInventoryRestocks(inventoryId: number): Promise<InventoryRestock[]> {
    return await db.select().from(inventoryRestocks).where(eq(inventoryRestocks.inventoryId, inventoryId)).orderBy(desc(inventoryRestocks.createdAt));
  }

  // ─── Produto → Lotes ──────────────────────────────────────────────────────

  private async _enrichProducts(prods: Product[]) {
    if (prods.length === 0) return [];
    let allBatches: any[] = [];
    try { allBatches = await db.select().from(batches); } catch { allBatches = []; }
    if (allBatches.length === 0) allBatches = rawTableRows("inventory_batches").map(normalizeRowDates);
    return prods.map((p: any) => {
      const pb = allBatches.filter((b: any) => b.productId === p.id && b.quantity > 0);
      const allPb = allBatches.filter((b: any) => b.productId === p.id);
      const totalQuantity = pb.reduce((s: number, b: any) => s + b.quantity, 0);
      const sorted = pb.filter((b: any) => b.expiryDate).sort((a: any, b: any) => (toEpochMs(a.expiryDate) ?? 0) - (toEpochMs(b.expiryDate) ?? 0));
      const nearestExpiry = sorted.length > 0 ? sorted[0].expiryDate : null;
      // Include batch SKUs and barcodes so the frontend can filter by variant code
      const batchSkus = allPb.flatMap((b: any) => [b.sku, b.barcode].filter((v): v is string => !!v));
      const priced=pb.find((b:any)=>b.salePrice!=null) ?? allPb.find((b:any)=>b.salePrice!=null); return { ...p, salePrice: p.salePrice ?? priced?.salePrice ?? null, totalQuantity, nearestExpiry, batchSkus };
    });
  }

  async getProducts() {
    this.logAction("Consulta produtos");
    let prods: any[] = [];
    try { prods = await db.select().from(products).orderBy(asc(products.name)); } catch { prods = []; }
    if (prods.length === 0) {
      prods = rawTableRows("products").map(normalizeRowDates)
        .sort((a: any, b: any) => String(a.name ?? "").localeCompare(String(b.name ?? "")));
    }
    return this._enrichProducts(prods);
  }

  async getProduct(id: number): Promise<Product | undefined> {
    const [p] = await db.select().from(products).where(eq(products.id, id));
    return p;
  }

  async findDuplicateProduct(data: { name: string; brand?: string; flavor?: string; weight?: string; category?: string }): Promise<Product | undefined> {
    const all: any[] = await db.select().from(products);
    const norm = (s?: string | null) => (s || "").trim().toLowerCase();
    const match = all.find((p: any) =>
      norm(p.name) === norm(data.name) &&
      norm(p.brand) === norm(data.brand) &&
      norm(p.flavor) === norm(data.flavor) &&
      norm(p.weight) === norm(data.weight) &&
      norm(p.category) === norm(data.category)
    );
    return match;
  }

  async createProduct(data: InsertProduct): Promise<Product> {
    this.logAction(`Novo produto: ${data.name}`);
    const now = new Date();
    const clean = withoutUndefined({ ...data, createdAt: now, updatedAt: now } as any);

    // sql.js is used as the local mirror. Its prepared binder is stricter than
    // the remote libSQL driver, so write the local row with primitive SQLite values.
    const writeLocal = (forcedId?: number) => {
      const nowSec = Math.floor(now.getTime() / 1000);
      const result: any = localSqlite.prepare(
        `INSERT INTO products
          (id, name, brand, category, flavor, unit, weight, description, image_url,
           min_stock, sale_price, em_liquidacao, ncm, cfop, codigo_balanca,
           codigo_produto, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run([
        forcedId ?? null,
        String(data.name),
        data.brand ?? null,
        data.category ?? null,
        data.flavor ?? null,
        data.unit ?? "Unidade",
        data.weight ?? null,
        data.description ?? null,
        data.imageUrl ?? null,
        data.minStock ?? 5,
        data.salePrice ?? null,
        data.emLiquidacao ? 1 : 0,
        data.ncm ?? null,
        data.cfop ?? null,
        data.codigoBalanca ?? null,
        data.codigoProduto ?? null,
        nowSec,
        nowSec
      ]);
      const generatedId = result.lastInsertRowid
        ?? localSqlite.exec("SELECT last_insert_rowid() AS id")[0]?.values?.[0]?.[0];
      const resolvedId = forcedId ?? Number(generatedId);
      if (!Number.isSafeInteger(resolvedId) || resolvedId <= 0) {
        throw new Error("SQLite não retornou um ID válido para o produto recém-criado.");
      }
      return resolvedId;
    };

    if (neonDb) {
      const [created] = await neonDb.insert(products).values(clean as any).returning();
      if (!created) throw new Error("Neon não retornou o produto recém-criado.");
      // P0: PDV/estoque leem o SQLite — produto só no Neon some da tela.
      // Espelha local com o mesmo id e compensa no Neon se o espelho falhar.
      try {
        writeLocal(Number(created.id));
        persistLocalSqlite();
      } catch (localError) {
        try {
          await neonDb.delete(products).where(eq(products.id, Number(created.id)));
        } catch (rollbackError) {
          console.error("[DB CONSISTENCY] Falha ao reverter produto no Neon após falha local:", rollbackError);
        }
        throw new Error(`Falha ao espelhar produto ID ${created.id} no SQLite local.`, { cause: localError });
      }
      scheduleAutoBackup();
      const [localProduct] = await db.select().from(products).where(eq(products.id, Number(created.id)));
      return (localProduct || created) as Product;
    }

    let productId: number;
    const requestedId = Number((data as any).id);
    if (dbRemote) {
      // Turso is written first so its generated ID can be mirrored exactly to sql.js.
      await dbRemote.insert(products).values(clean as any);
      if (Number.isFinite(requestedId) && requestedId > 0) {
        productId = requestedId;
      } else {
        const [remoteProduct]: any[] = await db.select().from(products)
          .where(eq(products.name, String(data.name)))
          .orderBy(desc(products.id))
          .limit(1);
        productId = Number(remoteProduct?.id);
      }
      if (!Number.isFinite(productId) || productId <= 0) {
        throw new Error("Turso não localizou o produto recém-criado; gravação local cancelada.");
      }
      try {
        writeLocal(productId);
      } catch (localError) {
        // Compensate the remote insert if local mirroring fails, preventing a silent split.
        try {
          await dbRemote.delete(products).where(eq(products.id, productId));
        } catch (rollbackError) {
          console.error("[DB CONSISTENCY] Falha ao reverter produto no Turso após falha local:", rollbackError);
        }
        throw new Error(`Falha ao espelhar produto ID ${productId} no SQLite local.`, { cause: localError });
      }
    } else {
      productId = Number.isFinite(requestedId) && requestedId > 0 ? writeLocal(requestedId) : writeLocal();
    }

    scheduleAutoBackup();
    const [product] = await db.select().from(products).where(eq(products.id, productId));
    if (!product) throw new Error(`Produto criado mas não localizado: ID ${productId}`);
    return product;
  }

  async updateProduct(id: number, data: Partial<InsertProduct>): Promise<Product> {
    this.logAction(`Atualização produto ID:${id}`);
    return await dualWrite(async (database) => {
      await database.update(products).set(withoutUndefined({ ...data, updatedAt: new Date() }) as any).where(eq(products.id, id));
      const [p] = await database.select().from(products).where(eq(products.id, id));
      return p;
    });
  }

  async deleteProduct(id: number): Promise<void> {
    this.logAction(`Exclusão produto ID:${id}`);
    await dualWrite(async (database) => {
      await database.delete(batchLogs).where(eq(batchLogs.productId, id));
      await database.delete(batches).where(eq(batches.productId, id));
      await database.delete(products).where(eq(products.id, id));
    });
  }

  async zeroAllBatchQuantities(zeroedBy: string): Promise<number> {
    this.logAction(`ZERAGEM DE QUANTIDADES DO ESTOQUE por ${zeroedBy}`);
    const result = await dualWrite(async (database) => {
      const updatedRows = await database.update(batches).set({ quantity: 0 }).returning({ id: batches.id });
      return updatedRows.length;
    });
    return result as number;
  }

  async clearAllProducts(clearedBy: string): Promise<void> {
    this.logAction(`LIMPEZA TOTAL DO ESTOQUE por ${clearedBy}`);

    // 1. Salva snapshot antes de deletar
    const allProducts = await db.select().from(products);
    const allBatches  = await db.select().from(batches);

    await db.insert(stockSnapshots).values({
      createdAt: new Date(),
      createdBy: clearedBy,
      productsJson: JSON.stringify(allProducts),
      batchesJson: JSON.stringify(allBatches),
      productCount: allProducts.length,
    });

    // 2. Deleta tudo
    await dualWrite(async (database) => {
      await database.delete(batchLogs);
      await database.delete(batches);
      await database.delete(products);
    });
  }

  async getLatestStockSnapshot(): Promise<{ id: number; createdAt: Date; createdBy: string; productCount: number } | null> {
    const [row] = await db.select().from(stockSnapshots).orderBy(desc(stockSnapshots.id)).limit(1);
    if (!row) return null;
    return {
      id: row.id,
      createdAt: row.createdAt,
      createdBy: row.createdBy,
      productCount: row.productCount,
    };
  }

  async restoreStockSnapshot(): Promise<{ productsRestored: number }> {
    const [row] = await db.select().from(stockSnapshots).orderBy(desc(stockSnapshots.id)).limit(1);
    if (!row) throw new Error("Nenhum snapshot encontrado para restaurar.");

    const savedProducts: any[] = JSON.parse(row.products_json);
    const savedBatches:  any[] = JSON.parse(row.batches_json);

    // Limpa estoque atual antes de restaurar
    await dualWrite(async (database) => {
      await database.delete(batchLogs);
      await database.delete(batches);
      await database.delete(products);
    });

    // Reinserir produtos e mapear IDs antigos → novos
    const idMap = new Map<number, number>();
    for (const p of savedProducts) {
      const oldId = p.id;
      const { id: _id, ...rest } = p;
      const inserted = await dualWrite(async (database) => {
        const [rec] = await database.insert(products).values({
          ...rest,
          createdAt: p.createdAt ? new Date(p.createdAt) : new Date(),
          updatedAt: new Date(),
        }).returning();
        return rec;
      });
      idMap.set(oldId, inserted.id);
    }

    // Reinserir lotes com product_id remapeado
    for (const b of savedBatches) {
      const newProductId = idMap.get(b.productId);
      if (!newProductId) continue;
      const { id: _id, ...rest } = b;
      await dualWrite(async (database) => {
        const [rec] = await database.insert(batches).values({
          ...rest,
          productId: newProductId,
          entryDate: b.entryDate ? new Date(b.entryDate) : new Date(),
          expiryDate: b.expiryDate ? new Date(b.expiryDate) : null,
          manufactureDate: b.manufactureDate ? new Date(b.manufactureDate) : null,
          createdAt: b.createdAt ? new Date(b.createdAt) : new Date(),
        }).returning();
        return rec;
      });
    }

    this.logAction(`RESTAURAÇÃO DO ESTOQUE — ${savedProducts.length} produtos`);
    return { productsRestored: savedProducts.length };
  }

  async getProductBatches(productId: number): Promise<Batch[]> {
    return await db.select().from(batches)
      .where(eq(batches.productId, productId))
      .orderBy(asc(batches.expiryDate), asc(batches.entryDate));
  }

  async createBatch(data: InsertBatch): Promise<Batch> {
    this.logAction(`Novo lote produto ID:${data.productId}`);
    // ── Unicidade: SKU exclusivo por variante ────────────────────────────────
    if ((data as any).sku && String((data as any).sku).trim()) {
      const skuTrim = String((data as any).sku).trim();
      const [dupSku] = await db.select().from(batches).where(eq(batches.sku, skuTrim)).limit(1);
      if (dupSku) {
        throw new Error(`SKU "${skuTrim}" já está sendo utilizado pela variante #${dupSku.id} (produto ID ${dupSku.productId}). Cada variante deve ter um código interno exclusivo.`);
      }
    }
    // ── Unicidade: código de barras exclusivo por variante ───────────────────
    if ((data as any).barcode && String((data as any).barcode).trim()) {
      const bcTrim = String((data as any).barcode).trim();
      const [dupBc] = await db.select().from(batches).where(eq(batches.barcode, bcTrim)).limit(1);
      if (dupBc) {
        throw new Error(`Código de barras "${bcTrim}" já está cadastrado na variante #${dupBc.id} (produto ID ${dupBc.productId}). Cada variante deve ter um EAN/GTIN exclusivo.`);
      }
    }
    const sharedBatchId = await nextSharedId(batches);
    return await dualWrite(async (database) => {
      const now = new Date();
      const [b]: any[] = await database.insert(batches).values(withoutUndefined({ ...data, id: sharedBatchId, createdAt: now }) as any).returning();
      if (!b) throw new Error("Não foi possível obter o lote recém-criado.");
      // log entry
      await database.insert(batchLogs).values({
        productId: data.productId,
        batchId: b.id,
        type: "in",
        quantity: data.quantity,
        reason: "Entrada de lote",
        userId: (data as any).userId || 0,
        createdAt: now,
      } as any);
      return b;
    });
  }

  async updateBatch(id: number, data: Partial<InsertBatch>): Promise<Batch> {
    this.logAction(`Atualização lote ID:${id}`);
    // ── Unicidade: SKU exclusivo (excluindo o próprio lote) ──────────────────
    if ((data as any).sku && String((data as any).sku).trim()) {
      const skuTrim = String((data as any).sku).trim();
      const [dupSku] = await db.select().from(batches)
        .where(and(eq(batches.sku, skuTrim), ne(batches.id, id)))
        .limit(1);
      if (dupSku) {
        throw new Error(`SKU "${skuTrim}" já está sendo utilizado pela variante #${dupSku.id} (produto ID ${dupSku.productId}). Cada variante deve ter um código interno exclusivo.`);
      }
    }
    // ── Unicidade: código de barras exclusivo (excluindo o próprio lote) ─────
    if ((data as any).barcode && String((data as any).barcode).trim()) {
      const bcTrim = String((data as any).barcode).trim();
      const [dupBc] = await db.select().from(batches)
        .where(and(eq(batches.barcode, bcTrim), ne(batches.id, id)))
        .limit(1);
      if (dupBc) {
        throw new Error(`Código de barras "${bcTrim}" já está cadastrado na variante #${dupBc.id} (produto ID ${dupBc.productId}). Cada variante deve ter um EAN/GTIN exclusivo.`);
      }
    }
    return await dualWrite(async (database) => {
      await database.update(batches).set(withoutUndefined(data as any)).where(eq(batches.id, id));
      const [b] = await database.select().from(batches).where(eq(batches.id, id));
      return b;
    });
  }

  async deleteBatch(id: number): Promise<void> {
    this.logAction(`Exclusão lote ID:${id}`);
    await dualWrite(async (database) => {
      await database.delete(batchLogs).where(eq(batchLogs.batchId, id));
      await database.delete(batches).where(eq(batches.id, id));
    });
  }

  async findProductByBarcode(barcode: string) {
    this.logAction(`Busca por código de barras: ${barcode}`);
    const matchingBatches = await db.select().from(batches).where(eq(batches.barcode, barcode));
    if (matchingBatches.length === 0) return null;
    const productIds = Array.from(new Set(matchingBatches.map((b: any) => b.productId)));
    const all = await db.select().from(products);
    const matched = all.filter((p: any) => productIds.includes(p.id));
    if (matched.length === 0) return null;
    const enriched = await this._enrichProducts(matched);
    const result = enriched[0];
    if (!result) return null;
    // Return the specific matched batch (variant) so the caller knows which variant was found
    const matchedBatch = matchingBatches[0];
    return { ...result, matchedBatch };
  }

  async searchProducts(q: string) {
    const all = await db.select().from(products);
    const allBatchesList = await db.select().from(batches);
    const norm = (s?: string | null) => (s || "").toLowerCase();
    const qn = norm(q);
    // Search by barcode, SKU, variant name and supplier code across batches
    const batchMatchSet = new Set(
      allBatchesList.filter((b: any) =>
        norm(b.barcode).includes(qn) ||
        norm(b.supplierCode).includes(qn) ||
        norm((b as any).sku).includes(qn) ||
        norm((b as any).variantName).includes(qn)
      ).map((b: any) => b.productId)
    );
    const matched = all.filter((p: any) =>
      norm(p.name).includes(qn) ||
      norm(p.brand).includes(qn) ||
      norm(p.category).includes(qn) ||
      norm(p.flavor).includes(qn) ||
      norm(p.codigoBalanca).includes(qn) ||
      norm(p.codigoProduto).includes(qn) ||
      batchMatchSet.has(p.id)
    );
    return this._enrichProducts(matched);
  }

  async findProductByVariantSku(sku: string) {
    this.logAction(`Busca por SKU de variante: ${sku}`);
    const norm = (s?: string | null) => (s || "").toLowerCase();
    const allBatchesList = await db.select().from(batches);
    const matchingBatches = allBatchesList.filter((b: any) => norm((b as any).sku) === norm(sku));
    if (matchingBatches.length === 0) return null;
    const productIds = Array.from(new Set<number>(matchingBatches.map((b: any) => Number(b.productId))));
    const all: any[] = await db.select().from(products);
    const matched = all.filter((p: any) => productIds.includes(Number(p.id)));
    if (matched.length === 0) return null;
    const enriched = await this._enrichProducts(matched);
    const result = enriched[0];
    if (!result) return null;
    const matchedBatch = matchingBatches[0];
    return { ...result, matchedBatch };
  }

  async deductBatchesFefo(productId: number, qty: number, userId: number, reason: string): Promise<void> {
    this.logAction(`Baixa FEFO produto ID:${productId} qty:${qty}`);
    await dualWrite(async (database) => {
      // Load active batches sorted FEFO
      const activeBatches = await database.select().from(batches)
        .where(and(eq(batches.productId, productId), gte(batches.quantity, 1)))
        .orderBy(asc(batches.expiryDate), asc(batches.entryDate));
      
      let remaining = qty;
      for (const batch of activeBatches) {
        if (remaining <= 0) break;
        const deduct = Math.min(remaining, batch.quantity);
        await database.update(batches).set({ quantity: batch.quantity - deduct }).where(eq(batches.id, batch.id));
        await database.insert(batchLogs).values({
          productId,
          batchId: batch.id,
          type: "out",
          quantity: deduct,
          reason,
          userId,
          createdAt: new Date(),
        } as any);
        remaining -= deduct;
      }
    });
  }

  async getBatchLogs(productId: number): Promise<BatchLog[]> {
    return await db.select().from(batchLogs)
      .where(eq(batchLogs.productId, productId))
      .orderBy(desc(batchLogs.createdAt));
  }

  async createBatchLog(data: InsertBatchLog): Promise<BatchLog> {
    return await dualWrite(async (database) => {
      const [log] = await database.insert(batchLogs).values({ ...data, createdAt: new Date() } as any).returning();
      return log;
    });
  }
}

export const storage = new DatabaseStorage();
