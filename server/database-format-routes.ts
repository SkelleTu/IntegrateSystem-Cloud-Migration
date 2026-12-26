// server/database-format-routes.ts — rotas de FORMATAR/LIMPAR BANCO e
// checkpoints por dia (Victor, 25/12/2026 20:09). Núcleo em
// server/database-format.ts; aqui só a fiação real: sessão, lock de
// manutenção, storage (Drive nomeado ou pasta local), tombstones duráveis,
// checkpoint canônico pós-formatação e réplica de contingência.

import type { Express, Request, Response, NextFunction } from "express";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import initSqlJs from "sql.js";
import {
  localSqlite, persistLocalSqlite, flushLocalSqliteCache,
  tryAcquireMaintenanceLock, releaseMaintenanceLock,
} from "./db.js";
import {
  DatabaseFormatter, FormatError, FORMAT_SECTORS,
  type CheckpointStorage, type FormatActor, type FormatScope, type FormatSelection,
} from "./database-format.js";
import { createNeonExternalAdapter } from "./database-format-external.js";
import {
  driveCheckpointConfigured, createNamedDriveCheckpoint,
  downloadNamedDriveCheckpoint, deleteNamedDriveCheckpoint,
  backupSqliteToGoogleDrive,
} from "./googleDriveBackup.js";
import { DURABLE_TABLES, queueDurableKeys, flushDurableRows } from "./durability.js";
import { runReplicaSync } from "./replicaSync.js";
import { isLocalMode, localCachePath } from "./local-mode.js";

const SYSTEM_OWNER_USERNAMES = new Set(
  String(process.env.AURA_SYSTEM_OWNER_USERNAMES || "skelletu,orquideas")
    .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
);

function actorFromRequest(req: Request): FormatActor | null {
  const user: any = (req as any).user;
  if (!user || !Number(user.id)) return null;
  return {
    id: Number(user.id),
    username: String(user.username || ""),
    role: String(user.role || ""),
    enterpriseId: user.enterpriseId == null ? null : Number(user.enterpriseId),
    systemMaster: SYSTEM_OWNER_USERNAMES.has(String(user.username || "").trim().toLowerCase()),
    masterAuthorized: user.__masterAccessAuthorized === true,
  };
}

/** Só conta mestre: owner/admin, dono do sistema ou autorização temporária. */
function requireFormatMaster(req: Request, res: Response, next: NextFunction) {
  const actor = actorFromRequest(req);
  const role = String(actor?.role || "").trim().toLowerCase();
  const allowed = Boolean(actor) && (
    actor!.systemMaster || actor!.masterAuthorized === true ||
    role === "owner" || role === "admin");
  if (!allowed) {
    return res.status(403).json({
      ok: false, code: "FORMAT_MASTER_ONLY",
      message: "Formatar/limpar o banco e checkpoints são exclusivos da conta mestre (owner/admin). Funcionário subordinado não tem acesso.",
    });
  }
  (req as any).formatActor = actor;
  next();
}

function localCheckpointDir(): string | null {
  const configured = String(process.env.AURA_CHECKPOINT_DIR || "").trim();
  if (configured) return path.resolve(configured);
  if (isLocalMode()) return path.join(path.dirname(localCachePath()), "aura-checkpoints");
  return null; // produção sem Drive: filesystem efêmero não é checkpoint
}

