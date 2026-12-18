// Override temporário de sessão da Bit Action ORIGINAL (paridade Aura,
// ordem de 18/12/2026 — equivalente ao terminal interno v38).
//
// Janela de teste persistida e logada (default 15 min, 5–30 min) durante a
// qual a Bit Action original (BTC/ETH) trata a sessão como aberta fora das
// janelas padrão do sócio (04h–07h, 09h30–12h, 14h–17h Brasília — o padrão
// nunca é editado). Segurança enquanto ativo: SOMENTE conta DEMO
// DOT93175186 (a real é recusada mesmo se selecionada), teto rígido de
// stake USD 4 no total (2× USD 2), sem Binance, checklist 7/7 / stop
// ≤1,5% / RR ≥1:2 / guardas de risco / claim único / posição gerenciada /
// monitor idênticos. Expira sozinho restaurando o padrão (persistido +
// logado na primeira leitura após o fim) e pode ser restaurado na hora.
// Sola Action (SOL), Cópia de teste e Estratégia de Teste não são afetadas.
//
// Módulo puro (sem banco/corretora) para o selftest rodar sem ordem.

import type { Signal } from "./types.js";
import { isDemoAccountId } from "./testStrategy.js";
import {
  isSessionOpen,
  type AssetCode,
  type SessionState,
} from "./strategies.js";

export const ORIGINAL_OVERRIDE_NAME =
  "Override temporário de sessão da Bit Action ORIGINAL";
export const ORIGINAL_OVERRIDE_KEY_PREFIX = "bit-action-override:";
/** Única conta permitida durante o override: a DEMO do Victor. */
export const ORIGINAL_OVERRIDE_ACCOUNT_ID = "DOT93175186";
/** Teto rígido de stake durante o override: USD 4 no total (2× USD 2). */
export const ORIGINAL_OVERRIDE_STAKE_CAP_USD = 4;
export const ORIGINAL_OVERRIDE_HALF_STAKE_USD =
  ORIGINAL_OVERRIDE_STAKE_CAP_USD / 2;
export const ORIGINAL_OVERRIDE_DEFAULT_MINUTES = 15;
export const ORIGINAL_OVERRIDE_MIN_MINUTES = 5;
export const ORIGINAL_OVERRIDE_MAX_MINUTES = 30;
export const ORIGINAL_OVERRIDE_STANDARD_LABEL =
  "04h–07h, 09h30–12h, 14h–17h (Brasília)";

/** Duração válida da janela: inteiro entre 5 e 30 min (default 15). */
export function normalizeOverrideDurationMinutes(
  input: number | null | undefined,
): number {
  if (typeof input !== "number" || !Number.isFinite(input)) {
    return ORIGINAL_OVERRIDE_DEFAULT_MINUTES;
  }
  return Math.min(
    ORIGINAL_OVERRIDE_MAX_MINUTES,
    Math.max(ORIGINAL_OVERRIDE_MIN_MINUTES, Math.round(input)),
  );
}

/** Só a Bit Action (BTC/ETH) entra no override; SOL/Sola nunca. */
export function isOverrideAsset(asset: string): asset is "BTC" | "ETH" {
  return asset === "BTC" || asset === "ETH";
}

export interface OriginalOverrideState {
  active: boolean;
  startedAt: string | null;
  endsAt: string | null;
  updatedAt: string | null;
}

export const INACTIVE_OVERRIDE_STATE: OriginalOverrideState = {
  active: false,
  startedAt: null,
  endsAt: null,
  updatedAt: null,
};

/** Ativo de verdade agora (persistido ativo E dentro da janela). */
export function isOverrideActiveAt(
  state: OriginalOverrideState,
  now: Date = new Date(),
): boolean {
  if (!state.active || !state.endsAt) return false;
  const endsMs = Date.parse(state.endsAt);
  return Number.isFinite(endsMs) && endsMs > now.getTime();
}

