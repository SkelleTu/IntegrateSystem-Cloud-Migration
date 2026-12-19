/**
 * Impressão Térmica via WebUSB (ESC/POS) — 58mm / 80mm
 * Emite o DANFE NFC-e completo com todos os itens, totais, QR Code nativo e tributos.
 */

// ─── Constantes ESC/POS ───────────────────────────────────────────────────────
const ESC = 0x1b;
const GS  = 0x1d;
const FS  = 0x1c;

const CMD = {
  INIT:         [ESC, 0x40],
  LF:           [0x0a],
  // Alinhamento
  CENTER:       [ESC, 0x61, 0x01],
  LEFT:         [ESC, 0x61, 0x00],
  RIGHT:        [ESC, 0x61, 0x02],
  // Negrito
  BOLD_ON:      [ESC, 0x45, 0x01],
  BOLD_OFF:     [ESC, 0x45, 0x00],
  // Tamanho
  DOUBLE_HEIGHT:[GS,  0x21, 0x01],   // altura 2x
  NORMAL_SIZE:  [GS,  0x21, 0x00],   // normal
  // Corte
  CUT_FULL:     [GS,  0x56, 0x00],   // corte total
  CUT_PARTIAL:  [GS,  0x56, 0x01],   // corte parcial (mais seguro)
  // Gaveta: ESC p m t1 t2 (pulso no pino m; t em unidades de 2ms)
  DRAWER_KICK:  [ESC, 0x70],         // + pin, onTime, offTime
  UNDERLINE_ON: [ESC, 0x2d, 0x01],
  UNDERLINE_OFF:[ESC, 0x2d, 0x00],
  DOUBLE_SIZE:  [GS,  0x21, 0x11],   // largura+altura 2x
};

// ─── Larguras por papel ───────────────────────────────────────────────────────
export const COL_58MM = 32;
export const COL_80MM = 48;

/** Colunas ESC/POS (fonte A) p/ largura térmica. Aceita "58mm"/"80mm"/58/80/
 *  "thermal58"/"thermal80"; desconhecido cai p/ 58mm (menor = nunca estoura). */
export function columnsForPaperWidth(width: unknown): number {
  const s = String(width ?? "").toLowerCase();
  if (s.includes("80")) return COL_80MM;
  return COL_58MM;
}
export function paperWidthMm(width: unknown): 58 | 80 {
  return columnsForPaperWidth(width) === COL_80MM ? 80 : 58;
}

// ─── Helpers de formatação ────────────────────────────────────────────────────
function pad(str: string, len: number, right = false): string {
  const s = String(str).substring(0, len);
  return right ? s.padStart(len) : s.padEnd(len);
}

function line(cols: number): string {
  return "-".repeat(cols);
}

/** Formata linha de 2 colunas: esquerda + direita alinhada */
function cols2(left: string, right: string, width: number): string {
  const rightLen = right.length;
  const leftLen = width - rightLen - 1;
  return left.substring(0, leftLen).padEnd(leftLen) + " " + right;
}

/** Quebra texto em linhas de até `width` chars */
function wrap(text: string, width: number): string[] {
  const words = text.split(" ");
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    if ((current + " " + word).trim().length <= width) {
      current = (current + " " + word).trim();
    } else {
      if (current) lines.push(current);
      current = word.substring(0, width);
    }
  }
  if (current) lines.push(current);
  return lines.length ? lines : [text.substring(0, width)];
}

/** Formata valor em Reais */
function brl(cents: number): string {
  return "R$ " + (cents / 100).toFixed(2).replace(".", ",");
}

