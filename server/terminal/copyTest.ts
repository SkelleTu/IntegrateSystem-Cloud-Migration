// Cópia de teste — sessões alternáveis (paridade Aura, ordem de 18/12/2026).
//
// Cópia fiel das estratégias do sócio (Bit Action BTC/ETH, Sola Action SOL):
// a MESMA análise (analyzeTimeframes: viés HTF, zonas, confirmação, volume,
// checklist 7/7, stop <= 1,5%, RR >= 1:2), a MESMA estrutura de execução
// (guardas de risco -> claim idempotente -> 2 contratos divididos -> posição
// gerenciada -> monitor parcial/break-even/trailing) e as MESMAS guardas de
// risco do dia. As originais NÃO são alteradas nem substituídas.
//
// O que muda, e só na cópia:
// - Modo de sessão alternável na UI, com efeito imediato e log:
//   * "normal": sessões de Brasília 04h–07h, 09h30–12h, 14h–17h (igual à
//     original);
//   * "janela-teste": janela de teste operável AGORA por ~1 minuto
//     (rearmável ao selecionar de novo), para provar a estrutura fora de
//     sessão sem esperar a próxima janela;
//   * "sempre-operavel": sessão da cópia sempre aberta (só a cópia; a
//     original segue nas sessões normais).
// - DEMO apenas, em várias camadas: conta demo da credencial (tipo demo +
//   prefixo demo), sem fallback Binance, reconferência na execução e no
//   fechamento pelo monitor. A conta real nunca é tocada pela cópia.
// - Stake minúsculo com teto duro em código (USD 4 no total, 2 contratos de
//   USD 2), nunca % da banca nem autoconfiguração.
// - Interruptor próprio de desativar: desligada, nenhuma nova análise/
//   execução da cópia dispara (posição já aberta segue gerenciada).
// - SOL é honesto: a Sola Action existe na análise, mas SOL não existe na
//   Deriv e a cópia não usa Binance (para nunca tocar conta real) — SOL na
//   cópia é só análise/veredito, sem execução.
//
// Módulo puro (sem banco/corretora) para o selftest rodar sem ordem.

import type { Signal } from "./types.js";
import { isDemoAccountId } from "./testStrategy.js";
import {
  derivSymbol,
  isSessionOpen,
  strategyForAsset,
  type AssetCode,
  type SessionState,
} from "./strategies.js";

export const COPY_TEST_NAME = "Cópia de teste — sessões alternáveis";
export const COPY_TEST_KEY_PREFIX = "copia-teste-sessoes:";
/** Teto duro de stake da cópia: USD 4 no total (2 contratos de USD 2). */
export const COPY_TEST_STAKE_CAP_USD = 4;
export const COPY_TEST_HALF_STAKE_USD = COPY_TEST_STAKE_CAP_USD / 2;
/** Janela de teste operável agora: ~1 minuto a partir da seleção. */
export const COPY_TEST_WINDOW_MS = 60_000;

export type CopySessionMode = "normal" | "janela-teste" | "sempre-operavel";

export const COPY_SESSION_MODES: CopySessionMode[] = [
  "normal",
  "janela-teste",
  "sempre-operavel",
];

export function isCopySessionMode(value: unknown): value is CopySessionMode {
  return (
    value === "normal" || value === "janela-teste" || value === "sempre-operavel"
  );
}

export function copySessionModeLabel(mode: CopySessionMode): string {
  if (mode === "janela-teste") return "janela de teste operável agora (~1 min)";
  if (mode === "sempre-operavel") return "sempre operável (só a cópia, DEMO)";
  return "sessões normais de Brasília (04h–07h, 09h30–12h, 14h–17h)";
}

/** Nome da estratégia gravado na posição/análise da cópia (por ativo). */
export function copyStrategyName(asset: string): string {
  return `${COPY_TEST_NAME} (${strategyForAsset(asset)} ${asset.toUpperCase()})`;
}

export function isCopyTestKey(signalKey: string | null | undefined): boolean {
  return typeof signalKey === "string" && signalKey.startsWith(COPY_TEST_KEY_PREFIX);
}

export function isCopyTestPosition(pos: {
  strategy?: string | null;
  signalKey?: string | null;
}): boolean {
  return (
    (typeof pos.strategy === "string" && pos.strategy.startsWith(COPY_TEST_NAME)) ||
    isCopyTestKey(pos.signalKey)
  );
}

/**
 * Modo de sessão em que a posição da cópia abriu (embutido na signalKey).
 * O monitor usa isto: posição aberta em "normal" fecha 5min antes do fim
 * da sessão como a original; em janela-teste/sempre-operável o fim da
 * janela NÃO força fechamento (quem fecha é stop/TP1/TP2/trailing).
 */
export function copyModeFromKey(
  signalKey: string | null | undefined,
): CopySessionMode | null {
  if (!isCopyTestKey(signalKey)) return null;
  const mode = (signalKey as string).slice(COPY_TEST_KEY_PREFIX.length).split(":")[0];
  return isCopySessionMode(mode) ? mode : null;
}

/** signalKey da cópia: distinta da original (claims independentes). */
export function copySignalKey(originalKey: string, mode: CopySessionMode): string {
  return `${COPY_TEST_KEY_PREFIX}${mode}:${originalKey}`;
}

