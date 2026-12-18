import { mcpResourceUrl } from "./cloud-run-url.js";
import type { Express } from "express";
import { createServer, type Server } from "http";
import { DatabaseStorage, storage } from "./storage";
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
import createMemoryStore from "memorystore";

const MemoryStore = createMemoryStore(session);
import { WebSocketServer, WebSocket } from "ws";
import passport from "passport";
import { Strategy as LocalStrategy } from "passport-local";
import { scrypt, randomBytes, timingSafeEqual } from "crypto";
import { promisify } from "util";
import multer from "multer";
import path from "path";
import fs from "fs";
import { verifyMcpAccessToken } from "./mcp-oauth";
import { neonPool } from "./neon-db.js";
import { ensureAuditTriggers, localSqlite } from "./db.js";
import { NeonSessionStore } from "./neon-session-store.js";
import { registerMarketingAIRoutes } from "./marketing-ai.js";
import { registerTerminalRoutes } from "./terminal/index.js";
import { registerAccountBranchesSqliteRoutes } from "./account-branches-sqlite";
import { registerMarketingSqliteRoutes } from "./marketing-sqlite";
import { registerCashierRoutes, validateSaleAgainstConfig } from "./cashier-sqlite";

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
  return normalizeRole(user) === "owner" || user?.__masterAccessAuthorized === true;
}

function isMasterAccount(user: any): boolean {
  return (
    normalizeRole(user) === "owner" ||
    String(user?.username || "").trim().toLowerCase() === "skelletu"
  );
}

const ACCOUNT_MODULE_KEYS = ["dashboard","cashier","finance","reports","inventory","fiscal","labels","monitoring","timeclock","master","account_branches","settings","marketing","variable_income"];
const ACCOUNT_ACTION_KEYS = ["view","create","edit","delete","approve","administer"];
function defaultSqlitePermissions(role: string): Record<string, Record<string, boolean>> {
  const permissions: any = Object.fromEntries(ACCOUNT_MODULE_KEYS.map((module) => [module,Object.fromEntries(ACCOUNT_ACTION_KEYS.map((action) => [action,false]))]));
  const normalized = String(role || "").toLowerCase();
  if (normalized === "owner") {
    for (const module of ACCOUNT_MODULE_KEYS) permissions[module] = Object.fromEntries(ACCOUNT_ACTION_KEYS.map((action) => [action,true]));
  } else if (normalized === "admin") {
    for (const module of ACCOUNT_MODULE_KEYS.filter((module) => !["master","account_branches"].includes(module))) {
      permissions[module] = {view:true,create:true,edit:true,delete:true,approve:true,administer:false};
    }
  } else if (normalized === "trader") {
    // Papel trader (Terminal Deriv nativo): só Renda Variável.
    permissions.dashboard = {view:true,create:false,edit:false,delete:false,approve:false,administer:false};
    permissions.variable_income = {view:true,create:true,edit:true,delete:true,approve:true,administer:false};
  } else {
    permissions.dashboard = {view:true,create:false,edit:false,delete:false,approve:false,administer:false};
    permissions.cashier = {view:true,create:true,edit:true,delete:false,approve:false,administer:false};
    permissions.timeclock = {view:true,create:true,edit:false,delete:false,approve:false,administer:false};
  }
  return permissions;
}
function parseSqlitePermissions(value: any, role: string): Record<string, any> {
  try {
    const parsed = typeof value === "string" ? JSON.parse(value) : value;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && Object.keys(parsed).length) return parsed;
  } catch {}
  return defaultSqlitePermissions(role);
}
function moduleForApiPath(pathname: string): string | null {
  const p = String(pathname || "").split("?")[0];
  if (p === "/api/auth/me" || p === "/api/auth/logout") return null;
  if (p.startsWith("/api/admin/account-branches")) return "account_branches";
  if (p.startsWith("/api/admin/monitoring")) return "monitoring";
  if (p.startsWith("/api/marketing")) return "marketing";
  if (p.startsWith("/api/terminal")) return "variable_income";
  if (p.startsWith("/api/time-clock") || p.startsWith("/api/auth/register-fingerprint")) return "timeclock";
  if (p.startsWith("/api/fiscal")) return "fiscal";
  if (p.startsWith("/api/labels")) return "labels";
  if (p.startsWith("/api/credit-internal/cashier")) return "cashier";
  if (p.startsWith("/api/credit-internal")) return "master";
  if (p === "/api/platform-state") return null; // estado do próprio usuário; auth na rota
  if (p.startsWith("/api/cashier") || p.startsWith("/api/payments/pix")) return "cashier";
  if (p.startsWith("/api/transactions") || p.startsWith("/api/finance") || p.startsWith("/api/financial")) return "finance";
  if (p.startsWith("/api/reports") || p.startsWith("/api/analytics")) return "reports";
  if (p.startsWith("/api/inventory") || p.startsWith("/api/products") || p.startsWith("/api/batches")) return "inventory";
  if (p.startsWith("/api/cash-register") || p.startsWith("/api/cash-registers") || p.startsWith("/api/sales") || p.startsWith("/api/services") || p.startsWith("/api/tickets") || p.startsWith("/api/queue") || p.startsWith("/api/menu-items") || p.startsWith("/api/categories")) return "cashier";
  if (p.startsWith("/api/settings") || p.startsWith("/api/profile") || p.startsWith("/api/enterprise")) return "settings";
  if (p.startsWith("/api/database") || p.startsWith("/api/db") || p.startsWith("/api/backup") || p.startsWith("/api/google-drive")) return "master";
  if (p.startsWith("/api/runtime") || p.startsWith("/api/observability") || p.startsWith("/api/audit")) return "monitoring";
  if (p.startsWith("/api/admin")) return "master";
  return null;
}
function actionForApiRequest(method: string, pathname: string): string {
  const p = String(pathname || "").toLowerCase();
  if (method === "DELETE" && p.includes("/suspended-sales/")) return "edit";
  if (/\/(cancel|cancelar)(\/|$)/.test(p)) return "administer";
  if (/(approve|review|authorize|emitir|emit-fiscal|suspend|reactivate|restore)/.test(p)) return "approve";
  if (method === "GET" || method === "HEAD") return "view";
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
  if (neonPool && neonOperational) {
    const result = await neonPool.query('SELECT id,name,status FROM enterprises WHERE id=$1 LIMIT 1',[numericId]);
    if (result.rows[0]) return result.rows[0];
  }
  return storage.getEnterprise(numericId);
}

import { eq, desc, asc, and, isNull, gte, lte, or } from "drizzle-orm";
import { db, dbLocal, getAllDatabases, auditDatabaseParity, tursoClient, persistLocalSqlite, neonOperational, neonSessionStoreReady, lastRestoredDriveCheckpointAt, restoreVerifiedMasterPasswordFromDriveArchives } from "./db";
import { insertFiscalSettingsSchema } from "../shared/schema";
import { getGoogleDriveBackupStatus, backupSqliteToGoogleDrive, requestDurableCheckpoint } from "./googleDriveBackup";
import { queueDurableRow, queueDurableRows, flushDurableRows, getDurabilityStatus } from "./durability";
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

