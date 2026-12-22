// verify-local-mode.mjs — prova do MODO LOCAL do backend (21/12/2026).
// Sobe dist/index.js com AURA_LOCAL_MODE=1 SEM Render/Google hosting e SEM
// nenhuma fonte real (credenciais sintéticas, nunca impressas):
//   boot 1: bootstrap vazio autorizado -> /health local, login, Funcionários,
//           caixa respondendo; shutdown grava o cache operacional.
//   boot 2: Drive configurado mas indisponível + cache sincronizado ->
//           sobe do cache (sem fatal), login e ABRE o caixa pela rota real.
//   boot 3: restart só com o cache -> login e caixa aberto íntegro.
// Uso: npm run build && node scripts/verify-local-mode.mjs
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import initSqlJs from "sql.js";

const root = process.cwd();
if (!fs.existsSync(path.join(root, "dist", "index.js"))) {
  console.error("FAIL dist/index.js ausente — rode `npm run build` antes.");
  process.exit(1);
}

let fails = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "OK  " : "FAIL"} ${name}${extra ? " — " + extra : ""}`);
  if (!ok) fails++;
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aura-local-verify-"));
const cachePath = path.join(tmp, "cache", "aura-cache.db");
const port = 18000 + Math.floor(Math.random() * 2000);
const base = `http://127.0.0.1:${port}`;
const masterUser = "localmaster";
const masterPass = "verify-local-mode-synthetic-password-2026"; // sintética, só deste teste

function bootEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of [
    "DATABASE_URL", "TURSO_DATABASE_URL", "TURSO_AUTH_TOKEN",
    "GOOGLE_DRIVE_CLIENT_ID", "GOOGLE_DRIVE_CLIENT_SECRET",
    "GOOGLE_DRIVE_REFRESH_TOKEN", "GOOGLE_DRIVE_BACKUP_FOLDER_ID",
    "K_SERVICE", "K_REVISION", "VERCEL", "VERCEL_ENV", "SESSION_SECRET",
    "AURA_LOCAL_BOOTSTRAP_EMPTY",
  ]) delete env[key];
  return {
    ...env,
    NODE_ENV: "production",
    AURA_LOCAL_MODE: "1",
    AURA_CACHE_PATH: cachePath,
    AURA_MASTER_USERNAME: masterUser,
    AURA_MASTER_PASSWORD: masterPass,
    PORT: String(port),
    ...extra,
  };
}

async function boot(extraEnv, label) {
  const child = spawn(process.execPath, ["dist/index.js"], {
    cwd: root, env: bootEnv(extraEnv), stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  child.stdout.on("data", (d) => { logs += d; });
  child.stderr.on("data", (d) => { logs += d; });
  const deadline = Date.now() + 90_000;
  let health = null;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    try {
      const res = await fetch(`${base}/health`);
      health = await res.json().catch(() => null);
      if (health?.ready) break;
    } catch { /* porta ainda abrindo */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  if (!health?.ready) {
    console.error(`--- logs ${label} ---\n${logs.slice(-4000)}`);
    child.kill("SIGKILL");
    throw new Error(`${label}: servidor não ficou pronto`);
  }
  return { child, health, logs: () => logs };
}

async function stop(child) {
  child.kill("SIGTERM");
  const exited = await Promise.race([
    new Promise((r) => child.once("exit", (code) => r(code))),
    new Promise((r) => setTimeout(() => r("timeout"), 20_000)),
  ]);
  if (exited === "timeout") child.kill("SIGKILL");
  return exited;
}

async function login() {
  const res = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: masterUser, password: masterPass }),
  });
  const body = await res.json().catch(() => ({}));
  const cookie = (res.headers.get("set-cookie") || "").split(";")[0];
  return { status: res.status, body, cookie };
}

