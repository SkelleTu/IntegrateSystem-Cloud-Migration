import type { Express, NextFunction, Request, Response } from "express";
import { localSqlite } from "./db";
import { isLocalMode } from "./local-mode.js";
import {
  backupSqliteToGoogleDrive,
  startGoogleDriveBackupScheduler,
  stopGoogleDriveBackupScheduler,
  isBackupExportInFlight,
  waitForBackupExportIdle,
  setBackupSchedulerGate,
} from "./googleDriveBackup";

// Estado persistente no SQLite canônico (checkpoint Drive): sobrevive a
// logout, deploy e scale-to-zero. Nunca em memória/localStorage.
let cached: boolean | null = null;
let cachedEpoch = "";
export const HIBERNATE_HOLD_COOKIE = "aura_hibernate_hold";
function ensureTable() {
  localSqlite.exec(`CREATE TABLE IF NOT EXISTS aura_hibernation (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    hibernating INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    updated_by TEXT
  )`);
}
export function isHibernating(): boolean {
  // MODO LOCAL: hibernação é economia de Cloud Run; no aparelho ela só
  // travaria o app (503 após 5 min idle). Nunca hiberna local.
  if (isLocalMode()) return false;
  if (cached !== null) return cached;
  try {
    ensureTable();
    const rows = localSqlite.exec("SELECT hibernating, updated_at FROM aura_hibernation WHERE id = 1");
    cached = Number(rows[0]?.values?.[0]?.[0] ?? 0) === 1;
    cachedEpoch = String(rows[0]?.values?.[0]?.[1] ?? "");
  } catch { cached = false; cachedEpoch = ""; }
  return cached;
}
export async function setHibernating(value: boolean, by: string) {
  if (isLocalMode()) return; // ver isHibernating(): local nunca hiberna
  // Não hibernar com export ativo (21/12/2026): export sob CPU-throttling
  // ficava preso e o checkpoint nunca fechava. Espera o export concluir
  // (teto 3min) antes de aplicar o estado e checkpointar com a flag nova.
  const exportWasInFlight = isBackupExportInFlight();
  if (value && exportWasInFlight) {
    console.log("[hibernation] aguardando export em andamento antes de hibernar...");
    await waitForBackupExportIdle(180_000);
  }
  ensureTable();
  const epoch = new Date().toISOString();
  localSqlite.run(
    `INSERT INTO aura_hibernation (id, hibernating, updated_at, updated_by)
     VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
     hibernating = excluded.hibernating, updated_at = excluded.updated_at,
     updated_by = excluded.updated_by`,
    [value ? 1 : 0, epoch, by],
  );
  cached = value;
  cachedEpoch = epoch;
  if (!value) {
    // Wake reinicia o scheduler de backup (21/12/2026: scheduler não
    // reiniciava no wake e o checkpoint ficava velho/amarelo). O relógio
    // da graça de boot recomeça aqui; pendência durável retoma no start.
    startGoogleDriveBackupScheduler();
    void import("./replicaSync.js").then(m=>m.startReplicaSyncScheduler()).catch(()=>{});
  }
  // Checkpoint imediato: estado + dados sobrevivem a deploy/scale-to-zero.
  // Wake com export pré-wake em voo: o snapshot dele ainda diz
  // "hibernando"; ao concluir, checkpoint de novo com o estado acordado.
  const checkpoint = backupSqliteToGoogleDrive()
    .then((id) => (!value && exportWasInFlight ? backupSqliteToGoogleDrive() : id))
    .catch((e: any) => console.error("[hibernation] checkpoint Drive falhou (estado ja aplicado):", e?.message || e)); await Promise.race([checkpoint, new Promise((r) => setTimeout(r, value ? 10_000 : 1_500))]); // ACORDAR nao trava no Drive: checkpoint segue async
  // Hibernando: scheduler parado (tick também pula via gate). Export já
  // disparado acima segue rastreado; se não concluir, o wake retoma a
  // pendência pelo scheduler reiniciado — nunca fica preso sem dono.
  if (value) stopGoogleDriveBackupScheduler();
}
// Gate p/ o scheduler/flush pularem ciclos hibernando (sem import
// circular). App instalado em uso conta como atividade p/ o backup
// (ele não depende da web acordada): checkpoint roda durante o uso,
// sem virar a flag de hibernação da web.
let lastInstalledAppAt = 0;
export function noteInstalledAppActivity() { lastInstalledAppAt = Date.now(); }
export function backupShouldPause(): boolean {
  return isHibernating() && Date.now() - lastInstalledAppAt > 10 * 60_000;
}
setBackupSchedulerGate(backupShouldPause);
// App instalado não depende da web acordada (Victor 19/12/2026):
// bancos/login funcionam com a web hibernando, sem prompt de wake.
// Hibernação é economia de custo da web, não trava do app; a sessão e
// as permissões seguem exigidas normalmente nas rotas.
export function isInstalledAppRequest(req: Request): boolean {
  return String(req.headers["x-aura-client"] || "") === "installed-app";
}
export function hibernationEpoch(): string { isHibernating(); return cachedEpoch; }
function isReloadNavigation(req: Request): boolean {
  const cc = JSON.stringify(req.headers); if (cc.includes("max-age=0") || cc.includes("no-cache")) return true;
  // Reload da MESMA rota: o navegador manda Referer = própria URL em
  // navegação document. Entrada nova (digitar URL, aba nova, favorito,
  // link de outra rota) não tem esse referer idêntico e acorda.
  const referer = String(req.headers.referer || req.headers.referrer || "");
  if (!referer) return false;
  try {
    const ref = new URL(referer);
    const host = String(req.headers.host || "");
    return (!host || ref.host === host) && ref.pathname === req.path;
  } catch { return false; }
}
const isMaster = (req: Request) => {
  const u: any = (req as any).user;
  return Boolean(u) && (String(u.role || "").toLowerCase() === "owner" ||
    String(u.username || "").toLowerCase() === "skelletu");
};
// Rotas liberadas hibernando: status, login/logout, acordar (mestre), health.
const ALLOWED = [/^\/api\/hibernation/, /^\/api\/login/, /^\/api\/logout/,
  /^\/api\/user/, /^\/api\/auth/, /^\/api\/bootstrap/, /^\/health/, /^\/ready/, /^\/api\/health/, /^\/api\/ready/];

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
export function noteRealActivity() { lastActivityAt = Date.now(); }
export function wakeOnEntry(req?: Request, res?: Response): boolean {
  noteRealActivity();
  if (!isHibernating()) return false;
  // BUG 18/12: HIBERNAR recarregava a página e o wake-on-entry acordava
  // no mesmo instante. Reload da mesma sessão/rota NÃO é entrada nova:
  // mantém hibernando (overlay). Só entrada nova pela URL acorda.
  if (req && isReloadNavigation(req)) return false;
  res?.setHeader("Set-Cookie", `${HIBERNATE_HOLD_COOKIE}=; Path=/; SameSite=Lax; Max-Age=0`);
  void setHibernating(false, "wake-on-entry").catch((e: any) => console.error("[hibernation] wake-on-entry falhou:", e?.message || e));
  return true;
}

