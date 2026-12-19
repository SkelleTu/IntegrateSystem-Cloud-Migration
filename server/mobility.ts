// server/mobility.ts — Duzzy Mobility (19/12/2026, nome corrigido pelo
// Victor: Duzzy com zz+y). Mobilidade urbana do dono: corridas particulares
// (entrada) e combustível/manutenção (saída), contabilizados dia/semana
// (seg–dom)/mês no servidor, fuso America/Sao_Paulo, centavos inteiros.
// Dentro dele vive o sistema elétrico do carro (snapshots/checklists).
//
// Espelho do padrão do financeiro (server/financeiro.ts): SQLite sql.js +
// write-through Neon (durability.ts: queueDurableRow + flushDurableRows
// ANTES de responder; falha = 503 fail-closed) e IDs de sequência Neon p/
// merge de boot sem colisão. ensureMobilitySchema() roda no boot ANTES do
// restoreDurableMerge (app.ts), senão o merge pula as tabelas novas.
//
// Acesso: SÓ owner com enterpriseId (403 p/ admin/trader/staff). Ingestão
// pelo chat: token MCP com escopo aura.execute (aura.read p/ leitura) cujo
// usuário é o owner — nunca token no front; o front usa a sessão Passport.
// A Muse lança pelo MCP (aura.execute → POST /api/mobility/entries com
// source="chat" e idempotencyKey), igual ao caminho do marketing-auth.
//
// Google Agenda: NÃO há credencial/sync real neste módulo (não inventar).
// Corrida agendada entra com source="agenda" + externalRef (id do evento)
// via chat/manual/import idempotente; a agenda continua sendo a fonte do
// compromisso e o Duzzy é a fonte do dinheiro.
import type { Express, Request, Response } from "express";
import { localSqlite, persistLocalSqlite } from "./db.js";
import { neonPool } from "./neon-db.js";
import { queueDurableRow, flushDurableRows } from "./durability.js";
import { requestDurableCheckpoint } from "./googleDriveBackup.js";
import { verifyMcpAccessToken } from "./mcp-oauth.js";
import { mcpResourceUrl } from "./cloud-run-url.js";
import {
  summarizeMobility, mobilityWindow, parseMoneyToCents,
  type MobilityPeriod,
} from "../shared/mobility-core";

const now = () => Date.now();

function rows(sql: string, params: any[] = []): any[] {
  const q = localSqlite.exec(sql, params);
  if (!q[0]) return [];
  return q[0].values.map((r: any[]) =>
    Object.fromEntries(q[0].columns.map((c: string, i: number) => [c, r[i]])));
}
const one = (sql: string, params: any[] = []) => rows(sql, params)[0] || null;
const scalar = (sql: string, params: any[] = []) =>
  Number(localSqlite.exec(sql, params)[0]?.values?.[0]?.[0] || 0);
const lastId = () => scalar("SELECT last_insert_rowid()");

class HttpError extends Error {
  status: number; code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message); this.status = status; this.code = code;
  }
}
const bad = (m: string, c?: string) => new HttpError(400, m, c);
const forbidden = (m: string) => new HttpError(403, m, "MOBILITY_OWNER_ONLY");
const notFound = (m: string) => new HttpError(404, m, "NOT_FOUND");
const conflict = (m: string, c?: string) => new HttpError(409, m, c);

