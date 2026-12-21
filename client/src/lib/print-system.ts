/**
 * Sistema de impressão do Aura (frontend).
 *
 * Um documento lógico (PrintDocumentBuilder) é renderizado conforme o perfil
 * de papel e despachado pelo transporte configurado:
 *  - browser / pdf .... diálogo do navegador (PDF = salvar pelo diálogo;
 *                       o navegador não permite forçar destino/arquivo)
 *  - aura-printer ..... POST /api/print/jobs → gateway AuraPrinter (Windows)
 *  - network .......... mesmo POST com target {type:"network",host,port};
 *                       navegador NÃO abre TCP cru p/ impressora de rede
 *  - webusb ........... ESC/POS direto (picker; exige gesto do usuário)
 *  - webbluetooth ..... ESC/POS via GATT, quando o navegador expõe a API
 *
 * Dinheiro sempre em centavos inteiros. Nada aqui prova impressão física:
 * "ok" significa entregue ao transporte (diálogo aberto / job aceito / bytes
 * enviados), nunca papel conferido.
 */
import {
  columnsForPaperWidth, escPosLinesToBytes, sendEscPosViaWebUsb,
  separatorLine, twoColumns, wrapEscPosText, type EscPosLine,
} from "./escpos";
import type {
  DenominationBreakdown, DenominationCount, DrawerMovementKind, PaperProfileId,
  PrintJobRequest, PrintTransportKind, PrinterSettings, PrinterTarget, ShiftReport,
} from "../features/cashier/types";
import { DEFAULT_PRINTER_SETTINGS } from "../features/cashier/types";

export type {
  DenominationBreakdown, DenominationCount, PaperProfileId, PrintJobRequest,
  PrintTransportKind, PrinterSettings, PrinterTarget,
};
export { DEFAULT_PRINTER_SETTINGS };

/* ───────────────────────── Perfis de papel ───────────────────────── */
export interface PaperProfile {
  id: PaperProfileId;
  label: string;
  kind: "thermal" | "sheet" | "label";
  widthMm: number;
  heightMm: number | null;      // null = rolo contínuo
  printableWidthMm: number;
  columns: number;              // fonte monoespaçada de referência
  cssSize: string;              // @page size
  escpos: boolean;              // faz sentido gerar ESC/POS
}
export const PAPER_PROFILES: Record<PaperProfileId, PaperProfile> = {
  thermal58: { id: "thermal58", label: "Térmica 58mm", kind: "thermal", widthMm: 58, heightMm: null, printableWidthMm: 48, columns: 32, cssSize: "58mm auto", escpos: true },
  thermal80: { id: "thermal80", label: "Térmica 80mm", kind: "thermal", widthMm: 80, heightMm: null, printableWidthMm: 72, columns: 48, cssSize: "80mm auto", escpos: true },
  a4: { id: "a4", label: "A4 (210×297mm)", kind: "sheet", widthMm: 210, heightMm: 297, printableWidthMm: 190, columns: 80, cssSize: "A4", escpos: false },
  a5: { id: "a5", label: "A5 (148×210mm)", kind: "sheet", widthMm: 148, heightMm: 210, printableWidthMm: 130, columns: 56, cssSize: "A5", escpos: false },
  letter: { id: "letter", label: "Letter (216×279mm)", kind: "sheet", widthMm: 215.9, heightMm: 279.4, printableWidthMm: 196, columns: 80, cssSize: "letter", escpos: false },
  "label-33x22": { id: "label-33x22", label: "Etiqueta 33×22mm", kind: "label", widthMm: 33, heightMm: 22, printableWidthMm: 30, columns: 20, cssSize: "33mm 22mm", escpos: true },
  "label-40x30": { id: "label-40x30", label: "Etiqueta 40×30mm", kind: "label", widthMm: 40, heightMm: 30, printableWidthMm: 37, columns: 24, cssSize: "40mm 30mm", escpos: true },
  "label-50x30": { id: "label-50x30", label: "Etiqueta 50×30mm", kind: "label", widthMm: 50, heightMm: 30, printableWidthMm: 47, columns: 30, cssSize: "50mm 30mm", escpos: true },
  "label-60x40": { id: "label-60x40", label: "Etiqueta 60×40mm", kind: "label", widthMm: 60, heightMm: 40, printableWidthMm: 57, columns: 36, cssSize: "60mm 40mm", escpos: true },
  "label-80x50": { id: "label-80x50", label: "Etiqueta 80×50mm", kind: "label", widthMm: 80, heightMm: 50, printableWidthMm: 77, columns: 48, cssSize: "80mm 50mm", escpos: true },
  "label-100x50": { id: "label-100x50", label: "Etiqueta 100×50mm", kind: "label", widthMm: 100, heightMm: 50, printableWidthMm: 97, columns: 60, cssSize: "100mm 50mm", escpos: true },
  "label-100x150": { id: "label-100x150", label: "Etiqueta 100×150mm", kind: "label", widthMm: 100, heightMm: 150, printableWidthMm: 97, columns: 60, cssSize: "100mm 150mm", escpos: true },
};
export const PAPER_PROFILE_LIST: PaperProfile[] = Object.values(PAPER_PROFILES);
export function paperProfile(id: unknown): PaperProfile {
  return PAPER_PROFILES[id as PaperProfileId] ?? PAPER_PROFILES.thermal80;
}

