import { mcpResourceUrl } from "./cloud-run-url.js";
import type { Express } from "express";
import { createServer, type Server } from "http";
import { DatabaseStorage, storage, isStockExpired } from "./storage";
import { api } from "../shared/routes";
import { z } from "zod";
import { 
  insertCashRegisterSchema, 
  insertSaleSchema, 
  insertSaleItemSchema, 
  insertPaymentSchema, 
  insertTransactionSchema, 
  insertTimeClockSchema,
  insertInventorySchema,
  insertProductSchema,
  insertBatchSchema
} from "../shared/schema";
import session from "express-session";
import { sign as signCookieValue } from "cookie-signature";
import createMemoryStore from "memorystore";

const MemoryStore = createMemoryStore(session);
import { WebSocketServer, WebSocket } from "ws";
import passport from "passport";
import { Strategy as LocalStrategy } from "passport-local";
import { scrypt, randomBytes, randomUUID, timingSafeEqual, createHash } from "crypto";
import { promisify } from "util";
import multer from "multer";
import path from "path";
import fs from "fs";
import { verifyMcpAccessToken } from "./mcp-oauth";
import { neonPool } from "./neon-db.js";
import { isLocalMode, ensureLocalSessionSecret, localSourceConfig, localCachePath } from "./local-mode.js";
import { ensureAuditTriggers, localSqlite } from "./db.js";
import { NeonSessionStore } from "./neon-session-store.js";
import { revokeSession, isSessionRevoked } from "./session-revocation.js";
import { registerMarketingAIRoutes } from "./marketing-ai.js";
import { registerTerminalRoutes } from "./terminal/index.js";
import { registerAccountBranchesSqliteRoutes } from "./account-branches-sqlite";
import { defaultPermissionsForRole, emptyPermissions, hasAnyPermission, isValidPasswordForRole, passwordRuleMessage } from "./account-permissions";
import { registerMarketingSqliteRoutes } from "./marketing-sqlite";
import { registerCashierRoutes, validateSaleAgainstConfig } from "./cashier-sqlite";
import { ensureCashierSchema, normalizeDenominationBreakdown, denominationBreakdownTotalCents } from "./cashier-schema.js";
import { registerFinanceiroRoutes } from "./financeiro";
import { registerMobilityRoutes } from "./mobility";

const uploadStorage = multer.diskStorage({
  destination: (_req: any, _file: any, cb: any) => {
    const destination = path.resolve(process.cwd(), "attached_assets/uploads");
    fs.mkdir(destination, { recursive: true }, (error) => cb(error, destination));
  },
  filename: (req: any, file: any, cb: any) => {
    const uniqueSuffix = Date.now() + "-" + Math.round(Math.random() * 1e9);
    cb(null, "admin-upload-" + uniqueSuffix + path.extname(file.originalname).toLowerCase());
  },
});
const privateRegistrationUploadsPath = path.resolve(
  process.env.AURA_PRIVATE_UPLOAD_DIR || (process.env.VERCEL ? path.join("/tmp", "private-registration-uploads") : path.join(process.cwd(), "private_registration_uploads")),
);
const privateRegistrationStorageConfigured = (!process.env.VERCEL && process.env.NODE_ENV !== "production") || Boolean(process.env.AURA_PRIVATE_UPLOAD_DIR);
const privateRegistrationStorage = multer.diskStorage({
  destination: (_req: any, _file: any, cb: any) => {
    fs.mkdir(privateRegistrationUploadsPath, { recursive: true }, (error) => cb(error, privateRegistrationUploadsPath));
  },
  filename: (req: any, file: any, cb: any) => {
    const uniqueSuffix = Date.now() + "-" + Math.round(Math.random() * 1e9);
    cb(null, file.fieldname + "-" + uniqueSuffix + path.extname(file.originalname).toLowerCase());
  },
});
const upload = multer({
  storage: uploadStorage,
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const allowed = new Set(["application/pdf", "image/jpeg", "image/png", "image/webp"]);
    const extensions = new Set([".pdf", ".jpg", ".jpeg", ".png", ".webp"]);
    if (!allowed.has(file.mimetype) || !extensions.has(path.extname(file.originalname).toLowerCase())) {
      return cb(new Error("Envie somente PDF, JPG, PNG ou WEBP."));
    }
    cb(null, true);
  },
});
const publicDocumentUpload = multer({
  storage: privateRegistrationStorage,
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const allowed = new Set(["application/pdf", "image/jpeg", "image/png", "image/webp"]);
    const allowedExtensions = new Set([".pdf", ".jpg", ".jpeg", ".png", ".webp"]);
    if (!allowed.has(file.mimetype) || !allowedExtensions.has(path.extname(file.originalname).toLowerCase())) {
      return cb(new Error("Envie somente PDF, JPG, PNG ou WEBP."));
    }
    cb(null, true);
  },
});

const publicActionWindows = new Map<string, { count: number; resetAt: number }>();
function allowPublicAction(key: string, limit: number, windowMs: number): boolean {
  const now = Date.now();
  if (publicActionWindows.size > 10000) {
    for (const [entry, value] of publicActionWindows) if (value.resetAt <= now) publicActionWindows.delete(entry);
  }
  const current = publicActionWindows.get(key);
  if (!current || current.resetAt <= now) {
    publicActionWindows.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (current.count >= limit) return false;
  current.count += 1;
  return true;
}

const scryptAsync = promisify(scrypt);

function normalizeRole(user: any): string {
  return String(user?.role ?? "").trim().toLowerCase();
}

function hasAdminRole(user: any): boolean {
  const role = normalizeRole(user);
  return role === "admin" || role === "owner" || user?.__masterAccessAuthorized === true || user?.__scopedAdminAuthorized === true;
}

function hasOwnerRole(user: any): boolean {
  return isMasterAccount(user) || user?.__masterAccessAuthorized === true;
}

// AUDITORIA 18/12 lote-seguranca: "owner" é papel DO TENANT (dono da própria
// empresa), nunca dono do sistema. Só usernames-raiz configurados são master;
// sem isso qualquer tenant hibernava/apagava empresa alheia e furava o RBAC.
const SYSTEM_OWNER_USERNAMES = new Set(
  String(process.env.AURA_SYSTEM_OWNER_USERNAMES || "skelletu,orquideas")
    .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
);
function isMasterAccount(user: any): boolean {
  return SYSTEM_OWNER_USERNAMES.has(String(user?.username || "").trim().toLowerCase());
}
function enterpriseScope(user: any): number | null {
  if (isMasterAccount(user) || user?.__masterAccessAuthorized === true) return null; // null = todas (só sistema)
  const id = Number(user?.enterpriseId || 0);
  return Number.isSafeInteger(id) && id > 0 ? id : -1; // -1 = sem empresa: nada
}
function inEnterpriseScope(row: any, scope: number | null): boolean {
  if (scope === null) return true;
  const rowEnterprise = row?.enterpriseId ?? row?.enterprise_id;
  // Legado sem enterprise_id é fail-closed p/ tenant (só sistema enxerga até backfill).
  return rowEnterprise != null && Number(rowEnterprise) === scope;
}

// Fonte única em account-permissions.ts (painel SQLite, rotas Neon e teste):
// trader = dashboard só visualizar + Renda Variável, nenhum outro módulo.
function defaultSqlitePermissions(role: string): Record<string, Record<string, boolean>> {
  return defaultPermissionsForRole(role);
}
function parseSqlitePermissions(value: any, role: string): Record<string, any> {
  try {
    const parsed = typeof value === "string" ? JSON.parse(value) : value;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && Object.keys(parsed).length) return parsed;
  } catch {}
  return defaultSqlitePermissions(role);
}
function moduleForApiPath(pathname: string, method = "GET"): string | null {
  const p = String(pathname || "").split("?")[0];
  const m = String(method || "GET").toUpperCase();
  // Self-service explícito (sessão, sem módulo): nunca prefixo genérico.
  if (p === "/api/user" || p === "/api/auth/me" || p === "/api/auth/logout" ||
      p === "/api/auth/login" || p === "/api/local/bootstrap-session" || p === "/api/local/activate" || p === "/api/bootstrap/pair" || p === "/api/bootstrap/version" || p === "/api/auth/change-password" ||
      p === "/api/auth/authorize-master" || p === "/api/auth/sessions" ||
      /^\/api\/auth\/sessions\/[^/]+$/.test(p) ||
      p === "/api/platform-state" || p === "/api/hibernation" ||
      p === "/api/hibernation/activity" ||
      (m === "POST" && p === "/api/runtime/event") ||
      (m === "GET" && p === "/api/my-enterprises") ||
      // Status mínimo da barra: subordinada autenticada lê só o resumo
      // sanitizado nas rotas; admin/backup/config seguem master-only.
      (m === "GET" && (p === "/api/db/status" || p === "/api/google-drive/status")) ||
      (m === "PUT" && /^\/api\/my-enterprises\/\d+\/select$/.test(p))) return null;
  if (p === "/api/my-enterprises") return "master"; // criar empresa: só sistema
  if (p.startsWith("/api/diag") || p.startsWith("/api/universal")) return "monitoring";
  if (p.startsWith("/api/mcp/compatibility")) return "master";
  if (p.startsWith("/api/windows")) return "settings";
  if (p.startsWith("/api/menu/search") || p.startsWith("/api/menu")) return "cashier";
  if (p.startsWith("/api/admin/account-branches")) return "account_branches";
  if (p.startsWith("/api/admin/monitoring")) return "monitoring";
  if (p.startsWith("/api/marketing")) return "marketing";
  if (p.startsWith("/api/terminal")) return "variable_income";
  if (p.startsWith("/api/mobility")) return "mobility"; // Duzzy Mobility (owner-only na rota)
  if (p.startsWith("/api/time-clock") || p.startsWith("/api/auth/register-fingerprint")) return "timeclock";
  // Leituras que a tela do caixa precisa p/ operar (catálogo/estoque da venda
  // e config fiscal mascarada p/ imprimir DANFE): quem tem caixa lê; escrita
  // segue nos módulos inventory/fiscal. Sem isso a subordinada abria o caixa
  // com catálogo parcial e 403 (logs 20/12/2026 02:08, conta Nataly).
  if (m === "GET" && (p === "/api/fiscal/settings" || p === "/api/inventory" ||
      p === "/api/products" || p === "/api/products/cashier-items")) return "cashier";
  // Emitir NFC-e da venda é operação de quem opera o caixa (create no
  // cashier, escopo = empresa da venda conferido na rota); configurar/
  // consultar fiscal segue módulo fiscal (21/12/2026, subordinada).
  if (m === "POST" && /^\/api\/fiscal\/emitir\/\d+$/.test(p)) return "cashier";
  if (p.startsWith("/api/fiscal")) return "fiscal";
  if (p.startsWith("/api/print/")) return null; // auth + permissão na rota
  if (p.startsWith("/api/labels")) return "labels";
  if (p.startsWith("/api/employees")) return null; // Funcionários: auth + escopo na rota (próprios dados; master vê todos)
  if (p.startsWith("/api/credit-internal/cashier")) return "cashier";
  if (p.startsWith("/api/credit-internal")) return "master";
  if (p === "/api/platform-state") return null; // estado do próprio usuário; auth na rota
  if (p.startsWith("/api/cashier") || p.startsWith("/api/payments/pix")) return "cashier";
  if (p.startsWith("/api/transactions") || p.startsWith("/api/finance") || p.startsWith("/api/financial")) return "finance";
  if (p.startsWith("/api/reports") || p.startsWith("/api/analytics")) return "reports";
  if (p.startsWith("/api/inventory") || p.startsWith("/api/products") || p.startsWith("/api/batches")) return "inventory";
  if (p.startsWith("/api/cash-register") || p.startsWith("/api/cash-registers") || p.startsWith("/api/sales") || p.startsWith("/api/services") || p.startsWith("/api/tickets") || p.startsWith("/api/queue") || p.startsWith("/api/menu-items") || p.startsWith("/api/categories")) return "cashier";
  if (p.startsWith("/api/settings") || p.startsWith("/api/profile") || p.startsWith("/api/enterprise")) return "settings";
  // Formatar/limpar + checkpoints: owner/admin da empresa alcança a rota
  // (módulo settings) e a guarda da rota valida owner/admin/mestre com 403
  // p/ subordinada; resto de /api/database segue só dono do sistema.
  if (p.startsWith("/api/database/format") || p.startsWith("/api/database/checkpoints")) return "settings";
  if (p.startsWith("/api/database") || p.startsWith("/api/db") || p.startsWith("/api/backup") || p.startsWith("/api/google-drive")) return "master";
  if (p.startsWith("/api/runtime") || p.startsWith("/api/observability") || p.startsWith("/api/audit")) return "monitoring";
  if (p.startsWith("/api/admin")) return "master";
  // AUDITORIA 18/12: fail-closed. Rota /api não mapeada NÃO é pública p/
  // autenticado comum; allowlist explícita abaixo, resto exige master.
  if (p === "/api/health" || p === "/api/ready" || p === "/api/runtime/status" ||
      p.startsWith("/api/public/") || p === "/api/download/app" ||
      p === "/api/login" || p === "/api/logout") return null;
  return "__unmapped__";
}
function actionForApiRequest(method: string, pathname: string): string {
  const p = String(pathname || "").toLowerCase();
  // Leitura é sempre view: palavra no caminho (suspended-sales, pending-review)
  // não transforma GET em approve — era o 403 da subordinada no caixa.
  if (method === "GET" || method === "HEAD") return "view";
  if (method === "DELETE" && p.includes("/suspended-sales/")) return "edit";
  if (/\/(cancel|cancelar)(\/|$)/.test(p)) return "administer";
  // Suspender/retomar venda é operação normal do caixa (create/edit), não approve.
  if (/(approve|review|authorize|emit-fiscal|reactivate|restore|settle|reverse)/.test(p)) return "approve";
  if (method === "DELETE") return "delete";
  if (method === "POST") return "create";
  return "edit";
}
function sqlitePermissionAllows(permissions: Record<string, any>, module: string, action: string): boolean {
  const grant = permissions?.[module] || {};
  if (grant.administer === true || grant.access === "full") return true;
  if (action === "view" && (grant.access === "view" || grant.view === true || grant.view === "view")) return true;
  return grant[action] === true || grant[action] === "full";
}

function toPublicUser(user: any) {
  if (!user || typeof user !== "object") return user;
  const safe = { ...user };
  for (const key of Object.keys(safe)) {
    if (/(password|hash|salt|secret|token|credential|private.?key)/i.test(key)) {
      delete safe[key];
    }
  }
  return safe;
}

async function hashPassword(password: string) {
  const salt = randomBytes(16).toString("hex");
  const buf = (await scryptAsync(password, salt, 64)) as Buffer;
  return `${buf.toString("hex")}.${salt}`;
}

async function comparePassword(stored: string, supplied: string) {
  // Legacy or unreconciled accounts can have an empty/malformed password field.
  // Treat those as invalid credentials instead of throwing from scrypt/timingSafeEqual.
  if (typeof stored !== "string" || typeof supplied !== "string" || !stored || !supplied) return false;
  const parts = stored.split(".");
  if (parts.length !== 2) return false;
  const [hashed, salt] = parts;
  if (!/^[0-9a-f]{128}$/i.test(hashed) || !/^[0-9a-f]{32}$/i.test(salt)) return false;
  try {
    const hashedBuf = Buffer.from(hashed, "hex");
    const suppliedBuf = (await scryptAsync(supplied, salt, 64)) as Buffer;
    return hashedBuf.length === suppliedBuf.length && timingSafeEqual(hashedBuf, suppliedBuf);
  } catch {
    return false;
  }
}

async function getAuthoritativeUserById(id: number): Promise<any | undefined> {
  const numericId = Number(id);
  if (!Number.isSafeInteger(numericId) || numericId <= 0) return undefined;
  // SQLite is the system of record. A remote replica is never allowed to
  // override or invalidate the account used to deserialize a browser session.
  return storage.getUser(numericId);
}

async function getAuthoritativeUserByUsername(username: string): Promise<any | undefined> {
  const normalized = String(username ?? "").trim();
  if (!normalized) return undefined;
  // SQLite remains the only credential authority; casing differences must not
  // turn an otherwise valid account name into a false negative.
  const exact = await storage.getUserByUsername(normalized);
  if (exact) return exact;
  const users = await storage.getUsers();
  const wanted = normalized.toLocaleLowerCase("en-US");
  // Login aceita username OU e-mail (usuários do terminal logam com e-mail).
  return users.find((candidate: any) =>
    String(candidate.username || "").trim().toLocaleLowerCase("en-US") === wanted ||
    String(candidate.email || "").trim().toLocaleLowerCase("en-US") === wanted
  );
}

async function getAuthoritativeEnterprise(id: number): Promise<any | undefined> {
  const numericId = Number(id);
  if (!Number.isSafeInteger(numericId) || numericId <= 0) return undefined;
  // SQLite é a fonte (igual usuário/sessão): réplica Neon atrasada com a
  // web hibernando não pode invalidar conta de funcionária ativa.
  const local = await storage.getEnterprise(numericId);
  if (local) return local;
  if (neonPool && neonOperational) {
    const result = await neonPool.query('SELECT id,name,status FROM enterprises WHERE id=$1 LIMIT 1',[numericId]);
    if (result.rows[0]) return result.rows[0];
  }
  return undefined;
}

import { eq, desc, asc, and, isNull, gte, lte, or } from "drizzle-orm";
import { db, dbLocal, getAllDatabases, auditDatabaseParity, tursoClient, persistLocalSqlite, neonOperational, neonSessionStoreReady, lastRestoredDriveCheckpointAt, restoreVerifiedMasterPasswordFromDriveArchives } from "./db";
import { insertFiscalSettingsSchema } from "../shared/schema";
import { getGoogleDriveBackupStatus, backupSqliteToGoogleDrive, requestDurableCheckpoint, refreshDriveCheckpointMetadata } from "./googleDriveBackup";
import { computeDbStatus, isCurrentBackupError } from "./dbStatusLogic";
import { queueDurableRow, queueDurableRows, flushDurableRows, getDurabilityStatus, assertDurableWritable } from "./durability";

// ─── Estoque: unidade canônica e durabilidade ───────────────────────────────
// Banco: quantity/min_stock em unidade-base inteira (un, ou GRAMAS p/ kg —
// igual ao item de venda). API/tela: kg decimal (3 casas) ou unidades.
// Toda mutação de estoque: assertDurableWritable (fail-closed) -> muta ->
// queue linhas+histórico -> flushDurableRows (commit Neon) -> só então 200.
const isKgUnit = (unit: any) => String(unit || "").trim().toLowerCase() === "kg";
function toBaseQuantity(value: any, unit: any, allowZero = false): number {
  const n = Number(String(value).replace(",", "."));
  const base = isKgUnit(unit) ? Math.round(n * 1000) : n;
  if (!Number.isFinite(n) || !Number.isSafeInteger(base) || base < 0 || (!allowZero && base === 0))
    throw Object.assign(new Error(isKgUnit(unit)
      ? "Quantidade inválida: informe kg com até 3 casas (gramas), maior que zero."
      : "Quantidade inválida: informe unidades inteiras, maior que zero."), { status: 400, code: "STOCK_INVALID" });
  return base;
}
const fromBaseQuantity = (value: any, unit: any) =>
  value == null ? value : isKgUnit(unit) ? Math.round(Number(value)) / 1000 : Number(value);
const presentProduct = (prod: any) => !prod ? prod : {
  ...prod,
  minStock: fromBaseQuantity(prod.minStock, prod.unit),
  ...(prod.totalQuantity !== undefined ? { totalQuantity: fromBaseQuantity(prod.totalQuantity, prod.unit) } : {}),
  ...(prod.availableQuantity !== undefined ? { availableQuantity: fromBaseQuantity(prod.availableQuantity, prod.unit) } : {}),
  ...(prod.expiredQuantity !== undefined ? { expiredQuantity: fromBaseQuantity(prod.expiredQuantity, prod.unit) } : {}),
  ...(prod.matchedBatch ? { matchedBatch: presentBatch(prod.matchedBatch, prod.unit) } : {}),
};
const presentBatch = (batch: any, unit: any) => !batch ? batch : {
  ...batch, quantity: fromBaseQuantity(batch.quantity, unit), expired: isStockExpired(batch.expiryDate),
};
const presentInventory = (item: any) => !item ? item : {
  ...item, quantity: fromBaseQuantity(item.quantity, item.unit),
  minStock: fromBaseQuantity(item.minStock, item.unit), expired: isStockExpired(item.expiryDate),
};
const presentStockLog = (log: any, unit: any) => ({ ...log, quantity: fromBaseQuantity(log.quantity, unit) });
function queueLatestStockLog(table: "batch_logs" | "inventory_logs", whereSql: string, params: any[]) {
  queueDurableRows(table, `id=(SELECT MAX(id) FROM ${table} WHERE ${whereSql})`, params);
}
async function confirmStockDurable(reason: string) {
  await flushDurableRows(); // 503 via catch se Neon não confirmar
  requestDurableCheckpoint(reason);
}
const stockErrStatus = (err: any, fallback = 500) => {
  // Erro pode vir embrulhado (multiWrite/transação): procura status/code na
  // cadeia de causas e, p/ estoque insuficiente, nunca devolve 500.
  let e: any = err;
  for (let i = 0; e && i < 5; i++, e = e.cause) {
    if (e.code === "DURABILITY_NOT_CONFIRMED" || /\[DURABILITY\]/.test(String(e.message || ""))) return 503;
    if (Number.isInteger(e.status)) return e.status;
    if (e.code === "STOCK_INSUFFICIENT" || /estoque insuficiente/i.test(String(e.message || ""))) return 409;
  }
  return fallback;
};
// Dinheiro da tela: ""/null/undefined = sem preço (null), nunca NaN/"" no insert.
const moneyCentsOrNull = (v: any): number | null => {
  if (v === undefined || v === null || String(v).trim() === "") return null;
  const n = Number(String(v).replace(",", "."));
  if (!Number.isFinite(n) || n < 0) throw Object.assign(new Error("Preço inválido"), { status: 400, code: "PRICE_INVALID" });
  return Math.round(n * 100);
};
const PRODUCT_FIELDS = ["name","brand","category","flavor","unit","weight","description","imageUrl","salePriceUnit","emLiquidacao","ncm","cfop","codigoBalanca","codigoProduto"];
const BATCH_FIELDS = ["sku","variantName","barcode","batchNumber","supplierCode","supplier","costPriceUnit","salePriceUnit"];
const INVENTORY_FIELDS = ["itemId","itemType","customName","unit","itemsPerUnit","barcode","codigoBalanca","imageUrl","rotation","imageScale","ncm","cfop"];
const pickFields = (body: any, fields: string[]) =>
  // "" da tela vira null: string vazia em coluna numérica/texto quebrava o
  // insert de produto kg (sale_price e afins) na matriz 18/12.
  Object.fromEntries(fields.filter((f) => body?.[f] !== undefined)
    .map((f) => [f, typeof body[f] === "string" && body[f].trim() === "" ? null : body[f]]));

import {
  tickets, users, fiscalSettings,
  products, batches, batchLogs, cashRegisters, sales, saleItems, payments, transactions
} from "../shared/schema.js";

class SqliteSessionStore extends session.Store {
  constructor(
    private readonly sqlite: typeof localSqlite,
    private readonly persist: typeof persistLocalSqlite,
  ) {
    super();
  }

  private expiry(sess: any): number {
    const cookieExpiry = sess?.cookie?.expires ? new Date(sess.cookie.expires).getTime() : NaN;
    if (Number.isFinite(cookieExpiry)) return cookieExpiry;
    const maxAge = Number(sess?.cookie?.maxAge);
    return Date.now() + (Number.isFinite(maxAge) && maxAge > 0 ? maxAge : 30 * 24 * 60 * 60 * 1000);
  }

  get(sid: string, callback: (err?: any, sess?: any) => void): void {
    if (isSessionRevoked(sid)) return callback(null, null);
    try {
      const result = this.sqlite.exec(
        "SELECT sess, expire FROM aura_sessions WHERE sid = ? LIMIT 1",
        [sid],
      );
      const row = result[0]?.values?.[0];
      if (!row) return callback(null, null);
      const expiresAt = Number(row[1]);
      if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
        this.sqlite.run("DELETE FROM aura_sessions WHERE sid = ?", [sid]);
        this.persist();
        return callback(null, null);
      }
      try {
        return callback(null, JSON.parse(String(row[0])));
      } catch {
        this.sqlite.run("DELETE FROM aura_sessions WHERE sid = ?", [sid]);
        this.persist();
        return callback(null, null);
      }
    } catch (error) {
      callback(error);
    }
  }

  set(sid: string, sess: any, callback?: (err?: any) => void): void {
    // Requisição em voo durante o logout não ressuscita a sessão.
    if (isSessionRevoked(sid)) return callback?.(null);
    try {
      this.sqlite.run(
        "INSERT INTO aura_sessions (sid, sess, expire) VALUES (?, ?, ?) ON CONFLICT(sid) DO UPDATE SET sess = excluded.sess, expire = excluded.expire",
        [sid, JSON.stringify(sess), this.expiry(sess)],
      );
      this.persist();
      callback?.(null);
    } catch (error) {
      callback?.(error);
    }
  }

  destroy(sid: string, callback?: (err?: any) => void): void {
    try {
      this.sqlite.run("DELETE FROM aura_sessions WHERE sid = ?", [sid]);
      this.persist();
      callback?.(null);
    } catch (error) {
      callback?.(error);
    }
  }

  touch(sid: string, sess: any, callback?: (err?: any) => void): void {
    if (isSessionRevoked(sid)) return callback?.(null);
    try {
      // Touch may refresh an existing session but must never recreate a revoked one.
      this.sqlite.run(
        "UPDATE aura_sessions SET sess = ?, expire = ? WHERE sid = ?",
        [JSON.stringify(sess), this.expiry(sess), sid],
      );
      this.persist();
      callback?.(null);
    } catch (error) {
      callback?.(error);
    }
  }

  async listForUser(userId: number): Promise<Array<{ sid: string; session: any; expire: number }>> {
    const result = this.sqlite.exec("SELECT sid, sess, expire FROM aura_sessions WHERE expire > ?", [Date.now()]);
    const matches: Array<{ sid: string; session: any; expire: number }> = [];
    for (const row of result[0]?.values || []) {
      try {
        const value = JSON.parse(String(row[1]));
        if (Number(value?.passport?.user) === Number(userId)) {
          matches.push({ sid: String(row[0]), session: value, expire: Number(row[2]) });
        }
      } catch {
        // Malformed sessions cannot be attributed safely to an account.
      }
    }
    return matches;
  }
}

export class TursoSessionStore extends session.Store {
  constructor(private readonly client: NonNullable<typeof tursoClient>) {
    super();
    const cleanup = setInterval(() => {
      void this.client.execute({ sql: "DELETE FROM aura_sessions WHERE expire <= ?", args: [Date.now()] })
        .catch((error: any) => console.warn("[SESSION] Expired session cleanup failed:", error?.message || error));
    }, 60 * 60 * 1000);
    cleanup.unref?.();
  }

  private expiry(sess: any): number {
    const cookieExpiry = sess?.cookie?.expires ? new Date(sess.cookie.expires).getTime() : NaN;
    if (Number.isFinite(cookieExpiry)) return cookieExpiry;
    const maxAge = Number(sess?.cookie?.maxAge);
    return Date.now() + (Number.isFinite(maxAge) && maxAge > 0 ? maxAge : 30 * 24 * 60 * 60 * 1000);
  }

  get(sid: string, callback: (err?: any, sess?: any) => void): void {
    void this.client.execute({ sql: "SELECT sess, expire FROM aura_sessions WHERE sid = ? LIMIT 1", args: [sid] })
      .then(async (result: any) => {
        const row = result.rows[0] as any;
        if (!row) return callback(null, null);
        const expiresAt = Number(row.expire ?? row[1]);
        if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
          await this.client.execute({ sql: "DELETE FROM aura_sessions WHERE sid = ?", args: [sid] });
          return callback(null, null);
        }
        try {
          return callback(null, JSON.parse(String(row.sess ?? row[0])));
        } catch {
          await this.client.execute({ sql: "DELETE FROM aura_sessions WHERE sid = ?", args: [sid] });
          return callback(null, null);
        }
      })
      .catch((error: any) => callback(error));
  }

  set(sid: string, sess: any, callback?: (err?: any) => void): void {
    void this.client.execute({
      sql: "INSERT INTO aura_sessions (sid, sess, expire) VALUES (?, ?, ?) ON CONFLICT(sid) DO UPDATE SET sess = excluded.sess, expire = excluded.expire",
      args: [sid, JSON.stringify(sess), this.expiry(sess)],
    }).then(() => callback?.(null)).catch((error: any) => callback?.(error));
  }

  destroy(sid: string, callback?: (err?: any) => void): void {
    void this.client.execute({ sql: "DELETE FROM aura_sessions WHERE sid = ?", args: [sid] })
      .then(() => callback?.(null)).catch((error: any) => callback?.(error));
  }

  touch(sid: string, sess: any, callback?: (err?: any) => void): void {
    void this.client.execute({
      sql: "UPDATE aura_sessions SET sess = ?, expire = ? WHERE sid = ?",
      args: [JSON.stringify(sess), this.expiry(sess), sid],
    }).then(() => callback?.(null)).catch((error: any) => callback?.(error));
  }
}

// AUDITORIA 18/12 lote-seguranca: migração idempotente enterprise_id +
// idempotency_key no SQLite autoritativo. Backfill só quando inequívoco
// (empresa única) ou por relação (lote→produto, log→lote/estoque); legado
// ambíguo fica NULL e fail-closed p/ tenant até atribuição manual do master.
function ensureSecuritySchema() {
  const cols = (table: string) => (localSqlite.exec(`PRAGMA table_info("${table}")`)[0]?.values ?? []).map((r: any[]) => String(r[1]));
  const addCol = (table: string, col: string, ddl: string) => {
    try { if (cols(table).length && !cols(table).includes(col)) localSqlite.run(`ALTER TABLE "${table}" ADD COLUMN ${ddl}`); } catch (e:any) { console.error("[SECURITY-SCHEMA]", table, col, e?.message); }
  };
  for (const table of ["products","batches","inventory","inventory_logs","inventory_restocks","batch_logs","stock_snapshots","nfce"])
    addCol(table, "enterprise_id", "enterprise_id INTEGER");
  addCol("sales", "idempotency_key", "idempotency_key TEXT");
  addCol("sales", "idempotency_request_hash", "idempotency_request_hash TEXT");
  try { localSqlite.run("DROP INDEX IF EXISTS sales_idempotency_key_unique"); } catch {}
  try { localSqlite.run("CREATE UNIQUE INDEX IF NOT EXISTS sales_enterprise_idempotency_unique ON sales(enterprise_id,idempotency_key) WHERE idempotency_key IS NOT NULL"); } catch {}
  try {
    const ents = localSqlite.exec("SELECT id FROM enterprises")[0]?.values ?? [];
    if (ents.length === 1) {
      const only = Number(ents[0][0]);
      for (const table of ["products","batches","inventory","inventory_logs","inventory_restocks","batch_logs","stock_snapshots"])
        try { localSqlite.run(`UPDATE "${table}" SET enterprise_id=? WHERE enterprise_id IS NULL`, [only]); } catch {}
    }
    try { localSqlite.run("UPDATE batches SET enterprise_id=(SELECT enterprise_id FROM products WHERE products.id=batches.product_id) WHERE enterprise_id IS NULL"); } catch {}
    try { localSqlite.run("UPDATE batch_logs SET enterprise_id=(SELECT enterprise_id FROM batches WHERE batches.id=batch_logs.batch_id) WHERE enterprise_id IS NULL"); } catch {}
    try { localSqlite.run("UPDATE inventory_logs SET enterprise_id=(SELECT enterprise_id FROM inventory WHERE inventory.id=inventory_logs.inventory_id) WHERE enterprise_id IS NULL"); } catch {}
    try { localSqlite.run("UPDATE inventory_restocks SET enterprise_id=(SELECT enterprise_id FROM inventory WHERE inventory.id=inventory_restocks.inventory_id) WHERE enterprise_id IS NULL"); } catch {}
    try { localSqlite.run("UPDATE nfce SET enterprise_id=(SELECT enterprise_id FROM sales WHERE sales.id=nfce.sale_id) WHERE enterprise_id IS NULL"); } catch {}
    // Inferência inequívoca por uso real: lote/estoque só entra se TODAS as
    // vendas/logs apontam para uma única empresa; ambíguo continua NULL.
    try { localSqlite.run(`UPDATE batches SET enterprise_id=(SELECT MIN(s.enterprise_id) FROM sale_items si JOIN sales s ON s.id=si.sale_id WHERE si.item_id=500000+batches.id AND s.enterprise_id IS NOT NULL) WHERE enterprise_id IS NULL AND (SELECT COUNT(DISTINCT s.enterprise_id) FROM sale_items si JOIN sales s ON s.id=si.sale_id WHERE si.item_id=500000+batches.id AND s.enterprise_id IS NOT NULL)=1`); } catch {}
    try { localSqlite.run(`UPDATE inventory SET enterprise_id=(SELECT MIN(s.enterprise_id) FROM sale_items si JOIN sales s ON s.id=si.sale_id WHERE si.item_id=10000+inventory.id AND s.enterprise_id IS NOT NULL) WHERE enterprise_id IS NULL AND (SELECT COUNT(DISTINCT s.enterprise_id) FROM sale_items si JOIN sales s ON s.id=si.sale_id WHERE si.item_id=10000+inventory.id AND s.enterprise_id IS NOT NULL)=1`); } catch {}
    try { localSqlite.run("UPDATE products SET enterprise_id=(SELECT MIN(enterprise_id) FROM batches WHERE batches.product_id=products.id AND enterprise_id IS NOT NULL) WHERE enterprise_id IS NULL AND (SELECT COUNT(DISTINCT enterprise_id) FROM batches WHERE batches.product_id=products.id AND enterprise_id IS NOT NULL)=1"); } catch {}
  } catch (e:any) { console.error("[SECURITY-SCHEMA] backfill", e?.message); }
}