/** Persistido ativo mas já vencido: deve auto-restaurar + logar. */
export function isOverrideExpiredAt(
  state: OriginalOverrideState,
  now: Date = new Date(),
): boolean {
  return state.active && !isOverrideActiveAt(state, now);
}

/** "20h58" em Brasília, para logs/labels sem arrastar UTC p/ a tela. */
export function brasiliaClockLabel(date: Date): string {
  const parts = new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Sao_Paulo",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const hour = parts.find((p) => p.type === "hour")?.value ?? "00";
  const minute = parts.find((p) => p.type === "minute")?.value ?? "00";
  return `${hour}h${minute}`;
}

export interface OriginalOverrideSession extends SessionState {
  /** Override ativo nesta avaliação (capturado ou fresco). */
  overrideActive: boolean;
  endsAt: string | null;
  remainingSeconds: number | null;
}

/**
 * Sessão efetiva da Bit Action original: janela padrão OU override ativo.
 * Com override ativo o label diz os termos (DEMO/teto/real recusada) e o
 * padrão intacto; sem override, delega 100% para a regra padrão.
 */
export function evaluateOriginalSession(
  state: OriginalOverrideState,
  now: Date = new Date(),
): OriginalOverrideSession {
  const standard = isSessionOpen(now);
  if (!isOverrideActiveAt(state, now)) {
    return { ...standard, overrideActive: false, endsAt: null, remainingSeconds: null };
  }
  const endsMs = Date.parse(state.endsAt as string);
  const remainingSeconds = Math.max(0, Math.round((endsMs - now.getTime()) / 1000));
  return {
    open: true,
    label:
      `override temporário ATIVO até ${brasiliaClockLabel(new Date(endsMs))} (Brasília) — ` +
      `sessão da original aberta só nesta janela de teste, SOMENTE DEMO ${ORIGINAL_OVERRIDE_ACCOUNT_ID} ` +
      `com teto USD ${ORIGINAL_OVERRIDE_STAKE_CAP_USD.toFixed(2)}, conta real recusada; ` +
      `padrão do sócio (${ORIGINAL_OVERRIDE_STANDARD_LABEL}) volta sozinho ao expirar`,
    // Tempo de gestão: o maior entre o resto do override e o resto da
    // janela padrão (se também estiver aberta).
    minutesToClose: Math.max(
      Math.ceil(remainingSeconds / 60),
      standard.open ? standard.minutesToClose : 0,
    ),
    overrideActive: true,
    endsAt: state.endsAt,
    remainingSeconds,
  };
}

/**
 * Fim de sessão p/ o monitor de uma posição aberta sob o override: o
 * maior entre fim do override, abertura + 15 min (margem de gestão quando
 * o sinal valida perto do fim da janela) e — se uma janela padrão também
 * estiver aberta — o fim real dela. O monitor fecha 5 min antes.
 */
export function originalOverrideSessionEndMs(
  endsAt: string | null,
  now: Date = new Date(),
): number {
  const candidates = [
    now.getTime() + ORIGINAL_OVERRIDE_DEFAULT_MINUTES * 60_000,
  ];
  if (endsAt) {
    const endsMs = Date.parse(endsAt);
    if (Number.isFinite(endsMs)) candidates.push(endsMs);
  }
  const standard = isSessionOpen(now);
  if (standard.open) {
    candidates.push(now.getTime() + standard.minutesToClose * 60_000);
  }
  return Math.max(...candidates);
}

/**
 * Veredito do override capturado no início da perna (BTC ou ETH): uma
 * janela que expira durante a análise não mata nem "des-teta" a rodada
 * que começou dentro dela — execução segue DEMO/teto.
 */
export interface OriginalOverrideContext {
  active: boolean;
  startedAt: string | null;
  endsAt: string | null;
  /** Fim de sessão do monitor (ms) p/ posição aberta sob o override. */
  sessionEndAtMs: number;
}

