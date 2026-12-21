/**
 * Login Deriv via OAuth2 Authorization Code + PKCE (21/12/2026).
 *
 * Fluxo oficial (developers.deriv.com):
 * - Autorizar: GET https://auth.deriv.com/oauth2/auth?response_type=code
 *   &client_id=<App ID>&redirect_uri=<https exata>&scope=trade
 *   &state=<aleatório>&code_challenge=BASE64URL(SHA256(verifier))
 *   &code_challenge_method=S256
 * - Troca: POST https://auth.deriv.com/oauth2/token (form)
 *   grant_type=authorization_code&client_id&code&redirect_uri&code_verifier
 *   -> { access_token, expires_in, token_type: "Bearer" }.
 *   NÃO há refresh token: expirou/401 = refazer o login.
 * - Uso: Authorization: Bearer <access_token> em https://api.derivws.com.
 *   Token OAuth NÃO leva header Deriv-App-ID (só o PAT leva).
 *
 * O client_id é o App ID de um app tipo OAuth registrado pelo Victor em
 * developers.deriv.com (scope trade, redirect URI exata). Sem
 * DERIV_OAUTH_CLIENT_ID o login fica "aguardando ativação" na UI e o PAT
 * continua como caminho manual. Nenhum segredo é logado aqui: state só
 * trafega hasheado no banco, code/token nunca vão para URL de retorno.
 */
import { createHash, randomBytes } from "node:crypto";
import { CLOUD_RUN_URL } from "../cloud-run-url.js";
import { ensureTerminalEnv } from "./env.js";
import type { DerivAccount, DerivCredentialPayload } from "./types.js";

export const DERIV_OAUTH_START_PATH = "/api/terminal/brokers/deriv/oauth/start";
export const DERIV_OAUTH_CALLBACK_PATH =
  "/api/terminal/brokers/deriv/oauth/callback";
export const DERIV_OAUTH_AUTHORIZE_URL = "https://auth.deriv.com/oauth2/auth";
export const DERIV_OAUTH_TOKEN_URL = "https://auth.deriv.com/oauth2/token";
/** State/verifier valem 10 min: tempo de sobra p/ logar na Deriv. */
export const DERIV_OAUTH_STATE_TTL_MS = 10 * 60_000;

export interface DerivOAuthConfig {
  clientId: string | null;
  redirectUri: string;
  scope: string;
  /** true só com client_id presente e redirect URI https (ou localhost dev). */
  configured: boolean;
}

function isUsableRedirectUri(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol === "https:") return true;
    return (
      url.protocol === "http:" &&
      (url.hostname === "localhost" || url.hostname === "127.0.0.1")
    );
  } catch {
    return false;
  }
}

/**
 * Configuração do OAuth a partir do ambiente. O redirect padrão deriva da
 * URL pública do Cloud Run; DERIV_OAUTH_REDIRECT_URI permite sobrescrever
 * (ex.: domínio próprio futuro) — o valor final precisa ser EXATAMENTE o
 * registrado no app da Deriv.
 */
export function derivOAuthConfig(
  env: Record<string, string | undefined> = process.env,
): DerivOAuthConfig {
  // Recupera vars coladas no arquivo de segredos (ver env.ts).
  if (env === process.env) ensureTerminalEnv();
  // client_id OAuth é identificador público (não é segredo): padrão do app
  // Aura_System_Renda_Variavel registrado por Victor em 21/12/2026.
  // DERIV_OAUTH_CLIENT_ID no secret aura-env, se presente, tem prioridade.
  const clientId =
    env.DERIV_OAUTH_CLIENT_ID?.trim() || "35iJhHmMqaNA2TLlOMgGV";
  const redirectUri =
    env.DERIV_OAUTH_REDIRECT_URI?.trim() ||
    `${CLOUD_RUN_URL}${DERIV_OAUTH_CALLBACK_PATH}`;
  // Escopo mínimo travado: só "trade". Nunca payment/account_manage
  // (saque/gestão fora), mesmo se DERIV_OAUTH_SCOPE vier diferente.
  const scope = "trade";
  return {
    clientId,
    redirectUri,
    scope,
    configured: Boolean(clientId) && isUsableRedirectUri(redirectUri),
  };
}

