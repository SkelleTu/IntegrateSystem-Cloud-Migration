/**
 * Persistência do terminal no Neon (Postgres), via `neonPool` do repo.
 *
 * Decisões:
 * - Isolamento total por `user_id`: toda query de leitura/escrita filtra
 *   pelo usuário logado. Não existe query "global" neste módulo.
 * - `neonPool` pode ser null (Neon não configurado/indisponível). Nesse caso
 *   `terminalDbAvailable()` é false e as rotas respondem 503 com mensagem
 *   clara, sem derrubar o boot do servidor.
 * - Tabelas criadas com CREATE TABLE IF NOT EXISTS (idempotente), com cache
 *   de promise para não repetir DDL a cada requisição. Se a criação falhar,
 *   o cache é limpo para permitir nova tentativa na próxima chamada.
 * - Credencial é guardada como encryptSecret(JSON.stringify(payload)).
 *   O objeto descriptografado só existe em memória, no servidor.
 */
import { neonPool } from "../neon-db.js";
import { decryptSecret, encryptSecret } from "./crypto.js";
import { hashOAuthState } from "./derivOAuth.js";
import type { Broker } from "./types.js";

export function terminalDbAvailable(): boolean {
  return neonPool != null;
}

function requirePool(): NonNullable<typeof neonPool> {
  if (neonPool == null) {
    throw new Error(
      "Banco do terminal indisponível (Neon não configurado). Tente novamente mais tarde.",
    );
  }
  return neonPool;
}

/**
 * Query parametrizada genérica. Nunca interpolar valores no SQL —
 * sempre passar por `params` ($1, $2, ...).
 */
export async function query<T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  const pool = requirePool();
  const result = await pool.query(sql, params as never[]);
  return result.rows as T[];
}

