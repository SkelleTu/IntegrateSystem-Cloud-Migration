// Abertura instantânea — paridade Aura × terminal interno (20/12/2026).
//
// Peças puras/testáveis do contrato que o PR #85 deixou parcial:
// - canal Deriv autenticado persistente pré-aquecido por monitor de 1min
//   (antes só no início da rodada de análise de 15min: canal caído entre
//   rodadas = primeira abertura pagando OTP+handshake de novo);
// - health com ready/serverReady explícitos (antes só status ok|starting);
// - trade de prova pré-registrado ANTES de abrir e excluído do guarda de
//   risco (regra da auditoria prova-latencia-2026-12-19: prova nunca conta
//   como operação/loss/P&L de estratégia nem consome limites).
// OTP continua cunhado SÓ no servidor (derivGetOtp em deriv.ts, PAT nunca
// sai do servidor) e parcial só com liquidação confirmada (partialEntry.ts,
// PR #85) — este módulo não duplica nenhuma das duas coisas.

/** Cadência do monitor que pré-aquece o canal autenticado. */
export const CHANNEL_WARM_TICK_MS = 60_000;
/** Throttle por conta entre tentativas de pré-aquecimento. */
export const CHANNEL_WARM_THROTTLE_MS = 60_000;

/**
 * Decide se o monitor de 1min deve (re)preparar o canal agora.
 * Hibernando nunca prepara (não acorda nem segura a Aura); canal pronto
 * nunca reprepara; falha recente espera o throttle p/ não martelar a Deriv.
 */
export function shouldWarmChannel(args: {
  ready: boolean;
  hibernating: boolean;
  lastAttemptMs: number;
  nowMs: number;
}): boolean {
  if (args.hibernating || args.ready) return false;
  return args.nowMs - args.lastAttemptMs >= CHANNEL_WARM_THROTTLE_MS;
}

/** Campos de prontidão do /health e /ready (bootstrap e app real). */
export function healthReadyFields(appReady: boolean): {
  status: "ok" | "starting";
  ready: boolean;
  serverReady: boolean;
} {
  return {
    status: appReady ? "ok" : "starting",
    ready: appReady,
    serverReady: appReady,
  };
}

/** Rótulo único do trade de prova (latência/conectividade) na DEMO. */
export const DEMO_PROOF_STRATEGY = "Demo Proof";

/** Meta do pré-registro: gravada ANTES de qualquer ordem da prova. */
export function demoProofPreRegistrationMeta(args: {
  accountId: string;
  stakeUsd: number;
  preRegisteredAt: string;
}): Record<string, unknown> {
  return {
    demoProof: true,
    proofPreRegistered: true,
    excludeFromRiskGuard: true,
    multiplier: 100,
    accountId: args.accountId,
    stakeUsd: args.stakeUsd,
    preRegisteredAt: args.preRegisteredAt,
  };
}

/** É linha de prova? (estratégia rotulada ou meta de pré-registro) */
export function isProofRow(
  strategy: unknown,
  meta: Record<string, unknown> | null | undefined,
): boolean {
  if (strategy === DEMO_PROOF_STRATEGY) return true;
  return meta?.demoProof === true || meta?.proofPreRegistered === true;
}

/**
 * Fragmento SQL (terminal_positions) que exclui prova do guarda de risco:
 * ops/losses/P&L/pausa do dia nunca contam pré-registro nem prova fechada,
 * mesmo se um dia a prova for gravada como posição. Sem parâmetros.
 */
export const RISK_GUARD_EXCLUDE_PROOF_SQL =
  `COALESCE(strategy, '') <> '${DEMO_PROOF_STRATEGY}'` +
  ` AND COALESCE(meta->>'demoProof', '') <> 'true'` +
  ` AND COALESCE(meta->>'proofPreRegistered', '') <> 'true'` +
  ` AND COALESCE(meta->>'excludeFromRiskGuard', '') <> 'true'`;