export function originalOverrideContext(
  state: OriginalOverrideState,
  now: Date = new Date(),
): OriginalOverrideContext {
  const active = isOverrideActiveAt(state, now);
  return {
    active,
    startedAt: active ? state.startedAt : null,
    endsAt: active ? state.endsAt : null,
    sessionEndAtMs: originalOverrideSessionEndMs(
      active ? state.endsAt : null,
      now,
    ),
  };
}

/** Sessão efetiva a partir do contexto capturado (expiração não fecha a perna). */
export function sessionFromOverrideContext(
  context: OriginalOverrideContext,
  now: Date = new Date(),
): OriginalOverrideSession {
  if (!context.active) {
    return { ...isSessionOpen(now), overrideActive: false, endsAt: null, remainingSeconds: null };
  }
  const standard = isSessionOpen(now);
  const endsMs = context.endsAt ? Date.parse(context.endsAt) : Number.NaN;
  const remainingSeconds = Number.isFinite(endsMs)
    ? Math.max(0, Math.round((endsMs - now.getTime()) / 1000))
    : null;
  return {
    open: true,
    label:
      `override temporário ATIVO até ${context.endsAt ? brasiliaClockLabel(new Date(context.endsAt)) : "—"} (Brasília) — ` +
      `sessão da original aberta só nesta janela de teste, SOMENTE DEMO ${ORIGINAL_OVERRIDE_ACCOUNT_ID} ` +
      `com teto USD ${ORIGINAL_OVERRIDE_STAKE_CAP_USD.toFixed(2)}, conta real recusada; ` +
      `padrão do sócio (${ORIGINAL_OVERRIDE_STANDARD_LABEL}) volta sozinho ao expirar`,
    minutesToClose: Math.max(
      remainingSeconds === null ? ORIGINAL_OVERRIDE_DEFAULT_MINUTES : Math.ceil(remainingSeconds / 60),
      standard.open ? standard.minutesToClose : 0,
    ),
    overrideActive: true,
    endsAt: context.endsAt,
    remainingSeconds,
  };
}

export interface OriginalOverrideView {
  active: boolean;
  /** Sessão efetiva da original: janela padrão OU override. */
  sessionOpen: boolean;
  normalSessionOpen: boolean;
  sessionLabel: string;
  startedAt: string | null;
  endsAt: string | null;
  remainingSeconds: number | null;
  accountId: string;
  stakeCapTotal: number;
  standardWindows: string;
  updatedAt: string | null;
}

/** Visão pública do estado (get/activate/restore/health/painel). */
export function originalOverrideView(
  state: OriginalOverrideState,
  now: Date = new Date(),
): OriginalOverrideView {
  const session = evaluateOriginalSession(state, now);
  const normal = isSessionOpen(now);
  const sessionLabel = session.overrideActive
    ? session.label
    : normal.open
      ? `padrão do sócio — dentro da janela de Brasília (agora ${brasiliaClockLabel(now)}; ${ORIGINAL_OVERRIDE_STANDARD_LABEL})`
      : `padrão do sócio — fora das janelas de Brasília (agora ${brasiliaClockLabel(now)}; ${ORIGINAL_OVERRIDE_STANDARD_LABEL})`;
  return {
    active: session.overrideActive,
    sessionOpen: session.open,
    normalSessionOpen: normal.open,
    sessionLabel,
    startedAt: session.overrideActive ? state.startedAt : null,
    endsAt: session.overrideActive ? state.endsAt : null,
    remainingSeconds: session.remainingSeconds,
    accountId: ORIGINAL_OVERRIDE_ACCOUNT_ID,
    stakeCapTotal: ORIGINAL_OVERRIDE_STAKE_CAP_USD,
    standardWindows: ORIGINAL_OVERRIDE_STANDARD_LABEL,
    updatedAt: state.updatedAt,
  };
}