export function ensureMobilitySchema() {
  localSqlite.exec(`
    CREATE TABLE IF NOT EXISTS mobility_entries (
      id INTEGER PRIMARY KEY,
      enterprise_id INTEGER NOT NULL,
      user_id INTEGER,
      kind TEXT NOT NULL CHECK(kind IN ('income','expense')),
      category TEXT NOT NULL DEFAULT 'outro'
        CHECK(category IN ('corrida','combustivel','manutencao','outro')),
      amount_cents INTEGER NOT NULL CHECK(amount_cents > 0),
      occurred_at_ms INTEGER NOT NULL,
      client_name TEXT,
      origin TEXT,
      destination TEXT,
      km REAL,
      liters REAL,
      source TEXT NOT NULL DEFAULT 'manual'
        CHECK(source IN ('manual','chat','import','agenda')),
      external_ref TEXT,
      idempotency_key TEXT,
      note TEXT,
      cancelled_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_mobility_ent_time
      ON mobility_entries(enterprise_id, occurred_at_ms);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_mobility_idem
      ON mobility_entries(enterprise_id, idempotency_key)
      WHERE idempotency_key IS NOT NULL;
    CREATE TABLE IF NOT EXISTS mobility_vehicles (
      id INTEGER PRIMARY KEY,
      enterprise_id INTEGER NOT NULL,
      user_id INTEGER,
      name TEXT NOT NULL,
      plate TEXT,
      note TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mobility_vehicle_snapshots (
      id INTEGER PRIMARY KEY,
      enterprise_id INTEGER NOT NULL,
      user_id INTEGER,
      vehicle_id INTEGER,
      source TEXT NOT NULL DEFAULT 'manual'
        CHECK(source IN ('manual','obd2','simulation')),
      rpm REAL, speed_kmh REAL, fuel_pct REAL,
      voltage_v REAL, coolant_c REAL,
      dtcs_json TEXT,
      lights_json TEXT,
      electrical_json TEXT,
      note TEXT,
      captured_at_ms INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_mobility_snap_ent_time
      ON mobility_vehicle_snapshots(enterprise_id, captured_at_ms);
  `);
}

/** ID de sequência Neon (produção) p/ merge sem colisão; autoincrement local fora dela. */
async function nextId(
  table: "mobility_entries" | "mobility_vehicles" | "mobility_vehicle_snapshots",
): Promise<number | null> {
  if (!neonPool) return null;
  const seq = `public.aura_${table}_id_seq`;
  await neonPool.query(`CREATE SEQUENCE IF NOT EXISTS ${seq}`);
  const r = await neonPool.query(`SELECT nextval($1) AS id`, [seq]);
  return Number(r.rows[0].id);
}

function tx<T>(fn: () => T): T {
  localSqlite.exec("BEGIN TRANSACTION");
  try {
    const out = fn();
    localSqlite.exec("COMMIT");
    persistLocalSqlite();
    return out;
  } catch (err) {
    try { localSqlite.exec("ROLLBACK"); } catch { /* já revertido */ }
    throw err;
  }
}

/** Responde só após write-through confirmado; falha = 503 honesto. */
async function durable(res: Response, status: number, payload: any) {
  try {
    await flushDurableRows();
  } catch (e: any) {
    return res.status(503).json({
      code: "DURABILITY_NOT_CONFIRMED",
      message: "Gravado localmente, mas a confirmação durável falhou; tente de novo antes de considerar concluído.",
      detail: e?.message || String(e),
    });
  }
  requestDurableCheckpoint("duzzy-mobility");
  return res.status(status).json(payload);
}

// ── guard owner ──────────────────────────────────────────────────────────────
interface MobilityTenant { enterpriseId: number; userId: number | null; via: "session" | "mcp" }

function bearer(req: Request): string {
  return String(req.headers?.authorization || "").replace(/^Bearer\s+/i, "").trim();
}

/**
 * Owner da empresa, por sessão Passport ou por token MCP escopado cujo
 * usuário é o owner. Mutação exige aura.execute; leitura aceita aura.read
 * ou aura.execute. Admin/trader/staff: 403 sempre (módulo pessoal do dono).
 */
