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

/* ---------------- Contagem de cédulas/moedas (BRL) ---------------- */
/** Uma denominação contada na gaveta. totalCents = denominationCents × quantity. */
export interface DenominationCount {
  denominationCents: number;       // 20000 (R$ 200) … 1 (R$ 0,01)
  kind: "note" | "coin";
  quantity: number;                // peças contadas (>= 0, inteiro)
  totalCents: number;
}
/** Breakdown completo da contagem (só denominações com quantity > 0 ao enviar). */
export type DenominationBreakdown = DenominationCount[];

/* ---------------- Impressão sistemática ---------------- */
export type PaperProfileId =
  | "thermal58" | "thermal80" | "a4" | "a5" | "letter"
  | "label-33x22" | "label-40x30" | "label-50x30" | "label-60x40"
  | "label-80x50" | "label-100x50" | "label-100x150";
export type PrintTransportKind =
  | "browser"        // diálogo do navegador (impressora instalada no SO)
  | "pdf"            // diálogo do navegador p/ salvar PDF (não força destino)
  | "aura-printer"   // POST /api/print/jobs → AuraPrinter (gateway Windows)
  | "network"        // idem, com target de rede (navegador não abre TCP cru)
  | "webusb"         // ESC/POS direto via WebUSB (exige gesto do usuário)
  | "webbluetooth";  // ESC/POS via WebBluetooth, se o navegador expuser
export interface PrinterTarget {
  type: "default" | "named" | "network";
  printerName?: string;            // nome no Windows/AuraPrinter
  host?: string;                   // impressora de rede (ex.: 192.168.0.50)
  port?: number;                   // padrão ESC/POS rede: 9100
}
export interface PrinterSettings {
  paper: PaperProfileId;
  transport: PrintTransportKind;
  copies: number;                  // 1–10
  target: PrinterTarget;
  drawerKick: boolean;             // pulso ESC/POS p/ gaveta quando aplicável
  drawerPin: 0 | 1;
  cut: boolean;                    // corte ao fim (térmica ESC/POS)
  autoPrintOpening: boolean;
  autoPrintShiftReport: boolean;   // X manual / Z ao fechar
  autoPrintDrawerMovement: boolean;
}
export const DEFAULT_PRINTER_SETTINGS: PrinterSettings = {
  paper: "thermal80", transport: "aura-printer", copies: 1,
  target: { type: "default", port: 9100 },
  drawerKick: true, drawerPin: 0, cut: true,
  autoPrintOpening: true, autoPrintShiftReport: true, autoPrintDrawerMovement: true,
};

export type PrintJobStatus = "queued" | "printing" | "done" | "failed";
export interface PrintJobRequest {
  title: string;
  paper: PaperProfileId;
  transport: PrintTransportKind;
  copies: number;
  target: PrinterTarget;
  contentType: "text" | "html" | "escpos-base64";
  text?: string;
  html?: string;
  escposBase64?: string;
  drawerKick?: boolean;
  drawerPin?: 0 | 1;
  cut?: boolean;
  metadata?: Record<string, string | number | boolean | null>;
}
export interface PrintJob {
  id: string;
  status: PrintJobStatus;
  title?: string;
  createdAt?: string;
  error?: string | null;
}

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
  /** Opcional p/ settings antigos persistidos sem o bloco de impressão. */
  printer?: PrinterSettings;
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
  printer: DEFAULT_PRINTER_SETTINGS,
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

/** Resumo por operador dentro do turno (turno pode trocar de operador). */
export interface ShiftOperatorSummary {
  userId?: number | null;
  operatorId?: number | string | null;
  operatorName: string;
  salesCount: number;
  grossCents: number;
  discountCents: number;
  netCents: number;
  byMethod: Record<PaymentMethod, number>;
  sangriaCents: number;
  suprimentoCents: number;
  openedAt?: string | null;
  closedAt?: string | null;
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
  /* Operadores e contagens por denominação (servidor pode omitir em turnos
     antigos; a impressão trata ausência sem inventar valor). */
  operatorName?: string | null;        // operador do turno (abertura)
  openedByName?: string | null;
  closedByName?: string | null;
  operators?: ShiftOperatorSummary[];
  openingBreakdown?: DenominationBreakdown | null;
  countedBreakdown?: DenominationBreakdown | null;  // contagem do fechamento (Z)
  closingBreakdown?: DenominationBreakdown | null;  // alias aceito do servidor
}

export interface PixQr {
  txid: string;
  amountCents: number;
  qrCodeText: string;              // copia-e-cola (EMV)
  qrImageUrl?: string | null;      // data: ou https servida pelo backend
  expiresAt: string;
  status: "pending" | "paid" | "expired" | "cancelled";
}