/* ─────────────────── Denominações BRL e contagem ─────────────────── */
export interface Denomination { denominationCents: number; kind: "note" | "coin"; label: string }
/** Notas R$ 200→2 e moedas R$ 1→0,01 (centavos inteiros). */
export const BRL_DENOMINATIONS: Denomination[] = [
  ...[20000, 10000, 5000, 2000, 1000, 500, 200].map((c) => ({
    denominationCents: c, kind: "note" as const, label: `R$ ${c / 100}`,
  })),
  ...[100, 50, 25, 10, 5, 1].map((c) => ({
    denominationCents: c, kind: "coin" as const,
    label: c === 100 ? "R$ 1" : `R$ 0,${String(c).padStart(2, "0")}`,
  })),
];
export const BRL_NOTES = BRL_DENOMINATIONS.filter((d) => d.kind === "note");
export const BRL_COINS = BRL_DENOMINATIONS.filter((d) => d.kind === "coin");

export function formatBRL(cents: number): string {
  const neg = cents < 0; const abs = Math.abs(Math.round(cents));
  const reais = Math.floor(abs / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `${neg ? "-" : ""}R$ ${reais},${String(abs % 100).padStart(2, "0")}`;
}
export function formatPrintDateTime(d: Date | string | null | undefined): string {
  if (!d) return "-";
  const dt = typeof d === "string" ? new Date(d) : d;
  return Number.isNaN(dt.getTime()) ? "-" : dt.toLocaleString("pt-BR");
}

/** Contagem zerada com todas as denominações (p/ UI em partições). */
export function emptyDenominationCounts(): DenominationCount[] {
  return BRL_DENOMINATIONS.map((d) => ({ ...d, quantity: 0, totalCents: 0 }));
}
/**
 * Normaliza entrada (array parcial, mapa denominação→qtd, ou breakdown do
 * servidor) p/ a lista canônica completa: denominação desconhecida é
 * descartada, quantidade vira inteiro >= 0 e totalCents é recalculado —
 * nunca confiar no total que veio de fora.
 */
export function normalizeDenominationCounts(
  input?: DenominationBreakdown | Record<string, number> | null,
): DenominationCount[] {
  const qty = new Map<number, number>();
  if (Array.isArray(input)) {
    for (const row of input) {
      const cents = Number((row as DenominationCount)?.denominationCents);
      if (Number.isFinite(cents)) qty.set(cents, (qty.get(cents) ?? 0) + (Number(row?.quantity) || 0));
    }
  } else if (input && typeof input === "object") {
    for (const [k, v] of Object.entries(input)) qty.set(Number(k), Number(v) || 0);
  }
  return BRL_DENOMINATIONS.map((d) => {
    const quantity = Math.max(0, Math.floor(qty.get(d.denominationCents) ?? 0));
    return { ...d, quantity, totalCents: quantity * d.denominationCents };
  });
}
/** Só linhas contadas — formato enviado ao servidor/impresso. */
export function denominationBreakdown(
  input?: DenominationBreakdown | Record<string, number> | null,
): DenominationBreakdown {
  return normalizeDenominationCounts(input).filter((r) => r.quantity > 0);
}
export function denominationTotalCents(
  input?: DenominationBreakdown | Record<string, number> | null,
): number {
  return normalizeDenominationCounts(input).reduce((s, r) => s + r.totalCents, 0);
}
export function denominationPieceCount(
  input?: DenominationBreakdown | Record<string, number> | null,
): number {
  return normalizeDenominationCounts(input).reduce((s, r) => s + r.quantity, 0);
}
export function denominationSubtotalCents(
  input: DenominationBreakdown | Record<string, number> | null | undefined,
  kind: "note" | "coin",
): number {
  return normalizeDenominationCounts(input)
    .filter((r) => r.kind === kind).reduce((s, r) => s + r.totalCents, 0);
}
export function withDenominationQuantity(
  counts: DenominationBreakdown, denominationCents: number, quantity: number,
): DenominationCount[] {
  return normalizeDenominationCounts(counts).map((r) => r.denominationCents === denominationCents
    ? { ...r, quantity: Math.max(0, Math.floor(quantity) || 0),
        totalCents: Math.max(0, Math.floor(quantity) || 0) * r.denominationCents }
    : r);
}

/* ─────────────────────── Configuração da impressora ─────────────────────── */
export function normalizePrinterSettings(
  input?: Partial<PrinterSettings> | null,
): PrinterSettings {
  const base = DEFAULT_PRINTER_SETTINGS;
  const targetIn = (input?.target ?? {}) as Partial<PrinterTarget>;
  const transport = (["browser", "pdf", "aura-printer", "network", "webusb", "webbluetooth"]
    .includes(String(input?.transport)) ? input!.transport : base.transport) as PrintTransportKind;
  return {
    paper: paperProfile(input?.paper).id,
    transport,
    copies: Math.max(1, Math.min(10, Math.floor(Number(input?.copies) || 1))),
    target: {
      type: targetIn.type === "network" || transport === "network" ? "network"
        : targetIn.printerName ? "named" : (targetIn.type ?? "default"),
      printerName: targetIn.printerName?.trim() || undefined,
      host: targetIn.host?.trim() || undefined,
      port: Math.max(1, Math.min(65535, Math.floor(Number(targetIn.port) || 9100))),
    },
    drawerKick: input?.drawerKick ?? base.drawerKick,
    drawerPin: input?.drawerPin === 1 ? 1 : 0,
    cut: input?.cut ?? base.cut,
    autoPrintOpening: input?.autoPrintOpening ?? base.autoPrintOpening,
    autoPrintShiftReport: input?.autoPrintShiftReport ?? base.autoPrintShiftReport,
    autoPrintDrawerMovement: input?.autoPrintDrawerMovement ?? base.autoPrintDrawerMovement,
  };
}
/** Settings do caixa (servidor) têm prioridade; fiscal printerWidth é fallback de papel. */
export function resolvePrinterSettings(
  cashierPrinter?: Partial<PrinterSettings> | null,
  fiscalPrinterWidth?: unknown,
): PrinterSettings {
  if (cashierPrinter) return normalizePrinterSettings(cashierPrinter);
  const local = loadPrinterSettings();
  if (local) return local;
  return normalizePrinterSettings({
    paper: columnsForPaperWidth(fiscalPrinterWidth) === 48 ? "thermal80" : "thermal58",
  });
}
const SETTINGS_KEY = "aura:printer-settings:v1";
export function loadPrinterSettings(key = SETTINGS_KEY): PrinterSettings | null {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    return raw ? normalizePrinterSettings(JSON.parse(raw)) : null;
  } catch { return null; }
}
export function savePrinterSettings(settings: PrinterSettings, key = SETTINGS_KEY): void {
  try { globalThis.localStorage?.setItem(key, JSON.stringify(normalizePrinterSettings(settings))); }
  catch { /* storage indisponível: settings seguem em memória/servidor */ }
}
export interface TransportAvailability { kind: PrintTransportKind; available: boolean; reason?: string }
export function printTransportAvailability(): TransportAvailability[] {
  const nav = (globalThis.navigator ?? {}) as any;
  return [
    { kind: "browser", available: typeof document !== "undefined" },
    { kind: "pdf", available: typeof document !== "undefined", reason: "Salvar como PDF no diálogo" },
    { kind: "aura-printer", available: true, reason: "Requer AuraPrinter conectado ao servidor" },
    { kind: "network", available: true, reason: "Via AuraPrinter (target de rede)" },
    { kind: "webusb", available: !!nav.usb, reason: nav.usb ? undefined : "Sem WebUSB neste navegador" },
    { kind: "webbluetooth", available: !!nav.bluetooth, reason: nav.bluetooth ? undefined : "Sem WebBluetooth neste navegador" },
  ];
}

