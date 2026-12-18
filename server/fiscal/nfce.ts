import { XMLBuilder, XMLParser } from "fast-xml-parser";
import crypto from "crypto";
import https from "https";

// ─── Fiscal NFC-e (65) / NF-e (55) — lote fiscal 18/12/2026 ─────────────────
// Base: main 29c0e3a (pós PR #68 persistência). Sem emissão real neste lote:
// tudo aqui só roda quando a rota fiscal é chamada pelo operador, em
// homologação primeiro. Regras que este arquivo garante:
//  - dhEmi/dhCont/dhEvento sempre em America/Sao_Paulo com offset calculado
//    (nunca o fuso do servidor Cloud Run, que é UTC);
//  - nenhum tributo/alíquota hardcoded: CSOSN/CST e alíquotas vêm do produto
//    ou de settings.taxConfig (configurado com o contador). Faltando
//    configuração obrigatória, lança FISCAL_TAX_NOT_CONFIGURED em vez de
//    emitir com zero/chute (antes: PIS/COFINS 99 zerados, CSOSN 400 fixo,
//    Lei 12.741 com 13,45%/12% inventados no código);
//  - desconto da venda rateado por item em centavos, soma exata;
//  - contingência offline NFC-e tpEmis=9 com dhCont/xJust e QR Code offline;
//  - cancelamento por evento 110111, consulta protocolo/recibo e
//    inutilização de faixa, todos assinados com o A1 e via mTLS.

export class FiscalError extends Error {
  code: string;
  cStat?: string;
  constructor(code: string, message: string, cStat?: string) {
    super(message);
    this.code = code;
    this.cStat = cStat;
  }
}

/** Erros de conexão (antes de qualquer resposta) permitem contingência. */
export function isSefazConnectionError(err: any): boolean {
  const code = String(err?.code || "");
  return ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ECONNRESET", "EPIPE", "ENETUNREACH", "EHOSTUNREACH"].includes(code)
    || /getaddrinfo|connect ECONNREFUSED|socket hang up/i.test(String(err?.message || ""));
}

