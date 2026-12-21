/**
 * Camada espelho de sincronização interno (Muse) -> Aura pública.
 *
 * Decisão do Victor (13/12/2026): o ambiente interno do Muse é a fonte
 * única de verdade e o lugar de produzir; a Aura no Google Cloud é só
 * deploy público espelho. Este módulo é o lado Aura dessa sincronização:
 *
 * - Token de serviço por usuário (hash SHA-256 no Neon, escopo só
 *   "terminal-sync", revogável). O token em claro só aparece uma vez, na
 *   criação, para ser guardado no Secure Vault do Muse. Nunca é a
 *   credencial da corretora.
 * - Estado espelhado por campo (settings, conta selecionada, banca, logs,
 *   veredito, posições), cada campo com updated_at + origem + versão.
 *   Last-write-wins por campo; escrita mais antiga (ou empatada com valor
 *   diferente) NÃO sobrescreve em silêncio: vira conflito visível.
 * - Segredo nunca sincroniza: qualquer chave com cara de credencial
 *   (token/secret/senha/apiKey/pat/otp...) em qualquer profundidade do
 *   payload rejeita o campo inteiro.
 * - Modo espelho por usuário (default desligado — sócio não é afetado):
 *   ligado, a Aura pública não executa automação por conta própria
 *   (engine consulta isMirrorMode), porque quem executa é o interno.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { ensureTerminalTables, query } from "./db.js";
import { decryptSecret, encryptSecret } from "./crypto.js";

export const SYNC_SCOPE = "terminal-sync";
export const SYNC_FIELDS = [
  "settings",
  "selectedAccount",
  "bankroll",
  "logs",
  "verdict",
  "positions",
  // Estado das conexões (21/12/2026): só metadado — conectado, método
  // (oauth/pat), conta demo/real, vencimento. Token/key/secret NUNCA
  // viaja no espelho: containsSecretKey rejeita o campo inteiro se
  // qualquer chave com cara de segredo aparecer.
  "connections",
] as const;
export type SyncField = (typeof SYNC_FIELDS)[number];

const SECRET_KEY_PATTERN =
  /(token|secret|senha|password|passwd|api[-_]?key|api[-_]?secret|pat$|otp|credential|private[-_]?key|authorization)/i;

/** true se o payload contém alguma chave com cara de segredo. */
export function containsSecretKey(value: unknown, depth = 0): boolean {
  if (depth > 8 || value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((v) => containsSecretKey(v, depth + 1));
  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEY_PATTERN.test(key)) return true;
    if (containsSecretKey(inner, depth + 1)) return true;
  }
  return false;
}

export function hashSyncToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function generateSyncToken(): string {
  return `aura_sync_${randomBytes(32).toString("base64url")}`;
}

export interface SyncFieldInput {
  value: unknown;
  updatedAt: string; // ISO 8601 da fonte (interno)
}

export interface StoredSyncField {
  field: SyncField;
  value: unknown;
  updatedAt: string;
  origin: string;
  version: number;
}

export type MergeOutcome =
  | { field: SyncField; status: "applied"; version: number }
  | { field: SyncField; status: "unchanged"; version: number }
  | {
      field: SyncField;
      status: "conflict";
      keptUpdatedAt: string;
      keptOrigin: string;
      rejectedUpdatedAt: string;
    }
  | { field: SyncField; status: "rejected-secret" }
  | { field: SyncField; status: "rejected-invalid" };

/**
 * Decisão pura de merge last-write-wins por campo (testável sem banco).
 * - Sem valor guardado: aplica.
 * - updated_at mais novo: aplica.
 * - updated_at igual e valor igual: unchanged (idempotente).
 * - updated_at mais antigo, ou igual com valor diferente: conflito
 *   visível, mantém o guardado.
 */