/* ─────────────────────── Documento lógico + builder ─────────────────────── */
export type PrintBlock =
  | { type: "line"; text: string; align?: EscPosLine["align"]; bold?: boolean; size?: EscPosLine["size"]; underline?: boolean }
  | { type: "wrapped"; text: string; align?: EscPosLine["align"]; bold?: boolean }
  | { type: "kv"; label: string; value: string; bold?: boolean }
  | { type: "separator" }
  | { type: "blank"; count?: number }
  | { type: "qr"; url: string };

export interface PrintDocument {
  title: string;
  kind: string; // opening | shift-x | shift-z | drawer | label | generic
  blocks: PrintBlock[];
  metadata?: Record<string, string | number | boolean | null>;
}

export class PrintDocumentBuilder {
  private blocks: PrintBlock[] = [];
  private title: string; private kind: string;
  private metadata?: PrintDocument["metadata"];
  constructor(title: string, kind = "generic", metadata?: PrintDocument["metadata"]) {
    this.title = title; this.kind = kind; this.metadata = metadata;
  }
  line(text = "", opts: Omit<Extract<PrintBlock, { type: "line" }>, "type" | "text"> = {}) {
    this.blocks.push({ type: "line", text, ...opts }); return this;
  }
  center(text: string, bold = false) { return this.line(text, { align: "center", bold }); }
  heading(text: string) { return this.line(text.toUpperCase(), { align: "center", bold: true, size: "double-height" }); }
  wrapped(text: string, opts: { align?: EscPosLine["align"]; bold?: boolean } = {}) {
    this.blocks.push({ type: "wrapped", text, ...opts }); return this;
  }
  kv(label: string, value: string | number, bold = false) {
    this.blocks.push({ type: "kv", label, value: String(value), bold }); return this;
  }
  money(label: string, cents: number, bold = false) { return this.kv(label, formatBRL(cents), bold); }
  separator() { this.blocks.push({ type: "separator" }); return this; }
  blank(count = 1) { this.blocks.push({ type: "blank", count }); return this; }
  qr(url: string) { if (url) this.blocks.push({ type: "qr", url }); return this; }
  /** Seção de contagem: partições notas/moedas, subtotais, peças e total. */
  denominationSection(title: string, breakdown?: DenominationBreakdown | null) {
    const rows = denominationBreakdown(breakdown);
    this.separator().line(title.toUpperCase(), { bold: true });
    if (!rows.length) { this.line("Sem contagem por denominacao"); return this; }
    for (const kind of ["note", "coin"] as const) {
      const part = rows.filter((r) => r.kind === kind);
      if (!part.length) continue;
      this.line(kind === "note" ? "Notas:" : "Moedas:");
      for (const r of part) {
        this.kv(`  ${formatBRL(r.denominationCents)} x ${r.quantity}`, formatBRL(r.totalCents));
      }
      this.kv(kind === "note" ? "Subtotal notas" : "Subtotal moedas",
        formatBRL(denominationSubtotalCents(rows, kind)));
    }
    this.kv("Pecas contadas", denominationPieceCount(rows));
    this.money("TOTAL CONTADO", denominationTotalCents(rows), true);
    return this;
  }
  build(): PrintDocument {
    return { title: this.title, kind: this.kind, blocks: [...this.blocks], metadata: this.metadata };
  }
}