/** Teto duro: qualquer stake pedido vira no máximo o cap (e nunca <= 0). */
export function clampCopyStake(requested: number | null | undefined): number {
  if (typeof requested !== "number" || !Number.isFinite(requested) || requested <= 0) {
    return COPY_TEST_STAKE_CAP_USD;
  }
  return Math.min(requested, COPY_TEST_STAKE_CAP_USD);
}

export interface CopySessionState extends SessionState {
  mode: CopySessionMode;
  /** Fim da janela de teste (ISO) quando o modo é janela-teste. */
  windowEndsAt: string | null;
  /** Segundos restantes da janela de teste (0 fora dela). */
  windowSecondsRemaining: number;
}

/**
 * Sessão da CÓPIA conforme o modo alternável. "normal" delega para a mesma
 * regra das originais; os outros modos só valem para a cópia rotulada.
 */
export function evaluateCopySession(input: {
  mode: CopySessionMode;
  windowEndsAtMs?: number | null;
  now?: Date;
}): CopySessionState {
  const now = input.now ?? new Date();
  if (input.mode === "sempre-operavel") {
    return {
      open: true,
      label: "sempre operável — só a cópia de teste na DEMO (original segue nas sessões normais)",
      minutesToClose: 24 * 60,
      mode: input.mode,
      windowEndsAt: null,
      windowSecondsRemaining: 0,
    };
  }
  if (input.mode === "janela-teste") {
    const endsAtMs =
      typeof input.windowEndsAtMs === "number" && Number.isFinite(input.windowEndsAtMs)
        ? input.windowEndsAtMs
        : null;
    const remainingMs = endsAtMs === null ? 0 : endsAtMs - now.getTime();
    const open = remainingMs > 0;
    return {
      open,
      label: open
        ? `janela de teste operável agora (fecha em ${Math.ceil(remainingMs / 1000)}s, só a cópia na DEMO)`
        : "janela de teste encerrada — selecione de novo para rearmar ~1 min",
      minutesToClose: open ? Math.max(1, Math.ceil(remainingMs / 60_000)) : 0,
      mode: input.mode,
      windowEndsAt: endsAtMs === null ? null : new Date(endsAtMs).toISOString(),
      windowSecondsRemaining: open ? Math.ceil(remainingMs / 1000) : 0,
    };
  }
  const normal = isSessionOpen(now);
  return {
    ...normal,
    mode: "normal",
    windowEndsAt: null,
    windowSecondsRemaining: 0,
  };
}

export interface CopyAssetTradability {
  asset: AssetCode;
  strategy: string;
  /** true = pode executar na DEMO da Deriv; false = só análise. */
  tradable: boolean;
  symbol: string | null;
  reason: string;
}

/** Honestidade por ativo: BTC/ETH executam na DEMO; SOL só analisa. */
export function copyAssetTradability(asset: AssetCode): CopyAssetTradability {
  const symbol = derivSymbol(asset);
  if (symbol) {
    return {
      asset,
      strategy: copyStrategyName(asset),
      tradable: true,
      symbol,
      reason: `${asset} executa na conta DEMO da Deriv (${symbol}), stake com teto de USD ${COPY_TEST_STAKE_CAP_USD.toFixed(2)} no total.`,
    };
  }
  return {
    asset,
    strategy: copyStrategyName(asset),
    tradable: false,
    symbol: null,
    reason:
      `${asset} (Sola Action) não existe na Deriv e a cópia não usa Binance ` +
      "(para nunca tocar conta real) — na cópia é só análise e veredito, sem execução.",
  };
}

/**
 * Guardas determinísticas finais da cópia, reconferidas antes da ordem
 * (defesa em profundidade além do checklist 7/7 da análise idêntica):
 * coerência de direção, stop <= 1,5%, RR >= 1:2, ativo executável na DEMO
 * e conta alvo demo. Lista vazia = pode executar.
 */
export function copyGuardReasons(
  signal: Signal,
  accountId: string | null | undefined,
): string[] {
  const reasons: string[] = [];
  const asset = signal.asset;
  if (!copyAssetTradability(asset).tradable) {
    reasons.push(copyAssetTradability(asset).reason);
  }
  if (!isDemoAccountId(accountId)) {
    reasons.push(
      `${COPY_TEST_NAME} recusada fora da conta DEMO: conta alvo ${accountId ?? "não resolvida"} não é demo. A conta real nunca é tocada pela cópia.`,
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
    reasons.push("Sinal da cópia descartado: stop/alvos incoerentes com a direção.");
  }
  const stopPct =
    signal.entry > 0 ? Math.abs(signal.entry - signal.stop) / signal.entry : 1;
  if (stopPct > 0.015) {
    reasons.push(
      `Sinal da cópia descartado: stop de ${(stopPct * 100).toFixed(2)}% ultrapassa o máximo de 1,5% do preço.`,
    );
  }
  if (!(signal.rr >= 2)) {
    reasons.push(
      `Sinal da cópia descartado: RR ponderado ${signal.rr.toFixed(2)} abaixo do mínimo 1:2.`,
    );
  }
  return reasons;
}