async function requireOwner(req: Request, write: boolean): Promise<MobilityTenant> {
  const user: any = (req as any).user;
  // Caminho MCP direto (routes.ts já resolveu req.user + mcpClaims a partir
  // do token): confere o escopo aqui, dono continua sendo exigido abaixo.
  const claims: any = (req as any).mcpClaims;
  if (claims) {
    const scopes = String(claims.scope || "").split(/\s+/).filter(Boolean);
    const okScope = write
      ? scopes.includes("aura.execute")
      : scopes.includes("aura.read") || scopes.includes("aura.execute");
    if (!okScope)
      throw new HttpError(403, "Token MCP sem escopo para o Duzzy Mobility (mutação exige aura.execute).", "MCP_SCOPE_REQUIRED");
  } else if (!user && bearer(req)) {
    // Token MCP fora do caminho direto: valida aqui (nunca token de front).
    const resource = mcpResourceUrl();
    const scope = write ? "aura.execute" : "aura.read";
    const verified =
      verifyMcpAccessToken(bearer(req), scope, resource) ||
      verifyMcpAccessToken(bearer(req), scope, `${resource}/mcp`) ||
      (!write
        ? verifyMcpAccessToken(bearer(req), "aura.execute", resource) ||
          verifyMcpAccessToken(bearer(req), "aura.execute", `${resource}/mcp`)
        : null);
    if (!verified)
      throw new HttpError(401, "Sessão do dono ou token MCP com escopo é necessário.", "UNAUTHENTICATED");
    const owner = one("SELECT id, role, enterprise_id FROM users WHERE id=?", [Number(verified.sub)]);
    if (!owner) throw forbidden("Usuário do token não encontrado.");
    if (String(owner.role || "").toLowerCase() !== "owner" || !(Number(owner.enterprise_id) > 0))
      throw forbidden("Duzzy Mobility é exclusivo do dono (owner) da empresa.");
    return { enterpriseId: Number(owner.enterprise_id), userId: Number(owner.id), via: "mcp" };
  }
  if (!user)
    throw new HttpError(401, "Sessão do dono ou token MCP com escopo é necessário.", "UNAUTHENTICATED");
  const role = String(user.role || "").trim().toLowerCase();
  const enterpriseId = Number(user.enterpriseId ?? user.enterprise_id ?? 0);
  if (role !== "owner" || !(enterpriseId > 0))
    throw forbidden("Duzzy Mobility é exclusivo do dono (owner) da empresa.");
  return {
    enterpriseId,
    userId: Number(user.id) || null,
    via: claims ? "mcp" : "session",
  };
}

// ── validação ────────────────────────────────────────────────────────────────
const KINDS = ["income", "expense"];
const CATEGORIES = ["corrida", "combustivel", "manutencao", "outro"];
const SOURCES = ["manual", "chat", "import", "agenda"];

function text(v: any, field: string, max = 200): string | null {
  const s = String(v ?? "").trim();
  return s ? s.slice(0, max) : null;
}
function amountCents(b: any): number {
  if (b.amountCents !== undefined && b.amountCents !== null) {
    const n = Number(b.amountCents);
    if (!Number.isSafeInteger(n) || n <= 0)
      throw bad("amountCents deve ser um inteiro positivo em centavos.", "INVALID_AMOUNT");
    return n;
  }
  const parsed = parseMoneyToCents(b.amount ?? b.value);
  if (parsed === null)
    throw bad("Informe amountCents (centavos) ou amount em reais (ex.: 15 ou \"15,50\").", "INVALID_AMOUNT");
  return parsed;
}
function occurredAtMs(b: any): number {
  const raw = b.occurredAtMs ?? b.occurredAt ?? b.at;
  if (raw === undefined || raw === null || raw === "") return now();
  const n = typeof raw === "number" ? raw : Date.parse(String(raw));
  if (!Number.isFinite(n) || n <= 0)
    throw bad("occurredAt deve ser ms epoch ou data ISO válida.", "INVALID_DATE");
  // Segundos epoch viram ms (chat/import às vezes manda em segundos).
  return n < 100_000_000_000 ? Math.trunc(n * 1000) : Math.trunc(n);
}
function optNumber(v: any, field: string, max: number): number | null {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(String(v).replace(",", "."));
  if (!Number.isFinite(n) || n < 0 || n > max)
    throw bad(`${field} inválido.`, "INVALID_NUMBER");
  return n;
}

