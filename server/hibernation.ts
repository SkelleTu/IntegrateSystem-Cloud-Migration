import type { Express, NextFunction, Request, Response } from "express";
import { localSqlite } from "./db";
import { backupSqliteToGoogleDrive } from "./googleDriveBackup";

// Estado persistente no SQLite canônico (checkpoint Drive): sobrevive a
// logout, deploy e scale-to-zero. Nunca em memória/localStorage.
let cached: boolean | null = null;
function ensureTable() {
  localSqlite.exec(`CREATE TABLE IF NOT EXISTS aura_hibernation (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    hibernating INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    updated_by TEXT
  )`);
}
export function isHibernating(): boolean {
  if (cached !== null) return cached;
  try {
    ensureTable();
    const rows = localSqlite.exec("SELECT hibernating FROM aura_hibernation WHERE id = 1");
    cached = Number(rows[0]?.values?.[0]?.[0] ?? 0) === 1;
  } catch { cached = false; }
  return cached;
}
export async function setHibernating(value: boolean, by: string) {
  ensureTable();
  localSqlite.run(
    `INSERT INTO aura_hibernation (id, hibernating, updated_at, updated_by)
     VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
     hibernating = excluded.hibernating, updated_at = excluded.updated_at,
     updated_by = excluded.updated_by`,
    [value ? 1 : 0, new Date().toISOString(), by],
  );
  cached = value;
  // Checkpoint imediato: estado + dados sobrevivem a deploy/scale-to-zero.
  await backupSqliteToGoogleDrive();
}
const isMaster = (req: Request) => {
  const u: any = (req as any).user;
  return Boolean(u) && (String(u.role || "").toLowerCase() === "owner" ||
    String(u.username || "").toLowerCase() === "skelletu");
};
// Rotas liberadas hibernando: status, login/logout, acordar (mestre), health.
const ALLOWED = [/^\/api\/hibernation/, /^\/api\/login/, /^\/api\/logout/,
  /^\/api\/user/, /^\/api\/auth/, /^\/health/, /^\/ready/, /^\/api\/health/, /^\/api\/ready/];
export function registerHibernation(app: Express) {
  app.get("/api/hibernation", (_req, res) => res.json({ hibernating: isHibernating() }));
  app.post("/api/hibernation", async (req: Request, res: Response) => {
    if (!isMaster(req)) return res.status(403).json({ ok: false, error: "Somente a conta mestre pode hibernar/acordar." });
    const value = Boolean((req.body as any)?.hibernating);
    try {
      await setHibernating(value, String((req as any).user.username || "master"));
      res.json({ ok: true, hibernating: value });
    } catch (e: any) {
      res.status(503).json({ ok: false, error: "Checkpoint não confirmado; estado não aplicado com segurança.", detail: e?.message });
    }
  });
  // Gate: hibernando, API responde 503 curto (sem segurar conexão/polling/SSE),
  // exceto rotas liberadas. Background checa isHibernating() e pula ciclos.
  app.use("/api", (req: Request, res: Response, next: NextFunction) => {
    if (!isHibernating()) return next();
    if (ALLOWED.some((r) => r.test(req.path))) return next();
    res.setHeader("Retry-After", "3600");
    return res.status(503).json({ hibernating: true, message: "Aura hibernando. Acorde com a conta mestre." });
  });
}
