/**
 * Regressão: login Deriv OAuth (PKCE) + conexão guiada Binance (21/12/2026).
 *
 * Cobre sem rede e sem Neon:
 * - PKCE S256 (verifier 43–128 chars, challenge = BASE64URL(SHA256));
 * - config: sem client_id = não configurado; redirect padrão do Cloud Run;
 * - state de uso único e expirado (query injetada simulando o DELETE
 *   ... RETURNING do Neon; verifier guardado criptografado);
 * - callback: access_denied, state inválido, sessão de outro usuário,
 *   troca com fetch mockado (sucesso demo padrão + falha saneada);
 * - payload OAuth round-trip pelo cofre AES-256-GCM e accessor
 *   (OAuth sem Deriv-App-ID, PAT inalterado, vencido = needsReconnect);
 * - Binance: chave com canWithdraw é recusada, sem canTrade também.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";

// Chave mestra só p/ este teste (gerada na hora, nunca a de produção).
process.env.TERMINAL_MASTER_KEY = randomBytes(32).toString("base64");

const {
  buildDerivAuthorizeUrl,
  derivAuthOf,
  derivOAuthConfig,
  exchangeDerivOAuthCode,
  generateOAuthState,
  generatePkce,
  hashOAuthState,
  pkceChallengeFor,
  processDerivOAuthCallback,
  DERIV_OAUTH_CALLBACK_PATH,
} = await import("../server/terminal/derivOAuth.js");
const { createOAuthState, consumeOAuthState } = await import(
  "../server/terminal/db.js"
);
const { encryptSecret, decryptSecret } = await import(
  "../server/terminal/crypto.js"
);
const { assertBinanceKeySafe, BinanceError } = await import(
  "../server/terminal/binance.js"
);

// 1) PKCE: formato oficial e challenge conferindo com SHA-256 manual.
{
  const { verifier, challenge } = generatePkce();
  assert.ok(verifier.length >= 43 && verifier.length <= 128, String(verifier.length));
  assert.match(verifier, /^[A-Za-z0-9\-._~]+$/);
  const esperado = createHash("sha256").update(verifier).digest("base64url");
  assert.equal(challenge, esperado);
  assert.equal(pkceChallengeFor(verifier), esperado);
  assert.notEqual(generatePkce().verifier, verifier);
}

// 2) Config: sem client_id não configura; redirect padrão é o do Cloud Run.
{
  // client_id público padrão do app registrado: sem env já configura;
  // DERIV_OAUTH_CLIENT_ID no secret, se presente, tem prioridade.
  const sem = derivOAuthConfig({});
  assert.equal(sem.configured, true);
  assert.equal(sem.clientId, "35iJhHmMqaNA2TLlOMgGV");
  assert.ok(sem.redirectUri.endsWith(DERIV_OAUTH_CALLBACK_PATH));
  assert.ok(sem.redirectUri.startsWith("https://"));
  assert.equal(sem.scope, "trade");

  // Escopo travado em trade mesmo se o ambiente pedir mais.
  assert.equal(
    derivOAuthConfig({
      DERIV_OAUTH_CLIENT_ID: "12345",
      DERIV_OAUTH_SCOPE: "trade payment account_manage",
    }).scope,
    "trade",
  );
  const com = derivOAuthConfig({ DERIV_OAUTH_CLIENT_ID: "12345" });
  assert.equal(com.configured, true);
  assert.equal(com.clientId, "12345");

  const url = new URL(
    buildDerivAuthorizeUrl({
      clientId: "12345",
      redirectUri: com.redirectUri,
      scope: com.scope,
      state: "estado-x",
      codeChallenge: "desafio-y",
    }),
  );
  assert.equal(url.origin + url.pathname, "https://auth.deriv.com/oauth2/auth");
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("client_id"), "12345");
  assert.equal(url.searchParams.get("redirect_uri"), com.redirectUri);
  assert.equal(url.searchParams.get("scope"), "trade");
  assert.equal(url.searchParams.get("state"), "estado-x");
  assert.equal(url.searchParams.get("code_challenge"), "desafio-y");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
}

// 3) State: uso único, expirado recusado, verifier nunca em claro no banco.
{
  type Row = {
    user_id: number;
    code_verifier_encrypted: string;
    expires_at: string;
  };
  const tabela = new Map<string, Row>();
  const fakeQuery = async <T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
  ): Promise<T[]> => {
    if (sql.startsWith("DELETE FROM terminal_oauth_states WHERE expires_at")) {
      for (const [k, v] of tabela) {
        if (Date.parse(v.expires_at) <= Date.now()) tabela.delete(k);
      }
      return [];
    }
    if (sql.startsWith("INSERT INTO terminal_oauth_states")) {
      const [hash, userId, encrypted, expires] = params as [
        string,
        number,
        string,
        Date,
      ];
      tabela.set(hash, {
        user_id: userId,
        code_verifier_encrypted: encrypted,
        expires_at: expires.toISOString(),
      });
      return [];
    }
    if (sql.includes("DELETE FROM terminal_oauth_states")) {
      const row = tabela.get(params[0] as string);
      tabela.delete(params[0] as string); // DELETE ... RETURNING: some da tabela
      return (row ? [row] : []) as T[];
    }
    throw new Error(`query inesperada no teste: ${sql.slice(0, 60)}`);
  };

  const state = generateOAuthState();
  const { verifier } = generatePkce();
  await createOAuthState(
    { state, userId: 42, codeVerifier: verifier, ttlMs: 600_000 },
    fakeQuery,
  );
  // Só o hash fica guardado e o verifier está criptografado.
  assert.ok(tabela.has(hashOAuthState(state)));
  assert.ok(!tabela.has(state));
  const guardado = [...tabela.values()][0];
  assert.ok(!guardado.code_verifier_encrypted.includes(verifier));

  const consumido = await consumeOAuthState(state, fakeQuery);
  assert.deepEqual(consumido, { userId: 42, codeVerifier: verifier });
  // Segundo uso do mesmo state: recusado (uso único).
  assert.equal(await consumeOAuthState(state, fakeQuery), null);
  // State desconhecido: recusado.
  assert.equal(await consumeOAuthState(generateOAuthState(), fakeQuery), null);

  // Expirado: recusado mesmo existindo na tabela.
  const velho = generateOAuthState();
  await createOAuthState(
    { state: velho, userId: 42, codeVerifier: verifier, ttlMs: 600_000 },
    fakeQuery,
  );
  const depois = Date.now() + 601_000;
  assert.equal(
    await consumeOAuthState(velho, fakeQuery, () => depois),
    null,
  );
}

// 4) Troca de código com fetch mockado: corpo form correto, expiresAt do
//    expires_in (sem hardcode) e erro saneado sem vazar corpo da Deriv.
{
  let corpo = "";
  let destino = "";
  const fetchOk = (async (url: string, init: RequestInit) => {
    destino = String(url);
    corpo = String(init.body);
    return new Response(
      JSON.stringify({
        access_token: "ory_at_teste",
        expires_in: 2592000,
        token_type: "Bearer",
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;
  const agora = 1_700_000_000_000;
  const token = await exchangeDerivOAuthCode(
    {
      code: "codigo-1",
      codeVerifier: "verifier-1",
      clientId: "12345",
      redirectUri: "https://exemplo.run.app/api/terminal/brokers/deriv/oauth/callback",
    },
    fetchOk,
    () => agora,
  );
  assert.equal(destino, "https://auth.deriv.com/oauth2/token");
  const form = new URLSearchParams(corpo);
  assert.equal(form.get("grant_type"), "authorization_code");
  assert.equal(form.get("client_id"), "12345");
  assert.equal(form.get("code"), "codigo-1");
  assert.equal(form.get("code_verifier"), "verifier-1");
  assert.equal(
    form.get("redirect_uri"),
    "https://exemplo.run.app/api/terminal/brokers/deriv/oauth/callback",
  );
  assert.equal(token.accessToken, "ory_at_teste");
  assert.equal(token.expiresAt, new Date(agora + 2592000_000).toISOString());

  const fetchErro = (async () =>
    new Response(JSON.stringify({ error: "detalhe-interno-secreto" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    })) as typeof fetch;
  await assert.rejects(
    exchangeDerivOAuthCode(
      { code: "x", codeVerifier: "y", clientId: "1", redirectUri: "https://a/b" },
      fetchErro,
    ),
    (err: Error) => !err.message.includes("detalhe-interno-secreto"),
  );
}

// 5) Callback completo (deps mockadas): sucesso salva OAuth com demo
//    padrão; cancelamento/state inválido/sessão trocada não salvam nada.
{
  const contas = [
    { id: "ROT1", type: "real" as const, currency: "USD", balance: 0 },
    { id: "DOT1", type: "demo" as const, currency: "USD", balance: 10000 },
  ];
  let salvo: { userId: number; payload: unknown; selected: string } | null =
    null;
  const deps = {
    consumeState: async (state: string) =>
      state === "bom" ? { userId: 7, codeVerifier: "v1" } : null,
    exchange: async () => ({
      accessToken: "ory_at_teste",
      expiresAt: "2027-01-20T00:00:00.000Z",
    }),
    listAccounts: async () => contas,
    save: async (userId: number, payload: unknown, selected: string) => {
      salvo = { userId, payload, selected };
    },
    sessionUserId: 7,
  };

  const ok = await processDerivOAuthCallback(
    { code: "c1", state: "bom" },
    deps,
  );
  assert.equal(ok.redirect, "/renda-variavel?deriv=conectado");
  assert.ok(salvo);
  const salvoOk = salvo as unknown as {
    userId: number;
    payload: Record<string, unknown>;
    selected: string;
  };
  assert.equal(salvoOk.userId, 7);
  assert.equal(salvoOk.selected, "DOT1"); // demo é o padrão seguro
  assert.equal(salvoOk.payload.authType, "oauth");
  assert.equal(salvoOk.payload.accessToken, "ory_at_teste");
  assert.equal(salvoOk.payload.expiresAt, "2027-01-20T00:00:00.000Z");
  assert.ok(!ok.redirect.includes("ory_at")); // token nunca na URL

  salvo = null;
  const cancelado = await processDerivOAuthCallback(
    { error: "access_denied", state: "bom" },
    deps,
  );
  assert.equal(cancelado.redirect, "/renda-variavel?deriv=erro&motivo=cancelado");
  assert.equal(salvo, null);

  const invalido = await processDerivOAuthCallback(
    { code: "c1", state: "ruim" },
    deps,
  );
  assert.match(invalido.redirect, /motivo=estado_invalido/);
  assert.equal(salvo, null);

  const sessaoTrocada = await processDerivOAuthCallback(
    { code: "c1", state: "bom" },
    { ...deps, sessionUserId: 999 },
  );
  assert.match(sessaoTrocada.redirect, /motivo=sessao/);
  assert.equal(salvo, null);
}

// 6) Payload round-trip no cofre + accessor PAT/OAuth/vencido.
{
  const payload = {
    authType: "oauth" as const,
    accessToken: "ory_at_teste",
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    accounts: [{ id: "DOT1", type: "demo" as const, currency: "USD", balance: 1 }],
  };
  const cifrado = encryptSecret(JSON.stringify(payload));
  assert.ok(!cifrado.includes("ory_at_teste"));
  assert.deepEqual(JSON.parse(decryptSecret(cifrado)), payload);

  const oauth = derivAuthOf(payload);
  assert.equal(oauth.token, "ory_at_teste");
  assert.equal(oauth.appId, null); // sem header Deriv-App-ID
  assert.equal(oauth.authType, "oauth");
  assert.equal(oauth.needsReconnect, false);

  const vencido = derivAuthOf({
    ...payload,
    expiresAt: new Date(Date.now() - 1000).toISOString(),
  });
  assert.equal(vencido.needsReconnect, true);

  const pat = derivAuthOf({
    authType: "pat",
    pat: "pat-teste",
    appId: "1089",
    accounts: [],
  });
  assert.equal(pat.token, "pat-teste");
  assert.equal(pat.appId, "1089");
  assert.equal(pat.needsReconnect, false);

  // Formato antigo (sem authType) continua PAT.
  const antigo = derivAuthOf({ pat: "pat-velho", appId: "42", accounts: [] });
  assert.equal(antigo.authType, "pat");
  assert.equal(antigo.appId, "42");
}

// 7) Binance: saque ligado recusa; sem Spot recusa; Reading+Spot sem
//    saque passa.
{
  assert.throws(
    () => assertBinanceKeySafe({ canTrade: true, canWithdraw: true }),
    (err: unknown) =>
      err instanceof BinanceError && err.code === "BINANCE_WITHDRAW_ENABLED",
  );
  assert.throws(
    () => assertBinanceKeySafe({ canTrade: false, canWithdraw: false }),
    (err: unknown) =>
      err instanceof BinanceError && err.code === "BINANCE_PERMISSIONS",
  );
  assertBinanceKeySafe({ canTrade: true, canWithdraw: false });

  // apiRestrictions: a mensagem nomeia exatamente a caixinha errada.
  const base = {
    enableReading: true,
    enableSpotAndMarginTrading: true,
    enableWithdrawals: false,
    ipRestrict: false,
  };
  assertBinanceKeySafe({ canTrade: true, canWithdraw: false }, base);
  assert.throws(
    () =>
      assertBinanceKeySafe(
        { canTrade: true, canWithdraw: false },
        { ...base, enableWithdrawals: true },
      ),
    /Withdrawals \(saques\) está LIGADA/,
  );
  assert.throws(
    () =>
      assertBinanceKeySafe(
        { canTrade: true, canWithdraw: false },
        { ...base, enableReading: false },
      ),
    /Reading \(leitura\) está DESLIGADA/,
  );
  assert.throws(
    () =>
      assertBinanceKeySafe(
        { canTrade: true, canWithdraw: false },
        { ...base, enableSpotAndMarginTrading: false },
      ),
    /Spot \(Enable Spot & Margin Trading\) está DESLIGADA/,
  );
}

// 8) Espelho: estado da conexão sincroniza, segredo nunca.
{
  const { SYNC_FIELDS, containsSecretKey } = await import(
    "../server/terminal/sync.js"
  );
  assert.ok((SYNC_FIELDS as readonly string[]).includes("connections"));
  assert.equal(
    containsSecretKey({
      deriv: { connected: true, authType: "oauth", expiresAt: "2027-01-20" },
      binance: { connected: true, canWithdraw: false },
    }),
    false,
  );
  assert.equal(containsSecretKey({ deriv: { accessToken: "x" } }), true);
  assert.equal(containsSecretKey({ binance: { apiSecret: "x" } }), true);
  assert.equal(containsSecretKey({ deriv: { pat: "x" } }), true);
}

console.log("verify-terminal-deriv-oauth: OK");
