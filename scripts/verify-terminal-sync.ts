/**
 * Regressão pura da camada espelho (sync interno -> Aura), sem banco:
 * merge last-write-wins por campo, rejeição de segredo aninhado e
 * formato/hash do token de serviço.
 */
import assert from "node:assert/strict";
import {
  SYNC_FIELDS,
  containsSecretKey,
  decideMerge,
  generateSyncToken,
  hashSyncToken,
} from "../server/terminal/sync.js";

const stored = {
  value: { riskPct: 1 },
  updatedAt: "2026-12-13T22:00:00.000Z",
  origin: "muse-internal",
  version: 3,
};

// 1) Sem valor guardado: aplica. Mais novo: aplica.
assert.equal(decideMerge(null, { value: 1, updatedAt: stored.updatedAt }), "apply");
assert.equal(
  decideMerge(stored, { value: { riskPct: 2 }, updatedAt: "2026-12-13T22:01:00.000Z" }),
  "apply",
);

// 2) Mesmo instante e mesmo valor: unchanged (idempotente).
assert.equal(
  decideMerge(stored, { value: { riskPct: 1 }, updatedAt: stored.updatedAt }),
  "unchanged",
);

// 3) Mais antigo, ou empatado com valor diferente: conflito visível.
assert.equal(
  decideMerge(stored, { value: { riskPct: 2 }, updatedAt: "2026-12-13T21:59:00.000Z" }),
  "conflict",
);
assert.equal(
  decideMerge(stored, { value: { riskPct: 2 }, updatedAt: stored.updatedAt }),
  "conflict",
);
assert.equal(decideMerge(stored, { value: 1, updatedAt: "não-é-data" }), "conflict");

// 4) Segredo em qualquer profundidade rejeita; estado limpo passa.
assert.equal(containsSecretKey({ settings: { derivToken: "x" } }), true);
assert.equal(containsSecretKey([{ nested: { api_key: "x" } }]), true);
assert.equal(containsSecretKey({ authorization: "Bearer x" }), true);
assert.equal(containsSecretKey({ riskPct: 1, account: "DOT93175186" }), false);
assert.equal(
  containsSecretKey({
    deriv: { connected: true, authType: "oauth", expiresAt: "2027-01-20" },
  }),
  false,
);
assert.equal(containsSecretKey({ deriv: { accessToken: "x" } }), true);
assert.equal(containsSecretKey(null), false);
assert.equal(containsSecretKey("texto"), false);

// 5) Token de serviço: prefixo, entropia e hash estável (nunca o claro).
const token = generateSyncToken();
assert.match(token, /^aura_sync_[A-Za-z0-9_-]{40,}$/);
assert.notEqual(generateSyncToken(), token);
assert.equal(hashSyncToken(token), hashSyncToken(token));
assert.match(hashSyncToken(token), /^[0-9a-f]{64}$/);
assert.ok(!hashSyncToken(token).includes(token));

// 6) Whitelist de campos é exatamente a do contrato.
assert.deepEqual([...SYNC_FIELDS], [
  "settings",
  "selectedAccount",
  "bankroll",
  "logs",
  "verdict",
  "positions",
  // Estado das conexões Deriv/Binance (só metadado, sem segredo).
  "connections",
]);

console.log("verify-terminal-sync: OK");

// 7) Pareamento: normalização, hash e decisão de claim.
import { decidePairClaim, hashPairCode, normalizePairCode } from "../server/terminal/sync.js";
assert.equal(normalizePairCode("abcd-efgh-2345"), "ABCDEFGH2345");
assert.equal(normalizePairCode("curto"), null);
assert.equal(normalizePairCode("ABCDEFGH234!"), null);
assert.match(hashPairCode("ABCDEFGH2345"), /^[0-9a-f]{64}$/);
assert.ok(!hashPairCode("ABCDEFGH2345").includes("ABCDEFGH2345"));
assert.equal(decidePairClaim(null, 1000), "invalid");
assert.equal(decidePairClaim({ expiresAtMs: 2000 }, 1000), "ok");
assert.equal(decidePairClaim({ expiresAtMs: 500 }, 1000), "expired");
console.log("verify-terminal-sync pair: OK");
