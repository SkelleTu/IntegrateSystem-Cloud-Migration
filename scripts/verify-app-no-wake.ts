// Prova: app instalado nunca pede acordar a web (Victor 19/12/2026).
// Simula window/navigator e confere isInstalledApp + guardas no fonte.
import { readFileSync } from "node:fs";
import assert from "node:assert";

const src = readFileSync("client/src/components/Hibernation.tsx", "utf8");
for (const guard of [
  "if (isInstalledApp()) return; // app: estado da web não interessa",
  "if (isInstalledApp() || !isMaster) return null;",
  "if (isInstalledApp()) return; // app não mantém a web acordada nem hiberna",
  "if (isInstalledApp()) return; // app: sem overlay, sem wake, sem consulta",
  "if (isInstalledApp() || !hibernating || dismissed) return null;",
]) assert(src.includes(guard), `guarda ausente: ${guard}`);

// Extrai e executa isInstalledApp com ambientes simulados.
const body = src.match(/export function isInstalledApp\(\)[^{]*\{([\s\S]*?)\n\}/)![1]
  .replace(" as { standalone?: boolean }", "");
const run = (win: any) => new Function("window", body)(win);
assert.equal(run({ matchMedia: () => ({ matches: true }), navigator: { userAgent: "Chrome" } }), true, "PWA standalone");
assert.equal(run({ matchMedia: () => ({ matches: false }), navigator: { standalone: true, userAgent: "Safari" } }), true, "iOS standalone");
assert.equal(run({ matchMedia: () => ({ matches: false }), navigator: { userAgent: "Aura Electron/28" } }), true, "Electron");
assert.equal(run({ matchMedia: () => ({ matches: false }), navigator: { userAgent: "Mozilla Chrome" } }), false, "web comum segue com overlay do mestre");
console.log("verify-app-no-wake: OK (5 guardas, PWA/iOS/Electron detectados, web intacta)");