function createStorage(): CheckpointStorage {
  if (driveCheckpointConfigured()) {
    return {
      describe: () => "Google Drive (checkpoint nomeado, nunca sobrescrito)",
      save: (name) => createNamedDriveCheckpoint(name),
      load: (_storage, ref) => downloadNamedDriveCheckpoint(ref),
      remove: (_storage, ref) => deleteNamedDriveCheckpoint(ref),
    };
  }
  const dir = localCheckpointDir();
  if (dir) {
    const safeRef = (ref: string) => {
      const base = path.basename(String(ref || ""));
      if (!/^aura-checkpoint-[A-Za-z0-9-]+\.db$/.test(base)) {
        throw new Error("Referência de checkpoint inválida.");
      }
      return path.join(dir, base);
    };
    return {
      describe: () => `Pasta local de checkpoints (${dir})`,
      async save(name, bytes) {
        fs.mkdirSync(dir, { recursive: true });
        const data = bytes();
        const target = safeRef(name);
        const tmp = target + ".tmp-" + process.pid;
        fs.writeFileSync(tmp, data);
        fs.renameSync(tmp, target);
        return {
          storage: "local", ref: path.basename(target),
          sizeBytes: data.byteLength,
          sha256: createHash("sha256").update(data).digest("hex"),
        };
      },
      async load(_storage, ref) {
        return new Uint8Array(fs.readFileSync(safeRef(ref)));
      },
      async remove(_storage, ref) {
        fs.unlinkSync(safeRef(ref));
      },
    };
  }
  return {
    describe: () => "Nenhum destino durável de checkpoint configurado (Google Drive ausente)",
    async save() {
      throw new Error("Google Drive não configurado e sem pasta local de checkpoints: formatar sem checkpoint durável é proibido.");
    },
    async load() { throw new Error("Sem destino de checkpoint configurado."); },
    async remove() { throw new Error("Sem destino de checkpoint configurado."); },
  };
}

let sqlPromise: Promise<any> | null = null;
async function getFormatter(): Promise<DatabaseFormatter> {
  if (!sqlPromise) sqlPromise = initSqlJs();
  const SQL = await sqlPromise;
  return new DatabaseFormatter({
    db: localSqlite as any,
    storage: createStorage(),
    external: createNeonExternalAdapter(),
    openSqlite: (bytes) => new SQL.Database(bytes),
    systemOwnerUsernames: SYSTEM_OWNER_USERNAMES,
    persist: () => {
      persistLocalSqlite();
      if (isLocalMode()) { try { flushLocalSqliteCache(); } catch {} }
    },
  });
}

function parseSelection(body: any): FormatSelection {
  const rawScope = body?.scope || {};
  let scope: FormatScope;
  if (rawScope.kind === "all") scope = { kind: "all" };
  else if (rawScope.kind === "master") scope = { kind: "master" };
  else if (rawScope.kind === "employee") scope = { kind: "employee", userId: Number(rawScope.userId) };
  else throw new FormatError(400, "FORMAT_SCOPE_INVALID", "Alcance inválido. Use funcionário específico, mestre ou tudo.");
  const sectors = Array.isArray(body?.sectors) ? body.sectors.map(String) : undefined;
  const subscopes = Array.isArray(body?.subscopes) ? body.subscopes.map(String) : undefined;
  return { scope, sectors, subscopes };
}

function sendError(res: Response, error: any) {
  if (error instanceof FormatError) {
    return res.status(error.status).json({
      ok: false, code: error.code, message: error.message, details: error.details ?? null,
    });
  }
  console.error("[DATABASE FORMAT]", error);
  return res.status(500).json({ ok: false, code: "FORMAT_FAILED", message: error?.message || String(error) });
}

/** Lock de manutenção: backup/réplica não rodam no meio da operação. */
async function withFormatLock<T>(fn: () => Promise<T>): Promise<T> {
  if (!tryAcquireMaintenanceLock("database-format")) {
    throw new FormatError(409, "FORMAT_BUSY",
      "Outra manutenção está em andamento (backup/réplica/formatação). Aguarde e tente de novo.");
  }
  try {
    return await fn();
  } finally {
    releaseMaintenanceLock("database-format");
  }
}

/**
 * Anti-ressurreição depois de formatar/restaurar:
 * 1) tombstones/upserts duráveis no Neon (merge não traz de volta);
 * 2) checkpoint canônico do Drive atualizado p/ o estado novo (boot não
 *    restaura o pré-formatação) — formatação usa a rota intencional que
 *    preserva o arquivo diário e o checkpoint nomeado;
 * 3) réplica de contingência reconciliada (snapshot apaga o formatado).
 * Falha de sync vira aviso explícito, nunca sucesso fingido.
 */