/** Renderiza p/ linhas na largura do perfil (texto, ESC/POS e HTML partem daqui). */
export function renderPrintLines(doc: PrintDocument, profile: PaperProfile): EscPosLine[] {
  const cols = profile.columns; const out: EscPosLine[] = [];
  for (const b of doc.blocks) {
    if (b.type === "separator") out.push({ text: separatorLine(cols) });
    else if (b.type === "blank") for (let i = 0; i < (b.count ?? 1); i++) out.push({ text: "" });
    else if (b.type === "kv") out.push({ text: twoColumns(b.label, b.value, cols), bold: b.bold });
    else if (b.type === "wrapped") wrapEscPosText(b.text, cols)
      .forEach((t) => out.push({ text: t, align: b.align, bold: b.bold }));
    else if (b.type === "qr") out.push({ text: `__QR:${b.url}__`, align: "center" });
    else wrapEscPosText(b.text, b.size === "double" ? Math.floor(cols / 2) : cols)
      .forEach((t) => out.push({ text: t, align: b.align, bold: b.bold, size: b.size, underline: b.underline }));
  }
  return out;
}
export function renderPrintText(doc: PrintDocument, profile: PaperProfile): string {
  return renderPrintLines(doc, profile).map((l) => {
    if (l.text.startsWith("__QR:")) return `[QR: ${l.text.slice(5, -2)}]`;
    const t = l.text.substring(0, profile.columns);
    if (l.align === "center") {
      const pad = Math.max(0, Math.floor((profile.columns - t.length) / 2));
      return " ".repeat(pad) + t;
    }
    return l.align === "right" ? t.padStart(profile.columns) : t;
  }).join("\n");
}
export function escapePrintHtml(s: string): string {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
/** HTML completo p/ browser/PDF/AuraPrinter, com @page do perfil e N cópias. */
export function renderPrintHtml(doc: PrintDocument, profile: PaperProfile, copies = 1): string {
  const lines = renderPrintLines(doc, profile);
  const body = lines.map((l) => {
    if (l.text.startsWith("__QR:")) {
      return `<div style="text-align:center;word-break:break-all">[QR: ${escapePrintHtml(l.text.slice(5, -2))}]</div>`;
    }
    const size = l.size === "double" ? "2em" : l.size === "double-height" ? "1.5em" : "1em";
    return `<div style="text-align:${l.align ?? "left"};font-weight:${l.bold ? 700 : 400};`
      + `font-size:${size};${l.underline ? "text-decoration:underline;" : ""}">`
      + `${escapePrintHtml(l.text) || "&nbsp;"}</div>`;
  }).join("\n");
  const pages = Array.from({ length: Math.max(1, copies) },
    () => `<section class="page">${body}</section>`).join("\n");
  const fontPx = profile.kind === "sheet" ? 13 : profile.widthMm <= 58 ? 11 : 12;
  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8">`
    + `<title>${escapePrintHtml(doc.title)}</title><style>`
    + `@page{margin:${profile.kind === "sheet" ? "12mm" : "0"};size:${profile.cssSize}}`
    + `*{box-sizing:border-box}body{margin:0;font-family:'Courier New',monospace;`
    + `font-size:${fontPx}px;line-height:1.35;color:#000;background:#fff}`
    + `.page{width:${profile.printableWidthMm}mm;margin:0 auto;padding:${profile.kind === "sheet" ? "0" : "2mm"};`
    + `white-space:pre-wrap;word-break:break-word;page-break-after:always}`
    + `.page:last-child{page-break-after:auto}</style></head><body>${pages}</body></html>`;
}
export function renderEscPosBytes(doc: PrintDocument, settings: PrinterSettings,
  opts: { drawerKick?: boolean } = {}): Uint8Array {
  const profile = paperProfile(settings.paper);
  return escPosLinesToBytes(renderPrintLines(doc, profile), {
    columns: profile.columns, cut: settings.cut && profile.kind !== "label",
    drawerKick: opts.drawerKick ?? false, drawerPin: settings.drawerPin,
  });
}
export function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return globalThis.btoa(bin); // browser e node >= 16
}

/* ─────────────────── Documentos do caixa / etiquetas ─────────────────── */
export interface OpeningReceiptInput {
  operatorName: string; registerId?: number | string | null;
  openingAmountCents: number; openingBreakdown?: DenominationBreakdown | null;
  openedAt?: Date | string; storeName?: string;
}
export function buildOpeningReceipt(input: OpeningReceiptInput): PrintDocument {
  const b = new PrintDocumentBuilder("Abertura de caixa", "opening",
    { registerId: input.registerId ?? null, operatorName: input.operatorName });
  if (input.storeName) b.center(input.storeName.toUpperCase(), true);
  b.heading("Abertura de caixa").separator()
    .kv("Operador", input.operatorName || "-")
    .kv("Caixa/turno", input.registerId != null ? `#${input.registerId}` : "-")
    .kv("Data/hora", formatPrintDateTime(input.openedAt ?? new Date()));
  if (input.openingBreakdown?.length) b.denominationSection("Contagem de abertura", input.openingBreakdown);
  b.separator().money("SALDO INICIAL", input.openingAmountCents, true)
    .blank().center("Assinatura do operador: __________________");
  return b.build();
}

