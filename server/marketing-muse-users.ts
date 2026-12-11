import type { Express, Response } from "express";
import { localSqlite, persistLocalSqlite } from "./db.js";
import { neonPool } from "./neon-db.js";
import { emitMarketingEvent } from "./marketing-events.js";
import { marketingTenantFromRequest } from "./marketing-auth.js";
import { verifyMcpAccessToken } from "./mcp-oauth.js";
import { AFFILIATE_PRODUCTS, PILLAR_RULES } from "./marketing-pillar.js";

/**
 * Login/logout por usuário Muse na Central de Marketing IA (11/12/2026).
 *
 * O que isto faz, em português claro:
 *  1. LOGIN: o usuário da Aura já autenticado (sessão Passport no navegador
 *     ou token MCP com escopo) vincula A CONTA MUSE DELE à empresa. A
 *     identidade vem da sessão/token — nunca de campo digitado, nunca de
 *     senha, chave ou token colado na tela. Ao conectar, o conector da
 *     Marketing IA é criado automaticamente para esse usuário
 *     (aura_marketing_muse_users, status connected, connector_id) e as
 *     regras pareadas do pilar são transferidas para ele em tempo real.
 *  2. LOGOUT: desvincula o usuário Muse conectado. As regras pareadas NÃO
 *     são apagadas; o sistema só para de usar aquele Muse. Sem usuário
 *     conectado, as ações de IA ficam em ponte/aguardando — nunca fingem
 *     que executaram.
 *  3. REGRAS PAREADAS POR USUÁRIO: as regras do pilar (PAE, limites,
 *     janelas, produtos afiliados por perfil) são armazenadas por
 *     (empresa, usuário Muse) em aura_marketing_muse_rules. O pilar
 *     continua valendo igual para todos; o que muda é a QUEM as regras
 *     estão pareadas — e isso é visível ao vivo no painel e no SSE.
 *  4. TRANSFERÊNCIA: ao conectar um NOVO usuário, as regras pareadas do
 *     usuário anterior (ou as regras padrão do pilar, se não havia
 *     ninguém) são copiadas para o novo usuário, com auditoria
 *     (aura_marketing_muse_rule_transfers: quem transferiu, quando, de
 *     quem, quantas copiadas e quantas já existiam). Regras que o novo
 *     usuário já tenha NÃO são sobrescritas — o conflito é registrado e
 *     devolvido na resposta.
 *
 * Nenhuma chave, token ou senha passa por aqui. O endpoint compatível da
 * Muse continua dependendo de MUSE_BASE_URL + MUSE_API_KEY como variáveis
 * de ambiente no servidor; o modo MCP depende do OAuth em /mcp.
 */

export type MuseUser = {
  userId: number;
  displayName: string;
  email: string | null;
  authMethod: "session" | "mcp";
  mode: "mcp" | "compat";
  model: string;
  connectorId: string;
  status: "connected" | "disconnected";
  connectedAt: string | null;
  disconnectedAt: string | null;
  lastSeenAt: string | null;
};

export type PairedRule = {
  ruleId: string;
  title: string;
  detail: string;
  enforcedIn: string;
  origin: "default" | "transfer";
  sourceUserId: number | null;
  updatedAt: string | null;
};

export type RuleTransferAudit = {
  id: number;
  fromUserId: number | null;
  toUserId: number;
  rulesCopied: number;
  rulesConflicted: number;
  transferredByUserId: number;
  createdAt: string;
};

type Identity = { userId: number; displayName: string; email: string | null; authMethod: "session" | "mcp" };

function mcpResource(): string {
  return String(
    process.env.AURA_MCP_RESOURCE_URL ??
      process.env.MCP_RESOURCE_URL ??
      "https://integrated-system-1c86.onrender.com",
  ).replace(/\/$/, "");
}

function verifyMcp(raw: string, scope: "aura.read" | "aura.execute"): any {
  if (!raw) return null;
  const resource = mcpResource();
  return (
    verifyMcpAccessToken(raw, scope, resource) ||
    verifyMcpAccessToken(raw, scope, `${resource}/mcp`) ||
    (scope === "aura.read"
      ? verifyMcpAccessToken(raw, "aura.execute", resource) ||
        verifyMcpAccessToken(raw, "aura.execute", `${resource}/mcp`)
      : null)
  );
}