function entryView(e: any) {
  return {
    id: e.id, enterpriseId: e.enterprise_id, userId: e.user_id,
    kind: e.kind, category: e.category, amountCents: e.amount_cents,
    occurredAtMs: e.occurred_at_ms, clientName: e.client_name,
    origin: e.origin, destination: e.destination, km: e.km, liters: e.liters,
    source: e.source, externalRef: e.external_ref,
    idempotencyKey: e.idempotency_key, note: e.note,
    cancelledAt: e.cancelled_at, createdAt: e.created_at, updatedAt: e.updated_at,
  };
}
function getEntry(enterpriseId: number, id: number) {
  const e = one("SELECT * FROM mobility_entries WHERE id=? AND enterprise_id=?", [id, enterpriseId]);
  if (!e) throw notFound("Lançamento do Duzzy Mobility não encontrado para esta empresa.");
  return e;
}

function snapshotView(s: any) {
  const parse = (v: any) => { try { return v ? JSON.parse(v) : null; } catch { return null; } };
  return {
    id: s.id, enterpriseId: s.enterprise_id, vehicleId: s.vehicle_id,
    source: s.source, rpm: s.rpm, speedKmh: s.speed_kmh, fuelPct: s.fuel_pct,
    voltageV: s.voltage_v, coolantC: s.coolant_c,
    dtcs: parse(s.dtcs_json) || [], lights: parse(s.lights_json),
    electrical: parse(s.electrical_json), note: s.note,
    capturedAtMs: s.captured_at_ms, createdAt: s.created_at,
  };
}