export interface DrawerReceiptInput {
  kind: DrawerMovementKind; amountCents?: number; reason?: string;
  operatorName?: string; registerId?: number | string | null;
  createdAt?: Date | string; storeName?: string;
}
export function buildDrawerMovementReceipt(input: DrawerReceiptInput): PrintDocument {
  const title = input.kind === "sangria" ? "Sangria de caixa"
    : input.kind === "suprimento" ? "Suprimento de caixa" : "Abertura manual de gaveta";
  const b = new PrintDocumentBuilder(title, "drawer",
    { registerId: input.registerId ?? null, operatorName: input.operatorName ?? null, movement: input.kind });
  if (input.storeName) b.center(input.storeName.toUpperCase(), true);
  b.heading(title).separator()
    .kv("Operador", input.operatorName || "-")
    .kv("Caixa/turno", input.registerId != null ? `#${input.registerId}` : "-")
    .kv("Data/hora", formatPrintDateTime(input.createdAt ?? new Date()));
  if (input.kind !== "abertura_manual") b.money("VALOR", input.amountCents ?? 0, true);
  if (input.reason) b.wrapped(`Motivo: ${input.reason}`);
  b.blank().center("Assinatura: __________________");
  return b.build();
}

const METHOD_LABEL: Record<string, string> = {
  cash: "Dinheiro", card: "Cartao", pix: "Pix", credit_internal: "Credito interno",
};
export function buildShiftReportDocument(report: ShiftReport,
  opts: { operatorName?: string; storeName?: string; handover?: boolean } = {}): PrintDocument {
  const isZ = report.kind === "z";
  const title = isZ ? "Reducao Z - fechamento de turno" : "Leitura X - parcial do turno";
  const b = new PrintDocumentBuilder(title, isZ ? "shift-z" : "shift-x",
    { registerId: report.registerId, operatorName: opts.operatorName ?? report.operatorName ?? null });
  if (opts.storeName) b.center(opts.storeName.toUpperCase(), true);
  b.heading(title).separator()
    .kv("Caixa/turno", `#${report.registerId}`)
    .kv("Operador", opts.operatorName || report.operatorName || report.openedByName || "-");
  if (report.closedByName && report.closedByName !== (opts.operatorName || report.operatorName)) {
    b.kv("Fechado por", report.closedByName);
  }
  b.kv("Abertura", formatPrintDateTime(report.openedAt))
    .kv(isZ ? "Fechamento" : "Gerado em", formatPrintDateTime(report.closedAt ?? report.generatedAt))
    .kv("Vendas", report.salesCount).kv("Canceladas", report.cancelledCount)
    .separator()
    .money("Saldo inicial", report.openingAmountCents)
    .money("Bruto", report.grossCents)
    .money("Descontos", -report.discountCents)
    .money("Liquido", report.netCents, true).separator();
  for (const [method, cents] of Object.entries(report.byMethod ?? {})) {
    b.money(METHOD_LABEL[method] ?? method, cents);
  }
  b.separator()
    .money("Sangrias", -report.sangriaCents)
    .money("Suprimentos", report.suprimentoCents)
    .money("ESPERADO NA GAVETA", report.expectedDrawerCents, true);
  if (report.countedDrawerCents != null) b.money("Contado", report.countedDrawerCents, true);
  if (report.differenceCents != null) b.money("Diferenca", report.differenceCents, true);

  if (report.operators?.length) {
    b.separator().line("POR OPERADOR", { bold: true });
    for (const op of report.operators) {
      b.line(op.operatorName || "-", { bold: true })
        .kv("  Vendas", op.salesCount)
        .money("  Liquido", op.netCents);
      for (const [method, cents] of Object.entries(op.byMethod ?? {})) {
        if (cents) b.money(`  ${METHOD_LABEL[method] ?? method}`, cents);
      }
      if (op.sangriaCents) b.money("  Sangrias", -op.sangriaCents);
      if (op.suprimentoCents) b.money("  Suprimentos", op.suprimentoCents);
    }
  }
  if (report.openingBreakdown?.length) {
    b.denominationSection("Contagem de abertura", report.openingBreakdown);
  }
  const counted = report.countedBreakdown?.length ? report.countedBreakdown : null;
  const closing = report.closingBreakdown?.length ? report.closingBreakdown : null;
  if (counted) b.denominationSection("Contagem de fechamento", counted);
  if (closing && JSON.stringify(closing) !== JSON.stringify(counted)) {
    b.denominationSection("Contagem final (conferencia)", closing);
  }
  if (opts.handover) b.separator().center("TROCA DE TURNO", true)
    .wrapped("Turno encerrado; proximo operador abre com nova contagem.", { align: "center" });
  b.blank().center("Assinatura: __________________");
  return b.build();
}

export interface LabelDocumentInput {
  productName: string; totalCents: number; pricePerKgCents?: number;
  weightKg?: number; tareKg?: number; barcode?: string;
  nutrition?: Record<string, number>; storeName?: string;
}
export function buildLabelDocument(input: LabelDocumentInput): PrintDocument {
  const b = new PrintDocumentBuilder(`Etiqueta - ${input.productName}`, "label",
    { barcode: input.barcode ?? null });
  if (input.storeName) b.center(input.storeName.toUpperCase(), true);
  b.wrapped(input.productName.toUpperCase(), { align: "center", bold: true }).separator();
  if (input.weightKg != null) b.kv("Peso liq.", `${input.weightKg.toFixed(3)} kg`);
  if (input.tareKg != null) b.kv("Tara", `${input.tareKg.toFixed(3)} kg`);
  if (input.pricePerKgCents != null) b.money("Preco/kg", input.pricePerKgCents);
  b.money("TOTAL", input.totalCents, true);
  if (input.nutrition && Object.keys(input.nutrition).length) {
    b.separator();
    for (const [k, v] of Object.entries(input.nutrition)) b.kv(k, v);
  }
  if (input.barcode) b.separator().center(input.barcode, true);
  return b.build();
}