// ─── Data/hora America/Sao_Paulo ─────────────────────────────────────────────
export function formatDhSP(date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  }).formatToParts(date);
  const p: any = {};
  for (const part of parts) p[part.type] = part.value;
  const hour = p.hour === "24" ? "00" : p.hour;
  const asUTC = Date.UTC(+p.year, +p.month - 1, +p.day, +hour, +p.minute, +p.second);
  const offsetMin = Math.round((asUTC - date.getTime()) / 60000);
  const sign = offsetMin < 0 ? "-" : "+";
  const abs = Math.abs(offsetMin);
  const off = `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
  return `${p.year}-${p.month}-${p.day}T${hour}:${p.minute}:${p.second}${off}`;
}
function aammSP(date = new Date()): string {
  const dh = formatDhSP(date);
  return dh.substring(2, 4) + dh.substring(5, 7);
}

// ─── Configuração tributária (settings.taxConfig, JSON) ──────────────────────
// { icms:{csosn?,cst?,aliquota?,pCredSN?,pRedBC?,fcpAliquota?,st?{...}},
//   pis:{cst,aliquota?}, cofins:{cst,aliquota?}, ipi:{cst,aliquota?},
//   totTrib:{federal?,estadual?,municipal?}, endpoints:{...}, nfeEndpoints:{...} }
// Alíquotas em percentual (18 = 18%). Produto sobrescreve padrão da empresa.
export function parseTaxConfig(settings: any): any {
  const raw = settings?.taxConfig;
  if (!raw) return {};
  if (typeof raw === "object") return raw;
  try { return JSON.parse(String(raw)); } catch {
    throw new FiscalError("FISCAL_TAX_CONFIG_INVALID", "taxConfig fiscal não é JSON válido. Corrija em Fiscal > Tributos.");
  }
}
function numOrUndef(v: any): number | undefined {
  if (v === null || v === undefined || v === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}
function requireAliquota(value: number | undefined, label: string, itemName: string): number {
  if (value === undefined)
    throw new FiscalError("FISCAL_TAX_NOT_CONFIGURED",
      `${label} não configurada para "${itemName}". Configure no produto ou em Fiscal > Tributos (com o contador) — o sistema não inventa alíquota.`);
  if (value < 0 || value > 100)
    throw new FiscalError("FISCAL_TAX_CONFIG_INVALID", `${label} inválida (${value}%) para "${itemName}".`);
  return value;
}
const money = (cents: number) => (Math.round(cents) / 100).toFixed(2);
const pct = (v: number) => v.toFixed(4).replace(/0+$/, "").replace(/\.$/, ".00");

// ─── Chave de Acesso (44 dígitos, DV Módulo 11) ──────────────────────────────
export function generateChaveAcesso(
  settings: any, nNF: number,
  opts: { modelo?: "65" | "55"; serie?: number; tpEmis?: string; dhEmi?: Date } = {},
) {
  const cUF = String(settings.codigoIbge || "").replace(/\D/g, "").substring(0, 2);
  if (cUF.length !== 2) throw new FiscalError("FISCAL_CONFIG_INVALID", "Código IBGE inválido para chave fiscal");
  const CNPJ = String(settings.cnpj || "").replace(/\D/g, "");
  if (CNPJ.length !== 14) throw new FiscalError("FISCAL_CONFIG_INVALID", "CNPJ inválido para chave fiscal");
  const modelo = opts.modelo || "65";
  const serie = String(opts.serie ?? settings.serieNfce ?? 1).padStart(3, "0");
  if (!/^\d{3}$/.test(serie) || serie === "000") throw new FiscalError("FISCAL_CONFIG_INVALID", `Série fiscal inválida: ${serie}`);
  if (!Number.isInteger(nNF) || nNF < 1 || nNF > 999999999)
    throw new FiscalError("FISCAL_CONFIG_INVALID", `Número fiscal inválido: ${nNF}`);
  const numero = String(nNF).padStart(9, "0");
  const tpEmis = opts.tpEmis || "1";
  let cNF = crypto.randomInt(10000000, 100000000);
  if (cNF === nNF) cNF = cNF === 99999999 ? 10000000 : cNF + 1;
  const base = `${cUF}${aammSP(opts.dhEmi)}${CNPJ}${modelo}${serie}${numero}${tpEmis}${cNF}`;
  let soma = 0, peso = 2;
  for (let i = base.length - 1; i >= 0; i--) { soma += parseInt(base[i]) * peso; peso = peso === 9 ? 2 : peso + 1; }
  const resto = soma % 11;
  const dv = resto === 0 || resto === 1 ? 0 : 11 - resto;
  if (base.length !== 43) throw new FiscalError("FISCAL_CONFIG_INVALID", `Chave fiscal inválida (${base.length + 1} dígitos)`);
  return base + dv;
}

// ─── Tributos por item (produto > taxConfig da empresa > erro claro) ─────────
interface ItemTax {
  imposto: any; vBC: number; vICMS: number; vBCST: number; vST: number;
  vFCP: number; vPIS: number; vCOFINS: number; vIPI: number; vTotTrib: number;
}
function resolveItemTax(item: any, settings: any, cfg: any, baseCents: number): ItemTax {
  const regime = String(settings.regimeTributario || "1");
  const simples = regime === "1" || regime === "2";
  const name = item.name || item.xProd || `item ${item.itemId ?? ""}`;
  const orig = String(item.icmsOrigem ?? cfg.icms?.origem ?? 0);
  const out: ItemTax = { imposto: {}, vBC: 0, vICMS: 0, vBCST: 0, vST: 0, vFCP: 0, vPIS: 0, vCOFINS: 0, vIPI: 0, vTotTrib: 0 };
  const fcpAliq = numOrUndef(item.fcpAliquota ?? cfg.icms?.fcpAliquota);
  const addFcp = (group: any) => {
    if (fcpAliq && fcpAliq > 0) {
      out.vFCP = Math.round(baseCents * fcpAliq / 100);
      group.pFCP = pct(fcpAliq); group.vFCP = money(out.vFCP);
    }
  };
  const stFields = (group: any) => {
    const st = cfg.icms?.st || {};
    const pMVAST = requireAliquota(numOrUndef(item.icmsStMva ?? st.pMVAST), "MVA do ICMS-ST", name);
    const pICMSST = requireAliquota(numOrUndef(item.icmsStAliquota ?? st.pICMSST), "Alíquota do ICMS-ST", name);
    const pRedBCST = numOrUndef(st.pRedBCST);
    let vBCST = Math.round(baseCents * (1 + pMVAST / 100));
    if (pRedBCST) vBCST = Math.round(vBCST * (1 - pRedBCST / 100));
    out.vBCST = vBCST;
    out.vST = Math.max(0, Math.round(vBCST * pICMSST / 100) - out.vICMS);
    group.modBCST = String(st.modBCST ?? "4");
    group.pMVAST = pct(pMVAST);
    if (pRedBCST) group.pRedBCST = pct(pRedBCST);
    group.vBCST = money(vBCST); group.pICMSST = pct(pICMSST); group.vICMSST = money(out.vST);
    const pFCPST = numOrUndef(st.pFCPST);
    if (pFCPST && pFCPST > 0) { group.vBCFCPST = money(vBCST); group.pFCPST = pct(pFCPST); group.vFCPST = money(Math.round(vBCST * pFCPST / 100)); }
  };

  let icmsGroup: any;
  if (simples) {
    const csosn = String(item.icmsSituacaoTributaria || cfg.icms?.csosn || "").trim();
    if (!csosn) throw new FiscalError("FISCAL_TAX_NOT_CONFIGURED",
      `CSOSN não configurado para "${name}" (Simples Nacional). Configure no produto ou em Fiscal > Tributos — sem CSOSN presumido.`);
    if (csosn === "101") {
      const pCredSN = requireAliquota(numOrUndef(item.icmsAliquota ?? cfg.icms?.pCredSN), "Alíquota de crédito do Simples (CSOSN 101)", name);
      icmsGroup = { ICMSSN101: { orig, CSOSN: csosn, pCredSN: pct(pCredSN), vCredSN: money(Math.round(baseCents * pCredSN / 100)) } };
    } else if (["102", "103", "300", "400"].includes(csosn)) {
      icmsGroup = { ICMSSN102: { orig, CSOSN: csosn } };
    } else if (csosn === "201" || csosn === "202" || csosn === "203") {
      const inner: any = { orig, CSOSN: csosn };
      stFields(inner);
      if (csosn === "201") {
        const pCredSN = requireAliquota(numOrUndef(cfg.icms?.pCredSN), "Alíquota de crédito do Simples (CSOSN 201)", name);
        inner.pCredSN = pct(pCredSN); inner.vCredSN = money(Math.round(baseCents * pCredSN / 100));
      }
      icmsGroup = { [`ICMSSN${csosn}`]: inner };
    } else if (csosn === "500") {
      icmsGroup = { ICMSSN500: { orig, CSOSN: csosn } };
    } else if (csosn === "900") {
      const aliq = requireAliquota(numOrUndef(item.icmsAliquota ?? cfg.icms?.aliquota), "Alíquota ICMS (CSOSN 900)", name);
      out.vBC = baseCents; out.vICMS = Math.round(baseCents * aliq / 100);
      const inner: any = { orig, CSOSN: csosn, modBC: "3", vBC: money(baseCents), pICMS: pct(aliq), vICMS: money(out.vICMS) };
      addFcp(inner);
      icmsGroup = { ICMSSN900: inner };
    } else {
      throw new FiscalError("FISCAL_TAX_UNSUPPORTED", `CSOSN ${csosn} não suportado para "${name}". Suportados: 101,102,103,201,202,203,300,400,500,900.`);
    }
  } else {
    const rawCst = item.icmsSituacaoTributaria || cfg.icms?.cst;
    if (!rawCst) throw new FiscalError("FISCAL_TAX_NOT_CONFIGURED",
      `CST ICMS não configurado para "${name}" (Regime Normal). Configure no produto ou em Fiscal > Tributos.`);
    const cst = String(rawCst).trim().padStart(2, "0");
    const aliq = () => requireAliquota(numOrUndef(item.icmsAliquota ?? cfg.icms?.aliquota), `Alíquota ICMS (CST ${cst})`, name);
    if (["00", "20", "51", "90"].includes(cst)) {
      const a = aliq();
      let bc = baseCents; const inner: any = { orig, CST: cst, modBC: "3" };
      if (cst === "20" || cst === "90") {
        const pRedBC = numOrUndef(item.icmsReducaoBc ?? cfg.icms?.pRedBC);
        if (cst === "20" && pRedBC === undefined)
          throw new FiscalError("FISCAL_TAX_NOT_CONFIGURED", `Redução de base ICMS (CST 20) não configurada para "${name}".`);
        if (pRedBC) { inner.pRedBC = pct(pRedBC); bc = Math.round(baseCents * (1 - pRedBC / 100)); }
      }
      out.vBC = bc; out.vICMS = Math.round(bc * a / 100);
      inner.vBC = money(bc); inner.pICMS = pct(a); inner.vICMS = money(out.vICMS);
      if (cst === "51") {
        const pDif = numOrUndef(cfg.icms?.pDif);
        if (pDif) {
          const dif = Math.round(out.vICMS * pDif / 100);
          inner.pDif = pct(pDif); inner.vICMSDif = money(dif); inner.vICMSOp = money(out.vICMS);
          out.vICMS -= dif; inner.vICMS = money(out.vICMS);
        }
      }
      addFcp(inner);
      if (cst === "90" && cfg.icms?.st) stFields(inner);
      icmsGroup = { [`ICMS${cst}`]: inner };
    } else if (["10", "30", "70"].includes(cst)) {
      const inner: any = { orig, CST: cst };
      if (cst !== "30") {
        const a = aliq(); let bc = baseCents;
        if (cst === "70") {
          const pRedBC = numOrUndef(cfg.icms?.pRedBC);
          if (pRedBC) { bc = Math.round(baseCents * (1 - pRedBC / 100)); inner.pRedBC = pct(pRedBC); }
        }
        out.vBC = bc; out.vICMS = Math.round(bc * a / 100);
        inner.modBC = "3"; inner.vBC = money(bc); inner.pICMS = pct(a); inner.vICMS = money(out.vICMS); addFcp(inner);
      }
      stFields(inner);
      icmsGroup = { [`ICMS${cst}`]: inner };
    } else if (["40", "41", "50"].includes(cst)) {
      const inner: any = { orig, CST: cst };
      const vDeson = numOrUndef(cfg.icms?.vICMSDeson);
      if (vDeson) { inner.vICMSDeson = money(Math.round(vDeson * 100)); inner.motDesICMS = String(cfg.icms?.motDesICMS || "9"); }
      icmsGroup = { ICMS40: inner };
    } else if (cst === "60") {
      icmsGroup = { ICMS60: { orig, CST: cst } };
    } else {
      throw new FiscalError("FISCAL_TAX_UNSUPPORTED", `CST ICMS ${cst} não suportado para "${name}". Suportados: 00,10,20,30,40,41,50,51,60,70,90.`);
    }
  }

  const pisCofins = (kind: "pis" | "cofins") => {
    const label = kind.toUpperCase();
    const rawCst = item[`${kind}Cst`] || cfg[kind]?.cst;
    if (!rawCst)
      throw new FiscalError("FISCAL_TAX_NOT_CONFIGURED",
        `CST ${label} não configurado para "${name}". Configure em Fiscal > Tributos (ex.: Simples costuma usar CST 49 com alíquota 0 explícita, conforme o contador).`);
    const cst = String(rawCst).trim().padStart(2, "0");
    const groupName = kind === "pis" ? "PIS" : "COFINS";
    const pField = kind === "pis" ? "pPIS" : "pCOFINS";
    const vField = kind === "pis" ? "vPIS" : "vCOFINS";
    if (["04", "05", "06", "07", "08", "09"].includes(cst))
      return { [groupName]: { [`${groupName}NT`]: { CST: cst } }, valor: 0 };
    if (cst === "03")
      throw new FiscalError("FISCAL_TAX_UNSUPPORTED", `CST ${label} 03 (por quantidade) não suportado para "${name}".`);
    const aliq = requireAliquota(numOrUndef(item[`${kind}Aliquota`] ?? cfg[kind]?.aliquota), `Alíquota ${label} (CST ${cst})`, name);
    const valor = Math.round(baseCents * aliq / 100);
    const innerName = ["01", "02"].includes(cst) ? `${groupName}Aliq` : `${groupName}Outr`;
    return { [groupName]: { [innerName]: { CST: cst, vBC: money(baseCents), [pField]: pct(aliq), [vField]: money(valor) } }, valor };
  };
  const pis = pisCofins("pis"); out.vPIS = pis.valor;
  const cofins = pisCofins("cofins"); out.vCOFINS = cofins.valor;

  let ipiGroup: any = undefined;
  const ipiCst = String(item.ipiCst || cfg.ipi?.cst || "").trim();
  if (ipiCst) {
    if (["50", "51", "52", "53", "54", "55"].includes(ipiCst)) {
      const aliq = requireAliquota(numOrUndef(item.ipiAliquota ?? cfg.ipi?.aliquota), `Alíquota IPI (CST ${ipiCst})`, name);
      out.vIPI = Math.round(baseCents * aliq / 100);
      ipiGroup = { IPITrib: { CST: ipiCst, vBC: money(baseCents), pIPI: pct(aliq), vIPI: money(out.vIPI) } };
    } else {
      ipiGroup = { IPINT: { CST: ipiCst } };
    }
  }

  const tt = cfg.totTrib || {};
  const hasTotTrib = (item.totTribAliquota !== undefined && item.totTribAliquota !== null)
    || tt.federal !== undefined || tt.estadual !== undefined || tt.municipal !== undefined;
  if (hasTotTrib) {
    const ttAliq = numOrUndef(item.totTribAliquota)
      ?? ((numOrUndef(tt.federal) || 0) + (numOrUndef(tt.estadual) || 0) + (numOrUndef(tt.municipal) || 0));
    out.vTotTrib = Math.round(baseCents * ttAliq / 100);
  }

  out.imposto = {
    ...(hasTotTrib ? { vTotTrib: money(out.vTotTrib) } : {}),
    ICMS: icmsGroup,
    ...(ipiGroup ? { IPI: ipiGroup } : {}),
    PIS: pis.PIS, COFINS: cofins.COFINS,
  };
  return out;
}

// ─── Geração do XML (NFC-e 65 e desenho mínimo NF-e 55) ──────────────────────
export interface GenerateOpts {
  modelo?: "65" | "55"; serie?: number; tpEmis?: string;
  dhEmi?: Date; dhCont?: Date; xJust?: string;
}
export function generateNFCeXML(sale: any, items: any[], settings: any, nNF: number, chave: string, opts: GenerateOpts = {}) {
  const modelo = opts.modelo || "65";
  const tpEmis = opts.tpEmis || "1";
  if (!items?.length) throw new FiscalError("FISCAL_NO_ITEMS", "Venda sem itens para emissão fiscal.");
  if (modelo === "65" && tpEmis === "9" && !(opts.xJust && opts.xJust.trim().length >= 15))
    throw new FiscalError("FISCAL_CONTINGENCY_JUST_REQUIRED", "Contingência offline exige justificativa (xJust) com pelo menos 15 caracteres.");
  const cfg = parseTaxConfig(settings);
  const builder = new XMLBuilder({ ignoreAttributes: false, attributeNamePrefix: "@_", format: false, suppressEmptyNode: true });

  const grossCents = items.reduce((s: number, i: any) => s + Math.round(Number(i.totalPrice || 0)), 0);
  const discountCents = Math.max(0, Math.min(Math.round(Number(sale.discountAmount ?? (grossCents - sale.totalAmount))), grossCents));
  let allocated = 0;
  const itemDiscounts = items.map((item: any, idx: number) => {
    const v = idx === items.length - 1 ? discountCents - allocated
      : (grossCents ? Math.round(discountCents * Number(item.totalPrice || 0) / grossCents) : 0);
    allocated += v; return v;
  });
  const vNFCents = grossCents - discountCents;
  if (Math.round(Number(sale.totalAmount)) !== vNFCents)
    throw new FiscalError("FISCAL_TOTAL_MISMATCH",
      `Total da venda (${money(sale.totalAmount)}) difere de itens - desconto (${money(vNFCents)}). Corrija a venda antes de emitir — XML não sai divergente.`);

  const taxes = items.map((item: any, idx: number) =>
    resolveItemTax(item, settings, cfg, Math.max(0, Math.round(Number(item.totalPrice || 0)) - itemDiscounts[idx])));
  const sum = (k: keyof ItemTax) => taxes.reduce((s, t) => s + (t[k] as number), 0);
  const dhEmi = formatDhSP(opts.dhEmi || new Date());
  const ufEmit = String(settings.uf || "").toUpperCase();
  const ufDest = String(sale.customerState || ufEmit).toUpperCase();
  const destDoc = String(sale.customerTaxId || "").replace(/\D/g, "");
  if (modelo === "55") {
    if (!destDoc) throw new FiscalError("FISCAL_NFE_DEST_REQUIRED", "NF-e modelo 55 exige destinatário com CPF/CNPJ.");
    if (!sale.customerAddress || !sale.customerCity || !sale.customerZip)
      throw new FiscalError("FISCAL_NFE_DEST_REQUIRED", "NF-e modelo 55 exige endereço completo do destinatário (logradouro, município, CEP).");
  }

  const infNFeObj = {
    infNFe: {
      "@_Id": `NFe${chave}`,
      "@_versao": "4.00",
      ide: {
        cUF: String(settings.codigoIbge).substring(0, 2),
        cNF: chave.substring(35, 43),
        natOp: "VENDA DE MERCADORIA",
        mod: modelo,
        serie: opts.serie ?? (modelo === "55" ? (settings.serieNfe ?? 1) : settings.serieNfce),
        nNF, dhEmi, tpNF: "1",
        idDest: modelo === "55" && ufDest !== ufEmit ? "2" : "1",
        cMunFG: settings.codigoIbge,
        tpImp: modelo === "55" ? "1" : "4",
        tpEmis,
        cDV: chave.substring(43, 44),
        tpAmb: settings.ambiente === "producao" ? "1" : "2",
        finNFe: "1", indFinal: "1",
        indPres: modelo === "55" ? "2" : "1",
        procEmi: "0", verProc: "1.0.0",
        ...(tpEmis === "9" ? { dhCont: formatDhSP(opts.dhCont || opts.dhEmi || new Date()), xJust: opts.xJust!.trim().substring(0, 256) } : {}),
      },
      emit: {
        CNPJ: String(settings.cnpj).replace(/\D/g, ""),
        xNome: settings.razaoSocial,
        ...(settings.nomeFantasia ? { xFant: settings.nomeFantasia } : {}),
        enderEmit: {
          xLgr: settings.logradouro, nro: settings.numero || "S/N",
          ...(settings.complemento ? { xCpl: settings.complemento } : {}),
          xBairro: settings.bairro, cMun: settings.codigoIbge, xMun: settings.municipio,
          UF: ufEmit, CEP: String(settings.cep).replace(/\D/g, ""),
          cPais: "1058", xPais: "BRASIL",
          ...(settings.telefone ? { fone: String(settings.telefone).replace(/\D/g, "") } : {}),
        },
        IE: String(settings.inscricaoEstadual).replace(/\D/g, ""),
        CRT: settings.regimeTributario || "1",
      },
      ...(destDoc ? {
        dest: {
          ...(destDoc.length === 11 ? { CPF: destDoc } : { CNPJ: destDoc }),
          ...(sale.customerName ? { xNome: sale.customerName } : {}),
          ...(modelo === "55" ? {
            enderDest: {
              xLgr: sale.customerAddress, nro: sale.customerNumber || "S/N",
              xBairro: sale.customerDistrict || "CENTRO",
              cMun: sale.customerIbge || settings.codigoIbge,
              xMun: sale.customerCity, UF: ufDest,
              CEP: String(sale.customerZip).replace(/\D/g, ""),
              cPais: "1058", xPais: "BRASIL",
            },
          } : {}),
          indIEDest: sale.customerIe ? "1" : "9",
          ...(sale.customerIe ? { IE: String(sale.customerIe).replace(/\D/g, "") } : {}),
          ...(sale.customerEmail ? { email: sale.customerEmail } : {}),
        },
      } : {}),
      det: items.map((item: any, index: number) => {
        if (!item.ncm || !item.cfop)
          throw new FiscalError("FISCAL_TAX_NOT_CONFIGURED",
            `Item "${item.name || item.itemId}" sem NCM/CFOP. Cadastre no produto — sem fallback 00000000/5102.`);
        return {
          "@_nItem": index + 1,
          prod: {
            cProd: String(item.cProd ?? item.itemId),
            cEAN: item.barcode || "SEM GTIN",
            xProd: item.name || item.xProd || "PRODUTO",
            NCM: String(item.ncm).replace(/\D/g, "").padStart(8, "0"),
            ...(item.cest ? { CEST: String(item.cest).replace(/\D/g, "").padStart(7, "0") } : {}),
            CFOP: String(item.cfop).replace(/\D/g, ""),
            uCom: item.unitType === "kg" ? "KG" : "UN",
            qCom: (item.unitType === "kg" ? item.quantity / 1000 : item.quantity).toFixed(4),
            vUnCom: (item.unitPrice / 100).toFixed(10),
            vProd: money(item.totalPrice),
            cEANTrib: item.barcode || "SEM GTIN",
            uTrib: item.unitType === "kg" ? "KG" : "UN",
            qTrib: (item.unitType === "kg" ? item.quantity / 1000 : item.quantity).toFixed(4),
            vUnTrib: (item.unitPrice / 100).toFixed(10),
            ...(itemDiscounts[index] > 0 ? { vDesc: money(itemDiscounts[index]) } : {}),
            indTot: "1",
          },
          imposto: taxes[index].imposto,
        };
      }),
      total: {
        ICMSTot: {
          vBC: money(sum("vBC")), vICMS: money(sum("vICMS")), vICMSDeson: "0.00",
          vFCP: money(sum("vFCP")), vBCST: money(sum("vBCST")), vST: money(sum("vST")),
          vFCPST: "0.00", vFCPSTRet: "0.00",
          vProd: money(grossCents), vFrete: "0.00", vSeg: "0.00",
          vDesc: money(discountCents), vII: "0.00", vIPI: money(sum("vIPI")), vIPIDevol: "0.00",
          vPIS: money(sum("vPIS")), vCOFINS: money(sum("vCOFINS")), vOutro: "0.00",
          vNF: money(vNFCents),
          ...(sum("vTotTrib") > 0 ? { vTotTrib: money(sum("vTotTrib")) } : {}),
        },
      },
      transp: { modFrete: "9" },
      pag: {
        detPag: (sale.payments || []).map((p: any) => ({
          indPag: "0",
          tPag: p.method === "cash" ? "01" : p.method === "card" ? "03" : p.method === "pix" ? "17"
            : p.method === "credit_internal" ? "05" : "99",
          vPag: money(p.amount),
        })),
        ...((() => {
          const paid = (sale.payments || []).reduce((s: number, p: any) => s + Number(p.amount || 0), 0);
          return paid > vNFCents ? { vTroco: money(paid - vNFCents) } : {};
        })()),
      },
      ...(sum("vTotTrib") > 0 ? {
        infAdic: {
          infCpl: `Valor aproximado dos tributos: R$ ${money(sum("vTotTrib"))} conforme Lei Federal 12.741/2012 (alíquotas configuradas em Fiscal > Tributos).`,
        },
      } : {}),
    },
  };
  const innerXml = builder.build(infNFeObj);
  return `<?xml version="1.0" encoding="UTF-8"?><NFe xmlns="http://www.portalfiscal.inf.br/nfe">${innerXml}</NFe>`;
}
/** Desenho mínimo NF-e 55: mesmo núcleo, destinatário/endereço obrigatórios.
 *  DANFE, transporte, CC-e e manifestação NÃO estão implementados (lacuna). */
export function generateNFe55XML(sale: any, items: any[], settings: any, nNF: number, chave: string, opts: GenerateOpts = {}) {
  return generateNFCeXML(sale, items, settings, nNF, chave, { ...opts, modelo: "55" });
}

// ─── Certificado A1: inspeção/validação (upload) ─────────────────────────────
export interface CertInfo {
  titular: string; emissor: string; serial: string;
  validoDe: string; validoAte: string; expirado: boolean; diasRestantes: number;
  cnpjTitular: string | null;
}
async function loadPfx(settingsOrPfx: any, senha?: string) {
  const forge = (await import("node-forge")).default;
  const pfxBase64 = typeof settingsOrPfx === "string" ? settingsOrPfx : settingsOrPfx?.certificadoA1;
  const password = senha ?? settingsOrPfx?.certificadoSenha;
  if (!pfxBase64 || !password)
    throw new FiscalError("FISCAL_CERT_REQUIRED", "Certificado A1 e senha são obrigatórios.");
  try {
    const pfxDer = Buffer.from(String(pfxBase64).replace(/\s/g, ""), "base64").toString("binary");
    const pfxObj = forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(pfxDer), false, password);
    const keyBag = pfxObj.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[forge.pki.oids.pkcs8ShroudedKeyBag]?.[0]
      || pfxObj.getBags({ bagType: forge.pki.oids.keyBag })[forge.pki.oids.keyBag]?.[0];
    const certBag = pfxObj.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag]?.[0];
    if (!keyBag?.key) throw new FiscalError("FISCAL_CERT_INVALID", "Chave privada não encontrada no PFX (arquivo não é um A1 válido?).");
    if (!certBag?.cert) throw new FiscalError("FISCAL_CERT_INVALID", "Certificado público não encontrado no PFX.");
    return { forge, keyBag: { key: keyBag.key! }, certBag: { cert: certBag.cert! } };
  } catch (err: any) {
    if (err instanceof FiscalError) throw err;
    throw new FiscalError("FISCAL_CERT_INVALID", "Não foi possível abrir o certificado: arquivo corrompido ou senha incorreta.");
  }
}
export async function inspectCertificateA1(pfxBase64: string, senha: string): Promise<CertInfo> {
  const { certBag } = await loadPfx(pfxBase64, senha);
  const cert = certBag.cert;
  const cn = cert.subject.getField("CN")?.value || "";
  const issuerCn = cert.issuer.getField("CN")?.value || "";
  const digits = String(cn).replace(/\D/g, "");
  const cnpjTitular = digits.length >= 14 ? digits.slice(-14) : null;
  const now = Date.now();
  const notAfter = cert.validity.notAfter.getTime();
  return {
    titular: cn, emissor: issuerCn, serial: String(cert.serialNumber || ""),
    validoDe: cert.validity.notBefore.toISOString(), validoAte: cert.validity.notAfter.toISOString(),
    expirado: notAfter < now, diasRestantes: Math.floor((notAfter - now) / 86400000),
    cnpjTitular,
  };
}

// ─── Assinatura XMLDSig genérica (infNFe / infEvento / infInut) ──────────────
export async function signFiscalXml(xml: string, settings: any, infTag: "infNFe" | "infEvento" | "infInut"): Promise<string> {
  if (!settings.certificadoA1 || !settings.certificadoSenha) {
    if (settings.ambiente === "homologacao" && infTag === "infNFe") {
      console.warn("[FISCAL] Sem certificado A1 — XML não assinado (homologação/simulado)");
      return xml;
    }
    throw new FiscalError("FISCAL_CERT_REQUIRED", "Certificado A1 e senha são obrigatórios para assinar documento/evento fiscal.");
  }
  const info = await inspectCertificateA1(settings.certificadoA1, settings.certificadoSenha);
  if (info.expirado)
    throw new FiscalError("FISCAL_CERT_EXPIRED", `Certificado A1 expirado em ${info.validoAte}. Renove e faça novo upload em Fiscal > Certificado.`);
  const { forge, keyBag, certBag } = await loadPfx(settings);
  const { SignedXml } = await import("xml-crypto");
  const privateKeyPem = forge.pki.privateKeyToPem(keyBag.key);
  const certPem = forge.pki.certificateToPem(certBag.cert);
  const certBase64 = forge.util.encode64(forge.asn1.toDer(forge.pki.certificateToAsn1(certBag.cert)).getBytes());
  const sig = new SignedXml({
    privateKey: privateKeyPem, publicCert: certPem,
    canonicalizationAlgorithm: "http://www.w3.org/TR/2001/REC-xml-c14n-20010315",
    signatureAlgorithm: "http://www.w3.org/2000/09/xmldsig#rsa-sha1",
  });
  sig.addReference({
    xpath: `//*[local-name(.)='${infTag}']`,
    digestAlgorithm: "http://www.w3.org/2000/09/xmldsig#sha1",
    transforms: ["http://www.w3.org/2000/09/xmldsig#enveloped-signature", "http://www.w3.org/TR/2001/REC-xml-c14n-20010315"],
  });
  (sig as any).keyInfoProvider = {
    getKeyInfo: () => `<X509Data><X509Certificate>${certBase64}</X509Certificate></X509Data>`,
    getKey: () => Buffer.from(privateKeyPem),
  };
  sig.computeSignature(xml, { location: { reference: `//*[local-name(.)='${infTag}']`, action: "after" } });
  return sig.getSignedXml();
}
export async function signXML(xml: string, settings: any): Promise<string> {
  return signFiscalXml(xml, settings, "infNFe");
}

