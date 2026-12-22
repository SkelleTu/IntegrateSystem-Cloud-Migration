/**
 * Prova estática do app Windows local (Victor 21/12/2026 21:50):
 * Electron sem Render/Google Cloud — backend embutido via
 * ELECTRON_RUN_AS_NODE, 127.0.0.1 porta livre, cache em userData,
 * /health antes do loadURL local, backend morto ao fechar, e
 * electron-builder empacotando dist/** + node_modules de runtime
 * (incl. sql.js wasm) em instalador NSIS.
 *
 * Uso: node scripts/verify-electron-local.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "OK  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures += 1;
};

const main = read("electron/main.cjs");
check("main.cjs sem URL Cloud Run/Render", !/run\.app|onrender\.com/.test(main));
check("spawn backend embutido dist/index.js", /BACKEND_ENTRY.*dist.*index\.js/.test(main) && /spawn\(process\.execPath/.test(main));
check("ELECTRON_RUN_AS_NODE=1", main.includes("ELECTRON_RUN_AS_NODE: '1'"));
check("AURA_LOCAL_MODE=1", main.includes("AURA_LOCAL_MODE: '1'"));
check("HOST 127.0.0.1 + porta livre", main.includes("HOST: '127.0.0.1'") && /listen\(0, '127\.0\.0\.1'/.test(main));
check("cache/dados em userData", main.includes("app.getPath('userData')") && main.includes("AURA_CACHE_DIR"));
check("aura.env em userData (credenciais fora do instalador)", main.includes("'aura.env'"));
check("espera /health antes do loadURL local", main.includes("'/health'") && main.includes("startBackendAndWait") && main.includes("http://127.0.0.1:${port}/"));
check("mata backend ao fechar", main.includes("stopBackend") && main.includes("before-quit"));
check("instância única (cache não é disputado)", main.includes("requestSingleInstanceLock"));

const config = JSON.parse(read("electron-builder.config.json"));
check("builder output fora de dist/ (backend não se apaga)", config.directories?.output === "release");
check("builder inclui dist/**", config.files.includes("dist/**"));
check("builder exclui payloads de download", config.files.includes("!dist/public/downloads/**"));
for (const pkg of ["express", "pg", "drizzle-orm", "sql.js", "ws", "zod", "passport", "multer"]) {
  check(`builder inclui node_modules/${pkg}`, config.files.includes(`node_modules/${pkg}/**`));
}
check("builder inclui escopo @libsql (win32 no build Windows)", config.files.includes("node_modules/@libsql/**"));
check("builder inclui @modelcontextprotocol", config.files.includes("node_modules/@modelcontextprotocol/**"));
check("asar desligado (wasm/dist lidos do disco)", config.asar === false);
check(
  "alvo Windows NSIS x64",
  config.win?.target?.some((t) => t.target === "nsis" && t.arch?.includes("x64")),
);
check("NSIS preserva userData no uninstall", config.nsis?.deleteAppDataOnUninstall === false);

check("dist/index.js existe (backend buildado)", fs.existsSync(path.join(root, "dist/index.js")));
check("dist/public/index.html existe (SPA)", fs.existsSync(path.join(root, "dist/public/index.html")));
check(
  "sql-wasm.wasm presente em node_modules",
  fs.existsSync(path.join(root, "node_modules/sql.js/dist/sql-wasm.wasm")),
);

if (failures > 0) {
  console.error(`\n${failures} verificação(ões) falharam.`);
  process.exit(1);
}
console.log("\nApp Windows local: configuração íntegra.");
