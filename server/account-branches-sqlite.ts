import type { Express } from "express";
import { randomBytes, scrypt } from "node:crypto";
import { promisify } from "node:util";
import { localSqlite, persistLocalSqlite } from "./db.js";
import { queueDurableRow, flushDurableRows } from "./durability.js";
import { requestDurableCheckpoint } from "./googleDriveBackup.js";
import {
  ACCOUNT_ACTIONS,
  ACCOUNT_MODULES,
  defaultPermissionsForRole,
  isValidPasswordForRole,
  passwordRuleMessage,
  planBranchAccountCreation,
} from "./account-permissions.js";

// Painel master "Ramificação de contas" sobre o SQLite autoritativo
// (login e RBAC leem daqui). Registrado antes das rotas Neon equivalentes
// em routes.ts, que ficam como espelho coerente do mesmo comportamento.

const scryptAsync = promisify(scrypt);
const MODULES: string[] = [...ACCOUNT_MODULES];
const ACTIONS: string[] = [...ACCOUNT_ACTIONS];
const ROLES = ["barber", "admin", "owner", "trader"];

// Mesma regra de routes.ts: dono do sistema por username-raiz configurado,
// além de owner/master autorizado temporariamente.
const SYSTEM_OWNER_USERNAMES = new Set(
  String(process.env.AURA_SYSTEM_OWNER_USERNAMES || "skelletu,orquideas")
    .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
);
const isOwner = (req: any) => Boolean(
  req.isAuthenticated?.() && req.user && (
    String(req.user.role).toLowerCase() === "owner" ||
    req.user.__masterAccessAuthorized === true ||
    SYSTEM_OWNER_USERNAMES.has(String(req.user.username || "").trim().toLowerCase())
  ),
);
const eid = (req: any) => Number(req.user?.enterpriseId || 0);
const j = (v: any) => { try { return JSON.parse(String(v || "{}")); } catch { return {}; } };
const dateIso = (value: any): string | null => {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  // user_sessions.created_at é Drizzle integer timestamp = SEGUNDOS;
  // aura_account_audit usa Date.now() = ms. Sem normalizar, segundos
  // viram jan/1970. Limiar 1e11 separa os dois (s até ano 5138).
  const ms = Number.isFinite(n) && n > 0 && n < 1e11 ? n * 1000 : n;
  const d = Number.isFinite(n) ? (n > 0 ? new Date(ms) : null) : new Date(String(value));
  return d && Number.isFinite(d.getTime()) ? d.toISOString() : null;
};
const defaults = defaultPermissionsForRole;

async function hash(p: string) {
  const s = randomBytes(16).toString("hex");
  const h = (await scryptAsync(p, s, 64)) as Buffer;
  return h.toString("hex") + "." + s;
}

function ensure() {
  localSqlite.exec(
    "CREATE TABLE IF NOT EXISTS aura_account_controls(user_id INTEGER PRIMARY KEY,status TEXT NOT NULL DEFAULT 'active',permissions TEXT NOT NULL DEFAULT '{}',updated_by INTEGER,updated_at INTEGER NOT NULL DEFAULT 0);" +
    "CREATE TABLE IF NOT EXISTS aura_account_audit(id INTEGER PRIMARY KEY AUTOINCREMENT,actor_user_id INTEGER,target_user_id INTEGER,action TEXT NOT NULL,details TEXT NOT NULL DEFAULT '{}',ip_address TEXT,user_agent TEXT,created_at INTEGER NOT NULL DEFAULT 0)",
  );
}

function audit(req: any, target: number | null, action: string, details: any = {}): number {
  localSqlite.run(
    "INSERT INTO aura_account_audit(actor_user_id,target_user_id,action,details,created_at) VALUES(?,?,?,?,?)",
    [Number(req.user.id), target, action, JSON.stringify(details), Date.now()],
  );
  return Number(localSqlite.exec("SELECT last_insert_rowid()")[0]?.values?.[0]?.[0] || 0);
}