// ─── Endpoints SEFAZ ─────────────────────────────────────────────────────────
// Autorização NFC-e por UF (tabela existente na main). Demais serviços
// derivados trocando o nome do serviço na URL (padrão SP confirmado no portal
// SEFAZ/SP; outras UFs validar em homologação, sobrescrevíveis em
// taxConfig.endpoints). UF fora da tabela NÃO cai mais em SP: erro claro.
const SEFAZ_AUTORIZACAO_NFCE: Record<string, { hom: string; prod: string }> = {
  SP: { hom: "https://homologacao.nfce.fazenda.sp.gov.br/ws/NFeAutorizacao4.asmx", prod: "https://nfce.fazenda.sp.gov.br/ws/NFeAutorizacao4.asmx" },
  MG: { hom: "https://hnfce.fazenda.mg.gov.br/nfce/services/NFeAutorizacao4", prod: "https://nfce.fazenda.mg.gov.br/nfce/services/NFeAutorizacao4" },
  RJ: { hom: "https://homologacao.nfe2.fazenda.rj.gov.br/nfce/NFeAutorizacao4", prod: "https://nfe2.fazenda.rj.gov.br/nfce/NFeAutorizacao4" },
  RS: { hom: "https://nfce-homologacao.sefazrs.rs.gov.br/ws/NfeAutorizacao/NFeAutorizacao4.asmx", prod: "https://nfce.sefazrs.rs.gov.br/ws/NfeAutorizacao/NFeAutorizacao4.asmx" },
  PR: { hom: "https://homologacao.nfce.sefa.pr.gov.br/nfce/NFeAutorizacao4", prod: "https://nfce.sefa.pr.gov.br/nfce/NFeAutorizacao4" },
  SC: { hom: "https://homologacao.nfe.sef.sc.gov.br/ws/NFeAutorizacao4/NFeAutorizacao4.asmx", prod: "https://nfe.sef.sc.gov.br/ws/NFeAutorizacao4/NFeAutorizacao4.asmx" },
  BA: { hom: "https://hnfce.sefaz.ba.gov.br/ws/NFeAutorizacao4.asmx", prod: "https://nfce.sefaz.ba.gov.br/ws/NFeAutorizacao4.asmx" },
  GO: { hom: "https://homologacao.sefaz.go.gov.br/nfeweb/services/NFeAutorizacao4", prod: "https://nfe.sefaz.go.gov.br/nfeweb/services/NFeAutorizacao4" },
  MT: { hom: "https://homologacao.sefaz.mt.gov.br/nfcews/services/NFeAutorizacao4", prod: "https://nfce.sefaz.mt.gov.br/nfcews/services/NFeAutorizacao4" },
  MS: { hom: "https://homologacao.nfce.sefaz.ms.gov.br/ws/NFeAutorizacao4.asmx", prod: "https://nfce.sefaz.ms.gov.br/ws/NFeAutorizacao4.asmx" },
  ES: { hom: "https://homologacao.nfe.sefaz.es.gov.br/nfce/NFeAutorizacao4", prod: "https://nfe.sefaz.es.gov.br/nfce/NFeAutorizacao4" },
  CE: { hom: "https://nfce.sefaz.ce.gov.br/nfce/services/NFeAutorizacao4", prod: "https://nfce.sefaz.ce.gov.br/nfce/services/NFeAutorizacao4" },
  PE: { hom: "https://nfcehomolog.sefaz.pe.gov.br/nfce-service/services/NFeAutorizacao4", prod: "https://nfce.sefaz.pe.gov.br/nfce-service/services/NFeAutorizacao4" },
  AM: { hom: "https://hom.sefazvirtual.fazenda.gov.br/NFeAutorizacao4/NFeAutorizacao4.asmx", prod: "https://nfe.fazenda.gov.br/NFeAutorizacao4/NFeAutorizacao4.asmx" },
  PA: { hom: "https://hom.sefazvirtual.fazenda.gov.br/NFeAutorizacao4/NFeAutorizacao4.asmx", prod: "https://nfe.fazenda.gov.br/NFeAutorizacao4/NFeAutorizacao4.asmx" },
};
// NF-e 55: só SP confirmado (portal SEFAZ/SP). Outra UF exige taxConfig.nfeEndpoints.
const SEFAZ_AUTORIZACAO_NFE: Record<string, { hom: string; prod: string }> = {
  SP: { hom: "https://homologacao.nfe.fazenda.sp.gov.br/ws/nfeautorizacao4.asmx", prod: "https://nfe.fazenda.sp.gov.br/ws/nfeautorizacao4.asmx" },
};
export type SefazService = "autorizacao" | "evento" | "consulta" | "recibo" | "inutilizacao" | "status";
const SERVICE_NAME: Record<SefazService, string> = {
  autorizacao: "NFeAutorizacao4", evento: "NFeRecepcaoEvento4", consulta: "NFeConsultaProtocolo4",
  recibo: "NFeRetAutorizacao4", inutilizacao: "NFeInutilizacao4", status: "NFeStatusServico4",
};
export function sefazEndpoint(settings: any, service: SefazService, modelo: "65" | "55" = "65"): string {
  const cfg = parseTaxConfig(settings);
  const override = (modelo === "55" ? cfg.nfeEndpoints : cfg.endpoints)?.[service];
  const isHom = settings.ambiente !== "producao";
  if (override) return typeof override === "string" ? override : (isHom ? override.hom : override.prod);
  const uf = String(settings.uf || "").toUpperCase();
  const base = (modelo === "55" ? SEFAZ_AUTORIZACAO_NFE : SEFAZ_AUTORIZACAO_NFCE)[uf];
  if (!base)
    throw new FiscalError("FISCAL_ENDPOINT_NOT_CONFIGURED",
      `Endpoint SEFAZ ${modelo === "55" ? "NF-e" : "NFC-e"} não cadastrado para UF ${uf || "(vazia)"}. Configure em Fiscal > Tributos > endpoints (taxConfig) com a URL oficial da UF.`);
  const url = isHom ? base.hom : base.prod;
  if (service === "autorizacao") return url;
  const svc = SERVICE_NAME[service];
  return url
    .replace(/NFeAutorizacao4/g, svc)
    .replace(/nfeautorizacao4/g, svc.toLowerCase())
    .replace(/NfeAutorizacao/g, svc.replace("NFe", "Nfe"));
}

