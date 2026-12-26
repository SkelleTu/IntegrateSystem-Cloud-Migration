// Prova local do bug de logout PC 23/12/2026 15:21 (Nataly voltava logada).
// Reproduz com express-session real + NeonSessionStore (pool fake):
// 1) login grava sessão; 2) logout revoga + destrói; 3) escrita
// concorrente (store.set de requisição em voo, ex.: /api/user antigo
// gravando lastSeenTouch) NÃO ressuscita; 4) GET /api/user com o cookie
// antigo responde 401; 5) login novo (sid novo) funciona.
import assert from "node:assert/strict";
import fs from "node:fs";
import express from "express";
import session from "express-session";
import { NeonSessionStore } from "../server/neon-session-store";
import { revokeSession, isSessionRevoked } from "../server/session-revocation";

type Row = { sess: string; expire: number };
const rows = new Map<string, Row>();
const pool = {
  async query(sql: string, values: any[] = []) {
    if (sql.startsWith("INSERT INTO") && sql.includes("aura_sessions")) {
      rows.set(String(values[0]), { sess: String(values[1]), expire: Number(values[2]) });
      return { rows: [] };
    }
    if (sql.startsWith("SELECT sess, expire")) {
      const row = rows.get(String(values[0]));
      return { rows: row ? [{ ...row }] : [] };
    }
    if (sql.startsWith("UPDATE") && sql.includes("aura_sessions")) {
      const row = rows.get(String(values[2]));
      if (row) rows.set(String(values[2]), { sess: String(values[0]), expire: Number(values[1]) });
      return { rows: [] };
    }
    if (sql.startsWith("DELETE FROM") && sql.includes("aura_sessions")) {
      if (sql.includes("expire <=")) {
        for (const [sid, row] of rows) if (row.expire <= Number(values[0])) rows.delete(sid);
      } else rows.delete(String(values[0]));
      return { rows: [] };
    }
    throw new Error("Unexpected SQL: " + sql);
  },
} as any;

const store = new NeonSessionStore(pool);
const app = express();
app.use(session({
  store,
  secret: "verify-logout-secret-0123456789abcdef",
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: "lax", maxAge: 60_000 },
}));
// Mesmo guard de routes.ts (sid revogado -> 401, logout/login passam).
app.use((req: any, res: any, next: any) => {
  if (!req.sessionID || !isSessionRevoked(req.sessionID)) return next();
  if (req.path === "/api/auth/logout" || req.path === "/api/auth/login") return next();
  try { req.session?.destroy?.(() => {}); } catch {}
  res.clearCookie("connect.sid", { path: "/", httpOnly: true, sameSite: "lax" });
  if (String(req.path || "").startsWith("/api/")) return res.status(401).json({ code: "UNAUTHENTICATED" });
  return next();
});
app.post("/api/auth/login", (req: any, res: any) => {
  req.session.passport = { user: 42 };
  req.session.save(() => res.json({ ok: true, sid: req.sessionID }));
});
app.post("/api/auth/logout", (req: any, res: any) => {
  revokeSession(req.sessionID);
  req.session.destroy(() => {
    res.clearCookie("connect.sid", { path: "/", httpOnly: true, sameSite: "lax" });
    res.json({ message: "Logout successful" });
  });
});
app.get("/api/user", (req: any, res: any) => {
  const userId = req.session?.passport?.user;
  if (!userId) return res.status(401).json({ code: "UNAUTHENTICATED" });
  return res.json({ id: userId });
});

const server = app.listen(0, "127.0.0.1");
await new Promise<void>((r) => server.once("listening", r));
const base = `http://127.0.0.1:${(server.address() as any).port}`;
const cookieOf = (res: Response) => String(res.headers.get("set-cookie") || "").split(";")[0];

try {
  const login = await fetch(base + "/api/auth/login", { method: "POST" });
  assert.equal(login.status, 200);
  const cookie = cookieOf(login);
  const { sid } = await login.json() as any;
  assert.ok(cookie.startsWith("connect.sid="), "login emite cookie");
  assert.ok(rows.has(sid), "sessão gravada na store");

  const me1 = await fetch(base + "/api/user", { headers: { cookie } });
  assert.equal(me1.status, 200, "/api/user logado = 200");

  const logout = await fetch(base + "/api/auth/logout", { method: "POST", headers: { cookie } });
  assert.equal(logout.status, 200);
  assert.equal(rows.has(sid), false, "destroy apagou a linha");
  assert.equal(isSessionRevoked(sid), true, "sid revogado");

  // Escrita concorrente em voo (o set() que ressuscitava a sessão):
  await new Promise<void>((resolve, reject) =>
    store.set(sid, { passport: { user: 42 }, lastSeenTouch: Date.now(), cookie: { maxAge: 60_000 } },
      (e?: any) => e ? reject(e) : resolve()));
  assert.equal(rows.has(sid), false, "set() pós-logout NÃO ressuscita a sessão");
  await new Promise<void>((resolve, reject) =>
    store.touch(sid, { passport: { user: 42 }, cookie: { maxAge: 60_000 } },
      (e?: any) => e ? reject(e) : resolve()));
  assert.equal(rows.has(sid), false, "touch() pós-logout NÃO ressuscita a sessão");

  const me2 = await fetch(base + "/api/user", { headers: { cookie } });
  assert.equal(me2.status, 401, "/api/user após logout = 401 (cookie antigo)");

  const logoutAgain = await fetch(base + "/api/auth/logout", { method: "POST", headers: { cookie } });
  assert.equal(logoutAgain.status, 200, "logout repetido é idempotente (200)");

  const login2 = await fetch(base + "/api/auth/login", { method: "POST" });
  assert.equal(login2.status, 200);
  const cookie2 = cookieOf(login2);
  const me3 = await fetch(base + "/api/user", { headers: { cookie: cookie2 } });
  assert.equal(me3.status, 200, "login novo funciona");

  // Contratos no código real (wiring que este mini-app não cobre):
  const routes = fs.readFileSync(new URL("../server/routes.ts", import.meta.url), "utf8");
  assert.match(routes, /const useNeonSessions = !isLocalMode\(\)/, "modo local: sessão fora do Neon");
  assert.match(routes, /revokeSession\(req\.sessionID\)/, "logout revoga o sid");
  assert.doesNotMatch(routes, /req\.session as any\)\.lastSeenTouch/, "/api/user não muta a sessão");
  const useAuth = fs.readFileSync(new URL("../client/src/hooks/use-auth.ts", import.meta.url), "utf8");
  assert.doesNotMatch(useAuth, /logout\.path.*\.catch\(\(\)=>\{\}\)/s, "cliente não engole falha de logout");
  const appTs = fs.readFileSync(new URL("../server/app.ts", import.meta.url), "utf8");
  assert.match(appTs, /if \(res\.headersSent\)/, "error handler guarda headersSent");
  const drive = fs.readFileSync(new URL("../server/googleDriveBackup.ts", import.meta.url), "utf8");
  assert.match(drive, /refreshDailyArchivesInBackground/, "drive status sem esperar rede");

  process.stdout.write("Logout/session checks passed\n");
} finally {
  store.close();
  server.close();
}
