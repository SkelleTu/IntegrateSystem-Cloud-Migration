/**
 * Regressão: erro transitório de WebSocket da Deriv ao salvar configurações.
 *
 * Garante que leitura com falha transitória de WS (handshake recusado,
 * timeout, socket fechado) repete com backoff e entrega o resultado sem
 * virar erro na tela, e que erro de negócio NÃO repete.
 */
import assert from "node:assert/strict";
import { isTransientWsError, retryTransientWs } from "../server/terminal/wsRetry.js";

const wsErr = (code: string) => Object.assign(new Error(code), { code });
const noSleep = async () => undefined;

// 1) Falha transitória 2x e sucesso na 3ª: entrega, sem erro.
{
  let calls = 0;
  const delays: number[] = [];
  const out = await retryTransientWs(
    async () => {
      calls += 1;
      if (calls < 3) throw wsErr("DERIV_WS_CONNECT");
      return "ok";
    },
    { sleep: async (ms) => { delays.push(ms); } },
  );
  assert.equal(out, "ok");
  assert.equal(calls, 3);
  assert.deepEqual(delays, [250, 750]);
}

// 2) Erro de negócio não repete.
{
  let calls = 0;
  await assert.rejects(
    retryTransientWs(async () => {
      calls += 1;
      throw wsErr("DERIV_WS_ERROR");
    }, { sleep: noSleep }),
    /DERIV_WS_ERROR/,
  );
  assert.equal(calls, 1);
}

// 3) Transitório persistente: desiste após as tentativas e propaga.
{
  let calls = 0;
  await assert.rejects(
    retryTransientWs(async () => {
      calls += 1;
      throw wsErr("DERIV_WS_TIMEOUT");
    }, { sleep: noSleep }),
    /DERIV_WS_TIMEOUT/,
  );
  assert.equal(calls, 3);
}

// 4) onRetry é chamado antes de cada repetição (invalidar conexão).
{
  let retries = 0;
  const out = await retryTransientWs(
    async (attempt) => {
      if (attempt === 1) throw wsErr("DERIV_WS_CLOSED");
      return attempt;
    },
    { sleep: noSleep, onRetry: () => { retries += 1; } },
  );
  assert.equal(out, 2);
  assert.equal(retries, 1);
}

assert.equal(isTransientWsError(wsErr("DERIV_WS_SEND")), true);
assert.equal(isTransientWsError(new Error("x")), false);
assert.equal(isTransientWsError(null), false);

console.log("verify-terminal-ws-retry: OK");
