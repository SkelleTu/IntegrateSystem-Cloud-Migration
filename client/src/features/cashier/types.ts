// Tipos do Caixa Completo. Convenção do repo (shared/schema.ts): dinheiro
// SEMPRE em centavos inteiros (price, openingAmount, totalAmount, payments.amount).
// Quantidade: unidade = inteiro; kg = decimal (ex.: 0.350). Nunca float p/ dinheiro.

export type PaymentMethod = "cash" | "card" | "pix" | "credit_internal";
export type CardKind = "credit" | "debit";

export interface CartLineSnapshot {
  /** id do item como hoje no carrinho (menu_items.id, inventory+10000, produto+lote) */
  itemId: number;
  name: string;
  unitPriceCents: number;
  quantity: number;
  unitType: "unit" | "kg";
  barcode?: string | null;
  sku?: string | null;
  imageUrl?: string | null;
  rotation?: number;
  imageScale?: number;
  // campos de exibição do catálogo combinado, p/ restaurar igual após login
  unit?: string | null;
  codigoBalanca?: string | null;
  priceUnit?: string | null;
  packagePrice?: number | null;
  emLiquidacao?: boolean;
}

export interface DiscountDraft {
  kind: "percent" | "fixed";
  /** percent: 0–100 (ex.: 10 = 10%); fixed: centavos */
  value: number;
  reason: string;
}

export interface PaymentDraft {
  id: string; // uuid local da linha (estável p/ idempotência/remoção)
  method: PaymentMethod;
  amountCents: number;
  // cartão (NUNCA número do cartão/CVV — só metadados da maquininha)
  cardKind?: CardKind;
  installments?: number; // 1 = à vista
  brand?: string;
  authCode?: string;
  // pix
  pixTxid?: string;
  pixStatus?: "pending" | "paid" | "expired" | "cancelled";
  // dinheiro: valor entregue (>= amountCents); troco = tendered - amount
  tenderedCents?: number;
  // crédito interno
  creditCustomerId?: number;
  creditCustomerName?: string;
}

export interface CustomerDraft { name: string; taxId: string; email: string }

export interface CashierSettings {
  viewMode: "cards" | "list";
  maxDiscountPercent: number;      // teto p/ operador; acima exige admin/owner (servidor decide)
  requireDiscountReason: boolean;
  requireDrawerReason: boolean;    // sangria/suprimento/abertura manual de gaveta
  maxInstallments: number;         // 1–12
  minInstallmentCents: number;     // parcela mínima (ex.: 500 = R$ 5,00)
  printReceiptOnSale: boolean;
  openDrawerOnCashSale: boolean;
  closeToleranceCents: number;     // hoje fixo em 300 no CashierClose
  confirmBeforeClearCart: boolean;
}

export const DEFAULT_CASHIER_SETTINGS: CashierSettings = {
  viewMode: "cards",
  maxDiscountPercent: 5, // igual ao operatorMaxBps padrão do backend (500 bps)
  requireDiscountReason: true,
  requireDrawerReason: true,
  maxInstallments: 12,
  minInstallmentCents: 500,
  printReceiptOnSale: true,
  openDrawerOnCashSale: true,
  closeToleranceCents: 300,
  confirmBeforeClearCart: true,
};

export interface CashierDraft {
  registerId: number | null;       // caixa aberto ao salvar; servidor revalida na restauração
  cart: CartLineSnapshot[];
  discount: DiscountDraft | null;
  payments: PaymentDraft[];
  customer: CustomerDraft;
  showFiscalFields: boolean;
  searchTerm: string;
  searchTicket: string;
  categoryId: number | null;
  activeSuspendedId: number | null; // venda suspensa retomada e ainda não concluída
}

export const EMPTY_CASHIER_DRAFT: CashierDraft = {
  registerId: null, cart: [], discount: null, payments: [],
  customer: { name: "", taxId: "", email: "" }, showFiscalFields: false,
  searchTerm: "", searchTicket: "", categoryId: null, activeSuspendedId: null,
};

export interface SuspendedSale {
  id: number;
  label: string;
  registerId: number | null;
  createdAt: string;
  updatedAt: string;
  itemCount: number;
  subtotalCents: number;
  draft: CashierDraft;
}

export type DrawerMovementKind = "sangria" | "suprimento" | "abertura_manual";
export interface DrawerMovement {
  id: number; kind: DrawerMovementKind; amountCents: number;
  reason: string; createdAt: string; userId: number;
}

export interface ShiftReport {
  kind: "x" | "z";
  registerId: number;
  openedAt: string | null;
  closedAt: string | null;         // só no Z
  openingAmountCents: number;
  salesCount: number;
  grossCents: number;
  discountCents: number;
  netCents: number;
  byMethod: Record<PaymentMethod, number>;
  sangriaCents: number;
  suprimentoCents: number;
  expectedDrawerCents: number;     // abertura + dinheiro - sangria + suprimento
  countedDrawerCents?: number | null;
  differenceCents?: number | null;
  cancelledCount: number;
  generatedAt: string;
}

export interface PixQr {
  txid: string;
  amountCents: number;
  qrCodeText: string;              // copia-e-cola (EMV)
  qrImageUrl?: string | null;      // data: ou https servida pelo backend
  expiresAt: string;
  status: "pending" | "paid" | "expired" | "cancelled";
}