export function decideMerge(
  stored: { value: unknown; updatedAt: string; origin: string; version: number } | null,
  incoming: SyncFieldInput,
): "apply" | "unchanged" | "conflict" {
  if (!stored) return "apply";
  const incomingMs = Date.parse(incoming.updatedAt);
  const storedMs = Date.parse(stored.updatedAt);
  if (!Number.isFinite(incomingMs)) return "conflict";
  if (incomingMs > storedMs) return "apply";
  if (incomingMs === storedMs && JSON.stringify(incoming.value) === JSON.stringify(stored.value)) {
    return "unchanged";
  }
  return "conflict";
}

// ---------------------------------------------------------------------------
// Tokens de serviço
// ---------------------------------------------------------------------------

export async function createSyncToken(
  userId: number,
  label: string,
): Promise<{ id: number; token: string }> {
  await ensureTerminalTables();
  const token = generateSyncToken();
  const rows = await query<{ id: number }>(
    `INSERT INTO terminal_sync_tokens (user_id, token_hash, label, scope)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [userId, hashSyncToken(token), label.slice(0, 80), SYNC_SCOPE],
  );
  return { id: rows[0].id, token };
}

export async function listSyncTokens(userId: number) {
  await ensureTerminalTables();
  return query(
    `SELECT id, label, scope, created_at, last_used_at, revoked_at
       FROM terminal_sync_tokens WHERE user_id = $1 ORDER BY id DESC`,
    [userId],
  );
}

export async function revokeSyncToken(userId: number, id: number): Promise<boolean> {
  await ensureTerminalTables();
  const rows = await query<{ id: number }>(
    `UPDATE terminal_sync_tokens SET revoked_at = now()
      WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL RETURNING id`,
    [id, userId],
  );
  return rows.length > 0;
}

/** Autentica Bearer de serviço; devolve user_id ou null. */
export async function authenticateSyncToken(
  authorization: string | undefined,
): Promise<number | null> {
  if (!authorization?.startsWith("Bearer ")) return null;
  const token = authorization.slice("Bearer ".length).trim();
  if (!token.startsWith("aura_sync_") || token.length < 30) return null;
  await ensureTerminalTables();
  const rows = await query<{ id: number; user_id: number; token_hash: string }>(
    `SELECT id, user_id, token_hash FROM terminal_sync_tokens
      WHERE token_hash = $1 AND scope = $2 AND revoked_at IS NULL LIMIT 1`,
    [hashSyncToken(token), SYNC_SCOPE],
  );
  const row = rows[0];
  if (!row) return null;
  // Comparação em tempo constante do hash (defesa em profundidade).
  const a = Buffer.from(row.token_hash);
  const b = Buffer.from(hashSyncToken(token));
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  void query(`UPDATE terminal_sync_tokens SET last_used_at = now() WHERE id = $1`, [row.id]).catch(
    () => undefined,
  );
  return row.user_id;
}

// ---------------------------------------------------------------------------
// Estado espelhado
// ---------------------------------------------------------------------------

export async function applySyncFields(
  userId: number,
  origin: string,
  fields: Partial<Record<SyncField, SyncFieldInput>>,
): Promise<MergeOutcome[]> {
  await ensureTerminalTables();
  const outcomes: MergeOutcome[] = [];
  for (const field of SYNC_FIELDS) {
    const input = fields[field];
    if (!input) continue;
    if (typeof input.updatedAt !== "string" || !Number.isFinite(Date.parse(input.updatedAt))) {
      outcomes.push({ field, status: "rejected-invalid" });
      continue;
    }
    if (containsSecretKey(input.value)) {
      outcomes.push({ field, status: "rejected-secret" });
      continue;
    }
    const storedRows = await query<{
      value: unknown;
      updated_at: string;
      origin: string;
      version: number;
    }>(
      `SELECT value, updated_at, origin, version FROM terminal_sync_fields
        WHERE user_id = $1 AND field = $2 LIMIT 1`,
      [userId, field],
    );
    const stored = storedRows[0]
      ? {
          value: storedRows[0].value,
          updatedAt: new Date(storedRows[0].updated_at).toISOString(),
          origin: storedRows[0].origin,
          version: Number(storedRows[0].version),
        }
      : null;
    const decision = decideMerge(stored, input);
    if (decision === "apply") {
      const rows = await query<{ version: number }>(
        `INSERT INTO terminal_sync_fields (user_id, field, value, updated_at, origin, version)
         VALUES ($1, $2, $3::jsonb, $4, $5, 1)
         ON CONFLICT (user_id, field) DO UPDATE
           SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at,
               origin = EXCLUDED.origin,
               version = terminal_sync_fields.version + 1,
               received_at = now()
         RETURNING version`,
        [userId, field, JSON.stringify(input.value ?? null), input.updatedAt, origin],
      );
      outcomes.push({ field, status: "applied", version: Number(rows[0].version) });
    } else if (decision === "unchanged" && stored) {
      outcomes.push({ field, status: "unchanged", version: stored.version });
    } else if (stored) {
      await query(
        `INSERT INTO terminal_sync_conflicts
           (user_id, field, kept_updated_at, kept_origin, rejected_updated_at, rejected_origin)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [userId, field, stored.updatedAt, stored.origin, input.updatedAt, origin],
      );
      outcomes.push({
        field,
        status: "conflict",
        keptUpdatedAt: stored.updatedAt,
        keptOrigin: stored.origin,
        rejectedUpdatedAt: input.updatedAt,
      });
    }
  }
  return outcomes;
}