function httpsPost(url: string, body: string, options: { key?: string; cert?: string }): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = https.request({
      hostname: parsed.hostname, port: parsed.port || 443,
      path: parsed.pathname + parsed.search, method: "POST",
      headers: { "Content-Type": "application/soap+xml; charset=utf-8", "Content-Length": Buffer.byteLength(body, "utf8"), SOAPAction: "" },
      key: options.key, cert: options.cert,
      rejectUnauthorized: true,
      timeout: 30000,
    }, (res) => {
      let data = ""; res.setEncoding("utf8");
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode || 0, body: data }));
    });
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy();
      const e: any = new FiscalError("FISCAL_SEFAZ_TIMEOUT", "Timeout na conexão com SEFAZ (30s). A nota pode ter sido processada: consulte pelo protocolo/chave antes de reemitir.");
      e.code = "FISCAL_SEFAZ_TIMEOUT"; reject(e);
    });
    req.write(body, "utf8"); req.end();
  });
}

async function soapCall(settings: any, service: SefazService, dadosXml: string, modelo: "65" | "55" = "65"): Promise<any> {
  const url = sefazEndpoint(settings, service, modelo);
  const { forge, keyBag, certBag } = await loadPfx(settings);
  const privateKeyPem = forge.pki.privateKeyToPem(keyBag.key);
  const certPem = forge.pki.certificateToPem(certBag.cert);
  const svc = SERVICE_NAME[service];
  const cUF = String(settings.codigoIbge || "").substring(0, 2);
  const envelope = `<?xml version="1.0" encoding="UTF-8"?>
<soap12:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:soap12="http://www.w3.org/2003/05/soap-envelope">
  <soap12:Header><nfeCabecMsg xmlns="http://www.portalfiscal.inf.br/nfe/wsdl/${svc}"><cUF>${cUF}</cUF><versaoDados>4.00</versaoDados></nfeCabecMsg></soap12:Header>
  <soap12:Body><nfeDadosMsg xmlns="http://www.portalfiscal.inf.br/nfe/wsdl/${svc}">${dadosXml}</nfeDadosMsg></soap12:Body>
</soap12:Envelope>`;
  const { status, body } = await httpsPost(url, envelope, { key: privateKeyPem, cert: certPem });
  if (status < 200 || status >= 300)
    throw new FiscalError("FISCAL_SEFAZ_HTTP", `SEFAZ respondeu HTTP ${status} em ${svc}.`, String(status));
  const parsed = new XMLParser({ ignoreAttributes: false, removeNSPrefix: true }).parse(body);
  const soapBody = parsed?.Envelope?.Body || {};
  return { raw: body, result: soapBody?.nfeResultMsg || soapBody };
}
function findNode(obj: any, key: string): any {
  if (!obj || typeof obj !== "object") return undefined;
  if (obj[key] !== undefined) return obj[key];
  for (const v of Object.values(obj)) { const f = findNode(v, key); if (f !== undefined) return f; }
  return undefined;
}
const tpAmb = (settings: any) => settings.ambiente === "producao" ? "1" : "2";