try {
  // ── Boot 1: sem fonte nenhuma, bootstrap vazio autorizado ────────────────
  const b1 = await boot({ AURA_LOCAL_BOOTSTRAP_EMPTY: "1" }, "boot1");
  check("boot1 /health ready em modo local", b1.health.local?.mode === "local" && b1.health.local?.host === "127.0.0.1",
    `bootSource=${b1.health.local?.bootSource}`);
  check("boot1 sem fontes configuradas", b1.health.local?.sources?.neon === false &&
    b1.health.local?.sources?.turso === false && b1.health.local?.sources?.drive === false);
  const l1 = await login();
  check("boot1 login pela rota existente", l1.status === 200 && l1.body?.username === masterUser, `HTTP ${l1.status}`);
  const emp = await fetch(`${base}/api/employees/me`, { headers: { Cookie: l1.cookie } });
  const empBody = await emp.json().catch(() => ({}));
  check("boot1 Funcionários (/api/employees/me)", emp.status === 200 && empBody.master === true, `HTTP ${emp.status}`);
  const caixa1 = await fetch(`${base}/api/cash-register/open`, { headers: { Cookie: l1.cookie } });
  check("boot1 caixa respondendo (sem estabelecimento ainda)", caixa1.status === 409, `HTTP ${caixa1.status}`);
  await stop(b1.child);
  check("boot1 cache operacional gravado no shutdown",
    fs.existsSync(cachePath) && fs.statSync(cachePath).size > 0,
    fs.existsSync(cachePath) ? `${fs.statSync(cachePath).size} bytes` : "ausente");

  // Simula dado já sincronizado da fonte: estabelecimento vinculado ao master.
  const SQL = await initSqlJs();
  const db = new SQL.Database(fs.readFileSync(cachePath));
  db.run("INSERT INTO enterprises (name, slug, status, created_at) VALUES (?, ?, 'active', ?)",
    ["Loja Verify Local", "loja-verify-local", Date.now()]);
  const entId = Number(db.exec("SELECT last_insert_rowid()")[0].values[0][0]);
  db.run("UPDATE users SET enterprise_id = ? WHERE username = ?", [entId, masterUser]);
  fs.writeFileSync(cachePath, Buffer.from(db.export()));
  db.close();
  // Cache "sincronizado" (dirty=false): o boot seguinte tenta o Drive.
  const metaPath = cachePath + ".meta.json";
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  fs.writeFileSync(metaPath, JSON.stringify({ ...meta, dirty: false }));

  // ── Boot 2: Drive configurado mas indisponível; cache segura o app ───────
  const b2 = await boot({
    GOOGLE_DRIVE_CLIENT_ID: "verify-invalid-client",
    GOOGLE_DRIVE_CLIENT_SECRET: "verify-invalid-secret",
    GOOGLE_DRIVE_REFRESH_TOKEN: "verify-invalid-refresh",
    GOOGLE_DRIVE_BACKUP_FOLDER_ID: "verify-invalid-folder",
  }, "boot2");
  check("boot2 Drive indisponível não é fatal (sobe do cache)",
    b2.health.local?.bootSource === "cache" && Boolean(b2.health.local?.degraded),
    `bootSource=${b2.health.local?.bootSource} degraded=${b2.health.local?.degraded ? "sim" : "não"}`);
  const l2 = await login();
  check("boot2 login com dados do cache", l2.status === 200, `HTTP ${l2.status}`);
  const open = await fetch(`${base}/api/cash-register/open`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: l2.cookie },
    body: JSON.stringify({ openingAmount: 100 }),
  });
  const openBody = await open.json().catch(() => ({}));
  check("boot2 abre caixa pela rota existente", open.status === 200 && Number(openBody.id) > 0,
    `HTTP ${open.status} id=${openBody.id ?? "-"}`);
  const registerId = Number(openBody.id);
  await new Promise((r) => setTimeout(r, 800)); // debounce do cache
  await stop(b2.child);

  // ── Boot 3: restart só com o cache; caixa íntegro ────────────────────────
  const b3 = await boot({}, "boot3");
  check("boot3 restart do cache operacional",
    ["cache", "cache-dirty-offline"].includes(b3.health.local?.bootSource),
    `bootSource=${b3.health.local?.bootSource}`);
  const l3 = await login();
  check("boot3 login após restart", l3.status === 200, `HTTP ${l3.status}`);
  const caixa3 = await fetch(`${base}/api/cash-register/open`, { headers: { Cookie: l3.cookie } });
  const caixa3Body = await caixa3.json().catch(() => ({}));
  check("boot3 caixa aberto íntegro após restart",
    caixa3.status === 200 && Number(caixa3Body.id) === registerId && caixa3Body.status === "open",
    `HTTP ${caixa3.status} id=${caixa3Body.id ?? "-"} status=${caixa3Body.status ?? "-"}`);
  await stop(b3.child);

  // ── Boot 4: Neon configurado mas inalcançável + cache -> degrada ─────────
  const b4 = await boot({
    DATABASE_URL: "postgres://verify:verify@127.0.0.1:1/verify",
  }, "boot4");
  check("boot4 Neon inalcançável não é fatal (cache segura)",
    b4.health.local?.sources?.neon === true && b4.health.ready === true,
    `bootSource=${b4.health.local?.bootSource}`);
  const l4 = await login();
  check("boot4 login offline com Neon fora", l4.status === 200, `HTTP ${l4.status}`);
  const caixa4 = await fetch(`${base}/api/cash-register/open`, { headers: { Cookie: l4.cookie } });
  const caixa4Body = await caixa4.json().catch(() => ({}));
  check("boot4 caixa íntegro offline",
    caixa4.status === 200 && Number(caixa4Body.id) === registerId,
    `HTTP ${caixa4.status} id=${caixa4Body.id ?? "-"}`);
  await stop(b4.child);
} catch (error) {
  console.error("FAIL exceção:", error?.message || error);
  fails++;
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(fails ? `\n${fails} falha(s)` : "\nMODO LOCAL OK");
process.exit(fails ? 1 : 0);
