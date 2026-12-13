import type { CartLineSnapshot, DiscountDraft, PaymentDraft } from "./types";

export const formatBRL = (cents: number): string =>
  (cents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

/** "1.234,56" | "1234.56" | "50" -> centavos; null se inválido. */
export function parseBRLToCents(input: string): number | null {
  const raw = input.trim().replace(/[R$\s]/g, "");
  if (!raw) return null;
  const normalized = raw.includes(",") ? raw.replace(/\./g, "").replace(",", ".") : raw;
  const value = Number(normalized);
  if (!Number.isFinite(value) || value < 0) return null;
  return Math.round(value * 100);
}

export const centsToInput = (cents: number): string => (cents / 100).toFixed(2).replace(".", ",");

export const lineTotalCents = (line: CartLineSnapshot): number =>
  Math.round(line.unitPriceCents * line.quantity);

export const subtotalCents = (cart: CartLineSnapshot[]): number =>
  cart.reduce((sum, line) => sum + lineTotalCents(line), 0);

/** Desconto nunca passa do subtotal nem fica negativo. Servidor recalcula igual. */
export function discountAmountCents(subtotal: number, discount: DiscountDraft | null): number {
  if (!discount || subtotal <= 0) return 0;
  const raw = discount.kind === "percent"
    ? Math.round((subtotal * Math.min(100, Math.max(0, discount.value))) / 100)
    : Math.round(discount.value);
  return Math.min(subtotal, Math.max(0, raw));
}

export const totalCents = (cart: CartLineSnapshot[], discount: DiscountDraft | null): number =>
  subtotalCents(cart) - discountAmountCents(subtotalCents(cart), discount);

export const paidCents = (payments: PaymentDraft[]): number =>
  payments.reduce((sum, p) => sum + p.amountCents, 0);

export const remainingCents = (total: number, payments: PaymentDraft[]): number =>
  total - paidCents(payments);

/** Troco só existe em dinheiro entregue acima da linha de dinheiro. */
export const changeCents = (payments: PaymentDraft[]): number =>
  payments.reduce((sum, p) => sum + Math.max(0, (p.tenderedCents ?? p.amountCents) - p.amountCents), 0);

/**
 * Parcelas sem juros exibidas ao operador: n x valor, última absorve o resto
 * para a soma fechar exatamente no total da linha (centavos inteiros).
 */
export function installmentPlan(amountCents: number, maxInstallments: number, minInstallmentCents: number) {
  const plan: { installments: number; perInstallmentCents: number; lastCents: number }[] = [];
  for (let n = 1; n <= Math.max(1, Math.min(12, maxInstallments)); n++) {
    const per = Math.floor(amountCents / n);
    if (n > 1 && per < minInstallmentCents) break;
    plan.push({ installments: n, perInstallmentCents: per, lastCents: amountCents - per * (n - 1) });
  }
  return plan;
}

export const newDraftId = (): string =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `draft-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