async function syncAfterFormat(
  deletedDurableKeys: Record<string, Array<string | number>>,
  checkpointId: string,
): Promise<{ warnings: string[]; canonicalCheckpointId: string | null }> {
  const warnings: string[] = [];
  for (const [table, keys] of Object.entries(deletedDurableKeys)) {
    queueDurableKeys(table, keys);
  }
  try {
    await flushDurableRows();
  } catch (e: any) {
    warnings.push(`Tombstones do Neon pendentes (fila persistente tenta de novo): ${e?.message || e}`);
  }
  persistLocalSqlite();
  if (isLocalMode()) { try { flushLocalSqliteCache(); } catch {} }
  let canonicalCheckpointId: string | null = null;
  if (driveCheckpointConfigured()) {
    canonicalCheckpointId = await backupSqliteToGoogleDrive({
      force: true, intentionalFormatCheckpointId: checkpointId,
    }).catch(() => null);
    if (!canonicalCheckpointId) {
      warnings.push("Checkpoint canônico do Drive não confirmado após a formatação; o scheduler tenta de novo e o checkpoint nomeado pré-formatação está guardado.");
    }
  }
  void runReplicaSync({ manual: true }).catch(() => {}); // formatar/restaurar = manual
  return { warnings, canonicalCheckpointId };
}

async function syncAfterRestore(
  durableKeysAfter: Record<string, Array<string | number>>,
  durableKeysRemoved: Record<string, Array<string | number>>,
): Promise<{ warnings: string[]; canonicalCheckpointId: string | null }> {
  const warnings: string[] = [];
  for (const [table, keys] of Object.entries(durableKeysAfter)) queueDurableKeys(table, keys);
  for (const [table, keys] of Object.entries(durableKeysRemoved)) queueDurableKeys(table, keys);
  try {
    await flushDurableRows();
  } catch (e: any) {
    warnings.push(`Sync durável do Neon pendente (fila persistente tenta de novo): ${e?.message || e}`);
  }
  persistLocalSqlite();
  if (isLocalMode()) { try { flushLocalSqliteCache(); } catch {} }
  let canonicalCheckpointId: string | null = null;
  if (driveCheckpointConfigured()) {
    canonicalCheckpointId = await backupSqliteToGoogleDrive({ force: true }).catch(() => null);
    if (!canonicalCheckpointId) {
      warnings.push("Checkpoint canônico do Drive não confirmado após a restauração; o scheduler tenta de novo.");
    }
  }
  void runReplicaSync({ manual: true }).catch(() => {}); // formatar/restaurar = manual
  return { warnings, canonicalCheckpointId };
}