function sqlRows(sql: string, params: any[] = []): any[][] {
  try {
    return localSqlite.exec(sql, params)[0]?.values || [];
  } catch {
    return [];
  }
}

/** Identidade do usuário Muse a partir da sessão Passport ou do token MCP. */
export function resolveMuseIdentity(req: any): Identity | null {
  try {
    if (typeof req.isAuthenticated === "function" && req.isAuthenticated() && req.user) {
      const userId = Number(req.user?.id || 0);
      if (!Number.isSafeInteger(userId) || userId <= 0) return null;
      return {
        userId,
        displayName: String(req.user?.name || req.user?.username || `Usuário #${userId}`),
        email: req.user?.email ? String(req.user.email) : null,
        authMethod: "session",
      };
    }
  } catch {
    // Cai para a tentativa via token MCP abaixo.
  }
  const bearer = String(req.headers?.authorization || "").replace(/^Bearer\s+/i, "").trim();
  const claims =
    verifyMcp(bearer, "aura.execute") || verifyMcp(bearer, "aura.read");
  if (!claims) return null;
  const userId = Number(claims.sub || 0);
  if (!Number.isSafeInteger(userId) || userId <= 0) return null;
  let displayName = `Usuário #${userId}`;
  let email: string | null = null;
  try {
    const row = localSqlite.exec(
      "SELECT name, email FROM users WHERE id=? LIMIT 1",
      [userId],
    )[0]?.values?.[0];
    if (row) {
      if (String(row[0] || "").trim()) displayName = String(row[0]);
      if (String(row[1] || "").trim()) email = String(row[1]);
    }
  } catch {
    // Colunas name/email podem não existir: segue com o rótulo genérico.
  }
  return { userId, displayName, email, authMethod: "mcp" };
}

/* ------------------------------- esquema -------------------------------- */

export function ensureMuseUserSchema(): void {
  try {
    localSqlite.exec(`CREATE TABLE IF NOT EXISTS aura_marketing_muse_users(
      enterprise_id INTEGER NOT NULL, user_id INTEGER NOT NULL,
      display_name TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '',
      auth_method TEXT NOT NULL DEFAULT 'session', mode TEXT NOT NULL DEFAULT 'mcp',
      model TEXT NOT NULL DEFAULT 'muse-spark-1.3', connector_id TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'connected',
      connected_at INTEGER NOT NULL DEFAULT 0, disconnected_at INTEGER NOT NULL DEFAULT 0,
      last_seen_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (enterprise_id, user_id));
    CREATE TABLE IF NOT EXISTS aura_marketing_muse_rules(
      id INTEGER PRIMARY KEY AUTOINCREMENT, enterprise_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL, rule_id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '',
      detail TEXT NOT NULL DEFAULT '', enforced_in TEXT NOT NULL DEFAULT '',
      origin TEXT NOT NULL DEFAULT 'default', source_user_id INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0,
      UNIQUE (enterprise_id, user_id, rule_id));
    CREATE TABLE IF NOT EXISTS aura_marketing_muse_rule_transfers(
      id INTEGER PRIMARY KEY AUTOINCREMENT, enterprise_id INTEGER NOT NULL,
      from_user_id INTEGER, to_user_id INTEGER NOT NULL,
      rules_copied INTEGER NOT NULL DEFAULT 0, rules_conflicted INTEGER NOT NULL DEFAULT 0,
      transferred_by_user_id INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL DEFAULT 0);`);
  } catch (error: any) {
    console.error("[MARKETING MUSE USERS] tabelas SQLite indisponíveis:", error?.message || error);
  }
}