/** Teto rígido: qualquer stake pedido vira no máximo o cap (nunca <= 0). */
export function clampOverrideStake(
  requested: number | null | undefined,
): number {
  if (
    typeof requested !== "number" ||
    !Number.isFinite(requested) ||
    requested <= 0
  ) {
    return ORIGINAL_OVERRIDE_STAKE_CAP_USD;
  }
  return Math.min(requested, ORIGINAL_OVERRIDE_STAKE_CAP_USD);
}

export function isOriginalOverrideKey(
  signalKey: string | null | undefined,
): boolean {
  return (
    typeof signalKey === "string" &&
    signalKey.startsWith(ORIGINAL_OVERRIDE_KEY_PREFIX)
  );
}

/**
 * signalKey da posição sob override: prefixo próprio (claim distinto do
 * mesmo setup no padrão) + fim de sessão do monitor embutido (a tabela de
 * posições não tem coluna p/ isso; o monitor lê daqui).
 */
export function originalOverrideSignalKey(
  originalKey: string,
  sessionEndAtMs: number,
): string {
  if (isOriginalOverrideKey(originalKey)) return originalKey;
  return `${ORIGINAL_OVERRIDE_KEY_PREFIX}${Math.round(sessionEndAtMs)}:${originalKey}`;
}

/** Fim de sessão do monitor embutido na signalKey (null se não houver). */
export function originalOverrideSessionEndFromKey(
  signalKey: string | null | undefined,
): number | null {
  if (!isOriginalOverrideKey(signalKey)) return null;
  const raw = (signalKey as string)
    .slice(ORIGINAL_OVERRIDE_KEY_PREFIX.length)
    .split(":")[0];
  const ms = Number(raw);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

export function isOriginalOverridePosition(pos: {
  signalKey?: string | null;
}): boolean {
  return isOriginalOverrideKey(pos.signalKey);
}

/**
 * Guardas determinísticas finais sob o override, reconferidas antes da
 * ordem (defesa em profundidade além do checklist 7/7): só BTC/ETH, conta
 * EXATAMENTE a DEMO DOT93175186, direção coerente, stop ≤1,5%, RR ≥1:2.
 * Lista vazia = pode executar.
 */
export function originalOverrideGuardReasons(
  signal: Signal,
  accountId: string | null | undefined,
): string[] {
  const reasons: string[] = [];
  if (!isOverrideAsset(signal.asset as AssetCode)) {
    reasons.push(
      `${ORIGINAL_OVERRIDE_NAME} não executa ${signal.asset}: só Bit Action BTC/ETH na DEMO da Deriv; Sola Action segue no padrão, sem Binance sob o override.`,
    );
  }
  if (accountId !== ORIGINAL_OVERRIDE_ACCOUNT_ID || !isDemoAccountId(accountId)) {
    reasons.push(
      `${ORIGINAL_OVERRIDE_NAME} recusado fora da conta DEMO ${ORIGINAL_OVERRIDE_ACCOUNT_ID}: conta alvo ${accountId ?? "não resolvida"}. A conta real nunca é tocada durante o override.`,
    );
  }
  const directionOk =
    (signal.direction === "buy" &&
      signal.stop < signal.entry &&
      signal.tp1 > signal.entry &&
      signal.tp2 > signal.entry) ||
    (signal.direction === "sell" &&
      signal.stop > signal.entry &&
      signal.tp1 < signal.entry &&
      signal.tp2 < signal.entry);
  if (!directionOk) {
    reasons.push("Sinal sob override descartado: stop/alvos incoerentes com a direção.");
  }
  const stopPct =
    signal.entry > 0 ? Math.abs(signal.entry - signal.stop) / signal.entry : 1;
  if (stopPct > 0.015) {
    reasons.push(
      `Sinal sob override descartado: stop de ${(stopPct * 100).toFixed(2)}% ultrapassa o máximo de 1,5% do preço.`,
    );
  }
  if (!(signal.rr >= 2)) {
    reasons.push(
      `Sinal sob override descartado: RR ponderado ${signal.rr.toFixed(2)} abaixo do mínimo 1:2.`,
    );
  }
  return reasons;
}