// ─── Transmissão (autorização síncrona) ──────────────────────────────────────
export interface TransmitResult {
  success: boolean; protocol: string; key: string; cStat: string; xMotivo: string;
  recibo?: string; simulado?: boolean;
}
export async function transmitToSefaz(xmlSigned: string, settings: any, modelo: "65" | "55" = "65"): Promise<TransmitResult> {
  const chave = xmlSigned.match(/Id="NFe(\d{44})"/)?.[1] || "";
  if (!settings.certificadoA1 || !settings.certificadoSenha) {
    if (settings.ambiente === "producao")
      throw new FiscalError("FISCAL_CERT_REQUIRED", "Certificado A1 obrigatório em produção — transmissão simulada não é permitida.");
    console.warn("[FISCAL] Sem certificado — transmissão SIMULADA (homologação)");
    return { success: true, protocol: "SIM" + Math.floor(Math.random() * 1000000000), key: chave, cStat: "100", xMotivo: "Simulado — sem certificado A1 configurado", simulado: true };
  }
  const idLote = String(Date.now()).substring(0, 15);
  const dados = `<enviNFe versao="4.00" xmlns="http://www.portalfiscal.inf.br/nfe"><idLote>${idLote}</idLote><indSinc>1</indSinc>${xmlSigned.replace(/<\?xml[^>]*\?>/, "")}</enviNFe>`;
  const { result } = await soapCall(settings, "autorizacao", dados, modelo);
  const ret = findNode(result, "retEnviNFe") || result;
  const infProt = findNode(ret, "infProt");
  const infRec = findNode(ret, "infRec");
  const cStat = String(infProt?.cStat ?? ret?.cStat ?? "999");
  const xMotivo = String(infProt?.xMotivo ?? ret?.xMotivo ?? "Resposta não reconhecida da SEFAZ");
  return {
    success: ["100", "150"].includes(cStat),
    protocol: String(infProt?.nProt || ""),
    recibo: infRec?.nRec ? String(infRec.nRec) : undefined,
    key: String(infProt?.chNFe || chave), cStat, xMotivo,
  };
}