let museUserSchemaPromise: Promise<void> | null = null;
async function ensureMuseUserSchemaNeon(): Promise<void> {
  if (!neonPool) return;
  if (!museUserSchemaPromise) {
    museUserSchemaPromise = (async () => {
      await neonPool.query(`CREATE TABLE IF NOT EXISTS aura_marketing_muse_users(
        enterprise_id INTEGER NOT NULL, user_id INTEGER NOT NULL,
        display_name TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '',
        auth_method VARCHAR(20) NOT NULL DEFAULT 'session', mode VARCHAR(20) NOT NULL DEFAULT 'mcp',
        model VARCHAR(120) NOT NULL DEFAULT 'muse-spark-1.3', connector_id TEXT NOT NULL DEFAULT '',
        status VARCHAR(20) NOT NULL DEFAULT 'connected',
        connected_at TIMESTAMPTZ, disconnected_at TIMESTAMPTZ, last_seen_at TIMESTAMPTZ,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (enterprise_id, user_id))`);
      await neonPool.query(`CREATE TABLE IF NOT EXISTS aura_marketing_muse_rules(
        id BIGSERIAL PRIMARY KEY, enterprise_id INTEGER NOT NULL, user_id INTEGER NOT NULL,
        rule_id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', detail TEXT NOT NULL DEFAULT '',
        enforced_in TEXT NOT NULL DEFAULT '', origin VARCHAR(20) NOT NULL DEFAULT 'default',
        source_user_id INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (enterprise_id, user_id, rule_id))`);
      await neonPool.query(`CREATE TABLE IF NOT EXISTS aura_marketing_muse_rule_transfers(
        id BIGSERIAL PRIMARY KEY, enterprise_id INTEGER NOT NULL, from_user_id INTEGER,
        to_user_id INTEGER NOT NULL, rules_copied INTEGER NOT NULL DEFAULT 0,
        rules_conflicted INTEGER NOT NULL DEFAULT 0, transferred_by_user_id INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    })().catch((error) => { museUserSchemaPromise = null; throw error; });
  }
  await museUserSchemaPromise;
}

async function mirrorUserToNeon(row: MuseUser, enterpriseId: number): Promise<void> {
  try {
    await ensureMuseUserSchemaNeon();
    if (!neonPool) return;
    await neonPool.query(
      `INSERT INTO aura_marketing_muse_users(enterprise_id,user_id,display_name,email,auth_method,mode,model,connector_id,status,connected_at,disconnected_at,last_seen_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT(enterprise_id,user_id) DO UPDATE SET display_name=EXCLUDED.display_name,email=EXCLUDED.email,auth_method=EXCLUDED.auth_method,mode=EXCLUDED.mode,model=EXCLUDED.model,connector_id=EXCLUDED.connector_id,status=EXCLUDED.status,connected_at=EXCLUDED.connected_at,disconnected_at=EXCLUDED.disconnected_at,last_seen_at=EXCLUDED.last_seen_at,updated_at=NOW()`,
      [enterpriseId, row.userId, row.displayName, row.email || "", row.authMethod, row.mode, row.model, row.connectorId, row.status,
        row.connectedAt ? new Date(row.connectedAt) : null, row.disconnectedAt ? new Date(row.disconnectedAt) : null,
        row.lastSeenAt ? new Date(row.lastSeenAt) : null],
    );
  } catch (error: any) {
    console.error("[MARKETING MUSE USERS] espelho Neon do usuário ignorado:", error?.message || error);
  }
}

function rowToMuseUser(r: any[]): MuseUser {
  return {
    userId: Number(r[1]),
    displayName: String(r[2] || ""),
    email: String(r[3] || "") || null,
    authMethod: r[4] === "mcp" ? "mcp" : "session",
    mode: r[5] === "compat" ? "compat" : "mcp",
    model: String(r[6] || "muse-spark-1.3"),
    connectorId: String(r[7] || ""),
    status: r[8] === "disconnected" ? "disconnected" : "connected",
    connectedAt: Number(r[9]) > 0 ? new Date(Number(r[9])).toISOString() : null,
    disconnectedAt: Number(r[10]) > 0 ? new Date(Number(r[10])).toISOString() : null,
    lastSeenAt: Number(r[11]) > 0 ? new Date(Number(r[11])).toISOString() : null,
  };
}

function iso(ms: number): string | null {
  return ms > 0 ? new Date(ms).toISOString() : null;
}

/* --------------------------- regras pareadas ---------------------------- */

/** Regras padrão do pilar, no formato pareado (origem "default"). */
export function defaultPairedRules(): PairedRule[] {
  const rules: PairedRule[] = PILLAR_RULES.map((rule) => ({
    ruleId: rule.id,
    title: rule.title,
    detail: rule.detail,
    enforcedIn: rule.enforcedIn,
    origin: "default" as const,
    sourceUserId: null,
    updatedAt: null,
  }));
  for (const item of AFFILIATE_PRODUCTS) {
    rules.push({
      ruleId: `affiliate:${item.profile}`,
      title: `Produto afiliado — ${item.profile}`,
      detail: `${item.product} · ${item.channel}. Se surgir um produto melhor no mesmo nicho, troque o produto — sem criar outro perfil.`,
      enforcedIn: "Lista de produtos afiliados por perfil no status do pilar.",
      origin: "default",
      sourceUserId: null,
      updatedAt: null,
    });
  }
  return rules;
}

export function listPairedRules(enterpriseId: number, userId: number): { rules: PairedRule[]; paired: boolean } {
  ensureMuseUserSchema();
  const rows = sqlRows(
    "SELECT rule_id,title,detail,enforced_in,origin,source_user_id,updated_at FROM aura_marketing_muse_rules WHERE enterprise_id=? AND user_id=? ORDER BY rule_id",
    [enterpriseId, userId],
  );
  if (!rows.length) return { rules: defaultPairedRules(), paired: false };
  return {
    paired: true,
    rules: rows.map((r: any[]) => ({
      ruleId: String(r[0]),
      title: String(r[1] || ""),
      detail: String(r[2] || ""),
      enforcedIn: String(r[3] || ""),
      origin: r[4] === "transfer" ? "transfer" : "default",
      sourceUserId: Number(r[5]) > 0 ? Number(r[5]) : null,
      updatedAt: iso(Number(r[6])),
    })),
  };
}

export function countPairedRules(enterpriseId: number, userId: number): number {
  ensureMuseUserSchema();
  const row = sqlRows(
    "SELECT COUNT(*) FROM aura_marketing_muse_rules WHERE enterprise_id=? AND user_id=?",
    [enterpriseId, userId],
  )[0];
  return Number(row?.[0] || 0);
}

export function getLastRuleTransfer(enterpriseId: number): RuleTransferAudit | null {
  ensureMuseUserSchema();
  const row = sqlRows(
    "SELECT id,from_user_id,to_user_id,rules_copied,rules_conflicted,transferred_by_user_id,created_at FROM aura_marketing_muse_rule_transfers WHERE enterprise_id=? ORDER BY created_at DESC, id DESC LIMIT 1",
    [enterpriseId],
  )[0];
  if (!row) return null;
  return {
    id: Number(row[0]),
    fromUserId: row[1] === null || row[1] === undefined ? null : Number(row[1]),
    toUserId: Number(row[2]),
    rulesCopied: Number(row[3] || 0),
    rulesConflicted: Number(row[4] || 0),
    transferredByUserId: Number(row[5] || 0),
    createdAt: iso(Number(row[6])) || new Date().toISOString(),
  };
}

/**
 * Transfere as regras pareadas de `fromUserId` para `toUserId`.
 * fromUserId = 0 significa "regras padrão do pilar" (sem usuário de origem).
 * Regras que o destino já tem NÃO são sobrescritas: contam como conflito.
 */
export function transferPairedRules(
  enterpriseId: number,
  fromUserId: number,
  toUserId: number,
  transferredByUserId: number,
): { copied: number; conflicted: number; total: number; fromUserId: number | null; toUserId: number } {
  ensureMuseUserSchema();
  const source = fromUserId > 0
    ? listPairedRules(enterpriseId, fromUserId).rules
    : defaultPairedRules();
  const existing = new Set(
    sqlRows(
      "SELECT rule_id FROM aura_marketing_muse_rules WHERE enterprise_id=? AND user_id=?",
      [enterpriseId, toUserId],
    ).map((r: any[]) => String(r[0])),
  );
  const now = Date.now();
  let copied = 0;
  let conflicted = 0;
  for (const rule of source) {
    if (existing.has(rule.ruleId)) { conflicted += 1; continue; }
    try {
      localSqlite.run(
        "INSERT INTO aura_marketing_muse_rules(enterprise_id,user_id,rule_id,title,detail,enforced_in,origin,source_user_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
        [enterpriseId, toUserId, rule.ruleId, rule.title, rule.detail, rule.enforcedIn,
          fromUserId > 0 ? "transfer" : "default", fromUserId > 0 ? fromUserId : 0, now, now],
      );
      copied += 1;
    } catch {
      conflicted += 1;
    }
  }
  try {
    localSqlite.run(
      "INSERT INTO aura_marketing_muse_rule_transfers(enterprise_id,from_user_id,to_user_id,rules_copied,rules_conflicted,transferred_by_user_id,created_at) VALUES(?,?,?,?,?,?,?)",
      [enterpriseId, fromUserId > 0 ? fromUserId : null, toUserId, copied, conflicted, transferredByUserId, now],
    );
    persistLocalSqlite();
  } catch (error: any) {
    console.error("[MARKETING MUSE USERS] auditoria de transferência falhou:", error?.message || error);
  }
  return { copied, conflicted, total: source.length, fromUserId: fromUserId > 0 ? fromUserId : null, toUserId };
}

/* --------------------------- usuário conectado -------------------------- */

export function getConnectedMuseUser(enterpriseId: number): MuseUser | null {
  ensureMuseUserSchema();
  const row = sqlRows(
    "SELECT enterprise_id,user_id,display_name,email,auth_method,mode,model,connector_id,status,connected_at,disconnected_at,last_seen_at FROM aura_marketing_muse_users WHERE enterprise_id=? AND status='connected' ORDER BY connected_at DESC, user_id DESC LIMIT 1",
    [enterpriseId],
  )[0];
  return row ? rowToMuseUser(row) : null;
}

export function listMuseUsers(enterpriseId: number): MuseUser[] {
  ensureMuseUserSchema();
  return sqlRows(
    "SELECT enterprise_id,user_id,display_name,email,auth_method,mode,model,connector_id,status,connected_at,disconnected_at,last_seen_at FROM aura_marketing_muse_users WHERE enterprise_id=? ORDER BY connected_at DESC, user_id DESC",
    [enterpriseId],
  ).map(rowToMuseUser);
}

function saveMuseUserRow(enterpriseId: number, user: MuseUser): void {
  ensureMuseUserSchema();
  const now = Date.now();
  try {
    localSqlite.run(
      `INSERT INTO aura_marketing_muse_users(enterprise_id,user_id,display_name,email,auth_method,mode,model,connector_id,status,connected_at,disconnected_at,last_seen_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(enterprise_id,user_id) DO UPDATE SET
       display_name=excluded.display_name,email=excluded.email,auth_method=excluded.auth_method,mode=excluded.mode,model=excluded.model,
       connector_id=excluded.connector_id,status=excluded.status,connected_at=excluded.connected_at,disconnected_at=excluded.disconnected_at,
       last_seen_at=excluded.last_seen_at,updated_at=excluded.updated_at`,
      [enterpriseId, user.userId, user.displayName, user.email || "", user.authMethod, user.mode, user.model,
        user.connectorId, user.status,
        user.connectedAt ? new Date(user.connectedAt).getTime() : 0,
        user.disconnectedAt ? new Date(user.disconnectedAt).getTime() : 0,
        user.lastSeenAt ? new Date(user.lastSeenAt).getTime() : 0, now],
    );
    persistLocalSqlite();
  } catch (error: any) {
    console.error("[MARKETING MUSE USERS] salvar usuário falhou:", error?.message || error);
  }
  void mirrorUserToNeon(user, enterpriseId);
}

/** Preferência da Muse no nível da empresa (mesma tabela do /muse/connect). */
function saveEnterpriseMusePreference(enterpriseId: number, mode: "mcp" | "compat", baseUrl: string, model: string): void {
  try {
    localSqlite.exec(`CREATE TABLE IF NOT EXISTS aura_marketing_muse_settings(
      enterprise_id INTEGER PRIMARY KEY, mode TEXT NOT NULL DEFAULT 'mcp',
      base_url TEXT NOT NULL DEFAULT '', model TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL DEFAULT 0)`);
    localSqlite.run(
      "INSERT INTO aura_marketing_muse_settings(enterprise_id,mode,base_url,model,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(enterprise_id) DO UPDATE SET mode=excluded.mode,base_url=excluded.base_url,model=excluded.model,updated_at=excluded.updated_at",
      [enterpriseId, mode, baseUrl, model, Date.now()],
    );
    persistLocalSqlite();
  } catch (error: any) {
    console.error("[MARKETING MUSE USERS] preferência da empresa falhou:", error?.message || error);
  }
}

/**
 * Conecta o usuário Muse: cria o conector automaticamente, transfere as
 * regras pareadas para ele e desvincula o usuário anterior (que mantém as
 * regras dele). Retorna usuário, conector e o resultado da transferência.
 */
export function connectMuseUser(
  enterpriseId: number,
  identity: Identity,
  mode: "mcp" | "compat",
  baseUrl: string,
  model: string,
): { user: MuseUser; transfer: { copied: number; conflicted: number; total: number; fromUserId: number | null; toUserId: number } | null; replacedUserId: number | null } {
  ensureMuseUserSchema();
  const previous = getConnectedMuseUser(enterpriseId);
  const replacedUserId = previous && previous.userId !== identity.userId ? previous.userId : null;
  const now = new Date().toISOString();
  if (replacedUserId !== null && previous) {
    const prev = { ...previous, status: "disconnected" as const, disconnectedAt: now };
    saveMuseUserRow(enterpriseId, prev);
  }
  const hadRules = countPairedRules(enterpriseId, identity.userId) > 0;
  const user: MuseUser = {
    userId: identity.userId,
    displayName: identity.displayName,
    email: identity.email,
    authMethod: identity.authMethod,
    mode,
    model: model || "muse-spark-1.3",
    connectorId: `muse-e${enterpriseId}-u${identity.userId}-${mode}`,
    status: "connected",
    connectedAt: now,
    disconnectedAt: null,
    lastSeenAt: now,
  };
  saveMuseUserRow(enterpriseId, user);
  saveEnterpriseMusePreference(enterpriseId, mode, baseUrl, user.model);
  // Transferência em tempo real: regras do usuário anterior — ou as regras
  // padrão do pilar, se ninguém estava conectado. Quem já tem regras não
  // recebe cópia de novo (reconexão não duplica nem sobrescreve).
  let transfer: { copied: number; conflicted: number; total: number; fromUserId: number | null; toUserId: number } | null = null;
  if (!hadRules) {
    transfer = transferPairedRules(enterpriseId, replacedUserId ?? 0, identity.userId, identity.userId);
  }
  emitMarketingEvent(enterpriseId, "marketing.muse.connector.created",
    `Conector da Marketing IA criado automaticamente para ${identity.displayName} (modo ${mode}).`,
    { userId: identity.userId, connectorId: user.connectorId, mode });
  emitMarketingEvent(enterpriseId, "marketing.muse.connected",
    `Usuário Muse conectado: ${identity.displayName}${identity.email ? ` (${identity.email})` : ""} — o módulo passa a usar a Muse desse usuário.`,
    { userId: identity.userId, authMethod: identity.authMethod, mode });
  if (transfer) {
    emitMarketingEvent(enterpriseId, "marketing.muse.rules.transferred",
      `Regras pareadas transferidas em tempo real para ${identity.displayName}: ${transfer.copied} copiadas de ${transfer.fromUserId ? `usuário #${transfer.fromUserId}` : "regras padrão do pilar"}${transfer.conflicted ? `, ${transfer.conflicted} já existiam e foram mantidas` : ""}.`,
      { fromUserId: transfer.fromUserId, toUserId: transfer.toUserId, copied: transfer.copied, conflicted: transfer.conflicted });
  }
  return { user, transfer, replacedUserId };
}

export function disconnectMuseUser(enterpriseId: number, disconnectedByUserId: number): MuseUser | null {
  ensureMuseUserSchema();
  const current = getConnectedMuseUser(enterpriseId);
  if (!current) return null;
  const now = new Date().toISOString();
  const user = { ...current, status: "disconnected" as const, disconnectedAt: now };
  saveMuseUserRow(enterpriseId, user);
  emitMarketingEvent(enterpriseId, "marketing.muse.disconnected",
    `Usuário Muse desconectado: ${current.displayName}. As regras pareadas dele foram mantidas; as ações de IA ficam em ponte/aguardando até outro usuário conectar.`,
    { userId: current.userId, disconnectedByUserId });
  return user;
}

/* --------------------------------- rotas -------------------------------- */

export function registerMarketingMuseUserRoutes(app: Express): void {
  if ((app as any).__marketingMuseUsersRegistered) return;
  (app as any).__marketingMuseUsersRegistered = true;
  ensureMuseUserSchema();

  const tenantRead = async (req: any, res: Response): Promise<number | null> =>
    marketingTenantFromRequest(req, res, "aura.read");
  const tenantWrite = async (req: any, res: Response): Promise<number | null> =>
    marketingTenantFromRequest(req, res, "aura.execute");

  // LOGIN do usuário Muse — a identidade vem da sessão/token, nunca do corpo.
  app.post("/api/marketing/ai/muse/login", async (req: any, res: Response) => {
    const enterpriseId = await tenantWrite(req, res);
    if (!enterpriseId) return;
    if (req.body?.apiKey !== undefined || req.body?.token !== undefined || req.body?.password !== undefined) {
      return res.status(400).json({ message: "Chaves, tokens e senhas nunca são enviados por esta tela. A identidade vem da sua sessão na Aura ou do token MCP com escopo." });
    }
    if (req.body?.userId !== undefined || req.body?.email !== undefined) {
      return res.status(400).json({ message: "A identidade do usuário Muse vem da sessão autenticada ou do token MCP — não é informada no corpo da requisição." });
    }
    const identity = resolveMuseIdentity(req);
    if (!identity) {
      return res.status(401).json({ message: "Não foi possível identificar o usuário Muse: faça login na Aura ou conecte a Muse ao MCP /mcp com OAuth." });
    }
    const mode = String(req.body?.mode || "mcp");
    const baseUrl = String(req.body?.baseUrl || "").trim().replace(/\/$/, "");
    const model = String(req.body?.model || "").trim().slice(0, 120);
    if (mode !== "mcp" && mode !== "compat") return res.status(400).json({ message: "mode deve ser 'mcp' ou 'compat'." });
    if (baseUrl && !/^https?:\/\//.test(baseUrl)) return res.status(400).json({ message: "baseUrl deve começar com http:// ou https://." });
    const result = connectMuseUser(enterpriseId, identity, mode as "mcp" | "compat", baseUrl, model || "muse-spark-1.3");
    return res.json({
      ok: true,
      user: result.user,
      connector: { id: result.user.connectorId, status: "connected", mode: result.user.mode, createdAt: result.user.connectedAt },
      transfer: result.transfer,
      replacedUserId: result.replacedUserId,
      nextStep: "Conector criado e regras pareadas transferidas. Teste a conexão com o botão Testar conexão.",
    });
  });

  // LOGOUT do usuário Muse — desvincula; as regras pareadas são mantidas.
  app.post("/api/marketing/ai/muse/logout", async (req: any, res: Response) => {
    const enterpriseId = await tenantWrite(req, res);
    if (!enterpriseId) return;
    const identity = resolveMuseIdentity(req);
    const disconnected = disconnectMuseUser(enterpriseId, identity?.userId || 0);
    if (!disconnected) {
      return res.status(409).json({ ok: false, connected: false, message: "Nenhum usuário Muse conectado nesta empresa." });
    }
    return res.json({
      ok: true,
      connected: false,
      disconnectedUser: disconnected,
      message: `Usuário Muse ${disconnected.displayName} desconectado. As regras pareadas dele foram mantidas e as ações de IA ficam em ponte/aguardando.`,
    });
  });

  // Usuário Muse conectado agora (null quando ninguém está conectado).
  app.get("/api/marketing/ai/muse/user", async (req: any, res: Response) => {
    const enterpriseId = await tenantRead(req, res);
    if (!enterpriseId) return;
    const user = getConnectedMuseUser(enterpriseId);
    if (user) {
      const now = new Date().toISOString();
      try {
        localSqlite.run(
          "UPDATE aura_marketing_muse_users SET last_seen_at=? WHERE enterprise_id=? AND user_id=?",
          [Date.now(), enterpriseId, user.userId],
        );
        persistLocalSqlite();
      } catch { /* ignora */ }
      user.lastSeenAt = now;
      return res.json({
        connected: true,
        user,
        connector: { id: user.connectorId, status: "connected", mode: user.mode, createdAt: user.connectedAt },
        pairedRules: countPairedRules(enterpriseId, user.userId),
        pairedRulesTotal: defaultPairedRules().length,
        lastTransfer: getLastRuleTransfer(enterpriseId),
      });
    }
    return res.json({
      connected: false,
      user: null,
      connector: null,
      pairedRules: 0,
      pairedRulesTotal: defaultPairedRules().length,
      lastTransfer: getLastRuleTransfer(enterpriseId),
      message: "Sem usuário Muse conectado — as ações de IA ficam em ponte/aguardando.",
    });
  });

  // Histórico de usuários Muse vinculados à empresa (auditoria).
  app.get("/api/marketing/ai/muse/users", async (req: any, res: Response) => {
    const enterpriseId = await tenantRead(req, res);
    if (!enterpriseId) return;
    return res.json({ users: listMuseUsers(enterpriseId), connected: getConnectedMuseUser(enterpriseId) });
  });

  // Regras pareadas do usuário Muse (padrão: o conectado; ?userId= para outro).
  app.get("/api/marketing/ai/muse/rules", async (req: any, res: Response) => {
    const enterpriseId = await tenantRead(req, res);
    if (!enterpriseId) return;
    const requested = Number(req.query.userId || 0);
    const connected = getConnectedMuseUser(enterpriseId);
    const userId = Number.isSafeInteger(requested) && requested > 0 ? requested : connected?.userId || 0;
    if (!userId) {
      return res.json({
        userId: null,
        paired: false,
        rules: defaultPairedRules(),
        lastTransfer: getLastRuleTransfer(enterpriseId),
        message: "Sem usuário Muse conectado — exibindo as regras padrão do pilar (não pareadas a um usuário).",
      });
    }
    const { rules, paired } = listPairedRules(enterpriseId, userId);
    return res.json({ userId, paired, rules, lastTransfer: getLastRuleTransfer(enterpriseId) });
  });

  // Transferência manual de regras pareadas entre dois usuários Muse.
  app.post("/api/marketing/ai/muse/rules/transfer", async (req: any, res: Response) => {
    const enterpriseId = await tenantWrite(req, res);
    if (!enterpriseId) return;
    const identity = resolveMuseIdentity(req);
    const fromUserId = Number(req.body?.fromUserId || 0);
    const toUserId = Number(req.body?.toUserId || 0);
    if (!Number.isSafeInteger(toUserId) || toUserId <= 0) {
      return res.status(400).json({ message: "Informe toUserId (usuário Muse de destino) válido." });
    }
    if (!Number.isSafeInteger(fromUserId) || fromUserId < 0) {
      return res.status(400).json({ message: "Informe fromUserId válido (0 = regras padrão do pilar)." });
    }
    if (fromUserId > 0 && fromUserId === toUserId) {
      return res.status(400).json({ message: "Origem e destino são o mesmo usuário." });
    }
    const known = new Set(listMuseUsers(enterpriseId).map((u) => u.userId));
    if (!known.has(toUserId)) {
      return res.status(404).json({ message: "Usuário Muse de destino nunca foi vinculado a esta empresa — conecte-o primeiro na sessão de Marketing e IA." });
    }
    if (fromUserId > 0 && !known.has(fromUserId)) {
      return res.status(404).json({ message: "Usuário Muse de origem nunca foi vinculado a esta empresa." });
    }
    const result = transferPairedRules(enterpriseId, fromUserId, toUserId, identity?.userId || 0);
    emitMarketingEvent(enterpriseId, "marketing.muse.rules.transferred",
      `Regras pareadas transferidas manualmente para o usuário #${toUserId}: ${result.copied} copiadas${result.conflicted ? `, ${result.conflicted} já existiam e foram mantidas` : ""}.`,
      { fromUserId: result.fromUserId, toUserId: result.toUserId, copied: result.copied, conflicted: result.conflicted });
    return res.json({ ok: true, transfer: result, lastTransfer: getLastRuleTransfer(enterpriseId) });
  });
}