const DDL: string[] = [
  `CREATE TABLE IF NOT EXISTS terminal_broker_credentials (
     id serial PRIMARY KEY,
     user_id int NOT NULL,
     broker text NOT NULL,
     encrypted_payload text NOT NULL,
     selected_account_id text,
     meta jsonb NOT NULL DEFAULT '{}'::jsonb,
     created_at timestamptz NOT NULL DEFAULT now(),
     updated_at timestamptz NOT NULL DEFAULT now(),
     UNIQUE (user_id, broker)
   )`,
  `CREATE TABLE IF NOT EXISTS terminal_operations (
     id serial PRIMARY KEY,
     user_id int NOT NULL,
     broker text NOT NULL,
     account_id text,
     symbol text NOT NULL,
     strategy text NOT NULL DEFAULT 'Manual',
     direction text,
     stake numeric,
     payout numeric,
     profit numeric,
     status text,
     external_id text,
     opened_at timestamptz,
     closed_at timestamptz,
     meta jsonb NOT NULL DEFAULT '{}'::jsonb
   )`,
  `CREATE INDEX IF NOT EXISTS idx_terminal_operations_user
     ON terminal_operations (user_id, opened_at DESC)`,
  `CREATE TABLE IF NOT EXISTS terminal_positions (
     id serial PRIMARY KEY,
     user_id int NOT NULL,
     broker text NOT NULL,
     account_id text,
     symbol text NOT NULL,
     strategy text,
     direction text,
     entry_price numeric,
     quantity numeric,
     stake numeric,
     stop_loss numeric,
     take_profit1 numeric,
     take_profit2 numeric,
     partial_done boolean NOT NULL DEFAULT false,
     break_even_done boolean NOT NULL DEFAULT false,
     external_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
     status text NOT NULL DEFAULT 'open',
     opened_at timestamptz NOT NULL DEFAULT now(),
     closed_at timestamptz,
     meta jsonb NOT NULL DEFAULT '{}'::jsonb
   )`,
  `CREATE INDEX IF NOT EXISTS idx_terminal_positions_user
     ON terminal_positions (user_id, status)`,
  `CREATE TABLE IF NOT EXISTS terminal_strategy_analyses (
     id serial PRIMARY KEY,
     user_id int NOT NULL,
     asset text NOT NULL,
     strategy text,
     session_open boolean,
     signal jsonb,
     checklist jsonb,
     verdict text,
     created_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS idx_terminal_analyses_user
     ON terminal_strategy_analyses (user_id, asset, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS terminal_strategy_logs (
     id serial PRIMARY KEY,
     user_id int NOT NULL,
     asset text,
     level text NOT NULL DEFAULT 'info',
     message text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS idx_terminal_logs_user
     ON terminal_strategy_logs (user_id, id DESC)`,
  // signal_key UNIQUE global: é a trava de idempotência da execução
  // automática. A chave deve embutir user/asset/direção/janela (engine).
  `CREATE TABLE IF NOT EXISTS terminal_auto_executions (
     id serial PRIMARY KEY,
     user_id int NOT NULL,
     signal_key text NOT NULL UNIQUE,
     broker text,
     account_id text,
     status text,
     created_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS terminal_profit_goals (
     user_id int PRIMARY KEY,
     daily numeric,
     weekly numeric,
     monthly numeric,
     updated_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS terminal_strategy_settings (
     user_id int PRIMARY KEY,
     capital numeric,
     risk_pct numeric NOT NULL DEFAULT 1,
     enabled boolean NOT NULL DEFAULT true,
     updated_at timestamptz NOT NULL DEFAULT now()
   )`,
  // Colunas usadas pelo engine de estratégias (alinhamento engine<->schema).
  `ALTER TABLE terminal_positions ADD COLUMN IF NOT EXISTS asset text`,
  `ALTER TABLE terminal_positions ADD COLUMN IF NOT EXISTS stop_price numeric`,
  `ALTER TABLE terminal_positions ADD COLUMN IF NOT EXISTS tp1_price numeric`,
  `ALTER TABLE terminal_positions ADD COLUMN IF NOT EXISTS tp2_price numeric`,
  `ALTER TABLE terminal_positions ADD COLUMN IF NOT EXISTS contract_ids jsonb NOT NULL DEFAULT '[]'::jsonb`,
  `ALTER TABLE terminal_positions ADD COLUMN IF NOT EXISTS signal_key text`,
  `ALTER TABLE terminal_positions ADD COLUMN IF NOT EXISTS breakeven_done boolean NOT NULL DEFAULT false`,
  `ALTER TABLE terminal_positions ADD COLUMN IF NOT EXISTS current_price numeric`,
  `ALTER TABLE terminal_positions ADD COLUMN IF NOT EXISTS pnl numeric`,
  `ALTER TABLE terminal_positions ADD COLUMN IF NOT EXISTS close_reason text`,
  `ALTER TABLE terminal_positions ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now()`,
  `ALTER TABLE terminal_positions ALTER COLUMN symbol DROP NOT NULL`,
  `ALTER TABLE terminal_strategy_analyses ADD COLUMN IF NOT EXISTS price numeric`,
  `ALTER TABLE terminal_strategy_analyses ADD COLUMN IF NOT EXISTS bias text`,
  `ALTER TABLE terminal_strategy_analyses ADD COLUMN IF NOT EXISTS summary text`,
  `ALTER TABLE terminal_strategy_analyses ADD COLUMN IF NOT EXISTS zones jsonb`,
  // Autoconfiguração pela banca (13/12/2026): modo automático é o padrão.
  // Quem já tinha capital/metas manuais explícitos continua no manual
  // (backfill só na criação da coluna) — nada é sobrescrito em silêncio.
  `DO $$ BEGIN
     IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_name = 'terminal_strategy_settings'
                      AND column_name = 'auto_config') THEN
       ALTER TABLE terminal_strategy_settings
         ADD COLUMN auto_config boolean NOT NULL DEFAULT true;
       UPDATE terminal_strategy_settings SET auto_config = false
        WHERE capital IS NOT NULL;
     END IF;
   END $$`,
  `DO $$ BEGIN
     IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_name = 'terminal_profit_goals'
                      AND column_name = 'auto_goals') THEN
       ALTER TABLE terminal_profit_goals
         ADD COLUMN auto_goals boolean NOT NULL DEFAULT true;
       UPDATE terminal_profit_goals SET auto_goals = false
        WHERE daily IS NOT NULL OR weekly IS NOT NULL OR monthly IS NOT NULL;
     END IF;
   END $$`,
  // Sincronização espelho interno (Muse) -> Aura pública (13/12/2026):
  // token de serviço por usuário (só hash), estado por campo versionado,
  // conflitos visíveis e modo espelho (default desligado).
  `CREATE TABLE IF NOT EXISTS terminal_sync_tokens (
     id serial PRIMARY KEY,
     user_id int NOT NULL,
     token_hash text NOT NULL UNIQUE,
     label text NOT NULL DEFAULT '',
     scope text NOT NULL DEFAULT 'terminal-sync',
     created_at timestamptz NOT NULL DEFAULT now(),
     last_used_at timestamptz,
     revoked_at timestamptz
   )`,
  `CREATE TABLE IF NOT EXISTS terminal_sync_fields (
     user_id int NOT NULL,
     field text NOT NULL,
     value jsonb NOT NULL DEFAULT 'null'::jsonb,
     updated_at timestamptz NOT NULL,
     origin text NOT NULL,
     version int NOT NULL DEFAULT 1,
     received_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (user_id, field)
   )`,
  `CREATE TABLE IF NOT EXISTS terminal_sync_conflicts (
     id serial PRIMARY KEY,
     user_id int NOT NULL,
     field text NOT NULL,
     kept_updated_at timestamptz NOT NULL,
     kept_origin text NOT NULL,
     rejected_updated_at timestamptz NOT NULL,
     rejected_origin text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS idx_terminal_sync_conflicts_user
     ON terminal_sync_conflicts (user_id, id DESC)`,
  `CREATE TABLE IF NOT EXISTS terminal_sync_pairings (
     code_hash text PRIMARY KEY,
     user_id int NOT NULL,
     token_encrypted text NOT NULL,
     expires_at timestamptz NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now()
   )`,
  // Estratégia de Teste (paridade 17/12/2026): toggle próprio + claim
  // singleton por usuário (invocação duplicada devolve a prova ativa,
  // nunca abre outra). Default ativada, como no terminal interno.
  `CREATE TABLE IF NOT EXISTS terminal_test_strategy (
     user_id int PRIMARY KEY,
     enabled boolean NOT NULL DEFAULT true,
     claim_run_id text,
     claim_at timestamptz,
     managed_position_id int,
     updated_at timestamptz NOT NULL DEFAULT now()
   )`,
  // Cópia de teste — sessões alternáveis (18/12/2026): interruptor próprio
  // (default DESLIGADA) + modo de sessão da cópia + fim da janela de teste
  // de ~1min. Só a cópia lê isto; as originais nunca consultam esta tabela.
  `CREATE TABLE IF NOT EXISTS terminal_copy_test_strategy (
     user_id int PRIMARY KEY,
     enabled boolean NOT NULL DEFAULT false,
     session_mode text NOT NULL DEFAULT 'normal',
     window_ends_at timestamptz,
     updated_at timestamptz NOT NULL DEFAULT now()
   )`,
  // Override temporário de sessão da Bit Action ORIGINAL (18/12/2026):
  // janela de teste persistida (default 15min) fora das sessões padrão
  // 04h–07h/09h30–12h/14h–17h BRT, DEMO DOT93175186 + teto USD 4 enquanto
  // ativa, auto-restaura ao expirar. Só BTC/ETH leem isto; SOL/cópia/teste
  // nunca consultam esta tabela.
  `CREATE TABLE IF NOT EXISTS terminal_original_session_override (
     user_id int PRIMARY KEY,
     active boolean NOT NULL DEFAULT false,
     started_at timestamptz,
     ends_at timestamptz,
     updated_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS terminal_sync_mode (
     user_id int PRIMARY KEY,
     mirror_mode boolean NOT NULL DEFAULT false,
     updated_at timestamptz NOT NULL DEFAULT now()
   )`,
  // Login Deriv OAuth (21/12/2026): state de uso único (só o SHA-256 dele
  // fica no banco) + code_verifier do PKCE criptografado com a chave
  // mestra, vinculados ao user_id que iniciou o fluxo. Expira em 10 min;
  // o consumo é DELETE ... RETURNING (atômico, impossível reusar).
  `CREATE TABLE IF NOT EXISTS terminal_oauth_states (
     state_hash text PRIMARY KEY,
     user_id int NOT NULL,
     broker text NOT NULL DEFAULT 'deriv',
     code_verifier_encrypted text NOT NULL,
     expires_at timestamptz NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS idx_terminal_oauth_states_expires
     ON terminal_oauth_states (expires_at)`,
];