export async function getMirrorState(userId: number) {
  await ensureTerminalTables();
  const [fields, conflicts, mode] = await Promise.all([
    query<{ field: SyncField; value: unknown; updated_at: string; origin: string; version: number; received_at: string }>(
      `SELECT field, value, updated_at, origin, version, received_at
         FROM terminal_sync_fields WHERE user_id = $1 ORDER BY field`,
      [userId],
    ),
    query(
      `SELECT id, field, kept_updated_at, kept_origin, rejected_updated_at,
              rejected_origin, created_at
         FROM terminal_sync_conflicts WHERE user_id = $1
        ORDER BY id DESC LIMIT 20`,
      [userId],
    ),
    query<{ mirror_mode: boolean }>(
      `SELECT mirror_mode FROM terminal_sync_mode WHERE user_id = $1 LIMIT 1`,
      [userId],
    ),
  ]);
  return {
    mirrorMode: mode[0]?.mirror_mode ?? false,
    fields: fields.map((f) => ({
      field: f.field,
      value: f.value,
      updatedAt: new Date(f.updated_at).toISOString(),
      origin: f.origin,
      version: Number(f.version),
      receivedAt: new Date(f.received_at).toISOString(),
    })),
    conflicts,
  };
}

/** Versão agregada p/ o SSE detectar mudança de sync sem ler tudo. */
export async function syncVersionStamp(userId: number): Promise<string> {
  const rows = await query<{ stamp: string | null }>(
    `SELECT COALESCE(MAX(received_at)::text, '') || ':' ||
            COALESCE((SELECT MAX(id)::text FROM terminal_sync_conflicts WHERE user_id = $1), '0')
       AS stamp
       FROM terminal_sync_fields WHERE user_id = $1`,
    [userId],
  );
  return rows[0]?.stamp ?? "";
}

export async function setMirrorMode(userId: number, enabled: boolean): Promise<void> {
  await ensureTerminalTables();
  await query(
    `INSERT INTO terminal_sync_mode (user_id, mirror_mode) VALUES ($1, $2)
     ON CONFLICT (user_id) DO UPDATE SET mirror_mode = EXCLUDED.mirror_mode, updated_at = now()`,
    [userId, enabled],
  );
}

/**
 * Modo espelho ligado = Aura pública não executa automação por conta
 * própria (quem executa é o interno, fonte única). Default desligado:
 * uso atual (sócio) intacto. Falha de leitura = desligado (comportamento
 * atual), nunca trava o engine.
 */
