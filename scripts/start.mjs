/**
 * Boot da Aura System no Google Cloud Run.
 *
 * O arquivo de ambiente vem de um secret do Secret Manager montado como
 * volume. O nome novo é /etc/secrets/aura.env (secret `aura-env`); o nome
 * antigo /etc/secrets/render.env (secret `integrate-system-render-env`,
 * herança da época do Render) continua aceito como fallback para a troca
 * do secret no GCP ser só configuração, sem deploy quebrado. A variável
 * AURA_ENV_FILE, se definida, tem precedência sobre os dois.
 *
 * Sem nenhum arquivo montado (dev local), sobe só com process.env.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";

const candidates = [
  process.env.AURA_ENV_FILE,
  "/etc/secrets/aura.env",
  "/etc/secrets/render.env",
].filter(Boolean);

const envFile = candidates.find((candidate) => {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
});

const args = envFile
  ? [`--env-file=${envFile}`, "dist/index.js"]
  : ["dist/index.js"];

console.log(
  `[BOOT] start.mjs: envFile=${envFile ?? "(nenhum, só process.env)"} ` +
  `PORT=${process.env.PORT ?? "(default do app)"} node=${process.version}`,
);
const child = spawn(process.execPath, args, { stdio: "inherit" });
child.on("error", (error) => {
  console.error("[BOOT] Falha ao spawnar dist/index.js:", error);
  process.exit(1);
});

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => child.kill(signal));
}

child.on("exit", (code, signal) => {
  console.error(`[BOOT] dist/index.js encerrou code=${code} signal=${signal}`);
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});
