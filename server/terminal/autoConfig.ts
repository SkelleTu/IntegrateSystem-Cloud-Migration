/**
 * Autoconfiguração recomendada da modalidade automatizada (regra do Victor,
 * 13/12/2026): todas as configurações gerais capturam sozinhas a banca atual
 * da conta conectada/selecionada do usuário e se configuram de modo
 * recomendado, milimetricamente baseado nela — sem ajuste manual.
 *
 * Fórmulas (percentuais sobre a banca atual):
 * - capital da estratégia = saldo atual da conta selecionada;
 * - risco por operação = 1% (padrão seguro dentro da faixa 1–2% da
 *   estratégia; ajuste manual explícito continua valendo, com clamp 1–2%);
 * - valor em risco por operação = capital × risco%;
 * - stake: na Deriv (multiplicador dimensionado para o stop consumir o
 *   stake) stake = valor em risco; na Binance (spot, perda no stop =
 *   stake × distância do stop) stake = valor em risco ÷ distância do stop,
 *   limitada ao capital disponível;
 * - limite de perda diária = 3% da banca (= 3 losses de 1%, alinhado à
 *   guarda de parar o dia após 3 losses);
 * - metas recomendadas: diária 2%, semanal 5%, mensal 15% da banca.
 *
 * Banca zerada/indisponível ⇒ status "aguardando-banca", nenhum valor é
 * inventado e o motor não dimensiona posição. Guardas da estratégia
 * (sessões, checklist, stop ≤ 1,5%, RR ≥ 1:2, limites de losses/operações)
 * não são afrouxadas por este módulo.
 */

export const RECOMMENDED_RISK_PCT = 1;
export const MIN_RISK_PCT = 1;
export const MAX_RISK_PCT = 2;
export const DAILY_LOSS_LIMIT_PCT = 3;
export const GOAL_PCTS = { daily: 2, weekly: 5, monthly: 15 } as const;

export type AutoConfigStatus = "ok" | "aguardando-banca";
export type ConfigSource = "automatico" | "manual";

export interface RecommendedConfig {
  status: AutoConfigStatus;
  /** Banca atual capturada da conta selecionada (null = aguardando banca). */
  bankroll: number | null;
  /** Capital efetivo da estratégia (= banca, no modo automático). */
  capital: number | null;
  riskPct: number;
  /** Valor em risco por operação (capital × risco%). */
  riskAmount: number | null;
  /** Stake base (Deriv / referência geral) = valor em risco. */
  stake: number | null;
  dailyLossLimit: number | null;
  dailyLossLimitPct: number;
  goals: { daily: number | null; weekly: number | null; monthly: number | null };
  goalPcts: typeof GOAL_PCTS;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Clamp duro do risco na faixa da estratégia: 1–2% (aceita fração 0.01). */
export function clampRiskPct(raw: number | null | undefined): number {
  if (raw == null || !Number.isFinite(raw) || raw <= 0) return RECOMMENDED_RISK_PCT;
  const pct = raw <= 0.02 ? raw * 100 : raw;
  return Math.min(MAX_RISK_PCT, Math.max(MIN_RISK_PCT, pct));
}

/**
 * Configuração recomendada a partir da banca atual.
 * `manualRiskPct` só entra quando o usuário ajustou o risco explicitamente;
 * mesmo assim passa pelo clamp 1–2%.
 */
export function recommendedFromBankroll(
  bankroll: number | null | undefined,
  manualRiskPct?: number | null,
): RecommendedConfig {
  const riskPct = clampRiskPct(manualRiskPct ?? RECOMMENDED_RISK_PCT);
  if (bankroll == null || !Number.isFinite(bankroll) || bankroll <= 0) {
    return {
      status: "aguardando-banca",
      bankroll: null,
      capital: null,
      riskPct,
      riskAmount: null,
      stake: null,
      dailyLossLimit: null,
      dailyLossLimitPct: DAILY_LOSS_LIMIT_PCT,
      goals: { daily: null, weekly: null, monthly: null },
      goalPcts: GOAL_PCTS,
    };
  }
  const capital = round2(bankroll);
  const riskAmount = round2(capital * (riskPct / 100));
  return {
    status: "ok",
    bankroll: capital,
    capital,
    riskPct,
    riskAmount,
    stake: riskAmount,
    dailyLossLimit: round2(capital * (DAILY_LOSS_LIMIT_PCT / 100)),
    dailyLossLimitPct: DAILY_LOSS_LIMIT_PCT,
    goals: {
      daily: round2(capital * (GOAL_PCTS.daily / 100)),
      weekly: round2(capital * (GOAL_PCTS.weekly / 100)),
      monthly: round2(capital * (GOAL_PCTS.monthly / 100)),
    },
    goalPcts: GOAL_PCTS,
  };
}

export interface StakeSizing {
  stake: number;
  riskAmount: number;
  stopDistancePct: number;
}

/**
 * Stake milimétrica a partir do risco e do stop do sinal.
 * - Deriv: o multiplicador é dimensionado para o stop consumir o stake,
 *   então stake = valor em risco.
 * - Binance spot: a perda no stop é stake × distância do stop, então
 *   stake = valor em risco ÷ distância do stop, limitada ao capital.
 * Retorna null quando não dá para dimensionar (sem capital/stop válido).
 */
export function stakeForSignal(input: {
  capital: number | null | undefined;
  riskPct: number;
  entry: number;
  stop: number;
  broker: "deriv" | "binance";
}): StakeSizing | null {
  const { capital, entry, stop, broker } = input;
  if (capital == null || !Number.isFinite(capital) || capital <= 0) return null;
  if (!Number.isFinite(entry) || entry <= 0 || !Number.isFinite(stop) || stop <= 0) return null;
  const stopDistancePct = Math.abs(entry - stop) / entry;
  if (stopDistancePct <= 0) return null;
  const riskPct = clampRiskPct(input.riskPct);
  const riskAmount = round2(capital * (riskPct / 100));
  const rawStake = broker === "deriv" ? riskAmount : riskAmount / stopDistancePct;
  const stake = round2(Math.min(rawStake, capital));
  if (stake <= 0) return null;
  return { stake, riskAmount, stopDistancePct };
}

export interface BankrollInfo {
  balance: number;
  broker: "deriv" | "binance";
  accountId: string | null;
  currency: string;
}

export interface DerivAccountLike {
  id: string;
  balance: number;
  currency: string;
}

/**
 * Banca da conta Deriv SELECIONADA (fonte única settings/metas/risco):
 * saldo > 0 da conta selecionada; conta selecionada zerada/ausente ou
 * lista vazia => null (aguardando banca), mesmo que outra conta tenha
 * saldo — nunca trocar a banca por outra conta sem o usuário selecionar.
 * Sem selectedAccountId, vale a primeira conta (compatibilidade).
 */
export function selectDerivBankroll(
  accounts: DerivAccountLike[],
  selectedAccountId: string | null | undefined,
): BankrollInfo | null {
  const selected =
    accounts.find((a) => a.id === selectedAccountId) ?? accounts[0];
  if (!selected || !Number.isFinite(selected.balance) || selected.balance <= 0) {
    return null;
  }
  return {
    balance: selected.balance,
    broker: "deriv",
    accountId: selected.id,
    currency: selected.currency,
  };
}
