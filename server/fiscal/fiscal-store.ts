// server/fiscal/fiscal-store.ts — numeração atômica durável + documentos/
// eventos fiscais (lote fiscal 18/12/2026, main 29c0e3a pós PR #68).
//
// Antes: getNextNfceNumber lia ultimo_numero_nfce, somava 1 e gravava sem
// transação nem trava — duas emissões simultâneas (ou revisão velha em
// overlap de deploy) podiam reusar o mesmo número, e o incremento vivia só
// no SQLite em RAM até o checkpoint Drive (rollback = número reusado).
//
// Agora:
//  - ONLINE: número alocado em 1 statement atômico no Neon
//    (aura_fiscal_numbering, INSERT ... ON CONFLICT DO UPDATE ... RETURNING),
//    semeado pelo maior número já conhecido (settings/nfce local). Só depois
//    do commit o XML é gerado. Neon indisponível em produção = fail-closed,
//    igual ao durability.ts — exceto contingência offline (abaixo).
//  - CONTINGÊNCIA OFFLINE: contador local atômico (transação SQLite síncrona)
//    a partir do maior número conhecido; a alocação fica registrada no
//    documento (allocation_source='local_offline') e, ao reconectar, o
//    contador Neon é avançado (GREATEST) antes da próxima alocação online,
//    para nunca reusar número gasto offline. Risco residual documentado:
//    dois terminais offline na MESMA série podem colidir — por isso existe
//    serieContingencia configurável (recomendado: série própria por terminal).
//  - Documentos (nfce) e eventos (fiscal_events) são espelhados no Neon via
//    durability.ts (write-through) antes de responder ao operador.
import { localSqlite, persistLocalSqlite } from "../db.js";
import { neonPool } from "../neon-db.js";
import { queueDurableRow, flushDurableRows } from "../durability.js";
import { FiscalError } from "./nfce.js";

const isProd = () => process.env.NODE_ENV === "production" || Boolean(process.env.K_SERVICE);