export async function registerRoutes(
  httpServer: Server,
  app: Express
): Promise<Server> {
  // Login/RBAC são autoritativos no SQLite: conta criada só no Neon não loga
  // nem aparece no painel master. Espelha usuário+controles no SQLite com o
  // mesmo id; conflito com outra conta é erro (nunca sobrescreve em silêncio).
  const mirrorSqliteAccount = (account: {
    id: number; username: string; email: string | null; passwordHash: string;
    role: string; enterpriseId: number | null; permissions: any;
    status?: string; updatedBy: number;
  }) => {
    const existing = localSqlite.exec(
      "SELECT id,username,email,role,enterprise_id FROM users WHERE id=? OR LOWER(username)=LOWER(?) OR (email IS NOT NULL AND ? IS NOT NULL AND LOWER(email)=LOWER(?))",
      [account.id, account.username, account.email, account.email],
    )[0]?.values?.[0];
    if (existing) {
      const same = Number(existing[0]) === account.id &&
        String(existing[1]).toLowerCase() === account.username.toLowerCase();
      if (!same) throw new Error("Conflito de conta no banco local ao espelhar cadastro.");
      localSqlite.run(
        "UPDATE users SET email=?,password=?,role=?,enterprise_id=? WHERE id=?",
        [account.email, account.passwordHash, account.role, account.enterpriseId, account.id],
      );
    } else {
      localSqlite.run(
        "INSERT INTO users(id,username,email,password,role,enterprise_id) VALUES(?,?,?,?,?,?)",
        [account.id, account.username, account.email, account.passwordHash, account.role, account.enterpriseId],
      );
    }
    localSqlite.run(
      "INSERT INTO aura_account_controls(user_id,status,permissions,updated_by,updated_at) VALUES(?,?,?,?,?) " +
      "ON CONFLICT(user_id) DO UPDATE SET status=excluded.status,permissions=excluded.permissions,updated_by=excluded.updated_by,updated_at=excluded.updated_at",
      [account.id, account.status || "active", JSON.stringify(account.permissions), account.updatedBy, Date.now()],
    );
    persistLocalSqlite();
  };
  // QA isolado só existe se for explicitamente marcado (ex.: um serviço
  // Cloud Run de homologação com AURA_QA_RUNTIME=true). Produção nunca.
  const isIsolatedQaRuntime = process.env.AURA_QA_RUNTIME === "true";
  // Trusted Aurora/Universal service-to-service operator authentication.
  // This keeps the normal browser session flow intact while allowing the
  // Universal Server to execute the same authenticated Aura modules on behalf
  // of Aurora. The token must be shared only between trusted services.
  app.use(async (req: any, res: any, next: any) => {
    const expectedToken = String(process.env.AURORA_OPERATOR_TOKEN || process.env.AURA_AGENT_TOKEN || "").trim();
    const suppliedToken = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "").trim();
    const isDirectMcp = String(req.headers["x-mcp-direct-control"] || "") === "true";
    const mcpResource = mcpResourceUrl();
    const mcpClaims = isDirectMcp
      ? (verifyMcpAccessToken(suppliedToken, "aura.read", mcpResource) || verifyMcpAccessToken(suppliedToken, "aura.execute", mcpResource))
      : null;
    if ((!expectedToken || suppliedToken !== expectedToken) && !mcpClaims) return next();

    try {
      const tokenSubject = mcpClaims?.sub ? String(mcpClaims.sub).trim() : "";
      const operatorUsername = String(process.env.AURA_AGENT_OPERATOR_USERNAME || "").trim();
      const configuredOperator = operatorUsername
        ? await storage.getUserByUsername(operatorUsername)
        : null;
      const tokenOperator = tokenSubject
        ? await storage.getUser(Number(tokenSubject)).catch(() => undefined)
        : null;
      const operator = tokenOperator || configuredOperator;
      if (!operator || !["admin", "owner"].includes(String(operator.role).toLowerCase())) {
        return res.status(403).json({ message: "Configured Aura operator is missing or lacks admin privileges" });
      }
      req.user = operator;
      req.auroraOperator = true;
      req.mcpClaims = mcpClaims;
      return next();
    } catch (error) {
      console.error("Aurora service authentication failed:", error);
      return res.status(503).json({ message: "Aurora service authentication failed" });
    }
  });

  // WebSocket do AuraPrinter (etiquetas + fila de impressão) — pareamento de
  // dispositivo autenticado por token (header Authorization: Bearer). O token
  // nunca é devolvido em nenhuma resposta/status.
  // maxPayload 2MB: job ESC/POS em base64 (~1,5MB de binário) cabe numa
  // mensagem só; acima disso o ws fecha a conexão (1009).
  const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
  let windowsClient: WebSocket | null = null;
  let windowsLastSeenAt: number | null = null;
  let windowsHelloAt: number | null = null;
  let windowsPrinters: any[] = [];
  let windowsCapabilities: any = null;
  const labelsWsToken = String(process.env.AURA_LABELS_WS_TOKEN || "").trim();

  function isValidLabelsToken(supplied: string): boolean {
    if (!labelsWsToken || !supplied) return false;
    const expected = Buffer.from(labelsWsToken, "utf8");
    const actual = Buffer.from(supplied, "utf8");
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }

  // Hello/status nunca expõem segredo: remove chaves token/secret/password
  // (recursivo, com teto de profundidade/tamanho) do que o dispositivo manda.
  const sanitizeDeviceValue = (value: any, depth = 0): any => {
    if (depth > 4) return undefined;
    if (Array.isArray(value)) return value.slice(0, 50).map((v) => sanitizeDeviceValue(v, depth + 1));
    if (value && typeof value === "object") {
      const out: Record<string, any> = {};
      for (const [k, v] of Object.entries(value).slice(0, 50)) {
        if (/(token|secret|password|credential|private.?key)/i.test(k)) continue;
        const clean = sanitizeDeviceValue(v, depth + 1);
        if (clean !== undefined) out[k] = clean;
      }
      return out;
    }
    return typeof value === "string" ? value.slice(0, 500) : value;
  };

  type PendingPrintJob = {
    resolve: (ack: any) => void;
    reject: (err: any) => void;
    timer: ReturnType<typeof setTimeout>;
  };
  const pendingPrintJobs = new Map<string, PendingPrintJob>();
  const printError = (status: number, code: string, message: string, jobId?: string) =>
    Object.assign(new Error(message), { status, code, jobId });

  /**
   * Envia um job ao AuraPrinter e aguarda PRINT_ACK/PRINT_ERROR com o mesmo
   * jobId. Timeout/desconexão NÃO significa "não imprimiu": o erro carrega o
   * jobId p/ conferência, e quem chama não deve reenviar automaticamente.
   */
  function sendPrintJob(
    type: "PRINT_JOB" | "PRINT_LABEL",
    payload: any,
    timeoutMs = 15_000,
  ): Promise<{ jobId: string; ack: any }> {
    const jobId = randomUUID();
    if (!windowsClient || windowsClient.readyState !== WebSocket.OPEN) {
      return Promise.reject(printError(503, "PRINTER_OFFLINE", "APP WINDOWS OFFLINE", jobId));
    }
    const client = windowsClient;
    const message = JSON.stringify({ ...(payload && typeof payload === "object" ? payload : {}),
      type, jobId, payload });
    if (Buffer.byteLength(message, "utf8") > 2 * 1024 * 1024 - 1024) {
      return Promise.reject(printError(413, "PRINT_JOB_TOO_LARGE",
        "Job de impressão acima de 2MB; reduza o payload/base64.", jobId));
    }
    const wait = Math.min(60_000, Math.max(1_000, Math.round(timeoutMs) || 15_000));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingPrintJobs.delete(jobId);
        reject(printError(504, "PRINT_TIMEOUT",
          "AuraPrinter não confirmou (PRINT_ACK) no prazo; confira a impressora antes de reenviar.", jobId));
      }, wait);
      timer.unref?.();
      pendingPrintJobs.set(jobId, { resolve: (ack) => resolve({ jobId, ack }), reject, timer });
      try {
        client.send(message, (err) => {
          if (!err) return;
          const pending = pendingPrintJobs.get(jobId);
          if (pending) {
            pendingPrintJobs.delete(jobId);
            clearTimeout(pending.timer);
            reject(printError(503, "PRINTER_OFFLINE", "Falha ao enviar ao AuraPrinter.", jobId));
          }
        });
      } catch {
        pendingPrintJobs.delete(jobId);
        clearTimeout(timer);
        reject(printError(503, "PRINTER_OFFLINE", "Falha ao enviar ao AuraPrinter.", jobId));
      }
    });
  }
  const rejectAllPendingPrintJobs = (code: string, message: string) => {
    for (const [jobId, pending] of pendingPrintJobs) {
      clearTimeout(pending.timer);
      pending.reject(printError(503, code, message, jobId));
    }
    pendingPrintJobs.clear();
  };
  const printStatus = () => ({
    connected: !!windowsClient && windowsClient.readyState === WebSocket.OPEN,
    appConnected: !!windowsClient && windowsClient.readyState === WebSocket.OPEN,
    configured: !!labelsWsToken,
    lastSeenAt: windowsLastSeenAt,
    helloAt: windowsHelloAt,
    printers: windowsPrinters,
    capabilities: windowsCapabilities,
    pendingJobs: pendingPrintJobs.size,
  });

  httpServer.on("upgrade", (request, socket, head) => {
    const pathname = String(request.url || "").split("?")[0];
    if (pathname !== "/ws/labels") return;

    const authorization = String(request.headers.authorization || "");
    const suppliedToken = authorization.replace(/^Bearer\s+/i, "").trim();
    if (!labelsWsToken) {
      socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    if (!isValidLabelsToken(suppliedToken)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit("connection", ws, request);
    });
  });

  wss.on("connection", (ws) => {
    let registeredWindowsClient = false;
    ws.send(JSON.stringify({ type: "SERVER_HELLO", message: "Conectado ao Aura System" }));

    const applyHello = (data: any) => {
      windowsPrinters = Array.isArray(data?.printers)
        ? sanitizeDeviceValue(data.printers) : [];
      windowsCapabilities = data?.capabilities !== undefined
        ? sanitizeDeviceValue(data.capabilities) : null;
      windowsHelloAt = Date.now();
      windowsLastSeenAt = Date.now();
    };

    ws.on("message", (msg) => {
      let data: any;
      try { data = JSON.parse(msg.toString()); }
      catch {
        if (!registeredWindowsClient) ws.close(1008, "Mensagem inválida");
        return; // pós-hello: mensagem ilegível é ignorada, conexão segue
      }
      const type = String(data?.type || "");
      if (!registeredWindowsClient) {
        if (!["WINDOWS_HELLO", "HELLO", "AURAPRINTER_HELLO"].includes(type)) {
          ws.close(1008, "Handshake obrigatório");
          return;
        }
        registeredWindowsClient = true;
        const previousClient = windowsClient;
        windowsClient = ws;
        applyHello(data);
        const _hb = setInterval(() => {
          if (ws.readyState !== WebSocket.OPEN) { clearInterval(_hb); return; }
          if (windowsLastSeenAt && Date.now() - windowsLastSeenAt > 75000) {
            ws.terminate(); clearInterval(_hb); return;
          }
          try { ws.ping(); } catch {}
        }, 30000);
        _hb.unref?.();
        ws.on("pong", () => { windowsLastSeenAt = Date.now(); });
        ws.on("close", () => clearInterval(_hb));
        if (previousClient && previousClient !== ws && previousClient.readyState === WebSocket.OPEN) {
          previousClient.close(4001, "Substituído por uma conexão autenticada mais recente");
          rejectAllPendingPrintJobs("PRINTER_DISCONNECTED",
            "AuraPrinter reconectou com job pendente; confira a impressora antes de reenviar.");
        }
        ws.send(JSON.stringify({ type: "HELLO_ACK", message: "Dispositivo autenticado e registrado" }));
        console.log("AuraPrinter authenticated and connected",
          { printers: windowsPrinters.length });
        return;
      }
      // Pós-hello: ACK/ERROR da fila, re-hello (impressoras mudaram), ping.
      windowsLastSeenAt = Date.now();
      if (["WINDOWS_HELLO", "HELLO", "AURAPRINTER_HELLO"].includes(type)) {
        if (ws === windowsClient) applyHello(data);
        ws.send(JSON.stringify({ type: "HELLO_ACK", message: "Dispositivo autenticado e registrado" }));
        return;
      }
      if (type === "PING") { ws.send(JSON.stringify({ type: "PONG" })); return; }
      if (["PRINT_ACK", "PRINT_JOB_ACK", "PRINT_ERROR", "PRINT_JOB_ERROR"].includes(type)) {
        const jobId = String(data?.jobId || data?.id || "");
        const pending = pendingPrintJobs.get(jobId);
        if (!pending) return; // ACK tardio/desconhecido: nada a confirmar
        pendingPrintJobs.delete(jobId);
        clearTimeout(pending.timer);
        if (type.includes("ERROR")) {
          pending.reject(printError(502, "PRINT_ERROR",
            String(data?.message || data?.error || "AuraPrinter recusou/falhou o job.").slice(0, 500),
            jobId));
        } else {
          pending.resolve(sanitizeDeviceValue(data));
        }
        return;
      }
      // Tipo desconhecido pós-hello: ignora (compat com versões futuras).
    });

    ws.on("close", () => {
      if (ws === windowsClient) {
        windowsClient = null;
        windowsPrinters = [];
        windowsCapabilities = null;
        windowsHelloAt = null;
        rejectAllPendingPrintJobs("PRINTER_DISCONNECTED",
          "AuraPrinter desconectou com job pendente; confira a impressora antes de reenviar.");
        console.log("AuraPrinter disconnected");
      }
    });
  });

  // Session & Auth Setup
  ensureLocalSessionSecret(); // modo local: segredo do aparelho, sem hosting
  const sessionSecret = String(process.env.SESSION_SECRET || "").trim();
  if (process.env.NODE_ENV === "production" && sessionSecret.length < 32) {
    throw new Error("[SECURITY] SESSION_SECRET precisa conter pelo menos 32 caracteres em produção; segredo fixo conhecido foi removido.");
  }
  // Browser authentication must use the same authoritative SQLite database as user records.
  // Remote replicas (Neon/Turso) are deliberately excluded from the session hot path:
  // their quota, latency, or outages must never invalidate a valid browser login.
  // MODO LOCAL (PC/APK, backend no aparelho, Drive principal): a sessão
  // é do SQLite local, NUNCA do Neon. Bug 23/12 15:21: com a store no
  // Neon, o timeout de conexão do pool travou hibernation/activity por
  // 20,7s, o logout nunca confirmou o destroy e a Nataly voltou logada.
  // Neon é contingência/espelho — não pode travar login/logout/user.
  const useNeonSessions = !isLocalMode() && neonSessionStoreReady && Boolean(neonPool);
  const sessionStore = useNeonSessions
    ? new NeonSessionStore(neonPool!)
    : new SqliteSessionStore(localSqlite, persistLocalSqlite);
  console.log(useNeonSessions
    ? "[SESSION] Shared persistent session store: Neon PostgreSQL."
    : isLocalMode()
      ? "[SESSION] Local SQLite session store active (modo local: sessão no aparelho, Neon fora do caminho de auth)."
      : "[SESSION] Local SQLite session store active; Neon session store unavailable.");
  // Ponte de sessão do app nativo local (APK Capacitor, 21/12/2026): a
  // origem https://localhost do frontend embutido é cross-site para o
  // backend local (ex.: http://192.168.x.x:5010), então o cookie de sessão
  // (Secure/SameSite=Lax) não atravessa. O app guarda o id da própria
  // sessão (emitido no login via header X-Aura-Session, só para quem manda
  // X-Aura-Native) e o apresenta como Bearer; aqui ele vira o cookie
  // assinado equivalente antes do express-session. Nenhum segredo de
  // banco vai para o APK — só a sessão do usuário logado.
  app.use((req: any, _res: any, next: any) => {
    try {
      const auth = String(req.headers?.authorization || "");
      const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
      const queryToken = req.path === "/api/marketing/events"
        ? String((req.query as any)?.aura_token || "").trim() : "";
      const sessionId = bearer || queryToken;
      const hasSessionCookie = /(?:^|;\s*)connect\.sid=/.test(String(req.headers?.cookie || ""));
      if (sessionId && !hasSessionCookie && /^[A-Za-z0-9_-]{16,128}$/.test(sessionId)) {
        const secret = String(process.env.SESSION_SECRET || "").trim()
          || "aura-local-development-only-secret";
        const signed = "s:" + signCookieValue(sessionId, secret);
        req.headers.cookie = (req.headers.cookie ? req.headers.cookie + "; " : "")
          + "connect.sid=" + encodeURIComponent(signed);
      }
    } catch {}
    next();
  });

  app.use(
    session({
      store: sessionStore,
      secret: sessionSecret || "aura-local-development-only-secret",
      resave: false,
      saveUninitialized: false,
      cookie: {
        // MODO LOCAL: http://127.0.0.1 não é HTTPS — cookie Secure nunca
        // voltaria e o login cairia a cada request. Só com opt-in explícito.
        secure: process.env.SESSION_COOKIE_SECURE === "true"
          ? true
          : isLocalMode() || (isIsolatedQaRuntime && process.env.SESSION_COOKIE_SECURE === "false")
            ? false
            : process.env.NODE_ENV === "production",
        httpOnly: true,
        sameSite: "lax",
        maxAge: 30 * 24 * 60 * 60 * 1000,
      },
    })
  );

  app.use(passport.initialize());
  app.use(passport.session());

  // Sid revogado por logout: 401 imediato em qualquer rota da API,
  // mesmo que o DELETE na store tenha atrasado/falhado ou uma escrita
  // concorrente tenha recriado a linha. Logout repetido continua 200
  // (idempotente) e login novo gera sid novo, nunca reusado.
  app.use((req: any, res: any, next: any) => {
    if (!req.sessionID || !isSessionRevoked(req.sessionID)) return next();
    if (req.path === api.auth.logout.path || req.path === api.auth.login.path) return next();
    try { req.session?.destroy?.(() => {}); } catch {}
    res.clearCookie("connect.sid", { path: "/", httpOnly: true, sameSite: "lax" });
    if (String(req.path || "").startsWith("/api/")) {
      return res.status(401).json({ code: "UNAUTHENTICATED", message: "Unauthorized" });
    }
    req.user = undefined;
    return next();
  });

  // A successful master-password authorization grants temporary privileged access
  // without changing the user's real account role in the database.
  app.use((req: any, _res, next) => {
    const expiresAt = Number((req.session as any)?.masterAccessUntil || 0);
    if (
      req.isAuthenticated?.() &&
      Number.isFinite(expiresAt) &&
      expiresAt > Date.now() &&
      req.user
    ) {
      Object.defineProperty(req.user, "__masterAccessAuthorized", {
        value: true,
        enumerable: false,
        configurable: true,
      });
    }
    next();
  });

  // SQLite is the source of truth for account status and module permissions.
  ensureSecuritySchema();
  localSqlite.exec("CREATE TABLE IF NOT EXISTS aura_account_controls(user_id INTEGER PRIMARY KEY,status TEXT NOT NULL DEFAULT 'active',permissions TEXT NOT NULL DEFAULT '{}',updated_by INTEGER,updated_at INTEGER NOT NULL DEFAULT 0)");
  app.use((req: any, res: any, next: any) => {
    const method = String(req.method || "GET").toUpperCase();
    const pathOnly = String(req.path || "");
    // Fail-closed também p/ anônimo: só allowlist pública explícita passa sem
    // sessão (cardápio/fila do cliente, login, health, download, hibernação).
    const publicApi =
      (method === "GET" && ["/api/health","/api/ready","/api/runtime/status","/api/download/app","/api/bootstrap/version","/api/hibernation","/api/services","/api/queue/state","/api/categories","/api/menu-items"].includes(pathOnly)) ||
      (method === "POST" && ["/api/auth/login","/api/auth/logout","/api/local/bootstrap-session","/api/local/activate","/api/bootstrap/pair","/api/public/register","/api/public/upload","/api/tickets"].includes(pathOnly));
    if (pathOnly.startsWith("/api/") && publicApi) return next();
    if (!req.user) {
      if (pathOnly.startsWith("/api/")) return res.status(401).json({code:"UNAUTHENTICATED",message:"Unauthorized"});
      return next();
    }
    const user = req.user as any;
    if (req.auroraOperator || req.mcpClaims) { user.__scopedAdminAuthorized = true; user.__rbacChecked = `${method} ${pathOnly}`; return next(); }
    // Rota /api inventada/não mapeada: 403 p/ qualquer logado (inclusive
    // master) — antes o bypass master caía no 404 do Express (matriz 18/12).
    if (pathOnly.startsWith("/api/") && moduleForApiPath(pathOnly, method) === "__unmapped__") {
      return res.status(403).json({code:"ROUTE_NOT_MAPPED",message:"Rota não mapeada nas permissões do sistema."});
    }
    if (isMasterAccount(user)) {
      user.accountStatus = "active";
      return next();
    }
    try {
      const row = localSqlite.exec("SELECT status,permissions FROM aura_account_controls WHERE user_id=? LIMIT 1",[Number(user.id)])[0]?.values?.[0];
      const status = String(row?.[0] || "active");
      const permissions = parseSqlitePermissions(row?.[1], normalizeRole(user));
      user.accountStatus = status;
      user.permissions = permissions;
      if (status === "suspended" && !["/api/user","/api/auth/me","/api/auth/logout"].includes(req.path)) {
        return res.status(403).json({code:"ACCOUNT_SUSPENDED",message:"Conta suspensa. Procure a conta master."});
      }
      if (user.__masterAccessAuthorized === true) return next();
      const module = moduleForApiPath(req.path, method);
      if (!module) return next();
      if (module === "__unmapped__" || module === "master" || module === "account_branches") {
        // Master/ramificação/unmapped: só dono do SISTEMA, owner de tenant não.
        return res.status(403).json({code:"SYSTEM_OWNER_REQUIRED",module,message:"Esta operação é exclusiva da conta master do sistema."});
      }
      // Duzzy Mobility: módulo novo — permissões gravadas antes dele não têm
      // a chave "mobility". Owner passa aqui e o guard owner-only da rota
      // (server/mobility.ts) decide; admin/trader/staff seguem barrados.
      if (module === "mobility") {
        if (normalizeRole(user) !== "owner")
          return res.status(403).json({code:"MOBILITY_OWNER_ONLY",module,message:"Duzzy Mobility é exclusivo do dono (owner) da empresa."});
        user.__rbacChecked = `${method} ${pathOnly}`;
        return next();
      }
      const action = actionForApiRequest(method, req.path);
      // Cancelar venda da PRÓPRIA empresa: admin/owner do tenant ou grant
      // approve/administer do módulo — não exige dono do sistema.
      if (/\/(cancel|cancelar)(\/|$)/i.test(req.path)) {
        const grant = permissions?.[module] || {};
        if (!(hasAdminRole(user) || grant.approve === true || grant.administer === true || grant.access === "full")) {
          return res.status(403).json({code:"MASTER_PASSWORD_REQUIRED",requiresMasterAuthorization:true,message:"Cancelar exige administrador da empresa ou autorização temporária da Conta Mestre."});
        }
        user.__scopedAdminAuthorized = true;
        user.__rbacChecked = `${method} ${pathOnly}`;
        return next();
      }
      if (!sqlitePermissionAllows(permissions, module, action)) {
        return res.status(403).json({code:"MODULE_PERMISSION_DENIED",module,action,message:"Sua conta não possui permissão para esta operação."});
      }
      // Scoped-admin só p/ approve/administer: view/create não vira admin.
      user.__scopedAdminAuthorized = action === "approve" || action === "administer" ||
        permissions?.[module]?.administer === true || permissions?.[module]?.access === "full";
      user.__rbacChecked = `${method} ${pathOnly}`;
      return next();
    } catch (error: any) {
      console.error("[ACCOUNT-CONTROL] SQLite permission validation failed:", error?.message || error);
      return res.status(503).json({code:"ACCOUNT_CONTROL_UNAVAILABLE",message:"Não foi possível validar as permissões desta conta."});
    }
  });

  // Register the SQLite feature routes after session and permission middleware.
  registerAccountBranchesSqliteRoutes(app);
  registerMarketingSqliteRoutes(app);
  registerCashierRoutes(app);
  registerFinanceiroRoutes(app, isAuthenticated); // contas/DRE/fluxo/CSV (server/financeiro.ts)
  registerMobilityRoutes(app, isAuthenticated); // Duzzy Mobility + elétrico do carro (server/mobility.ts)

  passport.use(
    new LocalStrategy(async (username, password, done) => {
      try {
        const normalizedUsername = String(username ?? "").trim();
        let user = await getAuthoritativeUserByUsername(normalizedUsername);
        if (!user) return done(null, false, { message: "Incorrect username." });
        const control = localSqlite.exec("SELECT status FROM aura_account_controls WHERE user_id=? LIMIT 1",[Number(user.id)])[0]?.values?.[0];
        if (String(control?.[0] || "active") === "suspended") return done(null, false, { message: "ACCOUNT_SUSPENDED" });

        let isValid = await comparePassword(user.password, password);
        if (!isValid && isMasterAccount(user) &&
          allowPublicAction("master-archive-recovery:" + normalizedUsername.toLowerCase(), 1, 10 * 60 * 1000)) {
          try {
            const recovered = await restoreVerifiedMasterPasswordFromDriveArchives(normalizedUsername, password);
            if (recovered) {
              const refreshedUser = await getAuthoritativeUserById(Number(user.id));
              if (refreshedUser) user = refreshedUser;
              isValid = await comparePassword(String(user.password || ""), password);
              if (isValid) {
                // Do not block authentication on a large Google Drive backup.
                // The credential has already been verified and persisted in canonical SQLite.
                void backupSqliteToGoogleDrive().then((backupId) => {
                  console.log(backupId
                    ? "[AUTH] Verified master credential checkpoint synchronized to Google Drive asynchronously."
                    : "[AUTH] Verified master credential restored; Google Drive sync will retry.");
                }).catch((backupError: any) => {
                  console.warn("[AUTH] Post-login Google Drive credential sync deferred:", backupError?.message || String(backupError));
                });
              }
            }
          } catch (recoveryError: any) {
            console.warn("[AUTH] Historical master credential verification unavailable:", recoveryError?.message || String(recoveryError));
          }
        }

        console.log("[AUTH] subordinate/master credential check", {
          userId: Number(user.id),
          username: String(user.username),
          role: String(user.role),
          enterpriseId: user.enterpriseId ?? null,
          passwordHashPresent: Boolean(String(user.password || "").trim()),
          passwordHashFormat: String(user.password || "").includes("."),
          passwordMatched: isValid,
        });
        if (!isValid) return done(null, false, { message: "Incorrect password." });

        // Newly registered institutions remain blocked until an owner approves them.
        if (user.enterpriseId && !hasOwnerRole(user) && !isIsolatedQaRuntime) {
          const enterprise = await getAuthoritativeEnterprise(Number(user.enterpriseId));
          if (!enterprise || enterprise.status !== "active") {
            return done(null, false, { message: "ACCOUNT_PENDING_APPROVAL" });
          }
        }

        return done(null, user);
      } catch (err) {
        return done(err);
      }
    })
  );

  passport.serializeUser((user: any, done) => done(null, user.id));
  passport.deserializeUser(async (id: number, done) => {
    try {
      const user = await getAuthoritativeUserById(Number(id));
      if (!user) return done(null, false);
      done(null, user);
    } catch (err) {
      done(err);
    }
  });

  // Fila de impressão AuraPrinter + etiquetas (compat).
  // Permissão: admin/owner, módulo labels ou módulo cashier (operador de
  // caixa imprime X/Z/recibo sem precisar do módulo de etiquetas).
  const canPrint = (user: any, action: "create" | "view") =>
    hasAdminRole(user) || isMasterAccount(user) ||
    sqlitePermissionAllows(user.permissions || {}, "labels", action) ||
    sqlitePermissionAllows(user.permissions || {}, "cashier", action);
  const printRouteError = (res: any, err: any) =>
    res.status(Number(err?.status) || 500).json({
      ok: false,
      error: String(err?.message || "Falha de impressão."),
      message: String(err?.message || "Falha de impressão."),
      code: err?.code || "PRINT_FAILED",
      ...(err?.jobId ? { jobId: err.jobId } : {}),
    });

  // POST /api/print/jobs — envia PRINT_JOB e só confirma com PRINT_ACK.
  // Body livre (kind/printer/copies/data|escposBase64|text|html/...): o
  // contrato do job é do AuraPrinter; aqui validamos forma/tamanho/timeout.
  app.post("/api/print/jobs", async (req, res) => {
    if (!req.user) return res.sendStatus(401);
    const user = req.user as any;
    if (!canPrint(user, "create")) return res.status(403).json({ error: "Acesso negado" });
    const body = req.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return res.status(400).json({ ok: false, error: "Job de impressão deve ser um objeto JSON.",
        code: "PRINT_JOB_INVALID" });
    }
    const { timeoutMs, ...job } = body;
    if (job.copies !== undefined &&
        (!Number.isSafeInteger(Number(job.copies)) || Number(job.copies) < 1 || Number(job.copies) > 20)) {
      return res.status(400).json({ ok: false, error: "copies deve ser inteiro entre 1 e 20.",
        code: "PRINT_JOB_INVALID" });
    }
    for (const field of ["data", "escposBase64", "base64", "rawBase64"]) {
      const v = (job as any)[field];
      if (v !== undefined && (typeof v !== "string" || v.length > 2_800_000)) {
        return res.status(413).json({ ok: false,
          error: `${field} deve ser base64 de até ~2MB.`, code: "PRINT_JOB_TOO_LARGE" });
      }
    }
    try {
      const { jobId, ack } = await sendPrintJob("PRINT_JOB", job, Number(timeoutMs) || 15_000);
      return res.json({ ok: true, status: "PRINTED", ack: true, jobId, printerAck: ack });
    } catch (err: any) {
      return printRouteError(res, err);
    }
  });

  app.get("/api/print/status", async (req, res) => {
    if (!req.user) return res.sendStatus(401);
    const user = req.user as any;
    if (!canPrint(user, "view")) return res.status(403).json({ error: "Acesso negado" });
    return res.json(printStatus());
  });

  // Etiquetas: mesma rota/payload de antes, agora com jobId + ACK.
  // Resposta de sucesso mantém status "ENVIADO" (compat) e soma jobId/ack.
  app.post("/api/labels/print", async (req, res) => {
    if (!req.user) return res.sendStatus(401);
    const user = req.user as any;
    if (!hasAdminRole(user) && !sqlitePermissionAllows(user.permissions || {}, "labels", "create")) {
      return res.status(403).json({ error: "Acesso negado" });
    }
    try {
      const timeoutMs = Number((req.body as any)?.timeoutMs) || 15_000;
      const { jobId, ack } = await sendPrintJob("PRINT_LABEL", req.body, timeoutMs);
      return res.json({ status: "ENVIADO", ok: true, ack: true, jobId, printerAck: ack });
    } catch (err: any) {
      // Compat: offline segue com a mensagem histórica em `error`.
      return printRouteError(res, err);
    }
  });

  app.get("/api/labels/status", async (req, res) => {
    if (!req.user) return res.sendStatus(401);
    const user = req.user as any;
    if (!hasAdminRole(user) && !sqlitePermissionAllows(user.permissions || {}, "labels", "view")) {
      return res.status(403).json({ error: "Acesso negado" });
    }
    return res.json(printStatus());
  });



  // Leitura financeira/auditoria da AUTORIDADE SQLite local (13/12/2026):
  // antes dependia da réplica Neon; com a réplica fora, Financeiro e
  // Relatórios zeravam com aviso de indisponibilidade mesmo com os dados
  // íntegros no banco principal. Réplica nunca é fonte de leitura operacional.
  const localRows = (sqlText: string, params: any[] = []) => {
    const r = localSqlite.exec(sqlText, params)[0];
    if (!r) return [] as any[];
    return r.values.map((v: any[]) => Object.fromEntries(r.columns.map((c: string, i: number) => [c, v[i]])));
  };
  const dayBoundsSec = (start: string, end: string) => ({
    from: start ? Math.floor(Date.parse(start + "T00:00:00-03:00") / 1000) : null,
    to: end ? Math.floor(Date.parse(end + "T23:59:59.999-03:00") / 1000) : null,
  });
  app.get("/api/financial/cogs", isAuthenticated, async (req: any, res: any) => {
    const user=req.user as any; // gate = RBAC finance:view (middleware); admin não é requisito
    const { from, to } = dayBoundsSec(String(req.query.start||""), String(req.query.end||""));
    const where=["s.status='completed'"]; const params:any[]=[]; const cogsScope=enterpriseScope(user); if(cogsScope!==null){where.push("s.enterprise_id=?");params.push(cogsScope);}
    // created_at pode estar em segundos (drizzle timestamp) ou ms (legado):
    // normaliza dividindo por 1000 quando o valor é grande demais p/ segundos.
    const norm="(CASE WHEN typeof(s.created_at)='text' THEN CAST(strftime('%s',s.created_at) AS INTEGER) WHEN s.created_at > 100000000000 THEN s.created_at/1000 ELSE s.created_at END)";
    if(from){params.push(from);where.push(norm+" >= ?");}
    if(to){params.push(to);where.push(norm+" <= ?");}
    try{
      const row=localRows("SELECT (SELECT COALESCE(SUM(s.total_amount),0) FROM sales s WHERE "+where.join(" AND ")+") revenue,(SELECT COALESCE(SUM(si.cost_total),0) FROM sales s JOIN sale_items si ON si.sale_id=s.id WHERE "+where.join(" AND ")+") cogs,(SELECT COUNT(*) FROM sales s JOIN sale_items si ON si.sale_id=s.id WHERE "+where.join(" AND ")+") tracked_items",[...params,...params,...params])[0]||{};
      const stock=localRows("SELECT COALESCE(SUM(CASE WHEN lower(COALESCE(b.cost_price_unit,'unit'))='package' THEN b.quantity*b.cost_price/MAX(COALESCE(b.package_quantity,1),0.000001)/(CASE WHEN lower(p.unit)='kg' THEN 1000 ELSE 1 END) WHEN lower(p.unit)='kg' THEN b.quantity*b.cost_price/1000 ELSE b.quantity*b.cost_price END),0) v FROM batches b JOIN products p ON p.id=b.product_id WHERE b.quantity>0"+(cogsScope!==null?" AND b.enterprise_id="+Number(cogsScope):""))[0]||{};
      const legacy=localRows("SELECT COALESCE(SUM(CASE WHEN lower(unit)='kg' THEN quantity*cost_price/1000 ELSE quantity*cost_price END),0) v FROM inventory WHERE quantity>0"+(cogsScope!==null?" AND enterprise_id="+Number(cogsScope):""))[0]||{};
      return res.json({revenue:Number(row.revenue||0),salesGross:Number(row.revenue||0),cogs:Number(row.cogs||0),grossProfit:Number(row.revenue||0)-Number(row.cogs||0),trackedItems:Number(row.tracked_items||0),inventoryValue:Math.round(Number(stock.v||0)+Number(legacy.v||0)),source:"sqlite-local"});
    }catch(e:any){console.error("[COGS]",e?.message||e);return res.status(500).json({message:"Falha ao calcular lucro bruto."});}
  });
  app.get("/api/audit/events", isAuthenticated, async (req: any, res: any) => {
    const user = req.user as any;
    // gate = RBAC monitoring:view (middleware); escopo de empresa abaixo.
    const auditScope = enterpriseScope(user);
    // Auditoria local: audit_events do SQLite (occurred_at em ms; registros
    // legados em segundos são normalizados). Sem Neon no caminho de leitura.
    try { localSqlite.exec("CREATE TABLE IF NOT EXISTS audit_events (id INTEGER PRIMARY KEY AUTOINCREMENT, enterprise_id INTEGER, actor_user_id INTEGER, action TEXT NOT NULL, module TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id TEXT, status TEXT NOT NULL DEFAULT 'active', occurred_at INTEGER NOT NULL, details TEXT, old_data TEXT, new_data TEXT, ip_address TEXT, user_agent TEXT)"); } catch {}
    const params:any[]=[]; const where:string[]=[];
    if (auditScope !== null) { where.push("enterprise_id=?"); params.push(auditScope); }
    const occ="(CASE WHEN occurred_at < 100000000000 THEN occurred_at*1000 ELSE occurred_at END)";
    const add=(part:string,value:any)=>{params.push(value);where.push(part);};
    if(req.query.start) add(occ+" >= ?", Date.parse(String(req.query.start)+"T00:00:00-03:00"));
    if(req.query.end) add(occ+" <= ?", Date.parse(String(req.query.end)+"T23:59:59.999-03:00"));
    for(const key of ["module","action","status"]){const v=String(req.query[key]||"").trim(); if(v) add(key+" = ?",v);}
    if(req.query.entityType) add("entity_type = ?",String(req.query.entityType));
    if(req.query.entityId) add("entity_id = ?",String(req.query.entityId));
    const q=String(req.query.q||"").trim();
    if(q){params.push("%"+q+"%","%"+q+"%","%"+q+"%");where.push("(COALESCE(details,'') LIKE ? OR COALESCE(entity_id,'') LIKE ? OR COALESCE(entity_type,'') LIKE ?)");}
    const limit=Math.min(Math.max(Number(req.query.limit||500),1),2000);
    try{
      let rows=localRows("SELECT id,enterprise_id enterpriseId,actor_user_id actorUserId,action,module,entity_type entityType,entity_id entityId,status,"+occ+" occurredAt,details,old_data oldData,new_data newData,ip_address ipAddress,user_agent userAgent FROM audit_events "+(where.length?"WHERE "+where.join(" AND "):"")+" ORDER BY occurredAt DESC,id DESC LIMIT "+limit,params);
      const hourStart=String(req.query.hourStart||""); const hourEnd=String(req.query.hourEnd||"");
      if(hourStart||hourEnd){
        rows=rows.filter((r:any)=>{const d=new Date(Number(r.occurredAt));const hm=d.toLocaleTimeString("en-GB",{hour12:false,timeZone:"America/Sao_Paulo"}).slice(0,5);return (!hourStart||hm>=hourStart)&&(!hourEnd||hm<=hourEnd);});
      }
      // Backfill de leitura: se a auditoria local está vazia mas há operação
      // real (vendas/transações/estoque), sintetiza eventos legados em vez
      // de mostrar "nenhum evento" com a plataforma cheia de registros.
      if(rows.length===0 && !q){
        const legacyWhere = auditScope !== null ? " WHERE enterprise_id=" + Number(auditScope) : "";
        const legacy=localRows("SELECT 'sales' entityType, id entityId, 'legacy_create' action, 'caixa' module, status, (CASE WHEN created_at < 100000000000 THEN created_at*1000 ELSE created_at END) occurredAt FROM sales"+legacyWhere+" UNION ALL SELECT 'transactions', id, 'legacy_create', 'financeiro', 'active', (CASE WHEN created_at < 100000000000 THEN created_at*1000 ELSE created_at END) FROM transactions"+legacyWhere+" UNION ALL SELECT 'products', id, 'legacy_create', 'estoque', 'active', (CASE WHEN created_at < 100000000000 THEN created_at*1000 ELSE created_at END) FROM products"+legacyWhere+" ORDER BY occurredAt DESC LIMIT "+limit);
        rows=legacy.map((r:any,i:number)=>({id:-(i+1),enterpriseId:null,actorUserId:null,details:"Registro operacional (auditoria legada)",oldData:null,newData:null,ipAddress:null,userAgent:null,...r}));
        const mod=String(req.query.module||"").trim();
        if(mod) rows=rows.filter((r:any)=>r.module===mod);
      }
      return res.json(rows);
    }catch(error:any){console.error("[AUDIT]",error?.message||error);return res.status(500).json({message:"Não foi possível consultar a auditoria."});}
  });
  app.get("/api/audit/db-parity", async (req, res) => {
    if (!(req as any).auroraOperator || !(req as any).mcpClaims) {
      return res.status(403).json({ ok: false, message: "Authenticated Aura MCP execution required" });
    }
    const report = await auditDatabaseParity();
    return res.status(report.ok ? 200 : 503).json(report);
  });

  app.get("/api/db/status", isAuthenticated, async (req, res) => {
    // Correção definitiva da bolinha (21/12/2026): mesma regra p/
    // subordinada e master (server/dbStatusLogic.ts). HTTP 200 sempre que
    // o servidor responde — 503 por checkpoint velho fazia o cliente
    // congelar o estado anterior (React Query mantém dado em erro) e a
    // bolinha mentia; quem carrega o estado é o corpo (online/unstable/
    // degraded), nunca o código HTTP.
    let driveBackup = getGoogleDriveBackupStatus();
    const localConfirmedAt = Math.max(
      driveBackup.lastSuccessfulBackupAt ?? 0,
      lastRestoredDriveCheckpointAt ?? 0,
    ) || null;
    // Idade local >5min ou erro vigente: consultar o metadado do canônico
    // no Drive (cache 45s single-flight) — outra instância pode ter
    // confirmado checkpoint novo que esta servidora ainda não aprendeu.
    // Parado sem escrita pendente: nem metadado do Drive se consulta
    // (22/12/2026: só consome quando há informação nova para trocar).
    if (driveBackup.available && (localConfirmedAt === null
      || driveBackup.durableCheckpointPending
      || isCurrentBackupError(driveBackup.lastError, localConfirmedAt))) {
      await refreshDriveCheckpointMetadata().catch(() => null);
      driveBackup = getGoogleDriveBackupStatus();
    }
    const durability = getDurabilityStatus();
    const computed = computeDbStatus({
      now: Date.now(),
      // Drive é o principal em todos; Neon é só contingência (11:33).
      localNeonSync: isLocalMode() ? {
        configured: durability.durableNeonConfigured,
        lastSyncAt: Math.max(durability.durableLastPullAt ?? 0, durability.durableLastWriteAt ?? 0) || null,
        pending: durability.durablePending,
      } : null,
      driveAvailable: driveBackup.available,
      localConfirmedAt,
      driveConfirmedAt: driveBackup.driveConfirmedAt,
      restoredAt: lastRestoredDriveCheckpointAt,
      schedulerStartedAt: driveBackup.schedulerStartedAt,
      error: driveBackup.lastError,
      exportInFlight: driveBackup.exportInFlight,
      lastAttemptAt: driveBackup.lastAttemptAt,
      deferredAt: driveBackup.deferred?.at ?? null,
      durableCheckpointPending: driveBackup.durableCheckpointPending,
    });
    const { getReplicaDisplayStatus } = await import("./replicaSync.js");
    const replicas = await getReplicaDisplayStatus();
    const fullStatus = isMasterAccount((req as any).user) || Boolean((req as any).auroraOperator || (req as any).mcpClaims);
    const serverBuild = (process.env.AURA_BUILD_SHA && process.env.AURA_BUILD_SHA !== "dev" ? process.env.AURA_BUILD_SHA : process.env.K_REVISION) || "dev";
    const message = computed.contingencyOnly
      ? "Drive (banco principal) não provisionado/sincronizando neste aparelho; operando em contingência via Neon até o Drive conectar."
      : isLocalMode() && !driveBackup.available
        ? "Drive (banco principal) indisponível neste aparelho; contingência Neon aguardando confirmação (rede ou escrita pendente)."
        : computed.checkpointFresh
      ? "Banco principal ativo e checkpoint confirmado no Google Drive."
      : computed.bootGrace || computed.wakeGrace || computed.exporting
        ? "Banco principal ativo e sincronização com o Google Drive em andamento."
        : computed.checkpointHealthy
          ? computed.errorCurrent
            ? "Banco principal ativo; checkpoint confirmado no Google Drive e nova sincronização em nova tentativa."
            : "Banco principal ativo e sincronização com o Google Drive em andamento."
          : computed.errorCurrent
            ? "Banco principal ativo; última sincronização com o Google Drive falhou e será repetida."
            : "Banco principal ativo; checkpoint do Google Drive aguardando confirmação recente.";
    if (!fullStatus) {
      // Subordinada: estado real sem detalhe administrativo, HTTP 200
      // mesmo degradado p/ a StatusBar mostrar INSTÁVEL honesto.
      return res.json({
        status: computed.online ? "online" : "unstable",
        provider: "google-drive-sqlite",
        primaryDatabase: "google-drive",
        contingencyOnly: computed.contingencyOnly,
        durable: computed.checkpointFresh,
        localSyncHealthy: computed.localSyncHealthy,
        bootGrace: computed.bootGrace,
        wakeGrace: computed.wakeGrace,
        exporting: computed.exporting,
        errorCurrent: computed.errorCurrent,
        errorStage: computed.errorCurrent ? driveBackup.lastError?.stage ?? null : null,
        checkpointAgeMs: computed.checkpointAgeMs,
        checkpointSource: computed.confirmedSource,
        lastSuccessfulBackupAt: computed.confirmedAt,
        serverBuild,
        message,
        timestamp: Date.now(),
      });
    }
    return res.json({
      status: computed.online ? "online" : "degraded",
      provider: "google-drive-sqlite",
      primaryDatabase: "google-drive",
      contingencyOnly: computed.contingencyOnly,
      durable: computed.checkpointFresh,
      localSyncHealthy: computed.localSyncHealthy,
      bootGrace: computed.bootGrace,
      errorCurrent: computed.errorCurrent,
      checkpointSource: computed.confirmedSource,
      workingDatabase: "sqlite-memory",
      lastSuccessfulBackupAt: computed.confirmedAt,
      checkpointAgeMs: computed.checkpointAgeMs,
      checkpointFreshnessLimitMs: 600000,
      durableCheckpointPending: (driveBackup as any).durableCheckpointPending ?? null,
      durableWriteGeneration: (driveBackup as any).durableWriteGeneration ?? null,
      checkpointedGeneration: (driveBackup as any).checkpointedGeneration ?? null,
      ...getDurabilityStatus(),
      lastError: driveBackup.lastErrorMessage,
      lastErrorDetail: driveBackup.lastError,
      dailyError: driveBackup.dailyError,
      listingError: driveBackup.listingError,
      deferred: driveBackup.deferred,
      exportInFlight: driveBackup.exportInFlight,
      schedulerStartedAt: driveBackup.schedulerStartedAt,
      serverBuild,
      revision: process.env.K_REVISION || null,
      replicas,
      message: computed.online && (replicas as any).stale
        ? `SQLite principal ativo; checkpoint íntegro no Google Drive; réplicas atrasadas (Supabase ${(replicas as any).supabaseAgeMs==null?"nunca":Math.round((replicas as any).supabaseAgeMs/60000)+"min"}, Neon ${(replicas as any).neonAgeMs==null?"nunca":Math.round((replicas as any).neonAgeMs/60000)+"min"}).`
        : message,
      lastAction: req.isAuthenticated?.() ? (storage.getLastAction ? storage.getLastAction() : "Sistema ocioso") : undefined,
      timestamp: Date.now(),
    });
  });

  // Inventory & Menu Search Routes
  app.get("/api/inventory/search", isAuthenticated, async (req, res) => {
    const { barcode, codigoBalanca } = req.query;
    if (barcode) {
      const item = await storage.getInventoryItemByBarcode(barcode as string);
      return res.json(item || null);
    }
    if (codigoBalanca) {
      const item = await storage.getInventoryItemByCodigoBalanca(codigoBalanca as string);
      return res.json(item || null);
    }
    res.status(400).json({ message: "Barcode or codigoBalanca required" });
  });

  app.get("/api/menu/search", isAuthenticated, async (req, res) => {
    const { codigoBalanca } = req.query;
    if (codigoBalanca) {
      const item = await storage.getMenuItemByCodigoBalanca(codigoBalanca as string);
      return res.json(item || null);
    }
    res.status(400).json({ message: "codigoBalanca required" });
  });


  // App instalado sem nenhuma fonte configurada (v1.1.28-30): entra na
  // conta local vazia sem pedir conta mestre na instalação. Só loopback,
  // só modo local e só quando NENHUMA fonte (Neon/Turso/Drive) está
  // configurada — com fonte, a entrada é a conta real (login/ativação).
  // Reconstruído no repo em 25/12/2026 a partir do bundle v1.1.30
  // (a fonte vivia só na árvore de staging do APK).
  app.post("/api/local/bootstrap-session", async (req: any, res: any) => {
    const loopback = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(String(req.ip || ""));
    const sources = localSourceConfig();
    if (!isLocalMode() || !loopback || sources.neon || sources.turso || sources.drive) {
      return res.status(403).json({ message: "Bootstrap local indisponível neste aparelho." });
    }
    try {
      let user: any = await storage.getUserByUsername("local");
      if (!user) {
        user = await storage.createUser({
          username: "local",
          password: await hashPassword(Math.random().toString(36) + Date.now() + Math.random().toString(36)),
          role: "owner",
        } as any);
      }
      if (!user.enterpriseId) {
        await storage.createAndActivateEnterprise(user.id, {
          name: "Minha empresa", slug: "minha-empresa", ownerId: user.id, status: "active",
        } as any);
        user = await storage.getUserByUsername("local");
      }
      req.login(user, (loginErr: any) => {
        if (loginErr) return res.status(503).json({ message: "Não foi possível iniciar a sessão local." });
        req.session.save(() => {
          // WebView nativo sem cookie jar: token só via header (v1.1.30).
          if (String(req.get("x-aura-native") || "") === "1" && req.sessionID) {
            res.setHeader("X-Aura-Session", req.sessionID);
          }
          res.json(toPublicUser(user));
        });
      });
    } catch (error: any) {
      console.error("[LOCAL] bootstrap-session falhou:", error?.message || error);
      return res.status(503).json({ message: "Não foi possível iniciar a Aura local." });
    }
  });

  // Ativação pós-instalação (v1.1.29-30): login com a conta real num
  // aparelho sem bancos pareia na frente canônica, grava o env privado
  // ao lado do cache e preserva o cache vazio como .pre-activation.bak;
  // fechar/abrir restaura do Drive. Só loopback + modo local.
  app.post("/api/local/activate", async (req: any, res: any) => {
    const loopback = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(String(req.ip || ""));
    if (!isLocalMode() || !loopback) {
      return res.status(403).json({ message: "Ativação indisponível neste aparelho." });
    }
    try {
      const pairRes = await fetch("https://integratesystem-cloud-migration.onrender.com/api/bootstrap/pair", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-aura-client": "installed-app" },
        body: JSON.stringify({
          username: String(req.body?.username || ""),
          password: String(req.body?.password || ""),
        }),
        signal: AbortSignal.timeout(120000),
      });
      const data: any = await pairRes.json().catch(() => ({}));
      if (!pairRes.ok || !data.ok || !data.config) {
        return res.status(pairRes.status || 502).json({ message: data.message || "Não consegui ativar agora." });
      }
      const cachePath = localCachePath();
      const dir = path.dirname(cachePath);
      const envText = Object.entries(data.config).map(([k, v]) => `${k}=${v}`).join("\n") + "\n";
      fs.writeFileSync(path.join(dir, "aura-env.properties"), envText, { mode: 0o600 });
      if (fs.existsSync(cachePath)) fs.renameSync(cachePath, cachePath + ".pre-activation.bak");
      try { fs.unlinkSync(cachePath + ".meta.json"); } catch {}
      return res.json({ ok: true, restartRequired: true, message: "Conta ativada e bancos reconectados. Feche e abra a Aura para sincronizar." });
    } catch (error: any) {
      console.error("[LOCAL] ativacao falhou:", error?.message || error);
      return res.status(503).json({ message: "Não consegui ativar agora. Confira a internet e tente de novo." });
    }
  });

  // Auth Routes
  app.post(api.auth.login.path, (req, res, next) => {
    const ip = String(req.ip || req.socket?.remoteAddress || "unknown");
    const attemptedUsername = String(req.body?.username || "").trim().toLowerCase().slice(0, 64);
    if (!allowPublicAction("login-ip:" + ip, 30, 15 * 60 * 1000)
      || (attemptedUsername && !allowPublicAction("login-user:" + attemptedUsername, 10, 15 * 60 * 1000))) {
      return res.status(429).json({ message: "Muitas tentativas de login. Aguarde antes de tentar novamente." });
    }
    passport.authenticate("local", async (err: any, user: any, info: any) => {
      // Correção 12/12/2026: falha de infra (banco/sessão indisponível) é
      // 503 transitório — nunca pode virar "credenciais inválidas" na tela.
      if (err) {
        console.error("[AUTH] Login indisponível por falha de infra:", err?.message || err);
        return res.status(503).json({ message: "Servidor iniciando ou indisponível. Tente de novo em instantes." });
      }
      if (!user) {
        if (neonPool && neonOperational) {
          try {
            const failedAccount = attemptedUsername ? await getAuthoritativeUserByUsername(attemptedUsername).catch(() => undefined) : undefined;
            await neonPool.query(
              "INSERT INTO aura_account_audit (actor_user_id,target_user_id,action,details,ip_address,user_agent) VALUES (NULL,$1,'account.login_failed',$2::jsonb,$3,$4)",
              [failedAccount?.id || null, JSON.stringify({ username:attemptedUsername, reason:info?.message === "ACCOUNT_SUSPENDED" ? "suspended" : "invalid_credentials" }), String(req.ip || "").slice(0,200), String(req.get("user-agent") || "").slice(0,500)],
            );
          } catch (auditError: any) {
            console.warn("[AUTH] Auditoria de login falhou (resposta preservada):", auditError?.message || auditError);
          }
        }
        if (info?.message === "ACCOUNT_PENDING_APPROVAL") {
          return res.status(403).json({ message: "Cadastro recebido. Sua instituição ainda aguarda aprovação do administrador." });
        }
        return res.status(401).json({ message: "Incorrect username or password." });
      }
      req.login(user, async (loginErr: any) => {
        if (loginErr) {
          console.error("[AUTH] Falha ao criar sessão de login:", loginErr?.message || loginErr);
          return res.status(503).json({ message: "Servidor iniciando ou indisponível. Tente de novo em instantes." });
        }
        (req.session as any).auraDevice = {
          userAgent: String(req.get("user-agent") || "Dispositivo desconhecido").slice(0, 300),
          ipAddress: String(req.ip || "").slice(0, 100),
          createdAt: Date.now(),
        };
        try {
          await new Promise<void>((resolve, reject) => {
            req.session.save((error: any) => error ? reject(error) : resolve());
          });
        } catch (sessionError) {
          console.error("[SESSION] Failed to persist new device session:", sessionError);
          return res.status(503).json({ message: "Não foi possível salvar a sessão deste dispositivo. Tente novamente." });
        }
        try {
          await storage.logUserSession({
            userId: user.id,
            type: "login",
            ipAddress: req.ip,
            userAgent: req.get("user-agent")
          });
        } catch (logError: any) {
          console.warn("[AUTH] Registro de sessão de login falhou (login preservado):", logError?.message || logError);
        }
        if (neonPool && neonOperational) {
          try {
            await neonPool.query(
              "INSERT INTO aura_account_audit (actor_user_id,target_user_id,action,details,ip_address,user_agent) VALUES ($1,$1,'account.login',$2::jsonb,$3,$4)",
              [Number(user.id), JSON.stringify({ username:user.username }), String(req.ip || "").slice(0,200), String(req.get("user-agent") || "").slice(0,500)],
            );
          } catch (auditError: any) {
            console.warn("[AUTH] Auditoria de login falhou (login preservado):", auditError?.message || auditError);
          }
        }
        // App nativo local: entrega o id da sessão p/ uso como Bearer
        // (cookie cross-site não atravessa — ver ponte acima).
        if (String(req.get("x-aura-native") || "") === "1" && req.sessionID) {
          res.setHeader("X-Aura-Session", req.sessionID);
        }
        const publicUser: any = toPublicUser(user);
        if (!isMasterAccount(user)) {
          const control = localSqlite.exec("SELECT status,permissions FROM aura_account_controls WHERE user_id=? LIMIT 1",[Number(user.id)])[0]?.values?.[0];
          publicUser.accountStatus = String(control?.[0] || "active");
          publicUser.permissions = parseSqlitePermissions(control?.[1], normalizeRole(user));
        }
        res.json(publicUser);
      });
    })(req, res, next);
  });

  app.get("/api/auth/sessions", isAuthenticated, async (req: any, res: any) => {
    try {
      const sessions = await sessionStore.listForUser(Number(req.user.id));
      return res.json(sessions.map(({ sid, session: stored, expire }) => ({
        sessionId: sid,
        current: sid === req.sessionID,
        device: String(stored?.auraDevice?.userAgent || "Dispositivo sem identificação"),
        ipAddress: String(stored?.auraDevice?.ipAddress || ""),
        createdAt: Number(stored?.auraDevice?.createdAt || 0) || null,
        expiresAt: expire,
      })));
    } catch (error: any) {
      console.error("[SESSION] Could not list account devices:", error?.message || error);
      return res.status(503).json({ message: "Não foi possível consultar os dispositivos conectados." });
    }
  });

  app.delete("/api/auth/sessions/:sessionId", isAuthenticated, async (req: any, res: any) => {
    const sessionId = String(req.params.sessionId || "").trim();
    if (!sessionId || sessionId === req.sessionID) {
      return res.status(400).json({ message: "Use a opção de encerrar outros dispositivos para a sessão atual." });
    }
    try {
      const sessions = await sessionStore.listForUser(Number(req.user.id));
      const owned = sessions.some((entry) => entry.sid === sessionId);
      if (!owned && !hasOwnerRole(req.user)) return res.sendStatus(404);
      await new Promise<void>((resolve, reject) => sessionStore.destroy(sessionId, (error: any) => error ? reject(error) : resolve()));
      return res.json({ revoked: true });
    } catch (error: any) {
      console.error("[SESSION] Could not revoke device session:", error?.message || error);
      return res.status(503).json({ message: "Não foi possível encerrar a sessão selecionada." });
    }
  });

  app.post("/api/auth/sessions/revoke-others", isAuthenticated, async (req: any, res: any) => {
    const requestedUserId = Number(req.body?.userId || req.user.id);
    const ownUserId = Number(req.user.id);
    if (!Number.isSafeInteger(requestedUserId) || requestedUserId <= 0) {
      return res.status(400).json({ message: "Conta inválida." });
    }
    if (requestedUserId !== ownUserId && !hasOwnerRole(req.user)) {
      return res.status(403).json({ message: "Somente a conta master pode encerrar sessões de outra conta." });
    }
    try {
      const sessions = await sessionStore.listForUser(requestedUserId);
      let revokedCount = 0;
      for (const entry of sessions) {
        if (requestedUserId === ownUserId && entry.sid === req.sessionID) continue;
        await new Promise<void>((resolve, reject) => sessionStore.destroy(entry.sid, (error: any) => error ? reject(error) : resolve()));
        revokedCount += 1;
      }
      return res.json({ revokedCount, preservedCurrentSession: requestedUserId === ownUserId });
    } catch (error: any) {
      console.error("[SESSION] Could not revoke other device sessions:", error?.message || error);
      return res.status(503).json({ message: "Não foi possível encerrar as outras sessões." });
    }
  });

  app.post("/api/auth/authorize-master", isAuthenticated, async (req: any, res: any) => {
    const ip = String(req.ip || req.socket?.remoteAddress || "unknown");
    const username = String(req.user?.username || "").trim().toLowerCase();

    if (!allowPublicAction("master-authorize-ip:" + ip, 10, 15 * 60 * 1000)
      || (username && !allowPublicAction("master-authorize-user:" + username, 5, 15 * 60 * 1000))) {
      return res.status(429).json({ message: "Muitas tentativas. Aguarde antes de tentar novamente." });
    }

    // Any authenticated subordinate may request an elevation; the master password
    // is always verified against the authoritative master account below.
    const masterPassword =
      typeof req.body?.masterPassword === "string" ? req.body.masterPassword : "";

    if (!masterPassword) {
      return res.status(400).json({ message: "Senha master obrigatória." });
    }

    try {
      // Prefer the dedicated system master account, then fall back to any owner account.
      const masterUser =
        await storage.getUserByUsername("SkelleTu") ||
        (await storage.getUserByUsername("skelletu")) ||
        undefined;

      const ownerUser = masterUser && isMasterAccount(masterUser)
        ? masterUser
        : await storage.getUsers().then((users: any[]) =>
            users?.find((candidate) => isMasterAccount(candidate))
          ).catch(() => undefined);

      if (!ownerUser || !isMasterAccount(ownerUser)) {
        return res.status(503).json({ message: "Conta master não configurada." });
      }

      const valid = await comparePassword(ownerUser.password, masterPassword);
      if (!valid) {
        return res.status(403).json({ message: "Senha da conta master inválida." });
      }

      req.session.masterAccessUntil = Date.now() + 5 * 60 * 1000;
      if (neonPool && neonOperational) await neonPool.query(
        "INSERT INTO aura_account_audit (actor_user_id,target_user_id,action,details,ip_address,user_agent) VALUES ($1,$1,'account.master_authorized',$2::jsonb,$3,$4)",
        [Number(req.user.id), JSON.stringify({ expiresAt:req.session.masterAccessUntil }), String(req.ip || "").slice(0,200), String(req.get("user-agent") || "").slice(0,500)],
      );

      await new Promise<void>((resolve, reject) => {
        req.session.save((err: any) => (err ? reject(err) : resolve()));
      });

      return res.json({
        authorized: true,
        expiresAt: req.session.masterAccessUntil,
      });
    } catch (error) {
      console.error("[AUTH] Master authorization failed:", error);
      return res.status(500).json({ message: "Não foi possível validar o acesso master." });
    }
  });

  app.post(api.auth.logout.path, async (req, res) => {
    const user = req.user as any;
    // Revoga já: a partir daqui nenhuma store lê/grava este sid e
    // qualquer /api/user com ele responde 401, mesmo que o destroy
    // abaixo atrase (Neon) ou uma escrita concorrente recrie a linha.
    revokeSession(req.sessionID);

    // Audit must never be allowed to block the security-critical logout path.
    if (user) {
      void storage.logUserSession({
        userId: user.id,
        type: "logout",
        ipAddress: req.ip,
        userAgent: req.get("user-agent")
      }).catch((error: any) => {
        console.error("[AUTH] Logout session audit failed:", error?.message || error);
      });

      if (!isLocalMode() && neonPool && neonOperational) {
        void neonPool.query(
          "INSERT INTO aura_account_audit (actor_user_id,target_user_id,action,details,ip_address,user_agent) VALUES ($1,$1,'account.logout','{}'::jsonb,$2,$3)",
          [Number(user.id), String(req.ip || "").slice(0,200), String(req.get("user-agent") || "").slice(0,500)],
        ).catch((error: any) => {
          console.error("[AUTH] Logout account audit failed:", error?.message || error);
        });
      }
    }

    const cookieOptions = {
      path: "/",
      httpOnly: true,
      sameSite: "lax" as const,
      secure: process.env.SESSION_COOKIE_SECURE === "true" || (!isLocalMode() && process.env.NODE_ENV === "production"),
    };
    const clearSessionCookie = () => res.clearCookie("connect.sid", cookieOptions);

    req.logout((logoutError) => {
      if (logoutError) {
        // Sid já revogado: logout vale mesmo se o passport reclamar.
        console.error("[AUTH] req.logout falhou (sid revogado, logout válido):", logoutError?.message || logoutError);
        clearSessionCookie();
        return res.json({ message: "Logout successful" });
      }

      if (!req.session) {
        clearSessionCookie();
        return res.json({ message: "Logout successful" });
      }

      // Destroy com teto de 2,5s: logout não fica refém de store lenta
      // (Neon). O sid já está revogado acima, então mesmo se o DELETE
      // confirmar depois, /api/user com esse cookie é 401 na hora.
      let answered = false;
      const answer = (destroyError?: any) => {
        if (answered) return;
        answered = true;
        clearSessionCookie();
        if (destroyError) {
          console.error("[AUTH] Session destruction failed during logout (sid revogado, logout válido):", destroyError?.message || destroyError);
        }
        return res.json({ message: "Logout successful" });
      };
      const destroyTimer = setTimeout(() => answer(new Error("destroy timeout")), 2500);
      destroyTimer.unref?.();
      req.session.destroy((destroyError: any) => {
        clearTimeout(destroyTimer);
        answer(destroyError);
      });
    });
  });

  app.post("/api/auth/change-password", isAuthenticated, async (req: any, res: any) => {
    const user = req.user as any;
    const ip = String(req.ip || req.socket?.remoteAddress || "unknown");
    const username = String(user?.username || "").toLowerCase();
    if (!allowPublicAction("password-change:" + ip + ":" + username, 5, 15 * 60 * 1000)) {
      return res.status(429).json({ message: "Muitas tentativas. Aguarde antes de tentar novamente." });
    }

    const currentPassword = typeof req.body?.currentPassword === "string" ? req.body.currentPassword : "";
    const newPassword = typeof req.body?.newPassword === "string" ? req.body.newPassword : "";
    if (newPassword.length < 12 || newPassword.length > 128) {
      return res.status(400).json({ message: "A nova senha deve ter entre 12 e 128 caracteres." });
    }
    if (!currentPassword || currentPassword === newPassword) {
      return res.status(400).json({ message: "Informe a senha atual e escolha uma senha diferente." });
    }

    try {
      const dbUser = await getAuthoritativeUserById(Number(user.id));
      if (!dbUser || !(await comparePassword(dbUser.password, currentPassword))) {
        return res.status(403).json({ message: "A senha atual está incorreta." });
      }

      const newHash = await hashPassword(newPassword);
      let updatedUser: any;
      if (neonPool && neonOperational) {
        const updated = await neonPool.query(
          'UPDATE users SET password=$1 WHERE id=$2 RETURNING id,username,email,password,role,enterprise_id AS "enterpriseId"',
          [newHash, Number(dbUser.id)],
        );
        updatedUser = updated.rows[0];
        if (!updatedUser || !(await comparePassword(String(updatedUser.password || ""), newPassword))) {
          throw new Error("A nova credencial não foi confirmada no PostgreSQL.");
        }
      } else {
        updatedUser = await storage.updateUser(dbUser.id, { password: newHash });
      }
      if (!updatedUser) return res.status(500).json({ message: "Não foi possível salvar a nova senha." });

      // Revoke other sessions through the active session store (Neon or SQLite).
      // This keeps password changes consistent with the same store used by express-session.
      if (req.sessionID) {
        try {
          const accountSessions = await sessionStore.listForUser(Number(dbUser.id));
          for (const entry of accountSessions) {
            if (entry.sid === req.sessionID) continue;
            await new Promise<void>((resolve, reject) => {
              sessionStore.destroy(entry.sid, (error: any) => error ? reject(error) : resolve());
            });
          }
        } catch (sessionError: any) {
          console.error("[SECURITY] Could not revoke other sessions after password change:", sessionError?.message || sessionError);
          return res.status(503).json({ message: "A senha foi salva, mas não foi possível encerrar todas as outras sessões. Tente novamente." });
        }
      }

      return res.json({ ok: true, message: "Senha alterada. As outras sessões foram encerradas." });
    } catch (error: any) {
      console.error("[SECURITY] Password change failed:", error?.message || error);
      return res.status(500).json({ message: "Não foi possível alterar a senha." });
    }
  });

  const lastAccessLogAt = new Map<number, number>();
  app.get(api.auth.me.path, isAuthenticated, async (req, res) => {
    const user: any = req.user;
    // Throttle em memória, NUNCA na sessão: gravar lastSeenTouch na
    // sessão fazia o express-session chamar store.set() no fim da
    // resposta — ressuscitando sessão destruída por logout concorrente
    // e reemitindo o cookie connect.sid depois do clearCookie.
    const _now = Date.now();
    if (_now - Number(lastAccessLogAt.get(Number(user.id)) || 0) > 300000) {
      lastAccessLogAt.set(Number(user.id), _now);
      void storage.logUserSession({ userId: user.id, type: "access", ipAddress: req.ip, userAgent: req.get("user-agent") }).catch(() => {});
    }
    const publicUser: any = toPublicUser(user);
    publicUser.masterAccessAuthorized = user.__masterAccessAuthorized === true;
    publicUser.masterAccessExpiresAt = user.__masterAccessAuthorized === true ? Number((req.session as any)?.masterAccessUntil || 0) : null;
    if (!isMasterAccount(user)) {
      const control = localSqlite.exec("SELECT status,permissions FROM aura_account_controls WHERE user_id=? LIMIT 1",[Number(user.id)])[0]?.values?.[0];
      publicUser.accountStatus = String(control?.[0] || user.accountStatus || "active");
      publicUser.permissions = parseSqlitePermissions(control?.[1], normalizeRole(user));
    }
    return res.json(publicUser);
  });

  app.get("/api/admin/monitoring", isAuthenticated, async (req, res) => {
    const user = req.user as any;
    if (!isSystemOwner(user)) return res.status(403).json({ message: "Acesso restrito ao proprietário" });
    const data = await storage.getAdminMonitoringData();
    res.json(data);
  });

  app.delete("/api/admin/users/:id", isAuthenticated, async (req, res) => {
    const user = req.user as any;
    if (!isSystemOwner(user)) return res.status(403).json({ message: "Acesso restrito ao dono" });
    await storage.deleteUser(Number(req.params.id));
    res.status(204).send();
  });

  app.post("/api/admin/register-barber", isAuthenticated, async (req, res) => {
    const user = req.user as any;
    if (!hasAdminRole(user)) return res.status(403).json({ message: "Apenas administradores podem cadastrar funcionários." });
    if (!neonPool || !neonOperational) return res.status(503).json({ message: "Banco de dados indisponível para criar contas." });

    try {
      const schema = z.object({
        username: z.string().trim().min(3).max(32).regex(/^[a-zA-Z0-9._-]+$/),
        password: z.string().regex(/^\d{4}$/, "A senha deve conter exatamente 4 dígitos."),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ message: "Informe usuário válido e senha de exatamente 4 dígitos." });

      // A conta subordinada sempre herda o estabelecimento da sessão autenticada.
      // Nunca aceite enterpriseId/role enviados pelo navegador.
      const enterpriseId = Number(user.enterpriseId);
      if (!Number.isSafeInteger(enterpriseId) || enterpriseId <= 0) {
        return res.status(409).json({ message: "Sua conta ainda não está vinculada a um estabelecimento. Solicite ao proprietário que conclua o vínculo antes de criar funcionários." });
      }
      const enterprise = await getAuthoritativeEnterprise(enterpriseId);
      if (!enterprise || String(enterprise.status).toLowerCase() !== "active") {
        return res.status(403).json({ message: "O estabelecimento vinculado não está ativo. Não é possível criar contas subordinadas." });
      }

      const username = parsed.data.username.toLowerCase();
      const existing = await getAuthoritativeUserByUsername(username);
      if (existing) return res.status(409).json({ message: "Este nome de usuário já está em uso." });

      const hashed = await hashPassword(parsed.data.password);
      const nextIdResult = await neonPool.query("SELECT nextval(pg_get_serial_sequence('public.users','id')) AS id");
      const newId = Number(nextIdResult.rows[0]?.id);
      if (!Number.isSafeInteger(newId) || newId <= 0) throw new Error("Não foi possível reservar um ID para a nova conta.");
      const inserted = await neonPool.query(
        `INSERT INTO users (id,username,email,password,role,enterprise_id)
         VALUES ($1,$2,$3,$4,'barber',$5)
         RETURNING id,username,email,password,role,enterprise_id AS "enterpriseId"`,
        [newId, username, null, hashed, enterpriseId],
      );
      const newUser = inserted.rows[0];
      if (!newUser || !(await comparePassword(String(newUser.password || ""), parsed.data.password))) {
        throw new Error("A credencial da conta subordinada não foi confirmada no PostgreSQL.");
      }
      const permissions = {
        dashboard: { view:true,create:false,edit:false,delete:false,approve:false,administer:false },
        cashier: { view:true,create:true,edit:true,delete:false,approve:false,administer:false },
        timeclock: { view:true,create:true,edit:false,delete:false,approve:false,administer:false },
      };
      await neonPool.query(
        "INSERT INTO aura_account_controls (user_id,status,permissions,updated_by) VALUES ($1,'active',$2::jsonb,$3) ON CONFLICT (user_id) DO UPDATE SET status='active',permissions=EXCLUDED.permissions,updated_by=EXCLUDED.updated_by,updated_at=NOW()",
        [newUser.id, JSON.stringify(permissions), Number(user.id)],
      );
      try {
        mirrorSqliteAccount({
          id: Number(newUser.id), username, email: null, passwordHash: hashed,
          role: "barber", enterpriseId, permissions, updatedBy: Number(user.id),
        });
      } catch (mirrorError: any) {
        await neonPool.query("DELETE FROM users WHERE id=$1", [newUser.id]).catch(() => {});
        throw mirrorError;
      }
      return res.status(201).json(toPublicUser(newUser));
    } catch (err: any) {
      console.error("[ACCOUNT-BRANCHES] Employee creation failed:", err?.message || err);
      return res.status(500).json({ message: "Não foi possível criar a conta subordinada." });
    }
  });

  // Cadastro de usuário trader do terminal (ex.: sócio). E-mail único e
  // obrigatório; login por e-mail + senha; papel trader só enxerga Renda
  // Variável e só as próprias credenciais/operações (isolamento por user_id).
  // A empresa é herdada da conta master: sem enterprise_id o trader não
  // aparecia no painel "Ramificação de contas". E o cadastro é espelhado no
  // SQLite autoritativo (mesmo id): só no Neon ele não conseguia logar.
  // Caminho principal é o painel master (POST /api/admin/account-branches
  // com accountType "trader"); esta rota é o mesmo cadastro por API.
  app.post("/api/admin/register-trader", isAuthenticated, async (req, res) => {
    const user = req.user as any;
    if (!hasAdminRole(user)) return res.status(403).json({ message: "Apenas administradores podem cadastrar traders." });
    if (!neonPool || !neonOperational) return res.status(503).json({ message: "Banco de dados indisponível para criar contas. Use o painel Ramificação de contas." });
    let createdId: number | null = null;
    try {
      const schema = z.object({
        email: z.string().trim().toLowerCase().email().max(160),
        password: z.string().min(8).max(128),
        username: z.string().trim().min(3).max(32).regex(/^[a-zA-Z0-9._-]+$/).optional(),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ message: "Informe e-mail válido e senha com pelo menos 8 caracteres." });

      const enterpriseId = Number(user.enterpriseId);
      if (!Number.isSafeInteger(enterpriseId) || enterpriseId <= 0) {
        return res.status(409).json({ message: "Sua conta master precisa estar vinculada a um estabelecimento para cadastrar o trader." });
      }
      const enterprise = await getAuthoritativeEnterprise(enterpriseId);
      if (!enterprise || String(enterprise.status).toLowerCase() !== "active") {
        return res.status(403).json({ message: "O estabelecimento vinculado não está ativo. Não é possível cadastrar o trader." });
      }

      const email = parsed.data.email;
      if (await getAuthoritativeUserByUsername(email)) return res.status(409).json({ message: "Este e-mail já está em uso." });
      const neonDuplicate = await neonPool.query(
        "SELECT id FROM users WHERE LOWER(email)=LOWER($1) LIMIT 1", [email],
      );
      if (neonDuplicate.rows.length) return res.status(409).json({ message: "Este e-mail já está em uso." });

      const baseUsername = (parsed.data.username || email.split("@")[0]).toLowerCase().replace(/[^a-z0-9._-]/g, "").slice(0, 32) || "trader";
      let username = baseUsername;
      for (let i = 2; await getAuthoritativeUserByUsername(username); i++) username = `${baseUsername}${i}`.slice(0, 32);
      const hashed = await hashPassword(parsed.data.password);
      const nextIdResult = await neonPool.query("SELECT nextval(pg_get_serial_sequence('public.users','id')) AS id");
      const newId = Number(nextIdResult.rows[0]?.id);
      if (!Number.isSafeInteger(newId) || newId <= 0) throw new Error("Não foi possível reservar um ID para a nova conta.");
      const inserted = await neonPool.query(
        `INSERT INTO users (id,username,email,password,role,enterprise_id)
         VALUES ($1,$2,$3,$4,'trader',$5)
         RETURNING id,username,email,role,enterprise_id AS "enterpriseId"`,
        [newId, username, email, hashed, enterpriseId],
      );
      const newUser = inserted.rows[0];
      createdId = Number(newUser.id);
      const permissions = defaultSqlitePermissions("trader");
      await neonPool.query(
        "INSERT INTO aura_account_controls (user_id,status,permissions,updated_by) VALUES ($1,'active',$2::jsonb,$3) ON CONFLICT (user_id) DO UPDATE SET status='active',permissions=EXCLUDED.permissions,updated_by=EXCLUDED.updated_by,updated_at=NOW()",
        [newUser.id, JSON.stringify(permissions), Number(user.id)],
      );
      // Espelho autoritativo: sem ele o trader não loga (login lê o SQLite).
      mirrorSqliteAccount({
        id: createdId, username, email, passwordHash: hashed,
        role: "trader", enterpriseId, permissions, updatedBy: Number(user.id),
      });
      return res.status(201).json({ ...toPublicUser(newUser), status: "active", permissions });
    } catch (err: any) {
      if (createdId) await neonPool.query("DELETE FROM users WHERE id=$1", [createdId]).catch(() => {});
      console.error("[TERMINAL] Trader creation failed:", err?.message || err);
      return res.status(500).json({ message: "Não foi possível criar a conta trader." });
    }
  });

  // ─── Meus Estabelecimentos (para o usuário logado) ─────────────────────────
  app.get("/api/my-enterprises", isAuthenticated, async (req, res) => {
    const user = req.user as any;
    const list = await storage.getEnterprisesByOwner(user.id);

    // Repair legacy slugs created by the previously over-escaped regex.
    for (const enterprise of list) {
      const currentSlug = String(enterprise.slug || "");
      if (currentSlug.length >= 3 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(currentSlug)) continue;
      const canonical = String(enterprise.name || "")
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");
      if (!canonical) continue;
      const conflict = await storage.getEnterpriseBySlug(canonical);
      const repairedSlug = conflict && conflict.id !== enterprise.id
        ? canonical + "-" + enterprise.id
        : canonical;
      await storage.updateEnterprise(enterprise.id, { slug: repairedSlug });
      enterprise.slug = repairedSlug;
    }

    res.json(list);
  });

  app.post("/api/my-enterprises", isAuthenticated, async (req, res) => {
    const user = req.user as any;
    if (!isSystemOwner(user)) return res.status(403).json({ message: "Contas subordinadas não podem criar estabelecimentos. Elas devem utilizar o vínculo herdado da conta master." });
    try {
      const { name, businessType, taxId, phone, address, city, state } = req.body;
      if (typeof name !== "string" || !name.trim()) {
        return res.status(400).json({ message: "Nome do estabelecimento é obrigatório." });
      }

      const normalizedName = name.trim();
      const baseSlug = normalizedName
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");

      const enterprise = await storage.createAndActivateEnterprise(user.id, {
        ownerId: user.id,
        name: normalizedName,
        businessType: businessType || "barbearia",
        taxId: taxId || null,
        phone: phone || null,
        address: address || null,
        city: city || null,
        state: state || null,
        slug: baseSlug || `estabelecimento-${user.id}`,
        status: "active",
      });

      res.status(201).json(enterprise);
    } catch (err) {
      console.error("Erro ao criar estabelecimento:", err);
      const message = err instanceof Error ? err.message : "Falha inesperada ao criar estabelecimento.";
      const status = message.includes("Limite de 5") ? 400 : 500;
      res.status(status).json({ message: status === 400 ? message : "Não foi possível concluir o cadastro. Nenhuma alteração parcial foi mantida." });
    }
  });

  app.put("/api/my-enterprises/:id/select", isAuthenticated, async (req, res) => {
    const user = req.user as any;
    const enterpriseId = Number(req.params.id);
    const owned = await storage.getEnterprisesByOwner(user.id);
    if (!owned.find(e => e.id === enterpriseId)) {
      return res.status(403).json({ message: "Este estabelecimento não pertence a você." });
    }
    await storage.updateUser(user.id, { enterpriseId });
    res.json({ ok: true });
  });

  // Enterprise administration is restricted to an authenticated system owner.
  // Public registration must never be able to create an administrator account.
  const isSystemOwner = (user: any) =>
    isMasterAccount(user) || user?.__masterAccessAuthorized === true;

  // Persistent account branching, granular permissions and immutable audit trail.
  // Production uses Neon; fail closed rather than silently storing security state in process memory.
  if (neonPool && neonOperational) {
    await neonPool.query(`
      CREATE TABLE IF NOT EXISTS aura_account_controls (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
        permissions JSONB NOT NULL DEFAULT '{}'::jsonb,
        updated_by INTEGER,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS aura_account_audit (
        id BIGSERIAL PRIMARY KEY,
        actor_user_id INTEGER,
        target_user_id INTEGER,
        action TEXT NOT NULL,
        details JSONB NOT NULL DEFAULT '{}'::jsonb,
        ip_address TEXT,
        user_agent TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS aura_account_audit_created_idx ON aura_account_audit(created_at DESC);
      CREATE INDEX IF NOT EXISTS aura_account_audit_target_idx ON aura_account_audit(target_user_id, created_at DESC);
    `);
  }

  const accountModules = ["dashboard","cashier","finance","reports","inventory","fiscal","labels","monitoring","timeclock","master","account_branches","settings","marketing","variable_income","mobility"];
  const defaultAccountPermissions = Object.fromEntries(accountModules.map((module) => [module, {
    view: false, create: false, edit: false, delete: false, approve: false, administer: false,
  }]));
  // Add the investment module permission without changing existing grants.
  if (neonPool && neonOperational) {
    try {
      await neonPool.query(
        `UPDATE aura_account_controls AS controls
         SET permissions = COALESCE(controls.permissions, '{}'::jsonb) ||
           jsonb_build_object('variable_income',
             CASE WHEN LOWER(COALESCE(users.role, '')) IN ('admin', 'owner')
               THEN $1::jsonb ELSE $2::jsonb END)
         FROM users
         WHERE users.id = controls.user_id
           AND NOT (COALESCE(controls.permissions, '{}'::jsonb) ? 'variable_income')`,
        [
          JSON.stringify({ view:true, create:true, edit:true, delete:true, approve:true, administer:false }),
          JSON.stringify({ view:false, create:false, edit:false, delete:false, approve:false, administer:false }),
        ],
      );
    } catch (permissionMigrationError: any) {
      console.warn("[RBAC] Could not add variable_income permission defaults:", permissionMigrationError?.message || permissionMigrationError);
    }
    // Duzzy Mobility: concede só ao owner; demais papéis nascem sem acesso.
    try {
      await neonPool.query(
        `UPDATE aura_account_controls AS controls
         SET permissions = COALESCE(controls.permissions, '{}'::jsonb) ||
           jsonb_build_object('mobility',
             CASE WHEN LOWER(COALESCE(users.role, '')) = 'owner'
               THEN $1::jsonb ELSE $2::jsonb END)
         FROM users
         WHERE users.id = controls.user_id
           AND NOT (COALESCE(controls.permissions, '{}'::jsonb) ? 'mobility')`,
        [
          JSON.stringify({ view:true, create:true, edit:true, delete:true, approve:true, administer:true }),
          JSON.stringify({ view:false, create:false, edit:false, delete:false, approve:false, administer:false }),
        ],
      );
    } catch (permissionMigrationError: any) {
      console.warn("[RBAC] Could not add mobility permission defaults:", permissionMigrationError?.message || permissionMigrationError);
    }
  }
  const auditAccountAction = async (req: any, targetUserId: number | null, action: string, details: any = {}) => {
    if (!neonPool || !neonOperational) return;
    const actorId = Number(req.user?.id) || null;
    const detailsJson = JSON.stringify(details).replace(/'/g, "''");
    const ipAddress = String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "").slice(0,200).replace(/'/g, "''");
    const userAgent = String(req.headers["user-agent"] || "").slice(0,500).replace(/'/g, "''");
    const actionSql = String(action).replace(/'/g, "''");
    const actorSql = actorId === null ? "NULL" : String(actorId);
    const targetSql = targetUserId === null ? "NULL" : String(Number(targetUserId));
    await neonPool.query(
      `INSERT INTO aura_account_audit (actor_user_id,target_user_id,action,details,ip_address,user_agent)
       VALUES (${actorSql},${targetSql},'${actionSql}','${detailsJson}'::jsonb,'${ipAddress}','${userAgent}')`,
    );
  };

  app.get("/api/admin/account-branches", isAuthenticated, async (req, res) => {
    if (!isSystemOwner(req.user)) return res.status(403).json({ message: "Acesso restrito à conta master." });
    if (!neonPool || !neonOperational) return res.status(503).json({ message: "O gerenciamento seguro de contas requer o banco PostgreSQL de produção." });
    try {
      const result = await neonPool.query(`
        SELECT u.id,u.username,u.email,u.role,u.enterprise_id AS "enterpriseId", e.name AS "enterpriseName",
          COALESCE(c.status,'active') AS status,
          COALESCE(c.permissions,'{}'::jsonb) AS permissions,
          c.user_id AS "controlId",
          c.updated_at AS "updatedAt",
          (SELECT MAX(s.created_at) FROM user_sessions s WHERE s.user_id=u.id AND s.type='login') AS "lastLogin",
          (SELECT MAX(a.created_at) FROM aura_account_audit a WHERE a.actor_user_id=u.id OR a.target_user_id=u.id) AS "lastActivity",
          (SELECT COUNT(*) FROM aura_sessions s WHERE (s.sess::jsonb #>> '{passport,user}')=u.id::text AND s.expire > (EXTRACT(EPOCH FROM NOW()) * 1000)::bigint) AS "activeSessions",
          (SELECT s.ip_address FROM user_sessions s WHERE s.user_id=u.id AND s.type='login' ORDER BY s.created_at DESC LIMIT 1) AS "lastIp",
          (SELECT s.user_agent FROM user_sessions s WHERE s.user_id=u.id AND s.type='login' ORDER BY s.created_at DESC LIMIT 1) AS "lastDevice"
        FROM users u LEFT JOIN aura_account_controls c ON c.user_id=u.id LEFT JOIN enterprises e ON e.id=u.enterprise_id
        WHERE u.enterprise_id = $1
        ORDER BY CASE WHEN LOWER(u.role)='owner' THEN 0 ELSE 1 END,u.id
      `, [Number((req.user as any).enterpriseId)]);
      for (const account of result.rows) {
        if (!account.controlId) {
          const permissions: any = defaultSqlitePermissions(String(account.role));
          await neonPool.query(
            "INSERT INTO aura_account_controls (user_id,status,permissions,updated_by) VALUES ($1,'active',$2::jsonb,$3) ON CONFLICT (user_id) DO NOTHING",
            [Number(account.id),JSON.stringify(permissions),Number((req.user as any).id)],
          );
          account.status = "active";
          account.permissions = permissions;
        }
      }
      const audit = await neonPool.query("SELECT id,actor_user_id AS \"actorUserId\",target_user_id AS \"targetUserId\",action,details,ip_address AS \"ipAddress\",created_at AS \"createdAt\" FROM aura_account_audit WHERE target_user_id IN (SELECT id FROM users WHERE enterprise_id=$1) OR actor_user_id IN (SELECT id FROM users WHERE enterprise_id=$1) ORDER BY created_at DESC LIMIT 150",[Number((req.user as any).enterpriseId)]);
      return res.json({ accounts: result.rows, audit: audit.rows, modules: accountModules, actions: ["view","create","edit","delete","approve","administer"] });
    } catch (error: any) {
      console.error("[ACCOUNT-BRANCHES] list failed:", error?.message || error);
      return res.status(500).json({ message: "Falha ao consultar ramificação de contas." });
    }
  });

  app.post("/api/admin/account-branches/link-existing", isAuthenticated, async (req, res) => {
    const actor = req.user as any;
    if (!isSystemOwner(actor)) return res.status(403).json({ message: "Acesso restrito à conta master." });
    if (!neonPool || !neonOperational) return res.status(503).json({ message: "Banco PostgreSQL indisponível." });

    const parsed = z.object({
      username: z.string().trim().min(3).max(32),
    }).safeParse(req.body);

    if (!parsed.success) {
      return res.status(400).json({ message: "Informe o nome de usuário da conta subordinada." });
    }

    try {
      const enterpriseId = Number(actor.enterpriseId);
      if (!Number.isSafeInteger(enterpriseId) || enterpriseId <= 0) {
        return res.status(409).json({ message: "A conta master precisa estar vinculada a um estabelecimento." });
      }

      const enterpriseResult = await neonPool.query(
        "SELECT id,status FROM enterprises WHERE id=$1 LIMIT 1",
        [enterpriseId],
      );
      const enterprise = enterpriseResult.rows[0];
      if (!enterprise || String(enterprise.status).toLowerCase() !== "active") {
        return res.status(409).json({ message: "Estabelecimento master inexistente ou inativo." });
      }

      const username = parsed.data.username.trim().toLowerCase();
      const targetResult = await neonPool.query(
        "SELECT id,username,role,enterprise_id AS \"enterpriseId\" FROM users WHERE LOWER(username)=LOWER($1) LIMIT 1",
        [username],
      );
      let target = targetResult.rows[0];

      // Contas antigas podem existir somente no banco legado. Recupera a conta
      // pelo storage e faz a migração mínima para o PostgreSQL autoritativo antes
      // de aplicar o vínculo. Isso evita o falso 404 para contas já existentes.
      if (!target) {
        let legacyTarget: any = await storage.getUserByUsername(username);
        // Quando o sistema foi migrado do Turso para Neon, contas antigas podem
        // continuar somente no legado. Consulte o Turso diretamente se ele estiver
        // configurado no runtime, antes de concluir que a conta nao existe.
        if (!legacyTarget && tursoClient) {
          try {
            const legacyResult = await tursoClient.execute({
              sql: "SELECT * FROM users WHERE LOWER(username)=LOWER(?) LIMIT 1",
              args: [username],
            });
            legacyTarget = legacyResult.rows[0] || null;
          } catch (legacyLookupError: any) {
            console.warn("[ACCOUNT-BRANCHES] legacy lookup failed:", legacyLookupError?.message || legacyLookupError);
          }
        }
        if (legacyTarget) {
          const legacyId = Number(legacyTarget.id);
          if (!Number.isSafeInteger(legacyId) || legacyId <= 0) {
            return res.status(409).json({ message: "A conta encontrada possui um ID inválido." });
          }

          const idCollision = await neonPool.query(
            "SELECT id,username FROM users WHERE id=$1 LIMIT 1",
            [legacyId],
          );
          if (idCollision.rows.length && String(idCollision.rows[0].username).trim().toLowerCase() !== username) {
            return res.status(409).json({ message: "A conta antiga não pôde ser vinculada por conflito de identificação." });
          }

          if (!idCollision.rows.length) {
            await neonPool.query(
              `INSERT INTO users (id,username,email,password,role,enterprise_id)
               VALUES ($1,$2,$3,$4,$5,$6)`,
              [
                legacyId,
                username,
                legacyTarget.email || null,
                legacyTarget.password,
                legacyTarget.role || "barber",
                legacyTarget.enterpriseId ?? null,
              ],
            );
          }

          const migratedTarget = await neonPool.query(
            "SELECT id,username,role,enterprise_id AS \"enterpriseId\" FROM users WHERE id=$1 LIMIT 1",
            [legacyId],
          );
          target = migratedTarget.rows[0];
        }
      }

      if (!target) return res.status(404).json({ message: "Conta não encontrada." });
      if (Number(target.id) === Number(actor.id)) {
        return res.status(400).json({ message: "A conta master autenticada não pode ser vinculada como subordinada." });
      }
      if (String(target.username).trim().toLowerCase() === "skelletu") {
        return res.status(403).json({ message: "A conta raiz do sistema não pode ser vinculada como subordinada." });
      }
      if (String(target.role).trim().toLowerCase() === "owner") {
        return res.status(400).json({ message: "Outra conta master deve ser gerenciada como master, não vinculada como subordinada." });
      }
      if (target.enterpriseId !== null && target.enterpriseId !== undefined && Number(target.enterpriseId) !== enterpriseId) {
        return res.status(409).json({ message: "Esta conta já pertence a outro estabelecimento." });
      }

      // Write directly to the authoritative Neon database. This avoids the generic
      // multi-database writer from touching legacy mirrors during account linking.
      await neonPool.query(
        "UPDATE users SET enterprise_id=$1 WHERE id=$2",
        [enterpriseId, Number(target.id)],
      );

      const permissions = String(target.role).toLowerCase() === "trader"
        ? defaultSqlitePermissions("trader")
        : {
            dashboard: { view:true,create:false,edit:false,delete:false,approve:false,administer:false },
            cashier: { view:true,create:true,edit:true,delete:false,approve:false,administer:false },
            timeclock: { view:true,create:true,edit:false,delete:false,approve:false,administer:false },
          };

      await neonPool.query(
        `INSERT INTO aura_account_controls (user_id,status,permissions,updated_by)
         VALUES ($1,'active',$2::jsonb,$3)
         ON CONFLICT (user_id) DO UPDATE
         SET status='active',permissions=EXCLUDED.permissions,updated_by=EXCLUDED.updated_by,updated_at=NOW()`,
        [Number(target.id), JSON.stringify(permissions), Number(actor.id)],
      );

      try {
        await auditAccountAction(req, Number(target.id), "account.linked_existing", {
          username: target.username,
          enterpriseId,
          linkedBy: actor.id,
        });
      } catch (auditError: any) {
        console.error("[ACCOUNT-BRANCHES] link audit failed after successful link:", auditError?.message || auditError);
      }

      const verify = await neonPool.query(
        "SELECT id,enterprise_id AS \"enterpriseId\" FROM users WHERE id=$1 LIMIT 1",
        [Number(target.id)],
      );

      if (Number(verify.rows[0]?.enterpriseId) !== enterpriseId) {
        throw new Error("Vinculação não foi confirmada no banco PostgreSQL.");
      }

      return res.json({
        ok: true,
        accountId: Number(target.id),
        enterpriseId,
      });
    } catch (error: any) {
      console.error("[ACCOUNT-BRANCHES] existing account link failed:", error?.stack || error?.message || error);
      return res.status(500).json({ message: "Não foi possível vincular a conta existente." });
    }
  });

  app.post("/api/admin/account-branches", isAuthenticated, async (req, res) => {
    const actor = req.user as any;
    if (!isSystemOwner(actor)) return res.status(403).json({ message: "Acesso restrito à conta master." });
    if (!neonPool || !neonOperational) return res.status(503).json({ message: "Banco PostgreSQL indisponível para gerenciamento seguro." });
    const parsed = z.object({
      username: z.string().trim().min(3).max(32).regex(/^[a-zA-Z0-9._-]+$/),
      password: z.string().min(4).max(128),
      accountType: z.enum(["staff","master","trader"]),
      email: z.string().email().optional().or(z.literal("")),
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ message: "Dados inválidos. Usuário deve ter 3–32 caracteres." });
    const branchRole = parsed.data.accountType === "master" ? "owner" : parsed.data.accountType === "trader" ? "trader" : "barber";
    if (!isValidPasswordForRole(branchRole, parsed.data.password))
      return res.status(400).json({ message: passwordRuleMessage(branchRole) });
    if (branchRole === "trader" && !parsed.data.email)
      return res.status(400).json({ message: "Trader precisa de um e-mail válido: é com ele que ele faz login." });
    let createdAccountId: number | null = null;
    try {
      const username = parsed.data.username.toLowerCase();
      const duplicateUsername = await neonPool.query("SELECT id FROM users WHERE LOWER(username)=LOWER($1) LIMIT 1",[username]);
      if (duplicateUsername.rows.length) return res.status(409).json({ message: "Nome de usuário já utilizado." });
      const enterpriseId = Number(actor.enterpriseId);
      if (!Number.isSafeInteger(enterpriseId) || enterpriseId <= 0) return res.status(409).json({ message: "A conta master precisa estar vinculada a um estabelecimento." });
      const enterprise = await getAuthoritativeEnterprise(enterpriseId);
      if (!enterprise || String(enterprise.status).toLowerCase() !== "active") return res.status(409).json({ message: "Estabelecimento master inexistente ou inativo." });
      const permissions = parsed.data.accountType === "master"
        ? Object.fromEntries(accountModules.map((module) => [module, { access:"full", edit:true, view:true,create:true,delete:true,approve:true,administer:true }]))
        : parsed.data.accountType === "trader"
          ? defaultSqlitePermissions("trader")
          : Object.fromEntries(accountModules.map((module) => [module, { access:"none", edit:false, view:false,create:false,delete:false,approve:false,administer:false }]));
      // Criacao de conta subordinada: gravar diretamente no PostgreSQL autoritativo.
      // Nao use o writer legado aqui; o painel de ramificacao e uma operacao Neon-only.
      const nextIdResult = await neonPool.query(
        "SELECT nextval(pg_get_serial_sequence('public.users','id')) AS id",
      );
      const newId = Number(nextIdResult.rows[0]?.id);
      if (!Number.isSafeInteger(newId) || newId <= 0) {
        throw new Error("Nao foi possivel reservar um ID para a nova conta.");
      }
      const hashedPassword = await hashPassword(parsed.data.password);
      const role = branchRole;
      const inserted = await neonPool.query(
        `INSERT INTO users (id,username,email,password,role,enterprise_id)
         VALUES ($1,$2,$3,$4,$5,$6)
         RETURNING id,username,email,password,role,enterprise_id AS "enterpriseId"`,
        [newId, username, parsed.data.email || null, hashedPassword, role, enterpriseId],
      );
      const created = inserted.rows[0];
      if (!created) throw new Error("A conta nao foi retornada pelo PostgreSQL apos a criacao.");

      // Verificação imediata: garante que a senha recém-gravada no PostgreSQL
      // é realmente compatível com a senha fornecida no cadastro.
      const persistedPassword = String(created.password ?? "");
      if (!(await comparePassword(persistedPassword, parsed.data.password))) {
        throw new Error("Falha na verificação da credencial recém-criada.");
      }

      createdAccountId = Number(created.id);
      await neonPool.query(
        "INSERT INTO aura_account_controls (user_id,status,permissions,updated_by) VALUES ($1,'active',$2::jsonb,$3)",
        [created.id, JSON.stringify(permissions), Number(actor.id)],
      );
      // Login lê o SQLite: sem espelho a conta criada aqui não logaria.
      mirrorSqliteAccount({
        id: createdAccountId, username, email: parsed.data.email || null,
        passwordHash: hashedPassword, role, enterpriseId,
        permissions, updatedBy: Number(actor.id),
      });
      await auditAccountAction(req, Number(created.id), "account.created", { username, accountType: parsed.data.accountType, enterpriseId, permissions });
      return res.status(201).json({ account: toPublicUser(created), status:"active", permissions });
    } catch (error: any) {
      if (createdAccountId) {
        try {
          if (neonPool && neonOperational) await neonPool.query("DELETE FROM users WHERE id=$1", [createdAccountId]);
          else await storage.deleteUser(createdAccountId);
        } catch (cleanupError: any) {
          console.error("[ACCOUNT-BRANCHES] create rollback failed:", cleanupError?.message || cleanupError);
        }
      }
      console.error("[ACCOUNT-BRANCHES] create failed:", error?.message || error);
      return res.status(500).json({ message: "Não foi possível criar a conta. Verifique o cadastro e tente novamente." });
    }
  });

  app.patch("/api/admin/account-branches/:id", isAuthenticated, async (req, res) => {
    const actor = req.user as any;
    if (!isSystemOwner(actor)) return res.status(403).json({ message: "Acesso restrito à conta master." });
    if (!neonPool || !neonOperational) return res.status(503).json({ message: "Banco PostgreSQL indisponível." });
    const targetId = Number(req.params.id);
    if (!Number.isSafeInteger(targetId) || targetId <= 0) return res.status(400).json({ message: "ID inválido." });
    if (targetId === Number(actor.id)) return res.status(400).json({ message: "A conta master autenticada não pode alterar a própria proteção por este painel." });
    const parsed = z.object({
      status: z.enum(["active","suspended"]).optional(),
      permissions: z.record(z.string(), z.record(z.string(), z.union([z.boolean(), z.enum(["none","view","full"])]))).optional(),
      role: z.enum(["barber","admin","owner","trader"]).optional(),
      username: z.string().trim().min(3).max(32).regex(/^[a-zA-Z0-9._-]+$/).optional(),
      email: z.string().email().optional().or(z.literal("")),
      password: z.string().min(4).max(128).optional(),
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ message: "Alteração inválida." });
    try {
      const target = await getAuthoritativeUserById(targetId);
      if (!target) return res.status(404).json({ message: "Conta não encontrada." });
      if (Number(target.enterpriseId) !== Number(actor.enterpriseId)) return res.status(403).json({ message: "A conta pertence a outro estabelecimento." });
      if (String(target.username).trim().toLowerCase() === "skelletu") return res.status(403).json({ message: "A conta raiz do sistema possui proteção adicional." });
      if (parsed.data.role === "owner" && !isSystemOwner(actor)) return res.status(403).json({ message: "Somente master pode conceder privilégio master." });
      const effectiveRoleForPassword = String(parsed.data.role || target.role || "").toLowerCase();
      if (parsed.data.password && !isValidPasswordForRole(effectiveRoleForPassword, parsed.data.password))
        return res.status(400).json({ message: passwordRuleMessage(effectiveRoleForPassword) });
      if (effectiveRoleForPassword === "trader" && parsed.data.email === "")
        return res.status(400).json({ message: "Trader precisa de um e-mail válido: é com ele que ele faz login." });
      if (parsed.data.username) {
        const duplicate = await neonPool.query("SELECT id FROM users WHERE LOWER(username)=LOWER($1) AND id<>$2 LIMIT 1",[parsed.data.username.toLowerCase(),targetId]);
        if (duplicate.rows.length) return res.status(409).json({ message: "Nome de usuário já utilizado." });
      }
      const prior = await neonPool.query("SELECT status,permissions FROM aura_account_controls WHERE user_id=$1",[targetId]);
      const currentStatus = parsed.data.status || prior.rows[0]?.status || "active";
      let currentPermissions: any = parsed.data.permissions || (parsed.data.role && parsed.data.role !== target.role && parsed.data.role !== "owner"
        ? (parsed.data.role === "trader" ? defaultSqlitePermissions("trader") : defaultAccountPermissions)
        : prior.rows[0]?.permissions || defaultAccountPermissions);
      // A master may edit any subordinate module scope. The UI sends the role
      // together with the permission payload, so never reject the whole save
      // merely because an exclusive module arrived with a stale/default scope.
      // Instead, enforce the invariant server-side: subordinate accounts always
      // receive no access to master administration and account branching.
      const effectiveRole = String(parsed.data.role || target.role || "").toLowerCase();
      if (effectiveRole !== "owner") {
        currentPermissions = { ...currentPermissions };
        for (const module of ["master", "account_branches"]) {
          currentPermissions[module] = {
            access: "none",
            view: false,
            create: false,
            edit: false,
            delete: false,
            approve: false,
            administer: false,
          };
        }
      }
      // Persist only boolean action flags. The access scope is a derived UI value;
      // keeping it out of the canonical JSON avoids incompatibilities with legacy
      // account-control records while RBAC remains fully enforced by the flags.
      const permissionEntries = Object.entries(currentPermissions) as Array<[string, Record<string, any>]>;
      const persistPermissions = Object.fromEntries(
        permissionEntries.map(([module, actions]) => [
          module,
          Object.fromEntries(Object.entries(actions || {}).filter(([key]) => key !== "access")),
        ]),
      );
      for (const [module, actions] of permissionEntries) {
        if (!accountModules.includes(module) || !actions) return res.status(400).json({ message: "Permissões contêm módulo ou ação inválida." });
        const keys = Object.keys(actions);
        const allowedKeys = new Set(["access","edit","view","create","delete","approve","administer"]);
        if (keys.some((key) => !allowedKeys.has(key))) return res.status(400).json({ message: "Permissões contêm módulo ou ação inválida." });
        if (actions.access !== undefined && !["none","view","full"].includes(String(actions.access))) return res.status(400).json({ message: "Escopo de acesso inválido." });
        if (actions.access === "none" && Object.entries(actions).some(([key,value]) => key !== "access" && value === true)) return res.status(400).json({ message: "Um escopo sem acesso não pode possuir permissões de alteração." });
      }
      // Exclusive modules were normalized above for every non-master target.
      // This keeps their protection without rejecting legitimate scope edits.
      const userChanges: any = {};
      if (parsed.data.role) userChanges.role = parsed.data.role;
      if (parsed.data.username) userChanges.username = parsed.data.username.toLowerCase();
      if (parsed.data.email !== undefined) userChanges.email = parsed.data.email || null;
      if (parsed.data.password) userChanges.password = await hashPassword(parsed.data.password);
      if (Object.keys(userChanges).length) {
        // Neon production path: build this small trusted column set as literal SQL.
        // This avoids the parameter-binding incompatibility observed in account updates.
        const sqlValue = (value: unknown) => value === null || value === undefined
          ? "NULL"
          : `'${String(value).replace(/'/g, "''")}'`;
        const assignments = Object.entries(userChanges)
          .filter(([key]) => ["role","username","email","password"].includes(key))
          .map(([key,value]) => `${key}=${sqlValue(value)}`);
        const updated = await neonPool.query(
          `UPDATE users SET ${assignments.join(", ")} WHERE id=${targetId}
           RETURNING id,username,email,password,role,enterprise_id AS "enterpriseId"`,
        );
        const persisted = updated.rows[0];
        if (!persisted) throw new Error("Conta não encontrada no PostgreSQL ao salvar alterações.");
        if (parsed.data.password && !(await comparePassword(String(persisted.password || ""), parsed.data.password))) {
          throw new Error("A nova senha da conta não foi confirmada no PostgreSQL.");
        }
      }
      // Persist canonical action flags directly in Neon. The account-control payload is
      // normalized before SQL generation. This avoids the prepared-statement incompatibility
      // observed in the production account-control update path.
      const permissionsJsonSql = JSON.stringify(persistPermissions).replace(/'/g, "''");
      const statusSql = String(currentStatus).replace(/'/g, "''");
      const actorId = Number(actor.id);
      await neonPool.query(
        `
          INSERT INTO aura_account_controls (user_id,status,permissions,updated_by,updated_at)
          VALUES (${targetId},'${statusSql}','${permissionsJsonSql}'::jsonb,${actorId},NOW())
          ON CONFLICT (user_id) DO UPDATE
          SET status=EXCLUDED.status,
              permissions=EXCLUDED.permissions,
              updated_by=EXCLUDED.updated_by,
              updated_at=NOW()
        `,
      );      if (currentStatus === "suspended" || parsed.data.password) {
        await neonPool.query("DELETE FROM aura_sessions WHERE (sess::jsonb #>> '{passport,user}')=$1",[String(targetId)]);
      }
      try {
        const mirrorRow = localSqlite.exec("SELECT username,email,password,role,enterprise_id FROM users WHERE id=?", [targetId])[0]?.values?.[0];
        if (mirrorRow) {
          mirrorSqliteAccount({
            id: targetId,
            username: String(parsed.data.username?.toLowerCase() || mirrorRow[0]),
            email: parsed.data.email !== undefined ? (parsed.data.email || null) : mirrorRow[1],
            passwordHash: userChanges.password || String(mirrorRow[2]),
            role: effectiveRole,
            enterpriseId: mirrorRow[4] != null ? Number(mirrorRow[4]) : Number(actor.enterpriseId),
            permissions: persistPermissions, status: currentStatus, updatedBy: Number(actor.id),
          });
        }
      } catch (mirrorError: any) {
        console.warn("[ACCOUNT-BRANCHES] SQLite mirror deferred:", mirrorError?.message || mirrorError);
      }
      const auditAction = currentStatus === "suspended" ? "account.suspended"
        : parsed.data.status === "active" ? "account.reactivated"
        : parsed.data.permissions ? "account.permissions_updated"
        : "account.updated";
      await auditAccountAction(req,targetId,auditAction,{ status:currentStatus,role:parsed.data.role,usernameChanged:!!parsed.data.username,emailChanged:parsed.data.email!==undefined,permissionsChanged:!!parsed.data.permissions,permissionSnapshot:parsed.data.permissions || null,passwordChanged:!!parsed.data.password });
      return res.json({ ok:true,status:currentStatus,permissions:currentPermissions });
    } catch (error: any) {
      console.error("[ACCOUNT-BRANCHES] update failed:", error?.message || error);
      return res.status(500).json({ message: "Não foi possível atualizar a conta." });
    }
  });

  app.delete("/api/admin/account-branches/:id", isAuthenticated, async (req, res) => {
    const actor = req.user as any;
    if (!isSystemOwner(actor)) return res.status(403).json({ message: "Acesso restrito à conta master." });
    const targetId = Number(req.params.id);
    if (!Number.isSafeInteger(targetId) || targetId <= 0 || targetId === Number(actor.id)) return res.status(400).json({ message: "Não é permitido remover esta conta." });
    if (!neonPool || !neonOperational) return res.status(503).json({ message: "Banco de dados indisponível para remover contas." });
    try {
      const target = await getAuthoritativeUserById(targetId);
      if (!target || Number(target.enterpriseId) !== Number(actor.enterpriseId)) return res.status(404).json({ message: "Conta não encontrada neste estabelecimento." });
      if (String(target.username).trim().toLowerCase() === "skelletu") return res.status(403).json({ message: "A conta raiz do sistema não pode ser removida." });
      await auditAccountAction(req,targetId,"account.deleted",{ username:target.username,role:target.role });
      await neonPool.query("DELETE FROM aura_sessions WHERE (sess::jsonb #>> '{passport,user}')=$1",[String(targetId)]);
      await neonPool.query("DELETE FROM users WHERE id=$1",[targetId]);
      try {
        localSqlite.run("DELETE FROM aura_account_controls WHERE user_id=?", [targetId]);
        localSqlite.run("DELETE FROM users WHERE id=?", [targetId]);
        persistLocalSqlite();
      } catch (mirrorError: any) {
        console.warn("[ACCOUNT-BRANCHES] SQLite delete mirror deferred:", mirrorError?.message || mirrorError);
      }
      return res.status(204).send();
    } catch (error: any) {
      console.error("[ACCOUNT-BRANCHES] delete failed:", error?.message || error);
      return res.status(500).json({ message: "Não foi possível remover a conta." });
    }
  });

  app.get("/api/admin/enterprises", isAuthenticated, async (req, res) => {
    if (!isSystemOwner(req.user)) {
      return res.status(403).json({ message: "Acesso restrito ao proprietário do sistema." });
    }
    const list = await storage.getEnterprises();
    res.json(list);
  });

  app.post("/api/admin/enterprises", isAuthenticated, async (req, res) => {
    if (!isSystemOwner(req.user)) {
      return res.status(403).json({ message: "Acesso restrito ao proprietário do sistema." });
    }
    try {
      const { name, slug, username, password } = req.body;

      if (typeof name !== "string" || !name.trim() ||
          typeof username !== "string" || !username.trim() ||
          typeof password !== "string" || password.length < 12) {
        return res.status(400).json({ message: "Nome, usuário e senha válida são obrigatórios." });
      }

      const finalSlug = (typeof slug === "string" && slug.trim())
        ? slug.trim()
        : name.trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^\w\s-]/g, "").replace(/\s+/g, "-");

      const existing = await storage.getEnterpriseBySlug(finalSlug);
      if (existing) {
        return res.status(400).json({ message: "Uma instituição com este nome ou slug já existe." });
      }

      const existingUser = await storage.getUserByUsername(username.trim());
      if (existingUser) {
        return res.status(400).json({ message: "Este nome de usuário já está em uso." });
      }

      const hashedPassword = await hashPassword(password);
      const enterpriseData = { ...req.body };
      delete enterpriseData.username;
      delete enterpriseData.password;
      enterpriseData.name = name.trim();
      enterpriseData.slug = finalSlug;
      enterpriseData.status = "pending";

      const adminData = {
        username: username.trim(),
        password: hashedPassword,
      };

      const enterprise = await (storage as DatabaseStorage).createEnterprise(enterpriseData, adminData);
      res.status(201).json(enterprise);
    } catch (err) {
      console.error("Erro ao criar empresa:", err);
      res.status(500).json({ message: "Erro ao criar empresa. Verifique se os dados estão corretos." });
    }
  });

  app.put("/api/admin/enterprises/:id", isAuthenticated, async (req, res) => {
    const user = req.user as any;
    if (!isSystemOwner(user)) return res.status(403).json({ message: "Acesso restrito ao dono" });
    const updated = await storage.updateEnterprise(Number(req.params.id), req.body);
    res.json(updated);
  });

  app.put("/api/admin/enterprises/:id/status", isAuthenticated, async (req, res) => {
    const user = req.user as any;
    if (!isSystemOwner(user)) return res.status(403).json({ message: "Acesso restrito ao dono" });
    const { status } = req.body;
    if (!["active", "rejected", "pending"].includes(status)) {
      return res.status(400).json({ message: "Status inválido" });
    }
    const enterpriseId = Number(req.params.id);
    if (!Number.isSafeInteger(enterpriseId) || enterpriseId <= 0) return res.status(400).json({ message: "ID de instituição inválido" });
    // Keep legacy approval fields consistent when they exist in the Turso schema.
    if (tursoClient) {
      const info = await tursoClient.execute('PRAGMA table_info("users")');
      const columns = new Set((info.rows as any[]).map((row: any) => String(row.name ?? row[1])));
      const assignments: string[] = [];
      const args: any[] = [];
      if (columns.has("conta_aprovada")) { assignments.push('"conta_aprovada" = ?'); args.push(status === "active" ? 1 : 0); }
      if (columns.has("aprovada_por")) { assignments.push('"aprovada_por" = ?'); args.push(status === "active" ? user.id : null); }
      if (columns.has("aprovada_em")) { assignments.push('"aprovada_em" = ?'); args.push(status === "active" ? Date.now() : null); }
      if (assignments.length) {
        args.push(enterpriseId);
        await tursoClient.execute({ sql: `UPDATE users SET ${assignments.join(", ")} WHERE enterprise_id = ?`, args });
      }
    }
    const updated = await storage.updateEnterprise(enterpriseId, { status });
    if (status === "active") {
      // Cadastro público nasce suspenso e sem nenhum módulo. Aprovar a
      // empresa libera essas contas com o padrão do papel; conta suspensa
      // de propósito (com permissões) continua suspensa.
      try {
        const pendingUsers = localSqlite.exec(
          "SELECT u.id,u.role,c.permissions FROM users u JOIN aura_account_controls c ON c.user_id=u.id WHERE u.enterprise_id=? AND c.status='suspended'",
          [enterpriseId],
        )[0]?.values || [];
        for (const row of pendingUsers) {
          let parsedPermissions: any = {};
          try { parsedPermissions = JSON.parse(String(row[2] || "{}")); } catch {}
          if (hasAnyPermission(parsedPermissions)) continue;
          const permissions = defaultSqlitePermissions(String(row[1]));
          localSqlite.run(
            "UPDATE aura_account_controls SET status='active',permissions=?,updated_by=?,updated_at=? WHERE user_id=?",
            [JSON.stringify(permissions), Number(user.id), Date.now(), Number(row[0])],
          );
          if (neonPool && neonOperational) {
            await neonPool.query(
              "INSERT INTO aura_account_controls (user_id,status,permissions,updated_by) VALUES ($1,'active',$2::jsonb,$3) ON CONFLICT (user_id) DO UPDATE SET status='active',permissions=EXCLUDED.permissions,updated_by=EXCLUDED.updated_by,updated_at=NOW()",
              [Number(row[0]), JSON.stringify(permissions), Number(user.id)],
            ).catch(() => {});
          }
        }
        persistLocalSqlite();
      } catch (activationError: any) {
        console.warn("[REGISTRATION] Pending account activation deferred:", activationError?.message || activationError);
      }
    }
    res.json(updated);
  });

  app.delete("/api/admin/enterprises/:id", isAuthenticated, async (req, res) => {
    const user = req.user as any;
    if (!isSystemOwner(user)) return res.status(403).json({ message: "Acesso restrito ao dono" });
    await storage.deleteEnterprise(Number(req.params.id));
    res.status(204).send();
  });

  app.get("/api/settings", isAuthenticated, async (req, res) => {
    const user = req.user as any;
    const requestedId = req.query.enterpriseId ? Number(req.query.enterpriseId) : Number(user.enterpriseId);
    const enterpriseId = isSystemOwner(user) ? requestedId : Number(user.enterpriseId);
    if (!Number.isSafeInteger(enterpriseId) || enterpriseId <= 0) return res.status(409).json({ message: "Conta sem estabelecimento vinculado." });
    const s = await storage.getSettings(enterpriseId);
    res.json(s);
  });

  app.post("/api/settings", isAuthenticated, async (req, res) => {
    const user = req.user as any;
    const requestedEnterpriseId = Number(req.body?.enterpriseId || user.enterpriseId);
    const enterpriseId = isSystemOwner(user) ? requestedEnterpriseId : Number(user.enterpriseId);
    if (!Number.isSafeInteger(enterpriseId) || enterpriseId <= 0) return res.status(409).json({ message: "Conta sem estabelecimento vinculado." });
    const s = await storage.updateSettings({ ...req.body, enterpriseId });
    res.json(s);
  });

  // Upload público limitado a documentos do cadastro; não aceita arquivos arbitrários.
  app.post("/api/public/upload", (req: any, res: any) => {
    if (!privateRegistrationStorageConfigured) {
      return res.status(503).json({ message: "O armazenamento privado permanente de documentos ainda não foi configurado. O envio de documentos é opcional; continue o cadastro sem anexos." });
    }
    const ip = String(req.ip || req.socket?.remoteAddress || "unknown");
    if (!allowPublicAction("upload:" + ip, 12, 15 * 60 * 1000)) {
      return res.status(429).json({ message: "Limite de envios atingido. Tente novamente mais tarde." });
    }
    publicDocumentUpload.single("file")(req, res, (error: any) => {
      if (error) return res.status(error.code === "LIMIT_FILE_SIZE" ? 413 : 400).json({ message: error.message || "Arquivo inválido." });
      if (!req.file) return res.status(400).json({ message: "Nenhum arquivo enviado" });
      return res.json({ url: `/api/admin/registration-documents/${req.file.filename}` });
    });
  });

  // Cadastro público de instituição: cria conta administrativa pendente de aprovação.
  app.post("/api/public/register", async (req: any, res: any) => {
    const ip = String(req.ip || req.socket?.remoteAddress || "unknown");
    if (!allowPublicAction("register:" + ip, 5, 15 * 60 * 1000)) {
      return res.status(429).json({ message: "Muitas tentativas de cadastro. Tente novamente mais tarde." });
    }

    const schema = z.object({
      name: z.string().trim().min(2).max(120),
      taxId: z.string().trim().min(8).max(24),
      email: z.string().trim().email().max(254),
      phone: z.string().trim().min(8).max(24),
      address: z.string().trim().min(5).max(240),
      slug: z.string().trim().max(80).optional().default(""),
      username: z.string().trim().min(3).max(32).regex(/^[a-zA-Z0-9._-]+$/),
      password: z.string().min(12).max(128),
      addressProofUrl: z.string().max(300).nullable().optional(),
      rgFrontUrl: z.string().max(300).nullable().optional(),
      rgBackUrl: z.string().max(300).nullable().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ message: "Dados inválidos. Confira os campos e use uma senha com pelo menos 12 caracteres.", issues: parsed.error.issues.map((issue) => ({ path: issue.path, message: issue.message })) });

    const data = parsed.data;
    const username = data.username.toLowerCase();
    if (["admin", "master", "owner", "root", "skelletu"].includes(username)) {
      return res.status(400).json({ message: "Este nome de usuário não está disponível." });
    }

    const validDocumentUrl = (value?: string | null) => {
      if (!value) return null;
      const prefix = "/api/admin/registration-documents/";
      if (!value.startsWith(prefix)) throw new Error("Documento inválido; envie o arquivo novamente.");
      const filename = value.slice(prefix.length);
      if (!filename || filename !== path.basename(filename) || !fs.existsSync(path.join(privateRegistrationUploadsPath, filename))) {
        throw new Error("Documento não encontrado; envie o arquivo novamente.");
      }
      return value;
    };

    let enterpriseId: number | null = null;
    let userId: number | null = null;
    try {
      if (await storage.getUserByUsername(username)) return res.status(409).json({ message: "Este nome de usuário já está em uso." });
      const [existingEmailUser] = await db.select({ id: users.id }).from(users)
        .where(eq(users.email, data.email.toLowerCase())).limit(1);
      if (existingEmailUser) return res.status(409).json({ message: "Este e-mail já está vinculado a uma conta." });

      const baseSlug = (data.slug || data.name).toLowerCase().normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9\s-]/g, "").trim().replace(/\s+/g, "-").slice(0, 70);
      let slug = baseSlug || "instituicao";
      let suffix = 1;
      while (await storage.getEnterpriseBySlug(slug)) slug = `${baseSlug || "instituicao"}-${suffix++}`;

      const enterprise = await storage.createEnterprise({
        name: data.name,
        taxId: data.taxId,
        email: data.email.toLowerCase(),
        phone: data.phone,
        address: data.address,
        addressProofUrl: validDocumentUrl(data.addressProofUrl),
        rgFrontUrl: validDocumentUrl(data.rgFrontUrl),
        rgBackUrl: validDocumentUrl(data.rgBackUrl),
        slug,
        status: "pending",
      } as any);
      enterpriseId = Number(enterprise.id);
      if (!Number.isSafeInteger(enterpriseId) || enterpriseId <= 0) {
        throw new Error("ID de instituição inválido após criação.");
      }

      const createdUser = await storage.createUser({
        username,
        email: data.email.toLowerCase(),
        password: await hashPassword(data.password),
        role: "admin",
        enterpriseId,
      } as any);
      userId = Number(createdUser.id);
      if (!Number.isSafeInteger(userId) || userId <= 0) {
        throw new Error("ID de usuário inválido após criação.");
      }
      await storage.updateEnterprise(enterpriseId, { ownerId: userId } as any);

      const pendingPermissions = emptyPermissions();
      localSqlite.run(
        "INSERT INTO aura_account_controls(user_id,status,permissions,updated_by,updated_at) VALUES(?,?,?,?,?) " +
        "ON CONFLICT(user_id) DO UPDATE SET status='suspended',permissions=excluded.permissions,updated_at=excluded.updated_at",
        [userId, "suspended", JSON.stringify(pendingPermissions), userId, Date.now()],
      );
      persistLocalSqlite();
      if (neonPool && neonOperational) {
        await neonPool.query(
          "INSERT INTO aura_account_controls (user_id,status,permissions,updated_by) VALUES ($1,'suspended',$2::jsonb,$3) ON CONFLICT (user_id) DO UPDATE SET status='suspended',permissions=EXCLUDED.permissions,updated_at=NOW()",
          [userId, JSON.stringify(pendingPermissions), userId],
        ).catch(() => {});
      }

      return res.status(201).json({
        ok: true,
        enterprise: { id: enterpriseId, name: enterprise.name, status: "pending" },
        message: "Cadastro recebido. Aguarde a aprovação do administrador.",
      });
    } catch (error: any) {
      // Compensate partial creation so a failed signup does not leave orphan records.
      const rollbackErrors: string[] = [];
      try {
        let cleanupUserId = userId;
        if (!cleanupUserId && enterpriseId) {
          const partialUser = await storage.getUserByUsername(username);
          // Never delete an account created by a concurrent registration attempt.
          if (partialUser?.id && Number(partialUser.enterpriseId) === enterpriseId) {
            cleanupUserId = Number(partialUser.id);
          }
        }
        if (cleanupUserId) await storage.deleteUser(cleanupUserId);
      } catch (rollbackError: any) {
        rollbackErrors.push("user: " + (rollbackError?.message || String(rollbackError)));
      }
      try {
        if (enterpriseId) await storage.deleteEnterprise(enterpriseId);
      } catch (rollbackError: any) {
        rollbackErrors.push("enterprise: " + (rollbackError?.message || String(rollbackError)));
      }
      if (rollbackErrors.length) {
        console.error("[REGISTRATION] Compensation incomplete; owner review required.", rollbackErrors);
      }
      console.error("[REGISTRATION] Public registration failed:", error?.message || error);
      return res.status(500).json({ message: "Não foi possível concluir o cadastro. Tente novamente ou contate o administrador." });
    }
  });

  // Documentos de cadastro são privados: somente o proprietário do sistema pode visualizá-los.
  app.get("/api/admin/registration-documents/:filename", isAuthenticated, (req: any, res: any) => {
    if (!hasOwnerRole(req.user)) {
      return res.status(403).json({ message: "Acesso restrito ao proprietário do sistema." });
    }
    const filename = String(req.params.filename || "");
    if (!filename || filename !== path.basename(filename) || !/^[a-zA-Z0-9._-]+$/.test(filename)) {
      return res.status(400).json({ message: "Nome de documento inválido." });
    }
    const filepath = path.join(privateRegistrationUploadsPath, filename);
    if (!fs.existsSync(filepath)) return res.status(404).json({ message: "Documento não encontrado." });
    return res.sendFile(filepath);
  });

  // Upload interno: autoriza antes de gravar e converte erros de arquivo em HTTP 400.
  app.post("/api/admin/upload", isAuthenticated, (req: any, res: any) => {
    if (!hasAdminRole(req.user)) {
      return res.status(403).json({ message: "Acesso restrito a administradores." });
    }

    upload.single("file")(req, res, (error: any) => {
      if (error) {
        return res.status(400).json({
          message: error.message || "Arquivo inválido ou tipo não permitido.",
        });
      }
      if (!req.file) {
        return res.status(400).json({ message: "Nenhum arquivo enviado." });
      }
      return res.json({ url: `/attached_assets/uploads/${req.file.filename}` });
    });
  });

  async function isAuthenticated(req: any, res: any, next: any) {
    if (!req.isAuthenticated() && !req.user) return res.status(401).json({ message: "Unauthorized" });
    const user = req.user as any;
    if (!user) return res.status(401).json({ message: "Unauthorized" });
    if (isSystemOwner(user) || user.__masterAccessAuthorized === true || req.auroraOperator || req.mcpClaims) {
      if (req.method !== "GET" && typeof auditAccountAction === "function") await auditAccountAction(req, Number(user.id), "module.master.mutation", { path:String(req.path || "") });
      return next();
    }
    const path = String(req.path || "");
    const method = String(req.method || "GET").toUpperCase();
    // Middleware global (SQLite autoritativo) já validou este request:
    // não revalidar no Neon (réplica fora não pode derrubar grant válido).
    if (user.__rbacChecked === `${method} ${path}`) return next();
    const module = moduleForApiPath(path, method);
    if (!module) return next();
    if (module === "__unmapped__" || module === "master" || module === "account_branches") {
      return res.status(403).json({ code:"SYSTEM_OWNER_REQUIRED", module, message:"Esta operação é exclusiva da conta master do sistema." });
    }
    const action = actionForApiRequest(method, path);
    const permissions = user.permissions || defaultSqlitePermissions(normalizeRole(user));
    if (/\/(cancel|cancelar)(\/|$)/i.test(path)) {
      const grant = permissions?.[module] || {};
      if (hasAdminRole(user) || grant.approve === true || grant.administer === true || grant.access === "full") {
        user.__scopedAdminAuthorized = true;
        return next();
      }
      return res.status(403).json({ code:"MASTER_PASSWORD_REQUIRED", requiresMasterAuthorization:true, message:"Cancelar exige administrador da empresa ou autorização temporária da Conta Mestre.", module, action });
    }
    if (!sqlitePermissionAllows(permissions, module, action)) {
      return res.status(403).json({ code:"MODULE_PERMISSION_DENIED", message:"Sua conta não possui permissão para esta operação.", module, action });
    }
    user.__scopedAdminAuthorized = action === "approve" || action === "administer" ||
      permissions?.[module]?.administer === true || permissions?.[module]?.access === "full";
    if (method !== "GET" && typeof auditAccountAction === "function") await auditAccountAction(req, Number(user.id), `module.${module}.${action}`, { path });
    return next();
  }

  // Renda Variável: terminal nativo (server/terminal) substituiu o iframe
  // da Invista PRO V10 e o proxy de health dela.

  // Fiscal Routes
  // Download do AuraPrinter (gateway Windows de etiquetas).
  // O .exe NÃO vai dentro da imagem do Cloud Run (o Dockerfile só copia
  // dist/ + scripts/): quem compila e publica é o workflow
  // .github/workflows/windows-printer-build.yml, que anexa
  // AuraPrinter-win-x64.zip (AuraPrinter.exe + launcher seguro) na
  // release "auraprinter-latest" do GitHub. Aqui só redirecionamos,
  // então o botão da plataforma sempre entrega o build mais novo.
  app.get("/api/download/app", (req, res) => {
    const downloadUrl =
      process.env.AURAPRINTER_DOWNLOAD_URL ||
      "https://github.com/SkelleTu/IntegrateSystem-Cloud-Migration/releases/download/auraprinter-latest/AuraPrinter-win-x64.zip";
    return res.redirect(302, downloadUrl);
  });

  app.get("/api/windows/stream", isAuthenticated, (req, res) => {
    // Rota placeholder para o stream do Windows
    res.send("<html><body style='background:black;color:white;display:flex;align-items:center;justify-content:center;height:100vh;font-family:sans-serif;'>Conectando ao stream do Windows...</body></html>");
  });

  // ─── Fiscal (lote fiscal 18/12/2026, main 29c0e3a) ────────────────────────
  // Segredo fiscal (PFX/senha/CSC) nunca volta p/ o cliente: só máscara +
  // metadados do certificado. Upload do A1 é rota própria com validação.
  const maskFiscalSecrets = (v: any) => v ? {
    ...v,
    certificadoA1: v.certificadoA1 ? "***" : v.certificadoA1,
    certificadoSenha: v.certificadoSenha ? "***" : v.certificadoSenha,
    cscToken: v.cscToken ? "***" : v.cscToken,
    hasCertificadoA1: Boolean(v.certificadoA1), hasCscToken: Boolean(v.cscToken),
    certificadoExpirado: v.certificadoValidade ? new Date(v.certificadoValidade).getTime() < Date.now() : false,
    certificadoDiasRestantes: v.certificadoValidade
      ? Math.floor((new Date(v.certificadoValidade).getTime() - Date.now()) / 86400000) : null,
  } : v;
  const fiscalFail = (res: any, err: any) => {
    const code = err?.code || "FISCAL_ERROR";
    const status = code === "FISCAL_NUMBERING_UNAVAILABLE" ? 503
      : code === "FISCAL_SEFAZ_TIMEOUT" ? 504
      : code === "FISCAL_SEFAZ_HTTP" ? 502
      : /NOT_CONFIGURED|CERT_|JUST|TOTAL_MISMATCH|NO_ITEMS|ENDPOINT|CSC|PROTOCOL|CONFIG_INVALID|TAX_/.test(code) ? 422
      : 500;
    console.error("[FISCAL]", code, err?.message);
    return res.status(status).json({ message: err?.message || "Erro fiscal", code, cStat: err?.cStat });
  };
  const fiscalAdmin = (req: any, res: any) => {
    const user = req.user as any;
    if (!hasAdminRole(user)) { res.status(403).json({ message: "Acesso restrito a administradores." }); return null; }
    if (!Number.isSafeInteger(Number(user.enterpriseId)) || Number(user.enterpriseId) <= 0) {
      res.status(409).json({ message: "Conta sem estabelecimento vinculado." }); return null;
    }
    return user;
  };
  const updateSaleFiscalDurable = async (saleId: number, patch: any) => {
    await storage.updateSaleFiscal(saleId, patch);
    queueDurableRow("sales", saleId);
    await flushDurableRows();
  };

  app.get("/api/fiscal/settings", isAuthenticated, async (req, res) => {
    // Leitura mascarada p/ quem opera o caixa (imprimir DANFE); escrita abaixo
    // segue fiscalAdmin. Segredos já saem mascarados por maskFiscalSecrets.
    const user = req.user as any;
    if (!Number.isSafeInteger(Number(user?.enterpriseId)) || Number(user.enterpriseId) <= 0) {
      return res.status(409).json({ message: "Conta sem estabelecimento vinculado." });
    }
    const settings = await storage.getFiscalSettings(user.enterpriseId);
    if (!settings) {
      const enterprise = await storage.getEnterprise(user.enterpriseId);
      if (!hasAdminRole(user)) {
        return res.json(maskFiscalSecrets({
          enterpriseId: user.enterpriseId, razaoSocial: enterprise?.name ?? "",
          nomeFantasia: enterprise?.name ?? "", cnpj: enterprise?.taxId ?? "",
          inscricaoEstadual: "", logradouro: enterprise?.address ?? "", numero: "",
          bairro: "", municipio: enterprise?.city ?? "", codigoIbge: "",
          uf: enterprise?.state ?? "SP", cep: "", regimeTributario: "1",
          ambiente: "homologacao", simulacaoReal: false,
        } as any));
      }
      const created = await storage.upsertFiscalSettings({
        enterpriseId: user.enterpriseId,
        razaoSocial: enterprise?.name ?? "", nomeFantasia: enterprise?.name ?? "",
        cnpj: enterprise?.taxId ?? "", inscricaoEstadual: "",
        logradouro: enterprise?.address ?? "", numero: "", bairro: "",
        municipio: enterprise?.city ?? "", codigoIbge: "",
        uf: enterprise?.state ?? "SP", cep: "",
        regimeTributario: "1", ambiente: "homologacao", simulacaoReal: false,
      } as any);
      return res.json(maskFiscalSecrets(created));
    }
    const enterprise = await storage.getEnterprise(user.enterpriseId);
    if (enterprise) {
      const needsSync = (!settings.cnpj && enterprise.taxId) || (!settings.razaoSocial && enterprise.name)
        || (!settings.nomeFantasia && enterprise.name) || (!settings.logradouro && enterprise.address)
        || (!settings.municipio && enterprise.city) || (!settings.uf && enterprise.state);
      if (needsSync && hasAdminRole(user)) {
        const updated = await storage.upsertFiscalSettings({
          ...settings,
          razaoSocial: settings.razaoSocial || enterprise.name || "",
          nomeFantasia: settings.nomeFantasia || enterprise.name || "",
          cnpj: settings.cnpj || enterprise.taxId || "",
          logradouro: settings.logradouro || enterprise.address || "",
          municipio: settings.municipio || enterprise.city || "",
          uf: settings.uf || enterprise.state || "SP",
        } as any);
        return res.json(maskFiscalSecrets(updated));
      }
    }
    res.json(maskFiscalSecrets(settings));
  });

  app.post("/api/fiscal/settings", isAuthenticated, async (req, res) => {
    const user = fiscalAdmin(req, res); if (!user) return;
    try {
      const enterpriseId = Number(user.enterpriseId);
      if (!Number.isSafeInteger(enterpriseId) || enterpriseId <= 0) return res.status(409).json({ message: "Conta sem estabelecimento vinculado." });
      const currentSettings: any = await storage.getFiscalSettings(enterpriseId);
      const incoming = { ...(req.body || {}) };
      for (const k of ["certificadoA1", "certificadoSenha", "cscToken", "hasCertificadoA1", "hasCscToken", "certificadoExpirado", "certificadoDiasRestantes", "certificadoTitular", "certificadoValidade", "certificadoSerial"])
        if (incoming[k] === "***" || k.startsWith("has") || k.startsWith("certificadoE") || k.startsWith("certificadoD")) delete incoming[k];
      if (incoming.certificadoA1 || incoming.certificadoSenha)
        return res.status(422).json({ message: "Certificado A1 só entra pela rota de upload (Fiscal > Certificado), com validação.", code: "FISCAL_CERT_UPLOAD_REQUIRED" });
      const dataToParse: any = { ...currentSettings, ...incoming, enterpriseId };
      for (const k of ["ultimoNumeroNfce", "serieNfce", "serieContingencia", "serieNfe", "ultimoNumeroNfe"])
        if (dataToParse[k] !== undefined && dataToParse[k] !== null && dataToParse[k] !== "") dataToParse[k] = Number(dataToParse[k]);
        else if (dataToParse[k] === "") dataToParse[k] = null;
      if (dataToParse.simulacaoReal !== undefined) dataToParse.simulacaoReal = !!dataToParse.simulacaoReal;
      // Numeração nunca regride pela tela (reuso de número é o erro que evitamos).
      if (currentSettings) {
        dataToParse.ultimoNumeroNfce = Math.max(Number(currentSettings.ultimoNumeroNfce || 0), Number(dataToParse.ultimoNumeroNfce || 0));
        dataToParse.ultimoNumeroNfe = Math.max(Number(currentSettings.ultimoNumeroNfe || 0), Number(dataToParse.ultimoNumeroNfe || 0));
      }
      if (dataToParse.ambiente && !["homologacao", "producao"].includes(dataToParse.ambiente))
        return res.status(422).json({ message: "Ambiente fiscal inválido.", code: "FISCAL_CONFIG_INVALID" });
      if (dataToParse.regimeTributario && !["1", "2", "3"].includes(String(dataToParse.regimeTributario)))
        return res.status(422).json({ message: "Regime tributário (CRT) inválido: use 1, 2 ou 3.", code: "FISCAL_CONFIG_INVALID" });
      if (dataToParse.taxConfig !== undefined && dataToParse.taxConfig !== null && dataToParse.taxConfig !== "") {
        const { parseTaxConfig } = await import("./fiscal/nfce");
        const cfg = typeof dataToParse.taxConfig === "string" ? parseTaxConfig(dataToParse) : dataToParse.taxConfig;
        const checkAliq = (v: any, label: string) => {
          if (v !== undefined && v !== null && (Number.isNaN(Number(v)) || Number(v) < 0 || Number(v) > 100))
            throw Object.assign(new Error(`${label} inválida (0 a 100%).`), { code: "FISCAL_TAX_CONFIG_INVALID" });
        };
        checkAliq(cfg.icms?.aliquota, "Alíquota ICMS"); checkAliq(cfg.icms?.pCredSN, "pCredSN");
        checkAliq(cfg.pis?.aliquota, "Alíquota PIS"); checkAliq(cfg.cofins?.aliquota, "Alíquota COFINS");
        checkAliq(cfg.ipi?.aliquota, "Alíquota IPI"); checkAliq(cfg.icms?.fcpAliquota, "Alíquota FCP");
        dataToParse.taxConfig = JSON.stringify(cfg);
      }
      const data = insertFiscalSettingsSchema.parse(dataToParse);
      const settings = await storage.upsertFiscalSettings(data);
      res.json(maskFiscalSecrets(settings));
    } catch (err: any) {
      if (err?.code) return fiscalFail(res, err);
      console.error("Erro ao salvar configurações fiscais:", err);
      res.status(400).json({ message: "Dados fiscais inválidos" });
    }
  });

  // Upload do certificado A1 (.pfx/.p12) + senha: valida abertura, validade e
  // CNPJ do titular; guarda base64+senha e devolve só metadados mascarados.
  const certUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024, files: 1 } });
  app.post("/api/fiscal/certificado", isAuthenticated, (req: any, res: any) => {
    const user = fiscalAdmin(req, res); if (!user) return;
    certUpload.single("certificado")(req, res, async (error: any) => {
      try {
        if (error) return res.status(422).json({ message: error.message, code: "FISCAL_CERT_INVALID" });
        if (!req.file) return res.status(422).json({ message: "Envie o arquivo do certificado A1 (.pfx/.p12).", code: "FISCAL_CERT_REQUIRED" });
        if (!/\.(pfx|p12)$/i.test(req.file.originalname || ""))
          return res.status(422).json({ message: "Arquivo deve ser .pfx ou .p12 (certificado A1).", code: "FISCAL_CERT_INVALID" });
        const senha = String(req.body?.senha || "");
        if (!senha) return res.status(422).json({ message: "Informe a senha do certificado.", code: "FISCAL_CERT_REQUIRED" });
        const settings: any = await storage.getFiscalSettings(user.enterpriseId);
        if (!settings) return res.status(422).json({ message: "Salve as configurações fiscais antes do certificado.", code: "FISCAL_CONFIG_INVALID" });
        const { inspectCertificateA1 } = await import("./fiscal/nfce");
        const base64 = req.file.buffer.toString("base64");
        const info = await inspectCertificateA1(base64, senha);
        if (info.expirado)
          return res.status(422).json({ message: `Certificado expirado em ${info.validoAte}. Renove antes de enviar.`, code: "FISCAL_CERT_EXPIRED", certificado: info });
        const cnpjSettings = String(settings.cnpj || "").replace(/\D/g, "");
        if (info.cnpjTitular && cnpjSettings && info.cnpjTitular !== cnpjSettings)
          return res.status(422).json({ message: `CNPJ do certificado (${info.cnpjTitular}) difere do CNPJ fiscal configurado (${cnpjSettings}).`, code: "FISCAL_CERT_CNPJ_MISMATCH", certificado: info });
        const updated = await storage.upsertFiscalSettings({
          ...settings, certificadoA1: base64, certificadoSenha: senha,
          certificadoTitular: info.titular, certificadoValidade: info.validoAte, certificadoSerial: info.serial,
        } as any);
        res.json({ ...maskFiscalSecrets(updated), certificado: info });
      } catch (err: any) { return fiscalFail(res, err); }
    });
  });
  app.delete("/api/fiscal/certificado", isAuthenticated, async (req, res) => {
    const user = fiscalAdmin(req, res); if (!user) return;
    const settings: any = await storage.getFiscalSettings(user.enterpriseId);
    if (!settings) return res.status(404).json({ message: "Configurações fiscais não encontradas" });
    const updated = await storage.upsertFiscalSettings({
      ...settings, certificadoA1: null, certificadoSenha: null,
      certificadoTitular: null, certificadoValidade: null, certificadoSerial: null,
    } as any);
    res.json(maskFiscalSecrets(updated));
  });

  app.get("/api/fiscal/logs", isAuthenticated, async (req, res) => {
    const user = fiscalAdmin(req, res); if (!user) return;
    res.json(await storage.getLogsFiscais(user.enterpriseId));
  });
  app.get("/api/fiscal/history", isAuthenticated, async (req, res) => {
    const user = fiscalAdmin(req, res); if (!user) return;
    res.json(await storage.getNfceHistory(user.enterpriseId));
  });
  app.get("/api/fiscal/status-servico", isAuthenticated, async (req, res) => {
    const user = fiscalAdmin(req, res); if (!user) return;
    try {
      const settings: any = await storage.getFiscalSettings(user.enterpriseId);
      if (!settings) return res.status(422).json({ message: "Configurações fiscais não encontradas" });
      const { consultStatusServico } = await import("./fiscal/nfce");
      res.json(await consultStatusServico(settings));
    } catch (err: any) { return fiscalFail(res, err); }
  });

  // Emissão NFC-e 65 (normal, contingência offline tpEmis=9, simulado).
  // Quem opera o caixa emite a NFC-e da própria venda (cashier create);
  // fiscalAdmin segue p/ settings/logs/history/status. O escopo continua
  // sendo a empresa DA VENDA, conferido abaixo (fail-closed).
  app.post("/api/fiscal/emitir/:saleId", isAuthenticated, async (req, res) => {
    const user = req.user as any;
    const canEmit = hasAdminRole(user) || isMasterAccount(user)
      || sqlitePermissionAllows(user.permissions || defaultSqlitePermissions(normalizeRole(user)), "cashier", "create");
    if (!canEmit) return res.status(403).json({ message: "Sem permissão para emitir NFC-e." });
    if (!Number.isSafeInteger(Number(user.enterpriseId)) || Number(user.enterpriseId) <= 0) {
      return res.status(409).json({ message: "Conta sem estabelecimento vinculado." });
    }
    const saleId = Number(req.params.saleId);
    let saleInScope = false;
    try {
      const sale = await storage.getSale(saleId);
      // Escopo direto pela empresa DA VENDA (nem master emite com fiscal de
      // outra empresa; trocar de empresa é via my-enterprises/select).
      // Venda legada sem enterprise_id = fail-closed até backfill.
      if (!sale || Number((sale as any).enterpriseId) !== Number(user.enterpriseId))
        return res.status(404).json({ message: "Venda não encontrada" });
      saleInScope = true;
      const store = await import("./fiscal/fiscal-store");
      const nfceMod = await import("./fiscal/nfce");
      const settings: any = await storage.getFiscalSettings(user.enterpriseId);
      if (!settings) return res.status(422).json({ message: "Configurações fiscais não encontradas" });

      if (sale.status === "simulation" || settings.simulacaoReal) {
        // Simulação NÃO aloca número real (não queima numeração).
        const nfceData = await store.recordFiscalDocument({
          enterpriseId: user.enterpriseId, saleId, numero: 0, serie: Number(settings.serieNfce || 1),
          modelo: "65", chaveAcesso: "SIMULACAO" + Math.random().toString(36).substring(2, 10).toUpperCase(),
          status: "simulated", motivo: "Simulação — sem transmissão SEFAZ", valorTotal: sale.totalAmount,
          ambiente: settings.ambiente,
        });
        await updateSaleFiscalDurable(saleId, { fiscalStatus: "simulated", fiscalKey: nfceData.chave_acesso, fiscalType: "NFCe" });
        return res.json({ success: true, simulado: true, key: nfceData.chave_acesso, nfce: store.normalizeFiscalDocument(nfceData) });
      }
      const existing = store.getFiscalDocumentBySale(saleId);
      if (existing && ["authorized", "cancelled", "contingency_pending"].includes(existing.status))
        return res.status(409).json({ message: `Venda já possui documento fiscal (${existing.status}).`, code: "FISCAL_ALREADY_ISSUED", nfce: store.normalizeFiscalDocument(existing) });

      const [enrichedItems, salePayments] = await Promise.all([
        storage.getSaleItemsWithNames(saleId), storage.getPayments(saleId),
      ]);
      const saleWithPayments = { ...sale, payments: salePayments };
      const contingencia = Boolean(req.body?.contingencia);
      const xJust = String(req.body?.justificativa || "Falha de comunicacao com a SEFAZ; emissao em contingencia offline.").trim();
      const serie = contingencia && settings.serieContingencia ? Number(settings.serieContingencia) : Number(settings.serieNfce || 1);
      if (contingencia && !settings.certificadoA1)
        return res.status(422).json({ message: "Contingência offline exige certificado A1 (DANFE offline é assinado).", code: "FISCAL_CERT_REQUIRED" });
      // Pré-valida tributos/NCM/CFOP/endpoint ANTES de alocar número.
      nfceMod.sefazEndpoint(settings, "autorizacao", "65");
      const draftChave = nfceMod.generateChaveAcesso(settings, 1, { serie, tpEmis: contingencia ? "9" : "1" });
      nfceMod.generateNFCeXML(saleWithPayments, enrichedItems, settings, 1, draftChave,
        { serie, tpEmis: contingencia ? "9" : "1", xJust });
      nfceMod.generateQRCode(draftChave, settings, { tpEmis: contingencia ? "9" : "1", vNFCents: sale.totalAmount, xmlSigned: "<DigestValue>draft</DigestValue>" });
      if (settings.certificadoA1) {
        const info = await nfceMod.inspectCertificateA1(settings.certificadoA1, settings.certificadoSenha);
        if (info.expirado) return res.status(422).json({ message: `Certificado A1 expirado em ${info.validoAte}.`, code: "FISCAL_CERT_EXPIRED" });
      }

      const alloc = await store.allocateFiscalNumber({
        enterpriseId: user.enterpriseId, modelo: "65", serie, settings, allowOffline: contingencia,
      });
      const nNF = alloc.numero;
      const buildSigned = async (tpEmis: string) => {
        const dhEmi = new Date();
        const chave = nfceMod.generateChaveAcesso(settings, nNF, { serie, tpEmis, dhEmi });
        const xml = nfceMod.generateNFCeXML(saleWithPayments, enrichedItems, settings, nNF, chave,
          { serie, tpEmis, dhEmi, dhCont: dhEmi, xJust });
        const xmlSigned = await nfceMod.signXML(xml, settings);
        const qrCode = nfceMod.generateQRCode(chave, settings, { tpEmis, dhEmi, vNFCents: sale.totalAmount, xmlSigned });
        return { chave, xml, xmlSigned, qrCode, dhEmi };
      };
      const recordAndRespond = async (built: any, status: string, extra: any = {}) => {
        const doc = await store.recordFiscalDocument({
          enterpriseId: user.enterpriseId, saleId, numero: nNF, serie, modelo: "65",
          chaveAcesso: built.chave, xmlEnviado: built.xml, xmlAutorizado: built.xmlSigned,
          status, valorTotal: sale.totalAmount, tpEmis: extra.tpEmis || "1",
          protocolo: extra.protocolo, recibo: extra.recibo, cStat: extra.cStat, motivo: extra.xMotivo,
          dhCont: extra.tpEmis === "9" ? nfceMod.formatDhSP(built.dhEmi) : undefined,
          xJust: extra.tpEmis === "9" ? xJust : undefined,
          allocationSource: alloc.source, qrCode: built.qrCode, ambiente: settings.ambiente,
          durable: status === "contingency_pending" ? "best-effort" : "required",
        });
        await updateSaleFiscalDurable(saleId, {
          fiscalStatus: status === "authorized" ? "authorized" : status === "contingency_pending" ? "contingency" : status === "pending_consulta" ? "pending" : status,
          fiscalKey: built.chave, fiscalXml: built.xmlSigned, fiscalType: "NFCe",
          fiscalError: status === "authorized" || status === "contingency_pending" ? null : (extra.xMotivo || null),
        } as any);
        return res.status(status === "rejected" ? 400 : status === "pending_consulta" ? 504 : 200).json({
          success: status !== "rejected" && status !== "pending_consulta", contingencia: status === "contingency_pending",
          key: built.chave, qrCode: built.qrCode, cStat: extra.cStat, xMotivo: extra.xMotivo,
          nfce: store.normalizeFiscalDocument(doc),
          saleData: { ...sale, items: enrichedItems, payments: salePayments },
        });
      };

      if (contingencia) {
        const built = await buildSigned("9");
        await store.recordFiscalEvent({ enterpriseId: user.enterpriseId, saleId, chaveAcesso: built.chave, tipo: "contingencia_offline", justificativa: xJust, status: "registered", durable: "best-effort" });
        return recordAndRespond(built, "contingency_pending", { tpEmis: "9", xMotivo: "Emitida em contingência offline; transmitir quando a SEFAZ voltar." });
      }
      const built = await buildSigned("1");
      let result: any;
      try {
        result = await nfceMod.transmitToSefaz(built.xmlSigned, settings, "65");
      } catch (err: any) {
        if (nfceMod.isSefazConnectionError(err) && settings.certificadoA1) {
          // SEFAZ fora do ar: mesmo número/série, nova chave tpEmis=9.
          const offline = await buildSigned("9");
          await store.recordFiscalEvent({ enterpriseId: user.enterpriseId, saleId, chaveAcesso: offline.chave, tipo: "contingencia_offline", justificativa: xJust, motivo: `Chave online não transmitida: ${built.chave}; erro: ${err.message}`, status: "registered", durable: "best-effort" });
          return recordAndRespond(offline, "contingency_pending", { tpEmis: "9", xMotivo: "SEFAZ inacessível; emitida em contingência offline." });
        }
        if (err?.code === "FISCAL_SEFAZ_TIMEOUT") {
          await recordAndRespond(built, "pending_consulta", { xMotivo: err.message });
          return; // resposta já enviada com status pending_consulta
        }
        throw err;
      }
      if (result.success)
        return recordAndRespond(built, result.simulado ? "simulated" : "authorized",
          { protocolo: result.protocol, recibo: result.recibo, cStat: result.cStat, xMotivo: result.xMotivo });
      await recordAndRespond(built, "rejected", { recibo: result.recibo, cStat: result.cStat, xMotivo: result.xMotivo });
      return;
    } catch (err: any) {
      if (saleInScope && !res.headersSent) {
        try { await updateSaleFiscalDurable(saleId, { fiscalStatus: "error", fiscalError: err?.message } as any); } catch {}
      }
      if (res.headersSent) return;
      return fiscalFail(res, err);
    }
  });

  // Transmite contingências pendentes (consulta antes: idempotente).
  app.get("/api/fiscal/contingencia", isAuthenticated, async (req, res) => {
    const user = fiscalAdmin(req, res); if (!user) return;
    const store = await import("./fiscal/fiscal-store");
    res.json(store.listPendingContingency(user.enterpriseId).map(store.normalizeFiscalDocument));
  });
  app.post("/api/fiscal/contingencia/transmitir", isAuthenticated, async (req, res) => {
    const user = fiscalAdmin(req, res); if (!user) return;
    try {
      const settings: any = await storage.getFiscalSettings(user.enterpriseId);
      if (!settings) return res.status(422).json({ message: "Configurações fiscais não encontradas" });
      const store = await import("./fiscal/fiscal-store");
      const nfceMod = await import("./fiscal/nfce");
      const pending = store.listPendingContingency(user.enterpriseId);
      const results: any[] = [];
      for (const doc of pending) {
        try {
          const consulta = await nfceMod.consultProtocol(settings, doc.chave_acesso, "65").catch(() => null);
          if (consulta && ["100", "150"].includes(consulta.cStat)) {
            await store.updateFiscalDocument(doc.id, { status: "authorized", protocolo: consulta.protocolo, c_stat: consulta.cStat, motivo: consulta.xMotivo });
            await updateSaleFiscalDurable(doc.sale_id, { fiscalStatus: "authorized", fiscalKey: doc.chave_acesso, fiscalType: "NFCe" } as any);
            results.push({ id: doc.id, numero: doc.numero, status: "authorized", via: "consulta", cStat: consulta.cStat });
            continue;
          }
          const result = await nfceMod.transmitToSefaz(doc.xml_autorizado, settings, "65");
          const status = result.success ? "authorized" : "rejected";
          await store.updateFiscalDocument(doc.id, { status, protocolo: result.protocol || null, recibo: result.recibo || null, c_stat: result.cStat, motivo: result.xMotivo });
          await updateSaleFiscalDurable(doc.sale_id, { fiscalStatus: status, fiscalKey: doc.chave_acesso, fiscalType: "NFCe", fiscalError: result.success ? null : result.xMotivo } as any);
          await store.recordFiscalEvent({ enterpriseId: user.enterpriseId, nfceId: doc.id, saleId: doc.sale_id, chaveAcesso: doc.chave_acesso, tipo: "contingencia_transmitida", protocolo: result.protocol, cStat: result.cStat, motivo: result.xMotivo, status: result.success ? "registered" : "rejected" });
          results.push({ id: doc.id, numero: doc.numero, status, cStat: result.cStat, xMotivo: result.xMotivo });
        } catch (err: any) {
          results.push({ id: doc.id, numero: doc.numero, status: "contingency_pending", erro: err?.message, code: err?.code });
        }
      }
      res.json({ total: pending.length, results });
    } catch (err: any) { return fiscalFail(res, err); }
  });

  // Cancelamento (evento 110111), consulta protocolo/recibo, inutilização.
  app.post("/api/fiscal/nfce/:id/cancelar", isAuthenticated, async (req, res) => {
    const user = fiscalAdmin(req, res); if (!user) return;
    try {
      const settings: any = await storage.getFiscalSettings(user.enterpriseId);
      const store = await import("./fiscal/fiscal-store");
      const nfceMod = await import("./fiscal/nfce");
      const doc = store.getFiscalDocument(Number(req.params.id));
      if (!doc || Number(doc.enterprise_id) !== Number(user.enterpriseId))
        return res.status(404).json({ message: "Documento fiscal não encontrado" });
      if (doc.status !== "authorized")
        return res.status(409).json({ message: `Só cancela documento autorizado (atual: ${doc.status}). Contingência pendente se resolve transmitindo/consultando.`, code: "FISCAL_NOT_AUTHORIZED" });
      const justificativa = String(req.body?.justificativa || "");
      const sequencia = store.nextEventSequence(doc.chave_acesso, "cancelamento");
      const result = await nfceMod.cancelNfceEvento(settings, doc.chave_acesso, doc.protocolo, justificativa, sequencia, doc.modelo || "65");
      await store.recordFiscalEvent({
        enterpriseId: user.enterpriseId, nfceId: doc.id, saleId: doc.sale_id, chaveAcesso: doc.chave_acesso,
        tipo: "cancelamento", sequencia, protocolo: result.protocolo, cStat: result.cStat,
        motivo: result.xMotivo, justificativa, xml: result.xmlEvento, xmlRetorno: result.xmlRetorno,
        status: result.success ? "registered" : "rejected",
      });
      if (!result.success)
        return res.status(400).json({ message: result.xMotivo || "SEFAZ recusou o cancelamento", cStat: result.cStat, code: "FISCAL_CANCEL_REJECTED" });
      const updated = await store.updateFiscalDocument(doc.id, { status: "cancelled", cancel_protocolo: result.protocolo, c_stat: result.cStat, motivo: result.xMotivo });
      await updateSaleFiscalDurable(doc.sale_id, { fiscalStatus: "cancelled", fiscalKey: doc.chave_acesso, fiscalType: doc.modelo === "55" ? "NFe" : "NFCe" } as any);
      res.json({ success: true, cStat: result.cStat, protocolo: result.protocolo, nfce: store.normalizeFiscalDocument(updated) });
    } catch (err: any) { return fiscalFail(res, err); }
  });
  app.get("/api/fiscal/nfce/:id/consulta", isAuthenticated, async (req, res) => {
    const user = fiscalAdmin(req, res); if (!user) return;
    try {
      const settings: any = await storage.getFiscalSettings(user.enterpriseId);
      const store = await import("./fiscal/fiscal-store");
      const nfceMod = await import("./fiscal/nfce");
      const doc = store.getFiscalDocument(Number(req.params.id));
      if (!doc || Number(doc.enterprise_id) !== Number(user.enterpriseId))
        return res.status(404).json({ message: "Documento fiscal não encontrado" });
      const consulta = await nfceMod.consultProtocol(settings, doc.chave_acesso, doc.modelo || "65");
      const mapped = ["100", "150"].includes(consulta.cStat) ? "authorized"
        : consulta.cStat === "101" ? "cancelled"
        : ["110", "301", "302"].includes(consulta.cStat) ? "denied" : null;
      let updated = doc;
      if (mapped && mapped !== doc.status) {
        updated = await store.updateFiscalDocument(doc.id, { status: mapped, protocolo: consulta.protocolo || doc.protocolo, c_stat: consulta.cStat, motivo: consulta.xMotivo });
        await updateSaleFiscalDurable(doc.sale_id, { fiscalStatus: mapped, fiscalKey: doc.chave_acesso, fiscalType: doc.modelo === "55" ? "NFe" : "NFCe" } as any);
      }
      await store.recordFiscalEvent({ enterpriseId: user.enterpriseId, nfceId: doc.id, saleId: doc.sale_id, chaveAcesso: doc.chave_acesso, tipo: "consulta_protocolo", protocolo: consulta.protocolo, cStat: consulta.cStat, motivo: consulta.xMotivo, xmlRetorno: consulta.xml, status: "registered" });
      res.json({ ...consulta, xml: undefined, nfce: store.normalizeFiscalDocument(updated) });
    } catch (err: any) { return fiscalFail(res, err); }
  });
  app.post("/api/fiscal/consulta-recibo", isAuthenticated, async (req, res) => {
    const user = fiscalAdmin(req, res); if (!user) return;
    try {
      const settings: any = await storage.getFiscalSettings(user.enterpriseId);
      const nfceMod = await import("./fiscal/nfce");
      const consulta = await nfceMod.consultReceipt(settings, String(req.body?.recibo || ""), req.body?.modelo === "55" ? "55" : "65");
      res.json({ ...consulta, xml: undefined });
    } catch (err: any) { return fiscalFail(res, err); }
  });
  app.post("/api/fiscal/inutilizar", isAuthenticated, async (req, res) => {
    const user = fiscalAdmin(req, res); if (!user) return;
    try {
      const settings: any = await storage.getFiscalSettings(user.enterpriseId);
      if (!settings) return res.status(422).json({ message: "Configurações fiscais não encontradas" });
      const store = await import("./fiscal/fiscal-store");
      const nfceMod = await import("./fiscal/nfce");
      const modelo = req.body?.modelo === "55" ? "55" : "65";
      const serie = Number(req.body?.serie ?? (modelo === "55" ? settings.serieNfe : settings.serieNfce) ?? 1);
      const numeroInicial = Number(req.body?.numeroInicial);
      const numeroFinal = Number(req.body?.numeroFinal ?? numeroInicial);
      const inUse = store.authorizedInRange(user.enterpriseId, modelo, serie, numeroInicial, numeroFinal);
      if (inUse.length)
        return res.status(409).json({ message: "Faixa contém documento autorizado/pendente — não pode inutilizar.", code: "FISCAL_RANGE_IN_USE", documentos: inUse });
      const result = await nfceMod.inutilizeRange(settings, {
        modelo, serie, numeroInicial, numeroFinal,
        justificativa: String(req.body?.justificativa || ""), ano: req.body?.ano ? Number(req.body.ano) : undefined,
      });
      await store.recordFiscalEvent({
        enterpriseId: user.enterpriseId, tipo: "inutilizacao", protocolo: result.protocolo,
        cStat: result.cStat, motivo: `${modelo} série ${serie} ${numeroInicial}-${numeroFinal}: ${result.xMotivo}`,
        justificativa: String(req.body?.justificativa || ""), xml: result.xmlInutilizacao, xmlRetorno: result.xmlRetorno,
        status: result.success ? "registered" : "rejected",
      });
      if (!result.success)
        return res.status(400).json({ message: result.xMotivo || "SEFAZ recusou a inutilização (algumas UFs desativaram o serviço — confira a vigência na UF).", cStat: result.cStat, code: "FISCAL_INUTILIZATION_REJECTED" });
      res.status(201).json({ success: true, cStat: result.cStat, protocolo: result.protocolo, modelo, serie, numeroInicial, numeroFinal });
    } catch (err: any) { return fiscalFail(res, err); }
  });

  // NF-e modelo 55 — desenho mínimo real (sem DANFE/transporte/CC-e: lacuna
  // documentada). Endpoint fora de SP exige taxConfig.nfeEndpoints.
  app.post("/api/fiscal/nfe/emitir/:saleId", isAuthenticated, async (req, res) => {
    const user = fiscalAdmin(req, res); if (!user) return;
    const saleId = Number(req.params.saleId);
    try {
      const sale = await storage.getSale(saleId);
      if (!sale || Number((sale as any).enterpriseId) !== Number(user.enterpriseId))
        return res.status(404).json({ message: "Venda não encontrada" });
      const settings: any = await storage.getFiscalSettings(user.enterpriseId);
      if (!settings) return res.status(422).json({ message: "Configurações fiscais não encontradas" });
      const store = await import("./fiscal/fiscal-store");
      const nfceMod = await import("./fiscal/nfce");
      const existing = store.getFiscalDocumentBySale(saleId);
      if (existing && existing.modelo === "55" && ["authorized", "cancelled"].includes(existing.status))
        return res.status(409).json({ message: "Venda já possui NF-e 55.", code: "FISCAL_ALREADY_ISSUED", nfce: store.normalizeFiscalDocument(existing) });
      const [enrichedItems, salePayments] = await Promise.all([storage.getSaleItemsWithNames(saleId), storage.getPayments(saleId)]);
      const saleWithPayments = { ...sale, payments: salePayments };
      const serie = Number(settings.serieNfe || 1);
      nfceMod.sefazEndpoint(settings, "autorizacao", "55"); // antes de alocar número
      nfceMod.generateNFe55XML(saleWithPayments, enrichedItems, settings, 1,
        nfceMod.generateChaveAcesso(settings, 1, { modelo: "55", serie }), { serie });
      const alloc = await store.allocateFiscalNumber({ enterpriseId: user.enterpriseId, modelo: "55", serie, settings });
      const chave = nfceMod.generateChaveAcesso(settings, alloc.numero, { modelo: "55", serie });
      const xml = nfceMod.generateNFe55XML(saleWithPayments, enrichedItems, settings, alloc.numero, chave, { serie });
      const xmlSigned = await nfceMod.signXML(xml, settings);
      const result = await nfceMod.transmitToSefaz(xmlSigned, settings, "55");
      const status = result.success ? (result.simulado ? "simulated" : "authorized") : "rejected";
      const doc = await store.recordFiscalDocument({
        enterpriseId: user.enterpriseId, saleId, numero: alloc.numero, serie, modelo: "55",
        chaveAcesso: chave, xmlEnviado: xml, xmlAutorizado: xmlSigned, protocolo: result.protocol,
        recibo: result.recibo, status, cStat: result.cStat, motivo: result.xMotivo,
        valorTotal: sale.totalAmount, allocationSource: alloc.source, ambiente: settings.ambiente,
      });
      await updateSaleFiscalDurable(saleId, { fiscalStatus: status, fiscalKey: chave, fiscalXml: xmlSigned, fiscalType: "NFe", fiscalError: result.success ? null : result.xMotivo } as any);
      res.status(result.success ? 200 : 400).json({ success: result.success, key: chave, cStat: result.cStat, xMotivo: result.xMotivo, nfce: store.normalizeFiscalDocument(doc) });
    } catch (err: any) { return fiscalFail(res, err); }
  });


  // Services Routes
  app.get(api.services.list.path, async (req, res) => {
    const services = await storage.getServices();
    res.json(services);
  });

  app.post(api.services.create.path, isAuthenticated, async (req, res) => {
    try {
      const input = api.services.create.input.parse(req.body);
      const service = await storage.createService(input);
      res.status(201).json(service);
    } catch (err) {
      if (err instanceof z.ZodError) {
        res.status(400).json({ message: err.issues[0].message });
      } else {
        res.status(500).json({ message: "Internal server error" });
      }
    }
  });

  app.put(api.services.update.path, isAuthenticated, async (req, res) => {
    try {
      const input = api.services.update.input.parse(req.body);
      const service = await storage.updateService(Number(req.params.id), input);
      res.json(service);
    } catch (err) {
      res.status(500).json({ message: "Update failed" });
    }
  });

  app.delete(api.services.delete.path, isAuthenticated, async (req, res) => {
    await storage.deleteService(Number(req.params.id));
    res.status(204).send();
  });

  // Queue Routes
  app.get(api.queue.state.path, async (req, res) => {
    const state = await storage.getQueueState();
    res.json(state);
  });

  app.post(api.queue.next.path, isAuthenticated, async (req, res) => {
    const state = await storage.getQueueState();
    const newState = await storage.updateQueueState({ servingNumber: state.servingNumber + 1 });
    res.json(newState);
  });

  app.post(api.queue.prev.path, isAuthenticated, async (req, res) => {
    const state = await storage.getQueueState();
    const newNum = Math.max(0, state.servingNumber - 1);
    const newState = await storage.updateQueueState({ servingNumber: newNum });
    res.json(newState);
  });

  app.post(api.queue.reset.path, isAuthenticated, async (req, res) => {
    const input = api.queue.reset.input.parse(req.body);
    const newState = await storage.updateQueueState({ servingNumber: input.startFrom, currentNumber: input.startFrom });
    res.json(newState);
  });

  app.post(api.queue.set.path, isAuthenticated, async (req, res) => {
    const input = api.queue.set.input.parse(req.body);
    const newState = await storage.updateQueueState({ servingNumber: input.number });
    res.json(newState);
  });

  app.post(api.queue.createTicket.path, async (req, res) => {
    const input = api.queue.createTicket.input.parse(req.body);
    const state = await storage.getQueueState();
    
    // Find next available ticket number that isn't currently active (pending or serving)
    let nextNum = state.currentNumber + 1;
    let isUnique = false;
    while (!isUnique) {
      const existing = await db.select().from(tickets).where(and(
        eq(tickets.ticketNumber, nextNum),
        or(eq(tickets.status, "pending"), eq(tickets.status, "serving"))
      )).limit(1);
      
      if (existing.length === 0) {
        isUnique = true;
      } else {
        nextNum++;
      }
    }

    await storage.updateQueueState({ currentNumber: nextNum });
    const ticket = await storage.createTicket({
      ticketNumber: nextNum,
      serviceId: input.serviceId,
      status: "pending"
    });
    res.status(201).json(ticket);
  });

  // Digital Menu Routes
  app.get("/api/categories", async (req, res) => {
    const categoriesList = await storage.getCategories();
    res.json(categoriesList);
  });

  // Inventory API (legado) — quantity na API: kg decimal ou unidades;
  // no banco: unidade-base inteira (gramas/un). Mutação só responde após
  // commit durável no Neon (fail-closed, igual caixa).
  app.post("/api/inventory", isAuthenticated, async (req, res) => {
    try {
      const user = req.user as any;
      const body: any = pickFields(req.body, INVENTORY_FIELDS);
      if (req.body.id !== undefined) body.id = Number(req.body.id);
      const existing = body.id ? await storage.getInventoryItem(body.id) : undefined;
      if (existing && !inEnterpriseScope(existing, enterpriseScope(user)))
        return res.status(404).json({ message: "Item de inventário não encontrado" });
      const unit = body.unit || existing?.unit || "Unidade";
      body.unit = unit;
      if (req.body.quantity !== undefined) body.quantity = toBaseQuantity(req.body.quantity, unit, true);
      if (req.body.minStock !== undefined) body.minStock = toBaseQuantity(req.body.minStock, unit, true);
      if (req.body.expiryDate) body.expiryDate = new Date(req.body.expiryDate);
      if (typeof req.body.costPrice === 'string') body.costPrice = Math.round(Number(req.body.costPrice.replace(',', '.')) * 100);
      else if (req.body.costPrice !== undefined) body.costPrice = Math.round(Number(req.body.costPrice));
      if (typeof req.body.salePrice === 'string') body.salePrice = Math.round(Number(req.body.salePrice.replace(',', '.')) * 100);
      else if (req.body.salePrice !== undefined) body.salePrice = req.body.salePrice === null ? null : Math.round(Number(req.body.salePrice));
      // Empresa vem da sessão (cliente nunca escolhe); ajuste de quantidade
      // exige motivo e grava log (storage valida __adjustReason).
      body.enterpriseId = (existing as any)?.enterpriseId ?? (Number(user.enterpriseId || 0) || null);
      body.__actorUserId = user.id;
      body.__adjustReason = req.body.adjustReason || req.body.reason;
      await assertDurableWritable();
      const item = await storage.upsertInventory(body, user.id);
      queueDurableRow("inventory", item.id);
      queueLatestStockLog("inventory_logs", "inventory_id=?", [item.id]);
      await confirmStockDurable("inventory-upsert");
      res.json(presentInventory(item));
    } catch (err: any) {
      console.error("Erro no upsert de inventário:", err);
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.issues[0].message });
      res.status(stockErrStatus(err)).json({ message: err.message || "Erro ao atualizar estoque", code: err.code });
    }
  });

  app.get("/api/inventory", isAuthenticated, async (req, res) => {
    const scope = enterpriseScope(req.user as any);
    const items = (await storage.getInventory()).filter((i: any) => inEnterpriseScope(i, scope));
    res.json(items.map((item: any) => presentInventory({
      ...item, imageUrl: item.imageUrl || item.image_url || null,
    })));
  });

  app.get("/api/inventory/barcode/:barcode", isAuthenticated, async (req, res) => {
    try {
      const item = await storage.getInventoryItemByBarcode(req.params.barcode);
      if (!item || !inEnterpriseScope(item, enterpriseScope(req.user as any))) return res.status(404).json({ message: "Produto não encontrado" });
      res.json(presentInventory(item));
    } catch (err) {
      res.status(500).json({ message: "Erro ao buscar produto" });
    }
  });

  app.delete("/api/inventory/:id", isAuthenticated, async (req, res) => {
    try {
      const user = req.user as any; const id = Number(req.params.id);
      const existing = await storage.getInventoryItem(id);
      if (!existing || !inEnterpriseScope(existing, enterpriseScope(user))) return res.status(404).json({ message: "Item não encontrado" });
      await assertDurableWritable();
      await storage.deleteInventoryItem(id, user.id);
      queueDurableRow("inventory", id); // tombstone no merge
      queueLatestStockLog("inventory_logs", "inventory_id=?", [id]);
      await confirmStockDurable("inventory-delete");
      res.status(204).send();
    } catch (err: any) {
      console.error("Erro ao deletar item do estoque:", err);
      res.status(stockErrStatus(err)).json({ message: err.message || "Erro ao deletar item do estoque", code: err.code });
    }
  });

  app.post("/api/inventory/:id/restock", isAuthenticated, async (req, res) => {
    try {
      const user = req.user as any; const id = Number(req.params.id);
      const existing = await storage.getInventoryItem(id);
      if (!existing || !inEnterpriseScope(existing, enterpriseScope(user))) return res.status(404).json({ message: "Item de inventário não encontrado" });
      const { quantity, unit, itemsPerUnit, costPrice, expiryDate, reason } = req.body;
      const restockData = {
        quantity: toBaseQuantity(quantity, existing.unit),
        unit: unit || undefined,
        itemsPerUnit: itemsPerUnit ? parseInt(itemsPerUnit) : undefined,
        costPrice: costPrice ? Math.round(Number(String(costPrice).replace(',', '.')) * 100) : undefined,
        expiryDate: expiryDate ? new Date(expiryDate) : undefined,
        reason,
      };
      await assertDurableWritable();
      const item = await storage.restockInventory(id, { ...restockData, enterpriseId: enterpriseScope(user), __actorUserId: user.id, reason }, user.id);
      queueDurableRow("inventory", id);
      queueDurableRows("inventory_restocks", "id=(SELECT MAX(id) FROM inventory_restocks WHERE inventory_id=?)", [id]);
      queueLatestStockLog("inventory_logs", "inventory_id=?", [id]);
      await confirmStockDurable("inventory-restock");
      res.json(presentInventory(item));
    } catch (err: any) {
      console.error("Erro na reposição de estoque:", err);
      res.status(stockErrStatus(err)).json({ message: err.message || "Erro ao fazer reposição de estoque", code: err.code });
    }
  });

  app.get("/api/inventory/:id/restocks", isAuthenticated, async (req, res) => {
    try {
      const id = Number(req.params.id);
      const existing = await storage.getInventoryItem(id);
      if (!existing || !inEnterpriseScope(existing, enterpriseScope(req.user as any))) return res.status(404).json({ message: "Item não encontrado" });
      const restocks = await storage.getInventoryRestocks(id);
      res.json(restocks.map((r: any) => ({ ...r, quantity: fromBaseQuantity(r.quantity, existing.unit) })));
    } catch (err: any) {
      res.status(500).json({ message: err.message || "Erro ao buscar reposições" });
    }
  });

  app.get("/api/inventory/:id/logs", isAuthenticated, async (req, res) => {
    try {
      const id = Number(req.params.id);
      const item: any = await storage.getInventoryItem(id);
      if (!item || !inEnterpriseScope(item, enterpriseScope(req.user as any))) return res.status(404).json({ message: "Item de inventário não encontrado" });
      const logs = await storage.getInventoryLogs(id);
      res.json(logs.map((l: any) => presentStockLog(l, item.unit)));
    } catch (err: any) {
      res.status(500).json({ message: err.message || "Erro ao buscar histórico de movimentação" });
    }
  });

  app.get("/api/inventory-restocks", isAuthenticated, async (req, res) => {
    try {
      const restocks = await storage.getAllInventoryRestocks(enterpriseScope(req.user as any));
      res.json(restocks);
    } catch (err: any) {
      res.status(500).json({ message: err.message || "Erro ao buscar reposições" });
    }
  });

  // ─── Produto → Lotes API ────────────────────────────────────────────────────

  app.get("/api/products", isAuthenticated, async (req, res) => {
    try {
      const { q } = req.query;
      const scope = enterpriseScope(req.user as any);
      const items = (q
        ? await storage.searchProducts(q as string)
        : await storage.getProducts()).filter((i: any) => inEnterpriseScope(i, scope));
      // Estoque legado (inventory/menu) é dado real da plataforma: se a
      // tabela products está vazia mas o legado tem itens, a tela de Estoque
      // reflete o legado em vez de mostrar 0 produtos com o banco cheio.
      if (!q && items.length === 0) {
        const legacy = (await storage.getInventory()).filter((i: any) => inEnterpriseScope(i, scope));
        if (legacy.length > 0) {
          return res.json(legacy.map((i: any) => presentProduct({
            id: i.id, name: i.customName || i.name || ("Item #" + i.id),
            brand: null, category: i.category ?? null, flavor: null,
            unit: i.unit || "Unidade", weight: null, description: null,
            imageUrl: i.imageUrl || i.image_url || null,
            minStock: i.minStock ?? 5, salePrice: i.salePrice ?? null,
            salePriceUnit: "unit", packageQuantity: 1, emLiquidacao: false,
            ncm: null, cfop: null, codigoBalanca: i.codigoBalanca ?? null,
            codigoProduto: null, totalQuantity: i.quantity ?? 0,
            availableQuantity: isStockExpired(i.expiryDate) ? 0 : (i.quantity ?? 0),
            expiredQuantity: isStockExpired(i.expiryDate) ? (i.quantity ?? 0) : 0,
            nearestExpiry: i.expiryDate ?? null, batchSkus: i.barcode ? [i.barcode] : [],
            _source: "legacy-inventory",
          })));
        }
      }
      res.json(items.map(presentProduct));
    } catch (err: any) {
      res.status(500).json({ message: err.message || "Erro ao listar produtos" });
    }
  });

  // Produtos+lotes achatados para o caixa — cada lote vira um item vendável.
  // Lote vencido NÃO entra no PDV (bloqueado); vence hoje entra (FEFO).
  app.get("/api/products/cashier-items", isAuthenticated, async (req, res) => {
    try {
      const scope = enterpriseScope(req.user as any);
      const prods = (await storage.getProducts()).filter((i: any) => inEnterpriseScope(i, scope));
      const result: any[] = [];
      for (const prod of prods) {
        const batchList = await storage.getProductBatches(prod.id);
        for (const batch of batchList) {
          if (batch.quantity <= 0 || isStockExpired(batch.expiryDate)) continue; // vencido invendável, fora do PDV
          if (!inEnterpriseScope(batch, scope)) continue;
          const variantLabel = batch.variantName || batch.batchNumber || null;
          const name = variantLabel ? `${prod.name} – ${variantLabel}` : prod.name;
          result.push({
            id: 500000 + batch.id,
            _source: "product-batch",
            _productId: prod.id,
            _batchId: batch.id,
            name,
            // Preço exibido = por kg/unidade, igual ao checkout (P2 PR #70):
            // pacote divide pelo conteúdo em qualquer unidade, com a mesma
            // origem (lote ou produto) que o checkout usa.
            price: (() => {
              const raw = batch.salePrice ?? prod.salePrice ?? 0;
              const priceUnit = String(batch.salePrice != null
                ? (batch.salePriceUnit || "unit") : (prod.salePriceUnit || "unit")).toLowerCase();
              const pkgQty = Number(batch.packageQuantity ?? prod.packageQuantity ?? 1);
              return priceUnit === "package" && pkgQty > 0 ? Math.round(raw / pkgQty) : raw;
            })(),
            packagePrice: batch.salePrice ?? prod.salePrice ?? 0,
            priceUnit: batch.salePriceUnit ?? prod.salePriceUnit ?? "unit",
            packageQuantity: batch.packageQuantity ?? prod.packageQuantity ?? 1,
            barcode: batch.barcode ?? null,
            sku: batch.sku ?? null,
            codigoProduto: (prod as any).codigoProduto ?? null,
            codigoBalanca: prod.codigoBalanca ?? null,
            imageUrl: prod.imageUrl ?? null,
            isAvailable: true,
            unitType: prod.unit === "kg" ? "kg" : "unit",
            unit: prod.unit,
            quantity: fromBaseQuantity(batch.quantity, prod.unit),
            quantityBase: batch.quantity,
            expiryDate: batch.expiryDate ?? null,
          });
        }
      }
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ message: err.message || "Erro ao montar itens do caixa" });
    }
  });

  app.get("/api/products/barcode/:barcode", isAuthenticated, async (req, res) => {
    try {
      const product = await storage.findProductByBarcode(req.params.barcode);
      if (!product || !inEnterpriseScope(product, enterpriseScope(req.user as any)) ||
          ((product as any).matchedBatch && !inEnterpriseScope((product as any).matchedBatch, enterpriseScope(req.user as any))))
        return res.status(404).json({ message: "Produto não encontrado" });
      res.json(presentProduct(product));
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  });

  app.get("/api/products/sku/:sku", isAuthenticated, async (req, res) => {
    try {
      const product = await storage.findProductByVariantSku(req.params.sku);
      if (!product || !inEnterpriseScope(product, enterpriseScope(req.user as any)) ||
          ((product as any).matchedBatch && !inEnterpriseScope((product as any).matchedBatch, enterpriseScope(req.user as any))))
        return res.status(404).json({ message: "Variante não encontrada pelo SKU informado" });
      res.json(presentProduct(product));
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  });

  app.get("/api/products/snapshot", isAuthenticated, async (req, res) => {
    try {
      const user = req.user as any;
      if (!hasAdminRole(user)) return res.status(403).json({ message: "Acesso restrito a administradores" });
      const snapshot = await storage.getLatestStockSnapshot(enterpriseScope(user));
      res.json(snapshot);
    } catch (err: any) {
      res.status(500).json({ message: err.message || "Erro ao buscar snapshot" });
    }
  });

  app.get("/api/products/:id", isAuthenticated, async (req, res) => {
    try {
      const p = await storage.getProduct(Number(req.params.id));
      if (!p || !inEnterpriseScope(p, enterpriseScope(req.user as any))) return res.status(404).json({ message: "Produto não encontrado" });
      res.json(presentProduct(p));
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  });

  app.post("/api/products/swap-codigo", isAuthenticated, async (req, res) => {
    try {
      const user = req.user as any;
      if (!hasAdminRole(user)) return res.status(403).json({ message: "Acesso restrito a administradores" });
      const { password, displacedProductId, displacedNewCode } = req.body;
      if (!password) return res.status(400).json({ message: "Senha obrigatória" });
      const dbUser = await storage.getUserByUsername(user.username);
      if (!dbUser) return res.status(401).json({ message: "Usuário não encontrado" });
      const valid = await comparePassword(dbUser.password, password);
      if (!valid) return res.status(401).json({ message: "Senha incorreta" });
      const displaced: any = await storage.getProduct(Number(displacedProductId));
      if (!displaced || !inEnterpriseScope(displaced, enterpriseScope(user))) return res.status(404).json({ message: "Produto não encontrado" });
      await assertDurableWritable();
      // Update displaced product's code
      await storage.updateProduct(Number(displacedProductId), {
        codigoProduto: displacedNewCode || null,
      });
      queueDurableRow("products", Number(displacedProductId));
      await confirmStockDurable("product-swap-codigo");
      res.json({ ok: true });
    } catch (err: any) {
      res.status(stockErrStatus(err)).json({ message: err.message || "Erro ao trocar código", code: err.code });
    }
  });

  app.post("/api/products/check-duplicate", isAuthenticated, async (req, res) => {
    try {
      const dup = await storage.findDuplicateProduct(req.body);
      res.json(dup && inEnterpriseScope(dup, enterpriseScope(req.user as any)) ? presentProduct(dup) : null);
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  });

  app.post("/api/products", isAuthenticated, async (req, res) => {
    try {
      const { salePrice, minStock, packageQuantity } = req.body;
      const unit = req.body.unit || "Unidade";
      const data = insertProductSchema.parse({
        ...pickFields(req.body, PRODUCT_FIELDS),
        unit,
        salePrice: moneyCentsOrNull(salePrice),
        packageQuantity: packageQuantity !== undefined && packageQuantity !== "" ? Number(packageQuantity) : 1,
        minStock: minStock !== undefined && minStock !== "" ? toBaseQuantity(minStock, unit, true) : toBaseQuantity(5, unit, true),
      });
      if (!(Number(data.packageQuantity) > 0)) return res.status(400).json({ message: "Conteúdo da embalagem deve ser maior que zero" });
      await assertDurableWritable();
      const p = await storage.createProduct({ ...data, enterpriseId: Number((req.user as any)?.enterpriseId || 0) || null } as any);
      queueDurableRow("products", p.id);
      await confirmStockDurable("product-create");
      res.status(201).json(presentProduct(p));
    } catch (err: any) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.issues[0]?.message || "Dados do produto inválidos" });
      res.status(stockErrStatus(err)).json({ message: err.message || "Erro ao criar produto", code: err.code });
    }
  });

  app.put("/api/products/:id", isAuthenticated, async (req, res) => {
    try {
      const id = Number(req.params.id);
      const existing = await storage.getProduct(id);
      if (!existing) return res.status(404).json({ message: "Produto não encontrado" });
      const { salePrice, minStock, emLiquidacao, packageQuantity } = req.body;
      const unit = req.body.unit ?? existing.unit;
      const data: any = {
        ...pickFields(req.body, PRODUCT_FIELDS),
        salePrice: salePrice !== undefined ? moneyCentsOrNull(salePrice) : undefined,
        packageQuantity: packageQuantity !== undefined && packageQuantity !== "" ? Number(packageQuantity) : undefined,
        minStock: minStock !== undefined && minStock !== "" ? toBaseQuantity(minStock, unit, true) : undefined,
        ...(emLiquidacao !== undefined && { emLiquidacao: Boolean(emLiquidacao) }),
      };
      if (!inEnterpriseScope(existing, enterpriseScope(req.user as any))) return res.status(404).json({ message: "Produto não encontrado" });
      delete (data as any).enterpriseId; delete (data as any).id;
      // Troca de unidade (P2 PR #70): quantity/min_stock estão na base da
      // unidade antiga (gramas p/ kg) — trocar kg<->unidade com estoque
      // reinterpretava o saldo 1000×. Com saldo em lote: 409. Sem saldo:
      // rebase do minStock (base antiga -> valor -> base nova).
      if (req.body.unit !== undefined &&
          String(unit).trim().toLowerCase() !== String(existing.unit || "").trim().toLowerCase()) {
        const stockBase = Number(localRows(
          "SELECT COALESCE(SUM(quantity),0) q FROM batches WHERE product_id=?", [id])[0]?.q || 0);
        if (stockBase !== 0)
          return res.status(409).json({
            message: "Não é possível trocar a unidade com estoque em lote; zere o estoque antes.",
            code: "UNIT_CHANGE_WITH_STOCK",
          });
        if (data.minStock === undefined)
          data.minStock = toBaseQuantity(
            fromBaseQuantity(existing.minStock ?? 0, existing.unit), unit, true);
      }
      if (data.packageQuantity !== undefined && !(data.packageQuantity > 0))
        return res.status(400).json({ message: "Conteúdo da embalagem deve ser maior que zero" });
      await assertDurableWritable();
      const p = await storage.updateProduct(id, data);
      queueDurableRow("products", id);
      await confirmStockDurable("product-update");
      res.json(presentProduct(p));
    } catch (err: any) {
      res.status(stockErrStatus(err)).json({ message: err.message || "Erro ao atualizar produto", code: err.code });
    }
  });

  app.delete("/api/products", isAuthenticated, async (req, res) => {
    try {
      const user = req.user as any;
      if (!hasAdminRole(user)) return res.status(403).json({ message: "Acesso restrito a administradores" });
      const { password } = req.body;
      if (!password) return res.status(400).json({ message: "Senha obrigatória" });
      const dbUser = await storage.getUserByUsername(user.username);
      if (!dbUser) return res.status(401).json({ message: "Usuário não encontrado" });
      const valid = await comparePassword(dbUser.password, password);
      if (!valid) return res.status(401).json({ message: "Senha incorreta" });
      await assertDurableWritable();
      const cleared: any = await storage.clearAllProducts(user.username, enterpriseScope(user), user.id);
      for (const id of cleared?.productIds ?? []) queueDurableRow("products", id);
      for (const id of cleared?.batchIds ?? []) {
        queueDurableRow("batches", id);
        queueLatestStockLog("batch_logs", "batch_id=?", [id]);
      }
      if (cleared?.snapshotId) queueDurableRow("stock_snapshots", cleared.snapshotId);
      await confirmStockDurable("stock-clear-all");
      res.status(204).send();
    } catch (err: any) {
      res.status(stockErrStatus(err)).json({ message: err.message || "Erro ao limpar estoque", code: err.code });
    }
  });

  app.post("/api/products/restore", isAuthenticated, async (req, res) => {
    try {
      const user = req.user as any;
      if (!hasAdminRole(user)) return res.status(403).json({ message: "Acesso restrito a administradores" });
      const { password } = req.body;
      if (!password) return res.status(400).json({ message: "Senha obrigatória" });
      const dbUser = await storage.getUserByUsername(user.username);
      if (!dbUser) return res.status(401).json({ message: "Usuário não encontrado" });
      const valid = await comparePassword(dbUser.password, password);
      if (!valid) return res.status(401).json({ message: "Senha incorreta" });
      await assertDurableWritable();
      const result: any = await storage.restoreStockSnapshot(enterpriseScope(user), user.id);
      for (const id of [...(result?.productIds ?? []), ...(result?.deletedProductIds ?? [])]) queueDurableRow("products", id);
      for (const id of [...(result?.batchIds ?? []), ...(result?.deletedBatchIds ?? [])]) {
        queueDurableRow("batches", id);
        queueLatestStockLog("batch_logs", "batch_id=?", [id]);
      }
      await confirmStockDurable("stock-restore-snapshot");
      res.json({ productsRestored: result?.productsRestored ?? result });
    } catch (err: any) {
      res.status(stockErrStatus(err)).json({ message: err.message || "Erro ao restaurar estoque", code: err.code });
    }
  });

  app.post("/api/products/zero-quantities", isAuthenticated, async (req, res) => {
    try {
      const user = req.user as any;
      if (!hasAdminRole(user)) return res.status(403).json({ message: "Acesso restrito a administradores" });
      const { password } = req.body;
      if (!password) return res.status(400).json({ message: "Senha obrigatória" });
      const dbUser = await storage.getUserByUsername(user.username);
      if (!dbUser) return res.status(401).json({ message: "Usuário não encontrado" });
      const valid = await comparePassword(dbUser.password, password);
      if (!valid) return res.status(401).json({ message: "Senha incorreta" });
      await assertDurableWritable();
      const result: any = await storage.zeroAllBatchQuantities(user.username, enterpriseScope(user), user.id);
      for (const id of result?.batchIds ?? []) {
        queueDurableRow("batches", id);
        queueLatestStockLog("batch_logs", "batch_id=?", [id]);
      }
      await confirmStockDurable("stock-zero-quantities");
      res.json({ batchesZeroed: typeof result === "number" ? result : result?.count });
    } catch (err: any) {
      res.status(stockErrStatus(err)).json({ message: err.message || "Erro ao zerar quantidades", code: err.code });
    }
  });

  app.delete("/api/products/:id", isAuthenticated, async (req, res) => {
    try {
      const user = req.user as any; const id = Number(req.params.id);
      const existing: any = await storage.getProduct(id);
      if (!existing || !inEnterpriseScope(existing, enterpriseScope(user))) return res.status(404).json({ message: "Produto não encontrado" });
      await assertDurableWritable();
      const { batchIds }: any = (await storage.deleteProduct(id, user.id)) ?? {};
      queueDurableRow("products", id);
      for (const batchId of batchIds ?? []) {
        queueDurableRow("batches", batchId);
        queueLatestStockLog("batch_logs", "batch_id=?", [batchId]);
      }
      await confirmStockDurable("product-delete");
      res.status(204).send();
    } catch (err: any) {
      res.status(stockErrStatus(err)).json({ message: err.message || "Erro ao excluir produto", code: err.code });
    }
  });

  // Batches (variantes/lotes)
  app.get("/api/products/:id/batches", isAuthenticated, async (req, res) => {
    try {
      const product: any = await storage.getProduct(Number(req.params.id));
      if (!product || !inEnterpriseScope(product, enterpriseScope(req.user as any))) return res.status(404).json({ message: "Produto não encontrado" });
      const b = (await storage.getProductBatches(Number(req.params.id)))
        .filter((batch: any) => inEnterpriseScope(batch, enterpriseScope(req.user as any)));
      res.json(b.map((batch: any) => presentBatch(batch, product.unit)));
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  });

  app.post("/api/products/:id/batches", isAuthenticated, async (req, res) => {
    try {
      const user = req.user as any;
      const productId = Number(req.params.id);
      if (!Number.isInteger(productId) || productId <= 0) return res.status(400).json({ message: "Produto inválido" });
      const product: any = await storage.getProduct(productId);
      if (!product || !inEnterpriseScope(product, enterpriseScope(user))) return res.status(404).json({ message: "Produto não encontrado" });
      const { quantity, costPrice, salePrice, packageQuantity, expiryDate, manufactureDate, entryDate, enterpriseId: _ent, id: _bid, productId: _pid, ...rest } = req.body;
      const payload = insertBatchSchema.parse({
        productId,
        ...pickFields(req.body, BATCH_FIELDS),
        packageQuantity: packageQuantity !== undefined && packageQuantity !== "" ? Number(packageQuantity) : 1,
        quantity: toBaseQuantity(quantity, product.unit),
        costPrice: moneyCentsOrNull(costPrice) ?? 0,
        salePrice: moneyCentsOrNull(salePrice),
        expiryDate: expiryDate && !Number.isNaN(Date.parse(expiryDate)) ? new Date(expiryDate) : null,
        manufactureDate: manufactureDate && !Number.isNaN(Date.parse(manufactureDate)) ? new Date(manufactureDate) : null,
        entryDate: entryDate && !Number.isNaN(Date.parse(entryDate)) ? new Date(entryDate) : new Date(),
      });
      if (!(Number(payload.packageQuantity) > 0)) return res.status(400).json({ message: "Conteúdo da embalagem deve ser maior que zero" });
      await assertDurableWritable();
      const b = await storage.createBatch({ ...payload, enterpriseId: product.enterpriseId ?? (Number(user.enterpriseId || 0) || null), userId: user.id } as any);
      queueDurableRow("batches", b.id);
      queueLatestStockLog("batch_logs", "batch_id=?", [b.id]);
      await confirmStockDurable("batch-create");
      res.status(201).json(presentBatch(b, product.unit));
    } catch (err: any) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.issues[0]?.message || "Dados do lote inválidos" });
      res.status(stockErrStatus(err)).json({ message: err.message || "Erro ao criar lote", code: err.code });
    }
  });

  app.put("/api/batches/:id", isAuthenticated, async (req, res) => {
    try {
      const user = req.user as any; const id = Number(req.params.id);
      const [existing] = await db.select().from(batches).where(eq(batches.id, id));
      if (!existing) return res.status(404).json({ message: "Lote não encontrado" });
      const product = await storage.getProduct(existing.productId);
      const { quantity, costPrice, salePrice, packageQuantity, expiryDate, manufactureDate, entryDate } = req.body;
      const data: any = { ...pickFields(req.body, BATCH_FIELDS) };
      if (packageQuantity !== undefined && packageQuantity !== "") data.packageQuantity = Number(packageQuantity);
      if (data.packageQuantity !== undefined && !(data.packageQuantity > 0))
        return res.status(400).json({ message: "Conteúdo da embalagem deve ser maior que zero" });
      if (quantity !== undefined) data.quantity = toBaseQuantity(quantity, product?.unit, true);
      if (costPrice !== undefined) data.costPrice = moneyCentsOrNull(costPrice) ?? 0;
      if (salePrice !== undefined) data.salePrice = moneyCentsOrNull(salePrice);
      const parseBatchDate = (v: any) => { if (v === undefined || v === null || v === "") return undefined; const d = new Date(v); if (Number.isNaN(d.getTime())) throw Object.assign(new Error("Data do lote inválida"), { status: 400 }); return d; };
      if (expiryDate !== undefined) data.expiryDate = parseBatchDate(expiryDate) ?? null;
      if (manufactureDate !== undefined) data.manufactureDate = parseBatchDate(manufactureDate) ?? null;
      const parsedEntry = parseBatchDate(entryDate); if (parsedEntry) data.entryDate = parsedEntry;
      if (!inEnterpriseScope(existing, enterpriseScope(user))) return res.status(404).json({ message: "Lote não encontrado" });
      await assertDurableWritable();
      const b = await storage.updateBatch(id, { ...data, __actorUserId: user.id, __adjustReason: req.body?.adjustReason || req.body?.reason, __enterpriseScope: enterpriseScope(user) } as any, user.id);
      queueDurableRow("batches", id);
      queueLatestStockLog("batch_logs", "batch_id=?", [id]);
      await confirmStockDurable("batch-update");
      res.json(presentBatch(b, product?.unit));
    } catch (err: any) {
      res.status(stockErrStatus(err)).json({ message: err.message || "Erro ao atualizar lote", code: err.code });
    }
  });

  app.delete("/api/batches/:id", isAuthenticated, async (req, res) => {
    try {
      const user = req.user as any; const batchId = Number(req.params.id);
      const ownerRows = localRows("SELECT enterprise_id FROM batches WHERE id=? LIMIT 1", [batchId])[0];
      if (!ownerRows || !inEnterpriseScope(ownerRows, enterpriseScope(user))) return res.status(404).json({ message: "Lote não encontrado" });
      await assertDurableWritable();
      await storage.deleteBatch(batchId, user.id);
      queueDurableRow("batches", batchId);
      queueLatestStockLog("batch_logs", "batch_id=?", [batchId]);
      await confirmStockDurable("batch-delete");
      res.status(204).send();
    } catch (err: any) {
      res.status(stockErrStatus(err)).json({ message: err.message || "Erro ao excluir lote", code: err.code });
    }
  });

  app.post("/api/products/:id/deduct", isAuthenticated, async (req, res) => {
    try {
      const user = req.user as any;
      const productId = Number(req.params.id);
      const product: any = await storage.getProduct(productId);
      if (!product || !inEnterpriseScope(product, enterpriseScope(user))) return res.status(404).json({ message: "Produto não encontrado" });
      const reason = String(req.body.reason || "").trim();
      if (!reason) return res.status(400).json({ message: "Baixa FEFO exige motivo para o log." });
      const quantity = toBaseQuantity(req.body.quantity, product.unit);
      await assertDurableWritable();
      const allocations: any = await storage.deductBatchesFefo(productId, quantity, user.id, reason, enterpriseScope(user));
      for (const a of allocations ?? []) {
        queueDurableRow("batches", a.batchId);
        if (a.logId) queueDurableRow("batch_logs", a.logId);
      }
      await confirmStockDurable("stock-deduct-fefo");
      res.json({
        ok: true,
        allocations: (allocations ?? []).map((a: any) => ({ ...a, quantity: fromBaseQuantity(a.quantity, product.unit) })),
      });
    } catch (err: any) {
      res.status(stockErrStatus(err)).json({ message: err.message, code: err.code });
    }
  });

  app.get("/api/products/:id/logs", isAuthenticated, async (req, res) => {
    try {
      const product: any = await storage.getProduct(Number(req.params.id));
      if (!product || !inEnterpriseScope(product, enterpriseScope(req.user as any))) return res.status(404).json({ message: "Produto não encontrado" });
      const logs = await storage.getBatchLogs(Number(req.params.id), enterpriseScope(req.user as any));
      res.json(logs.map((l: any) => presentStockLog(l, product.unit)));
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  });

  // ─── Fim Produto → Lotes API ────────────────────────────────────────────────

  app.get("/api/menu-items", async (req, res) => {
    const items = (await storage.getMenuItems()).map(item => ({
      ...item,
      tags: typeof item.tags === 'string' ? JSON.parse(item.tags) : (item.tags || []),
      unitType: (item as any).unitType || "unit"
    }));
    res.json(items);
  });

  app.patch("/api/menu-items/:id/adjust", isAuthenticated, async (req, res) => {
    try {
      const user = req.user as any;
      if (!hasAdminRole(user)) return res.status(403).json({ message: "Acesso restrito" });

      const id = Number(req.params.id);
      const { rotation, imageScale } = req.body;

      // IDs acima de 10000 representam itens do inventário no menu.
      if (id > 10000) {
        const inventoryId = id - 10000;
        await assertDurableWritable();
        const updated = await storage.updateInventoryItem(inventoryId, {
          rotation: Number(rotation),
          imageScale: Number(imageScale)
        }, user.id);
        queueDurableRow("inventory", inventoryId);
        await confirmStockDurable("inventory-adjust-image");
        return res.json(presentInventory(updated));
      }

      const updated = await storage.updateMenuItem(id, {
        rotation: Number(rotation),
        imageScale: Number(imageScale)
      });
      res.json(updated);
    } catch (err) {
      console.error("Erro ao ajustar item do menu:", err);
      res.status(500).json({ message: "Erro ao salvar ajustes" });
    }
  });


  // Controlled production E2E audit. This route is intentionally disabled unless
  // AURA_E2E_AUDIT_ENABLED=true and can only be reached through the authenticated
  // Aura MCP operator. It exercises the same storage/business operations used by
  // the normal cashier flow, then removes every test artifact in a finally block.
  app.post("/api/audit/e2e/cash", async (req, res) => {
    if (!isIsolatedQaRuntime && (process.env.NODE_ENV === "production" || Boolean(process.env.VERCEL)) && process.env.AURA_ENABLE_E2E_WRITES !== "true") {
      return res.status(403).json({ message: "Testes com escrita são proibidos em produção. Execute somente em homologação autorizada." });
    }
    const qaAdminAudit = isIsolatedQaRuntime && hasAdminRole((req as any).user);
    if (!(((req as any).auroraOperator && (req as any).mcpClaims) || qaAdminAudit)) {
      return res.status(403).json({ message: "E2E audit requires authenticated Aura MCP execution or an isolated QA administrator." });
    }

    const marker = "__AURA_E2E_CASH__" + Date.now().toString(36) + "_" + Math.random().toString(16).slice(2);
    const cpf = "52998224725";
    const testUserId = 1;
    let productId: number | null = null;
    let batchId: number | null = null;
    let registerId: number | null = null;
    let registerOpenedAt: Date | null = null;
    let saleId: number | null = null;
    let secondSaleId: number | null = null;
    let step = "init";

    const cleanup = async () => {
      // Resolve test artifacts by their unique marker in each database. Never reuse
      // an ID from Turso to delete a potentially unrelated row in local SQLite.
      for (const database of getAllDatabases()) {
        try {
          const markedSales: any[] = await database.select({ id: sales.id })
            .from(sales)
            .where(eq(sales.customerName, marker));
          const localSaleIds = [...new Set(markedSales.map((row) => Number(row.id)).filter((id) => Number.isFinite(id) && id > 0))];

          for (const localSaleId of localSaleIds) {
            await database.delete(payments).where(eq(payments.saleId, localSaleId));
            await database.delete(saleItems).where(eq(saleItems.saleId, localSaleId));
            await database.delete(sales).where(eq(sales.id, localSaleId));
            await database.delete(transactions).where(
              or(
                eq(transactions.description, `Venda PDV #${localSaleId}`),
                eq(transactions.description, `ESTORNO: Venda PDV #${localSaleId} CANCELADA`),
              ),
            );
          }

          if (registerOpenedAt) {
            const localRegisters: any[] = await database.select({ id: cashRegisters.id })
              .from(cashRegisters)
              .where(and(
                eq(cashRegisters.userId, testUserId),
                eq(cashRegisters.openedAt, registerOpenedAt),
              ));
            for (const localRegister of localRegisters) {
              await database.delete(cashRegisters).where(eq(cashRegisters.id, Number(localRegister.id)));
              await database.delete(transactions).where(
                eq(transactions.description, `Fechamento de Caixa #${localRegister.id} - Valor em Gaveta`),
              );
            }
          }

          const localBatches: any[] = await database.select({ id: batches.id })
            .from(batches)
            .where(eq(batches.batchNumber, marker));
          for (const localBatch of localBatches) {
            await database.delete(batchLogs).where(eq(batchLogs.batchId, Number(localBatch.id)));
            await database.delete(batches).where(eq(batches.id, Number(localBatch.id)));
          }

          await database.delete(products).where(eq(products.codigoProduto, marker));
          await database.delete(products).where(eq(products.name, marker));
          if (registerId) {
            // Fallback is constrained to the test user's register created in this run.
            await database.delete(cashRegisters).where(and(
              eq(cashRegisters.id, registerId),
              eq(cashRegisters.userId, testUserId),
              eq(cashRegisters.openedAt, registerOpenedAt as any),
            ));
          }
        } catch (cleanupError) {
          console.error("[AURA E2E] cleanup failed:", cleanupError);
        }
      }
    };

    let responsePayload: any = null;
    let responseStatus = 200;

    try {
      step = "createProduct";
      const testProductId = 900000000 + Math.floor(Math.random() * 90000000);
      const product = await storage.createProduct({
        id: testProductId,
        name: marker,
        unit: "Unidade",
        minStock: 0,
        salePrice: 3750,
        codigoProduto: marker,
      } as any);
      productId = product.id;

      step = "createBatch";
      const batch = await storage.createBatch({
        productId,
        quantity: 2,
        sku: null,
        variantName: "E2E TEST",
        barcode: null,
        batchNumber: marker,
        supplierCode: null,
        supplier: null,
        manufactureDate: null,
        expiryDate: null,
        costPrice: 1000,
        salePrice: 3750,
        userId: testUserId,
      } as any);
      batchId = batch.id;

      step = "openCashRegister";
      registerOpenedAt = new Date();
      const opened = await storage.openCashRegister({
        userId: testUserId,
        openingAmount: 0,
        status: "open",
        openedAt: registerOpenedAt,
      } as any);
      registerId = opened.id;

      step = "createSale";
      const createdSale = await storage.createSale(
        {
          cashRegisterId: registerId,
          userId: testUserId,
          totalAmount: 3750,
          customerTaxId: cpf,
          customerName: marker,
          fiscalStatus: "none",
          fiscalType: "NFCe",
          status: "completed",
        } as any,
        [{
          itemType: "product",
          itemId: 500000 + batchId,
          quantity: 1,
          unitPrice: 3750,
          totalPrice: 3750,
          unitType: "unit",
        }] as any,
        [{
          method: "cash",
          amount: 3750,
          createdAt: new Date(),
        }] as any,
      );
      saleId = createdSale.id;

      const cashPayments: any[] = await storage.getPayments(saleId);
      if (!cashPayments.some((payment: any) => payment.method === "cash" && Number(payment.amount) === 3750)) {
        throw new Error("E2E cash payment persistence failed");
      }

      const stockAfterSale = await storage.getProductBatches(productId);
      if (Number(stockAfterSale.find((b: any) => b.id === batchId)?.quantity) !== 1) {
        throw new Error("E2E stock deduction failed: expected 2 -> 1");
      }

      const salesAfter = await storage.getSales({});
      const matchedSale = salesAfter.find((s: any) => s.id === saleId);
      if (!matchedSale || matchedSale.customerTaxId !== cpf || matchedSale.status !== "completed") {
        throw new Error("E2E sale persistence/CPF verification failed");
      }

      const transactionsAfterSale = await storage.getTransactions({});
      if (!transactionsAfterSale.some((t: any) =>
        t.description === `Venda PDV #${saleId}` &&
        t.type === "income" &&
        Number(t.amount) === 3750
      )) {
        throw new Error("E2E financial income transaction missing");
      }

      step = "createSecondSale";
      const pixCpf = "11144477735";
      const secondSale = await storage.createSale(
        {
          cashRegisterId: registerId,
          userId: testUserId,
          totalAmount: 3750,
          customerTaxId: pixCpf,
          customerName: marker,
          fiscalStatus: "none",
          fiscalType: "NFCe",
          status: "completed",
        } as any,
        [{
          itemType: "product",
          itemId: 500000 + batchId,
          quantity: 1,
          unitPrice: 3750,
          totalPrice: 3750,
          unitType: "unit",
        }] as any,
        [{
          method: "pix",
          amount: 3750,
          createdAt: new Date(),
        }] as any,
      );
      secondSaleId = secondSale.id;

      const pixPayments: any[] = await storage.getPayments(secondSaleId);
      if (!pixPayments.some((payment: any) => payment.method === "pix" && Number(payment.amount) === 3750)) {
        throw new Error("E2E PIX payment persistence failed");
      }
      const salesWithSecond: any[] = await storage.getSales({});
      const persistedSecondSale = salesWithSecond.find((sale: any) => sale.id === secondSaleId);
      if (!persistedSecondSale || persistedSecondSale.customerTaxId !== pixCpf || persistedSecondSale.status !== "completed") {
        throw new Error("E2E PIX sale/CPF persistence failed");
      }
      const stockAfterSecondSale = await storage.getProductBatches(productId);
      if (Number(stockAfterSecondSale.find((batch: any) => batch.id === batchId)?.quantity) !== 0) {
        throw new Error("E2E second sale stock deduction failed: expected 1 -> 0");
      }
      const secondSaleTransactions: any[] = await storage.getTransactions({});
      if (!secondSaleTransactions.some((transaction: any) =>
        transaction.description === `Venda PDV #${secondSaleId}` &&
        transaction.type === "income" &&
        Number(transaction.amount) === 3750
      )) {
        throw new Error("E2E PIX financial income transaction missing");
      }

      step = "cancelSecondSale";
      const cancelledSecond = await storage.cancelSale(secondSaleId);
      if (cancelledSecond.status !== "cancelled") {
        throw new Error("E2E PIX sale cancellation failed");
      }
      const stockAfterCancelSecond = await storage.getProductBatches(productId);
      if (Number(stockAfterCancelSecond.find((batch: any) => batch.id === batchId)?.quantity) !== 1) {
        throw new Error("E2E second sale stock reversal failed: expected 0 -> 1");
      }
      const secondSaleReversal: any[] = await storage.getTransactions({});
      if (!secondSaleReversal.some((transaction: any) =>
        transaction.description === `ESTORNO: Venda PDV #${secondSaleId} CANCELADA` &&
        transaction.type === "expense" &&
        Number(transaction.amount) === 3750
      )) {
        throw new Error("E2E PIX financial reversal transaction missing");
      }

      step = "cancelSale";
      const cancelled = await storage.cancelSale(saleId);
      if (cancelled.status !== "cancelled") {
        throw new Error("E2E sale cancellation failed");
      }

      const stockAfterCancel = await storage.getProductBatches(productId);
      if (Number(stockAfterCancel.find((b: any) => b.id === batchId)?.quantity) !== 2) {
        throw new Error("E2E stock reversal failed: expected 1 -> 2");
      }

      const transactionsAfterCancel = await storage.getTransactions({});
      if (!transactionsAfterCancel.some((t: any) =>
        t.description === `ESTORNO: Venda PDV #${saleId} CANCELADA` &&
        t.type === "expense" &&
        Number(t.amount) === 3750
      )) {
        throw new Error("E2E financial reversal transaction missing");
      }

      step = "closeCashRegister";
      const closed = await storage.closeCashRegister(registerId, 0);
      if (closed.status !== "closed" || Number(closed.difference) !== 0) {
        throw new Error("E2E cash close failed: expected zero difference");
      }

      const history = await storage.getCashRegisters({});
      const historicalRegister = history.find((r: any) => r.id === registerId);
      const historicalSales = await storage.getSalesByRegisterId(registerId);
      const historicalSale = historicalSales.find((s: any) => s.id === saleId);
      const historicalSecondSale = historicalSales.find((s: any) => s.id === secondSaleId);
      if (!historicalRegister || !historicalSale || historicalSale.status !== "cancelled" ||
          !historicalSecondSale || historicalSecondSale.status !== "cancelled") {
        throw new Error("E2E cash history verification failed for both payment methods");
      }

      responsePayload = {
        ok: true,
        certifiedChain: [
          "authenticated MCP execute",
          "test operator",
          "cash open",
          "product + batch",
          "sale 1 + CPF + cash payment",
          "sale 2 + valid CPF + PIX payment",
          "stock 2 -> 1 -> 0",
          "financial income for both sales",
          "cancel both sales",
          "stock 0 -> 1 -> 2",
          "financial reversal for both sales",
          "cash close",
          "cash history",
        ],
        evidence: {
          marker,
          cpf,
          amount: 37.5,
          registerId,
          saleId,
          productId,
          batchId,
          stock: "2 -> 1 -> 2",
          financial: "income -> reversal expense",
          cashDifference: 0,
        },
        cleanup: "completed in finally; both Aura database sides cleaned",
      };
    } catch (error: any) {
      console.error("[AURA E2E] failed:", error);
      responseStatus = 500;
      responsePayload = {
        ok: false,
        message: error?.message || "Controlled cash E2E failed",
        evidence: { marker, step, registerId, saleId, productId, batchId },
      };
    } finally {
      await cleanup();
    }

    if (responseStatus === 200) {
      const residuals = await Promise.all(getAllDatabases().map(async (database) => {
        const testSaleIds = [saleId, secondSaleId].filter((id): id is number => typeof id === "number" && Number.isSafeInteger(id) && id > 0);
        const dependentPayments = (await Promise.all(testSaleIds.map((id) => database.select().from(payments).where(eq(payments.saleId, id)) ))).flat();
        const dependentSaleItems = (await Promise.all(testSaleIds.map((id) => database.select().from(saleItems).where(eq(saleItems.saleId, id)) ))).flat();
        const transactionDescriptions = testSaleIds.flatMap((id) => [
          `Venda PDV #${id}`,
          `ESTORNO: Venda PDV #${id} CANCELADA`,
        ]);
        if (registerId) transactionDescriptions.push(`Fechamento de Caixa #${registerId} - Valor em Gaveta`);
        const remainingTransactions = transactionDescriptions.length
          ? await database.select().from(transactions).where(or(...transactionDescriptions.map((description) => eq(transactions.description, description))))
          : [];
        const remainingRegisters = registerOpenedAt
          ? await database.select().from(cashRegisters).where(and(eq(cashRegisters.userId, testUserId), eq(cashRegisters.openedAt, registerOpenedAt)))
          : [];
        const remainingBatchLogs = batchId
          ? await database.select().from(batchLogs).where(eq(batchLogs.batchId, batchId))
          : [];
        return {
          products: (await database.select().from(products).where(or(eq(products.codigoProduto, marker), eq(products.name, marker)))).length,
          sales: (await database.select().from(sales).where(eq(sales.customerName, marker))).length,
          batches: (await database.select().from(batches).where(eq(batches.batchNumber, marker))).length,
          payments: dependentPayments.length,
          saleItems: dependentSaleItems.length,
          transactions: remainingTransactions.length,
          cashRegisters: remainingRegisters.length,
          batchLogs: remainingBatchLogs.length,
        };
      }));
      responsePayload.cleanupVerified = residuals.every((r) => Object.values(r).every((count) => count === 0));
      responsePayload.cleanupEvidence = residuals;
      if (!responsePayload.cleanupVerified) responseStatus = 500;
    }

    return res.status(responseStatus).json(responsePayload);
  });

  // Contagem por denominação nas rotas legadas de caixa: normaliza e valida
  // a soma; erro vira {status,code,message} p/ o handler responder 400.
  const legacyDenominations = (body: any, expectedCents: number | null) => {
    const input = body?.denominationBreakdown ?? body?.countBreakdown ??
      body?.countedDenominations ?? body?.openingBreakdown ?? body?.openingDenominations ??
      (Array.isArray(body?.countedBreakdown) ? body.countedBreakdown
        : body?.countedBreakdown?.denominations);
    let breakdown: ReturnType<typeof normalizeDenominationBreakdown>;
    try { breakdown = normalizeDenominationBreakdown(input); }
    catch (err: any) {
      throw Object.assign(new Error(`denominationBreakdown: ${err?.message || err}`),
        { status: 400, code: "DENOMINATION_BREAKDOWN_INVALID" });
    }
    if (breakdown && expectedCents !== null &&
        denominationBreakdownTotalCents(breakdown) !== expectedCents) {
      throw Object.assign(new Error(
        `denominationBreakdown: soma das denominações (${denominationBreakdownTotalCents(breakdown)} centavos) difere do valor informado (${expectedCents} centavos).`),
        { status: 400, code: "DENOMINATION_BREAKDOWN_MISMATCH" });
    }
    return breakdown;
  };
  const registerOperators = (registerId: number) => {
    try {
      ensureCashierSchema();
      const row = localSqlite.exec(
        `SELECT r.user_id, r.closed_by_user_id, r.opening_breakdown, r.counted_breakdown,
                ou.username AS opened_name, cu.username AS closed_name
           FROM cash_register r
           LEFT JOIN users ou ON ou.id=r.user_id
           LEFT JOIN users cu ON cu.id=r.closed_by_user_id
          WHERE r.id=?`, [registerId])[0]?.values?.[0];
      if (!row) return {};
      const parse = (v: any) => { try { return v ? JSON.parse(String(v)) : null; } catch { return null; } };
      const opening = parse(row[2]);
      const counted = parse(row[3]);
      return {
        openingBreakdown: opening,
        countedBreakdown: counted,
        denominationBreakdown: counted?.denominations ?? null,
        openedBy: row[0] ? { id: Number(row[0]), name: row[4] ?? null } : null,
        closedBy: row[1] ? { id: Number(row[1]), name: row[5] ?? null } : null,
        closedByUserId: row[1] ? Number(row[1]) : null,
      };
    } catch { return {}; }
  };

  // Cashier API
  app.get("/api/cash-register/open", isAuthenticated, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const user = req.user as any;
    if (!Number.isSafeInteger(Number(user.enterpriseId)) || Number(user.enterpriseId) <= 0) {
      return res.status(409).json({ message: "Conta sem estabelecimento vinculado." });
    }
    const register = await storage.getOpenCashRegister(user.id);
    if (!register) return res.status(404).json({ message: "No open register" });
    res.json({ ...register, ...registerOperators(register.id) });
  });

  app.post("/api/cash-register/open", isAuthenticated, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const user = req.user as any;
      if (!Number.isSafeInteger(Number(user.enterpriseId)) || Number(user.enterpriseId) <= 0) {
        return res.status(409).json({ message: "Conta sem estabelecimento vinculado." });
      }
      // Idempotente (21/12/2026): já aberto p/ este usuário devolve o
      // existente (200 alreadyOpen) — clique duplo/retry entra no turno sem
      // erro nem reimpressão, em vez do 400 que travava a abertura.
      const existing = await storage.getOpenCashRegister(user.id);
      if (existing) return res.json({ ...existing, ...registerOperators(existing.id), alreadyOpen: true });

      const browserTimeZone = String(req.body?.timeZone || "America/Sao_Paulo").trim();
      let validatedTimeZone = "America/Sao_Paulo";
      try {
        new Intl.DateTimeFormat("en-US", { timeZone: browserTimeZone }).format(new Date());
        validatedTimeZone = browserTimeZone;
      } catch {
        validatedTimeZone = "America/Sao_Paulo";
      }

      const { enterpriseId: _ignoredEnterpriseId, openingBreakdown: _ob,
        denominationBreakdown: _db, countBreakdown: _cb, ...openBody } = req.body || {};
      const openingRaw = req.body?.openingAmountCents ?? req.body?.openingAmount;
      const openingBreakdown = legacyDenominations(req.body,
        openingRaw === undefined || openingRaw === null ? null : Math.round(Number(openingRaw)));
      if ((openingRaw === undefined || openingRaw === null) && openingBreakdown) {
        openBody.openingAmount = denominationBreakdownTotalCents(openingBreakdown);
      }
      const data = insertCashRegisterSchema.parse({
        ...openBody,
        enterpriseId: Number(user.enterpriseId || 0) || null,
        terminalId: req.body?.terminalId ? Number(req.body.terminalId) : null,
        userId: user.id,
        status: "open",
        openedAt: new Date(),
        timezone: validatedTimeZone,
      });
      const register = await storage.openCashRegister(data);
      ensureCashierSchema();
      if (openingBreakdown) {
        localSqlite.run("UPDATE cash_register SET opening_breakdown=? WHERE id=?",
          [JSON.stringify(openingBreakdown), register.id]);
      }
      // Abertura registrada na auditoria/movimentações (21/12/2026: nº13
      // abriu sem cashier_audit/movements). Movimento 'abertura' com
      // drawer_sign 0: o esperado da gaveta já soma opening_amount, somar
      // de novo duplicaria. Idempotency-Key por caixa evita duplicar.
      try {
        const openingCents = Number((register as any).openingAmount || 0);
        localSqlite.run(
          `INSERT OR IGNORE INTO cashier_movements
             (enterprise_id, cash_register_id, terminal_id, user_id, type,
              amount_cents, drawer_sign, reason, idempotency_key, status, created_at)
           VALUES (?,?,?,?, 'abertura', ?, 0, 'Abertura de caixa', ?, 'active', ?)`,
          [Number(user.enterpriseId), register.id,
           req.body?.terminalId ? Number(req.body.terminalId) : null,
           user.id, openingCents, `register-open:${register.id}`, Date.now()]);
        const movementId = Number(localSqlite.exec(
          "SELECT id FROM cashier_movements WHERE enterprise_id=? AND idempotency_key=?",
          [Number(user.enterpriseId), `register-open:${register.id}`])[0]?.values?.[0]?.[0] || 0);
        if (movementId) queueDurableRow("cashier_movements", movementId);
        localSqlite.run(
          "INSERT INTO cashier_audit (enterprise_id, cash_register_id, user_id, action, details, created_at) VALUES (?,?,?,?,?,?)",
          [Number(user.enterpriseId), register.id, user.id, "register_opened",
           JSON.stringify({ openingCents, openingBreakdown, via: "cash-register/open" }), Date.now()]);
        const auditId = Number(localSqlite.exec("SELECT last_insert_rowid()")[0]?.values?.[0]?.[0] || 0);
        if (auditId) queueDurableRow("cashier_audit", auditId);
      } catch (auditErr: any) {
        console.warn("[CASH_REGISTER_OPEN] auditoria da abertura falhou (abertura mantida):", auditErr?.message || auditErr);
      }
      queueDurableRow("cash_register", register.id);
      await flushDurableRows(); // write-through Neon antes de responder
      requestDurableCheckpoint("cash-register-open");
      return res.json({ ...register, openingBreakdown,
        openedBy: { id: user.id, name: user.username ?? null }, closedBy: null });
    } catch (err: any) {
      if (err?.status === 400 && err?.code) {
        return res.status(400).json({ message: err.message, code: err.code });
      }
      // Corrida clique duplo: o storage recusou porque outro request abriu
      // primeiro — devolve o existente como alreadyOpen (idempotente).
      if (/Já existe um caixa aberto/.test(String(err?.message || ""))) {
        const user = req.user as any;
        const existing = await storage.getOpenCashRegister(user.id).catch(() => undefined);
        if (existing) return res.json({ ...existing, ...registerOperators(existing.id), alreadyOpen: true });
      }
      console.error("[CASH_REGISTER_OPEN] Falha ao abrir caixa:", err);
      return res.status(500).json({
        message: "Não foi possível abrir o caixa. A operação não foi confirmada.",
        code: "CASH_REGISTER_OPEN_FAILED"
      });
    }
  });

  app.get("/api/cash-register/pending-review", isAuthenticated, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const user = req.user as any;
      // Revisão é ato administrativo: subordinada não vê nem é cobrada
      // pelo card (21/12/2026) — lista vazia, sem pipocar na abertura.
      if (!hasAdminRole(user) && !isMasterAccount(user)) return res.json([]);
      const reviews = await storage.getPendingCashRegisterReviews(user.id);
      return res.json(reviews);
    } catch (err: any) {
      console.error("[CASH_REGISTER_PENDING_REVIEW] Falha ao consultar revisões:", err);
      return res.status(500).json({ message: "Não foi possível consultar os fechamentos pendentes." });
    }
  });

  app.post("/api/cash-register/review", isAuthenticated, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const user = req.user as any;
      if (!hasAdminRole(user)) {
        return res.status(403).json({ message: "A revisão de fechamento automático é exclusiva do administrador." });
      }
      const id = Number(req.body?.id);
      const rawClosingAmount = Number(req.body?.closingAmount);
      if (!Number.isSafeInteger(id) || id <= 0 || !Number.isFinite(rawClosingAmount) || rawClosingAmount < 0) {
        return res.status(400).json({ message: "Informe o caixa e o valor físico de fechamento." });
      }

      const pending = await storage.getPendingCashRegisterReviews(user.id);
      if (!pending.some((register: any) => Number(register.id) === id)) {
        return res.status(404).json({ message: "Fechamento pendente não encontrado para este estabelecimento." });
      }

      const reviewed = await storage.reviewCashRegister(id, Math.round(rawClosingAmount * 100), user.id);
      queueDurableRow("cash_register", id); await flushDurableRows();
      return res.json(reviewed);
    } catch (err: any) {
      console.error("[CASH_REGISTER_REVIEW] Falha ao revisar fechamento:", err);
      return res.status(500).json({
        message: err?.message || "Não foi possível concluir a revisão do fechamento.",
        code: "CASH_REGISTER_REVIEW_FAILED"
      });
    }
  });

  app.post("/api/cash-register/adjust", isAuthenticated, async (req, res) => {
    const user = req.user as any;
    if (!hasAdminRole(user)) {
      return res.status(403).json({ message: "Acesso restrito ao proprietário" });
    }
    const { id, amount } = req.body;
    const updated = await storage.updateCashRegisterOpeningAmount(Number(id), Number(amount), enterpriseScope(user));
    queueDurableRow("cash_register", id); await flushDurableRows();
    res.json(updated);
  });

  app.post("/api/cash-register/close", isAuthenticated, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const user = req.user as any;
      const register = await storage.getOpenCashRegister(user.id);
      if (!register) return res.status(404).json({ message: "No open register" });

      // closingAmount legado é em reais; countedDrawerCents/closingAmountCents
      // e a contagem por denominação são em centavos.
      const countedCentsRaw = req.body?.countedDrawerCents ?? req.body?.closingAmountCents;
      let closingAmount: number;
      if (countedCentsRaw !== undefined && countedCentsRaw !== null) {
        closingAmount = Number(countedCentsRaw);
        if (!Number.isSafeInteger(closingAmount) || closingAmount < 0) {
          return res.status(400).json({ message: "Informe um valor de fechamento válido em centavos." });
        }
      } else if (req.body?.closingAmount !== undefined && req.body?.closingAmount !== null) {
        const rawClosingAmount = Number(req.body.closingAmount);
        if (!Number.isFinite(rawClosingAmount) || rawClosingAmount < 0) {
          return res.status(400).json({ message: "Informe um valor de fechamento válido em reais." });
        }
        closingAmount = Math.round(rawClosingAmount * 100);
      } else {
        const pre = legacyDenominations(req.body, null);
        if (!pre) {
          return res.status(400).json({ message: "Informe um valor de fechamento válido em reais." });
        }
        closingAmount = denominationBreakdownTotalCents(pre);
      }
      const denominations = legacyDenominations(req.body, closingAmount);
      const countedBreakdown = { cash: closingAmount, denominations };
      const updated = await storage.closeCashRegister(register.id, closingAmount);
      ensureCashierSchema();
      localSqlite.run(
        "UPDATE cash_register SET counted_breakdown=?, closed_by_user_id=? WHERE id=?",
        [JSON.stringify(countedBreakdown), user.id, register.id]);
      queueDurableRow("cash_register", register.id);
      await flushDurableRows();
      requestDurableCheckpoint("cash-register-close");
      return res.json({ ...updated, countedBreakdown,
        denominationBreakdown: denominations,
        ...registerOperators(register.id) });
    } catch (err: any) {
      if (err?.status === 400 && err?.code) {
        return res.status(400).json({ message: err.message, code: err.code });
      }
      console.error("[CASH_REGISTER_CLOSE] Falha ao fechar caixa:", err);
      return res.status(500).json({
        message: "Não foi possível fechar o caixa. Confira o histórico antes de tentar novamente.",
        code: "CASH_REGISTER_CLOSE_FAILED"
      });
    }
  });

  app.post("/api/sales", isAuthenticated, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
    const user = req.user as any;
    const register = await storage.getOpenCashRegister(user.id);
    if (!register) return res.status(400).json({ message: "Register must be open to make a sale" });

    const { sale, items: rawItems, payments, ticketId } = req.body;
    // AUDITORIA 18/12 lote-seguranca: servidor precifica. Preço/status/total
    // do cliente são ignorados; item inventado/vencido/outra empresa = 400/404.
    if (!sale || !Array.isArray(rawItems) || rawItems.length === 0 || !Array.isArray(payments) || payments.length === 0) {
      return res.status(400).json({ message: "Venda exige dados, ao menos um item e ao menos um pagamento." });
    }
    const requestedStatus = String(sale.status || "completed").toLowerCase();
    if (!["completed","simulation"].includes(requestedStatus)) {
      return res.status(400).json({ message: "Status de venda não permitido na criação." });
    }
    const idempotencyKey = String(req.get("Idempotency-Key") || sale.idempotencyKey || "").trim() || null;
    if (requestedStatus === "completed" && !idempotencyKey) {
      return res.status(400).json({ message: "Informe Idempotency-Key para concluir a venda.", code: "IDEMPOTENCY_KEY_REQUIRED" });
    }
    if (idempotencyKey && (idempotencyKey.length < 8 || idempotencyKey.length > 200)) {
      return res.status(400).json({ message: "Idempotency-Key inválida.", code: "IDEMPOTENCY_KEY_INVALID" });
    }
    // Hash do payload semântico (sem preço/total do cliente): mesma chave +
    // mesmo carrinho = replay; mesma chave + outro carrinho = 409.
    const idempotencyRequestHash = idempotencyKey ? createHash("sha256").update(JSON.stringify({
      status: requestedStatus,
      items: rawItems.map((i: any) => [String(i?.itemType || "").toLowerCase(), Number(i?.itemId), Number(i?.quantity)]),
      payments: payments.map((p: any) => [String(p?.method || ""), Number(p?.amount), p?.creditCustomerId ?? null]),
      discountAmount: Number(sale.discountAmount ?? sale.discount?.amountCents ?? 0),
      creditCustomerId: sale.creditCustomerId ?? null,
      suspendedSaleId: sale.suspendedSaleId ?? null,
      ticketId: ticketId ?? null,
    })).digest("hex") : null;
    if (idempotencyKey) {
      const existing = localRows("SELECT * FROM sales WHERE idempotency_key=? AND enterprise_id IS ? LIMIT 1",
        [idempotencyKey, Number(user.enterpriseId || 0) || null])[0];
      if (existing) {
        if (existing.idempotency_request_hash && existing.idempotency_request_hash !== idempotencyRequestHash) {
          return res.status(409).json({ message: "Idempotency-Key já usada com outro payload de venda.", code: "IDEMPOTENCY_KEY_REUSED" });
        }
        return res.json({ id: Number(existing.id), totalAmount: Number(existing.total_amount), status: String(existing.status), enterpriseId: existing.enterprise_id, idempotentReplay: true });
      }
    }
    const scope = enterpriseScope(user);
    const rowInScope = (row: any) => scope === null || (row?.enterprise_id != null && Number(row.enterprise_id) === scope); // legado NULL fail-closed p/ tenant
    const notExpired = (row: any) => {
      const exp = row?.expiry_date; if (exp == null) return true;
      const ms = typeof exp === "number" ? (exp < 1e11 ? exp * 1000 : exp) : Date.parse(String(exp));
      return !Number.isFinite(ms) || ms >= Date.now();
    };
    const items: any[] = [];
    for (const [index, raw] of rawItems.entries()) {
      const quantity = Number(raw?.quantity);
      const itemId = Number(raw?.itemId);
      const itemType = String(raw?.itemType || "").trim().toLowerCase();
      if (!Number.isSafeInteger(quantity) || quantity <= 0 || !Number.isSafeInteger(itemId) || itemId <= 0 || !itemType)
        return res.status(400).json({ message: `Item ${index + 1} inválido.` });
      let unitPrice: number | null = null; let unitType = "unit";
      let exactTotal: number | null = null; // pacote: total sem arredondar antes
      if (itemType === "product" && itemId >= 500000) {
        const row = localRows("SELECT b.*, p.unit AS product_unit, p.sale_price AS product_sale_price, p.sale_price_unit AS product_sale_price_unit, p.package_quantity AS product_package_quantity FROM batches b JOIN products p ON p.id=b.product_id WHERE b.id=? LIMIT 1", [itemId - 500000])[0];
        if (!row || !rowInScope(row)) return res.status(404).json({ message: `Item ${index + 1} não encontrado.` });
        if (!notExpired(row)) return res.status(400).json({ message: `Item ${index + 1} vencido não pode ser vendido.` });
        unitType = String(row.product_unit || "unit").toLowerCase() === "kg" ? "kg" : "unit";
        const pkgQty = Math.max(Number(row.package_quantity || row.product_package_quantity || 1), 0.000001);
        const rawPrice = row.sale_price ?? row.product_sale_price;
        const priceUnit = String(row.sale_price != null ? (row.sale_price_unit || "unit") : (row.product_sale_price_unit || "unit")).toLowerCase();
        unitPrice = rawPrice == null ? null : Math.round(Number(rawPrice) / (priceUnit === "package" ? pkgQty : 1));
        // Total exato (P2 PR #70): preço do pacote × fração vendida, sem
        // passar pelo unitPrice arredondado (ex.: R$10/3un × 3 = R$10,00,
        // não 3×R$3,33). quantity em gramas p/ kg, unidades p/ unit.
        if (rawPrice != null && priceUnit === "package")
          exactTotal = Math.round(Number(rawPrice) * quantity / (pkgQty * (unitType === "kg" ? 1000 : 1)));
      } else if (itemId >= 10000 && itemId < 500000) {
        const row = localRows("SELECT * FROM inventory WHERE id=? LIMIT 1", [itemId - 10000])[0];
        if (!row || !rowInScope(row)) return res.status(404).json({ message: `Item ${index + 1} não encontrado.` });
        if (!notExpired(row)) return res.status(400).json({ message: `Item ${index + 1} vencido não pode ser vendido.` });
        unitType = String(row.unit || "unit").toLowerCase() === "kg" ? "kg" : "unit";
        unitPrice = row.sale_price != null ? Number(row.sale_price) : (row.cost_price != null ? Math.round(Number(row.cost_price) * 1.3) : null);
      } else if (itemType === "service") {
        const row = localRows("SELECT * FROM services WHERE id=? AND is_active=1 LIMIT 1", [itemId])[0];
        if (!row) return res.status(404).json({ message: `Item ${index + 1} não encontrado.` });
        unitPrice = Number(row.price);
      } else if (itemType === "menu" || itemType === "menu_item" || itemType === "product") {
        const row = localRows("SELECT * FROM menu_items WHERE id=? AND is_available=1 LIMIT 1", [itemId])[0];
        if (!row) return res.status(404).json({ message: `Item ${index + 1} não encontrado.` });
        unitPrice = Number(row.price);
      } else {
        return res.status(400).json({ message: `Item ${index + 1}: tipo não vendável.` });
      }
      if (unitPrice == null || !Number.isSafeInteger(unitPrice) || unitPrice <= 0)
        return res.status(400).json({ message: `Item ${index + 1} sem preço de venda cadastrado.` });
      // Unidade canônica: kg trafega em GRAMAS (quantity) e preço é por kg;
      // estoque em kg decimal é convertido na baixa (storage), nunca 1000×.
      const totalPrice = exactTotal ?? (unitType === "kg" ? Math.round((quantity * unitPrice) / 1000) : quantity * unitPrice);
      items.push({ itemType, itemId, quantity, unitPrice, totalPrice, unitType, discountAmount: 0 });
    }
    const itemsTotal = items.reduce((sum: number, item: any) => sum + item.totalPrice, 0);
    const discountAmount = Number(sale.discountAmount ?? sale.discount?.amountCents ?? 0);
    if (!Number.isSafeInteger(itemsTotal) || itemsTotal <= 0 || !Number.isSafeInteger(discountAmount) || discountAmount < 0 || discountAmount > itemsTotal) {
      return res.status(400).json({ message: "Desconto inválido para o total calculado pelo servidor." });
    }
    const totalAmount = itemsTotal - discountAmount;
    for (const [index, payment] of payments.entries()) {
      const amount = Number(payment?.amount);
      if (!String(payment?.method || "") || !Number.isSafeInteger(amount) || amount <= 0) {
        return res.status(400).json({ message: `Pagamento ${index + 1} inválido: método ou valor não permitido.` });
      }
    }
    const paymentsTotal = payments.reduce((sum: number, payment: any) => sum + Number(payment.amount), 0);
    if (!Number.isSafeInteger(paymentsTotal) || paymentsTotal !== totalAmount) {
      return res.status(400).json({ message: "A soma dos pagamentos deve corresponder ao total calculado pelo servidor." });
    }

    const creditPayment = payments.find((p: any) => String(p?.method) === "credit_internal");
    const creditCustomerId = creditPayment
      ? Number(sale?.creditCustomerId ?? creditPayment.creditCustomerId)
      : null;
    if (creditPayment && (creditCustomerId === null || !Number.isSafeInteger(creditCustomerId) || creditCustomerId <= 0)) {
      return res.status(400).json({ message: "Selecione um cliente válido para o Crédito Interno." });
    }
    if (creditPayment && payments.filter((p:any)=>String(p?.method)==="credit_internal").length > 1) {
      return res.status(400).json({ message: "A venda pode ter somente um pagamento em Crédito Interno." });
    }
    let creditCustomer: any = null;
    if (creditPayment && requestedStatus !== "simulation") {
      creditCustomer = localRows("SELECT id,full_name,cpf FROM credit_internal_customers WHERE id=? AND enterprise_id=? LIMIT 1",
        [creditCustomerId, Number(user.enterpriseId || 0)])[0];
      if (!creditCustomer) return res.status(400).json({ message: "Cliente de Crédito Interno não encontrado para este estabelecimento.", code: "CREDIT_CUSTOMER_NOT_FOUND" });
    }
    if (sale.suspendedSaleId) {
      const suspended = localRows("SELECT status FROM suspended_sales WHERE id=? AND enterprise_id=? LIMIT 1",
        [Number(sale.suspendedSaleId), Number(user.enterpriseId || 0)])[0];
      if (!suspended) return res.status(400).json({ message: "Venda suspensa não encontrada para este estabelecimento." });
    }
    if (ticketId) {
      const ticket = localRows("SELECT id FROM tickets WHERE id=? LIMIT 1", [Number(ticketId)])[0];
      if (!ticket) return res.status(400).json({ message: "Comanda não encontrada." });
    }
    // Validação contra a configuração do caixa (desconto/CPF/métodos/taxas/
    // estoque). Simulação não passa: não baixa estoque nem lança financeiro
    // (storage.createSale isola status=simulation), só confere os totais acima.
    let cashierValidation: ReturnType<typeof validateSaleAgainstConfig> | null = null;
    if (String(sale.status || "completed") !== "simulation") {
      try {
        cashierValidation = validateSaleAgainstConfig({
          enterpriseId: Number(user.enterpriseId || 0),
          terminalId: (register as any).terminalId ?? null,
          user,
          sale: { ...sale, customerName: creditCustomer?.full_name ?? sale.customerName, customerTaxId: creditCustomer?.cpf ?? sale.customerTaxId, discountAmount, discountReason: sale.discountReason ?? sale.discount?.reason ?? null },
          items, payments,
        });
      } catch (err: any) {
        return res.status(err.status || 400).json({ message: err.message, code: err.code });
      }
    }
    // Whitelist estrita: id/fiscal*/status/total/terminal do body nunca entram.
    const cleanText = (v: any, max: number) => { const t = String(v ?? "").trim().slice(0, max); return t || null; };
    const parsedSale = insertSaleSchema.parse({
      customerName: cleanText(creditCustomer?.full_name ?? sale.customerName, 200),
      customerTaxId: cleanText(creditCustomer?.cpf ?? sale.customerTaxId, 20),
      customerEmail: cleanText(sale.customerEmail, 200),
      customerAddress: cleanText(sale.customerAddress, 300),
      customerCity: cleanText(sale.customerCity, 120),
      customerState: cleanText(sale.customerState, 2),
      customerZip: cleanText(sale.customerZip, 12),
      status: requestedStatus,
      totalAmount,
      idempotencyKey,
      idempotencyRequestHash,
      cashRegisterId: register.id,
      userId: user.id,
      enterpriseId: Number(user.enterpriseId || 0) || null,
      terminalId: (register as any).terminalId ?? null,
      grossAmount: cashierValidation?.grossCents ?? itemsTotal,
      discountAmount: cashierValidation?.discountCents ?? discountAmount,
      discountReason: cleanText(sale.discountReason ?? sale.discount?.reason, 500),
      discountAuthorizedBy: discountAmount > 0 ? user.id : null,
      fiscalStatus: requestedStatus === "simulation" ? "none" : ((creditCustomer?.cpf || sale.customerTaxId) ? "pending" : "none"),
      fiscalType: "NFCe",
      createdAt: new Date()
    });
    const parsedItems = items.map((item: any) => insertSaleItemSchema.parse(item));
    const parsedPayments = (cashierValidation?.payments ?? payments).map((p: any) =>
      insertPaymentSchema.parse({
        method: String(p.method), amount: Number(p.amount),
        brand: p.brand ?? null, installments: Number(p.installments || 1),
        authorizationCode: p.authorizationCode ?? p.authCode ?? null,
        nsu: p.nsu ?? null,
        tenderedAmount: p.tenderedAmount ?? p.tenderedCents ?? null,
        changeAmount: Number(p.changeAmount || 0),
        cardKind: p.cardKind ?? null, pixTxid: p.pixTxid ?? null,
        creditCustomerId: creditCustomer ? Number(creditCustomer.id) : (p.creditCustomerId ?? null),
        feeAmount: Number(p.feeAmount || 0),
        netAmount: p.netAmount ?? null,
        enterpriseId: Number(user.enterpriseId || 0) || null,
      }));

    const newSale = await storage.createSale(
      parsedSale,
      parsedItems,
      parsedPayments,
      creditPayment ? { customerId: creditCustomerId!, enterpriseId: Number(user.enterpriseId || 0) } : undefined
    );

    const replay = (newSale as any).idempotentReplay === true;
    if (!replay && sale.suspendedSaleId) {
      try {
        localSqlite.run(
          "UPDATE suspended_sales SET status='completed', completed_sale_id=?, updated_at=? WHERE id=? AND enterprise_id=?",
          [newSale.id, Date.now(), Number(sale.suspendedSaleId), Number(user.enterpriseId || 0)]);
      } catch (err) { console.error("[SALE] Falha ao concluir venda suspensa:", err); }
    }
    if (!replay && ticketId) {
      // Mark ticket as completed when sale is finalized
      await db.update(tickets).set({ status: "completed" }).where(eq(tickets.id, ticketId));
    }

    // Notificação Webhook Simples (Ex: para o dono receber via celular)
    const WEBHOOK_URL = process.env.NOTIFICATION_WEBHOOK_URL;
    if (!replay && WEBHOOK_URL) {
      fetch(WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: `💰 Nova Venda: R$ ${(newSale.totalAmount / 100).toFixed(2)}`,
          saleId: newSale.id,
          methods: payments.map((p: any) => p.method).join(", ")
        })
      }).catch(err => console.error("Erro ao enviar notificação:", err));
    }

    queueDurableRow("sales", newSale.id);
    queueDurableRows("sale_items", "sale_id=?", [newSale.id]);
    queueDurableRows("payments", "sale_id=?", [newSale.id]);
    queueDurableRows("transactions", "source_type='sale' AND source_id=?", [newSale.id]);
    queueDurableRow("cash_register", register.id);
    for (const item of items) {
      const iid = Number(item.itemId);
      if (String(item.itemType).toLowerCase() === "product" && iid >= 500000) queueDurableRow("batches", iid - 500000);
      else if (iid >= 10000 && iid < 500000) queueDurableRow("inventory", iid - 10000);
    }
    queueDurableRows("batch_logs", "reason=?", [`Venda #${newSale.id}`]);
    queueDurableRows("inventory_logs", "reason=?", [`Venda #${newSale.id}`]);
    await flushDurableRows(); // venda só confirma após commit Neon verificado
    requestDurableCheckpoint("sale-create");
    return res.json(newSale);
    } catch (err: any) {
      // Corrida de retry simultâneo: índice único barrou a segunda inserção.
      const key = String(req.get("Idempotency-Key") || req.body?.sale?.idempotencyKey || "").trim();
      if (key && /unique|constraint/i.test(String(err?.message || ""))) {
        const existing = localRows("SELECT id,total_amount,status,enterprise_id FROM sales WHERE idempotency_key=? AND enterprise_id IS ? LIMIT 1",
          [key, Number((req.user as any)?.enterpriseId || 0) || null])[0];
        if (existing) return res.json({ id: Number(existing.id), totalAmount: Number(existing.total_amount), status: String(existing.status), enterpriseId: existing.enterprise_id, idempotentReplay: true });
      }
      console.error("[SALE_CREATE] Falha ao registrar venda:", err);
      return res.status(err?.status || 500).json({
        message: err?.status ? err.message : "Não foi possível concluir a venda. Consulte vendas, estoque e financeiro antes de repetir a operação.",
        code: err?.code || "SALE_CREATE_FAILED"
      });
    }
  });

  app.get("/api/cash-registers/history", isAuthenticated, async (req, res) => {
    try {
      const { start, end } = req.query;
      const filters: any = {};
      const parseDate = (value: unknown) => {
        if (!value || value === "undefined" || value === "") return undefined;
        const date = new Date(value as string);
        return isNaN(date.getTime()) ? null : date;
      };
      const startDate = parseDate(start);
      const endDate = parseDate(end);
      if (startDate === null || endDate === null) {
        return res.status(400).json({ message: "Período inválido para o histórico de caixas." });
      }
      if (startDate) filters.startDate = startDate;
      if (endDate) filters.endDate = endDate;
      const limit = Math.min(Math.max(Number(req.query.limit || 50), 1), 200);
      const offset = Math.max(Number(req.query.offset || 0), 0);

      const registers = (await storage.getCashRegisters({ ...filters, enterpriseId: enterpriseScope(req.user as any) })).slice(offset, offset + limit);
      
      // For each register, fetch its sales with items
      const enrichedRegisters = await Promise.all(registers.map(async (reg) => {
        const regSales = await storage.getSalesByRegisterId(reg.id, enterpriseScope(req.user as any));
        const enrichedSales = await Promise.all(regSales.map(async (sale) => {
          const items = await storage.getSaleItems(sale.id);
          const payments = await storage.getPayments(sale.id);
          return { ...sale, items, payments };
        }));
        return { ...reg, sales: enrichedSales };
      }));

      res.json(enrichedRegisters);
    } catch (err) {
      console.error("Error fetching register history:", err);
      res.status(500).json({ message: "Erro ao buscar histórico de caixas" });
    }
  });

  app.get("/api/sales", isAuthenticated, async (req, res) => {
    const { start, end } = req.query;
    
    let startDate: Date | undefined;
    let endDate: Date | undefined;

    const isValidDate = (date: any) => date instanceof Date && !isNaN(date.getTime());

    if (start && start !== "undefined" && start !== "") {
      const date = new Date(start as string);
      if (isValidDate(date)) startDate = date;
    }

    if (end && end !== "undefined" && end !== "") {
      const date = new Date(end as string);
      if (isValidDate(date)) endDate = date;
    }

    const filters = { startDate, endDate };
    const salesList = await storage.getSales({ ...filters, enterpriseId: enterpriseScope(req.user as any) });
    res.json(salesList);
  });

  app.post("/api/sales/:id/cancel", isAuthenticated, async (req, res) => {
    try {
      const user = req.user as any;
      if (!hasAdminRole(user)) {
        return res.status(403).json({ message: "Apenas proprietário ou administrador pode cancelar vendas." });
      }

      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ message: "ID de venda inválido" });
      }

      const cancelledSale = await storage.cancelSale(id, enterpriseScope(user));
      queueDurableRow("sales", id); queueDurableRows("transactions", "source_id=?", [id]);
      for (const item of await storage.getSaleItems(id)) {
        const iid = Number((item as any).itemId);
        if (String((item as any).itemType).toLowerCase() === "product" && iid >= 500000) queueDurableRow("batches", iid - 500000);
        else if (iid >= 10000 && iid < 500000) queueDurableRow("inventory", iid - 10000);
      }
      queueDurableRows("batch_logs", "reason=?", [`Estorno Venda Cancelada #${id}`]);
      queueDurableRows("inventory_logs", "reason=?", [`Estorno Venda Cancelada #${id}`]);
      await flushDurableRows();
      res.json(cancelledSale);
    } catch (err: any) {
      console.error(`Erro ao cancelar venda #${req.params.id}:`, err);
      const message = err?.message || "Erro ao cancelar venda";
      const status = message.includes("Venda não encontrada") ? 404 : 500;
      res.status(status).json({ message });
    }
  });

  // Legacy endpoint previously generated a fictitious XML and marked it as issued.
  // All fiscal processing must pass through /api/fiscal/emitir/:saleId, which records
  // simulated and SEFAZ-authorized outcomes separately.
  app.post("/api/sales/:id/emit-fiscal", isAuthenticated, async (req, res) => {
    const user = req.user as any;
    if (!hasAdminRole(user)) return res.status(403).json({ message: "Acesso restrito a administradores." });
    return res.status(410).json({
      code: "LEGACY_FISCAL_ENDPOINT_DISABLED",
      message: "Endpoint legado desativado para impedir falsa autorização fiscal. Utilize /api/fiscal/emitir/:saleId.",
    });
  });

  app.get("/api/transactions", isAuthenticated, async (req, res) => {
    try {
      const { start, end } = req.query; // businessType ignorado: escopo é a empresa da sessão, não o rótulo do cliente
      
      let startDate: Date | undefined;
      let endDate: Date | undefined;

      const isValidDate = (date: any) => date instanceof Date && !isNaN(date.getTime());

      if (start && start !== "undefined" && start !== "") {
        const date = new Date(start as string);
        if (isValidDate(date)) startDate = date;
      }

      if (end && end !== "undefined" && end !== "") {
        const date = new Date(end as string);
        if (isValidDate(date)) endDate = date;
      }

      const filters = { startDate, endDate };
      const list = await storage.getTransactions({ ...filters, enterpriseId: enterpriseScope(req.user as any) });
      console.log('Storage returned transactions count:', list.length);
      res.json(list);
    } catch (err) {
      console.error('Error in GET /api/transactions:', err);
      res.status(500).json({ message: "Internal server error" });
    }
  });

  app.post("/api/transactions", isAuthenticated, async (req, res) => {
    try {
      const user = req.user as any;
      // Lançamento manual: origem carimbada pelo servidor (cliente não forja
      // venda/estorno/baixa), categorias de venda reservadas, affectsResult
      // só 0/1 explícito. DRE/fluxo leem isso em server/financeiro.ts.
      if (["vendas", "contas_a_receber"].includes(String(req.body?.category || "")))
        return res.status(400).json({ message: "Categoria reservada a vendas/contas; use outro lançamento ou contas a pagar/receber." });
      const input = insertTransactionSchema.parse({
        businessType: req.body?.businessType || "outro",
        type: req.body?.type,
        category: req.body?.category,
        description: req.body?.description,
        amount: req.body?.amount,
        enterpriseId: Number(user?.enterpriseId || 0) || null,
        cashRegisterId: null,
        sourceType: "manual",
        sourceId: null,
        method: typeof req.body?.method === "string" ? req.body.method.slice(0, 40) : null,
        affectsResult: req.body?.affectsResult === 0 || req.body?.affectsResult === false ? 0 : 1,
      });
      const transaction = await storage.createTransaction(input);
      queueDurableRow("transactions", (transaction as any).id);
      try { await flushDurableRows(); }
      catch (e: any) {
        return res.status(503).json({ code: "DURABILITY_NOT_CONFIRMED",
          message: "Lançamento gravado localmente sem confirmação durável; confira antes de repetir.",
          detail: e?.message || String(e) });
      }
      res.status(201).json(transaction);
    } catch (err) {
      if (err instanceof z.ZodError) {
        res.status(400).json({ message: err.issues[0].message });
      } else {
        res.status(500).json({ message: "Internal server error" });
      }
    }
  });

  app.delete("/api/transactions/:id", isAuthenticated, async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const scope = enterpriseScope(req.user as any);
      const row = localSqlite.exec(
        "SELECT enterprise_id, source_type FROM transactions WHERE id=?", [id])[0]?.values?.[0];
      if (!row) return res.status(404).json({ message: "Lançamento não encontrado." });
      if (scope !== null && (row[0] == null || Number(row[0]) !== scope))
        return res.status(404).json({ message: "Lançamento não encontrado." });
      if (row[1] && row[1] !== "manual")
        return res.status(409).json({ message: "Lançamento de venda/caixa/baixa não se apaga: use estorno/cancelamento da origem." });
      await storage.deleteTransaction(id, scope);
      queueDurableRow("transactions", id); // tombstone no merge de boot
      try { await flushDurableRows(); }
      catch (e: any) {
        return res.status(503).json({ code: "DURABILITY_NOT_CONFIRMED",
          message: "Exclusão local sem confirmação durável.", detail: e?.message || String(e) });
      }
      res.status(200).json({ message: "Transaction deleted" });
    } catch (err: any) {
      res.status(err.status || 500).json({ message: err.message || "Internal server error" });
    }
  });

  // Inventory API
  app.post("/api/inventory/log", isAuthenticated, async (req, res) => {
    try {
      const user = req.user as any;
      const inventoryId = Number(req.body.inventoryId);
      const inv: any = await storage.getInventoryItem(inventoryId);
      if (!inv || !inEnterpriseScope(inv, enterpriseScope(user))) return res.status(404).json({ message: "Item de inventário não encontrado" });
      const reason = String(req.body.reason || "").trim();
      if (!reason) return res.status(400).json({ message: "Motivo da movimentação é obrigatório.", code: "REASON_REQUIRED" });
      const type = String(req.body.type || "").toLowerCase();
      const quantity = toBaseQuantity(Math.abs(Number(req.body.quantity)), inv.unit);
      await assertDurableWritable();
      const log = await storage.createInventoryLog({
        inventoryId, type, quantity,
        signedQuantity: type === "adjust" && Number(req.body.quantity) < 0 ? -quantity : quantity,
        reason, userId: user.id,
        enterpriseId: inv.enterpriseId ?? enterpriseScope(user),
      } as any);
      queueDurableRow("inventory", inventoryId);
      queueDurableRow("inventory_logs", log.id);
      await confirmStockDurable("inventory-log");
      res.json(presentStockLog(log, inv.unit));
    } catch (err: any) {
      res.status(stockErrStatus(err)).json({ message: err.message, code: err.code });
    }
  });
  app.post("/api/tickets/:id/items", isAuthenticated, async (req, res) => {
    try {
      const { items } = req.body;
      const ticket = await storage.updateTicketItems(Number(req.params.id), items);
      res.json(ticket);
    } catch (err) {
      res.status(500).json({ message: "Erro ao atualizar comanda" });
    }
  });

  // Time Clock Routes
  app.get("/api/time-clock/history", isAuthenticated, async (req, res) => {
    const user = req.user as any;
    const history = await storage.getTimeClockHistory(user.id);
    res.json(history);
  });

  app.get("/api/admin/time-clock/history/:userId", isAuthenticated, async (req, res) => {
    const user = req.user as any;
    if (!isSystemOwner(user)) return res.status(403).json({ message: "Acesso restrito ao administrador" });
    const history = await storage.getTimeClockHistory(Number(req.params.userId));
    res.json(history);
  });

  app.get("/api/time-clock/status", isAuthenticated, async (req, res) => {
    const user = req.user as any;
    const latest = await storage.getLatestTimeClock(user.id);
    res.json({ latest });
  });

  app.post("/api/time-clock/register", isAuthenticated, async (req, res) => {
    const user = req.user as any;
    const { type, fingerprintId } = req.body;
    
    if (!user.fingerprintId) {
      return res.status(400).json({ message: "Você precisa cadastrar sua digital primeiro!" });
    }

    if (fingerprintId !== user.fingerprintId) {
      return res.status(400).json({ message: "Digital não reconhecida." });
    }
    
    const clock = await storage.createTimeClock({
      userId: user.id,
      type, // "in", "break_start", "break_end", "out"
      timestamp: new Date(),
      fingerprintId
    });
    res.json(clock);
  });

  app.post("/api/auth/register-fingerprint", isAuthenticated, async (req, res) => {
    const user = req.user as any;
    const { fingerprintId } = req.body;
    if (!fingerprintId) return res.status(400).json({ message: "ID da digital é obrigatório" });
    
    await db.update(users).set({ fingerprintId }).where(eq(users.id, user.id));
    res.json({ message: "Digital vinculada com sucesso" });
  });

  app.get("/api/tickets/:number", isAuthenticated, async (req, res) => {
    const ticket = await storage.getTicketByNumber(Number(req.params.number));
    if (!ticket) return res.status(404).json({ message: "Comanda não encontrada" });
    res.json(ticket);
  });
  // Reconcile the owner account independently in each active database.
  // Legacy Turso schemas may require an email column absent from the current ORM schema.
  // A reset only occurs when AURA_BOOTSTRAP_ADMIN_RESET=true; never reset credentials on every restart.
  void (async () => {
    try {
      if (neonPool && neonOperational) {
        console.log("[BOOT] Legacy SQLite/Turso owner reconciliation skipped; Neon owner provisioning is handled by initApp.");
        return;
      }
      const username = "SkelleTu";
      const bootstrapPassword = String(process.env.AURA_BOOTSTRAP_ADMIN_PASSWORD || "");
      const resetRequested = String(process.env.AURA_BOOTSTRAP_ADMIN_RESET || "").toLowerCase() === "true";
      if (resetRequested && !bootstrapPassword) {
        throw new Error("AURA_BOOTSTRAP_ADMIN_RESET requires AURA_BOOTSTRAP_ADMIN_PASSWORD");
      }

      const localColumns = new Map<string, any>();
      const localInfo = localSqlite.exec('PRAGMA table_info("users")')[0]?.values ?? [];
      for (const row of localInfo) localColumns.set(String(row[1]), {
        notNull: Number(row[3]) === 1,
        defaultValue: row[4],
      });
      const localRows = localSqlite.exec("SELECT id, username, password, role FROM users WHERE username = 'SkelleTu'")[0]?.values ?? [];
      const localAdmin = localRows.length ? {
        id: localRows[0][0],
        password: String(localRows[0][2] ?? ""),
      } : null;

      let remoteAdmin: { id: unknown; password: string } | null = null;
      let remoteColumns = new Map<string, any>();
      if (tursoClient) {
        const info = await tursoClient.execute('PRAGMA table_info("users")');
        for (const row of info.rows as any[]) remoteColumns.set(String(row.name), {
          notNull: Number(row.notnull) === 1,
          defaultValue: row.dflt_value,
        });
        const result = await tursoClient.execute({
          sql: "SELECT id, username, password, role FROM users WHERE username = ? LIMIT 1",
          args: [username],
        });
        if (result.rows.length) {
          const row = result.rows[0] as any;
          remoteAdmin = { id: row.id, password: String(row.password ?? "") };
        }
      }

      if (!localAdmin && !remoteAdmin && !bootstrapPassword) {
        console.warn("[BOOT] Admin bootstrap skipped: no owner account or AURA_BOOTSTRAP_ADMIN_PASSWORD configured.");
        return;
      }

      const desiredPasswordHash = resetRequested || (!localAdmin && !remoteAdmin)
        ? await hashPassword(bootstrapPassword)
        : (localAdmin?.password || remoteAdmin?.password || await hashPassword(bootstrapPassword));
      const bootstrapEmail = String(process.env.AURA_BOOTSTRAP_ADMIN_EMAIL || `skelletu+bootstrap-${Date.now()}@localhost.invalid`).trim();

      const insertLocalAdmin = () => {
        const columns = ["username", "password", "role"];
        const values: any[] = [username, desiredPasswordHash, "admin"];
        if (localColumns.has("email")) {
          columns.push("email");
          values.push(bootstrapEmail);
        }
        const requiredUnknown = [...localColumns.entries()].filter(([name, meta]) =>
          meta.notNull && meta.defaultValue === null && !["id", ...columns].includes(name)
        );
        if (requiredUnknown.length) throw new Error("SQLite local users table has unsupported required columns: " + requiredUnknown.map(([name]) => name).join(", "));
        const placeholders = columns.map(() => "?").join(", ");
        localSqlite.prepare(`INSERT INTO users (${columns.map(c => '"' + c + '"').join(", ")}) VALUES (${placeholders})`).run(values);
      };

      if (localAdmin) {
        if (resetRequested) {
          localSqlite.prepare("UPDATE users SET password = ?, role = 'admin' WHERE username = ?").run([desiredPasswordHash, username]);
        } else {
          localSqlite.prepare("UPDATE users SET role = 'admin' WHERE username = ?").run([username]);
        }
      } else {
        insertLocalAdmin();
      }
      persistLocalSqlite();

      if (tursoClient) {
        if (remoteAdmin) {
          if (resetRequested) {
            await tursoClient.execute({
              sql: "UPDATE users SET password = ?, role = 'admin' WHERE username = ?",
              args: [desiredPasswordHash, username],
            });
          } else {
            await tursoClient.execute({
              sql: "UPDATE users SET role = 'admin' WHERE username = ?",
              args: [username],
            });
          }
        } else {
          const columns = ["username", "password", "role"];
          const values: any[] = [username, desiredPasswordHash, "admin"];
          if (remoteColumns.has("email")) {
            columns.push("email");
            values.push(bootstrapEmail);
          }
          // Legacy user tables from the previous Aura schema require profile fields
          // that the current login model does not use. Supply explicit, clearly non-production
          // placeholders only for mandatory legacy columns, so the admin can sign in and update them.
          const legacyRequiredValues: Record<string, any> = {
            password_hash: desiredPasswordHash,
            nome_completo: "SkelleTu",
            cpf: String(Date.now()).slice(-11).padStart(11, "0"),
            telefone: String(Date.now()).slice(-11).padStart(11, "0"),
            endereco: "Não informado",
            cidade: "Não informado",
            estado: "SP",
            cep: "00000000",
            chave_pix: bootstrapEmail,
            tipo_chave_pix: "email",
          };
          const unsupportedRequired: string[] = [];
          for (const [name, meta] of remoteColumns.entries()) {
            const required = meta.notNull && (meta.defaultValue === null || meta.defaultValue === undefined);
            if (!required || ["id", ...columns].includes(name)) continue;
            if (!(name in legacyRequiredValues)) {
              unsupportedRequired.push(name);
              continue;
            }
            columns.push(name);
            values.push(legacyRequiredValues[name]);
          }
          if (unsupportedRequired.length) {
            throw new Error("Turso users table has unsupported required columns: " + unsupportedRequired.join(", "));
          }
          const placeholders = columns.map(() => "?").join(", ");
          await tursoClient.execute({
            sql: `INSERT INTO users (${columns.map(c => '"' + c + '"').join(", ")}) VALUES (${placeholders})`,
            args: values,
          });
        }
      }

      const verifyLocal = localSqlite.exec("SELECT id, username, password, role FROM users WHERE username = 'SkelleTu'")[0]?.values ?? [];
      const verifyRemote = tursoClient
        ? await tursoClient.execute({ sql: "SELECT id, username, password, role FROM users WHERE username = ? LIMIT 1", args: [username] })
        : null;
      if (!verifyLocal.length || (tursoClient && !verifyRemote?.rows.length)) {
        throw new Error("Owner account reconciliation verification failed in one or more active databases");
      }
      if (resetRequested && tursoClient) {
        const localHash = String(verifyLocal[0][2] ?? "");
        const remoteHash = String((verifyRemote!.rows[0] as any).password ?? "");
        if (localHash !== remoteHash) throw new Error("Owner password hashes differ between local SQLite and Turso after reset");
      }
      console.log("[BOOT] Owner account reconciled and verified across active databases.");
    } catch (error) {
      console.error("[BOOT] Non-blocking admin bootstrap failed:", error);
    }
  })();

  // ─── BACKUP / SAVE / LOAD ROUTES ────────────────────────────────────────────
  const {
    exportAllDataSync,
    saveBackupToFile,
    listBackups,
    importDataFromSnapshot,
    restoreFromFile,
    getAutoBackupInfo,
    buildSqlDump,
  } = await import("./backup.js");

  // Backup contains organization-wide data: owner-only access.
  const requireBackupOwner = (req: any, res: any) => {
    if (!req.isAuthenticated()) {
      res.status(401).json({ message: "Não autenticado" });
      return false;
    }
    if (!isSystemOwner(req.user) && !(isIsolatedQaRuntime && hasAdminRole(req.user))) {
      res.status(403).json({ message: "Acesso restrito ao proprietário do sistema" });
      return false;
    }
    return true;
  };

  // SQLite/Google Drive is the canonical production database. Neon and Supabase
  // are asynchronous contingency replicas and must never disable local exports.
  app.get("/api/backup/status", async (req: any, res: any) => {
    if (!requireBackupOwner(req, res)) return;
    try {
      const [{ getDatabaseBackupStatus }, { getReplicaDisplayStatus }] = await Promise.all([
        import("./databaseManager"),
        import("./replicaSync"),
      ]);
      const status = await getDatabaseBackupStatus();
      const durable = Boolean(
        status.database.connected &&
        status.backup.configured &&
        status.backup.lastSuccessAt
      );
      res.json({
        autoBackup: {
          exists: durable,
          provider: "google-drive-sqlite",
          filename: status.backup.lastFileName,
          lastBackupAt: status.backup.lastSuccessAt,
        },
        backup: {
          complete: durable,
          authoritativeSource: "sqlite-google-drive",
          message: durable
            ? "SQLite é a base principal; checkpoint íntegro confirmado no Google Drive. Neon e Supabase operam como réplicas secundárias."
            : "SQLite permanece como base principal, mas o último checkpoint durável no Google Drive ainda precisa ser confirmado.",
          lastError: status.backup.lastError || null,
        },
        databases: {
          primary: "sqlite-google-drive",
          localMirror: false,
          localTelemetry: true,
          remote: Boolean(neonPool),
          authoritativeCount: 1,
        },
        replicas: await getReplicaDisplayStatus(),
      });
    } catch (error: any) {
      res.status(503).json({
        complete: false,
        authoritativeSource: "sqlite-google-drive",
        message: "Não foi possível verificar o checkpoint do Google Drive.",
        error: error?.message || String(error),
      });
    }
  });

  // GET /api/backup/export — baixa snapshot JSON completo
  app.get("/api/backup/export", (req: any, res: any) => {
    if (!requireBackupOwner(req, res)) return;
    try {
      const snapshot = exportAllDataSync();
      const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      res.setHeader("Content-Type", "application/json");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="aura-backup-${timestamp}.json"`
      );
      res.send(JSON.stringify(snapshot, null, 2));
    } catch (e: any) {
      res.status(500).json({ message: `Erro ao exportar: ${e.message}` });
    }
  });

  // POST /api/backup/save — salva snapshot nomeado em arquivo
  app.post("/api/backup/save", (req: any, res: any) => {
    if (!requireBackupOwner(req, res)) return;
    try {
      const { name } = req.body;
      const filepath = saveBackupToFile(name || undefined);
      const filename = filepath.split("/").pop()!;
      res.json({ ok: true, filename, message: `Backup '${filename}' salvo com sucesso` });
    } catch (e: any) {
      res.status(500).json({ message: `Erro ao salvar backup: ${e.message}` });
    }
  });

  // GET /api/backup/list — lista backups salvos
  app.get("/api/backup/list", (req: any, res: any) => {
    if (!requireBackupOwner(req, res)) return;
    try {
      res.json(listBackups());
    } catch (e: any) {
      res.status(500).json({ message: `Erro ao listar backups: ${e.message}` });
    }
  });

  // GET /api/backup/download/:filename — baixa arquivo de backup específico
  app.get("/api/backup/download/:filename", (req: any, res: any) => {
    if (!requireBackupOwner(req, res)) return;
    const { filename } = req.params;
    // segurança: só permite nomes simples sem paths
    if (filename.includes("..") || filename.includes("/")) {
      return res.status(400).json({ message: "Nome inválido" });
    }
    const filepath = path.join(process.cwd(), "attached_assets", "backups", filename);
    if (!fs.existsSync(filepath)) return res.status(404).json({ message: "Arquivo não encontrado" });
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.sendFile(path.resolve(filepath));
  });

  // POST /api/backup/import — restaura a partir de JSON enviado no body
  app.post("/api/backup/import", async (req: any, res: any) => {
    if (!requireBackupOwner(req, res)) return;
    try {
      const snapshot = req.body;
      if (!snapshot || typeof snapshot !== "object") {
        return res.status(400).json({ message: "JSON de backup inválido" });
      }
      const result = await importDataFromSnapshot(snapshot);
      res.json({ ok: true, ...result });
    } catch (e: any) {
      res.status(500).json({ message: `Erro ao restaurar: ${e.message}` });
    }
  });

  // POST /api/backup/restore/:filename — restaura a partir de arquivo salvo
  app.post("/api/backup/restore/:filename", async (req: any, res: any) => {
    if (!requireBackupOwner(req, res)) return;
    const { filename } = req.params;
    if (filename.includes("..") || filename.includes("/")) {
      return res.status(400).json({ message: "Nome inválido" });
    }
    try {
      const result = await restoreFromFile(filename);
      res.json({ ok: true, ...result, message: "Dados restaurados com sucesso" });
    } catch (e: any) {
      res.status(500).json({ message: `Erro ao restaurar: ${e.message}` });
    }
  });

  // POST /api/backup/restore-auto — restaura a partir do auto-backup
  app.post("/api/backup/restore-auto", async (req: any, res: any) => {
    if (!requireBackupOwner(req, res)) return;
    try {
      const result = await restoreFromFile("auto-backup");
      res.json({ ok: true, ...result, message: "Auto-backup restaurado com sucesso" });
    } catch (e: any) {
      res.status(500).json({ message: `Erro ao restaurar auto-backup: ${e.message}` });
    }
  });


  // Aura Marketing Hub — isolated, tenant-scoped workspace.
  let marketingSchemaPromise: Promise<void> | null = null;
  const ensureMarketingSchema = async () => {
    if (!neonPool || !neonOperational) throw new Error("MARKETING_DATABASE_UNAVAILABLE");
    if (!marketingSchemaPromise) {
      marketingSchemaPromise = (async () => {
        await neonPool.query(`
          CREATE TABLE IF NOT EXISTS aura_marketing_records (
            id BIGSERIAL PRIMARY KEY,
            enterprise_id INTEGER NOT NULL,
            actor_user_id INTEGER NOT NULL,
            record_type TEXT NOT NULL CHECK (record_type IN ('opportunity','product','brand','campaign','social','growth','community','content','audience','lead','finance','analytics','agent','automation')),
            title VARCHAR(180) NOT NULL,
            status VARCHAR(24) NOT NULL DEFAULT 'planned' CHECK (status IN ('draft','planned','active','paused','completed','archived')),
            payload JSONB NOT NULL DEFAULT '{}'::jsonb,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
          )
        `);
        await neonPool.query("CREATE INDEX IF NOT EXISTS aura_marketing_records_tenant_type_idx ON aura_marketing_records (enterprise_id, record_type, created_at DESC)");
        await neonPool.query("CREATE INDEX IF NOT EXISTS aura_marketing_records_tenant_status_idx ON aura_marketing_records (enterprise_id, status, updated_at DESC)");
      })().catch((error) => { marketingSchemaPromise = null; throw error; });
    }
    await marketingSchemaPromise;
  };
  const marketingTenant = (req: any, res: any): number | null => {
    const user = req.user as any;
    if (!hasAdminRole(user)) { res.status(403).json({ message: "Acesso restrito à gestão do marketing." }); return null; }
    const enterpriseId = Number(user?.enterpriseId);
    if (!Number.isSafeInteger(enterpriseId) || enterpriseId <= 0) {
      res.status(403).json({ message: "A conta precisa estar vinculada a uma empresa ativa." });
      return null;
    }
    return enterpriseId;
  };
  const marketingError = (res: any, error: any) => {
    if (String(error?.message || "").includes("MARKETING_DATABASE_UNAVAILABLE")) {
      return res.status(503).json({ message: "Banco PostgreSQL do módulo de marketing indisponível. Configure a conexão de produção antes de gravar dados." });
    }
    console.error("[MARKETING]", error);
    return res.status(500).json({ message: "Falha interna no módulo de marketing." });
  };

  app.get("/api/marketing/overview", isAuthenticated, async (req: any, res: any) => {
    const enterpriseId = marketingTenant(req, res); if (!enterpriseId) return;
    try {
      await ensureMarketingSchema();
      const counts = await neonPool!.query("SELECT record_type AS type, COUNT(*)::int AS total FROM aura_marketing_records WHERE enterprise_id=$1 GROUP BY record_type", [enterpriseId]);
      const recent = await neonPool!.query("SELECT id,record_type AS type,title,status,payload,created_at AS \"createdAt\",updated_at AS \"updatedAt\" FROM aura_marketing_records WHERE enterprise_id=$1 ORDER BY created_at DESC LIMIT 8", [enterpriseId]);
      const totals: Record<string, number> = {};
      for (const row of counts.rows) totals[String(row.type)] = Number(row.total || 0);
      return res.json({ totals, recent: recent.rows });
    } catch (error) { return marketingError(res, error); }
  });

  app.get("/api/marketing/records", isAuthenticated, async (req: any, res: any) => {
    const enterpriseId = marketingTenant(req, res); if (!enterpriseId) return;
    try {
      await ensureMarketingSchema();
      const type = String(req.query.type || "").trim();
      const allowed = new Set(["opportunity","product","brand","campaign","social","growth","community","content","audience","lead","finance","analytics","agent","automation"]);
      if (type && !allowed.has(type)) return res.status(400).json({ message: "Tipo de registro inválido." });
      const limit = Math.min(Math.max(Number(req.query.limit || 100), 1), 200);
      const result = await neonPool!.query(
        "SELECT id,record_type AS type,title,status,payload,created_at AS \"createdAt\",updated_at AS \"updatedAt\" FROM aura_marketing_records WHERE enterprise_id=$1" + (type ? " AND record_type=$2" : "") + " ORDER BY updated_at DESC LIMIT " + limit,
        type ? [enterpriseId, type] : [enterpriseId],
      );
      return res.json(result.rows);
    } catch (error) { return marketingError(res, error); }
  });

  app.post("/api/marketing/records", isAuthenticated, async (req: any, res: any) => {
    const enterpriseId = marketingTenant(req, res); if (!enterpriseId) return;
    try {
      await ensureMarketingSchema();
      const body = req.body || {};
      const allowed = new Set(["opportunity","product","brand","campaign","social","growth","community","content","audience","lead","finance","analytics","agent","automation"]);
      const statuses = new Set(["draft","planned","active","paused","completed","archived"]);
      const type = String(body.type || "");
      const title = String(body.title || "").trim();
      const status = String(body.status || "planned");
      const payload = body.payload && typeof body.payload === "object" && !Array.isArray(body.payload) ? body.payload : {};
      if (!allowed.has(type) || !title || title.length > 180 || !statuses.has(status)) return res.status(400).json({ message: "Dados inválidos. Verifique tipo, título e status." });
      if (Buffer.byteLength(JSON.stringify(payload), "utf8") > 32768) return res.status(413).json({ message: "O conteúdo excede o limite de 32 KB." });
      const result = await neonPool!.query(
        "INSERT INTO aura_marketing_records (enterprise_id,actor_user_id,record_type,title,status,payload) VALUES ($1,$2,$3,$4,$5,$6::jsonb) RETURNING id,record_type AS type,title,status,payload,created_at AS \"createdAt\",updated_at AS \"updatedAt\"",
        [enterpriseId, Number((req.user as any).id), type, title, status, JSON.stringify(payload)],
      );
      return res.status(201).json(result.rows[0]);
    } catch (error) { return marketingError(res, error); }
  });

  app.patch("/api/marketing/records/:id", isAuthenticated, async (req: any, res: any) => {
    const enterpriseId = marketingTenant(req, res); if (!enterpriseId) return;
    try {
      await ensureMarketingSchema();
      const id = Number(req.params.id); if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ message: "Identificador inválido." });
      const body = req.body || {}; const sets: string[] = []; const params: any[] = [];
      if (Object.prototype.hasOwnProperty.call(body, "title")) {
        const title = String(body.title || "").trim(); if (!title || title.length > 180) return res.status(400).json({ message: "Título inválido." });
        params.push(title); sets.push("title=$" + params.length);
      }
      if (Object.prototype.hasOwnProperty.call(body, "status")) {
        const status = String(body.status || ""); if (!new Set(["draft","planned","active","paused","completed","archived"]).has(status)) return res.status(400).json({ message: "Status inválido." });
        params.push(status); sets.push("status=$" + params.length);
      }
      if (Object.prototype.hasOwnProperty.call(body, "payload")) {
        const payload = body.payload;
        if (!payload || typeof payload !== "object" || Array.isArray(payload) || Buffer.byteLength(JSON.stringify(payload), "utf8") > 32768) return res.status(400).json({ message: "Conteúdo inválido ou acima de 32 KB." });
        params.push(JSON.stringify(payload)); sets.push("payload=$" + params.length + "::jsonb");
      }
      if (!sets.length) return res.status(400).json({ message: "Nenhuma alteração informada." });
      sets.push("updated_at=NOW()"); params.push(id); const idParam = params.length; params.push(enterpriseId); const tenantParam = params.length;
      const result = await neonPool!.query(
        "UPDATE aura_marketing_records SET " + sets.join(",") + " WHERE id=$" + idParam + " AND enterprise_id=$" + tenantParam + " RETURNING id,record_type AS type,title,status,payload,created_at AS \"createdAt\",updated_at AS \"updatedAt\"",
        params,
      );
      if (!result.rows[0]) return res.status(404).json({ message: "Registro não encontrado." });
      return res.json(result.rows[0]);
    } catch (error) { return marketingError(res, error); }
  });

  app.delete("/api/marketing/records/:id", isAuthenticated, async (req: any, res: any) => {
    const enterpriseId = marketingTenant(req, res); if (!enterpriseId) return;
    try {
      await ensureMarketingSchema();
      const id = Number(req.params.id); if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ message: "Identificador inválido." });
      const result = await neonPool!.query("DELETE FROM aura_marketing_records WHERE id=$1 AND enterprise_id=$2 RETURNING id", [id, enterpriseId]);
      if (!result.rowCount) return res.status(404).json({ message: "Registro não encontrado." });
      return res.sendStatus(204);
    } catch (error) { return marketingError(res, error); }
  });

  registerMarketingAIRoutes(app, isAuthenticated, marketingTenant);
  registerTerminalRoutes(app, isAuthenticated);

  return httpServer;
}