// ─── Consulta protocolo (chave), recibo (lote) e status ──────────────────────
export async function consultProtocol(settings: any, chave: string, modelo: "65" | "55" = "65") {
  if (!/^\d{44}$/.test(chave)) throw new FiscalError("FISCAL_CONFIG_INVALID", "Chave de acesso deve ter 44 dígitos.");
  const dados = `<consSitNFe versao="4.00" xmlns="http://www.portalfiscal.inf.br/nfe"><tpAmb>${tpAmb(settings)}</tpAmb><xServ>CONSULTAR</xServ><chNFe>${chave}</chNFe></consSitNFe>`;
  const { result, raw } = await soapCall(settings, "consulta", dados, modelo);
  const ret = findNode(result, "retConsSitNFe") || result;
  const infProt = findNode(ret, "infProt");
  return {
    cStat: String(infProt?.cStat ?? ret?.cStat ?? "999"),
    xMotivo: String(infProt?.xMotivo ?? ret?.xMotivo ?? ""),
    protocolo: infProt?.nProt ? String(infProt.nProt) : "",
    chave, eventos: findNode(ret, "procEventoNFe") || null, xml: raw,
  };
}
export async function consultReceipt(settings: any, recibo: string, modelo: "65" | "55" = "65") {
  if (!/^\d{1,15}$/.test(String(recibo))) throw new FiscalError("FISCAL_CONFIG_INVALID", "Número de recibo inválido.");
  const dados = `<consReciNFe versao="4.00" xmlns="http://www.portalfiscal.inf.br/nfe"><tpAmb>${tpAmb(settings)}</tpAmb><nRec>${recibo}</nRec></consReciNFe>`;
  const { result, raw } = await soapCall(settings, "recibo", dados, modelo);
  const ret = findNode(result, "retConsReciNFe") || result;
  const infProt = findNode(ret, "infProt");
  return {
    cStat: String(infProt?.cStat ?? ret?.cStat ?? "999"),
    xMotivo: String(infProt?.xMotivo ?? ret?.xMotivo ?? ""),
    protocolo: infProt?.nProt ? String(infProt.nProt) : "",
    chave: infProt?.chNFe ? String(infProt.chNFe) : "", recibo: String(recibo), xml: raw,
  };
}
export async function consultStatusServico(settings: any, modelo: "65" | "55" = "65") {
  const dados = `<consStatServ versao="4.00" xmlns="http://www.portalfiscal.inf.br/nfe"><tpAmb>${tpAmb(settings)}</tpAmb><cUF>${String(settings.codigoIbge).substring(0, 2)}</cUF><xServ>STATUS</xServ></consStatServ>`;
  const { result } = await soapCall(settings, "status", dados, modelo);
  const ret = findNode(result, "retConsStatServ") || result;
  return { cStat: String(ret?.cStat ?? "999"), xMotivo: String(ret?.xMotivo ?? "") };
}

