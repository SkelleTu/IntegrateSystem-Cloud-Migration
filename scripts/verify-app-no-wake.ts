// Prova: app instalado nunca pede acordar a web (Victor 19/12/2026).
// Simula window/navigator e confere isInstalledApp + guardas no fonte.
import { readFileSync } from "node:fs";
import assert from "node:assert";

const src = readFileSync("client/src/components/Hibernation.tsx", "utf8");
for (const guard of [
  "if (isInstalledApp()) return; // app: estado da web não interessa",
  "if (isInstalledApp() || !isMaster) return null;",
  "const app = isInstalledApp(); // app: ping silencioso, sem overlay/idle-check",
  "if (isInstalledApp()) return; // app: sem overlay, sem wake, sem consulta",
  "if (isInstalledApp() || !hibernating || dismissed) return null;",
]) assert(src.includes(guard), `guarda ausente: ${guard}`);

// Extrai e executa isInstalledApp com ambientes simulados.
const lib = readFileSync("client/src/lib/installed-app.ts", "utf8");
const body = lib.match(/export function isInstalledApp\(\)[^{]*\{([\s\S]*?)\n\}/)![1]
  .replace(" as { standalone?: boolean }", "");
const run = (win: any) => new Function("window", body)(win);
assert.equal(run({ matchMedia: () => ({ matches: true }), navigator: { userAgent: "Chrome" } }), true, "PWA standalone");
assert.equal(run({ matchMedia: () => ({ matches: false }), navigator: { standalone: true, userAgent: "Safari" } }), true, "iOS standalone");
assert.equal(run({ matchMedia: () => ({ matches: false }), navigator: { userAgent: "Aura Electron/28" } }), true, "Electron");
assert.equal(run({ matchMedia: () => ({ matches: false }), navigator: { userAgent: "Mozilla Chrome" } }), false, "web comum segue com overlay do mestre");
const hib = readFileSync("server/hibernation.ts", "utf8");
assert(hib.includes('req.headers["x-aura-client"]'), "servidor reconhece app instalado");
assert(hib.includes("if (isInstalledAppRequest(req))"), "gate libera app hibernando");
const appTs = readFileSync("server/app.ts", "utf8");
assert(appTs.includes("!isInstalledAppRequest(req)"), "gate inicial libera app");
assert(lib.includes("installInstalledAppHeader"), "cliente manda header no /api");
const routes = readFileSync("server/routes.ts", "utf8");
assert(routes.indexOf("const local = await storage.getEnterprise") < routes.indexOf("SELECT id,name,status FROM enterprises"), "empresa SQLite antes da réplica");
console.log("verify-app-no-wake: OK (guardas, header, gate libera app, web intacta)");