/* ───────────────────────── Transportes ───────────────────────── */
export class PrintTransportUnavailableError extends Error {
  transport: PrintTransportKind;
  constructor(transport: PrintTransportKind, message: string) {
    super(message); this.name = "PrintTransportUnavailableError"; this.transport = transport;
  }
}

/** AuraPrinter/rede offline (503 PRINTER_OFFLINE): não é falha transitória
 *  de job — enfileirar retry só imprime papel velho quando o Windows volta.
 *  Quem chama avisa uma vez, sem JSON cru (21/12/2026, abertura Nataly). */
export class PrintTransportOfflineError extends Error {
  code = "PRINTER_OFFLINE";
  status: number;
  constructor(message: string, status = 503) {
    super(message); this.name = "PrintTransportOfflineError"; this.status = status;
  }
}
export const isPrintOfflineError = (e: unknown): boolean =>
  e instanceof PrintTransportOfflineError
  || (e as any)?.code === "PRINTER_OFFLINE"
  || /PRINTER_OFFLINE|APP WINDOWS OFFLINE|impressora.*offline/i.test(String((e as Error)?.message || e || ""));
export interface PrintResult {
  ok: true; transport: PrintTransportKind; paper: PaperProfileId; copies: number;
  jobId?: string; queued?: boolean; warnings: string[];
}
export interface PrintOptions {
  copies?: number;
  drawerKick?: boolean;             // sobrepõe settings.drawerKick neste job
  fetchFn?: typeof fetch;           // injetável p/ teste
  idempotencyKey?: string;
  timeoutMs?: number;
}

function repeatBytes(bytes: Uint8Array, copies: number): Uint8Array {
  if (copies <= 1) return bytes;
  const out = new Uint8Array(bytes.length * copies);
  for (let i = 0; i < copies; i++) out.set(bytes, i * bytes.length);
  return out;
}

/** Browser/PDF: iframe oculto (sem depender de popup) com @page do perfil. */
export function printViaBrowser(doc: PrintDocument, settings: PrinterSettings,
  copies: number): Promise<void> {
  if (typeof document === "undefined") {
    return Promise.reject(new PrintTransportUnavailableError(settings.transport,
      "Impressão pelo navegador indisponível fora do browser."));
  }
  const profile = paperProfile(settings.paper);
  const html = renderPrintHtml(doc, profile, copies);
  return new Promise((resolve, reject) => {
    const iframe = document.createElement("iframe");
    iframe.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden";
    iframe.setAttribute("aria-hidden", "true");
    let settled = false;
    const cleanup = () => setTimeout(() => iframe.remove(), 1000);
    iframe.onload = () => {
      try {
        iframe.contentWindow?.focus();
        iframe.contentWindow?.print(); // diálogo: impressora ou "Salvar como PDF"
        if (!settled) { settled = true; resolve(); }
      } catch (e) { if (!settled) { settled = true; reject(e); } }
      cleanup();
    };
    iframe.srcdoc = html;
    document.body.appendChild(iframe);
    setTimeout(() => { // srcdoc sem onload (raro): não travar o caixa
      if (!settled) { settled = true; cleanup(); reject(new Error("Diálogo de impressão não abriu.")); }
    }, 5000);
  });
}

/** Monta o payload de POST /api/print/jobs (AuraPrinter e rede via target). */
export function buildPrintJobRequest(doc: PrintDocument, settings: PrinterSettings,
  opts: PrintOptions = {}): PrintJobRequest {
  const profile = paperProfile(settings.paper);
  const copies = Math.max(1, Math.min(10, Math.floor(opts.copies ?? settings.copies) || 1));
  const drawerKick = opts.drawerKick ?? settings.drawerKick;
  const escpos = profile.escpos
    ? bytesToBase64(renderEscPosBytes(doc, settings, { drawerKick })) : undefined;
  return {
    title: doc.title, paper: settings.paper, transport: settings.transport, copies,
    target: settings.transport === "network"
      ? { ...settings.target, type: "network" } : settings.target,
    contentType: escpos ? "escpos-base64" : "html",
    text: renderPrintText(doc, profile),
    html: renderPrintHtml(doc, profile, 1), // cópias vão no campo copies
    escposBase64: escpos,
    drawerKick, drawerPin: settings.drawerPin, cut: settings.cut,
    metadata: { kind: doc.kind, ...(doc.metadata ?? {}) },
  };
}

export async function printViaAuraPrinter(doc: PrintDocument, settings: PrinterSettings,
  opts: PrintOptions = {}): Promise<{ jobId?: string }> {
  const fetchFn = opts.fetchFn ?? globalThis.fetch;
  if (!fetchFn) throw new PrintTransportUnavailableError(settings.transport, "fetch indisponível.");
  if (settings.transport === "network" && !settings.target.host) {
    throw new Error("Impressora de rede sem host configurado (Configurações do caixa → Impressão).");
  }
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 15000) : null;
  try {
    const res = await fetchFn("/api/print/jobs", {
      method: "POST", credentials: "include",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": opts.idempotencyKey
          ?? (globalThis.crypto?.randomUUID?.() ?? `print-${Date.now()}-${Math.random()}`),
      },
      body: JSON.stringify(buildPrintJobRequest(doc, settings, opts)),
      signal: ctrl?.signal,
    });
    if (!res.ok) {
      // Extrai message/code do JSON do servidor — nunca despejar JSON cru
      // no toast do caixa.
      const raw = await res.text().catch(() => "");
      let parsed: any = null;
      try { parsed = JSON.parse(raw); } catch { /* corpo não-JSON */ }
      const message = String(parsed?.message || parsed?.error || raw || `AuraPrinter recusou o job (${res.status}).`).slice(0, 240);
      if (res.status === 503 || parsed?.code === "PRINTER_OFFLINE") {
        throw new PrintTransportOfflineError(message, res.status);
      }
      throw new Error(message);
    }
    const data = await res.json().catch(() => ({}));
    return { jobId: data?.id ?? data?.jobId ?? data?.job?.id };
  } finally { if (timer) clearTimeout(timer); }
}