const base64url = (buf: Buffer): string => buf.toString("base64url");

/** State aleatório (32 bytes) — só o hash dele é guardado no banco. */
export function generateOAuthState(): string {
  return base64url(randomBytes(32));
}

export function hashOAuthState(state: string): string {
  return createHash("sha256").update(state).digest("hex");
}

export interface PkcePair {
  verifier: string;
  challenge: string;
}

/** PKCE S256: verifier de 64 chars (faixa oficial 43–128). */
export function generatePkce(): PkcePair {
  const verifier = base64url(randomBytes(48));
  const challenge = base64url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

export function pkceChallengeFor(verifier: string): string {
  return base64url(createHash("sha256").update(verifier).digest());
}

export function buildDerivAuthorizeUrl(input: {
  clientId: string;
  redirectUri: string;
  scope: string;
  state: string;
  codeChallenge: string;
}): string {
  const url = new URL(DERIV_OAUTH_AUTHORIZE_URL);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("scope", input.scope);
  url.searchParams.set("state", input.state);
  url.searchParams.set("code_challenge", input.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

export class DerivOAuthError extends Error {
  /** Código curto e seguro p/ ir na URL de retorno (?motivo=...). */
  motivo: string;
  constructor(message: string, motivo = "troca_falhou") {
    super(message);
    this.name = "DerivOAuthError";
    this.motivo = motivo;
  }
}

export interface DerivOAuthToken {
  accessToken: string;
  /** ISO ou null quando a Deriv não informa expires_in utilizável. */
  expiresAt: string | null;
}

type FetchFn = typeof fetch;

/**
 * Troca o code pelo access_token no servidor (PKCE, sem client_secret —
 * cliente público documentado). Erros são saneados: corpo da resposta da
 * Deriv nunca é propagado (pode conter detalhe sensível).
 */
export async function exchangeDerivOAuthCode(
  input: {
    code: string;
    codeVerifier: string;
    clientId: string;
    redirectUri: string;
  },
  fetchFn: FetchFn = fetch,
  now: () => number = Date.now,
): Promise<DerivOAuthToken> {
  let res: Response;
  try {
    res = await fetchFn(DERIV_OAUTH_TOKEN_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: input.clientId,
        code: input.code,
        redirect_uri: input.redirectUri,
        code_verifier: input.codeVerifier,
      }).toString(),
    });
  } catch {
    throw new DerivOAuthError(
      "Falha de rede ao concluir o login na Deriv. Tente de novo.",
      "rede",
    );
  }
  let json: unknown = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  const obj = (json ?? {}) as Record<string, unknown>;
  const accessToken =
    typeof obj.access_token === "string" ? obj.access_token.trim() : "";
  if (!res.ok || !accessToken) {
    throw new DerivOAuthError(
      "A Deriv recusou a conclusão do login. Tente entrar de novo.",
      "troca_falhou",
    );
  }
  const expiresIn = Number(obj.expires_in);
  const expiresAt =
    Number.isFinite(expiresIn) && expiresIn > 0
      ? new Date(now() + expiresIn * 1000).toISOString()
      : null;
  return { accessToken, expiresAt };
}

// ---------------------------------------------------------------------------
// Acesso à credencial Deriv (PAT ou OAuth) — fonte única do token/appId
// ---------------------------------------------------------------------------

export interface DerivAuth {
  token: string;
  /** null = OAuth (sem header Deriv-App-ID); string = PAT com App ID;
   *  undefined = PAT sem App ID guardado (vale o DERIV_APP_ID do servidor). */
  appId: string | null | undefined;
  authType: "pat" | "oauth";
  expiresAt: string | null;
  /** true quando o login OAuth venceu (ou está sem token): reconectar. */
  needsReconnect: boolean;
}

export const DERIV_OAUTH_EXPIRED_MESSAGE =
  "login Deriv expirou, reconecte em Renda Variável tocando em “Entrar com a Deriv”.";

/**
 * Normaliza o payload guardado (formato antigo PAT ou novo OAuth) para o
 * par token/appId que o cliente REST/WS usa. Payload antigo sem authType
 * é PAT. OAuth devolve appId null de propósito: o header Deriv-App-ID é
 * omitido (a Deriv não pede esse header p/ token OAuth).
 */
