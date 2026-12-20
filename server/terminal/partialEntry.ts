// Parcial confirmada + alvos recalculados do entrySpot real (19/12/2026).
//
// Furo provado na posição #7 da cópia de teste: o monitor marcou
// partial_done às 10:06 só porque o preço teórico tocou o alvo 1, mas a
// Deriv só liquidou o contrato A às 10:54 (+USD 2,67). O TP embutido era
// um VALOR (USD) calculado da entrada teórica (47120,9); com o fill real
// em entrySpot 47181,279 o spot exigido pelo TP ficou ~47335, acima do
// alvo 1 (47274,7) — parcial "realizada" no papel, contrato ainda aberto.
//
// Regras deste módulo (puro, testável sem corretora):
// 1. Parcial só conta com liquidação CONFIRMADA: transação de venda do
//    contrato no statement, contrato fechado/vendido no detalhe
//    (is_sold/status) ou resposta de venda com sold_for/balance_after.
//    Preço tocando o alvo, sozinho, NUNCA confirma.
// 2. Alvo 1/alvo 2/stop são PREÇOS absolutos do sinal (zonas); o que se
//    recalcula após o fill é o VALOR do limit_order (take_profit/
//    stop_loss em USD) a partir do entrySpot real, para a corretora
//    liquidar NAQUELE preço. Break-even = entrySpot; 1R = |entrySpot-stop|.
// 3. Calibração comissão/spread: medido ao vivo na demo em 19/12/2026
//    (stake USD 1 x100, TP USD 0,18): o spot exigido pelo TP implica
//    valor bruto ~USD 0,213, não 0,18 — a Deriv embute comissão/spread
//    (~USD 0,033 nesse stake). O offset é derivado do próprio
//    limit_order retornado (value + order_amount + entrySpot) e aplicado
//    invertido: TP_amount = bruto_alvo - offset; SL_amount = bruto_stop
//    + offset. Sem limit_order legível, offset = comissão do contrato.

export interface LimitOrderLeg {
  /** Preço-spot em que a corretora liquida (limit_order.*.value). */
  value: number | null;
  /** Valor em USD do limit_order (order_amount, sinalizado). */
  orderAmount: number | null;
}

export interface ContractEvidence {
  /** Transação de venda deste contrato no statement da corretora. */
  statementSellAmount?: number | null;
  statementBalanceAfter?: number | null;
  /** Detalhe do contrato (proposal_open_contract). */
  isSold?: number | boolean | null;
  status?: string | null;
  sellPrice?: number | null;
  /** Resposta direta de uma venda executada agora. */
  soldFor?: number | null;
  balanceAfter?: number | null;
}

/** Liquidação confirmada? Preço/alvo NÃO entram aqui de propósito. */
export function partialLiquidationConfirmed(ev: ContractEvidence): boolean {
  if (ev.statementSellAmount != null && Number.isFinite(ev.statementSellAmount)) return true;
  if (ev.isSold === 1 || ev.isSold === true) return true;
  const status = (ev.status ?? "").toLowerCase();
  if (status === "sold" || status === "closed" || status === "expired") {
    // status fechado só confirma junto de preço de venda ou statement;
    // "expired" sem sell_price pode ser vencimento sem liquidação da parcial.
    if (ev.sellPrice != null && Number.isFinite(ev.sellPrice)) return true;
    if (status === "sold") return true;
  }
  if (ev.soldFor != null && Number.isFinite(ev.soldFor)) return true;
  return false;
}

const round2 = (v: number): number => Math.round(v * 100) / 100;

/**
 * Offset comissão/spread em USD derivado do limit_order atual do contrato.
 * TP: spot_exigido implica bruto = stake*mult*|value-entry|/entry;
 * offset = bruto - order_amount. SL: offset = |order_amount| - bruto.
 * Média das pernas legíveis; null se nenhuma legível.
 */
export function limitOrderOffsetUsd(args: {
  stake: number;
  multiplier: number;
  entrySpot: number;
  takeProfit?: LimitOrderLeg | null;
  stopLoss?: LimitOrderLeg | null;
}): number | null {
  const { stake, multiplier, entrySpot } = args;
  if (!(stake > 0) || !(multiplier > 0) || !(entrySpot > 0)) return null;
  const offsets: number[] = [];
  const tp = args.takeProfit;
  if (tp?.value != null && tp.orderAmount != null && tp.value > 0) {
    const gross = stake * multiplier * (Math.abs(tp.value - entrySpot) / entrySpot);
    offsets.push(gross - Math.abs(tp.orderAmount));
  }
  const sl = args.stopLoss;
  if (sl?.value != null && sl.orderAmount != null && sl.value > 0) {
    const gross = stake * multiplier * (Math.abs(sl.value - entrySpot) / entrySpot);
    offsets.push(Math.abs(sl.orderAmount) - gross);
  }
  const sane = offsets.filter((o) => Number.isFinite(o) && o >= -0.01 && o <= stake);
  if (sane.length === 0) return null;
  return Math.max(0, sane.reduce((a, b) => a + b, 0) / sane.length);
}

export interface RecalculatedLimitOrder {
  takeProfitAmount: number;
  stopLossAmount: number;
  /** Spot que o TP passa a exigir (deve ≈ preço-alvo). */
  impliedTakeProfitSpot: number;
  impliedStopSpot: number;
  offsetUsd: number;
  breakEvenPrice: number;
  riskDistance: number;
}

/**
 * Recalcula os valores do limit_order a partir do entrySpot real para
 * liquidar nos preços absolutos do sinal (alvo/stop), já descontando o
 * offset comissão/spread. Valores mínimos USD 0,01 (piso da corretora);
 * stop nunca acima de 99% do stake da metade.
 */
export function recalculateLimitOrderFromEntrySpot(args: {
  direction: "buy" | "sell" | "compra" | "venda";
  stake: number;
  multiplier: number;
  entrySpot: number;
  targetPrice: number;
  stopPrice: number;
  offsetUsd?: number | null;
}): RecalculatedLimitOrder {
  const compra = args.direction === "buy" || args.direction === "compra";
  const dir = compra ? 1 : -1;
  const { stake, multiplier, entrySpot } = args;
  const offset = Math.max(0, args.offsetUsd ?? 0);
  const grossTp = stake * multiplier * ((dir * (args.targetPrice - entrySpot)) / entrySpot);
  const grossSl = stake * multiplier * ((dir * (entrySpot - args.stopPrice)) / entrySpot);
  const takeProfitAmount = Math.max(0.01, round2(grossTp - offset));
  const stopLossAmount = Math.min(
    round2(stake * 0.99),
    Math.max(0.01, round2(grossSl + offset)),
  );
  const impliedTakeProfitSpot =
    entrySpot * (1 + dir * ((takeProfitAmount + offset) / (stake * multiplier)));
  const impliedStopSpot =
    entrySpot * (1 - dir * ((stopLossAmount - offset) / (stake * multiplier)));
  return {
    takeProfitAmount,
    stopLossAmount,
    impliedTakeProfitSpot,
    impliedStopSpot,
    offsetUsd: offset,
    breakEvenPrice: entrySpot,
    riskDistance: Math.abs(entrySpot - args.stopPrice),
  };
}