export function ensureFiscalTables() {
  localSqlite.exec(`
    CREATE TABLE IF NOT EXISTS fiscal_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      enterprise_id INTEGER, nfce_id INTEGER, sale_id INTEGER,
      chave_acesso TEXT, tipo TEXT NOT NULL, sequencia INTEGER DEFAULT 1,
      protocolo TEXT, c_stat TEXT, motivo TEXT, justificativa TEXT,
      xml TEXT, xml_retorno TEXT, status TEXT NOT NULL DEFAULT 'registered',
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS fiscal_numbering_local (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      enterprise_id INTEGER NOT NULL, modelo TEXT NOT NULL, serie INTEGER NOT NULL,
      last_number INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
      UNIQUE(enterprise_id, modelo, serie)
    );`);
  // Colunas novas em tabelas existentes (idempotente; db.ts também declara).
  const alters: Array<[string, string]> = [
    ["nfce", "enterprise_id INTEGER"], ["nfce", "modelo TEXT DEFAULT '65'"],
    ["nfce", "tp_emis TEXT DEFAULT '1'"], ["nfce", "c_stat TEXT"],
    ["nfce", "recibo TEXT"], ["nfce", "dh_cont TEXT"], ["nfce", "x_just TEXT"],
    ["nfce", "allocation_source TEXT"], ["nfce", "cancel_protocolo TEXT"],
    ["nfce", "qr_code TEXT"], ["nfce", "ambiente TEXT"],
    ["fiscal_settings", "serie_contingencia INTEGER"],
    ["fiscal_settings", "serie_nfe INTEGER DEFAULT 1"],
    ["fiscal_settings", "ultimo_numero_nfe INTEGER DEFAULT 0"],
    ["fiscal_settings", "tax_config TEXT"],
    ["fiscal_settings", "certificado_titular TEXT"],
    ["fiscal_settings", "certificado_validade TEXT"],
    ["fiscal_settings", "certificado_serial TEXT"],
    ["products", "cest TEXT"], ["products", "icms_origem INTEGER DEFAULT 0"],
    ["products", "icms_st TEXT"], ["products", "icms_aliquota REAL"],
    ["products", "pis_cst TEXT"], ["products", "pis_aliquota REAL"],
    ["products", "cofins_cst TEXT"], ["products", "cofins_aliquota REAL"],
    ["products", "ipi_cst TEXT"], ["products", "ipi_aliquota REAL"],
    ["products", "fcp_aliquota REAL"],
    ["menu_items", "cest TEXT"], ["menu_items", "icms_aliquota REAL"],
    ["menu_items", "pis_cst TEXT"], ["menu_items", "pis_aliquota REAL"],
    ["menu_items", "cofins_cst TEXT"], ["menu_items", "cofins_aliquota REAL"],
    ["menu_items", "ipi_cst TEXT"], ["menu_items", "ipi_aliquota REAL"],
    ["menu_items", "fcp_aliquota REAL"],
  ];
  for (const [table, col] of alters) {
    try { localSqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${col}`); } catch { /* já existe */ }
  }
}

function rows(sql: string, params: any[] = []): any[] {
  const q = localSqlite.exec(sql, params);
  if (!q[0]) return [];
  return q[0].values.map((v: any[]) => {
    const o: any = {};
    q[0].columns.forEach((c: string, i: number) => { o[c] = v[i]; });
    return o;
  });
}
function knownLastNumber(enterpriseId: number, modelo: string, serie: number, settings: any): number {
  ensureFiscalTables();
  const fromSettings = modelo === "55" ? Number(settings?.ultimoNumeroNfe || 0)
    : (serie === Number(settings?.serieNfce) ? Number(settings?.ultimoNumeroNfce || 0) : 0);
  const fromDocs = Number(rows(
    "SELECT COALESCE(MAX(numero),0) AS m FROM nfce WHERE serie=? AND COALESCE(modelo,'65')=? AND (enterprise_id IS NULL OR enterprise_id=?)",
    [serie, modelo, enterpriseId])[0]?.m || 0);
  const fromLocal = Number(rows(
    "SELECT last_number FROM fiscal_numbering_local WHERE enterprise_id=? AND modelo=? AND serie=?",
    [enterpriseId, modelo, serie])[0]?.last_number || 0);
  return Math.max(fromSettings, fromDocs, fromLocal);
}
function setLocalLast(enterpriseId: number, modelo: string, serie: number, last: number) {
  localSqlite.run(
    `INSERT INTO fiscal_numbering_local(enterprise_id,modelo,serie,last_number,updated_at)
     VALUES(?,?,?,?,?) ON CONFLICT(enterprise_id,modelo,serie)
     DO UPDATE SET last_number=MAX(last_number,excluded.last_number), updated_at=excluded.updated_at`,
    [enterpriseId, modelo, serie, last, Date.now()]);
}

async function ensureNeonNumbering(client: any) {
  await client.query(`CREATE TABLE IF NOT EXISTS public.aura_fiscal_numbering (
    enterprise_id INTEGER NOT NULL, modelo TEXT NOT NULL, serie INTEGER NOT NULL,
    last_number BIGINT NOT NULL DEFAULT 0, updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY(enterprise_id, modelo, serie))`);
}

/** Aloca o próximo número. Online = atômico no Neon; offline só p/ contingência. */
export async function allocateFiscalNumber(opts: {
  enterpriseId: number; modelo: "65" | "55"; serie: number; settings: any;
  allowOffline?: boolean;
}): Promise<{ numero: number; source: "neon" | "local_offline" | "local_dev" }> {
  const { enterpriseId, modelo, serie, settings } = opts;
  const seed = knownLastNumber(enterpriseId, modelo, serie, settings);
  if (neonPool) {
    try {
      const client = await neonPool.connect();
      try {
        await ensureNeonNumbering(client);
        // Semeia/avança com o maior conhecido (inclui gasto offline) e aloca
        // no mesmo statement atômico: nunca devolve número já usado.
        const r = await client.query(
          `INSERT INTO public.aura_fiscal_numbering(enterprise_id,modelo,serie,last_number)
           VALUES($1,$2,$3,$4+1)
           ON CONFLICT(enterprise_id,modelo,serie) DO UPDATE
             SET last_number=GREATEST(aura_fiscal_numbering.last_number,$4)+1, updated_at=now()
           RETURNING last_number`,
          [enterpriseId, modelo, serie, seed]);
        const numero = Number(r.rows[0].last_number);
        setLocalLast(enterpriseId, modelo, serie, numero);
        await flushDurableRows().catch(() => { /* número já está no Neon; espelho local é secundário */ });
        persistLocalSqlite();
        return { numero, source: "neon" };
      } finally { client.release(); }
    } catch (err: any) {
      if (!opts.allowOffline)
        throw new FiscalError("FISCAL_NUMBERING_UNAVAILABLE",
          `Numeração fiscal indisponível (Neon): ${err?.message || err}. Emissão bloqueada para não reusar número — use contingência offline se a SEFAZ também estiver fora.`);
      console.warn("[FISCAL] Neon indisponível p/ numeração; contingência offline usa contador local:", err?.message);
    }
  } else if (isProd() && !opts.allowOffline) {
    throw new FiscalError("FISCAL_NUMBERING_UNAVAILABLE",
      "Neon não configurado em produção: numeração fiscal fail-closed (sem reusar número).");
  }
  // Local: transação síncrona do sql.js = atômica dentro do processo.
  ensureFiscalTables();
  localSqlite.exec("BEGIN IMMEDIATE");
  try {
    const current = knownLastNumber(enterpriseId, modelo, serie, settings);
    const numero = current + 1;
    setLocalLast(enterpriseId, modelo, serie, numero);
    localSqlite.exec("COMMIT");
    persistLocalSqlite();
    return { numero, source: isProd() ? "local_offline" : "local_dev" };
  } catch (e) {
    try { localSqlite.exec("ROLLBACK"); } catch { /* noop */ }
    throw e;
  }
}

/** Registra documento fiscal e espelha no Neon antes de responder. */
export async function recordFiscalDocument(doc: {
  enterpriseId: number; saleId: number; numero: number; serie: number; modelo: string;
  chaveAcesso: string; xmlEnviado?: string; xmlAutorizado?: string; protocolo?: string;
  recibo?: string; status: string; motivo?: string; valorTotal: number;
  tpEmis?: string; cStat?: string; dhCont?: string; xJust?: string;
  allocationSource?: string; qrCode?: string; ambiente?: string;
  durable?: "required" | "best-effort";
}): Promise<any> {
  ensureFiscalTables();
  localSqlite.run(
    `INSERT INTO nfce(sale_id,numero,serie,chave_acesso,xml_enviado,xml_autorizado,protocolo,
       status,motivo,data_emissao,valor_total,enterprise_id,modelo,tp_emis,c_stat,recibo,
       dh_cont,x_just,allocation_source,qr_code,ambiente)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [doc.saleId, doc.numero, doc.serie, doc.chaveAcesso, doc.xmlEnviado || null,
     doc.xmlAutorizado || null, doc.protocolo || null, doc.status, doc.motivo || null,
     Math.floor(Date.now() / 1000), doc.valorTotal, doc.enterpriseId, doc.modelo,
     doc.tpEmis || "1", doc.cStat || null, doc.recibo || null, doc.dhCont || null,
     doc.xJust || null, doc.allocationSource || null, doc.qrCode || null, doc.ambiente || null]);
  const id = Number(rows("SELECT last_insert_rowid() AS id")[0].id);
  queueDurableRow("nfce", id);
  // Contingência offline grava local mesmo sem Neon (fila durável tenta de
  // novo no próximo flush); os demais só confirmam após commit no Neon.
  if (doc.durable === "best-effort") await flushDurableRows().catch((e: any) =>
    console.warn("[FISCAL] espelho Neon pendente (contingência):", e?.message));
  else await flushDurableRows();
  persistLocalSqlite();
  return getFiscalDocument(id);
}
export function getFiscalDocument(id: number): any | null {
  ensureFiscalTables();
  return rows("SELECT * FROM nfce WHERE id=?", [id])[0] || null;
}
export function getFiscalDocumentBySale(saleId: number): any | null {
  ensureFiscalTables();
  return rows("SELECT * FROM nfce WHERE sale_id=? ORDER BY id DESC LIMIT 1", [saleId])[0] || null;
}
export async function updateFiscalDocument(id: number, patch: Record<string, any>) {
  ensureFiscalTables();
  const allowed = ["status", "protocolo", "recibo", "c_stat", "motivo", "xml_autorizado", "cancel_protocolo", "qr_code"];
  const entries = Object.entries(patch).filter(([k]) => allowed.includes(k));
  if (!entries.length) return getFiscalDocument(id);
  localSqlite.run(
    `UPDATE nfce SET ${entries.map(([k]) => `${k}=?`).join(",")} WHERE id=?`,
    [...entries.map(([, v]) => v), id]);
  queueDurableRow("nfce", id);
  await flushDurableRows();
  persistLocalSqlite();
  return getFiscalDocument(id);
}
export function listFiscalDocuments(enterpriseId: number, limit = 200): any[] {
  ensureFiscalTables();
  return rows(
    "SELECT * FROM nfce WHERE enterprise_id IS NULL OR enterprise_id=? ORDER BY id DESC LIMIT ?",
    [enterpriseId, limit]);
}
export function listPendingContingency(enterpriseId: number): any[] {
  ensureFiscalTables();
  return rows(
    `SELECT * FROM nfce WHERE status='contingency_pending' AND (enterprise_id IS NULL OR enterprise_id=?)
     ORDER BY numero ASC`, [enterpriseId]);
}
export function authorizedInRange(enterpriseId: number, modelo: string, serie: number, ini: number, fin: number): any[] {
  ensureFiscalTables();
  return rows(
    `SELECT id,numero,chave_acesso,status FROM nfce
     WHERE COALESCE(modelo,'65')=? AND serie=? AND numero BETWEEN ? AND ?
       AND status IN ('authorized','contingency_pending','cancelled')
       AND (enterprise_id IS NULL OR enterprise_id=?)`,
    [modelo, serie, ini, fin, enterpriseId]);
}

export async function recordFiscalEvent(ev: {
  enterpriseId: number; nfceId?: number; saleId?: number; chaveAcesso?: string;
  tipo: string; sequencia?: number; protocolo?: string; cStat?: string;
  motivo?: string; justificativa?: string; xml?: string; xmlRetorno?: string; status?: string; durable?: "required" | "best-effort";
}): Promise<any> {
  ensureFiscalTables();
  localSqlite.run(
    `INSERT INTO fiscal_events(enterprise_id,nfce_id,sale_id,chave_acesso,tipo,sequencia,
       protocolo,c_stat,motivo,justificativa,xml,xml_retorno,status,created_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [ev.enterpriseId, ev.nfceId || null, ev.saleId || null, ev.chaveAcesso || null, ev.tipo,
     ev.sequencia || 1, ev.protocolo || null, ev.cStat || null, ev.motivo || null,
     ev.justificativa || null, ev.xml || null, ev.xmlRetorno || null,
     ev.status || "registered", Date.now()]);
  const id = Number(rows("SELECT last_insert_rowid() AS id")[0].id);
  queueDurableRow("fiscal_events", id);
  if (ev.durable === "best-effort") await flushDurableRows().catch(() => { /* fila retenta */ });
  else await flushDurableRows();
  persistLocalSqlite();
  return rows("SELECT * FROM fiscal_events WHERE id=?", [id])[0];
}
export function listFiscalEvents(enterpriseId: number, limit = 200): any[] {
  ensureFiscalTables();
  return rows(
    "SELECT id,enterprise_id,nfce_id,sale_id,chave_acesso,tipo,sequencia,protocolo,c_stat,motivo,status,created_at FROM fiscal_events WHERE enterprise_id IS NULL OR enterprise_id=? ORDER BY id DESC LIMIT ?",
    [enterpriseId, limit]);
}
export function nextEventSequence(chave: string, tipo: string): number {
  ensureFiscalTables();
  const m = Number(rows(
    "SELECT COALESCE(MAX(sequencia),0) AS m FROM fiscal_events WHERE chave_acesso=? AND tipo=? AND status='registered'",
    [chave, tipo])[0]?.m || 0);
  return m + 1;
}

/** Normaliza linha crua do SQLite p/ o formato que a UI/rotas já consomem. */
export function normalizeFiscalDocument(r: any): any {
  if (!r) return r;
  const secs = Number(r.data_emissao || 0);
  return {
    ...r,
    saleId: r.sale_id, chaveAcesso: r.chave_acesso, xmlEnviado: r.xml_enviado,
    xmlAutorizado: r.xml_autorizado, valorTotal: r.valor_total,
    enterpriseId: r.enterprise_id, tpEmis: r.tp_emis, cStat: r.c_stat,
    dhCont: r.dh_cont, xJust: r.x_just, allocationSource: r.allocation_source,
    cancelProtocolo: r.cancel_protocolo, qrCode: r.qr_code,
    dataEmissao: secs ? new Date(secs < 1e12 ? secs * 1000 : secs).toISOString() : null,
  };
}
