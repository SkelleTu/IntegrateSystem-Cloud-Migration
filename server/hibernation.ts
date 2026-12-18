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
  if(!value){ void import("./replicaSync.js").then(m=>m.startReplicaSyncScheduler()).catch(()=>{}); }
  // Checkpoint imediato: estado + dados sobrevivem a deploy/scale-to-zero.
  const checkpoint = backupSqliteToGoogleDrive().catch((e: any) => console.error("[hibernation] checkpoint Drive falhou (estado ja aplicado):", e?.message || e)); await Promise.race([checkpoint, new Promise((r) => setTimeout(r, value ? 10_000 : 1_500))]); // ACORDAR nao trava no Drive: checkpoint segue async
}
const isMaster = (req: Request) => {
  const u: any = (req as any).user;
  return Boolean(u) && (String(u.role || "").toLowerCase() === "owner" ||
    String(u.username || "").toLowerCase() === "skelletu");
};
// Rotas liberadas hibernando: status, login/logout, acordar (mestre), health.
const ALLOWED = [/^\/api\/hibernation/, /^\/api\/login/, /^\/api\/logout/,
  /^\/api\/user/, /^\/api\/auth/, /^\/health/, /^\/ready/, /^\/api\/health/, /^\/api\/ready/];

// AUTO-HIBERNAR (ordem Victor 14/12/2026): 5 min sem atividade REAL do
// usuário hiberna sozinha, mesmo com a web aberta em algum dispositivo.
// Atividade real = clique/tecla/navegação/scroll/toque no cliente, que
// avisa POST /api/hibernation/activity (throttle no cliente). Polling
// automático NÃO chama esse endpoint, logo não segura a Aura acordada.
export const AUTO_HIBERNATE_MS = Math.max(60_000,
  Number(process.env.AURA_AUTO_HIBERNATE_MS || 5 * 60_000));
// Graça pós-boot/deploy: conta como atividade para não hibernar no meio
// da subida nem antes de alguém conseguir usar.
let lastActivityAt = Date.now();
let autoTimer: NodeJS.Timeout | null = null;
export function noteRealActivity() { lastActivityAt = Date.now(); } export function wakeOnEntry() { noteRealActivity(); if (isHibernating()) void setHibernating(false, "wake-on-entry").catch((e: any) => console.error("[hibernation] wake-on-entry falhou:", e?.message || e)); } // LEI Victor: acessar a URL acorda sozinha, sem botao/overlay bloqueando

function startAutoHibernate() {
  if (autoTimer) return;
  autoTimer = setInterval(() => {
    if (isHibernating()) return;
    if (Date.now() - lastActivityAt < AUTO_HIBERNATE_MS) return;
    // Evita loop de tentativas a cada 15s se o checkpoint falhar:
    // próxima tentativa em ~1 min.
    lastActivityAt = Date.now() - AUTO_HIBERNATE_MS + 60_000;
    setHibernating(true, "auto-inatividade-5min")
      .then(() => console.log("[hibernation] auto-hibernou: 5 min sem atividade real"))
      .catch((e) => console.error("[hibernation] auto-hibernar falhou:", e?.message || e));
  }, 15_000);
  // unref: o timer nunca segura a instância acordada sozinho.
  autoTimer.unref?.();
}

export function registerHibernation(app: Express) {
  startAutoHibernate();
  app.get("/api/hibernation", (_req, res) => res.json({
    hibernating: isHibernating(),
    autoHibernateMs: AUTO_HIBERNATE_MS,
    idleMs: Math.max(0, Date.now() - lastActivityAt),
  }));
  // Ping de atividade real: qualquer usuário logado conta (ninguém mexendo
  // = hiberna). Sem sessão, não conta. Polling não passa por aqui.
  app.post("/api/hibernation/activity", (req: Request, res: Response) => {
    if (!(req as any).user) return res.status(401).json({ ok: false });
    noteRealActivity();
    res.json({ ok: true, autoHibernateMs: AUTO_HIBERNATE_MS });
  });
  app.post("/api/hibernation", async (req: Request, res: Response) => {
    if (!isMaster(req)) return res.status(403).json({ ok: false, error: "Somente a conta mestre pode hibernar/acordar." });
    const value = Boolean((req.body as any)?.hibernating);
    try {
      await setHibernating(value, String((req as any).user.username || "master"));
      if (!value) noteRealActivity(); // acordou: janela nova de 5 min
      res.json({ ok: true, hibernating: value });
    } catch (e: any) {
      res.status(503).json({ ok: false, error: "Checkpoint não confirmado; estado não aplicado com segurança.", detail: e?.message });
    }
  });
  // Gate: hibernando, API responde 503 curto (sem segurar conexão/polling/SSE),
  // exceto rotas liberadas. Background checa isHibernating() e pula ciclos.
  app.use((req: Request, _res: Response, next: NextFunction) => { const accept = String(req.headers.accept || ""); if (req.method === "GET" && accept.includes("text/html") && !req.path.startsWith("/api") && !/\.[a-z0-9]+$/i.test(req.path)) wakeOnEntry(); next(); }); app.use("/api", (req: Request, res: Response, next: NextFunction) => {
    if (!isHibernating()) return next();
    if (ALLOWED.some((r) => r.test(req.path))) return next();
    res.setHeader("Retry-After", "3600");
    return res.status(503).json({ hibernating: true, message: "Aura hibernando. Acorde com a conta mestre." });
  });
}