export async function registerRoutes(
  httpServer: Server,
  app: Express
): Promise<Server> {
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

  // WebSocket for Label System — authenticated device pairing.
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  let windowsClient: WebSocket | null = null;
  let windowsLastSeenAt: number | null = null;
  const labelsWsToken = String(process.env.AURA_LABELS_WS_TOKEN || "").trim();

  function isValidLabelsToken(supplied: string): boolean {
    if (!labelsWsToken || !supplied) return false;
    const expected = Buffer.from(labelsWsToken, "utf8");
    const actual = Buffer.from(supplied, "utf8");
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }

  httpServer.on("upgrade", (request, socket, head) => {
    const pathname = String(request.url || "").split("?")[0];
    if (pathname !== "/ws/labels") return;

    const authorization = String(request.headers.authorization || "");
    const suppliedToken = authorization.replace(/^Bearer\\s+/i, "").trim();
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

    ws.on("message", (msg) => {
      if (registeredWindowsClient) return;
      try {
        const data = JSON.parse(msg.toString());
        if (data?.type !== "WINDOWS_HELLO") {
          ws.close(1008, "Handshake obrigatório");
          return;
        }
        registeredWindowsClient = true;
        const previousClient = windowsClient;
        windowsClient = ws; windowsLastSeenAt=Date.now();
        const _hb=setInterval(()=>{ if(ws.readyState!==WebSocket.OPEN){clearInterval(_hb);return;} if(windowsLastSeenAt&&Date.now()-windowsLastSeenAt>75000){ws.terminate();clearInterval(_hb);return;} try{ws.ping();}catch{} },30000); _hb.unref?.(); ws.on("pong",()=>{windowsLastSeenAt=Date.now();}); ws.on("close",()=>clearInterval(_hb));
        if (previousClient && previousClient !== ws && previousClient.readyState === WebSocket.OPEN) {
          previousClient.close(4001, "Substituído por uma conexão autenticada mais recente");
        }
        ws.send(JSON.stringify({ type: "HELLO_ACK", message: "Dispositivo autenticado e registrado" }));
        console.log("Windows Label App authenticated and connected");
      } catch {
        ws.close(1008, "Mensagem inválida");
      }
    });

    ws.on("close", () => {
      if (ws === windowsClient) {
        windowsClient = null;
        console.log("Windows Label App disconnected");
      }
    });
  });

  // Session & Auth Setup
  const sessionSecret = String(process.env.SESSION_SECRET || "").trim();
  if (process.env.NODE_ENV === "production" && sessionSecret.length < 32) {
    throw new Error("[SECURITY] SESSION_SECRET precisa conter pelo menos 32 caracteres em produção; segredo fixo conhecido foi removido.");
  }
  // Browser authentication must use the same authoritative SQLite database as user records.
  // Remote replicas (Neon/Turso) are deliberately excluded from the session hot path:
  // their quota, latency, or outages must never invalidate a valid browser login.
  const sessionStore = neonSessionStoreReady && neonPool
    ? new NeonSessionStore(neonPool)
    : new SqliteSessionStore(localSqlite, persistLocalSqlite);
  console.log(neonSessionStoreReady && neonPool
    ? "[SESSION] Shared persistent session store: Neon PostgreSQL."
    : "[SESSION] Local SQLite session store active; Neon session store unavailable.");
  app.use(
    session({
      store: sessionStore,
      secret: sessionSecret || "aura-local-development-only-secret",
      resave: false,
      saveUninitialized: false,
      cookie: {
        secure: isIsolatedQaRuntime && process.env.SESSION_COOKIE_SECURE === "false"
          ? false
          : process.env.NODE_ENV === "production" || process.env.SESSION_COOKIE_SECURE === "true",
        httpOnly: true,
        sameSite: "lax",
        maxAge: 30 * 24 * 60 * 60 * 1000,
      },
    })
  );

  app.use(passport.initialize());
  app.use(passport.session());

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
  localSqlite.exec("CREATE TABLE IF NOT EXISTS aura_account_controls(user_id INTEGER PRIMARY KEY,status TEXT NOT NULL DEFAULT 'active',permissions TEXT NOT NULL DEFAULT '{}',updated_by INTEGER,updated_at INTEGER NOT NULL DEFAULT 0)");
  app.use((req: any, res: any, next: any) => {
    if (!req.isAuthenticated?.() || !req.user) return next();
    const user = req.user as any;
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
      if (status === "suspended" && req.path !== "/api/auth/me" && req.path !== "/api/auth/logout") {
        return res.status(403).json({code:"ACCOUNT_SUSPENDED",message:"Conta suspensa. Procure a conta master."});
      }
      if (user.__masterAccessAuthorized === true) return next();
      const module = moduleForApiPath(req.path);
      if (!module) return next();
      if (/\/(cancel|cancelar)(\/|$)/i.test(req.path) && !isMasterAccount(user)) {
        return res.status(403).json({code:"MASTER_PASSWORD_REQUIRED",requiresMasterAuthorization:true,message:"Esta ação exige autorização temporária da Conta Mestre."});
      }
      const action = actionForApiRequest(String(req.method || "GET").toUpperCase(), req.path);
      if (!sqlitePermissionAllows(permissions, module, action)) {
        return res.status(403).json({code:"MODULE_PERMISSION_DENIED",module,action,message:"Sua conta não possui permissão para esta operação."});
      }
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

  // Label Printing Route
  app.post("/api/labels/print", async (req, res) => {
    if (!req.user) return res.sendStatus(401);
    const user = req.user as any;
    if (!isSystemOwner(user) && !(isIsolatedQaRuntime && hasAdminRole(user))) {
      return res.status(403).json({ error: "Acesso negado" });
    }

    if (!windowsClient || windowsClient.readyState !== WebSocket.OPEN) {
      return res.status(500).json({ error: "APP WINDOWS OFFLINE" });
    }

    windowsClient.send(JSON.stringify({
      type: "PRINT_LABEL",
      payload: req.body
    }));

    res.json({ status: "ENVIADO" });
  });

  app.get("/api/labels/status", async (req, res) => {
    if (!req.user) return res.sendStatus(401);
    const user = req.user as any;
    if (!isSystemOwner(user)) {
      return res.status(403).json({ error: "Acesso negado" });
    }

    res.json({ appConnected: !!windowsClient && windowsClient.readyState === WebSocket.OPEN, configured: !!labelsWsToken, lastSeenAt: windowsLastSeenAt });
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
    const user=req.user as any; if(!hasAdminRole(user)) return res.status(403).json({message:"Acesso restrito à gestão."});
    const { from, to } = dayBoundsSec(String(req.query.start||""), String(req.query.end||""));
    const where=["s.status='completed'"]; const params:any[]=[];
    // created_at pode estar em segundos (drizzle timestamp) ou ms (legado):
    // normaliza dividindo por 1000 quando o valor é grande demais p/ segundos.
    const norm="(CASE WHEN typeof(s.created_at)='text' THEN CAST(strftime('%s',s.created_at) AS INTEGER) WHEN s.created_at > 100000000000 THEN s.created_at/1000 ELSE s.created_at END)";
    if(from){params.push(from);where.push(norm+" >= ?");}
    if(to){params.push(to);where.push(norm+" <= ?");}
    try{
      const row=localRows("SELECT (SELECT COALESCE(SUM(s.total_amount),0) FROM sales s WHERE "+where.join(" AND ")+") revenue,(SELECT COALESCE(SUM(si.cost_total),0) FROM sales s JOIN sale_items si ON si.sale_id=s.id WHERE "+where.join(" AND ")+") cogs,(SELECT COUNT(*) FROM sales s JOIN sale_items si ON si.sale_id=s.id WHERE "+where.join(" AND ")+") tracked_items",[...params,...params,...params])[0]||{};
      const stock=localRows("SELECT COALESCE(SUM(CASE WHEN lower(COALESCE(cost_price_unit,'unit'))='package' THEN quantity*cost_price/MAX(COALESCE(package_quantity,1),0.000001) ELSE quantity*cost_price END),0) v FROM batches WHERE quantity>0")[0]||{};
      const legacy=localRows("SELECT COALESCE(SUM(quantity*cost_price),0) v FROM inventory WHERE quantity>0")[0]||{};
      return res.json({revenue:Number(row.revenue||0),salesGross:Number(row.revenue||0),cogs:Number(row.cogs||0),grossProfit:Number(row.revenue||0)-Number(row.cogs||0),trackedItems:Number(row.tracked_items||0),inventoryValue:Math.round(Number(stock.v||0)+Number(legacy.v||0)),source:"sqlite-local"});
    }catch(e:any){console.error("[COGS]",e?.message||e);return res.status(500).json({message:"Falha ao calcular lucro bruto."});}
  });
  app.get("/api/audit/events", isAuthenticated, async (req: any, res: any) => {
    const user = req.user as any;
    if (!hasAdminRole(user)) return res.status(403).json({ message: "Acesso restrito à gestão." });
    // Auditoria local: audit_events do SQLite (occurred_at em ms; registros
    // legados em segundos são normalizados). Sem Neon no caminho de leitura.
    try { localSqlite.exec("CREATE TABLE IF NOT EXISTS audit_events (id INTEGER PRIMARY KEY AUTOINCREMENT, enterprise_id INTEGER, actor_user_id INTEGER, action TEXT NOT NULL, module TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id TEXT, status TEXT NOT NULL DEFAULT 'active', occurred_at INTEGER NOT NULL, details TEXT, old_data TEXT, new_data TEXT, ip_address TEXT, user_agent TEXT)"); } catch {}
    const params:any[]=[]; const where:string[]=[];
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
        const legacy=localRows("SELECT 'sales' entityType, id entityId, 'legacy_create' action, 'caixa' module, status, (CASE WHEN created_at < 100000000000 THEN created_at*1000 ELSE created_at END) occurredAt FROM sales UNION ALL SELECT 'transactions', id, 'legacy_create', 'financeiro', 'active', (CASE WHEN created_at < 100000000000 THEN created_at*1000 ELSE created_at END) FROM transactions UNION ALL SELECT 'products', id, 'legacy_create', 'estoque', 'active', (CASE WHEN created_at < 100000000000 THEN created_at*1000 ELSE created_at END) FROM products ORDER BY occurredAt DESC LIMIT "+limit);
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
    const driveBackup = getGoogleDriveBackupStatus();
    const checkpointCandidates = [
      driveBackup.lastSuccessfulBackupAt,
      lastRestoredDriveCheckpointAt,
    ].filter((value): value is number => typeof value === "number" && Number.isFinite(value));
    const lastSuccessfulBackupAt = checkpointCandidates.length
      ? Math.max(...checkpointCandidates)
      : null;
    const checkpointAgeMs = lastSuccessfulBackupAt !== null
      ? Math.max(0, Date.now() - lastSuccessfulBackupAt)
      : null;
    const { getReplicaSyncStatus } = await import("./replicaSync.js");
    const replicas = getReplicaSyncStatus();
    const production = process.env.NODE_ENV === "production";
    const checkpointFresh = driveBackup.available && checkpointAgeMs !== null && checkpointAgeMs <= 600000;

    // SQLite/Google Drive is authoritative. A secondary Neon/Supabase outage or
    // an active replica cycle must never mark the primary database as unavailable.
    if (checkpointFresh) {
      return res.json({
        status: "online",
        provider: "google-drive-sqlite",
        durable: true,
        workingDatabase: "sqlite-memory",
        lastSuccessfulBackupAt,
        checkpointAgeMs,
        checkpointFreshnessLimitMs: 600000,
        durableCheckpointPending: (driveBackup as any).durableCheckpointPending ?? null,
        durableWriteGeneration: (driveBackup as any).durableWriteGeneration ?? null,
        checkpointedGeneration: (driveBackup as any).checkpointedGeneration ?? null,
        ...getDurabilityStatus(),
        lastError: driveBackup.lastErrorMessage,
        replicas,
        message: (replicas as any).stale
          ? `SQLite principal ativo; checkpoint íntegro no Google Drive; réplicas atrasadas (Supabase ${(replicas as any).supabaseAgeMs==null?"nunca":Math.round((replicas as any).supabaseAgeMs/60000)+"min"}, Neon ${(replicas as any).neonAgeMs==null?"nunca":Math.round((replicas as any).neonAgeMs/60000)+"min"}).`
          : replicas.pendingSupabase || replicas.pendingNeon
            ? "SQLite principal ativo; checkpoint íntegro no Google Drive; réplicas secundárias em sincronização."
            : "SQLite principal ativo; checkpoint íntegro confirmado no Google Drive e réplicas sincronizadas.",
        lastAction: req.isAuthenticated?.() ? (storage.getLastAction ? storage.getLastAction() : "Sistema ocioso") : undefined,
        timestamp: Date.now(),
      });
    }

    return res.status(production ? 503 : 200).json({
      status: production ? "degraded" : "online",
      provider: "google-drive-sqlite",
      durable: false,
      lastSuccessfulBackupAt,
      checkpointAgeMs,
      checkpointFreshnessLimitMs: 600000,
      durableCheckpointPending: (driveBackup as any).durableCheckpointPending ?? null,
      durableWriteGeneration: (driveBackup as any).durableWriteGeneration ?? null,
      checkpointedGeneration: (driveBackup as any).checkpointedGeneration ?? null,
      ...getDurabilityStatus(),
      lastError: driveBackup.lastErrorMessage,
      replicas,
      message: "O último checkpoint íntegro do SQLite no Google Drive está ausente ou ultrapassou a janela de segurança de 10 minutos.",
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

      if (neonPool && neonOperational) {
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
      secure: process.env.NODE_ENV === "production" || process.env.SESSION_COOKIE_SECURE === "true",
    };
    const clearSessionCookie = () => res.clearCookie("connect.sid", cookieOptions);

    req.logout((logoutError) => {
      if (logoutError) {
        clearSessionCookie();
        return res.status(500).json({ message: "Não foi possível encerrar a autenticação." });
      }

      if (!req.session) {
        clearSessionCookie();
        return res.json({ message: "Logout successful" });
      }

      req.session.destroy((destroyError: any) => {
        clearSessionCookie();
        if (destroyError) {
          console.error("[AUTH] Session destruction failed during logout:", destroyError?.message || destroyError);
          return res.status(500).json({ message: "A autenticação foi removida do navegador, mas não foi possível confirmar a exclusão da sessão no servidor." });
        }
        return res.json({ message: "Logout successful" });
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

  app.get(api.auth.me.path, isAuthenticated, async (req, res) => {
    const user: any = req.user;
    const _now=Date.now(); if(_now-Number((req.session as any).lastSeenTouch||0)>300000){(req.session as any).lastSeenTouch=_now; void storage.logUserSession({userId:user.id,type:"access",ipAddress:req.ip,userAgent:req.get("user-agent")}).catch(()=>{});}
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
      return res.status(201).json(toPublicUser(newUser));
    } catch (err: any) {
      console.error("[ACCOUNT-BRANCHES] Employee creation failed:", err?.message || err);
      return res.status(500).json({ message: "Não foi possível criar a conta subordinada." });
    }
  });

  // Cadastro de usuário trader do terminal (ex.: sócio). E-mail único e
  // obrigatório; login por e-mail + senha; papel trader só enxerga Renda
  // Variável e só as próprias credenciais/operações (isolamento por user_id).
  app.post("/api/admin/register-trader", isAuthenticated, async (req, res) => {
    const user = req.user as any;
    if (!hasAdminRole(user)) return res.status(403).json({ message: "Apenas administradores podem cadastrar traders." });
    if (!neonPool || !neonOperational) return res.status(503).json({ message: "Banco de dados indisponível para criar contas." });
    try {
      const schema = z.object({
        email: z.string().trim().toLowerCase().email().max(160),
        password: z.string().min(8).max(128),
        username: z.string().trim().min(3).max(32).regex(/^[a-zA-Z0-9._-]+$/).optional(),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ message: "Informe e-mail válido e senha com pelo menos 8 caracteres." });
      const email = parsed.data.email;
      const existing = await getAuthoritativeUserByUsername(email);
      if (existing) return res.status(409).json({ message: "Este e-mail já está em uso." });
      const baseUsername = (parsed.data.username || email.split("@")[0]).toLowerCase().replace(/[^a-z0-9._-]/g, "").slice(0, 32) || "trader";
      let username = baseUsername;
      for (let i = 2; await getAuthoritativeUserByUsername(username); i++) username = `${baseUsername}${i}`.slice(0, 32);
      const hashed = await hashPassword(parsed.data.password);
      const nextIdResult = await neonPool.query("SELECT nextval(pg_get_serial_sequence('public.users','id')) AS id");
      const newId = Number(nextIdResult.rows[0]?.id);
      if (!Number.isSafeInteger(newId) || newId <= 0) throw new Error("Não foi possível reservar um ID para a nova conta.");
      const inserted = await neonPool.query(
        `INSERT INTO users (id,username,email,password,role,enterprise_id)
         VALUES ($1,$2,$3,$4,'trader',NULL)
         RETURNING id,username,email,role,enterprise_id AS "enterpriseId"`,
        [newId, username, email, hashed],
      );
      const newUser = inserted.rows[0];
      const permissions = defaultSqlitePermissions("trader");
      await neonPool.query(
        "INSERT INTO aura_account_controls (user_id,status,permissions,updated_by) VALUES ($1,'active',$2::jsonb,$3) ON CONFLICT (user_id) DO UPDATE SET status='active',permissions=EXCLUDED.permissions,updated_by=EXCLUDED.updated_by,updated_at=NOW()",
        [newUser.id, JSON.stringify(permissions), Number(user.id)],
      );
      try {
        localSqlite.exec(
          "INSERT OR IGNORE INTO aura_account_controls(user_id,status,permissions,updated_by,updated_at) VALUES (?,?,?,?,?)",
          [Number(newUser.id), "active", JSON.stringify(permissions), Number(user.id), Date.now()],
        );
      } catch (mirrorError: any) {
        console.warn("[TERMINAL] Trader controls mirror deferred:", mirrorError?.message || mirrorError);
      }
      return res.status(201).json(toPublicUser(newUser));
    } catch (err: any) {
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
        .replace(/\p{Diacritic}/gu, "")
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
        .replace(/\p{Diacritic}/gu, "")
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

  const accountModules = ["dashboard","cashier","finance","reports","inventory","fiscal","labels","monitoring","timeclock","master","account_branches","settings","marketing","variable_income"];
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
          const permissions: any = JSON.parse(JSON.stringify(defaultAccountPermissions));
          if (String(account.role).toLowerCase() === "owner") {
            for (const module of accountModules) permissions[module] = { view:true,create:true,edit:true,delete:true,approve:true,administer:true };
          } else if (String(account.role).toLowerCase() === "admin") {
            for (const module of accountModules.filter((name) => !["master","account_branches"].includes(name))) {
              permissions[module] = { view:true,create:true,edit:true,delete:true,approve:true,administer:false };
            }
          } else {
            permissions.dashboard = { view:true,create:false,edit:false,delete:false,approve:false,administer:false };
            permissions.cashier = { view:true,create:true,edit:true,delete:false,approve:false,administer:false };
            permissions.timeclock = { view:true,create:true,edit:false,delete:false,approve:false,administer:false };
          }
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

      const permissions = {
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
      password: z.string().regex(/^\d{4}$/, "A senha deve conter exatamente 4 dígitos."),
      accountType: z.enum(["staff","master"]),
      email: z.string().email().optional().or(z.literal("")),
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ message: "Dados inválidos. Usuário deve ter 3–32 caracteres e senha de exatamente 4 dígitos." });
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
      const role = parsed.data.accountType === "master" ? "owner" : "barber";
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
      role: z.enum(["barber","admin","owner"]).optional(),
      username: z.string().trim().min(3).max(32).regex(/^[a-zA-Z0-9._-]+$/).optional(),
      email: z.string().email().optional().or(z.literal("")),
      password: z.string().regex(/^\d{4}$/, "A senha deve conter exatamente 4 dígitos.").optional(),
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ message: "Alteração inválida." });
    try {
      const target = await getAuthoritativeUserById(targetId);
      if (!target) return res.status(404).json({ message: "Conta não encontrada." });
      if (Number(target.enterpriseId) !== Number(actor.enterpriseId)) return res.status(403).json({ message: "A conta pertence a outro estabelecimento." });
      if (String(target.username).trim().toLowerCase() === "skelletu") return res.status(403).json({ message: "A conta raiz do sistema possui proteção adicional." });
      if (parsed.data.role === "owner" && !isSystemOwner(actor)) return res.status(403).json({ message: "Somente master pode conceder privilégio master." });
      if (parsed.data.username) {
        const duplicate = await neonPool.query("SELECT id FROM users WHERE LOWER(username)=LOWER($1) AND id<>$2 LIMIT 1",[parsed.data.username.toLowerCase(),targetId]);
        if (duplicate.rows.length) return res.status(409).json({ message: "Nome de usuário já utilizado." });
      }
      const prior = await neonPool.query("SELECT status,permissions FROM aura_account_controls WHERE user_id=$1",[targetId]);
      const currentStatus = parsed.data.status || prior.rows[0]?.status || "active";
      let currentPermissions: any = parsed.data.permissions || (parsed.data.role && parsed.data.role !== target.role && parsed.data.role !== "owner" ? defaultAccountPermissions : prior.rows[0]?.permissions || defaultAccountPermissions);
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
    if (!req.isAuthenticated()) return res.status(401).json({ message: "Unauthorized" });
    const user = req.user as any;
    // This flag is request-scoped. It allows legacy route-level admin guards to
    // coexist with the granular Neon RBAC check below without granting global
    // administrator privileges to subordinate accounts.
    user.__scopedAdminAuthorized = false;
    if (isSystemOwner(user)) {
      if (req.method !== "GET" && typeof auditAccountAction === "function") await auditAccountAction(req, Number(user.id), "module.master.mutation", { path:String(req.path || "") });
      return next();
    }
    // A valid master password temporarily elevates only this authenticated session.
    // Keep account suspension checks in the earlier global middleware.
    if (user.__masterAccessAuthorized === true) {
      if (req.method !== "GET" && typeof auditAccountAction === "function") {
        await auditAccountAction(req, Number(user.id), "module.master_override.mutation", { path:String(req.path || "") });
      }
      return next();
    }

    const path = String(req.path || "");
    const method = String(req.method || "GET").toUpperCase();
    const module = path.startsWith("/api/renda-variavel") ? "variable_income"
      : path.startsWith("/api/admin/monitoring") ? "monitoring"
      : path.startsWith("/api/admin/account-branches") || path.startsWith("/api/admin/register-barber") ? "account_branches"
      : path.startsWith("/api/admin/time-clock") || path.startsWith("/api/time-clock") || path.startsWith("/api/auth/register-fingerprint") ? "timeclock"
      : path.startsWith("/api/fiscal") ? "fiscal"
      : path.startsWith("/api/inventory") || path.startsWith("/api/products") || path.startsWith("/api/batches") ? "inventory"
      : path.startsWith("/api/cash-register") || path.startsWith("/api/sales") ? "cashier"
      : path.startsWith("/api/transactions") ? "finance"
      : path.startsWith("/api/marketing") ? "marketing"
      : path.startsWith("/api/labels") ? "labels"
      : path.startsWith("/api/my-enterprises") || path.startsWith("/api/settings") || path.startsWith("/api/backup") || path.startsWith("/api/windows") ? "settings"
      : path.startsWith("/api/services") || path.startsWith("/api/queue") ? "dashboard"
      : null;
    if (!module) return next();
    if (!neonPool || !neonOperational) return process.env.NODE_ENV === "production" && !isIsolatedQaRuntime ? res.status(503).json({ message: "Validação de permissões indisponível; acesso bloqueado por segurança." }) : next();

    const isApprovalAction = ["/cancel", "/emit-fiscal", "/emitir", "/approve", "/restore"].some((part) => path.includes(part));
    const isPostEditAction = ["/close", "/adjust", "/deduct", "/restock", "/swap-codigo", "/zero-quantities", "/settings"].some((part) => path.includes(part));
    const action = method === "GET" ? "view" : method === "DELETE" ? "delete" : isApprovalAction ? "approve" : method === "POST" && isPostEditAction ? "edit" : method === "POST" ? "create" : "edit";
    try {
      const result = await neonPool.query("SELECT status,permissions FROM aura_account_controls WHERE user_id=$1",[Number(user.id)]);
      const control = result.rows[0];
      if (control?.status === "suspended") return res.status(403).json({ message: "Conta suspensa. Procure o administrador." });
      let allowed = false;
      if (control?.permissions) {
        const grant = control.permissions[module] || {};
        if (grant.access === "none") allowed = false;
        else if (grant.access === "view") allowed = action === "view";
        else if (grant.access === "full") allowed = true;
        else allowed = grant.administer === true || grant[action] === true;
      } else {
        const role = String(user.role || "").toLowerCase();
        if (role === "admin") allowed = !["master","account_branches"].includes(module);
        else if (role === "barber") allowed = (module === "dashboard" && action === "view") || (module === "cashier" && ["view","create"].includes(action)) || (module === "timeclock" && ["view","create"].includes(action));
      }
      if (!allowed) return res.status(403).json({
        code: "MASTER_PASSWORD_REQUIRED",
        message: "Esta ação não está liberada para esta conta. Informe a senha da conta master para autorizar temporariamente.",
        module,
        action,
      });
      // Downstream handlers historically use hasAdminRole() for the same
      // administrative endpoints. Mark only this already-authorized request so
      // those guards do not accidentally block a valid scoped subordinate.
      user.__scopedAdminAuthorized = true;
      if (method !== "GET") await auditAccountAction(req, Number(user.id), `module.${module}.${action}`, { path });
      return next();
    } catch (error: any) {
      console.error("[RBAC] permission check failed:", error?.message || error);
      return res.status(503).json({ message: "Não foi possível validar as permissões da conta." });
    }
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

  // AUDITORIA 18/12 P0 (main 178e301): nunca devolver segredo fiscal (PFX/senha/CSC).
  const maskFiscalSecrets = (v: any) => v ? { ...v, certificadoA1: v.certificadoA1 ? "***" : v.certificadoA1, certificadoSenha: v.certificadoSenha ? "***" : v.certificadoSenha, cscToken: v.cscToken ? "***" : v.cscToken, hasCertificadoA1: Boolean(v.certificadoA1), hasCscToken: Boolean(v.cscToken) } : v;
  app.get("/api/fiscal/settings", isAuthenticated, async (req, res) => {
    const user = req.user as any;
    if (!hasAdminRole(user)) return res.status(403).json({ message: "Acesso restrito" });
    const settings = await storage.getFiscalSettings(user.enterpriseId);
    if (!settings) {
      // Pré-preenche com os dados já cadastrados no estabelecimento
      const enterprise = await storage.getEnterprise(user.enterpriseId);
      const defaultSettings = {
        enterpriseId: user.enterpriseId,
        razaoSocial: enterprise?.name ?? "",
        nomeFantasia: enterprise?.name ?? "",
        cnpj: enterprise?.taxId ?? "",
        inscricaoEstadual: "",
        logradouro: enterprise?.address ?? "",
        numero: "",
        bairro: "",
        municipio: enterprise?.city ?? "",
        codigoIbge: "",
        uf: enterprise?.state ?? "SP",
        cep: "",
        regimeTributario: "1",
        ambiente: "homologacao",
        simulacaoReal: false
      };
      const created = await storage.upsertFiscalSettings(defaultSettings as any);
      return res.json(maskFiscalSecrets(created));
    }
    // Se já existe mas campos estão vazios, sincroniza com dados do estabelecimento
    // Verifica cada campo individualmente para não sobrescrever dados que o usuário preencheu manualmente
    const enterprise = await storage.getEnterprise(user.enterpriseId);
    if (enterprise) {
      const needsSync =
        (!settings.cnpj && enterprise.taxId) ||
        (!settings.razaoSocial && enterprise.name) ||
        (!settings.nomeFantasia && enterprise.name) ||
        (!settings.logradouro && enterprise.address) ||
        (!settings.municipio && enterprise.city) ||
        (!settings.uf && enterprise.state);

      if (needsSync) {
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
    const user = req.user as any;
    if (!hasAdminRole(user)) return res.status(403).json({ message: "Acesso restrito" });
    try {
      const enterpriseId = user.enterpriseId || 1;
      const currentSettings = await storage.getFiscalSettings(enterpriseId);
      
      const incoming = { ...(req.body || {}) };
      for (const k of ["certificadoA1","certificadoSenha","cscToken"]) if (incoming[k] === "***") delete incoming[k];
      const dataToParse = { 
        ...currentSettings,
        ...incoming, 
        enterpriseId: enterpriseId
      };
      
      // Ensure specific fields have correct types for Zod
      if (dataToParse.ultimoNumeroNfce !== undefined) dataToParse.ultimoNumeroNfce = Number(dataToParse.ultimoNumeroNfce);
      if (dataToParse.serieNfce !== undefined) dataToParse.serieNfce = Number(dataToParse.serieNfce);
      if (dataToParse.simulacaoReal !== undefined) dataToParse.simulacaoReal = !!dataToParse.simulacaoReal;

      const data = insertFiscalSettingsSchema.parse(dataToParse);
      const settings = await storage.upsertFiscalSettings(data);
      res.json(maskFiscalSecrets(settings));
    } catch (err) {
      console.error("Erro ao salvar configurações fiscais:", err);
      res.status(400).json({ message: "Dados fiscais inválidos" });
    }
  });

  app.get("/api/fiscal/logs", isAuthenticated, async (req, res) => {
    const user = req.user as any;
    if (!hasAdminRole(user)) return res.status(403).json({ message: "Acesso restrito" });
    const logs = await storage.getLogsFiscais(user.enterpriseId);
    res.json(logs);
  });

  app.post("/api/fiscal/emitir/:saleId", isAuthenticated, async (req, res) => {
    const user = req.user as any;
    const saleId = Number(req.params.saleId);
    
    try {
      if (!hasAdminRole(user)) return res.status(403).json({ message: "Acesso restrito a administradores." });
      const sale = await storage.getSale(saleId);
      if (!sale) return res.status(404).json({ message: "Venda não encontrada" });
      if (!isSystemOwner(user)) {
        const saleOwner = sale.userId ? await storage.getUser(Number(sale.userId)) : undefined;
        if (!saleOwner || Number(saleOwner.enterpriseId) !== Number(user.enterpriseId)) {
          return res.status(404).json({ message: "Venda não encontrada" });
        }
      }
      
      if (sale.status === "simulation") {
        const nfceData = await storage.createNfce({
          saleId,
          numero: Math.floor(Math.random() * 1000000),
          serie: 1,
          chaveAcesso: "SIMULACAO" + Math.random().toString(36).substring(7).toUpperCase(),
          status: "simulated",
          valorTotal: sale.totalAmount,
          dataEmissao: new Date(),
        });

        // Update sale to reflected simulated status if not already
        if (sale.fiscalStatus !== "simulated") {
          await storage.updateSaleFiscal(saleId, {
            fiscalStatus: "simulated",
            fiscalKey: nfceData.chaveAcesso,
            fiscalType: "NFCe"
          });
        }

        return res.json({ success: true, key: nfceData.chaveAcesso, nfce: nfceData, simulado: true });
      }

      if (sale.fiscalStatus === "authorized") {
        return res.status(400).json({ message: "NFC-e já emitida para esta venda" });
      }

      const [enrichedItems, salePayments, settings] = await Promise.all([
        storage.getSaleItemsWithNames(saleId),
        storage.getPayments(saleId),
        storage.getFiscalSettings(user.enterpriseId)
      ]);
      
      if (!settings) {
        return res.status(400).json({ message: "Configurações fiscais não encontradas" });
      }

      // Add payments to sale object for XML generation
      const saleWithPayments = { ...sale, payments: salePayments };

      // 1. Validar NCM/CFOP (aviso, não bloqueia — usa fallback no XML)
      for (const item of enrichedItems) {
        if (!item.ncm || !item.cfop) {
          console.warn(`[FISCAL] Item ${item.itemId} (${item.name}) sem NCM/CFOP — usando fallback 00000000/5102`);
        }
      }

      const { generateNFCeXML, signXML, transmitToSefaz, generateChaveAcesso, generateQRCode } = await import("./fiscal/nfce");
      
      // 2. Gerar número sequencial
      const nNF = await storage.getNextNfceNumber(user.enterpriseId);
      
      // 3. Gerar Chave de Acesso
      const chave = generateChaveAcesso(settings, nNF);

      // 4. Gerar XML com itens enriquecidos (nome, NCM, CFOP)
      const xml = generateNFCeXML(saleWithPayments, enrichedItems, settings, nNF, chave);
      
      // 5. Assinar XML (real se tiver certificado, simulado se não tiver)
      const xmlSigned = await signXML(xml, settings);
      
      // 6. Transmitir — simulacaoReal força bypass mesmo com certificado
      let result;
      if (settings.simulacaoReal) {
        console.log("[FISCAL] simulacaoReal=true — bypass SEFAZ, protocolo local");
        result = {
          success: true,
          protocol: "SIM" + Math.floor(Math.random() * 1000000000),
          key: chave,
          cStat: "100",
          xMotivo: "Simulação Real Autorizada (configuração ativa)"
        };
      } else {
        result = await transmitToSefaz(xmlSigned, settings);
      }
      
      if (result.success) {
        const qrCode = generateQRCode(chave, settings);
        const fiscalStatus = (settings.simulacaoReal || result.simulado) ? "simulated" : "authorized";
        
        const nfceData = await storage.createNfce({
          saleId,
          numero: nNF,
          serie: settings.serieNfce,
          chaveAcesso: chave,
          xmlEnviado: xml,
          xmlAutorizado: xmlSigned,
          protocolo: result.protocol,
          status: fiscalStatus,
          valorTotal: sale.totalAmount,
          dataEmissao: new Date(),
        });

        await storage.updateSaleFiscal(saleId, {
          fiscalStatus,
          fiscalKey: chave,
          fiscalXml: xmlSigned,
          fiscalType: "NFCe"
        });

        // Retorna dados completos para impressão do DANFE
        const saleData = {
          ...sale,
          items: enrichedItems,
          payments: salePayments,
          customerName: sale.customerName,
          customerTaxId: sale.customerTaxId,
        };

        res.json({ success: true, key: chave, nfce: { ...nfceData, qrCode }, qrCode, saleData });
      } else {
        await storage.updateSaleFiscal(saleId, {
          fiscalStatus: "rejected",
          fiscalError: result.xMotivo
        });
        res.status(400).json({ message: result.xMotivo, cStat: result.cStat });
      }
    } catch (err: any) {
      console.error("Erro na emissão fiscal:", err);
      await storage.updateSaleFiscal(saleId, {
        fiscalStatus: "error",
        fiscalError: err.message
      });
      res.status(500).json({ message: err.message || "Erro na emissão fiscal" });
    }
  });

  app.get("/api/fiscal/history", isAuthenticated, async (req, res) => {
    const user = req.user as any;
    if (!hasAdminRole(user)) return res.status(403).json({ message: "Acesso restrito" });
    const history = await storage.getNfceHistory(user.enterpriseId);
    res.json(history);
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

  // Inventory API
  app.post("/api/inventory", isAuthenticated, async (req, res) => {
    try {
      const body = { ...req.body };
      // Trata a conversão de string de data para objeto Date se necessário
      if (body.expiryDate && typeof body.expiryDate === 'string') {
        body.expiryDate = new Date(body.expiryDate);
      }
      
      // Se costPrice ou salePrice vierem como string com vírgula ou ponto decimal, tratamos aqui
      if (typeof body.costPrice === 'string') {
        body.costPrice = Math.round(Number(body.costPrice.replace(',', '.')) * 100);
      }
      if (typeof body.salePrice === 'string') {
        body.salePrice = Math.round(Number(body.salePrice.replace(',', '.')) * 100);
      }

      const item = await storage.upsertInventory(body);
      res.json(item);
    } catch (err) {
      console.error("Erro no upsert de inventário:", err);
      if (err instanceof z.ZodError) {
        res.status(400).json({ message: err.issues[0].message });
      } else {
        res.status(500).json({ message: "Erro ao atualizar estoque" });
      }
    }
  });

  app.get("/api/inventory", isAuthenticated, async (req, res) => {
    const items = await storage.getInventory();
    // Garantir que o campo imageUrl esteja preenchido corretamente no retorno
    const normalizedItems = items.map(item => ({
      ...item,
      imageUrl: item.imageUrl || (item as any).image_url || null
    }));
    res.json(normalizedItems);
  });

  app.get("/api/inventory/barcode/:barcode", isAuthenticated, async (req, res) => {
    try {
      const item = await storage.getInventoryItemByBarcode(req.params.barcode);
      if (!item) return res.status(404).json({ message: "Produto não encontrado" });
      res.json(item);
    } catch (err) {
      res.status(500).json({ message: "Erro ao buscar produto" });
    }
  });

  app.delete("/api/inventory/:id", isAuthenticated, async (req, res) => {
    try {
      await storage.deleteInventoryItem(Number(req.params.id));
      res.status(204).send();
    } catch (err) {
      console.error("Erro ao deletar item do estoque:", err);
      res.status(500).json({ message: "Erro ao deletar item do estoque" });
    }
  });

  app.post("/api/inventory/:id/restock", isAuthenticated, async (req, res) => {
    try {
      const id = Number(req.params.id);
      const { quantity, unit, itemsPerUnit, costPrice, expiryDate } = req.body;

      if (!quantity || quantity <= 0) {
        return res.status(400).json({ message: "Quantidade deve ser maior que zero" });
      }

      const restockData = {
        quantity: parseInt(quantity),
        unit: unit || undefined,
        itemsPerUnit: itemsPerUnit ? parseInt(itemsPerUnit) : undefined,
        costPrice: costPrice ? Math.round(Number(String(costPrice).replace(',', '.')) * 100) : undefined,
        expiryDate: expiryDate ? new Date(expiryDate) : undefined
      };

      const item = await storage.restockInventory(id, restockData);
      res.json(item);
    } catch (err: any) {
      console.error("Erro na reposição de estoque:", err);
      res.status(500).json({ message: err.message || "Erro ao fazer reposição de estoque" });
    }
  });

  app.get("/api/inventory/:id/restocks", isAuthenticated, async (req, res) => {
    try {
      const id = Number(req.params.id);
      const restocks = await storage.getInventoryRestocks(id);
      res.json(restocks);
    } catch (err: any) {
      console.error("Erro ao buscar reposições:", err);
      res.status(500).json({ message: err.message || "Erro ao buscar reposições" });
    }
  });

  app.get("/api/inventory-restocks", isAuthenticated, async (req, res) => {
    try {
      const restocks = await storage.getAllInventoryRestocks();
      res.json(restocks);
    } catch (err: any) {
      console.error("Erro ao buscar todas as reposições:", err);
      res.status(500).json({ message: err.message || "Erro ao buscar reposições" });
    }
  });

  // ─── Produto → Lotes API ────────────────────────────────────────────────────

  app.get("/api/products", isAuthenticated, async (req, res) => {
    try {
      const { q } = req.query;
      const items = q
        ? await storage.searchProducts(q as string)
        : await storage.getProducts();
      // Estoque legado (inventory/menu) é dado real da plataforma: se a
      // tabela products está vazia mas o legado tem itens, a tela de Estoque
      // reflete o legado em vez de mostrar 0 produtos com o banco cheio.
      if (!q && items.length === 0) {
        const legacy = await storage.getInventory();
        if (legacy.length > 0) {
          return res.json(legacy.map((i: any) => ({
            id: i.id, name: i.customName || i.name || ("Item #" + i.id),
            brand: null, category: i.category ?? null, flavor: null,
            unit: i.unit || "Unidade", weight: null, description: null,
            imageUrl: i.imageUrl || i.image_url || null,
            minStock: i.minStock ?? 5, salePrice: i.salePrice ?? null,
            salePriceUnit: "unit", packageQuantity: 1, emLiquidacao: false,
            ncm: null, cfop: null, codigoBalanca: i.codigoBalanca ?? null,
            codigoProduto: null, totalQuantity: i.quantity ?? 0,
            nearestExpiry: i.expiryDate ?? null, batchSkus: i.barcode ? [i.barcode] : [],
            _source: "legacy-inventory",
          })));
        }
      }
      res.json(items);
    } catch (err: any) {
      res.status(500).json({ message: err.message || "Erro ao listar produtos" });
    }
  });

  // Produtos+lotes achatados para o caixa — cada lote vira um item vendável
  app.get("/api/products/cashier-items", isAuthenticated, async (req, res) => {
    try {
      const prods = await storage.getProducts();
      const result: any[] = [];
      for (const prod of prods) {
        const batchList = await storage.getProductBatches(prod.id);
        if (batchList.length === 0) continue;
        for (const batch of batchList) {
          if (batch.quantity <= 0) continue;
          const variantLabel = batch.variantName || batch.batchNumber || null;
          const name = variantLabel ? `${prod.name} – ${variantLabel}` : prod.name;
          result.push({
            id: 500000 + batch.id,          // ID único sem colisão com menu/inventory
            _source: "product-batch",
            _productId: prod.id,
            _batchId: batch.id,
            name,
            price: batch.salePriceUnit === "package" && prod.unit === "kg" && Number(batch.packageQuantity) > 0
              ? Math.round((batch.salePrice ?? prod.salePrice ?? 0) / Number(batch.packageQuantity))
              : (batch.salePrice ?? prod.salePrice ?? 0),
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
            quantity: batch.quantity,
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
      if (!product) return res.status(404).json({ message: "Produto não encontrado" });
      res.json(product);
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  });

  // Busca produto/variante por SKU (código interno da variante)
  app.get("/api/products/sku/:sku", isAuthenticated, async (req, res) => {
    try {
      const product = await storage.findProductByVariantSku(req.params.sku);
      if (!product) return res.status(404).json({ message: "Variante não encontrada pelo SKU informado" });
      res.json(product);
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  });

  app.get("/api/products/snapshot", isAuthenticated, async (req, res) => {
    try {
      const user = req.user as any;
      if (!hasAdminRole(user)) return res.status(403).json({ message: "Acesso restrito a administradores" });
      const snapshot = await storage.getLatestStockSnapshot();
      res.json(snapshot);
    } catch (err: any) {
      res.status(500).json({ message: err.message || "Erro ao buscar snapshot" });
    }
  });


  app.get("/api/products/:id", isAuthenticated, async (req, res) => {
    try {
      const p = await storage.getProduct(Number(req.params.id));
      if (!p) return res.status(404).json({ message: "Produto não encontrado" });
      res.json(p);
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
      // Update displaced product's code
      await storage.updateProduct(Number(displacedProductId), {
        codigoProduto: displacedNewCode || null,
      });
      res.json({ ok: true });
    } catch (err: any) {
      res.status(500).json({ message: err.message || "Erro ao trocar código" });
    }
  });

  app.post("/api/products/check-duplicate", isAuthenticated, async (req, res) => {
    try {
      const dup = await storage.findDuplicateProduct(req.body);
      res.json(dup || null);
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  });

  app.post("/api/products", isAuthenticated, async (req, res) => {
    try {
      const { salePrice, minStock, packageQuantity, ...rest } = req.body;
      const data = insertProductSchema.parse({
        ...rest,
        salePrice: salePrice ? Math.round(Number(String(salePrice).replace(",", ".")) * 100) : null,
        packageQuantity: packageQuantity !== undefined && packageQuantity !== "" ? Number(packageQuantity) : 1,
        minStock: minStock !== undefined && minStock !== "" ? Number(minStock) : 5,
      });
      const p = await storage.createProduct(data);
      res.status(201).json(p);
    } catch (err: any) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.issues[0]?.message || "Dados do produto inválidos" });
      res.status(500).json({ message: err.message || "Erro ao criar produto" });
    }
  });

  app.put("/api/products/:id", isAuthenticated, async (req, res) => {
    try {
      const { salePrice, minStock, emLiquidacao, packageQuantity, ...rest } = req.body;
      const data = {
        ...rest,
        salePrice: salePrice !== undefined ? Math.round(Number(String(salePrice).replace(",", ".")) * 100) : undefined,
        packageQuantity: packageQuantity !== undefined && packageQuantity !== "" ? Number(packageQuantity) : undefined,
        minStock: minStock !== undefined ? Number(minStock) : undefined,
        ...(emLiquidacao !== undefined && { emLiquidacao: Boolean(emLiquidacao) }),
      };
      const p = await storage.updateProduct(Number(req.params.id), data);
      res.json(p);
    } catch (err: any) {
      res.status(500).json({ message: err.message || "Erro ao atualizar produto" });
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
      await storage.clearAllProducts(user.username);
      res.status(204).send();
    } catch (err: any) {
      res.status(500).json({ message: err.message || "Erro ao limpar estoque" });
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
      const result = await storage.restoreStockSnapshot();
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ message: err.message || "Erro ao restaurar estoque" });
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
      const count = await storage.zeroAllBatchQuantities(user.username);
      res.json({ batchesZeroed: count });
    } catch (err: any) {
      res.status(500).json({ message: err.message || "Erro ao zerar quantidades" });
    }
  });

  app.delete("/api/products/:id", isAuthenticated, async (req, res) => {
    try {
      await storage.deleteProduct(Number(req.params.id));
      res.status(204).send();
    } catch (err: any) {
      res.status(500).json({ message: err.message || "Erro ao excluir produto" });
    }
  });

  // Batches
  app.get("/api/products/:id/batches", isAuthenticated, async (req, res) => {
    try {
      const b = await storage.getProductBatches(Number(req.params.id));
      res.json(b);
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  });

  app.post("/api/products/:id/batches", isAuthenticated, async (req, res) => {
    try {
      const user = req.user as any;
      const productId = Number(req.params.id);
      if (!Number.isInteger(productId) || productId <= 0) return res.status(400).json({ message: "Produto inválido" });
      const { quantity, costPrice, salePrice, packageQuantity, expiryDate, manufactureDate, entryDate, ...rest } = req.body;
      const payload = insertBatchSchema.parse({
        productId,
        ...rest,
        packageQuantity: packageQuantity !== undefined && packageQuantity !== "" ? Number(packageQuantity) : 1,
        quantity: Number(quantity),
        costPrice: costPrice ? Math.round(Number(String(costPrice).replace(",", ".")) * 100) : 0,
        salePrice: salePrice ? Math.round(Number(String(salePrice).replace(",", ".")) * 100) : null,
        expiryDate: expiryDate && !Number.isNaN(Date.parse(expiryDate)) ? new Date(expiryDate) : null,
        manufactureDate: manufactureDate && !Number.isNaN(Date.parse(manufactureDate)) ? new Date(manufactureDate) : null,
        entryDate: entryDate && !Number.isNaN(Date.parse(entryDate)) ? new Date(entryDate) : new Date(),
      });
      const b = await storage.createBatch({ ...payload, userId: user.id } as any);
      res.status(201).json(b);
    } catch (err: any) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.issues[0]?.message || "Dados do lote inválidos" });
      res.status(500).json({ message: err.message || "Erro ao criar lote" });
    }
  });

  app.put("/api/batches/:id", isAuthenticated, async (req, res) => {
    try {
      const { quantity, costPrice, salePrice, packageQuantity, expiryDate, manufactureDate, entryDate, ...rest } = req.body;
      const data: any = { ...rest };
      if (packageQuantity !== undefined && packageQuantity !== "") data.packageQuantity = Number(packageQuantity);
      if (quantity !== undefined) data.quantity = Number(quantity);
      if (costPrice !== undefined) data.costPrice = Math.round(Number(String(costPrice).replace(",", ".")) * 100);
      if (salePrice !== undefined) data.salePrice = salePrice ? Math.round(Number(String(salePrice).replace(",", ".")) * 100) : null;
      const parseBatchDate=(v:any)=>{ if(v===undefined||v===null||v==="")return undefined; const d=new Date(v); if(Number.isNaN(d.getTime()))throw Object.assign(new Error("Data do lote inválida"),{status:400}); return d; };
      if (expiryDate !== undefined) data.expiryDate = parseBatchDate(expiryDate) ?? null;
      if (manufactureDate !== undefined) data.manufactureDate = parseBatchDate(manufactureDate) ?? null;
      const parsedEntry=parseBatchDate(entryDate); if (parsedEntry) data.entryDate = parsedEntry;
      const b = await storage.updateBatch(Number(req.params.id), data);
      res.json(b);
    } catch (err: any) {
      res.status(err.status||500).json({ message: err.message || "Erro ao atualizar lote" });
    }
  });

  app.delete("/api/batches/:id", isAuthenticated, async (req, res) => {
    try {
      await storage.deleteBatch(Number(req.params.id));
      res.status(204).send();
    } catch (err: any) {
      res.status(500).json({ message: err.message || "Erro ao excluir lote" });
    }
  });

  app.post("/api/products/:id/deduct", isAuthenticated, async (req, res) => {
    try {
      const user = req.user as any;
      const { quantity, reason } = req.body;
      await storage.deductBatchesFefo(Number(req.params.id), Number(quantity), user.id, reason || "Baixa manual");
      res.json({ ok: true });
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  });

  app.get("/api/products/:id/logs", isAuthenticated, async (req, res) => {
    try {
      const logs = await storage.getBatchLogs(Number(req.params.id));
      res.json(logs);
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
        const updated = await storage.updateInventoryItem(inventoryId, {
          rotation: Number(rotation),
          imageScale: Number(imageScale)
        });
        return res.json(updated);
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

  // Cashier API
  app.get("/api/cash-register/open", isAuthenticated, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const user = req.user as any;
    const register = await storage.getOpenCashRegister(user.id);
    if (!register) return res.status(404).json({ message: "No open register" });
    res.json(register);
  });

  app.post("/api/cash-register/open", isAuthenticated, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const user = req.user as any;
      const existing = await storage.getOpenCashRegister(user.id);
      if (existing) return res.status(400).json({ message: "Register already open" });

      const browserTimeZone = String(req.body?.timeZone || "America/Sao_Paulo").trim();
      let validatedTimeZone = "America/Sao_Paulo";
      try {
        new Intl.DateTimeFormat("en-US", { timeZone: browserTimeZone }).format(new Date());
        validatedTimeZone = browserTimeZone;
      } catch {
        validatedTimeZone = "America/Sao_Paulo";
      }

      const { enterpriseId: _ignoredEnterpriseId, ...openBody } = req.body || {};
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
      queueDurableRow("cash_register", register.id);
      await flushDurableRows(); // write-through Neon antes de responder
      requestDurableCheckpoint("cash-register-open");
      return res.json(register);
    } catch (err: any) {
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
    const updated = await storage.updateCashRegisterOpeningAmount(id, amount);
    queueDurableRow("cash_register", id); await flushDurableRows();
    res.json(updated);
  });

  app.post("/api/cash-register/close", isAuthenticated, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const user = req.user as any;
      const register = await storage.getOpenCashRegister(user.id);
      if (!register) return res.status(404).json({ message: "No open register" });

      const rawClosingAmount = Number(req.body.closingAmount);
      if (!Number.isFinite(rawClosingAmount) || rawClosingAmount < 0) {
        return res.status(400).json({ message: "Informe um valor de fechamento válido em reais." });
      }
      const closingAmount = Math.round(rawClosingAmount * 100);
      const updated = await storage.closeCashRegister(register.id, closingAmount);
      queueDurableRow("cash_register", register.id);
      await flushDurableRows();
      requestDurableCheckpoint("cash-register-close");
      return res.json(updated);
    } catch (err: any) {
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

    const { sale, items, payments, ticketId } = req.body;

    // Fail closed before any database write: malformed lines or payment totals must
    // never create a sale that cannot be reconciled against stock and the cash register.
    if (!sale || !Array.isArray(items) || items.length === 0 || !Array.isArray(payments) || payments.length === 0) {
      return res.status(400).json({ message: "Venda exige dados, ao menos um item e ao menos um pagamento." });
    }
    const totalAmount = Number(sale.totalAmount);
    if (!Number.isSafeInteger(totalAmount) || totalAmount <= 0) {
      return res.status(400).json({ message: "Total da venda deve ser um valor positivo em centavos." });
    }
    for (const [index, item] of items.entries()) {
      const quantity = Number(item?.quantity);
      const unitPrice = Number(item?.unitPrice);
      const totalPrice = Number(item?.totalPrice);
      const unitType = String(item?.unitType || "unit").toLowerCase();
      // Produtos vendidos por peso chegam ao backend com quantidade em gramas,
      // enquanto unitPrice permanece em centavos por kg. O subtotal, portanto,
      // precisa ser convertido de gramas para kg antes da validação.
      const expectedTotalPrice = unitType === "kg"
        ? Math.round((quantity * unitPrice) / 1000)
        : quantity * unitPrice;
      if (!Number.isSafeInteger(quantity) || quantity <= 0 ||
          !Number.isSafeInteger(unitPrice) || unitPrice < 0 ||
          !Number.isSafeInteger(totalPrice) || totalPrice < 0 ||
          !Number.isSafeInteger(expectedTotalPrice) || totalPrice !== expectedTotalPrice) {
        return res.status(400).json({ message: `Item ${index + 1} inválido: quantidade, preço unitário e subtotal não correspondem ao tipo de unidade informado.` });
      }
    }
    const itemsTotal = items.reduce((sum: number, item: any) => sum + Number(item.totalPrice), 0);
    const discountAmount = Number(sale.discountAmount ?? sale.discount?.amountCents ?? (itemsTotal - totalAmount));
    if (!Number.isSafeInteger(itemsTotal) || !Number.isSafeInteger(discountAmount) ||
        discountAmount < 0 || itemsTotal - discountAmount !== totalAmount) {
      return res.status(400).json({ message: "Bruto dos itens menos desconto deve corresponder ao total da venda." });
    }
    for (const [index, payment] of payments.entries()) {
      const amount = Number(payment?.amount);
      if (!String(payment?.method || "") || !Number.isSafeInteger(amount) || amount <= 0) {
        return res.status(400).json({ message: `Pagamento ${index + 1} inválido: método ou valor não permitido.` });
      }
    }
    const paymentsTotal = payments.reduce((sum: number, payment: any) => sum + Number(payment.amount), 0);
    if (!Number.isSafeInteger(paymentsTotal) || paymentsTotal !== totalAmount) {
      return res.status(400).json({ message: "A soma dos pagamentos deve corresponder exatamente ao total da venda." });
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
    // Validação contra a configuração do caixa (desconto/CPF/métodos/taxas/
    // estoque). Simulação não passa: não baixa estoque nem lança financeiro
    // (storage.createSale isola status=simulation), só confere os totais acima.
    let cashierValidation: ReturnType<typeof validateSaleAgainstConfig> | null = null;
    if (String(sale.status || "completed") !== "simulation") {
      try {
        cashierValidation = validateSaleAgainstConfig({
          enterpriseId: Number(user.enterpriseId || 0),
          terminalId: sale.terminalId ? Number(sale.terminalId) : (register as any).terminalId ?? null,
          user,
          sale: { ...sale, discountAmount, discountReason: sale.discountReason ?? sale.discount?.reason ?? null },
          items, payments,
        });
      } catch (err: any) {
        return res.status(err.status || 400).json({ message: err.message, code: err.code });
      }
    }
    const { discount: _discountDraft, subtotalAmount: _subtotalAmount, suspendedSaleId: _suspendedSaleId, ...saleFields } = sale;
    const parsedSale = insertSaleSchema.parse({
      ...saleFields,
      cashRegisterId: register.id,
      userId: user.id,
      enterpriseId: Number(user.enterpriseId || 0) || null,
      terminalId: sale.terminalId ? Number(sale.terminalId) : (register as any).terminalId ?? null,
      grossAmount: cashierValidation?.grossCents ?? itemsTotal,
      discountAmount: cashierValidation?.discountCents ?? discountAmount,
      discountReason: sale.discountReason ?? sale.discount?.reason ?? null,
      discountAuthorizedBy: discountAmount > 0 ? user.id : null,
      fiscalStatus: sale.customerTaxId ? "pending" : "none",
      createdAt: new Date()
    });
    const parsedItems = items.map((item: any) => insertSaleItemSchema.parse(item));
    const parsedPayments = (cashierValidation?.payments ?? payments).map((p: any) =>
      insertPaymentSchema.parse({ ...p, enterpriseId: Number(user.enterpriseId || 0) || null }));

    const newSale = await storage.createSale(
      parsedSale,
      parsedItems,
      parsedPayments,
      creditPayment ? { customerId: creditCustomerId!, enterpriseId: Number(user.enterpriseId || 0) } : undefined
    );

    if (sale.suspendedSaleId) {
      try {
        localSqlite.run(
          "UPDATE suspended_sales SET status='completed', completed_sale_id=?, updated_at=? WHERE id=? AND enterprise_id=?",
          [newSale.id, Date.now(), Number(sale.suspendedSaleId), Number(user.enterpriseId || 0)]);
      } catch (err) { console.error("[SALE] Falha ao concluir venda suspensa:", err); }
    }
    if (ticketId) {
      // Mark ticket as completed when sale is finalized
      await db.update(tickets).set({ status: "completed" }).where(eq(tickets.id, ticketId));
    }

    // Notificação Webhook Simples (Ex: para o dono receber via celular)
    const WEBHOOK_URL = process.env.NOTIFICATION_WEBHOOK_URL;
    if (WEBHOOK_URL) {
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
    await flushDurableRows(); // venda só confirma após commit Neon verificado
    requestDurableCheckpoint("sale-create");
    return res.json(newSale);
    } catch (err: any) {
      console.error("[SALE_CREATE] Falha ao registrar venda:", err);
      return res.status(500).json({
        message: "Não foi possível concluir a venda. Consulte vendas, estoque e financeiro antes de repetir a operação.",
        code: "SALE_CREATE_FAILED"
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

      const registers = (await storage.getCashRegisters(filters)).slice(offset, offset + limit);
      
      // For each register, fetch its sales with items
      const enrichedRegisters = await Promise.all(registers.map(async (reg) => {
        const regSales = await storage.getSalesByRegisterId(reg.id);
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
    const salesList = await storage.getSales(filters);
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

      const cancelledSale = await storage.cancelSale(id);
      queueDurableRow("sales", id); queueDurableRows("transactions", "source_id=?", [id]); await flushDurableRows();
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
      const list = await storage.getTransactions(filters);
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
      const input = insertTransactionSchema.parse({
        ...req.body,
        enterpriseId: Number(user?.enterpriseId || 0) || null,
        affectsResult: req.body?.affectsResult ?? 1,
      });
      const transaction = await storage.createTransaction(input);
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
      await storage.deleteTransaction(id);
      res.status(200).json({ message: "Transaction deleted" });
    } catch (err) {
      res.status(500).json({ message: "Internal server error" });
    }
  });

  // Inventory API
  app.post("/api/inventory/log", isAuthenticated, async (req, res) => {
    const user = req.user as any;
    const log = await storage.createInventoryLog({ ...req.body, userId: user.id });
    const inv = await storage.getInventoryItem(log.inventoryId);
    if (inv) {
      const newQty = log.type === "in" ? inv.quantity + log.quantity : inv.quantity - log.quantity;
      await storage.updateInventory(inv.id, newQty);
    }
    res.json(log);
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
      const [{ getDatabaseBackupStatus }, { getReplicaSyncStatus }] = await Promise.all([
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
        replicas: getReplicaSyncStatus(),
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
