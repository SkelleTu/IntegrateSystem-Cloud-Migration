/**
 * Recuperação das variáveis do terminal a partir do arquivo de segredos.
 *
 * O Cloud Run monta o secret do Secret Manager em /etc/secrets/aura.env
 * (nome novo; o antigo /etc/secrets/render.env ainda é aceito como fallback
 * durante a troca do secret) e o processo sobe com `node --env-file`
 * (scripts/start.mjs escolhe o arquivo). Se o arquivo original não terminava com quebra de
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

const TERMINAL_VARS = [
  "TERMINAL_MASTER_KEY",
  "DERIV_APP_ID",
  "PG_POOL_MAX",
  // Login Deriv OAuth (21/12/2026): client_id = App ID do app tipo OAuth
  // registrado em developers.deriv.com; redirect/scope têm padrão no código.
  "DERIV_OAUTH_CLIENT_ID",
  "DERIV_OAUTH_REDIRECT_URI",
  "DERIV_OAUTH_SCOPE",
] as const;

let loaded = false;

export function ensureTerminalEnv(): void {
  if (loaded) return;
  loaded = true;
  const missing = TERMINAL_VARS.filter((name) => !process.env[name]?.trim());
  if (missing.length === 0) return;
  const candidates = [
    process.env.AURA_ENV_FILE,
    "/etc/secrets/aura.env",
    "/etc/secrets/render.env",
  ].filter((value): value is string => Boolean(value));
  let content: string | null = null;
  for (const candidate of candidates) {
    try {
      content = fs.readFileSync(candidate, "utf8");
      break;
    } catch {
      // Tenta o próximo caminho.
    }
  }
  if (content === null) return; // Sem arquivo montado (dev local): vale só process.env.
  for (const name of missing) {
    // Aceita a variável no início da linha OU colada após outro valor.
    const match = content.match(new RegExp(`${name}=([^\\s"']+)`));
    if (match?.[1]) process.env[name] = match[1].trim();
  }
}