/** Serviços GATT comuns em térmicas BLE (varia por fabricante). */
const BLE_PRINTER_SERVICES: Array<number | string> = [
  0x18f0, 0xff00, 0xffe0, 0xfff0,
  "0000ff00-0000-1000-8000-00805f9b34fb", "49535343-fe7d-4ae5-8fa9-9fafd205e455",
];
export async function sendEscPosViaWebBluetooth(bytes: Uint8Array): Promise<{ deviceName?: string }> {
  const nav = (globalThis.navigator ?? {}) as any;
  if (!nav.bluetooth) {
    throw new PrintTransportUnavailableError("webbluetooth",
      "WebBluetooth indisponível neste navegador/aparelho.");
  }
  const device = await nav.bluetooth.requestDevice({
    acceptAllDevices: true, optionalServices: BLE_PRINTER_SERVICES,
  });
  const server = await device.gatt.connect();
  try {
    let characteristic: any = null;
    for (const svcId of BLE_PRINTER_SERVICES) {
      try {
        const service = await server.getPrimaryService(svcId);
        const chars = await service.getCharacteristics();
        characteristic = chars.find((c: any) => c.properties?.write || c.properties?.writeWithoutResponse);
        if (characteristic) break;
      } catch { /* serviço ausente neste aparelho: tenta o próximo */ }
    }
    if (!characteristic) throw new Error("Impressora Bluetooth sem característica de escrita ESC/POS conhecida.");
    const CHUNK = 100; // MTU BLE conservador
    for (let off = 0; off < bytes.length; off += CHUNK) {
      const chunk = bytes.slice(off, off + CHUNK);
      if (characteristic.properties?.writeWithoutResponse && characteristic.writeValueWithoutResponse) {
        await characteristic.writeValueWithoutResponse(chunk);
      } else {
        await characteristic.writeValue(chunk);
      }
    }
    return { deviceName: device.name };
  } finally {
    try { server.disconnect(); } catch { /* já desconectado */ }
  }
}

/** Despacha o documento pelo transporte configurado. Lança em falha real. */
export async function printDocument(doc: PrintDocument,
  settingsInput?: Partial<PrinterSettings> | null, opts: PrintOptions = {}): Promise<PrintResult> {
  const settings = normalizePrinterSettings(settingsInput);
  const profile = paperProfile(settings.paper);
  const copies = Math.max(1, Math.min(10, Math.floor(opts.copies ?? settings.copies) || 1));
  const drawerKick = opts.drawerKick ?? settings.drawerKick;
  const warnings: string[] = [];
  const base = { ok: true as const, transport: settings.transport, paper: settings.paper, copies, warnings };

  switch (settings.transport) {
    case "browser":
    case "pdf": {
      if (drawerKick) warnings.push("Pulso de gaveta não sai pelo diálogo do navegador.");
      await printViaBrowser(doc, settings, copies);
      return base;
    }
    case "aura-printer":
    case "network": {
      const { jobId } = await printViaAuraPrinter(doc, settings, { ...opts, copies });
      return { ...base, jobId };
    }
    case "webusb": {
      if (!profile.escpos) throw new Error(`Papel ${profile.label} não é ESC/POS; use browser/PDF ou AuraPrinter.`);
      const bytes = repeatBytes(renderEscPosBytes(doc, settings, { drawerKick }), copies);
      await sendEscPosViaWebUsb(bytes);
      return base;
    }
    case "webbluetooth": {
      if (!profile.escpos) throw new Error(`Papel ${profile.label} não é ESC/POS; use browser/PDF ou AuraPrinter.`);
      const bytes = repeatBytes(renderEscPosBytes(doc, settings, { drawerKick }), copies);
      await sendEscPosViaWebBluetooth(bytes);
      return base;
    }
  }
}

/* ─────────────────── Fila local com retry ───────────────────
   Só aura-printer/network entram na fila persistida: browser/USB/BLE exigem
   gesto/picker e NÃO são reexecutados sozinhos. Retry com backoff; a
   Idempotency-Key é estável por job p/ retry não duplicar no servidor. */
export interface QueuedPrintJob {
  id: string; doc: PrintDocument; settings: PrinterSettings;
  drawerKick?: boolean; attempts: number; maxAttempts: number;
  status: "queued" | "printing" | "done" | "failed";
  lastError?: string; createdAt: number; nextAttemptAt?: number;
}
type PrintExecutor = (doc: PrintDocument, settings: PrinterSettings, opts: PrintOptions) => Promise<PrintResult>;
const QUEUE_KEY = "aura:print-queue:v1";
const QUEUEABLE: PrintTransportKind[] = ["aura-printer", "network"];