export async function isMirrorMode(userId: number): Promise<boolean> {
  try {
    await ensureTerminalTables();
    const rows = await query<{ mirror_mode: boolean }>(
      `SELECT mirror_mode FROM terminal_sync_mode WHERE user_id = $1 LIMIT 1`,
      [userId],
    );
    return rows[0]?.mirror_mode === true;
  } catch {
    // Fail-closed (17/12/2026): se não dá pra ler o modo, assume espelho
    // e bloqueia execução na Aura — duplicar ordem é pior que não operar.
    return true;
  }
}

// ---------------------------------------------------------------------------
// Pareamento automático (sem copiar token)
// ---------------------------------------------------------------------------
// O terminal interno gera um código curto de uso único e faz polling no
// claim; o dono aprova o código na sessão web da Aura. Aprovar cria o
// token de serviço e guarda o vínculo código->token (hash do código,
// token cifrado com a chave mestra, expira em minutos). O claim devolve
// o token uma única vez e apaga o vínculo. Código/token nunca em log.


export const PAIR_CODE_TTL_MS = 10 * 60 * 1000;
const PAIR_CODE_PATTERN = /^[A-Z2-7]{12}$/;

/** Normaliza o código digitado/gerado (maiúsculas, sem hífen/espaço). */
export function normalizePairCode(raw: string): string | null {
  const code = raw.toUpperCase().replace(/[\s-]/g, "");
  return PAIR_CODE_PATTERN.test(code) ? code : null;
}

export function hashPairCode(code: string): string {
  return createHash("sha256").update(`aura-pair:${code}`, "utf8").digest("hex");
}

/** Decisão pura do claim (testável sem banco). */
export function decidePairClaim(
  row: { expiresAtMs: number } | null,
  nowMs: number,
): "ok" | "invalid" | "expired" {
  if (!row) return "invalid";
  return nowMs > row.expiresAtMs ? "expired" : "ok";
}

/**
 * Aprova um código de pareamento para o usuário logado: cria o token de
 * serviço, liga o modo espelho e guarda o vínculo até o claim (uso único).
 * Não devolve o token — ele só sai no claim do terminal interno.
 */
export async function approvePairCode(
  userId: number,
  rawCode: string,
): Promise<{ expiresAt: string } | null> {
  const code = normalizePairCode(rawCode);
  if (!code) return null;
  await ensureTerminalTables();
  const created = await createSyncToken(userId, "muse-internal (pareamento)");
  const expiresAt = new Date(Date.now() + PAIR_CODE_TTL_MS);
  await query(
    `INSERT INTO terminal_sync_pairings (code_hash, user_id, token_encrypted, expires_at)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (code_hash) DO UPDATE
       SET user_id = EXCLUDED.user_id,
           token_encrypted = EXCLUDED.token_encrypted,
           expires_at = EXCLUDED.expires_at,
           created_at = now()`,
    [hashPairCode(code), userId, encryptSecret(created.token), expiresAt.toISOString()],
  );
  await setMirrorMode(userId, true);
  return { expiresAt: expiresAt.toISOString() };
}

/**
 * Claim público de uso único: devolve o token uma vez e apaga o vínculo.
 * Código inválido/expirado/já usado = null (resposta genérica, sem vazar).
 */
export async function claimPairCode(rawCode: string): Promise<string | null> {
  const code = normalizePairCode(rawCode);
  if (!code) return null;
  await ensureTerminalTables();
  const rows = await query<{ token_encrypted: string; expires_at: string }>(
    `DELETE FROM terminal_sync_pairings WHERE code_hash = $1
     RETURNING token_encrypted, expires_at`,
    [hashPairCode(code)],
  );
  const row = rows[0];
  const decision = decidePairClaim(
    row ? { expiresAtMs: new Date(row.expires_at).getTime() } : null,
    Date.now(),
  );
  if (decision !== "ok" || !row) return null;
  try {
    return decryptSecret(row.token_encrypted);
  } catch {
    return null;
  }
}