// Durabilidade da conta (furo Nataly 19/12/2026): SQLite vive em RAM no
// Cloud Run e persistLocalSqlite() é no-op em produção — responder 201 sem
// confirmar fora da RAM fazia a conta sumir no próximo restart/checkpoint
// antigo. Write-through Neon (mesmo padrão do caixa) ANTES de responder +
// checkpoint Drive em seguida; se não confirmar, desfaz e responde 503.
async function confirmAccountDurable(userId: number, auditId: number): Promise<void> {
  queueDurableRow("users", userId);
  queueDurableRow("aura_account_controls", userId);
  if (auditId > 0) queueDurableRow("aura_account_audit", auditId);
  await flushDurableRows(); // lança se Neon não confirmar (fail-closed)
  requestDurableCheckpoint("account-branches");
  persistLocalSqlite();
}
function snapshotAccount(id: number) {
  const u = localSqlite.exec("SELECT username,email,password,role,enterprise_id FROM users WHERE id=?", [id])[0]?.values?.[0];
  const c = localSqlite.exec("SELECT status,permissions FROM aura_account_controls WHERE user_id=?", [id])[0]?.values?.[0];
  return { u: u ? [...u] : null, c: c ? [...c] : null };
}
function restoreAccount(req: any, id: number, snap: ReturnType<typeof snapshotAccount>) {
  if (snap.u) localSqlite.run(
    "INSERT INTO users(id,username,email,password,role,enterprise_id) VALUES(?,?,?,?,?,?) " +
    "ON CONFLICT(id) DO UPDATE SET username=excluded.username,email=excluded.email,password=excluded.password,role=excluded.role,enterprise_id=excluded.enterprise_id",
    [id, ...snap.u]);
  else localSqlite.run("DELETE FROM users WHERE id=?", [id]);
  if (snap.c) setControls(req, id, String(snap.c[0]), j(snap.c[1]));
  else localSqlite.run("DELETE FROM aura_account_controls WHERE user_id=?", [id]);
}
const durableError = (res: any) => res.status(503).json({
  message: "Não foi possível confirmar a gravação durável da conta. Nada foi alterado; tente de novo.",
  code: "ACCOUNT_DURABILITY_NOT_CONFIRMED",
});

function setControls(req: any, userId: number, status: string, permissions: any) {
  localSqlite.run(
    "INSERT INTO aura_account_controls(user_id,status,permissions,updated_by,updated_at) VALUES(?,?,?,?,?) " +
    "ON CONFLICT(user_id) DO UPDATE SET status=excluded.status,permissions=excluded.permissions,updated_by=excluded.updated_by,updated_at=excluded.updated_at",
    [userId, status, JSON.stringify(permissions), Number(req.user.id), Date.now()],
  );
}

function rows(req: any) {
  const e = eid(req);
  const q = localSqlite.exec(
    "SELECT id,username,email,role,enterprise_id FROM users WHERE enterprise_id=? ORDER BY CASE WHEN LOWER(role)='owner' THEN 0 ELSE 1 END,id",
    [e],
  );
  const out: any[] = [];
  for (const r of q[0]?.values || []) {
    const id = Number(r[0]);
    const c = localSqlite.exec("SELECT status,permissions FROM aura_account_controls WHERE user_id=?", [id])[0]?.values?.[0];
    const p = c ? j(c[1]) : defaults(String(r[3]));
    if (!c) setControls(req, id, "active", p);
    const ll = localSqlite.exec("SELECT MAX(created_at) FROM user_sessions WHERE user_id=? AND type='login'", [id])[0]?.values?.[0]?.[0] || null;
    const la = localSqlite.exec("SELECT MAX(created_at) FROM aura_account_audit WHERE actor_user_id=? OR target_user_id=?", [id, id])[0]?.values?.[0]?.[0] || null;
    const last = localSqlite.exec("SELECT ip_address,user_agent FROM user_sessions WHERE user_id=? AND type='login' ORDER BY created_at DESC LIMIT 1", [id])[0]?.values?.[0] || [];
    let active = 0;
    for (const s of localSqlite.exec("SELECT sess,expire FROM aura_sessions WHERE expire>?", [Date.now()])[0]?.values || []) {
      if (Number(j(s[0])?.passport?.user) === id) active++;
    }
    out.push({
      id, username: String(r[1]), email: r[2] ?? null, role: String(r[3]),
      enterpriseId: e,
      enterpriseName: localSqlite.exec("SELECT name FROM enterprises WHERE id=?", [e])[0]?.values?.[0]?.[0] || null,
      status: String(c?.[0] || "active"), permissions: p,
      lastLogin: dateIso(ll), lastActivity: dateIso(la), activeSessions: active,
      lastIp: last[0] ?? null, lastDevice: last[1] ?? null,
    });
  }
  persistLocalSqlite();
  return out;
}