// ── rotas ────────────────────────────────────────────────────────────────────
export function registerMobilityRoutes(app: Express, isAuthenticated: any) {
  ensureMobilitySchema();
  const wrap = (write: boolean, fn: (req: Request, res: Response, t: MobilityTenant) => Promise<any>) =>
    async (req: Request, res: Response) => {
      try {
        const tenant = await requireOwner(req, write);
        return await fn(req, res, tenant);
      } catch (e: any) {
        if (e instanceof HttpError)
          return res.status(e.status).json({ code: e.code, message: e.message });
        console.error("[DUZZY-MOBILITY]", e?.message || e);
        return res.status(500).json({ message: "Falha no Duzzy Mobility." });
      }
    };
  // isAuthenticated barra anônimo sem token; com Bearer MCP o guard decide.
  const authOrBearer = (req: Request, res: Response, next: any) => {
    if ((req as any).user || bearer(req)) return next();
    return isAuthenticated(req, res, next);
  };

  const periodOf = (req: Request): MobilityPeriod => {
    const p = String(req.query.period || "day");
    if (!["day", "week", "month"].includes(p))
      throw bad("period deve ser day, week ou month.", "INVALID_PERIOD");
    return p as MobilityPeriod;
  };
  const anchorOf = (req: Request): number => {
    const raw = req.query.at ?? req.query.anchor;
    if (!raw) return now();
    const n = Date.parse(String(raw));
    if (!Number.isFinite(n)) throw bad("at deve ser data ISO válida.", "INVALID_DATE");
    return n;
  };

  // Resumo dia/semana/mês calculado NO SERVIDOR (gráfico incluso).
  app.get("/api/mobility/summary", authOrBearer, wrap(false, async (req, res, t) => {
    const period = periodOf(req);
    const anchor = anchorOf(req);
    const w = mobilityWindow(period, anchor);
    const list = rows(
      `SELECT kind, category, amount_cents, occurred_at_ms, cancelled_at
         FROM mobility_entries
        WHERE enterprise_id=? AND occurred_at_ms>=? AND occurred_at_ms<?
        ORDER BY occurred_at_ms, id LIMIT 20000`,
      [t.enterpriseId, w.startMs, w.endMs],
    ).map((e: any) => ({
      kind: e.kind, category: e.category, amountCents: e.amount_cents,
      occurredAtMs: e.occurred_at_ms, cancelledAt: e.cancelled_at,
    }));
    return res.json({
      module: "Duzzy Mobility", timezone: "America/Sao_Paulo",
      ...summarizeMobility(list, period, anchor),
    });
  }));

  // Os três períodos de uma vez (cards do dashboard sem 3 chamadas).
  app.get("/api/mobility/overview", authOrBearer, wrap(false, async (req, res, t) => {
    const anchor = anchorOf(req);
    const month = mobilityWindow("month", anchor);
    const week = mobilityWindow("week", anchor);
    const from = Math.min(month.startMs, week.startMs);
    const to = Math.max(month.endMs, week.endMs);
    const list = rows(
      `SELECT kind, category, amount_cents, occurred_at_ms, cancelled_at
         FROM mobility_entries
        WHERE enterprise_id=? AND occurred_at_ms>=? AND occurred_at_ms<?
        ORDER BY occurred_at_ms, id LIMIT 20000`,
      [t.enterpriseId, from, to],
    ).map((e: any) => ({
      kind: e.kind, category: e.category, amountCents: e.amount_cents,
      occurredAtMs: e.occurred_at_ms, cancelledAt: e.cancelled_at,
    }));
    return res.json({
      module: "Duzzy Mobility", timezone: "America/Sao_Paulo",
      day: summarizeMobility(list, "day", anchor),
      week: summarizeMobility(list, "week", anchor),
      month: summarizeMobility(list, "month", anchor),
    });
  }));

  app.get("/api/mobility/entries", authOrBearer, wrap(false, async (req, res, t) => {
    const parts = ["enterprise_id=?"], params: any[] = [t.enterpriseId];
    if (req.query.period) {
      const w = mobilityWindow(periodOf(req), anchorOf(req));
      parts.push("occurred_at_ms>=? AND occurred_at_ms<?");
      params.push(w.startMs, w.endMs);
    }
    const kind = String(req.query.kind || "");
    if (kind) {
      if (!KINDS.includes(kind)) throw bad("kind inválido.", "INVALID_KIND");
      parts.push("kind=?"); params.push(kind);
    }
    const category = String(req.query.category || "");
    if (category) {
      if (!CATEGORIES.includes(category)) throw bad("category inválida.", "INVALID_CATEGORY");
      parts.push("category=?"); params.push(category);
    }
    if (req.query.includeCancelled !== "1") parts.push("cancelled_at IS NULL");
    const limit = Math.min(Math.max(Number(req.query.limit) || 200, 1), 1000);
    const list = rows(
      `SELECT * FROM mobility_entries WHERE ${parts.join(" AND ")}
        ORDER BY occurred_at_ms DESC, id DESC LIMIT ?`,
      [...params, limit],
    ).map(entryView);
    return res.json(list);
  }));

  // Criar lançamento (manual no front, chat via MCP, import/agenda idempotente).
  app.post("/api/mobility/entries", authOrBearer, wrap(true, async (req, res, t) => {
    const b = req.body || {};
    const kind = String(b.kind || (b.category === "corrida" ? "income" : "expense"));
    if (!KINDS.includes(kind)) throw bad("kind deve ser income ou expense.", "INVALID_KIND");
    const category = String(b.category || (kind === "income" ? "corrida" : "outro"));
    if (!CATEGORIES.includes(category))
      throw bad("category deve ser corrida, combustivel, manutencao ou outro.", "INVALID_CATEGORY");
    if (category === "corrida" && kind !== "income")
      throw bad("Corrida é entrada (kind=income).", "INVALID_KIND");
    if (category === "combustivel" && kind !== "expense")
      throw bad("Combustível é saída (kind=expense).", "INVALID_KIND");
    const source = String(b.source || (t.via === "mcp" ? "chat" : "manual"));
    if (!SOURCES.includes(source))
      throw bad("source deve ser manual, chat, import ou agenda.", "INVALID_SOURCE");
    const idem = String(req.get("idempotency-key") || b.idempotencyKey || "").trim().slice(0, 200) || null;
    if (idem) {
      const prev = one(
        "SELECT * FROM mobility_entries WHERE enterprise_id=? AND idempotency_key=?",
        [t.enterpriseId, idem]);
      if (prev) return res.json({ idempotentReplay: true, entry: entryView(prev) });
    }
    const cents = amountCents(b);
    const occurred = occurredAtMs(b);
    const id = await nextId("mobility_entries");
    const created = tx(() => {
      localSqlite.run(
        `INSERT INTO mobility_entries (id,enterprise_id,user_id,kind,category,amount_cents,
           occurred_at_ms,client_name,origin,destination,km,liters,source,external_ref,
           idempotency_key,note,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [id, t.enterpriseId, t.userId, kind, category, cents, occurred,
         text(b.clientName ?? b.client, "clientName", 120),
         text(b.origin, "origin", 200), text(b.destination, "destination", 200),
         optNumber(b.km, "km", 100000), optNumber(b.liters, "liters", 10000),
         source, text(b.externalRef, "externalRef", 200), idem,
         text(b.note, "note", 500), now(), now()]);
      const newId = id ?? lastId();
      queueDurableRow("mobility_entries", newId);
      return newId;
    });
    return durable(res, 201, { entry: entryView(getEntry(t.enterpriseId, created)) });
  }));

  app.patch("/api/mobility/entries/:id", authOrBearer, wrap(true, async (req, res, t) => {
    const e = getEntry(t.enterpriseId, Number(req.params.id));
    if (e.cancelled_at) throw conflict("Lançamento cancelado não pode ser editado.", "ENTRY_CANCELLED");
    const b = req.body || {};
    const kind = b.kind !== undefined ? String(b.kind) : e.kind;
    const category = b.category !== undefined ? String(b.category) : e.category;
    if (!KINDS.includes(kind)) throw bad("kind inválido.", "INVALID_KIND");
    if (!CATEGORIES.includes(category)) throw bad("category inválida.", "INVALID_CATEGORY");
    if (category === "corrida" && kind !== "income")
      throw bad("Corrida é entrada (kind=income).", "INVALID_KIND");
    if (category === "combustivel" && kind !== "expense")
      throw bad("Combustível é saída (kind=expense).", "INVALID_KIND");
    tx(() => {
      localSqlite.run(
        `UPDATE mobility_entries SET kind=?,category=?,amount_cents=?,occurred_at_ms=?,
           client_name=?,origin=?,destination=?,km=?,liters=?,note=?,updated_at=?
         WHERE id=? AND enterprise_id=?`,
        [kind, category,
         b.amountCents !== undefined || b.amount !== undefined || b.value !== undefined
           ? amountCents(b) : e.amount_cents,
         b.occurredAtMs !== undefined || b.occurredAt !== undefined
           ? occurredAtMs(b) : e.occurred_at_ms,
         b.clientName !== undefined || b.client !== undefined
           ? text(b.clientName ?? b.client, "clientName", 120) : e.client_name,
         b.origin !== undefined ? text(b.origin, "origin", 200) : e.origin,
         b.destination !== undefined ? text(b.destination, "destination", 200) : e.destination,
         b.km !== undefined ? optNumber(b.km, "km", 100000) : e.km,
         b.liters !== undefined ? optNumber(b.liters, "liters", 10000) : e.liters,
         b.note !== undefined ? text(b.note, "note", 500) : e.note,
         now(), e.id, t.enterpriseId]);
      queueDurableRow("mobility_entries", e.id);
    });
    return durable(res, 200, { entry: entryView(getEntry(t.enterpriseId, e.id)) });
  }));

  // Excluir = cancelar (soft): sai das contas, histórico permanece.
  app.delete("/api/mobility/entries/:id", authOrBearer, wrap(true, async (req, res, t) => {
    const e = getEntry(t.enterpriseId, Number(req.params.id));
    if (e.cancelled_at) return res.json({ entry: entryView(e) });
    tx(() => {
      localSqlite.run(
        "UPDATE mobility_entries SET cancelled_at=?,updated_at=? WHERE id=? AND enterprise_id=?",
        [now(), now(), e.id, t.enterpriseId]);
      queueDurableRow("mobility_entries", e.id);
    });
    return durable(res, 200, { entry: entryView(getEntry(t.enterpriseId, e.id)) });
  }));

  // ── veículo + sistema elétrico (snapshots/checklists manuais) ────────────
  app.get("/api/mobility/vehicles", authOrBearer, wrap(false, async (_req, res, t) => {
    const list = rows(
      "SELECT * FROM mobility_vehicles WHERE enterprise_id=? ORDER BY id", [t.enterpriseId],
    ).map((v: any) => ({
      id: v.id, name: v.name, plate: v.plate, note: v.note,
      createdAt: v.created_at, updatedAt: v.updated_at,
    }));
    return res.json(list);
  }));

  app.post("/api/mobility/vehicles", authOrBearer, wrap(true, async (req, res, t) => {
    const name = text(req.body?.name, "name", 120);
    if (!name) throw bad("name do veículo é obrigatório.", "REQUIRED");
    const id = await nextId("mobility_vehicles");
    const created = tx(() => {
      localSqlite.run(
        `INSERT INTO mobility_vehicles (id,enterprise_id,user_id,name,plate,note,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?)`,
        [id, t.enterpriseId, t.userId, name,
         text(req.body?.plate, "plate", 20), text(req.body?.note, "note", 500), now(), now()]);
      const newId = id ?? lastId();
      queueDurableRow("mobility_vehicles", newId);
      return newId;
    });
    const v = one("SELECT * FROM mobility_vehicles WHERE id=? AND enterprise_id=?", [created, t.enterpriseId]);
    return durable(res, 201, { vehicle: { id: v.id, name: v.name, plate: v.plate, note: v.note } });
  }));

  app.get("/api/mobility/vehicle-snapshots", authOrBearer, wrap(false, async (req, res, t) => {
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    const list = rows(
      `SELECT * FROM mobility_vehicle_snapshots WHERE enterprise_id=?
        ORDER BY captured_at_ms DESC, id DESC LIMIT ?`,
      [t.enterpriseId, limit],
    ).map(snapshotView);
    return res.json(list);
  }));

  // Snapshot só manual (botão "salvar leitura"): leitura ao vivo fica no aparelho.
  app.post("/api/mobility/vehicle-snapshots", authOrBearer, wrap(true, async (req, res, t) => {
    const b = req.body || {};
    const source = String(b.source || "manual");
    if (!["manual", "obd2", "simulation"].includes(source))
      throw bad("source deve ser manual, obd2 ou simulation.", "INVALID_SOURCE");
    const json = (v: any, field: string) => {
      if (v === undefined || v === null) return null;
      const s = JSON.stringify(v);
      if (s.length > 20000) throw bad(`${field} grande demais.`, "TOO_LARGE");
      return s;
    };
    const id = await nextId("mobility_vehicle_snapshots");
    const created = tx(() => {
      localSqlite.run(
        `INSERT INTO mobility_vehicle_snapshots (id,enterprise_id,user_id,vehicle_id,source,
           rpm,speed_kmh,fuel_pct,voltage_v,coolant_c,dtcs_json,lights_json,electrical_json,
           note,captured_at_ms,created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [id, t.enterpriseId, t.userId,
         Number.isSafeInteger(Number(b.vehicleId)) && b.vehicleId != null ? Number(b.vehicleId) : null,
         source,
         optNumber(b.rpm, "rpm", 20000), optNumber(b.speedKmh, "speedKmh", 400),
         optNumber(b.fuelPct, "fuelPct", 100), optNumber(b.voltageV, "voltageV", 40),
         b.coolantC === undefined || b.coolantC === null ? null
           : (() => { const n = Number(b.coolantC);
               if (!Number.isFinite(n) || n < -50 || n > 200) throw bad("coolantC inválido.", "INVALID_NUMBER");
               return n; })(),
         json(b.dtcs, "dtcs"), json(b.lights, "lights"), json(b.electrical, "electrical"),
         text(b.note, "note", 500), occurredAtMs(b), now()]);
      const newId = id ?? lastId();
      queueDurableRow("mobility_vehicle_snapshots", newId);
      return newId;
    });
    const s = one("SELECT * FROM mobility_vehicle_snapshots WHERE id=? AND enterprise_id=?",
      [created, t.enterpriseId]);
    return durable(res, 201, { snapshot: snapshotView(s) });
  }));
}
