// Ordem das ações do monitor de posições (paridade com o terminal interno).
//
// Bug corrigido em 17/12/2026: o fechamento forçado de fim de sessão (e o
// TP2) disparava ANTES das transições do mesmo ciclo — parcial de 50% no
// TP1, break-even após 1:1 e trailing atrás dos swings 5M — e o ciclo
// retornava sem aplicá-las. Se o fechamento forçado falhasse na corretora,
// a posição seguia sem break-even/trailing (stop original) nos ciclos
// seguintes; e a parcial do TP1 nunca era registrada quando o preço já
// estava no TP1 ao encerrar a sessão.
//
// Ordem correta num mesmo ciclo:
//   1. stop atingido fecha tudo (proteção máxima, nada antes dele);
//   2. parcial 50% no TP1 (+ break-even embutido) OU break-even 1:1 +
//      trailing, nessa ordem;
//   3. só então o fechamento forçado (TP2 ou fim de sessão) fecha o
//      restante — no mesmo ciclo, sem esperar o próximo tick.
// Não existe fechamento por notícia neste engine (calendário não
// integrado); se um dia existir, entra como "forced-close", depois das
// transições, igual ao fim de sessão.

export type MonitorAction =
  | "close-stop"
  | "partial-tp1"
  | "breakeven"
  | "trailing"
  | "forced-close";

export interface MonitorOrderInput {
  stopHit: boolean;
  tp1Hit: boolean;
  tp2Hit: boolean;
  sessionEnding: boolean;
  partialDone: boolean;
  breakevenDone: boolean;
  /** Movimento a favor desde a entrada (positivo = a favor). */
  moved: number;
  /** Distância entrada→stop vigente no início do ciclo. */
  riskDistance: number;
  /**
   * Fechamento por tempo da Estratégia de Teste (4min, paridade
   * 17/12/2026): força o fechamento igual ao fim de sessão, depois das
   * transições. A prova roda fora de sessão de propósito — para ela
   * sessionEnding vem false e só este relógio fecha por tempo.
   */
  timeClose?: boolean;
}

export function planMonitorActions(input: MonitorOrderInput): MonitorAction[] {
  if (input.stopHit) return ["close-stop"];

  const actions: MonitorAction[] = [];
  if (input.tp1Hit && !input.partialDone) {
    // Parcial do TP1 já move o stop para break-even; trailing só no
    // próximo ciclo (comportamento anterior preservado fora do forçado).
    actions.push("partial-tp1");
  } else {
    const breakevenNow =
      !input.breakevenDone && input.riskDistance > 0 && input.moved >= input.riskDistance;
    if (breakevenNow) actions.push("breakeven");
    if (input.breakevenDone || breakevenNow) actions.push("trailing");
  }

  if (input.tp2Hit || input.sessionEnding || input.timeClose) actions.push("forced-close");
  return actions;
}