const findByUsername = (username: string) =>
  localSqlite.exec("SELECT id FROM users WHERE LOWER(username)=LOWER(?)", [username])[0]?.values?.[0];
const findByEmail = (email: string) =>
  localSqlite.exec("SELECT id FROM users WHERE LOWER(email)=LOWER(?)", [email])[0]?.values?.[0];

export function registerAccountBranchesSqliteRoutes(app: Express) {
  ensure();

  app.get("/api/admin/account-branches", (req: any, res: any) => {
    if (!isOwner(req)) return res.status(403).json({ message: "Acesso restrito à conta master." });
    if (eid(req) <= 0) return res.status(409).json({ message: "A conta master precisa estar vinculada a um estabelecimento." });
    const accounts = rows(req);
    const e = eid(req);
    const a = localSqlite.exec(
      "SELECT id,actor_user_id,target_user_id,action,details,created_at FROM aura_account_audit WHERE target_user_id IN (SELECT id FROM users WHERE enterprise_id=?) OR actor_user_id IN (SELECT id FROM users WHERE enterprise_id=?) ORDER BY created_at DESC LIMIT 150",
      [e, e],
    )[0];
    return res.json({
      accounts,
      audit: (a?.values || []).map((r: any[]) => ({ id: r[0], actorUserId: r[1], targetUserId: r[2], action: r[3], details: j(r[4]), createdAt: dateIso(r[5]) })),
      modules: MODULES, actions: ACTIONS,
    });
  });

  // Criar conta vinculada: subordinada, outra master ou trader (sócio, só
  // Renda Variável). A empresa é herdada do master autenticado — sem isso a
  // conta nascia com enterprise_id NULL e nunca aparecia neste painel.
  app.post("/api/admin/account-branches", async (req: any, res: any) => {
    if (!isOwner(req)) return res.status(403).json({ message: "Acesso restrito à conta master." });
    const plan = planBranchAccountCreation({
      accountType: req.body?.accountType,
      masterEnterpriseId: eid(req),
      username: req.body?.username,
      email: req.body?.email,
      password: req.body?.password,
    });
    if (!plan.ok) return res.status(plan.status).json({ message: plan.message });
    const username = String(req.body.username).trim();
    if (findByUsername(username)) return res.status(409).json({ message: "Nome de usuário já existe." });
    if (plan.email && findByEmail(plan.email)) return res.status(409).json({ message: "Este e-mail já está em uso." });
    localSqlite.run(
      "INSERT INTO users(username,email,password,role,enterprise_id) VALUES(?,?,?,?,?)",
      [username, plan.email, await hash(String(req.body.password)), plan.role, plan.enterpriseId],
    );
    const id = Number(localSqlite.exec("SELECT last_insert_rowid()")[0]?.values?.[0]?.[0]);
    setControls(req, id, "active", plan.permissions);
    const auditId = audit(req, id, "account.created", { username, role: plan.role, enterpriseId: plan.enterpriseId });
    try { await confirmAccountDurable(id, auditId); } catch (e: any) {
      console.error("[ACCOUNT-BRANCHES] create durability failed:", e?.message || e);
      localSqlite.run("DELETE FROM aura_account_controls WHERE user_id=?", [id]);
      localSqlite.run("DELETE FROM aura_account_audit WHERE id=?", [auditId]);
      localSqlite.run("DELETE FROM users WHERE id=?", [id]);
      return durableError(res);
    }
    return res.status(201).json({
      id, username, email: plan.email, role: plan.role,
      enterpriseId: plan.enterpriseId, status: "active", permissions: plan.permissions,
    });
  });

  app.post("/api/admin/account-branches/link-existing", async (req: any, res: any) => {
    if (!isOwner(req)) return res.status(403).json({ message: "Acesso restrito à conta master." });
    const u = String(req.body?.username || "").trim(), e = eid(req);
    if (e <= 0) return res.status(409).json({ message: "A conta master precisa estar vinculada a um estabelecimento." });
    const r = localSqlite.exec("SELECT id,username,role,enterprise_id FROM users WHERE LOWER(username)=LOWER(?)", [u])[0]?.values?.[0];
    if (!r) return res.status(404).json({ message: "Conta não encontrada." });
    if (Number(r[0]) === Number(req.user.id) || String(r[1]).toLowerCase() === "skelletu")
      return res.status(403).json({ message: "A conta raiz não pode ser vinculada como subordinada." });
    if (String(r[2]).toLowerCase() === "owner")
      return res.status(400).json({ message: "Outra conta master deve ser gerenciada como master, não vinculada como subordinada." });
    if (r[3] != null && Number(r[3]) !== e)
      return res.status(409).json({ message: "Esta conta já pertence a outro estabelecimento." });
    localSqlite.run("UPDATE users SET enterprise_id=? WHERE id=?", [e, Number(r[0])]);
    // Trader vinculado (ex.: criado antes, sem empresa) entra restrito:
    // permissões voltam ao padrão só-Renda-Variável, nunca ao de subordinada.
    const role = String(r[2]).toLowerCase();
    const existing = localSqlite.exec("SELECT status FROM aura_account_controls WHERE user_id=?", [Number(r[0])])[0]?.values?.[0];
    if (role === "trader" || !existing)
      setControls(req, Number(r[0]), String(existing?.[0] || "active"), defaults(role));
    const auditId = audit(req, Number(r[0]), "account.linked", { enterpriseId: e, role });
    try { await confirmAccountDurable(Number(r[0]), auditId); } catch (err: any) {
      console.error("[ACCOUNT-BRANCHES] link durability failed:", err?.message || err);
      localSqlite.run("UPDATE users SET enterprise_id=? WHERE id=?", [r[3], Number(r[0])]);
      localSqlite.run("DELETE FROM aura_account_audit WHERE id=?", [auditId]);
      return durableError(res);
    }
    return res.json({ ok: true, id: Number(r[0]), enterpriseId: e, role });
  });

  app.patch("/api/admin/account-branches/:id", async (req: any, res: any) => {
    if (!isOwner(req)) return res.status(403).json({ message: "Acesso restrito à conta master." });
    const id = Number(req.params.id);
    const r = localSqlite.exec("SELECT username,role,enterprise_id FROM users WHERE id=?", [id])[0]?.values?.[0];
    if (!r || Number(r[2]) !== eid(req)) return res.status(404).json({ message: "Conta não encontrada." });
    const b = req.body || {};
    const currentRole = String(r[1]).toLowerCase();
    const effectiveRole = b.role !== undefined ? String(b.role).toLowerCase() : currentRole;

    // Valida tudo antes de gravar qualquer campo.
    if (b.role !== undefined) {
      if (!ROLES.includes(effectiveRole)) return res.status(400).json({ message: "Perfil inválido." });
      if (id === Number(req.user.id) && effectiveRole !== "owner")
        return res.status(400).json({ message: "A conta master autenticada não pode perder o perfil master." });
    }
    if (b.status !== undefined && !["active", "suspended"].includes(String(b.status).toLowerCase()))
      return res.status(400).json({ message: "Status inválido." });
    if (b.username !== undefined) {
      const username = String(b.username).trim();
      if (username.length < 3 || username.length > 32)
        return res.status(400).json({ message: "Usuário deve ter entre 3 e 32 caracteres." });
      const dup = findByUsername(username);
      if (dup && Number(dup[0]) !== id) return res.status(409).json({ message: "Nome de usuário já existe." });
    }
    if (b.email !== undefined) {
      const email = String(b.email || "").trim().toLowerCase() || null;
      if (effectiveRole === "trader" && !email)
        return res.status(400).json({ message: "Trader precisa de um e-mail válido: é com ele que ele faz login." });
      if (email) {
        const dup = findByEmail(email);
        if (dup && Number(dup[0]) !== id) return res.status(409).json({ message: "Este e-mail já está em uso." });
      }
    }
    if (b.password && !isValidPasswordForRole(effectiveRole, String(b.password)))
      return res.status(400).json({ message: passwordRuleMessage(effectiveRole) });

    const snap = snapshotAccount(id);
    if (b.username !== undefined) localSqlite.run("UPDATE users SET username=? WHERE id=?", [String(b.username).trim(), id]);
    if (b.email !== undefined) localSqlite.run("UPDATE users SET email=? WHERE id=?", [String(b.email || "").trim().toLowerCase() || null, id]);
    if (b.role !== undefined) localSqlite.run("UPDATE users SET role=? WHERE id=?", [effectiveRole, id]);
    if (b.password) localSqlite.run("UPDATE users SET password=? WHERE id=?", [await hash(String(b.password)), id]);

    // Status/permissões num upsert só. Trocar o perfil sem enviar permissões
    // aplica o padrão do novo perfil (virar trader restringe na hora).
    const control = localSqlite.exec("SELECT status,permissions FROM aura_account_controls WHERE user_id=?", [id])[0]?.values?.[0];
    let permissions: any = control ? j(control[1]) : defaults(currentRole);
    if (b.permissions) {
      permissions = {};
      for (const m of MODULES) {
        const g = b.permissions[m] || {};
        permissions[m] = Object.fromEntries(ACTIONS.map((a) => [a, Boolean(g[a])]));
      }
    } else if (b.role !== undefined && effectiveRole !== currentRole) {
      permissions = defaults(effectiveRole);
    }
    const status = b.status !== undefined ? String(b.status).toLowerCase() : String(control?.[0] || "active");
    if (b.status !== undefined || b.permissions || b.role !== undefined)
      setControls(req, id, status, permissions);

    const auditId = audit(req, id, "account.updated", { fields: Object.keys(b), role: effectiveRole });
    try { await confirmAccountDurable(id, auditId); } catch (e: any) {
      console.error("[ACCOUNT-BRANCHES] update durability failed:", e?.message || e);
      restoreAccount(req, id, snap);
      localSqlite.run("DELETE FROM aura_account_audit WHERE id=?", [auditId]);
      return durableError(res);
    }
    return res.json(rows(req).find((x: any) => x.id === id) || { ok: true, id });
  });

  app.delete("/api/admin/account-branches/:id", async (req: any, res: any) => {
    if (!isOwner(req)) return res.status(403).json({ message: "Acesso restrito à conta master." });
    const id = Number(req.params.id);
    const r = localSqlite.exec("SELECT username,role,enterprise_id FROM users WHERE id=?", [id])[0]?.values?.[0];
    if (!r || Number(r[2]) !== eid(req)) return res.status(404).json({ message: "Conta não encontrada." });
    if (id === Number(req.user.id) || String(r[0]).toLowerCase() === "skelletu" || String(r[1]).toLowerCase() === "owner")
      return res.status(403).json({ message: "Conta master não pode ser removida por este fluxo." });
    const snap = snapshotAccount(id);
    localSqlite.run("DELETE FROM aura_account_controls WHERE user_id=?", [id]);
    localSqlite.run("DELETE FROM users WHERE id=?", [id]);
    const auditId = audit(req, id, "account.deleted", { username: r[0], role: r[1] });
    try { await confirmAccountDurable(id, auditId); } catch (e: any) {
      console.error("[ACCOUNT-BRANCHES] delete durability failed:", e?.message || e);
      restoreAccount(req, id, snap);
      localSqlite.run("DELETE FROM aura_account_audit WHERE id=?", [auditId]);
      return durableError(res);
    }
    return res.json({ ok: true, id });
  });
}