export class PrintQueue {
  private jobs: QueuedPrintJob[] = [];
  private listeners = new Set<(jobs: QueuedPrintJob[]) => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private processing = false;
  private executor: PrintExecutor;
  private storageKey: string | null;
  constructor(executor: PrintExecutor = printDocument, storageKey: string | null = QUEUE_KEY) {
    this.executor = executor; this.storageKey = storageKey;
    this.restore();
  }
  list(): QueuedPrintJob[] { return [...this.jobs]; }
  subscribe(fn: (jobs: QueuedPrintJob[]) => void): () => void {
    this.listeners.add(fn); return () => this.listeners.delete(fn);
  }
  private emit() {
    this.persist();
    const snapshot = this.list();
    this.listeners.forEach((fn) => { try { fn(snapshot); } catch { /* listener quebrado */ } });
  }
  private persist() {
    if (!this.storageKey) return;
    try {
      const pending = this.jobs.filter((j) => j.status === "queued" || j.status === "failed");
      globalThis.localStorage?.setItem(this.storageKey, JSON.stringify(pending));
    } catch { /* sem storage: fila vive em memória */ }
  }
  private restore() {
    if (!this.storageKey) return;
    try {
      const raw = globalThis.localStorage?.getItem(this.storageKey);
      if (!raw) return;
      const parsed = JSON.parse(raw) as QueuedPrintJob[];
      this.jobs = parsed.filter((j) => QUEUEABLE.includes(j.settings?.transport))
        .map((j) => ({ ...j, status: "queued" as const, settings: normalizePrinterSettings(j.settings) }));
      if (this.jobs.length) this.schedule(0);
    } catch { this.jobs = []; }
  }
  enqueue(doc: PrintDocument, settingsInput?: Partial<PrinterSettings> | null,
    opts: { drawerKick?: boolean; maxAttempts?: number } = {}): QueuedPrintJob {
    const settings = normalizePrinterSettings(settingsInput);
    if (!QUEUEABLE.includes(settings.transport)) {
      throw new Error(`Transporte ${settings.transport} exige gesto do usuário e não entra na fila automática.`);
    }
    const job: QueuedPrintJob = {
      id: globalThis.crypto?.randomUUID?.() ?? `job-${Date.now()}-${Math.random()}`,
      doc, settings, drawerKick: opts.drawerKick,
      attempts: 0, maxAttempts: Math.max(1, opts.maxAttempts ?? 5),
      status: "queued", createdAt: Date.now(),
    };
    this.jobs.push(job); this.emit(); this.schedule(0);
    return job;
  }
  retryFailed(): void {
    this.jobs.forEach((j) => { if (j.status === "failed") { j.status = "queued"; j.attempts = 0; } });
    this.emit(); this.schedule(0);
  }
  clearFinished(): void {
    this.jobs = this.jobs.filter((j) => j.status === "queued" || j.status === "printing");
    this.emit();
  }
  private schedule(delayMs: number) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { void this.process(); }, delayMs);
    (this.timer as any)?.unref?.(); // node/teste: não segurar o processo
  }
  /** Processa em ordem; devolve quando a fila drena ou só restam retries futuros. */
  async process(): Promise<void> {
    if (this.processing) return;
    this.processing = true;
    try {
      for (;;) {
        const now = Date.now();
        const job = this.jobs.find((j) => j.status === "queued" && (j.nextAttemptAt ?? 0) <= now);
        if (!job) {
          const next = this.jobs.filter((j) => j.status === "queued")
            .reduce((min, j) => Math.min(min, j.nextAttemptAt ?? now), Infinity);
          if (Number.isFinite(next)) this.schedule(Math.max(0, next - now));
          return;
        }
        job.status = "printing"; job.attempts += 1; this.emit();
        try {
          await this.executor(job.doc, job.settings,
            { drawerKick: job.drawerKick, idempotencyKey: job.id });
          job.status = "done"; job.lastError = undefined; this.emit();
        } catch (e) {
          job.lastError = String((e as Error)?.message || e).slice(0, 300);
          if (job.attempts >= job.maxAttempts) {
            job.status = "failed";
          } else {
            job.status = "queued";
            job.nextAttemptAt = Date.now() + Math.min(60000, 2000 * 2 ** (job.attempts - 1));
          }
          this.emit();
        }
      }
    } finally { this.processing = false; }
  }
}
export const printQueue = new PrintQueue();

/**
 * Imprime agora; se o transporte é enfileirável e falhar, cai p/ fila local
 * com retry (resultado queued=true). Browser/USB/BLE propagam o erro.
 */
export async function printDocumentWithQueue(doc: PrintDocument,
  settingsInput?: Partial<PrinterSettings> | null, opts: PrintOptions = {}): Promise<PrintResult> {
  const settings = normalizePrinterSettings(settingsInput);
  try {
    return await printDocument(doc, settings, opts);
  } catch (e) {
    if (!QUEUEABLE.includes(settings.transport)) throw e;
    // Offline não entra na fila: retry imprimiria a abertura velha quando
    // o Windows voltasse. Propaga p/ o chamador avisar uma única vez.
    if (isPrintOfflineError(e)) throw e;
    const job = printQueue.enqueue(doc, settings, { drawerKick: opts.drawerKick });
    return {
      ok: true, transport: settings.transport, paper: settings.paper,
      copies: settings.copies, jobId: job.id, queued: true,
      warnings: [`Falha imediata (${String((e as Error)?.message || e).slice(0, 160)}); job na fila local com retry.`],
    };
  }
}