function startAutoHibernate() {
  if (isLocalMode() || autoTimer) return;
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
    epoch: hibernationEpoch(),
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
  // Shell PWA/cache pode abrir sem GET HTML no servidor: entrada nova
  // (navigationType != reload, sem marcador da sessão) acorda igual à URL.
  // Reload nunca acorda por aqui. Equivale ao wake-on-entry público da URL.
  let wakeEntryHits: number[] = [];
  app.post("/api/hibernation/wake-entry", async (req: Request, res: Response) => {
    if (String((req.body as any)?.navigationType || "") === "reload") {
      return res.json({ ok: true, hibernating: isHibernating(), epoch: hibernationEpoch(), woke: false });
    }
    const now = Date.now();
    wakeEntryHits = wakeEntryHits.filter((t) => now - t < 60_000);
    if (wakeEntryHits.length >= 20) return res.status(429).json({ ok: false, error: "Muitas tentativas de acordar." });
    wakeEntryHits.push(now);
    const woke = isHibernating();
    if (woke) { await setHibernating(false, "wake-entry"); noteRealActivity(); }
    res.setHeader("Set-Cookie", `${HIBERNATE_HOLD_COOKIE}=; Path=/; SameSite=Lax; Max-Age=0`);
    res.json({ ok: true, hibernating: false, epoch: hibernationEpoch(), woke });
  });
  app.post("/api/hibernation", async (req: Request, res: Response) => {
    if (!isMaster(req)) return res.status(403).json({ ok: false, error: "Somente a conta mestre pode hibernar/acordar." });
    const value = Boolean((req.body as any)?.hibernating);
    try {
      await setHibernating(value, String((req as any).user.username || "master"));
      if (!value) noteRealActivity(); // acordou: janela nova de 5 min
      // Cookie de sessão da aba que hibernou: reload dela não acorda.
      res.setHeader("Set-Cookie", value
        ? `${HIBERNATE_HOLD_COOKIE}=${encodeURIComponent(hibernationEpoch())}; Path=/; SameSite=Lax; HttpOnly`
        : `${HIBERNATE_HOLD_COOKIE}=; Path=/; SameSite=Lax; Max-Age=0`);
      res.json({ ok: true, hibernating: value, epoch: hibernationEpoch() });
    } catch (e: any) {
      res.status(503).json({ ok: false, error: "Checkpoint não confirmado; estado não aplicado com segurança.", detail: e?.message });
    }
  });
  // Gate: hibernando, API responde 503 curto (sem segurar conexão/polling/SSE),
  // exceto rotas liberadas. Background checa isHibernating() e pula ciclos.
  // Wake-on-entry fica só em app.ts (antes do estático), com decisão
  // reload × entrada nova. Aqui só o gate da API.
  app.use("/api", (req: Request, res: Response, next: NextFunction) => {
    if (isInstalledAppRequest(req)) {
      // Uso real do app conta atividade só em escrita/login; polling de
      // status não segura a instância acordada sozinho. P/ o backup,
      // qualquer uso do app (inclusive status) libera o checkpoint.
      noteInstalledAppActivity();
      if (req.method !== "GET" && req.method !== "HEAD") noteRealActivity();
      return next();
    }
    if (!isHibernating()) return next();
    if (ALLOWED.some((r) => r.test(req.path))) return next();
    res.setHeader("Retry-After", "3600");
    return res.status(503).json({ hibernating: true, message: "Aura hibernando. Acorde com a conta mestre." });
  });
}