// ─── Cancelamento por evento 110111 ──────────────────────────────────────────
export async function cancelNfceEvento(settings: any, chave: string, protocolo: string, justificativa: string, sequencia = 1, modelo: "65" | "55" = "65") {
  const xJust = String(justificativa || "").trim();
  if (xJust.length < 15 || xJust.length > 255)
    throw new FiscalError("FISCAL_JUST_REQUIRED", "Justificativa de cancelamento deve ter entre 15 e 255 caracteres.");
  if (!protocolo) throw new FiscalError("FISCAL_PROTOCOL_REQUIRED", "Cancelamento exige o protocolo de autorização da nota.");
  const cOrgao = String(settings.codigoIbge).substring(0, 2);
  const id = `ID110111${chave}${String(sequencia).padStart(2, "0")}`;
  const eventoXml = `<?xml version="1.0" encoding="UTF-8"?><evento versao="1.00" xmlns="http://www.portalfiscal.inf.br/nfe"><infEvento Id="${id}"><cOrgao>${cOrgao}</cOrgao><tpAmb>${tpAmb(settings)}</tpAmb><CNPJ>${String(settings.cnpj).replace(/\D/g, "")}</CNPJ><chNFe>${chave}</chNFe><dhEvento>${formatDhSP()}</dhEvento><tpEvento>110111</tpEvento><nSeqEvento>${sequencia}</nSeqEvento><verEvento>1.00</verEvento><detEvento versao="1.00"><descEvento>Cancelamento</descEvento><nProt>${protocolo}</nProt><xJust>${escapeXml(xJust)}</xJust></detEvento></infEvento></evento>`;
  const signed = await signFiscalXml(eventoXml, settings, "infEvento");
  const dados = `<envEvento versao="1.00" xmlns="http://www.portalfiscal.inf.br/nfe"><idLote>${String(Date.now()).substring(0, 15)}</idLote>${signed.replace(/<\?xml[^>]*\?>/, "")}</envEvento>`;
  const { result, raw } = await soapCall(settings, "evento", dados, modelo);
  const infEvento = findNode(result, "infEvento") || {};
  const cStat = String(infEvento.cStat ?? findNode(result, "retEnvEvento")?.cStat ?? "999");
  return {
    success: ["135", "136", "155"].includes(cStat),
    cStat, xMotivo: String(infEvento.xMotivo ?? ""), protocolo: infEvento.nProt ? String(infEvento.nProt) : "",
    xmlEvento: signed, xmlRetorno: raw,
  };
}