export function registerDatabaseFormatRoutes(app: Express): void {
  app.get("/api/database/format/options", requireFormatMaster, async (req, res) => {
    try {
      const actor = (req as any).formatActor as FormatActor;
      const formatter = await getFormatter();
      res.json({
        ok: true,
        actor: {
          id: actor.id, username: actor.username, role: actor.role,
          systemMaster: actor.systemMaster, enterpriseId: actor.enterpriseId,
        },
        employees: formatter.listEmployees(actor),
        sectors: FORMAT_SECTORS.map((s) => ({
          id: s.id, label: s.label,
          subscopes: s.subscopes.map((sub) => ({
            id: sub.id, label: sub.label,
            tables: sub.tables.map((tb) => ({ table: tb.table, external: Boolean(tb.external) })),
          })),
        })),
        checkpointStorage: createStorage().describe(),
        externalConfigured: createNeonExternalAdapter().configured(),
      });
    } catch (error) { sendError(res, error); }
  });

  app.post("/api/database/format/preview", requireFormatMaster, async (req, res) => {
    try {
      const actor = (req as any).formatActor as FormatActor;
      const formatter = await getFormatter();
      const preview = await formatter.preview(actor, parseSelection(req.body));
      res.json({ ok: true, preview });
    } catch (error) { sendError(res, error); }
  });

  app.post("/api/database/format", requireFormatMaster, async (req, res) => {
    try {
      const actor = (req as any).formatActor as FormatActor;
      const formatter = await getFormatter();
      const selection = parseSelection(req.body);
      const result = await withFormatLock(() => formatter.format(
        actor, selection, String(req.body?.confirmation || ""),
        req.body?.expectedTotal === undefined ? undefined : Number(req.body.expectedTotal),
        DURABLE_TABLES,
      ));
      const sync = await syncAfterFormat(result.deletedDurableKeys, result.checkpoint.id);
      res.json({
        ok: true,
        checkpoint: result.checkpoint,
        deleted: result.deleted,
        totalDeleted: result.totalDeleted,
        sync,
      });
    } catch (error: any) {
      // Parcial externo: SQLite já formatou — tombstones/canônico ainda
      // precisam rodar p/ o formatado não ressuscitar.
      if (error instanceof FormatError && error.code === "FORMAT_EXTERNAL_PARTIAL") {
        const details: any = error.details || {};
        const sync = await syncAfterFormat(details.deletedDurableKeys || {}, details.checkpointId)
          .catch((e: any) => ({ warnings: [String(e?.message || e)], canonicalCheckpointId: null }));
        return res.status(error.status).json({
          ok: false, code: error.code, message: error.message, details, sync,
        });
      }
      sendError(res, error);
    }
  });

  app.get("/api/database/checkpoints", requireFormatMaster, async (req, res) => {
    try {
      const actor = (req as any).formatActor as FormatActor;
      const formatter = await getFormatter();
      res.json({
        ok: true,
        days: formatter.listCheckpoints(actor),
        audit: formatter.listAudit(actor, 30),
        checkpointStorage: createStorage().describe(),
        canRestore: actor.systemMaster || actor.masterAuthorized === true,
      });
    } catch (error) { sendError(res, error); }
  });

  app.post("/api/database/checkpoints", requireFormatMaster, async (req, res) => {
    try {
      const actor = (req as any).formatActor as FormatActor;
      const formatter = await getFormatter();
      const checkpoint = await withFormatLock(() => formatter.createCheckpoint(actor, {
        kind: "manual",
        label: String(req.body?.label || "").trim().slice(0, 120) || "Checkpoint manual",
      }));
      // Metadado do checkpoint também no canônico (não some num restart).
      const warnings: string[] = [];
      if (driveCheckpointConfigured()) {
        const canonical = await backupSqliteToGoogleDrive({ force: true }).catch(() => null);
        if (!canonical) warnings.push("Checkpoint criado; canônico do Drive não confirmado agora (scheduler tenta de novo).");
      }
      res.json({ ok: true, checkpoint, warnings });
    } catch (error) { sendError(res, error); }
  });

  app.post("/api/database/checkpoints/:id/restore", requireFormatMaster, async (req, res) => {
    try {
      const actor = (req as any).formatActor as FormatActor;
      const formatter = await getFormatter();
      const result = await withFormatLock(() => formatter.restoreCheckpoint(
        actor, String(req.params.id), String(req.body?.confirmation || ""), DURABLE_TABLES,
      ));
      const sync = await syncAfterRestore(result.durableKeysAfter, result.durableKeysRemoved);
      res.json({
        ok: true,
        checkpoint: result.checkpoint,
        safetyCheckpoint: result.safetyCheckpoint,
        restoredTables: result.restoredTables,
        externalRestored: result.externalRestored,
        sync,
      });
    } catch (error) { sendError(res, error); }
  });

  app.delete("/api/database/checkpoints/:id", requireFormatMaster, async (req, res) => {
    try {
      const actor = (req as any).formatActor as FormatActor;
      const formatter = await getFormatter();
      const result = await withFormatLock(() => formatter.deleteCheckpoint(
        actor, String(req.params.id), String(req.body?.confirmation || ""),
      ));
      res.json({ ok: true, ...result });
    } catch (error) { sendError(res, error); }
  });

  app.get("/api/database/format/audit", requireFormatMaster, async (req, res) => {
    try {
      const actor = (req as any).formatActor as FormatActor;
      const formatter = await getFormatter();
      res.json({ ok: true, audit: formatter.listAudit(actor, 100) });
    } catch (error) { sendError(res, error); }
  });
}