export function derivAuthOf(
  payload: DerivCredentialPayload | null | undefined,
  now: () => number = Date.now,
): DerivAuth {
  const p = payload ?? ({} as DerivCredentialPayload);
  if (p.authType === "oauth" || (!p.pat && p.accessToken)) {
    const token = (p.accessToken ?? "").trim();
    const expiresAt = p.expiresAt ?? null;
    const expired =
      !token ||
      (expiresAt !== null &&
        Number.isFinite(Date.parse(expiresAt)) &&
        Date.parse(expiresAt) <= now());
    return {
      token,
      appId: null,
      authType: "oauth",
      expiresAt,
      needsReconnect: expired,
    };
  }
  return {
    token: (p.pat ?? "").trim(),
    appId: (p.appId ?? "").trim() || undefined,
    authType: "pat",
    expiresAt: null,
    needsReconnect: false,
  };
}

// ---------------------------------------------------------------------------
// Callback: orquestração testável (deps injetadas pela rota)
// ---------------------------------------------------------------------------

export interface ConsumedOAuthState {
  userId: number;
  codeVerifier: string;
}

export interface DerivOAuthCallbackDeps {
  /** Consome o state (uso único): devolve o vínculo ou null se inválido/expirado. */
  consumeState: (state: string) => Promise<ConsumedOAuthState | null>;
  exchange: (input: {
    code: string;
    codeVerifier: string;
  }) => Promise<DerivOAuthToken>;
  listAccounts: (accessToken: string) => Promise<DerivAccount[]>;
  save: (
    userId: number,
    payload: DerivCredentialPayload,
    selectedAccountId: string,
  ) => Promise<void>;
  /** Usuário da sessão do navegador, se houver (null = sem sessão). */
  sessionUserId: number | null;
}

const erroRedirect = (motivo: string): string =>
  `/renda-variavel?deriv=erro&motivo=${encodeURIComponent(motivo)}`;

/**
 * Processa o retorno da Deriv e devolve para onde redirecionar o
 * navegador. Nunca coloca token/code na URL de retorno — só códigos
 * curtos de motivo. O state é consumido em TODOS os caminhos (inclusive
 * cancelamento), então um callback não pode ser reutilizado.
 */
export async function processDerivOAuthCallback(
  input: { code?: string | null; state?: string | null; error?: string | null },
  deps: DerivOAuthCallbackDeps,
): Promise<{ redirect: string }> {
  const state = (input.state ?? "").trim();
  const consumed = state ? await deps.consumeState(state).catch(() => null) : null;

  if (input.error) {
    return {
      redirect: erroRedirect(
        input.error === "access_denied" ? "cancelado" : "autorizacao_falhou",
      ),
    };
  }
  if (!consumed) return { redirect: erroRedirect("estado_invalido") };
  // Login CSRF: sessão presente de OUTRO usuário não conclui este fluxo.
  if (deps.sessionUserId !== null && deps.sessionUserId !== consumed.userId) {
    return { redirect: erroRedirect("sessao") };
  }
  const code = (input.code ?? "").trim();
  if (!code) return { redirect: erroRedirect("sem_codigo") };

  let token: DerivOAuthToken;
  try {
    token = await deps.exchange({ code, codeVerifier: consumed.codeVerifier });
  } catch (err) {
    return {
      redirect: erroRedirect(
        err instanceof DerivOAuthError ? err.motivo : "troca_falhou",
      ),
    };
  }

  let accounts: DerivAccount[];
  try {
    accounts = await deps.listAccounts(token.accessToken);
  } catch {
    return { redirect: erroRedirect("sem_contas") };
  }
  if (accounts.length === 0) return { redirect: erroRedirect("sem_contas") };

  // Demo é o padrão seguro, igual à conexão por PAT.
  const selected = accounts.find((a) => a.type === "demo") ?? accounts[0];
  const payload: DerivCredentialPayload = {
    authType: "oauth",
    accessToken: token.accessToken,
    expiresAt: token.expiresAt,
    accounts,
  };
  try {
    await deps.save(consumed.userId, payload, selected.id);
  } catch {
    return { redirect: erroRedirect("salvar_falhou") };
  }
  return { redirect: "/renda-variavel?deriv=conectado" };
}
