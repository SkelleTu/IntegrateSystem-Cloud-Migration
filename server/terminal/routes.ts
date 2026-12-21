/**
 * Rotas HTTP do terminal — montadas em /api/terminal por index.ts.
 *
 * Regras que valem para TODAS as rotas:
 * - Autenticação obrigatória (isAuthenticated do repo) e isolamento total
 *   por user_id: nenhuma query lê/escreve dado de outro usuário.
 * - Credencial (PAT, apiKey, apiSecret, OTP) nunca aparece em resposta
 *   nem em log. O que volta p/ o frontend é só metadado: contas, saldos,
 *   símbolos, operações.
 * - Erros sempre em JSON `{ error: "mensagem em PT" }` com status coerente:
 *   400 validação · 401 sessão · 404 não encontrado · 409 broker não
 *   conectado · 502 erro da corretora · 503 banco/chave mestra indisponível.
 * - Trade manual chega já confirmado pelo frontend (ticket com confirmação);
 *   o backend não pede segunda confirmação, mas valida tudo de novo.
 */
import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import {
  consumeOAuthState,
  createOAuthState,
  deleteCredential,
  ensureTerminalTables,
  getCredential,
  query,
  recordOperation,
  saveCredential,
  updateOperation,
  setSelectedAccount,
  terminalDbAvailable,
  toNumber,
} from "./db.js";
import { isMasterKeyConfigured } from "./crypto.js";
import {
  DerivError,
  closeDerivChannel,
  derivDemoProof,
  derivListAccounts,
  derivPortfolio,
  derivProposal,
  derivProposalAndBuy,
  derivPublicCandles,
  derivPublicSymbols,
  derivSell,
  getDerivChannelState,
  prepareDerivChannel,
  type DerivChannelState,
} from "./deriv.js";
import {
  BinanceError,
  assertBinanceKeySafe,
  binanceAccount,
  binanceApiRestrictions,
  binanceExchangeInfoSymbols,
  binanceKlines,
  binanceOrder,
  binanceTicker,
} from "./binance.js";
import {
  DERIV_OAUTH_EXPIRED_MESSAGE,
  DERIV_OAUTH_STATE_TTL_MS,
  buildDerivAuthorizeUrl,
  derivAuthOf,
  derivOAuthConfig,
  exchangeDerivOAuthCode,
  generateOAuthState,
  generatePkce,
  processDerivOAuthCallback,
} from "./derivOAuth.js";
import {
  activateOriginalSessionOverride,
  analyzeAsset,
  getAutomationHealth,
  getCopyTestState,
  getOriginalSessionOverride,
  getStrategyState,
  getTestStrategyState,
  restoreOriginalSessionOverride,
  runTestStrategy,
  setCopyTestConfig,
  setTestStrategyEnabled,
  startCopyTestRun,
} from "./engine.js";
import {
  SYNC_FIELDS,
  applySyncFields,
  approvePairCode,
  authenticateSyncToken,
  claimPairCode,
  createSyncToken,
  getMirrorState,
  listSyncTokens,
  revokeSyncToken,
  setMirrorMode,
  syncVersionStamp,
  type SyncField,
  type SyncFieldInput,
} from "./sync.js";
import { clampRiskPct, recommendedFromBankroll } from "./autoConfig.js";
import {
  DEMO_PROOF_STRATEGY,
  demoProofPreRegistrationMeta,
} from "./instantOpening.js";
import { currentBankroll, invalidateBankroll } from "./bankroll.js";
import type {
  BinanceCredentialPayload,
  Broker,
  DerivCredentialPayload,
  OperationRecord,
} from "./types.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type AuthedRequest = Request & {
  user?: { id: number; username?: string; email?: string; role?: string; enterpriseId?: number };
};

function userIdOf(req: Request): number {
  const id = (req as AuthedRequest).user?.id;
  if (typeof id !== "number" || !Number.isFinite(id)) {
    throw new HttpError(401, "Sessão inválida. Faça login novamente.");
  }
  return id;
}

class HttpError extends Error {
  status: number;
  extra?: Record<string, unknown>;
  constructor(status: number, message: string, extra?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

type Handler = (req: Request, res: Response) => Promise<void>;

function wrap(handler: Handler) {
  return (req: Request, res: Response, _next: NextFunction): void => {
    handler(req, res).catch((err: unknown) => {
      if (res.headersSent) return;
      if (err instanceof HttpError) {
        res.status(err.status).json({ error: err.message, ...(err.extra ?? {}) });
        return;
      }
      if (err instanceof BinanceError) {
        res.status(502).json({
          error: err.message,
          code: err.code,
          ...(err.code === "BINANCE_GEO_BLOCKED" ? { geoBlocked: true } : {}),
        });
        return;
      }
      if (err instanceof DerivError) {
        res.status(502).json({
          error: err.message,
          code: err.code,
          // Contrato aberto + timings quando o erro veio depois do buy
          // (ex.: fechamento da prova demo) — nunca invisível.
          ...(err.contractId ? { contractId: err.contractId } : {}),
          ...(err.timings ? { timings: err.timings } : {}),
        });
        return;
      }
      const message = err instanceof Error ? err.message : "";
      if (/TERMINAL_MASTER_KEY|descriptografar|formato desconhecido/i.test(message)) {
        res.status(503).json({
          error:
            "Cofre de credenciais indisponível no servidor (chave mestra). Avise o administrador.",
        });
        return;
      }
      if (/Banco do terminal indisponível/i.test(message)) {
        res.status(503).json({ error: message });
        return;
      }
      // Erro inesperado: log sem corpo da requisição (pode conter segredo).
      console.error("[terminal] erro inesperado:", message || err);
      res.status(500).json({ error: "Erro interno do terminal. Tente de novo." });
    });
  };
}

function requireDb(): void {
  if (!terminalDbAvailable()) {
    throw new HttpError(
      503,
      "Banco do terminal indisponível (Neon não configurado). Tente novamente mais tarde.",
    );
  }
}

function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body ?? {});
  if (!result.success) {
    const first = result.error.issues[0];
    throw new HttpError(400, first?.message ?? "Dados inválidos.");
  }
  return result.data;
}

function brokerParam(value: unknown, fallback: Broker = "deriv"): Broker {
  if (value === "deriv" || value === "binance") return value;
  if (value === undefined || value === null || value === "") return fallback;
  throw new HttpError(400, "Broker inválido. Use 'deriv' ou 'binance'.");
}

async function requireDerivCredential(
  userId: number,
): Promise<{
  payload: DerivCredentialPayload;
  selectedAccountId: string;
  auth: ReturnType<typeof derivAuthOf>;
}> {
  requireDb();
  const cred = await getCredential<DerivCredentialPayload>(userId, "deriv");
  if (!cred) {
    throw new HttpError(
      409,
      "Deriv não conectada. Toque em \u201cEntrar com a Deriv\u201d ou conecte com token.",
    );
  }
  const auth = derivAuthOf(cred.payload);
  if (auth.needsReconnect) {
    throw new HttpError(409, DERIV_OAUTH_EXPIRED_MESSAGE, {
      code: "DERIV_OAUTH_EXPIRED",
      needsReconnect: true,
    });
  }
  const selected =
    cred.selectedAccountId ?? cred.payload.accounts?.[0]?.id ?? null;
  if (!selected) {
    throw new HttpError(409, "Nenhuma conta Deriv selecionada.");
  }
  return { payload: cred.payload, selectedAccountId: selected, auth };
}

async function requireBinanceCredential(
  userId: number,
): Promise<BinanceCredentialPayload> {
  requireDb();
  const cred = await getCredential<BinanceCredentialPayload>(userId, "binance");
  if (!cred) {
    throw new HttpError(409, "Binance não conectada. Conecte suas chaves primeiro.");
  }
  return cred.payload;
}

const TIMEFRAMES: Record<string, number> = {
  "1m": 60,
  "2m": 120,
  "3m": 180,
  "5m": 300,
  "10m": 600,
  "15m": 900,
  "30m": 1800,
  "1h": 3600,
  "2h": 7200,
  "4h": 14400,
  "6h": 21600,
  "8h": 28800,
  "12h": 43200,
  "1d": 86400,
  "3d": 259200,
  "1w": 604800,
  "1M": 2592000,
};

function timeframeOf(value: unknown): string {
  const tf = typeof value === "string" && value ? value : "5m";
  if (!(tf in TIMEFRAMES)) {
    throw new HttpError(
      400,
      `Timeframe inválido: ${tf}. Use um de: ${Object.keys(TIMEFRAMES).join(", ")}.`,
    );
  }
  return tf;
}