let ensurePromise: Promise<void> | null = null;

/** Cria as tabelas do terminal (idempotente, com cache de promise). */
export function ensureTerminalTables(): Promise<void> {
  if (ensurePromise) return ensurePromise;
  ensurePromise = (async () => {
    const pool = requirePool();
    for (const statement of DDL) {
      await pool.query(statement);
    }
  })().catch((err) => {
    // Limpa o cache: uma falha transitória do Neon não pode condenar
    // o processo inteiro até o próximo restart.
    ensurePromise = null;
    throw err;
  });
  return ensurePromise;
}

// ---------------------------------------------------------------------------
// Credenciais
// ---------------------------------------------------------------------------

export interface StoredCredential<T = Record<string, unknown>> {
  payload: T;
  selectedAccountId: string | null;
  meta: Record<string, unknown>;
  updatedAt: string;
}

/** Lê e descriptografa a credencial do usuário p/ o broker, ou null. */
export async function getCredential<T = Record<string, unknown>>(
  userId: number,
  broker: Broker,
): Promise<StoredCredential<T> | null> {
  await ensureTerminalTables();
  const rows = await query<{
    encrypted_payload: string;
    selected_account_id: string | null;
    meta: Record<string, unknown> | null;
    updated_at: string;
  }>(
    `SELECT encrypted_payload, selected_account_id, meta, updated_at
       FROM terminal_broker_credentials
      WHERE user_id = $1 AND broker = $2`,
    [userId, broker],
  );
  if (rows.length === 0) return null;
  const row = rows[0];
  const payload = JSON.parse(decryptSecret(row.encrypted_payload)) as T;
  return {
    payload,
    selectedAccountId: row.selected_account_id,
    meta: row.meta ?? {},
    updatedAt: row.updated_at,
  };
}

