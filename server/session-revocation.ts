// server/session-revocation.ts — sessões revogadas por logout (23/12/2026).
//
// Bug PC 15:21: logout da Nataly voltava para a interface logada. Duas
// causas combinadas: (1) a store de sessão no aparelho era o Neon e o
// pool estourou o timeout de conexão, então o destroy nunca confirmou;
// (2) requisição concorrente que já tinha carregado a sessão (ex.:
// GET /api/user gravando lastSeenTouch) chamava store.set() no fim da
// resposta e RESSUSCITAVA a sessão destruída (INSERT ON CONFLICT),
// inclusive reemitindo o cookie connect.sid depois do clearCookie.
//
// Esta denylist em memória é a trava final: sid revogado nunca mais é
// lido/gravado/tocado por nenhuma store, e o middleware em routes.ts
// responde 401 para qualquer rota autenticada com esse sid — mesmo que
// o DELETE na store (Neon/SQLite) atrase, falhe ou seja desfeito por
// uma escrita concorrente. TTL cobre a janela de qualquer requisição
// em voo; depois disso a linha já foi apagada da store.
const REVOKED_TTL_MS = 30 * 60 * 1000;
const revoked = new Map<string, number>();

function prune(now: number) {
  if (revoked.size < 512) return;
  for (const [sid, expiresAt] of revoked) {
    if (expiresAt <= now) revoked.delete(sid);
  }
}

export function revokeSession(sid: string | undefined | null): void {
  const key = String(sid || "").trim();
  if (!key) return;
  const now = Date.now();
  prune(now);
  revoked.set(key, now + REVOKED_TTL_MS);
}

export function isSessionRevoked(sid: string | undefined | null): boolean {
  const key = String(sid || "").trim();
  if (!key) return false;
  const expiresAt = revoked.get(key);
  if (!expiresAt) return false;
  if (expiresAt <= Date.now()) {
    revoked.delete(key);
    return false;
  }
  return true;
}