/** Formata data/hora em pt-BR */
function fmtDate(d: Date | string): string {
  const dt = typeof d === "string" ? new Date(d) : d;
  return dt.toLocaleString("pt-BR", {
    day: "2-digit", month: "2-digit", year: "numeric",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
}

/** Método de pagamento em texto */
function fmtMethod(method: string): string {
  const map: Record<string, string> = {
    cash: "Dinheiro",
    card: "Cartão",
    pix: "PIX",
    credit: "Crédito",
    debit: "Débito",
  };
  return map[method] || method;
}

/** Aliases públicos dos helpers genéricos (reuso fora do DANFE). */
export { pad as padEscPosText, line as separatorLine, cols2 as twoColumns,
  wrap as wrapEscPosText, brl as formatBRLCents, fmtDate as formatPrintDateTime,
  fmtMethod as formatPaymentMethod };

// ─── QR Code nativo ESC/POS (GS ( k) ─────────────────────────────────────────
function buildQRCode(url: string): number[] {
  const enc = new TextEncoder();
  const data = enc.encode(url);
  const storeLen = data.length + 3;
  const pL = storeLen & 0xff;
  const pH = (storeLen >> 8) & 0xff;

  return [
    // 1. Modelo 2
    GS, 0x28, 0x6b, 0x04, 0x00, 0x31, 0x41, 0x32, 0x00,
    // 2. Tamanho dos módulos (6 = ~36×36 pixels, bom para 58mm)
    GS, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x43, 0x06,
    // 3. Nível de correção M (48)
    GS, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x45, 0x31,
    // 4. Armazena dados
    GS, 0x28, 0x6b, pL, pH, 0x31, 0x50, 0x30,
    ...Array.from(data),
    // 5. Imprime
    GS, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x51, 0x30,
  ];
}

/* ─── ESC/POS genérico (qualquer documento, não só DANFE) ────────────────────
   Linha lógica: texto + alinhamento/negrito/tamanho. Marcadores legados
   "__CENTER__" etc. continuam aceitos em textLinesToEscPosBytes. */
export interface EscPosLine {
  text: string;
  align?: "left" | "center" | "right";
  bold?: boolean;
  size?: "normal" | "double-height" | "double";
  underline?: boolean;
}
export interface EscPosOptions {
  columns?: number;
  cut?: boolean;              // padrão true
  cutPartial?: boolean;       // padrão true
  feedLines?: number;         // avanço antes do corte (padrão 3)
  drawerKick?: boolean;
  drawerPin?: 0 | 1;
  transliterate?: boolean;    // padrão true: térmica sem codepage PT quebra acento
}

/** Remove diacríticos e troca símbolos comuns por ASCII seguro p/ térmica. */
export function transliterateForThermal(text: string): string {
  return String(text)
    .replace(/[–—]/g, "-").replace(/[“”]/g, '"').replace(/[‘’]/g, "'")
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/[^\x09\x0a\x20-\x7e]/g, "?");
}

/** Pulso de abertura da gaveta: ESC p pin on off (25×2ms ligado, 250×2ms desligado). */
export function drawerKickBytes(pin: 0 | 1 = 0, onTime = 25, offTime = 250): Uint8Array {
  return new Uint8Array([...CMD.DRAWER_KICK, pin === 1 ? 1 : 0,
    Math.max(0, Math.min(255, onTime)), Math.max(0, Math.min(255, offTime))]);
}

export class EscPosBuilder {
  private bytes: number[] = [...CMD.INIT];
  private enc = new TextEncoder();
  private opts: EscPosOptions;
  constructor(opts: EscPosOptions = {}) { this.opts = opts; }
  private push(...b: number[]) { this.bytes.push(...b); return this; }
  align(a: "left" | "center" | "right") {
    return this.push(...(a === "center" ? CMD.CENTER : a === "right" ? CMD.RIGHT : CMD.LEFT));
  }
  bold(on = true) { return this.push(...(on ? CMD.BOLD_ON : CMD.BOLD_OFF)); }
  size(s: EscPosLine["size"]) {
    return this.push(...(s === "double" ? CMD.DOUBLE_SIZE
      : s === "double-height" ? CMD.DOUBLE_HEIGHT : CMD.NORMAL_SIZE));
  }
  text(t: string) {
    const s = this.opts.transliterate === false ? String(t) : transliterateForThermal(t);
    return this.push(...Array.from(this.enc.encode(s)));
  }
  line(t = "") { this.text(t); return this.push(...CMD.LF); }
  feed(n = 1) { for (let i = 0; i < n; i++) this.push(...CMD.LF); return this; }
  separator(cols = this.opts.columns ?? COL_58MM) { return this.line(line(cols)); }
  twoColumns(left: string, right: string, cols = this.opts.columns ?? COL_58MM) {
    return this.line(cols2(left, right, cols));
  }
  wrapped(t: string, cols = this.opts.columns ?? COL_58MM) {
    wrap(t, cols).forEach((l) => this.line(l)); return this;
  }
  qrCode(url: string) { this.align("center"); this.push(...buildQRCode(url)); return this.feed(1); }
  drawerKick(pin: 0 | 1 = this.opts.drawerPin ?? 0) {
    return this.push(...Array.from(drawerKickBytes(pin)));
  }
  cut(partial = this.opts.cutPartial !== false) {
    return this.push(...(partial ? CMD.CUT_PARTIAL : CMD.CUT_FULL));
  }
  raw(b: Uint8Array | number[]) { return this.push(...Array.from(b)); }
  build(): Uint8Array { return new Uint8Array(this.bytes); }
}

/** Converte linhas lógicas (ou marcadores legados) em bytes ESC/POS completos. */
export function escPosLinesToBytes(lines: Array<EscPosLine | string>, opts: EscPosOptions = {}): Uint8Array {
  const b = new EscPosBuilder(opts);
  if (opts.drawerKick) b.drawerKick();
  for (const l of lines) {
    if (typeof l === "string") {
      if (l === "__CENTER__") { b.align("center"); continue; }
      if (l === "__LEFT__") { b.align("left"); continue; }
      if (l === "__RIGHT__") { b.align("right"); continue; }
      if (l === "__BOLD_ON__") { b.bold(true); continue; }
      if (l === "__BOLD_OFF__") { b.bold(false); continue; }
      if (l.startsWith("__QR:") && l.endsWith("__")) { b.qrCode(l.slice(5, -2)); continue; }
      b.line(l); continue;
    }
    b.align(l.align ?? "left");
    if (l.bold) b.bold(true);
    if (l.size && l.size !== "normal") b.size(l.size);
    if (l.underline) b.raw(CMD.UNDERLINE_ON);
    b.line(l.text);
    if (l.underline) b.raw(CMD.UNDERLINE_OFF);
    if (l.size && l.size !== "normal") b.size("normal");
    if (l.bold) b.bold(false);
  }
  b.feed(opts.feedLines ?? 3);
  if (opts.cut !== false) b.cut();
  return b.build();
}

/** Texto puro (linhas já formatadas) → ESC/POS. */
export function textToEscPosBytes(text: string, opts: EscPosOptions = {}): Uint8Array {
  return escPosLinesToBytes(String(text).split("\n"), opts);
}

/** Envia bytes ESC/POS via WebUSB (picker exige gesto). Lança se indisponível/falhar. */
export async function sendEscPosViaWebUsb(bytes: Uint8Array): Promise<{ productName?: string }> {
  const nav = navigator as any;
  if (!nav?.usb) throw new Error("WebUSB indisponível neste navegador.");
  const device = await nav.usb.requestDevice({ filters: [] });
  await device.open();
  try {
    if (device.configuration === null) await device.selectConfiguration(1);
    let lastErr: unknown = null;
    for (let iface = 0; iface <= 2; iface++) {
      try {
        await device.claimInterface(iface);
        const alt = device.configuration?.interfaces[iface]?.alternates[0];
        const endpoint = alt?.endpoints?.find((e: any) => e.direction === "out");
        if (!endpoint) continue;
        for (let off = 0; off < bytes.length; off += 64) {
          await device.transferOut(endpoint.endpointNumber, bytes.slice(off, off + 64));
        }
        return { productName: device.productName };
      } catch (e) { lastErr = e; }
    }
    throw lastErr instanceof Error ? lastErr : new Error("Nenhuma interface USB de saída na impressora.");
  } finally {
    try { await device.close(); } catch { /* já fechado */ }
  }
}

// ─── Chave de Acesso formatada (grupos de 4) ──────────────────────────────────
function fmtChave(chave: string, cols: number = COL_58MM): string[] {
  // 44 dígitos → 11 grupos de 4
  const groups: string[] = [];
  for (let i = 0; i < chave.length; i += 4) {
    groups.push(chave.substring(i, i + 4));
  }
  // Divide em linhas de no máximo `cols` chars (largura real do papel)
  const lines: string[] = [];
  let cur = "";
  for (const g of groups) {
    if ((cur + " " + g).trim().length <= cols) {
      cur = (cur + " " + g).trim();
    } else {
      if (cur) lines.push(cur);
      cur = g;
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

// ─── Monta o conteúdo textual do recibo ──────────────────────────────────────
export function buildReceiptLines(nfceData: any, saleData: any, settings: any): string[] {
  const cols = columnsForPaperWidth(settings?.printerWidth ?? settings?.paper);
  const sep = line(cols);
  const L: string[] = [];

  const razao = (settings.razaoSocial || "ESTABELECIMENTO").toUpperCase();
  const fantasia = settings.nomeFantasia || "";
  const cnpj = settings.cnpj || "";
  const endereco = [settings.logradouro, settings.numero].filter(Boolean).join(", ");
  const bairroUF = [settings.bairro, settings.municipio, settings.uf].filter(Boolean).join(" - ");

  // ── Cabeçalho ──────────────────────────────────────────────────────────────
  // Centro: razão social (negrito, dupla altura — marcado com prefixo especial)
  L.push("__BOLD_ON__");
  L.push("__CENTER__");
  L.push(razao.substring(0, cols));
  L.push("__BOLD_OFF__");
  if (fantasia && fantasia !== razao) L.push(fantasia.substring(0, cols));
  L.push("CNPJ: " + cnpj);
  if (endereco) L.push(endereco.substring(0, cols));
  if (bairroUF) L.push(bairroUF.substring(0, cols));
  if (settings.telefone) L.push("Tel: " + settings.telefone);
  L.push(sep);

  // ── Título DANFE ───────────────────────────────────────────────────────────
  L.push("__BOLD_ON__");
  L.push("DANFE NFC-e");
  L.push("__BOLD_OFF__");
  L.push("Documento Auxiliar NF-e ao Consumidor");

  const nro = String(nfceData.numero || "").padStart(6, "0");
  const serie = String(nfceData.serie || "1").padStart(3, "0");
  L.push(`Nro ${nro}  Serie ${serie}`);
  L.push(fmtDate(nfceData.dataEmissao || new Date()));

  // Ambiente
  if (settings.ambiente !== "producao") {
    L.push("*** AMBIENTE DE HOMOLOGACAO ***");
    L.push("*** SEM VALOR FISCAL ***");
  }

  L.push("__LEFT__");
  L.push(sep);

  // ── Itens ──────────────────────────────────────────────────────────────────
  L.push("__LEFT__");
  const items: any[] = saleData?.items || nfceData?.items || [];
  for (const item of items) {
    const name = item.name || item.xProd || "PRODUTO";
    const isKg = item.unitType === "kg";
    const qty = isKg
      ? (item.quantity / 1000).toFixed(3) + " kg"
      : item.quantity + " un";
    const unitPrice = brl(item.unitPrice);
    const totalItem = brl(item.totalPrice);

    // Linha 1: nome do produto (quebra se necessário)
    const nameLines = wrap(name.toUpperCase(), cols);
    nameLines.forEach((nl) => L.push(nl));

    // Linha 2: qtd × unitPrice = total (alinhado à direita)
    const detail = `${qty} x ${unitPrice} = ${totalItem}`;
    L.push(detail.substring(0, cols).padStart(cols));
    L.push("");
  }

  L.push(sep);

  // ── Totais ─────────────────────────────────────────────────────────────────
  const totalAmount = nfceData?.valorTotal || saleData?.totalAmount || 0;
  L.push(cols2("SUBTOTAL:", brl(totalAmount), cols));

  // ── Pagamentos ─────────────────────────────────────────────────────────────
  const payments: any[] = saleData?.payments || nfceData?.payments || [];
  let totalPaid = 0;
  for (const p of payments) {
    totalPaid += p.amount;
    L.push(cols2(fmtMethod(p.method) + ":", brl(p.amount), cols));
  }

  // ── Total destacado ───────────────────────────────────────────────────────
  L.push(sep);
  L.push("__BOLD_ON__");
  L.push(cols2("TOTAL:", brl(totalAmount), cols));
  L.push("__BOLD_OFF__");

  // ── Troco ─────────────────────────────────────────────────────────────────
  const troco = totalPaid - totalAmount;
  if (troco > 0) {
    L.push(cols2("TROCO:", brl(troco), cols));
  }

  L.push(sep);

  // ── Dados do Consumidor ───────────────────────────────────────────────────
  if (saleData?.customerName || saleData?.customerTaxId) {
    L.push("__LEFT__");
    if (saleData.customerName) L.push("Cliente: " + saleData.customerName.substring(0, cols - 9));
    if (saleData.customerTaxId) {
      const taxLabel = saleData.customerTaxId.replace(/\D/g, "").length === 11 ? "CPF:" : "CNPJ:";
      L.push(taxLabel + " " + saleData.customerTaxId);
    }
    L.push(sep);
  }

  // ── Informações Fiscais ───────────────────────────────────────────────────
  L.push("__CENTER__");
  const chave = nfceData?.chaveAcesso || "";
  if (chave) {
    L.push("Consulte pela Chave de Acesso:");
    fmtChave(chave, cols).forEach((cl) => L.push(cl));
    L.push("");
  }

  // Protocolo de Autorização
  if (nfceData?.protocolo && !nfceData.protocolo.startsWith("SIM")) {
    L.push("Protocolo: " + nfceData.protocolo);
    L.push("");
  }

  // ── QR Code ───────────────────────────────────────────────────────────────
  // (será inserido como bytes raw depois — marcador especial)
  if (nfceData?.qrCode) {
    L.push("__QR:" + nfceData.qrCode + "__");
    L.push("");
    L.push("Consulte em: nfe.fazenda.gov.br");
  }

  L.push(sep);

  // ── Tributos (Lei 12.741/2012) ────────────────────────────────────────────
  L.push("__LEFT__");
  const tribFed  = ((totalAmount * 0.1345) / 100).toFixed(2).replace(".", ",");
  const tribEst  = ((totalAmount * 0.12) / 100).toFixed(2).replace(".", ",");
  const tribInfo = [
    "Trib. aprox. por Lei Fed. 12.741/2012:",
    `Federal: R$ ${tribFed}  Estadual: R$ ${tribEst}`,
    "Municipal: R$ 0,00",
  ];
  tribInfo.forEach((t) => wrap(t, cols).forEach((tl) => L.push(tl)));

  L.push(sep);

  // ── Rodapé ─────────────────────────────────────────────────────────────────
  L.push("__CENTER__");
  L.push("Obrigado pela preferencia!");
  L.push("Volte sempre! :)");
  L.push("");
  L.push("");

  return L;
}

// ─── Converte linhas + marcadores em bytes ESC/POS ────────────────────────────
export function linesToBytes(lines: string[], opts: EscPosOptions = {}): Uint8Array {
  // Cabeçalho do DANFE começa centralizado (marcadores ajustam depois).
  return escPosLinesToBytes(["__CENTER__", ...lines], opts);
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

// ─── Fallback: impressão via window.print() na LARGURA REAL do papel ─────────
// (antes fixo em 58mm/32 colunas mesmo com printerWidth=80mm — corrigido.)
export function printViaWindow(nfceData: any, saleData: any, settings: any): void {
  const mm = paperWidthMm(settings?.printerWidth ?? settings?.paper);
  const lines = buildReceiptLines(nfceData, saleData, settings);
  const plainLines = lines.filter(
    (l) => !l.startsWith("__") || (l.startsWith("__QR:") && l.endsWith("__"))
  ).map((l) => (l.startsWith("__QR:") && l.endsWith("__"))
    ? `[QR Code: ${l.slice(5, -2).substring(0, 40)}...]` : l);

  const htmlContent = `<!DOCTYPE html>
<html><head><meta charset="UTF-8"><title>DANFE NFC-e</title><style>
@media print { @page { margin: 0; size: ${mm}mm auto; } }
body { font-family: 'Courier New', monospace; font-size: ${mm === 80 ? 12 : 10}px;
  width: ${mm}mm; margin: 0; padding: 2mm; white-space: pre; }
</style></head><body>${escapeHtml(plainLines.join("\n"))}</body></html>`;

  const win = window.open("", "_blank", "width=300,height=600");
  if (win) {
    win.document.write(htmlContent);
    win.document.close();
    win.onload = () => { win.print(); win.close(); };
  }
}

// ─── Principal: tenta WebUSB, cai para window.print() ─────────────────────────
export async function printNFCe(
  nfceData: any, saleData: any, settings: any,
): Promise<{ success: boolean; method: "usb" | "window" }> {
  const cols = columnsForPaperWidth(settings?.printerWidth ?? settings?.paper);
  const receiptBytes = linesToBytes(buildReceiptLines(nfceData, saleData, settings), { columns: cols });
  const nav = navigator as any;
  if (nav?.usb) {
    try {
      const { productName } = await sendEscPosViaWebUsb(receiptBytes);
      console.log("[PRINT] Impressão USB concluída:", productName);
      return { success: true, method: "usb" };
    } catch (usbErr: any) {
      if (usbErr?.name !== "NotFoundError") {
        console.warn("[PRINT] USB falhou, usando window.print():", usbErr?.message);
      }
    }
  }
  printViaWindow(nfceData, saleData, settings);
  return { success: true, method: "window" };
}