/**
 * Salva (upsert) a credencial criptografada. Se `selectedAccountId` for
 * undefined, preserva a conta já selecionada; passe null p/ limpar.
 */
export async function saveCredential(
  userId: number,
  broker: Broker,
  payloadObj: unknown,
  selectedAccountId?: string | null,
  meta: Record<string, unknown> = {},
): Promise<void> {
  await ensureTerminalTables();
  const encrypted = encryptSecret(JSON.stringify(payloadObj));
  await query(
    `INSERT INTO terminal_broker_credentials
       (user_id, broker, encrypted_payload, selected_account_id, meta, updated_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, now())
     ON CONFLICT (user_id, broker) DO UPDATE SET
       encrypted_payload = EXCLUDED.encrypted_payload,
       selected_account_id = CASE
         WHEN $6 THEN EXCLUDED.selected_account_id
         ELSE terminal_broker_credentials.selected_account_id
       END,
       meta = EXCLUDED.meta,
       updated_at = now()`,
    [
      userId,
      broker,
      encrypted,
      selectedAccountId ?? null,
      JSON.stringify(meta),
      selectedAccountId !== undefined,
    ],
  );
}

/** Atualiza só a conta selecionada (sem tocar no payload criptografado). */
export async function setSelectedAccount(
  userId: number,
  broker: Broker,
  accountId: string,
): Promise<boolean> {
  await ensureTerminalTables();
  const rows = await query<{ id: number }>(
    `UPDATE terminal_broker_credentials
        SET selected_account_id = $3, updated_at = now()
      WHERE user_id = $1 AND broker = $2
      RETURNING id`,
    [userId, broker, accountId],
  );
  return rows.length > 0;
}

export async function deleteCredential(
  userId: number,
  broker: Broker,
): Promise<void> {
  await ensureTerminalTables();
  await query(
    `DELETE FROM terminal_broker_credentials WHERE user_id = $1 AND broker = $2`,
    [userId, broker],
  );
}

// ---------------------------------------------------------------------------
// States do login OAuth (uso único, 10 min)
// ---------------------------------------------------------------------------

/** Assinatura de query injetável p/ teste sem Neon (scripts/verify-*). */
export type TerminalQueryFn = <T = Record<string, unknown>>(
  sql: string,
  params?: unknown[],
) => Promise<T[]>;

export interface ConsumedOAuthStateRow {
  userId: number;
  codeVerifier: string;
}

/**
 * Guarda um state OAuth recém-gerado: só o hash do state e o verifier
 * criptografado. Limpa expirados na mesma passada (tabela fica minúscula).
 */
export async function createOAuthState(
  input: { state: string; userId: number; codeVerifier: string; ttlMs: number },
  queryFn: TerminalQueryFn = query,
): Promise<void> {
  if (queryFn === query) await ensureTerminalTables();
  await queryFn(`DELETE FROM terminal_oauth_states WHERE expires_at <= now()`);
  await queryFn(
    `INSERT INTO terminal_oauth_states
       (state_hash, user_id, broker, code_verifier_encrypted, expires_at)
     VALUES ($1, $2, 'deriv', $3, $4)`,
    [
      hashOAuthState(input.state),
      input.userId,
      encryptSecret(input.codeVerifier),
      new Date(Date.now() + input.ttlMs),
    ],
  );
}