// ─── Inutilização de faixa de numeração ──────────────────────────────────────
export async function inutilizeRange(settings: any, opts: { modelo: "65" | "55"; serie: number; numeroInicial: number; numeroFinal: number; justificativa: string; ano?: number }) {
  const xJust = String(opts.justificativa || "").trim();
  if (xJust.length < 15 || xJust.length > 255)
    throw new FiscalError("FISCAL_JUST_REQUIRED", "Justificativa de inutilização deve ter entre 15 e 255 caracteres.");
  const { numeroInicial: ini, numeroFinal: fin } = opts;
  if (!Number.isInteger(ini) || !Number.isInteger(fin) || ini < 1 || fin < ini || fin > 999999999)
    throw new FiscalError("FISCAL_CONFIG_INVALID", "Faixa de inutilização inválida.");
  if (fin - ini + 1 > 1000)
    throw new FiscalError("FISCAL_CONFIG_INVALID", "Faixa maior que 1000 números: divida em pedidos menores.");
  const cUF = String(settings.codigoIbge).substring(0, 2);
  const ano = String(opts.ano ?? Number(formatDhSP().substring(0, 4)));
  const cnpj = String(settings.cnpj).replace(/\D/g, "");
  const id = `ID${cUF}${ano.substring(2)}${cnpj}${opts.modelo}${String(opts.serie).padStart(3, "0")}${String(ini).padStart(9, "0")}${String(fin).padStart(9, "0")}`;
  const xml = `<?xml version="1.0" encoding="UTF-8"?><inutNFe versao="4.00" xmlns="http://www.portalfiscal.inf.br/nfe"><infInut Id="${id}"><tpAmb>${tpAmb(settings)}</tpAmb><xServ>INUTILIZAR</xServ><cUF>${cUF}</cUF><ano>${ano.substring(2)}</ano><CNPJ>${cnpj}</CNPJ><mod>${opts.modelo}</mod><serie>${opts.serie}</serie><nNFIni>${ini}</nNFIni><nNFFin>${fin}</nNFFin><xJust>${escapeXml(xJust)}</xJust></infInut></inutNFe>`;
  const signed = await signFiscalXml(xml, settings, "infInut");
  const { result, raw } = await soapCall(settings, "inutilizacao", signed.replace(/<\?xml[^>]*\?>/, ""), opts.modelo);
  const infInut = findNode(result, "infInut") || {};
  const cStat = String(infInut.cStat ?? "999");
  return {
    success: cStat === "102",
    cStat, xMotivo: String(infInut.xMotivo ?? ""), protocolo: infInut.nProt ? String(infInut.nProt) : "",
    xmlInutilizacao: signed, xmlRetorno: raw,
  };
}
function escapeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// ─── QR Code NFC-e (versão 2) ────────────────────────────────────────────────
export function generateQRCode(chave: string, settings: any, opts: { tpEmis?: string; dhEmi?: Date; vNFCents?: number; xmlSigned?: string } = {}): string {
  const isHom = settings.ambiente !== "producao";
  const uf = String(settings.uf || "").toUpperCase();
  const urlBases: Record<string, { hom: string; prod: string }> = {
    SP: { hom: "https://www.homologacao.nfce.fazenda.sp.gov.br/qrcode", prod: "https://www.nfce.fazenda.sp.gov.br/qrcode" },
    MG: { hom: "https://hnfce.fazenda.mg.gov.br/portalnfce/sistema/qrcode.xhtml", prod: "https://nfce.fazenda.mg.gov.br/portalnfce/sistema/qrcode.xhtml" },
    RJ: { hom: "https://www.homologacao.nfe.fazenda.rj.gov.br/consulta/qr", prod: "https://www.nfe.fazenda.rj.gov.br/consulta/qr" },
    RS: { hom: "https://www.sefaz.rs.gov.br/NFCE/NFCE-COM.aspx", prod: "https://www.sefaz.rs.gov.br/NFCE/NFCE-COM.aspx" },
    PR: { hom: "https://www.homologacao.nfce.sefa.pr.gov.br/nfce/qrcode", prod: "https://www.nfce.sefa.pr.gov.br/nfce/qrcode" },
  };
  const cfg = parseTaxConfig(settings);
  const urlBase = (typeof cfg.qrCodeUrl === "object" ? cfg.qrCodeUrl?.[isHom ? "hom" : "prod"] : cfg.qrCodeUrl)
    || urlBases[uf]?.[isHom ? "hom" : "prod"];
  if (!urlBase)
    throw new FiscalError("FISCAL_ENDPOINT_NOT_CONFIGURED", `URL de QR Code NFC-e não cadastrada para UF ${uf}. Configure taxConfig.qrCodeUrl.`);
  const csc = settings.cscToken || "";
  if (!csc && settings.ambiente === "producao")
    throw new FiscalError("FISCAL_CSC_REQUIRED", "CSC Token obrigatório para QR Code em produção. Configure em Fiscal > Credenciais NFC-e.");
  const cscId = settings.cscId ? String(settings.cscId).replace(/\D/g, "").padStart(6, "0") : "000001";
  const amb = isHom ? "2" : "1";
  if (opts.tpEmis === "9") {
    const dia = formatDhSP(opts.dhEmi || new Date()).substring(8, 10);
    const vNF = money(opts.vNFCents ?? 0);
    const digest = opts.xmlSigned?.match(/<DigestValue>([^<]+)<\/DigestValue>/)?.[1] || "";
    const digValHex = Buffer.from(digest, "utf8").toString("hex");
    const seq = `${chave}|2|${amb}|${dia}|${vNF}|${digValHex}|${cscId}`;
    const hash = crypto.createHash("sha1").update(seq + csc).digest("hex");
    return `${urlBase}?p=${seq}|${hash}`;
  }
  const seq = `${chave}|2|${amb}|${cscId}`;
  const hash = crypto.createHash("sha1").update(seq + csc).digest("hex");
  return `${urlBase}?p=${seq}|${hash}`;
}
