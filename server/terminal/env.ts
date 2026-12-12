/**
 * Recuperação das variáveis do terminal a partir do arquivo de segredos.
 *
 * O Cloud Run monta o secret em /etc/secrets/render.env e o processo sobe
 * com `node --env-file`. Se o arquivo original não terminava com quebra de
 * linha, a primeira variável acrescentada depois (TERMINAL_MASTER_KEY) fica
 * colada no fim da linha anterior e o parser do Node não a enxerga como
 * variável própria — o servidor então reporta "chave mestra não configurada"
 * mesmo com a chave presente no secret.
 *
 * Aqui lemos o arquivo (se existir) e extraímos as variáveis do terminal
 * por regex, mesmo coladas em outra linha, preenchendo process.env apenas
 * onde estiver faltando. Nenhum valor é logado.
 */
import fs from "node:fs";

const TERMINAL_VARS = ["TERMINAL_MASTER_KEY", "DERIV_APP_ID", "PG_POOL_MAX"] as const;

let loaded = false;

export function ensureTerminalEnv(): void {
  if (loaded) return;
  loaded = true;
  const missing = TERMINAL_VARS.filter((name) => !process.env[name]?.trim());
  if (missing.length === 0) return;
  let content: string;
  try {
    content = fs.readFileSync("/etc/secrets/render.env", "utf8");
  } catch {
    return; // Sem arquivo montado (dev local): vale só process.env.
  }
  for (const name of missing) {
    // Aceita a variável no início da linha OU colada após outro valor.
    const match = content.match(new RegExp(`${name}=([^\\s"']+)`));
    if (match?.[1]) process.env[name] = match[1].trim();
  }
}
