import { localSqlite } from "./db.js";
import { neonPool } from "./neon-db.js";
import { verifyMcpAccessToken } from "./mcp-oauth.js";

/**
 * Autenticação compartilhada das rotas novas da Central de Marketing IA.
 *
 * Aceita duas formas de acesso, sem mudar o comportamento das rotas antigas:
 *  1. Sessão Passport da Aura (navegador): usuário owner/admin com enterpriseId.
 *  2. Token MCP com escopo (aura.read / aura.execute): a empresa é resolvida
 *     pela tabela users (SQLite local primeiro, Neon como fallback) a partir do
 *     `sub` do token. É isso que permite à Muse (via MCP /mcp) operar o módulo
 *     sem sessão de navegador — os tools do MCP usam esse caminho.
 *
 * Nunca aceita token de usuário, senha ou chave de provedor como credencial.
 * Retorna o enterpriseId ou null (e já responde 401/403 quando for o caso).
 */
type McpScope = "aura.read" | "aura.execute";

function bearerToken(req: any): string {
  return String(req.headers?.authorization || "").replace(/^Bearer\s+/i, "").trim();
}

function mcpResource(): string {
  return String(
    process.env.AURA_MCP_RESOURCE_URL ??
      process.env.MCP_RESOURCE_URL ??
      "https://integrated-system-1c86.onrender.com",
  ).replace(/\/$/, "");
}

function verifyMcp(raw: string, scope: McpScope): any {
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

async function enterpriseOfUserId(userId: number): Promise<{ enterpriseId: number; role: string } | null> {
  if (!Number.isSafeInteger(userId) || userId <= 0) return null;
  try {
    const row = localSqlite
      .exec("SELECT enterprise_id, role FROM users WHERE id=? LIMIT 1", [userId])[0]
      ?.values?.[0];
    if (row) return { enterpriseId: Number(row[0] || 0), role: String(row[1] || "") };
  } catch {
    // SQLite indisponível aqui: tenta o Neon abaixo.
  }
  try {
    if (!neonPool) return null;
    const result = await neonPool.query(
      "SELECT enterprise_id, role FROM users WHERE id=$1 LIMIT 1",
      [userId],
    );
    const row = result.rows?.[0];
    if (!row) return null;
    return { enterpriseId: Number(row.enterprise_id || 0), role: String(row.role || "") };
  } catch {
    return null;
  }
}

export async function marketingTenantFromRequest(
  req: any,
  res: any,
  scope: McpScope = "aura.read",
): Promise<number | null> {
  // 1) Sessão Passport (o caminho usado pelo front).
  try {
    if (typeof req.isAuthenticated === "function" && req.isAuthenticated() && req.user) {
      const role = String(req.user?.role || "").toLowerCase();
      const enterpriseId = Number(req.user?.enterpriseId || 0);
      if (["owner", "admin"].includes(role) && enterpriseId > 0) return enterpriseId;
      res.status(403).json({ message: "Acesso restrito à gestão do marketing." });
      return null;
    }
  } catch {
    // Cai para a tentativa via token MCP abaixo.
  }
  // 2) Token MCP com escopo (o caminho usado pela Muse e por outros clientes MCP).
  const claims = verifyMcp(bearerToken(req), scope);
  if (claims) {
    const owner = await enterpriseOfUserId(Number(claims.sub));
    if (owner && ["owner", "admin"].includes(owner.role.toLowerCase()) && owner.enterpriseId > 0) {
      return owner.enterpriseId;
    }
    res.status(403).json({ message: "Acesso restrito à gestão do marketing." });
    return null;
  }
  res.status(401).json({ message: "Sessão autenticada ou token MCP com escopo é necessário." });
  return null;
}

/** Tenant síncrono para rotas que só atendem sessão (ex.: SSE/EventSource). */
export function marketingTenantFromSession(req: any, res: any): number | null {
  if (typeof req.isAuthenticated === "function" && req.isAuthenticated() && req.user) {
    const role = String(req.user?.role || "").toLowerCase();
    const enterpriseId = Number(req.user?.enterpriseId || 0);
    if (["owner", "admin"].includes(role) && enterpriseId > 0) return enterpriseId;
  }
  res.status(401).json({ message: "Sessão autenticada é necessária." });
  return null;
}
