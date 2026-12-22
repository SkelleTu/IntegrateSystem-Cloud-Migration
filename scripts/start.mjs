/**
 * Boot da Aura System (Render Free / Cloud Run).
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

// Heap por plataforma (22/12/2026): Render Free tem 512MiB no total —
// teto de 1GiB deixava o V8 crescer ate o OOM-kill sem coletar. No
// Render o heap JS fica em 256MiB (sql.js/WASM e externo ao old-space)
// e --expose-gc permite soltar a copia do export do backup antes do
// upload streaming. Cloud Run 2Gi mantem 1GiB. AURA_NODE_HEAP_MB vence.
const isRender = Boolean(
  process.env.RENDER === "true" ||
    process.env.RENDER_EXTERNAL_URL ||
    process.env.RENDER_SERVICE_ID ||
    process.env.RENDER_INSTANCE_ID,
);
const heapMb = process.env.AURA_NODE_HEAP_MB || (isRender ? "256" : "1024");
const heapArg = `--max-old-space-size=${heapMb}`;
const args = envFile
  ? [heapArg, "--expose-gc", `--env-file=${envFile}`, "dist/index.js"]
  : [heapArg, "--expose-gc", "dist/index.js"];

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