/**
 * Consome o state: DELETE ... RETURNING garante uso único mesmo com dois
 * callbacks simultâneos. State inexistente, já usado ou expirado = null
 * (o expirado também é apagado pelo consumo). Verifier volta
 * descriptografado só em memória, no servidor.
 */
export async function consumeOAuthState(
  state: string,
  queryFn: TerminalQueryFn = query,
  now: () => number = Date.now,
): Promise<ConsumedOAuthStateRow | null> {
  if (queryFn === query) await ensureTerminalTables();
  const rows = await queryFn<{
    user_id: number;
    code_verifier_encrypted: string;
    expires_at: string;
  }>(
    `DELETE FROM terminal_oauth_states
      WHERE state_hash = $1
      RETURNING user_id, code_verifier_encrypted, expires_at`,
    [hashOAuthState(state)],
  );
  const row = rows[0];
  if (!row) return null;
  if (Date.parse(row.expires_at) <= now()) return null;
  return {
    userId: row.user_id,
    codeVerifier: decryptSecret(row.code_verifier_encrypted),
  };
}

// ---------------------------------------------------------------------------
// Logs e operações
// ---------------------------------------------------------------------------

export async function logStrategy(
  userId: number,
  asset: string | null,
  level: "info" | "warn" | "error" | string,
  message: string,
): Promise<void> {
  await ensureTerminalTables();
  await query(
    `INSERT INTO terminal_strategy_logs (user_id, asset, level, message)
     VALUES ($1, $2, $3, $4)`,
    [userId, asset, level, message],
  );
}

export interface RecordOperationInput {
  userId: number;
  broker: Broker;
  accountId?: string | null;
  symbol: string;
  strategy?: string;
  direction?: string | null;
  stake?: number | null;
  payout?: number | null;
  profit?: number | null;
  status?: string | null;
  externalId?: string | null;
  openedAt?: Date | string | null;
  closedAt?: Date | string | null;
  meta?: Record<string, unknown>;
}

/** Registra uma operação (manual ou automática) e devolve o id criado. */
export async function recordOperation(
  input: RecordOperationInput,
): Promise<number> {
  await ensureTerminalTables();
  const rows = await query<{ id: number }>(
    `INSERT INTO terminal_operations
       (user_id, broker, account_id, symbol, strategy, direction, stake,
        payout, profit, status, external_id, opened_at, closed_at, meta)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb)
     RETURNING id`,
    [
      input.userId,
      input.broker,
      input.accountId ?? null,
      input.symbol,
      input.strategy ?? "Manual",
      input.direction ?? null,
      input.stake ?? null,
      input.payout ?? null,
      input.profit ?? null,
      input.status ?? null,
      input.externalId ?? null,
      input.openedAt ?? new Date(),
      input.closedAt ?? null,
      JSON.stringify(input.meta ?? {}),
    ],
  );
  return rows[0].id;
}

/**
 * Atualiza uma operação já registrada (ex.: fechar o pré-registro do
 * trade de prova com contract_id/resultado na MESMA linha, sem duplicar).
 * Isolado por user_id: nunca toca linha de outro usuário.
 */
export async function updateOperation(
  userId: number,
  operationId: number,
  patch: {
    status?: string | null;
    externalId?: string | null;
    stake?: number | null;
    payout?: number | null;
    profit?: number | null;
    closedAt?: Date | string | null;
    meta?: Record<string, unknown>;
  },
): Promise<void> {
  await ensureTerminalTables();
  await query(
    `UPDATE terminal_operations
        SET status = COALESCE($3, status),
            external_id = COALESCE($4, external_id),
            stake = COALESCE($5, stake),
            payout = COALESCE($6, payout),
            profit = COALESCE($7, profit),
            closed_at = COALESCE($8, closed_at),
            meta = CASE WHEN $9::jsonb IS NULL THEN meta
                        ELSE meta || $9::jsonb END
      WHERE id = $1 AND user_id = $2`,
    [
      operationId,
      userId,
      patch.status ?? null,
      patch.externalId ?? null,
      patch.stake ?? null,
      patch.payout ?? null,
      patch.profit ?? null,
      patch.closedAt ?? null,
      patch.meta ? JSON.stringify(patch.meta) : null,
    ],
  );
}

/** Converte numeric do pg (string) p/ number|null sem NaN silencioso. */
export function toNumber(value: unknown): number | null {
  if (value == null) return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}