/** Corrida com timeout curto p/ refresh best-effort (nunca trava a rota). */
async function withShortTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Tempo esgotado (${ms}ms) no refresh.`)),
          ms,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function intParam(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.trunc(n), min), max);
}

// ---------------------------------------------------------------------------
// Mapeamento de linhas do banco
// ---------------------------------------------------------------------------

interface OperationRow {
  id: number;
  user_id: number;
  broker: string;
  account_id: string | null;
  symbol: string;
  strategy: string;
  direction: string | null;
  stake: string | null;
  payout: string | null;
  profit: string | null;
  status: string | null;
  external_id: string | null;
  opened_at: string | null;
  closed_at: string | null;
  meta: Record<string, unknown> | null;
}

function mapOperation(row: OperationRow): OperationRecord {
  return {
    id: row.id,
    userId: row.user_id,
    broker: row.broker as Broker,
    accountId: row.account_id,
    symbol: row.symbol,
    strategy: row.strategy,
    direction: row.direction ?? "",
    stake: toNumber(row.stake),
    payout: toNumber(row.payout),
    profit: toNumber(row.profit),
    status: row.status ?? "",
    externalId: row.external_id,
    openedAt: row.opened_at,
    closedAt: row.closed_at,
    meta: row.meta ?? {},
  };
}

interface OperationFilters {
  broker?: string;
  account?: string;
  symbol?: string;
  strategy?: string;
  result?: string;
  from?: Date;
  to?: Date;
}

/** Monta WHERE sempre ancorado em user_id ($1). Valores só via params. */
function operationWhere(
  userId: number,
  filters: OperationFilters,
): { where: string; params: unknown[] } {
  const clauses = ["user_id = $1"];
  const params: unknown[] = [userId];
  const add = (clause: string, value: unknown) => {
    params.push(value);
    clauses.push(clause.replace("?", `$${params.length}`));
  };
  if (filters.broker) add("broker = ?", filters.broker);
  if (filters.account) add("account_id = ?", filters.account);
  if (filters.symbol) add("symbol = ?", filters.symbol);
  if (filters.strategy) add("strategy = ?", filters.strategy);
  if (filters.result === "win") clauses.push("profit > 0");
  else if (filters.result === "loss") clauses.push("profit < 0");
  else if (filters.result === "breakeven") clauses.push("profit = 0");
  else if (filters.result === "open") clauses.push("profit IS NULL");
  else if (filters.result) {
    throw new HttpError(400, "Filtro result inválido. Use win, loss, breakeven ou open.");
  }
  if (filters.from) add("COALESCE(closed_at, opened_at) >= ?", filters.from);
  if (filters.to) add("COALESCE(closed_at, opened_at) <= ?", filters.to);
  return { where: clauses.join(" AND "), params };
}

function parseDateParam(value: unknown, label: string): Date | undefined {
  if (typeof value !== "string" || !value) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new HttpError(400, `Data inválida em '${label}'. Use formato ISO.`);
  }
  return date;
}

function filtersFromQuery(req: Request): OperationFilters {
  const q = req.query;
  return {
    broker: typeof q.broker === "string" && q.broker ? brokerParam(q.broker) : undefined,
    account: typeof q.account === "string" && q.account ? q.account : undefined,
    symbol: typeof q.symbol === "string" && q.symbol ? q.symbol : undefined,
    // Frontend usa slugs (manual|bit-action|sola-action); banco guarda o nome.
    strategy:
      typeof q.strategy === "string" && q.strategy
        ? ({ manual: "Manual", "bit-action": "Bit Action", "sola-action": "Sola Action" } as Record<string, string>)[
            q.strategy.toLowerCase()
          ] ?? q.strategy
        : undefined,
    result: typeof q.result === "string" && q.result ? q.result : undefined,
    from: parseDateParam(q.from, "from"),
    to: parseDateParam(q.to, "to"),
  };
}

/** Início do dia de hoje em America/Sao_Paulo, como instante UTC. */
function startOfTodaySaoPaulo(now = new Date()): Date {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "01";
  // Brasil sem horário de verão desde 2019: offset fixo -03:00.
  return new Date(
    `${get("year")}-${get("month")}-${get("day")}T00:00:00-03:00`,
  );
}

function bucketLabel(date: Date, kind: "minute" | "hour" | "day"): string {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const parts = fmt.formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
  if (kind === "day") return `${get("year")}-${get("month")}-${get("day")}`;
  if (kind === "hour") return `${get("day")}/${get("month")} ${get("hour")}:00`;
  return `${get("hour")}:${get("minute")}`;
}

function groupSymbols(
  symbols: { symbol: string; display: string; group: string; marketOpen: boolean }[],
): { name: string; symbols: { symbol: string; display: string; marketOpen: boolean }[] }[] {
  const byGroup = new Map<string, { symbol: string; display: string; marketOpen: boolean }[]>();
  for (const s of symbols) {
    const name = s.group || "Outros";
    const list = byGroup.get(name) ?? [];
    list.push({ symbol: s.symbol, display: s.display, marketOpen: s.marketOpen });
    byGroup.set(name, list);
  }
  return [...byGroup.entries()].map(([name, list]) => ({ name, symbols: list }));
}


// ---------------------------------------------------------------------------
// Autoconfiguração pela banca (13/12/2026)
// ---------------------------------------------------------------------------

interface SettingsRow {
  capital: string | null;
  risk_pct: string | null;
  auto_config: boolean | null;
  enabled: boolean;
  updated_at: string | null;
}

/** Resposta das settings com valores efetivos e a origem de cada um. */
async function settingsResponse(userId: number, row: SettingsRow | undefined) {
  const autoConfig = row ? row.auto_config !== false : true;
  const manualCapital = row ? toNumber(row.capital) : null;
  const riskPct = clampRiskPct(row ? toNumber(row.risk_pct) : null);
  const bankroll = autoConfig ? await currentBankroll(userId) : null;
  const recommended = recommendedFromBankroll(bankroll?.balance ?? null, riskPct);
  const effectiveCapital = autoConfig ? recommended.capital : manualCapital;
  return {
    // Compatibilidade: capital/riskPct/enabled continuam no topo, agora
    // refletindo o valor EFETIVO que o motor usa.
    capital: effectiveCapital,
    riskPct,
    enabled: row ? row.enabled : false,
    updatedAt: row?.updated_at ?? null,
    autoConfig,
    source: autoConfig ? "automatico" : "manual",
    manualCapital,
    bankroll: bankroll
      ? {
          balance: bankroll.balance,
          broker: bankroll.broker,
          accountId: bankroll.accountId,
          currency: bankroll.currency,
        }
      : null,
    bankrollStatus: autoConfig ? recommended.status : "manual",
    effective: {
      capital: effectiveCapital,
      riskPct,
      riskAmount:
        effectiveCapital !== null
          ? Math.round(effectiveCapital * riskPct) / 100
          : null,
      stake: autoConfig ? recommended.stake : null,
      dailyLossLimit: autoConfig
        ? recommended.dailyLossLimit
        : manualCapital !== null
          ? Math.round(manualCapital * 3) / 100
          : null,
      dailyLossLimitPct: recommended.dailyLossLimitPct,
      goals: recommended.goals,
      goalPcts: recommended.goalPcts,
    },
    ...(autoConfig && recommended.status === "aguardando-banca"
      ? {
          warning:
            "Aguardando banca: conecte uma corretora com saldo na conta selecionada e as configurações se ajustam sozinhas pela banca atual.",
        }
      : !autoConfig && manualCapital == null
        ? {
            warning:
              "Modo manual sem capital: informe o capital explícito ou volte para a autoconfiguração pela banca.",
          }
        : {}),
  };
}

/** Metas efetivas: automáticas derivam da banca; manuais valem como salvas. */
async function goalsResponse(userId: number) {
  const rows = await query<{
    daily: string | null;
    weekly: string | null;
    monthly: string | null;
    auto_goals: boolean | null;
  }>(
    `SELECT daily, weekly, monthly, auto_goals FROM terminal_profit_goals WHERE user_id = $1`,
    [userId],
  );
  const autoGoals = rows[0] ? rows[0].auto_goals !== false : true;
  const manual = {
    daily: rows[0] ? toNumber(rows[0].daily) : null,
    weekly: rows[0] ? toNumber(rows[0].weekly) : null,
    monthly: rows[0] ? toNumber(rows[0].monthly) : null,
  };
  if (!autoGoals) {
    return { ...manual, autoGoals, source: "manual", bankroll: null, bankrollStatus: "manual" };
  }
  const bankroll = await currentBankroll(userId);
  const recommended = recommendedFromBankroll(bankroll?.balance ?? null);
  return {
    ...recommended.goals,
    autoGoals,
    source: "automatico",
    manual,
    bankroll: bankroll
      ? { balance: bankroll.balance, broker: bankroll.broker, currency: bankroll.currency }
      : null,
    bankrollStatus: recommended.status,
    goalPcts: recommended.goalPcts,
  };
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

export function createTerminalRouter(isAuthenticated: unknown): Router {
  const router = Router();
  // Todas as rotas do terminal exigem sessão — inclusive o SSE.
  // Única exceção: PUT/GET /sync/state, autenticadas pelo token de
  // serviço (escopo terminal-sync) dentro do próprio handler.
  const sessionAuth = isAuthenticated as (
    req: Request,
    res: Response,
    next: NextFunction,
  ) => void;
  router.use((req, res, next) => {
    if (
      (req.path === "/sync/state" && (req.method === "PUT" || req.method === "GET")) ||
      (req.path === "/sync/pair/claim" && req.method === "POST") ||
      // Callback do login Deriv: quem autentica é o state de uso único
      // vinculado ao user_id no /start (sessão pode ter caído no caminho;
      // sessão presente de outro usuário é recusada no handler).
      (req.path === "/brokers/deriv/oauth/callback" && req.method === "GET")
    ) {
      next();
      return;
    }
    sessionAuth(req, res, next);
  });

  // --- Status -------------------------------------------------------------
  router.get(
    "/status",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      const dbAvailable = terminalDbAvailable();
      const authed = (req as AuthedRequest).user;
      const base = {
        user: {
          id: userId,
          email: authed?.email ?? authed?.username ?? "",
          role: authed?.role ?? "",
        },
        dbAvailable,
        masterKeyConfigured: isMasterKeyConfigured(),
        // Só o booleano: o client_id nunca sai do servidor.
        derivOAuthConfigured: derivOAuthConfig().configured,
        brokers: {
          deriv: {
            connected: false,
            accounts: [] as unknown[],
            selectedAccountId: null as string | null,
            accountsUpdatedAt: null as string | null,
            stale: false,
            refreshError: null as string | null,
            channel: null as DerivChannelState | null,
            authType: null as "pat" | "oauth" | null,
            expiresAt: null as string | null,
            needsReconnect: false,
          },
          binance: {
            connected: false,
            balances: [] as { asset: string; free: number; locked: number }[],
            geoBlocked: false,
            testnet: false,
            canTrade: null as boolean | null,
            canWithdraw: null as boolean | null,
          },
        },
      };
      if (!dbAvailable) {
        res.json(base);
        return;
      }
      await ensureTerminalTables();
      const deriv = await getCredential<DerivCredentialPayload>(userId, "deriv");
      if (deriv) {
        // Contas/saldos guardados podem estar defasados: refresh
        // best-effort com timeout curto; falha volta o guardado com
        // stale:true + refreshError visível — nunca 500 por refresh.
        // ?refresh=0 pula o refresh (polling leve).
        const metaUpdatedAt =
          typeof deriv.meta?.accountsUpdatedAt === "string"
            ? deriv.meta.accountsUpdatedAt
            : null;
        const storedUpdatedAt = metaUpdatedAt ?? deriv.updatedAt ?? null;
        const storedAgeMs = storedUpdatedAt
          ? Date.now() - new Date(storedUpdatedAt).getTime()
          : NaN;
        const auth = derivAuthOf(deriv.payload);
        base.brokers.deriv = {
          connected: true,
          accounts: deriv.payload.accounts ?? [],
          selectedAccountId: deriv.selectedAccountId,
          accountsUpdatedAt: storedUpdatedAt,
          // Sem refresh nesta chamada, stale = guardado velho (>60s).
          stale: !(Number.isFinite(storedAgeMs) && storedAgeMs < 60_000),
          refreshError: auth.needsReconnect ? DERIV_OAUTH_EXPIRED_MESSAGE : null,
          channel: deriv.selectedAccountId
            ? getDerivChannelState(deriv.selectedAccountId)
            : null,
          authType: auth.authType,
          expiresAt: auth.expiresAt,
          needsReconnect: auth.needsReconnect,
        };
        if (
          !auth.needsReconnect &&
          req.query.refresh !== "0" &&
          req.query.refresh !== "false"
        ) {
          try {
            const fresh = await withShortTimeout(
              derivListAccounts(auth.token, auth.appId),
              3_000,
            );
            base.brokers.deriv.accounts = fresh;
            base.brokers.deriv.accountsUpdatedAt = new Date().toISOString();
            base.brokers.deriv.stale = false;
          } catch (err) {
            base.brokers.deriv.stale = true;
            base.brokers.deriv.refreshError =
              err instanceof Error
                ? err.message
                : "Falha ao atualizar contas/saldos da Deriv.";
            // 401 num login OAuth = token morto antes do expiresAt
            // (revogado/expirado): a UI pede reconexão, sem silêncio.
            if (
              auth.authType === "oauth" &&
              err instanceof DerivError &&
              err.code === "DERIV_UNAUTHORIZED"
            ) {
              base.brokers.deriv.needsReconnect = true;
              base.brokers.deriv.refreshError = DERIV_OAUTH_EXPIRED_MESSAGE;
            }
          }
        }
      }
      const binance = await getCredential<BinanceCredentialPayload>(userId, "binance");
      if (binance) {
        base.brokers.binance.connected = true;
        base.brokers.binance.testnet = binance.payload.testnet === true;
        try {
          const account = await binanceAccount(
            binance.payload.apiKey,
            binance.payload.apiSecret,
            binance.payload.testnet,
          );
          base.brokers.binance.balances = account.balances.filter(
            (b) => b.free > 0 || b.locked > 0,
          );
          base.brokers.binance.canTrade = account.canTrade;
          base.brokers.binance.canWithdraw = account.canWithdraw;
        } catch (err) {
          base.brokers.binance.geoBlocked =
            err instanceof BinanceError && err.code === "BINANCE_GEO_BLOCKED";
        }
      }
      res.json(base);
    }),
  );

  // --- Deriv: conectar / desconectar / selecionar conta -------------------
  router.post(
    "/brokers/deriv/connect",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      requireDb();
      const body = parseBody(
        z.object({
          pat: z.string().trim().min(8, "Informe o PAT (token) da Deriv."),
          appId: z.string().trim().min(1).optional(),
        }),
        req.body,
      );
      const appId = body.appId ?? process.env.DERIV_APP_ID?.trim();
      if (!appId) {
        throw new HttpError(
          400,
          "Informe o App ID da Deriv (ou configure DERIV_APP_ID no servidor).",
        );
      }
      // Valida o PAT listando as contas ANTES de salvar qualquer coisa.
      const accounts = await derivListAccounts(body.pat, appId);
      const selected =
        accounts.find((a) => a.type === "demo") ?? accounts[0];
      const payload: DerivCredentialPayload = { authType: "pat", pat: body.pat, appId, accounts };
      await saveCredential(userId, "deriv", payload, selected.id);
      invalidateBankroll(userId);
      // Canal persistente pré-aquecido p/ a 1ª abertura não pagar
      // OTP+handshake; falha de preparação fica visível em GET /channel.
      void prepareDerivChannel(body.pat, appId, selected.id).catch(() => undefined);
      res.json({ connected: true, accounts, selectedAccountId: selected.id });
    }),
  );

  router.post(
    "/brokers/deriv/disconnect",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      requireDb();
      const existing = await getCredential<DerivCredentialPayload>(userId, "deriv");
      await deleteCredential(userId, "deriv");
      for (const account of existing?.payload.accounts ?? []) {
        closeDerivChannel(account.id);
      }
      if (existing?.selectedAccountId) closeDerivChannel(existing.selectedAccountId);
      invalidateBankroll(userId);
      res.json({ connected: false });
    }),
  );

  router.post(
    "/brokers/deriv/select-account",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      requireDb();
      const body = parseBody(
        z.object({
          accountId: z.string().trim().min(1, "Informe a conta a selecionar."),
        }),
        req.body,
      );
      const cred = await getCredential<DerivCredentialPayload>(userId, "deriv");
      if (!cred) throw new HttpError(409, "Deriv não conectada.");
      const auth = derivAuthOf(cred.payload);
      if (auth.needsReconnect) {
        throw new HttpError(409, DERIV_OAUTH_EXPIRED_MESSAGE, {
          code: "DERIV_OAUTH_EXPIRED",
          needsReconnect: true,
        });
      }
      // Revalida contra a Deriv e atualiza saldos guardados no payload.
      const accounts = await derivListAccounts(auth.token, auth.appId);
      if (!accounts.some((a) => a.id === body.accountId)) {
        throw new HttpError(400, "Conta não pertence a este acesso da Deriv.");
      }
      await saveCredential(
        userId,
        "deriv",
        { ...cred.payload, accounts },
        body.accountId,
      );
      invalidateBankroll(userId);
      void prepareDerivChannel(auth.token, auth.appId, body.accountId).catch(
        () => undefined,
      );
      res.json({ connected: true, accounts, selectedAccountId: body.accountId });
    }),
  );


  // --- Deriv: login OAuth ("Entrar com a Deriv") ---------------------------
  // Start exige sessão; callback é isento de sessão no router.use porque
  // quem autentica é o state de uso único vinculado ao user_id (sessão de
  // outro usuário é recusada). A hibernação também isenta o callback
  // (server/app.ts): demorar no login da Deriv não pode matar o fluxo.
  router.get(
    "/brokers/deriv/oauth/start",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      res.setHeader("Cache-Control", "no-store");
      const config = derivOAuthConfig();
      if (!config.configured || !config.clientId) {
        res.redirect("/renda-variavel?deriv=erro&motivo=nao_configurado");
        return;
      }
      if (!terminalDbAvailable()) {
        res.redirect("/renda-variavel?deriv=erro&motivo=banco");
        return;
      }
      const state = generateOAuthState();
      const pkce = generatePkce();
      try {
        await createOAuthState({
          state,
          userId,
          codeVerifier: pkce.verifier,
          ttlMs: DERIV_OAUTH_STATE_TTL_MS,
        });
      } catch {
        res.redirect("/renda-variavel?deriv=erro&motivo=banco");
        return;
      }
      res.redirect(
        buildDerivAuthorizeUrl({
          clientId: config.clientId,
          redirectUri: config.redirectUri,
          scope: config.scope,
          state,
          codeChallenge: pkce.challenge,
        }),
      );
    }),
  );

  router.get(
    "/brokers/deriv/oauth/callback",
    wrap(async (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Referrer-Policy", "no-referrer");
      const config = derivOAuthConfig();
      const sessionUserId = (req as AuthedRequest).user?.id;
      const { redirect } = await processDerivOAuthCallback(
        {
          code: typeof req.query.code === "string" ? req.query.code : null,
          state: typeof req.query.state === "string" ? req.query.state : null,
          error: typeof req.query.error === "string" ? req.query.error : null,
        },
        {
          consumeState: (state) =>
            terminalDbAvailable()
              ? consumeOAuthState(state)
              : Promise.resolve(null),
          exchange: ({ code, codeVerifier }) => {
            if (!config.configured || !config.clientId) {
              return Promise.reject(new Error("OAuth não configurado."));
            }
            return exchangeDerivOAuthCode({
              code,
              codeVerifier,
              clientId: config.clientId,
              redirectUri: config.redirectUri,
            });
          },
          // Token OAuth: sem header Deriv-App-ID (appId null).
          listAccounts: (accessToken) => derivListAccounts(accessToken, null),
          save: async (userId, payload, selectedAccountId) => {
            const existing = await getCredential<DerivCredentialPayload>(
              userId,
              "deriv",
            ).catch(() => null);
            await saveCredential(userId, "deriv", payload, selectedAccountId, {
              accountsUpdatedAt: new Date().toISOString(),
            });
            // Fecha canais da credencial anterior (token trocado).
            for (const account of existing?.payload.accounts ?? []) {
              closeDerivChannel(account.id);
            }
            invalidateBankroll(userId);
            const auth = derivAuthOf(payload);
            void prepareDerivChannel(
              auth.token,
              auth.appId,
              selectedAccountId,
            ).catch(() => undefined);
          },
          sessionUserId:
            typeof sessionUserId === "number" && Number.isFinite(sessionUserId)
              ? sessionUserId
              : null,
        },
      );
      res.redirect(redirect);
    }),
  );

  // --- Binance: conectar / desconectar ------------------------------------
  router.post(
    "/brokers/binance/connect",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      requireDb();
      const body = parseBody(
        z.object({
          apiKey: z.string().trim().min(8, "Informe a API key da Binance."),
          apiSecret: z.string().trim().min(8, "Informe o API secret da Binance."),
          testnet: z.boolean().optional().default(false),
        }),
        req.body,
      );
      // Valida com GET /account antes de salvar.
      // DECISÃO: se a Binance responder 451 (bloqueio geográfico do IP do
      // servidor), NÃO salvamos a credencial: guardar uma chave que o
      // servidor não consegue usar só cria um estado "conectado" mentiroso.
      // Retornamos 502 com geoBlocked:true para a UI explicar o problema.
      let account: Awaited<ReturnType<typeof binanceAccount>>;
      try {
        account = await binanceAccount(body.apiKey, body.apiSecret, body.testnet);
      } catch (err) {
        if (err instanceof BinanceError && err.code === "BINANCE_GEO_BLOCKED") {
          throw new HttpError(502, err.message, {
            code: err.code,
            geoBlocked: true,
          });
        }
        throw err;
      }
      // Restrições reais da chave (Reading/Spot/Withdrawals) além da
      // conta: a recusa nomeia a caixinha errada. Testnet não expõe
      // /sapi — lá vale só a checagem da conta (dinheiro fictício).
      let restrictions: Awaited<
        ReturnType<typeof binanceApiRestrictions>
      > | null = null;
      if (!body.testnet) {
        try {
          restrictions = await binanceApiRestrictions(
            body.apiKey,
            body.apiSecret,
            body.testnet,
          );
        } catch (err) {
          if (err instanceof BinanceError && err.code === "BINANCE_GEO_BLOCKED") {
            throw new HttpError(502, err.message, {
              code: err.code,
              geoBlocked: true,
            });
          }
          throw new HttpError(
            502,
            "Não deu para conferir as permissões da chave na Binance (apiRestrictions). Nada foi salvo; tente de novo.",
            { code: "BINANCE_RESTRICTIONS_FAILED" },
          );
        }
      }
      // Saque LIGADO ou Reading/Spot desligados: recusa sem salvar.
      try {
        assertBinanceKeySafe(account, restrictions);
      } catch (err) {
        if (err instanceof BinanceError) {
          throw new HttpError(400, err.message, { code: err.code });
        }
        throw err;
      }
      const payload: BinanceCredentialPayload = {
        apiKey: body.apiKey,
        apiSecret: body.apiSecret,
        testnet: body.testnet,
      };
      await saveCredential(userId, "binance", payload, "spot");
      invalidateBankroll(userId);
      res.json({
        connected: true,
        testnet: body.testnet,
        canTrade: account.canTrade,
        canWithdraw: account.canWithdraw,
        warnings:
          restrictions?.ipRestrict === true
            ? [
                "A chave está com restrição de IP ligada: o IP da nuvem muda e a conexão pode cair. Recomendado desligar a restrição de IP e manter Withdrawals OFF.",
              ]
            : [],
        balances: account.balances.filter((b) => b.free > 0 || b.locked > 0),
      });
    }),
  );

  router.post(
    "/brokers/binance/disconnect",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      requireDb();
      await deleteCredential(userId, "binance");
      invalidateBankroll(userId);
      res.json({ connected: false });
    }),
  );

  // --- Mercado: símbolos, candles, ticker ---------------------------------
  router.get(
    "/symbols",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      const broker = brokerParam(req.query.broker);
      if (broker === "deriv") {
        res.json({ broker, groups: groupSymbols(await derivPublicSymbols()) });
        return;
      }
      // Binance: usa testnet se a credencial conectada for de testnet.
      let testnet = false;
      if (terminalDbAvailable()) {
        const cred = await getCredential<BinanceCredentialPayload>(userId, "binance");
        testnet = cred?.payload.testnet === true;
      }
      res.json({ broker, groups: groupSymbols(await binanceExchangeInfoSymbols(testnet)) });
    }),
  );

  router.get(
    "/candles",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      const broker = brokerParam(req.query.broker);
      const symbol =
        typeof req.query.symbol === "string" ? req.query.symbol.trim() : "";
      if (!symbol) throw new HttpError(400, "Informe o símbolo.");
      const timeframe = timeframeOf(req.query.timeframe);
      const count = intParam(req.query.count, 500, 1, 5000);
      if (broker === "deriv") {
        const candles = await derivPublicCandles(
          symbol,
          TIMEFRAMES[timeframe],
          count,
        );
        res.json({ broker, symbol, timeframe, candles });
        return;
      }
      let testnet = false;
      if (terminalDbAvailable()) {
        const cred = await getCredential<BinanceCredentialPayload>(userId, "binance");
        testnet = cred?.payload.testnet === true;
      }
      const candles = await binanceKlines(
        symbol,
        timeframe,
        Math.min(count, 1000),
        testnet,
      );
      res.json({ broker, symbol, timeframe, candles });
    }),
  );

  router.get(
    "/ticker",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      const broker = brokerParam(req.query.broker);
      const symbol =
        typeof req.query.symbol === "string" ? req.query.symbol.trim() : "";
      if (!symbol) throw new HttpError(400, "Informe o símbolo.");
      if (broker === "deriv") {
        // Sem endpoint de tick único exposto: preço = close da vela de 1m.
        const candles = await derivPublicCandles(symbol, 60, 2);
        const last = candles[candles.length - 1];
        if (!last) throw new HttpError(502, "Deriv não retornou preço para o símbolo.");
        res.json({ symbol, price: last.close, changePct: null });
        return;
      }
      let testnet = false;
      if (terminalDbAvailable()) {
        const cred = await getCredential<BinanceCredentialPayload>(userId, "binance");
        testnet = cred?.payload.testnet === true;
      }
      const t = await binanceTicker(symbol, testnet);
      res.json({ symbol: t.symbol, price: t.price, changePct: t.changePct24h });
    }),
  );

  // --- Cotação -------------------------------------------------------------
  const quoteSchema = z.object({
    broker: z.enum(["deriv", "binance"]).default("deriv"),
    symbol: z.string().trim().min(1, "Informe o símbolo."),
    direction: z.string().trim().optional(),
    contractType: z.string().trim().optional(),
    stake: z.number().positive("O valor (stake) deve ser maior que zero.").optional(),
    amount: z.number().positive("O valor deve ser maior que zero.").optional(),
    duration: z.number().positive("A duração deve ser maior que zero.").optional(),
    durationUnit: z.enum(["t", "s", "m", "h", "d"]).optional(),
    currency: z.string().trim().min(3).max(8).optional(),
    multiplier: z.number().positive().optional(),
    barrier: z.string().trim().optional(),
  });

  function derivContractType(direction?: string, contractType?: string): string {
    if (contractType) return contractType.toUpperCase();
    const d = (direction ?? "").toLowerCase();
    if (["up", "call", "long", "buy", "rise"].includes(d)) return "CALL";
    if (["down", "put", "short", "sell", "fall"].includes(d)) return "PUT";
    throw new HttpError(
      400,
      "Informe a direção (up/down) ou o tipo de contrato (contractType).",
    );
  }

  router.post(
    "/quote",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      const body = parseBody(quoteSchema, req.body);
      const amount = body.stake ?? body.amount;
      if (body.broker === "deriv") {
        if (amount == null) throw new HttpError(400, "Informe o valor (stake).");
        const { payload, selectedAccountId, auth } = await requireDerivCredential(userId);
        const contractType = derivContractType(body.direction, body.contractType);
        const isMultiplier = contractType.startsWith("MULT");
        const proposal = await derivProposal(
          auth.token,
          auth.appId,
          selectedAccountId,
          {
            symbol: body.symbol,
            amount,
            contractType,
            // Multiplicador não expira por tempo: sem duration.
            duration: isMultiplier ? undefined : body.duration ?? 5,
            durationUnit: isMultiplier ? undefined : body.durationUnit ?? "m",
            currency: body.currency,
            multiplier: body.multiplier,
            barrier: body.barrier,
          },
        );
        const p = (proposal ?? {}) as Record<string, unknown>;
        res.json({
          quoteId: String(p.id ?? p.proposal_id ?? ""),
          askPrice: toNumber(p.ask_price ?? p.price) ?? amount,
          payout: toNumber(p.payout) ?? 0,
          channel: getDerivChannelState(selectedAccountId),
        });
        return;
      }
      const cred = await requireBinanceCredential(userId);
      const ticker = await binanceTicker(body.symbol, cred.testnet);
      res.json({
        quoteId: "",
        askPrice: ticker.price,
        payout: 0,
        estimatedQuantity:
          amount != null && ticker.price > 0 ? amount / ticker.price : null,
      });
    }),
  );

  // --- Trade manual (já confirmado pelo frontend) --------------------------
  router.post(
    "/trade/manual",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      const body = parseBody(
        quoteSchema.extend({
          quantity: z.number().positive("A quantidade deve ser maior que zero.").optional(),
          quoteOrderQty: z.number().positive().optional(),
          side: z.enum(["BUY", "SELL"]).optional(),
          strategy: z.string().trim().min(1).max(80).optional(),
        }),
        req.body,
      );
      const strategy = body.strategy ?? "Manual";

      if (body.broker === "deriv") {
        const amount = body.stake ?? body.amount;
        if (amount == null) throw new HttpError(400, "Informe o valor (stake).");
        const contractType = derivContractType(body.direction, body.contractType);
        const isMultiplier = contractType.startsWith("MULT");
        const { payload, selectedAccountId, auth } = await requireDerivCredential(userId);
        // Um clique: proposal+buy no canal persistente (prepara se
        // preciso, com preparationMs separado; falha de preparação é
        // erro visível, sem fallback silencioso).
        const { proposal, buy, timings, channel } = await derivProposalAndBuy(
          auth.token,
          auth.appId,
          selectedAccountId,
          {
            symbol: body.symbol,
            amount,
            contractType,
            duration: isMultiplier ? undefined : body.duration ?? 5,
            durationUnit: isMultiplier ? undefined : body.durationUnit ?? "m",
            currency: body.currency,
            multiplier: body.multiplier,
            barrier: body.barrier,
          },
        );
        const operationId = await recordOperation({
          userId,
          broker: "deriv",
          accountId: selectedAccountId,
          symbol: body.symbol,
          strategy,
          direction: contractType,
          stake: toNumber(buy?.buy_price) ?? amount,
          payout: toNumber(proposal?.payout),
          profit: null,
          status: "open",
          externalId:
            buy?.contract_id != null ? String(buy.contract_id) : null,
          openedAt: new Date(),
          meta: {
            proposalId: proposal?.id ?? null,
            duration: isMultiplier ? null : body.duration ?? 5,
            durationUnit: isMultiplier ? null : body.durationUnit ?? "m",
            longcode: buy?.longcode ?? proposal?.longcode ?? null,
            timings: timings ?? null,
          },
        });
        res.json({ ok: true, operationId, proposal, buy, timings, channel });
        return;
      }

      // Binance spot market.
      const cred = await requireBinanceCredential(userId);
      const side =
        body.side ??
        (["sell", "short", "down", "put"].includes((body.direction ?? "").toLowerCase())
          ? "SELL"
          : "BUY");
      const quoteOrderQty = body.quoteOrderQty ?? body.stake ?? body.amount;
      if (body.quantity == null && quoteOrderQty == null) {
        throw new HttpError(
          400,
          "Informe a quantidade (quantity) ou o valor em quote (stake/quoteOrderQty).",
        );
      }
      const order = await binanceOrder(
        cred.apiKey,
        cred.apiSecret,
        {
          symbol: body.symbol,
          side,
          type: "MARKET",
          quantity: body.quantity,
          quoteOrderQty: body.quantity == null ? quoteOrderQty : undefined,
        },
        cred.testnet,
      );
      const filled = String(order?.status ?? "").toUpperCase() === "FILLED";
      const operationId = await recordOperation({
        userId,
        broker: "binance",
        accountId: cred.testnet ? "testnet" : "spot",
        symbol: body.symbol,
        strategy,
        direction: side,
        stake: toNumber(order?.cummulativeQuoteQty) ?? quoteOrderQty ?? null,
        payout: null,
        // Spot não tem "lucro" na compra: profit fica null até uma venda
        // pareada ser registrada — não inventamos P&L.
        profit: null,
        status: filled ? "filled" : String(order?.status ?? "sent").toLowerCase(),
        externalId: order?.orderId != null ? String(order.orderId) : null,
        openedAt: new Date(),
        closedAt: filled ? new Date() : null,
        meta: {
          executedQty: order?.executedQty ?? null,
          fills: Array.isArray(order?.fills) ? order.fills : [],
          testnet: cred.testnet,
        },
      });
      res.json({ ok: true, operationId, order });
    }),
  );

  // --- Canal Deriv persistente / prova demo / saúde da automação ----------
  router.get(
    "/channel",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      const { payload, selectedAccountId, auth } = await requireDerivCredential(userId);
      // Padrão prepara (ou reutiliza) o canal; ?prepare=0 só lê o estado.
      const onlyRead = req.query.prepare === "0" || req.query.prepare === "false";
      const channel = onlyRead
        ? getDerivChannelState(selectedAccountId)
        : await prepareDerivChannel(auth.token, auth.appId, selectedAccountId);
      res.json({
        ok: channel.ready,
        accountId: selectedAccountId,
        selectedAccountId,
        channel,
      });
    }),
  );

  router.post(
    "/trade/demo-proof",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      const { payload, selectedAccountId, auth } = await requireDerivCredential(userId);
      const selected = (payload.accounts ?? []).find(
        (a) => a.id === selectedAccountId,
      );
      if (!selected || selected.type !== "demo") {
        throw new HttpError(
          400,
          "Prova demo só roda com a conta demo selecionada. Selecione a conta demo e tente de novo.",
        );
      }
      // PRÉ-REGISTRO (regra prova-latencia-2026-12-19): a prova é
      // rotulada/gravada ANTES de abrir qualquer contrato e excluída do
      // guarda de risco (meta excludeFromRiskGuard; engine exclui prova
      // de ops/losses/P&L/pausa). Sem pré-registro confirmado, NÃO abre:
      // contrato de prova sem explicação no extrato nunca mais.
      const preRegisteredAt = new Date();
      let operationId: number;
      try {
        operationId = await recordOperation({
          userId,
          broker: "deriv",
          accountId: selectedAccountId,
          symbol: "BOOM300N",
          strategy: DEMO_PROOF_STRATEGY,
          direction: "MULTDOWN",
          stake: 1,
          status: "proof_pre_registered",
          openedAt: preRegisteredAt,
          meta: demoProofPreRegistrationMeta({
            accountId: selectedAccountId,
            stakeUsd: 1,
            preRegisteredAt: preRegisteredAt.toISOString(),
          }),
        });
      } catch (err) {
        throw new HttpError(
          503,
          `Prova demo não executada: pré-registro falhou (${err instanceof Error ? err.message : "erro"}). Nenhuma ordem foi enviada.`,
        );
      }
      let proof: Awaited<ReturnType<typeof derivDemoProof>>;
      try {
        proof = await derivDemoProof(auth.token, auth.appId, selectedAccountId);
      } catch (err) {
        // Fecha o pré-registro com o desfecho (contrato aberto sem
        // fechamento fica visível na mesma linha) e relança o erro real.
        const contractId =
          err instanceof DerivError ? err.contractId ?? null : null;
        await updateOperation(userId, operationId, {
          status: contractId ? "proof_open_unclosed" : "proof_failed",
          externalId: contractId,
          meta: {
            proofError: err instanceof Error ? err.message : "erro",
            timings: err instanceof DerivError ? err.timings ?? null : null,
          },
        }).catch(() => undefined);
        // Prefixo não-demo (defesa em deriv.ts) também é 400 aqui; erro
        // depois do buy mantém contractId/timings via wrap (502).
        if (err instanceof DerivError && err.code === "DERIV_DEMO_ONLY") {
          throw new HttpError(400, err.message);
        }
        throw err;
      }
      // Fecha o pré-registro na mesma linha (sem duplicar operação).
      let warning: string | null = null;
      try {
        const buyPrice = toNumber(proof.buy?.buy_price);
        const soldFor = toNumber(proof.sell?.sold_for);
        await updateOperation(userId, operationId, {
          status: "closed",
          externalId: proof.contractId,
          stake: buyPrice ?? 1,
          payout: soldFor,
          profit:
            buyPrice !== null && soldFor !== null ? soldFor - buyPrice : null,
          closedAt: new Date(),
          meta: { timings: proof.timings },
        });
      } catch (err) {
        warning =
          err instanceof Error
            ? `Prova executou e fechou, mas atualizar o pré-registro falhou: ${err.message}`
            : "Prova executou e fechou, mas atualizar o pré-registro falhou.";
      }
      res.json({
        ok: true,
        operationId,
        contractId: proof.contractId,
        timings: proof.timings,
        buy: proof.buy,
        sell: proof.sell,
        channel: proof.channel,
        ...(warning ? { warning } : {}),
      });
    }),
  );

  router.get(
    "/automation/health",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      // Saúde é leitura de estado: erro de uma parte aparece no corpo,
      // não derruba o endpoint inteiro.
      let automation: unknown = null;
      let automationError: string | null = null;
      try {
        automation = await getAutomationHealth(userId);
      } catch (err) {
        automationError =
          err instanceof Error ? err.message : "Falha ao ler a saúde da automação.";
      }
      let derivHealth: {
        connected: boolean;
        selectedAccountId: string | null;
        accounts: unknown[];
        accountsUpdatedAt: string | null;
        channel: DerivChannelState | null;
      } = {
        connected: false,
        selectedAccountId: null,
        accounts: [],
        accountsUpdatedAt: null,
        channel: null,
      };
      if (terminalDbAvailable()) {
        await ensureTerminalTables();
        const cred = await getCredential<DerivCredentialPayload>(userId, "deriv");
        if (cred) {
          derivHealth = {
            connected: true,
            selectedAccountId: cred.selectedAccountId,
            // Contas/saldos guardados (sem refresh aqui: saúde não
            // dispara chamada à corretora a cada polling).
            accounts: cred.payload.accounts ?? [],
            accountsUpdatedAt:
              typeof cred.meta?.accountsUpdatedAt === "string"
                ? cred.meta.accountsUpdatedAt
                : cred.updatedAt ?? null,
            channel: cred.selectedAccountId
              ? getDerivChannelState(cred.selectedAccountId)
              : null,
          };
        }
      }
      res.json({
        ok:
          automationError === null &&
          derivHealth.connected &&
          derivHealth.channel?.ready === true,
        // Prontidão explícita: servidor respondendo = serverReady; ready
        // = canal Deriv autenticado pronto p/ abertura instantânea.
        ready: derivHealth.channel?.ready === true,
        serverReady: true,
        // Plano no topo (contrato do cliente) + aninhado p/ compatibilidade.
        ...(automation && typeof automation === "object" ? automation : {}),
        automation,
        ...(automationError ? { automationError } : {}),
        deriv: derivHealth,
        // Atalhos no topo p/ consumo direto.
        channel: derivHealth.channel,
        accounts: derivHealth.accounts,
        selectedAccountId: derivHealth.selectedAccountId,
      });
    }),
  );

  // --- Posições -------------------------------------------------------------
  async function managedPositions(userId: number, broker?: Broker) {
    const rows = await query<Record<string, unknown>>(
      `SELECT * FROM terminal_positions
        WHERE user_id = $1 AND status = 'open'
          AND ($2::text IS NULL OR broker = $2)
        ORDER BY opened_at DESC`,
      [userId, broker ?? null],
    );
    return rows.map((r) => ({
      id: r.id,
      broker: r.broker,
      accountId: r.account_id,
      symbol: r.symbol,
      strategy: r.strategy,
      direction: r.direction,
      entryPrice: toNumber(r.entry_price),
      quantity: toNumber(r.quantity),
      stake: toNumber(r.stake),
      stopLoss: toNumber(r.stop_loss),
      takeProfit1: toNumber(r.take_profit1),
      takeProfit2: toNumber(r.take_profit2),
      partialDone: r.partial_done === true,
      breakEvenDone: r.break_even_done === true,
      externalIds: Array.isArray(r.external_ids)
        ? r.external_ids.map((id) => String(id))
        : [],
      status: r.status,
      openedAt: r.opened_at,
      closedAt: r.closed_at,
      meta: r.meta ?? {},
      // Reconciliação com a corretora preenche abaixo (GET /positions).
      stale: false,
      reconciled: false,
    }));
  }

  router.get(
    "/positions",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      requireDb();
      await ensureTerminalTables();
      const broker =
        typeof req.query.broker === "string" && req.query.broker
          ? brokerParam(req.query.broker)
          : undefined;
      const managed = await managedPositions(userId, broker);
      const result: Record<string, unknown> = { managed };

      if (!broker || broker === "deriv") {
        const cred = await getCredential<DerivCredentialPayload>(userId, "deriv");
        if (cred?.selectedAccountId && derivAuthOf(cred.payload).needsReconnect) {
          result.deriv = {
            connected: true,
            accountId: cred.selectedAccountId,
            contracts: [],
            needsReconnect: true,
            error: DERIV_OAUTH_EXPIRED_MESSAGE,
          };
        } else if (cred?.selectedAccountId) {
          try {
            const auth = derivAuthOf(cred.payload);
            const portfolio = await derivPortfolio(
              auth.token,
              auth.appId,
              cred.selectedAccountId,
            );
            const contracts: unknown[] | null = Array.isArray(portfolio?.contracts)
              ? portfolio.contracts
              : Array.isArray(portfolio)
                ? portfolio
                : null;
            // Reconciliação: posição gerenciada Deriv cujos externalIds
            // sumiram TODOS do portfolio está fechada na corretora.
            // Marca stale:true na resposta sempre; só fecha no banco
            // quando é seguro e claro: portfolio legível, conta da
            // posição = conta selecionada, externalIds presentes e
            // abertura há mais de 60s (graça p/ propagação). Nada é
            // apagado; falha de portfolio não marca nada.
            let staleCount = 0;
            if (contracts !== null) {
              const openContractIds = new Set<string>();
              for (const contract of contracts) {
                if (!contract || typeof contract !== "object") continue;
                const c = contract as Record<string, unknown>;
                const cid = c.contract_id ?? c.contractId ?? c.id;
                if (cid != null && String(cid)) openContractIds.add(String(cid));
              }
              for (const position of managed) {
                if (position.broker !== "deriv") continue;
                if (position.externalIds.length === 0) continue;
                if (position.externalIds.some((id) => openContractIds.has(id))) {
                  continue;
                }
                position.stale = true;
                staleCount += 1;
                const openedAtMs = position.openedAt
                  ? new Date(String(position.openedAt)).getTime()
                  : NaN;
                const safeToClose =
                  position.accountId === cred.selectedAccountId &&
                  Number.isFinite(openedAtMs) &&
                  Date.now() - openedAtMs > 60_000;
                if (!safeToClose) continue;
                try {
                  await query(
                    `UPDATE terminal_positions
                        SET status = 'closed', closed_at = now()
                      WHERE id = $1 AND user_id = $2 AND status = 'open'`,
                    [position.id, userId],
                  );
                  position.status = "closed";
                  position.closedAt = new Date().toISOString();
                  position.reconciled = true;
                } catch (err) {
                  // Continua stale na resposta; banco não foi tocado.
                  console.error(
                    "[terminal] reconciliação de posição falhou:",
                    err instanceof Error ? err.message : err,
                  );
                }
              }
            }
            result.deriv = {
              connected: true,
              accountId: cred.selectedAccountId,
              contracts: contracts ?? portfolio,
              reconciled: contracts !== null,
              staleCount,
            };
          } catch (err) {
            result.deriv = {
              connected: true,
              accountId: cred.selectedAccountId,
              contracts: [],
              error:
                err instanceof Error
                  ? err.message
                  : "Falha ao buscar contratos na Deriv.",
            };
          }
        } else {
          result.deriv = { connected: false, contracts: [] };
        }
      }
      if (!broker || broker === "binance") {
        const cred = await getCredential<BinanceCredentialPayload>(userId, "binance");
        if (cred) {
          try {
            const account = await binanceAccount(
              cred.payload.apiKey,
              cred.payload.apiSecret,
              cred.payload.testnet,
            );
            result.binance = {
              connected: true,
              testnet: cred.payload.testnet,
              balances: account.balances.filter(
                (b) => b.free > 0 || b.locked > 0,
              ),
            };
          } catch (err) {
            result.binance = {
              connected: true,
              balances: [],
              error:
                err instanceof Error
                  ? err.message
                  : "Falha ao buscar saldos na Binance.",
              geoBlocked:
                err instanceof BinanceError &&
                err.code === "BINANCE_GEO_BLOCKED",
            };
          }
        } else {
          result.binance = { connected: false, balances: [] };
        }
      }
      const positions = managed
        .filter((m) => !broker || m.broker === broker)
        // Reconciliada como fechada sai da lista de abertas (continua
        // em `managed` com stale/reconciled p/ auditoria).
        .filter((m) => !(m.reconciled && m.status === "closed"))
        .map((m) => ({
          id: String(m.id),
          symbol: m.symbol,
          direction: m.direction ?? "",
          stake: m.stake,
          entryPrice: m.entryPrice,
          currentPrice: null,
          profit: null,
          strategy: m.strategy,
          status: m.status,
          stale: m.stale,
        }));
      res.json({ ...result, positions });
    }),
  );

  router.post(
    "/positions/close",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      requireDb();
      const body = parseBody(
        z.object({
          broker: z.enum(["deriv", "binance"]),
          contractId: z.union([z.string(), z.number()]).optional(),
          positionId: z.number().int().positive().optional(),
          symbol: z.string().trim().min(1).optional(),
          quantity: z.number().positive().optional(),
          price: z.number().nonnegative().optional(),
        }),
        req.body,
      );

      // Posição gerenciada (se informada) precisa ser do próprio usuário.
      let managed: Record<string, unknown> | null = null;
      if (body.positionId != null) {
        const rows = await query<Record<string, unknown>>(
          `SELECT * FROM terminal_positions
            WHERE id = $1 AND user_id = $2 AND status = 'open'`,
          [body.positionId, userId],
        );
        if (rows.length === 0) {
          throw new HttpError(404, "Posição não encontrada ou já fechada.");
        }
        managed = rows[0];
      }

      let detail: unknown = null;
      if (body.broker === "deriv") {
        const externalIds = Array.isArray(managed?.external_ids)
          ? (managed.external_ids as unknown[])
          : [];
        const contractId = body.contractId ?? externalIds[0];
        if (contractId == null) {
          throw new HttpError(400, "Informe o contractId a fechar.");
        }
        const { payload, selectedAccountId, auth } = await requireDerivCredential(userId);
        detail = await derivSell(auth.token, auth.appId, selectedAccountId, {
          contractId: contractId as string | number,
          price: body.price,
        });
        await recordOperation({
          userId,
          broker: "deriv",
          accountId: selectedAccountId,
          symbol: String(managed?.symbol ?? body.symbol ?? ""),
          strategy: String(managed?.strategy ?? "Manual"),
          direction: String(managed?.direction ?? ""),
          stake: toNumber(managed?.stake),
          payout: toNumber((detail as Record<string, unknown>)?.sold_for),
          profit: null, // lucro exato vem da reconciliação com a Deriv
          status: "closed",
          externalId: String(contractId),
          openedAt: (managed?.opened_at as string | undefined) ?? new Date(),
          closedAt: new Date(),
          meta: { soldFor: (detail as Record<string, unknown>)?.sold_for ?? null },
        });
      } else {
        const symbol = body.symbol ?? (managed?.symbol as string | undefined);
        const quantity =
          body.quantity ?? toNumber(managed?.quantity) ?? undefined;
        if (!symbol || quantity == null) {
          throw new HttpError(
            400,
            "Para fechar na Binance informe symbol e quantity (venda a mercado).",
          );
        }
        const cred = await requireBinanceCredential(userId);
        detail = await binanceOrder(
          cred.apiKey,
          cred.apiSecret,
          { symbol, side: "SELL", type: "MARKET", quantity },
          cred.testnet,
        );
        await recordOperation({
          userId,
          broker: "binance",
          accountId: cred.testnet ? "testnet" : "spot",
          symbol,
          strategy: String(managed?.strategy ?? "Manual"),
          direction: "SELL",
          stake: toNumber(
            (detail as Record<string, unknown>)?.cummulativeQuoteQty,
          ),
          profit: null,
          status: "filled",
          externalId:
            (detail as Record<string, unknown>)?.orderId != null
              ? String((detail as Record<string, unknown>).orderId)
              : null,
          openedAt: new Date(),
          closedAt: new Date(),
          meta: { closeOfPositionId: body.positionId ?? null },
        });
      }

      if (body.positionId != null) {
        await query(
          `UPDATE terminal_positions
              SET status = 'closed', closed_at = now()
            WHERE id = $1 AND user_id = $2`,
          [body.positionId, userId],
        );
      }
      res.json({ ok: true, detail });
    }),
  );

  // --- Operações e lucro ----------------------------------------------------
  router.get(
    "/operations",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      requireDb();
      await ensureTerminalTables();
      const { where, params } = operationWhere(userId, filtersFromQuery(req));
      const limit = intParam(req.query.limit, 200, 1, 1000);
      const offset = intParam(req.query.offset, 0, 0, 100_000);
      const rows = await query<OperationRow>(
        `SELECT * FROM terminal_operations
          WHERE ${where}
          ORDER BY COALESCE(closed_at, opened_at) DESC NULLS LAST, id DESC
          LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset],
      );
      res.json({ operations: rows.map(mapOperation), limit, offset });
    }),
  );

  router.get(
    "/profit",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      requireDb();
      await ensureTerminalTables();
      const period =
        typeof req.query.period === "string" && req.query.period
          ? req.query.period
          : "today";
      const now = new Date();
      const filters = filtersFromQuery(req);
      // Período define from/to, salvo custom (usa from/to da query).
      switch (period) {
        case "15m":
          filters.from = new Date(now.getTime() - 15 * 60_000);
          break;
        case "1h":
          filters.from = new Date(now.getTime() - 60 * 60_000);
          break;
        case "6h":
          filters.from = new Date(now.getTime() - 6 * 60 * 60_000);
          break;
        case "today":
          filters.from = startOfTodaySaoPaulo(now);
          break;
        case "7d":
          filters.from = new Date(now.getTime() - 7 * 24 * 60 * 60_000);
          break;
        case "30d":
          filters.from = new Date(now.getTime() - 30 * 24 * 60 * 60_000);
          break;
        case "all":
          filters.from = undefined;
          filters.to = undefined;
          break;
        case "custom":
          break; // from/to já vieram da query
        default:
          throw new HttpError(
            400,
            "Período inválido. Use 15m, 1h, 6h, today, 7d, 30d, all ou custom.",
          );
      }
      if (period !== "all" && period !== "custom") filters.to = now;

      const { where, params } = operationWhere(userId, filters);
      const MAX_ROWS = 5000;
      const rows = await query<OperationRow>(
        `SELECT * FROM terminal_operations
          WHERE ${where}
          ORDER BY COALESCE(closed_at, opened_at) ASC NULLS LAST, id ASC
          LIMIT ${MAX_ROWS}`,
        params,
      );
      const operations = rows.map(mapOperation);

      const closed = operations.filter((o) => o.profit != null);
      const open = operations.filter((o) => o.profit == null);
      const realized = closed.reduce((sum, o) => sum + (o.profit ?? 0), 0);
      const openExposure = open.reduce((sum, o) => sum + (o.stake ?? 0), 0);
      const wins = closed.filter((o) => (o.profit ?? 0) > 0);
      const losses = closed.filter((o) => (o.profit ?? 0) < 0);
      const grossWin = wins.reduce((s, o) => s + (o.profit ?? 0), 0);
      const grossLoss = losses.reduce((s, o) => s + (o.profit ?? 0), 0);
      const closedStake = closed.reduce((s, o) => s + (o.stake ?? 0), 0);

      let cumulative = 0;
      const series = closed.map((o) => {
        cumulative += o.profit ?? 0;
        const when = o.closedAt ?? o.openedAt;
        return {
          time: when ? Math.floor(new Date(when).getTime() / 1000) : 0,
          cumulative,
        };
      });

      const bars = (kind: "minute" | "hour" | "day") => {
        const buckets = new Map<string, number>();
        for (const o of closed) {
          const when = o.closedAt ?? o.openedAt;
          if (!when) continue;
          const label = bucketLabel(new Date(when), kind);
          buckets.set(label, (buckets.get(label) ?? 0) + (o.profit ?? 0));
        }
        const totalAbs = [...buckets.values()].reduce(
          (s, v) => s + Math.abs(v),
          0,
        );
        return [...buckets.entries()].map(([label, profit]) => ({
          label,
          profit,
          // pct = participação no lucro/prejuízo absoluto do período.
          pct: totalAbs > 0 ? (profit / totalAbs) * 100 : 0,
        }));
      };

      const pieBy = (key: (o: OperationRecord) => string) => {
        const groups = new Map<string, { label: string; value: number; profit: number }>();
        for (const o of operations) {
          const label = key(o) || "—";
          const group = groups.get(label) ?? { label, value: 0, profit: 0 };
          group.value += 1;
          group.profit += o.profit ?? 0;
          groups.set(label, group);
        }
        return [...groups.values()].sort((a, b) => b.value - a.value);
      };

      const goals = await goalsResponse(userId);

      res.json({
        period,
        from: filters.from?.toISOString() ?? null,
        to: filters.to?.toISOString() ?? null,
        summary: {
          realized,
          open: openExposure,
          openCount: open.length,
          count: operations.length,
        },
        kpis: {
          winRate:
            wins.length + losses.length > 0
              ? (wins.length / (wins.length + losses.length)) * 100
              : null,
          returnPct: closedStake > 0 ? (realized / closedStake) * 100 : null,
          average: closed.length > 0 ? realized / closed.length : null,
          biggestWin: wins.length
            ? Math.max(...wins.map((o) => o.profit ?? 0))
            : null,
          biggestLoss: losses.length
            ? Math.min(...losses.map((o) => o.profit ?? 0))
            : null,
          // Sem prejuízo no período, profit factor é indefinido (não ∞).
          profitFactor:
            grossLoss < 0 ? grossWin / Math.abs(grossLoss) : null,
        },
        series,
        barsMinute: bars("minute"),
        barsHour: bars("hour"),
        barsDay: bars("day"),
        pie: {
          result: pieBy((o) =>
            o.profit == null
              ? "open"
              : o.profit > 0
                ? "win"
                : o.profit < 0
                  ? "loss"
                  : "breakeven",
          ),
          strategy: pieBy((o) => o.strategy),
          broker: pieBy((o) => o.broker),
          asset: pieBy((o) => o.symbol),
        },
        operations: [...operations].reverse(),
        goals,
        notes: [
          "Lucro realizado considera apenas operações registradas neste terminal com profit conhecido.",
          "Operações abertas entram como exposição (stake), sem marcação a mercado.",
          "Compras spot na Binance não geram profit até a venda pareada ser registrada.",
          "Períodos usam o fuso America/Sao_Paulo; 'today' começa à meia-noite de Brasília.",
          ...(operations.length >= MAX_ROWS
            ? [`Resultado limitado às ${MAX_ROWS} operações mais antigas do período.`]
            : []),
        ],
      });
    }),
  );

  // --- Metas ----------------------------------------------------------------
  router.get(
    "/goals",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      requireDb();
      await ensureTerminalTables();
      res.json(await goalsResponse(userId));
    }),
  );

  router.put(
    "/goals",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      requireDb();
      const goal = z
        .number()
        .nonnegative("Meta não pode ser negativa.")
        .nullable()
        .optional();
      const body = parseBody(
        z.object({
          daily: goal,
          weekly: goal,
          monthly: goal,
          autoGoals: z.boolean().optional(),
        }),
        req.body,
      );
      await ensureTerminalTables();
      // Salvar valores na mão = ajuste manual explícito (autoGoals=false),
      // salvo se o cliente pedir o automático de volta. Nada é sobrescrito
      // em silêncio: a resposta diz a origem que está valendo.
      const autoGoals = body.autoGoals ?? false;
      await query(
        `INSERT INTO terminal_profit_goals (user_id, daily, weekly, monthly, auto_goals, updated_at)
         VALUES ($1, $2, $3, $4, $5, now())
         ON CONFLICT (user_id) DO UPDATE SET
           daily = EXCLUDED.daily,
           weekly = EXCLUDED.weekly,
           monthly = EXCLUDED.monthly,
           auto_goals = EXCLUDED.auto_goals,
           updated_at = now()`,
        [userId, body.daily ?? null, body.weekly ?? null, body.monthly ?? null, autoGoals],
      );
      res.json(await goalsResponse(userId));
    }),
  );

  // --- Estratégia -------------------------------------------------------------
  router.get(
    "/strategy/settings",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      requireDb();
      await ensureTerminalTables();
      const rows = await query<SettingsRow>(
        `SELECT capital, risk_pct, auto_config, enabled, updated_at
           FROM terminal_strategy_settings WHERE user_id = $1`,
        [userId],
      );
      // Leitura recalcula pela banca atual (conexão, troca demo/real e
      // operação fechada refletem aqui sem ajuste manual).
      res.json(await settingsResponse(userId, rows[0]));
    }),
  );

  router.put(
    "/strategy/settings",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      requireDb();
      const body = parseBody(
        z.object({
          capital: z
            .number()
            .positive("Capital deve ser maior que zero.")
            .nullable()
            .optional(),
          riskPct: z
            .number()
            .positive("Risco por operação deve ser maior que zero.")
            .max(100, "Risco por operação não pode passar de 100%.")
            .optional(),
          autoConfig: z.boolean().optional(),
          enabled: z.boolean().optional(),
        }),
        req.body,
      );
      await ensureTerminalTables();
      const rows = await query<SettingsRow>(
        `INSERT INTO terminal_strategy_settings (user_id, capital, risk_pct, auto_config, enabled, updated_at)
         VALUES ($1, $2, COALESCE($3, 1), COALESCE($6, true), COALESCE($4, false), now())
         ON CONFLICT (user_id) DO UPDATE SET
           capital = CASE WHEN $5 THEN EXCLUDED.capital
                          ELSE terminal_strategy_settings.capital END,
           risk_pct = COALESCE($3, terminal_strategy_settings.risk_pct),
           auto_config = COALESCE($6, terminal_strategy_settings.auto_config),
           enabled = COALESCE($4, terminal_strategy_settings.enabled),
           updated_at = now()
         RETURNING capital, risk_pct, auto_config, enabled, updated_at`,
        [
          userId,
          body.capital ?? null,
          body.riskPct ?? null,
          body.enabled ?? null,
          body.capital !== undefined,
          body.autoConfig ?? null,
        ],
      );
      res.json(await settingsResponse(userId, rows[0]));
    }),
  );

  router.post(
    "/strategy/analyze",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      requireDb();
      const body = parseBody(
        z.object({
          asset: z.enum(["BTC", "ETH", "SOL"], {
            message: "Ativo inválido. Use BTC, ETH ou SOL.",
          }),
        }),
        req.body,
      );
      // "Analisar agora" manual força a análise pesada mesmo fora de
      // sessão/com limite atingido (17/12/2026); forçar análise nunca
      // força trade — as guardas de execução seguem barrando a ordem.
      const result = await analyzeAsset(userId, body.asset, {
        forceAnalysis: true,
      });
      res.json(result);
    }),
  );

  router.get(
    "/strategy/logs",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      requireDb();
      await ensureTerminalTables();
      const asset =
        typeof req.query.asset === "string" && req.query.asset
          ? req.query.asset.toUpperCase()
          : null;
      const limit = intParam(req.query.limit, 100, 1, 500);
      const rows = await query<{
        id: number;
        asset: string | null;
        level: string;
        message: string;
        created_at: string;
      }>(
        `SELECT id, asset, level, message, created_at
           FROM terminal_strategy_logs
          WHERE user_id = $1 AND ($2::text IS NULL OR asset = $2)
          ORDER BY id DESC
          LIMIT $3`,
        [userId, asset, limit],
      );
      res.json({
        logs: rows.reverse().map((r) => ({
          id: r.id,
          asset: r.asset ?? "—",
          level: r.level,
          message: r.message,
          createdAt: r.created_at,
        })),
      });
    }),
  );

  router.get(
    "/strategy/verdict",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      requireDb();
      await ensureTerminalTables();
      const asset =
        typeof req.query.asset === "string" && req.query.asset
          ? req.query.asset.toUpperCase()
          : "BTC";
      if (!["BTC", "ETH", "SOL"].includes(asset)) {
        throw new HttpError(400, "Ativo inválido. Use BTC, ETH ou SOL.");
      }
      const rows = await query<Record<string, unknown>>(
        `SELECT *
           FROM terminal_strategy_analyses
          WHERE user_id = $1 AND asset = $2
            AND (strategy IS NULL OR strategy NOT LIKE 'Cópia de teste%')
          ORDER BY created_at DESC, id DESC
          LIMIT 1`,
        [userId, asset],
      );
      if (rows.length === 0) {
        res.json({ verdict: null });
        return;
      }
      const row = rows[0];
      const checklistRaw = Array.isArray(row.checklist) ? row.checklist : [];
      res.json({
        verdict: {
          asset: row.asset,
          strategy: row.strategy,
          createdAt: row.created_at,
          sessionOpen: row.session_open === true,
          summary:
            (typeof row.summary === "string" && row.summary) ||
            (typeof row.verdict === "string" ? row.verdict : ""),
          checklist: checklistRaw.map((item) => {
            const it = (item ?? {}) as Record<string, unknown>;
            return {
              label: String(it.label ?? ""),
              ok: it.ok === true,
              detail: String(it.detail ?? ""),
            };
          }),
          signal: typeof row.signal === "string" && row.signal ? row.signal : null,
          missingTrigger:
            typeof row.missing_trigger === "string" && row.missing_trigger
              ? row.missing_trigger
              : null,
        },
      });
    }),
  );

  router.get(
    "/strategy/state",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      requireDb();
      const state = await getStrategyState(userId);
      res.json(state);
    }),
  );

  // --- Estratégia de Teste (paridade 17/12/2026) ---------------------------
  // Prova DEMO na mesma estrutura autônoma: sinal simples BTC 1M vs MA5,
  // stake fixo USD 4 em 2 contratos, sessão desviada só nesta prova,
  // fechamento por tempo em até 4min pelo monitor. Conta real nunca é
  // tocada (engine força a conta demo da credencial). Idempotente:
  // invocação duplicada devolve a prova ativa sem abrir outra.
  router.get(
    "/strategy/test",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      requireDb();
      res.json(await getTestStrategyState(userId));
    }),
  );

  router.post(
    "/strategy/test/run",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      requireDb();
      res.json(await runTestStrategy(userId));
    }),
  );

  // --- Cópia de teste — sessões alternáveis (18/12/2026) ------------------
  // Cópia fiel de Bit Action BTC/ETH e Sola Action SOL (mesma análise/
  // checklist/estrutura), aba própria, modo de sessão alternável com
  // efeito imediato e log (normal 04-07/09:30-12/14-17 BRT, janela de
  // teste operável agora ~1min, sempre operável só na cópia), DEMO
  // apenas em camadas, teto duro USD 4, interruptor próprio (default
  // desligada). SOL só analisa (sem Deriv, sem Binance na cópia).
  // Trocar modo/ligar dispara rodada da cópia na hora (janela de 1min
  // precisa começar já); a resposta volta imediata com o estado.
  router.get(
    "/strategy/copy-test",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      requireDb();
      res.json(await getCopyTestState(userId));
    }),
  );

  router.put(
    "/strategy/copy-test/config",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      requireDb();
      const body = parseBody(
        z.object({
          enabled: z.boolean().optional(),
          sessionMode: z
            .enum(["normal", "janela-teste", "sempre-operavel"])
            .optional(),
        }),
        req.body,
      );
      const state = await setCopyTestConfig(userId, body);
      // Efeito imediato visível: ligada, a cópia roda agora (na janela
      // de teste, dentro do ~1min recém-armado).
      let run: Awaited<ReturnType<typeof startCopyTestRun>> | null = null;
      if (state.enabled) {
        run = await startCopyTestRun(userId);
      }
      res.json({ ...state, runStarted: run?.started ?? false, runReason: run?.reason ?? null });
    }),
  );

  router.post(
    "/strategy/copy-test/run",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      requireDb();
      const body = parseBody(
        z.object({
          asset: z.enum(["BTC", "ETH", "SOL"]).optional(),
        }),
        req.body ?? {},
      );
      res.json(await startCopyTestRun(userId, body.asset));
    }),
  );


  // --- Override temporário de sessão da Bit Action ORIGINAL (18/12/2026) -
  // Janela de teste persistida/logada (default 15min, 5–30min) fora do
  // padrão do sócio (04h–07h, 09h30–12h, 14h–17h Brasília, nunca editado):
  // BTC/ETH tratam a sessão como aberta, mas execução SOMENTE na DEMO
  // DOT93175186 com teto rígido USD 4 (2×USD 2), conta real recusada mesmo
  // se selecionada, sem Binance; checklist/guards/claim/monitor idênticos.
  // Auto-restaura ao expirar (persistido+logado) ou via restore. SOL,
  // cópia de teste e Estratégia de Teste intocadas. Ativar NÃO dispara
  // rodada sozinho (paridade com o interno): rode a análise BTC/ETH
  // dentro da janela; a rodada automática de 15min também a enxerga.
  router.get(
    "/strategy/session-override",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      requireDb();
      res.json(await getOriginalSessionOverride(userId));
    }),
  );

  router.post(
    "/strategy/session-override/activate",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      requireDb();
      const body = parseBody(
        z.object({
          durationMinutes: z.number().int().min(5).max(30).optional(),
        }),
        req.body ?? {},
      );
      res.json(
        await activateOriginalSessionOverride(userId, body.durationMinutes),
      );
    }),
  );

  router.post(
    "/strategy/session-override/restore",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      requireDb();
      res.json(await restoreOriginalSessionOverride(userId));
    }),
  );

  router.put(
    "/strategy/test/enabled",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      requireDb();
      const body = parseBody(
        z.object({ enabled: z.boolean() }),
        req.body,
      );
      res.json(await setTestStrategyEnabled(userId, body.enabled));
    }),
  );

  // --- Sincronização espelho interno (Muse) -> Aura pública --------------
  // Fonte única = ambiente interno; Aura é deploy público espelho.
  // Escrita de estado só com token de serviço por usuário (escopo
  // terminal-sync); gestão do token e leitura do espelho pela sessão web.
  // Segredo de corretora nunca viaja (sync.ts rejeita chave de credencial).

  router.post(
    "/sync/token",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      requireDb();
      const body = parseBody(
        z.object({ label: z.string().max(80).optional() }),
        req.body,
      );
      const created = await createSyncToken(userId, body.label ?? "muse-internal");
      // Token em claro só nesta resposta, uma única vez (Secure Vault).
      res.status(201).json({ id: created.id, token: created.token, scope: "terminal-sync" });
    }),
  );

  router.get(
    "/sync/token",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      requireDb();
      res.json({ tokens: await listSyncTokens(userId) });
    }),
  );

  router.delete(
    "/sync/token/:id",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      requireDb();
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, "ID inválido.");
      const revoked = await revokeSyncToken(userId, id);
      if (!revoked) throw new HttpError(404, "Token não encontrado ou já revogado.");
      res.json({ ok: true });
    }),
  );

  const syncFieldSchema = z.object({
    value: z.unknown(),
    updatedAt: z.string().min(1),
  });
  const syncPutSchema = z.object({
    origin: z.string().min(1).max(60).default("muse-internal"),
    fields: z
      .object(
        Object.fromEntries(SYNC_FIELDS.map((f) => [f, syncFieldSchema.optional()])),
      )
      .strict(),
  });

  router.put(
    "/sync/state",
    wrap(async (req, res) => {
      requireDb();
      const userId = await authenticateSyncToken(req.headers.authorization);
      if (userId === null) throw new HttpError(401, "Token de sincronização inválido.");
      const body = parseBody(syncPutSchema, req.body);
      const outcomes = await applySyncFields(
        userId,
        body.origin,
        body.fields as Partial<Record<SyncField, SyncFieldInput>>,
      );
      res.json({ ok: true, outcomes });
    }),
  );

  router.get(
    "/sync/state",
    wrap(async (req, res) => {
      requireDb();
      const userId = await authenticateSyncToken(req.headers.authorization);
      if (userId === null) throw new HttpError(401, "Token de sincronização inválido.");
      res.json(await getMirrorState(userId));
    }),
  );

  // Pareamento automático: dono aprova o código do terminal interno na
  // sessão web; o interno resgata o token uma única vez no claim público
  // (rate-limit por IP, código de uso único com expiração curta).
  router.post(
    "/sync/pair/approve",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      requireDb();
      const body = parseBody(z.object({ code: z.string().min(1).max(40) }), req.body);
      const approved = await approvePairCode(userId, body.code);
      if (!approved) throw new HttpError(400, "Código de pareamento inválido.");
      res.json({ ok: true, mirrorMode: true, expiresAt: approved.expiresAt });
    }),
  );

  const pairClaimHits = new Map<string, number[]>();
  router.post(
    "/sync/pair/claim",
    wrap(async (req, res) => {
      requireDb();
      const ip = req.ip ?? "unknown";
      const now = Date.now();
      const hits = (pairClaimHits.get(ip) ?? []).filter((t) => now - t < 60_000);
      if (hits.length >= 30) throw new HttpError(429, "Muitas tentativas. Aguarde um minuto.");
      hits.push(now);
      pairClaimHits.set(ip, hits);
      const body = parseBody(z.object({ code: z.string().min(1).max(40) }), req.body);
      const token = await claimPairCode(body.code);
      if (!token) throw new HttpError(404, "Pareamento não encontrado, expirado ou já usado.");
      // Token em claro só nesta resposta, uma única vez.
      res.json({ token, scope: "terminal-sync" });
    }),
  );

  // Leitura do espelho pela UI pública (sessão web) + liga/desliga o modo
  // espelho. Default desligado: uso atual (sócio) intacto.
  router.get(
    "/sync/mirror",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      requireDb();
      res.json(await getMirrorState(userId));
    }),
  );

  router.put(
    "/sync/mirror-mode",
    wrap(async (req, res) => {
      const userId = userIdOf(req);
      requireDb();
      const body = parseBody(z.object({ enabled: z.boolean() }), req.body);
      await setMirrorMode(userId, body.enabled);
      res.json({ ok: true, mirrorMode: body.enabled });
    }),
  );

  // --- Stream SSE (logs da estratégia em tempo real) -------------------------
  router.get("/stream", (req: Request, res: Response) => {
    let userId: number;
    try {
      userId = userIdOf(req);
      requireDb();
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      res
        .status(status)
        .json({ error: err instanceof Error ? err.message : "Erro no stream." });
      return;
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    const send = (event: string, data: unknown) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    send("connected", { ok: true });

    let lastId: number | null = null;
    let lastSyncStamp: string | null = null;
    let polling = false;
    let closed = false;

    const poll = async () => {
      if (polling || closed) return;
      polling = true;
      try {
        await ensureTerminalTables();
        if (lastId === null) {
          // Começa do "agora": histórico vem de GET /strategy/logs.
          const rows = await query<{ max: string | null }>(
            `SELECT COALESCE(MAX(id), 0) AS max
               FROM terminal_strategy_logs WHERE user_id = $1`,
            [userId],
          );
          lastId = Number(rows[0]?.max ?? 0);
        } else {
          const rows = await query<{
            id: number;
            asset: string | null;
            level: string;
            message: string;
            created_at: string;
          }>(
            `SELECT id, asset, level, message, created_at
               FROM terminal_strategy_logs
              WHERE user_id = $1 AND id > $2
              ORDER BY id ASC
              LIMIT 100`,
            [userId, lastId],
          );
          for (const row of rows) {
            lastId = Math.max(lastId, row.id);
            send("log", row);
          }
        }
        // Tempo real do espelho: mudança de sync vira evento "sync".
        const stamp = await syncVersionStamp(userId);
        if (lastSyncStamp === null) {
          lastSyncStamp = stamp;
        } else if (stamp !== lastSyncStamp) {
          lastSyncStamp = stamp;
          send("sync", { stamp });
        }
      } catch {
        // Falha transitória de polling não mata o stream; tenta no próximo ciclo.
      } finally {
        polling = false;
      }
    };

    void poll();
    const pollTimer = setInterval(() => void poll(), 2_000);
    const heartbeat = setInterval(() => {
      res.write(": heartbeat\n\n");
    }, 25_000);

    req.on("close", () => {
      closed = true;
      clearInterval(pollTimer);
      clearInterval(heartbeat);
    });
  });

  return router;
}
