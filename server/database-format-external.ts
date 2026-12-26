// server/database-format-external.ts — tabelas fora do SQLite (Neon):
// terminal (Renda Variável) e espelhos de marketing. Adaptador do núcleo
// de formatação (server/database-format.ts, Victor 25/12/2026).
//
// Terminal vive SÓ no Neon (server/terminal/db.ts): sem este adaptador,
// "formatar terminal" apagaria nada e o checkpoint SQLite não traria os
// dados de volta. Aqui: contagem por alcance, snapshot p/ embutir no
// checkpoint, exclusão transacional e restauração integral.
// Credenciais/tokens/pairings/OAuth do terminal NÃO entram (protegidos).

import { neonPool } from "./neon-db.js";
import {
  EXTERNAL_TABLE_OWNERS,
  type ExternalScopeContext,
  type ExternalTablesAdapter,
} from "./database-format.js";

// PK de cada tabela externa (p/ restauração com ON CONFLICT).
const EXTERNAL_PK: Record<string, string[]> = {
  terminal_operations: ["id"],
  terminal_positions: ["id"],
  terminal_auto_executions: ["id"],
  terminal_strategy_analyses: ["id"],
  terminal_strategy_logs: ["id"],
  terminal_sync_conflicts: ["id"],
  terminal_profit_goals: ["user_id"],
  terminal_strategy_settings: ["user_id"],
  terminal_test_strategy: ["user_id"],
  terminal_copy_test_strategy: ["user_id"],
  terminal_original_session_override: ["user_id"],
  terminal_sync_mode: ["user_id"],
  terminal_sync_fields: ["user_id", "field"],
  aura_marketing_agent_runs: ["id"],
  aura_marketing_agent_memory: ["id"],
  aura_marketing_automations: ["id"],
  aura_marketing_automation_runs: ["id"],
  aura_marketing_browser_jobs: ["id"],
};

const qi = (ident: string) => '"' + ident.replace(/"/g, '""') + '"';

async function existingTables(client: any, tables: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (const table of tables) {
    const r = await client.query("SELECT to_regclass($1) AS reg", [`public.${table}`]);
    if (r.rows[0]?.reg) out.add(table);
  }
  return out;
}

async function columnsOf(client: any, table: string): Promise<Set<string>> {
  const r = await client.query(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema='public' AND table_name=$1`, [table]);
  return new Set(r.rows.map((row: any) => String(row.column_name)));
}

/** Predicado parametrizado do alcance p/ uma tabela externa. */
async function predicate(
  client: any, table: string, ctx: ExternalScopeContext,
): Promise<{ where: string; params: any[] } | null> {
  const owner = EXTERNAL_TABLE_OWNERS[table] || "shared";
  const cols = await columnsOf(client, table);
  if (ctx.kind === "all") {
    if (ctx.systemMaster) return { where: "TRUE", params: [] };
    if (cols.has("enterprise_id")) {
      return { where: "enterprise_id = $1", params: [ctx.enterpriseId] };
    }
    if (cols.has("user_id")) {
      return { where: "user_id = ANY($1::int[])", params: [ctx.enterpriseUserIds] };
    }
    if (owner === "via_automation") {
      return {
        where: "automation_id IN (SELECT id FROM aura_marketing_automations WHERE enterprise_id = $1)",
        params: [ctx.enterpriseId],
      };
    }
    return null; // global sem empresa: só dono do sistema
  }
  const target = ctx.targetUserId;
  if (target == null) return null;
  switch (owner) {
    case "user_id":
    case "actor_user_id":
      return cols.has(owner) ? { where: `${qi(owner)} = $1`, params: [target] } : null;
    case "via_automation":
      return {
        where: "automation_id IN (SELECT id FROM aura_marketing_automations WHERE actor_user_id = $1)",
        params: [target],
      };
    default:
      return null; // compartilhado: só no alcance "tudo"
  }
}

export function createNeonExternalAdapter(): ExternalTablesAdapter {
  return {
    configured: () => neonPool != null,

    async previewCounts(tables, ctx) {
      const counts: Record<string, number> = {};
      if (!neonPool) return counts;
      const client = await neonPool.connect();
      try {
        const existing = await existingTables(client, tables);
        for (const table of tables) {
          if (!existing.has(table)) { counts[table] = 0; continue; }
          const p = await predicate(client, table, ctx);
          if (!p) { counts[table] = 0; continue; }
          const r = await client.query(
            `SELECT COUNT(*)::int AS n FROM ${qi(table)} WHERE ${p.where}`, p.params);
          counts[table] = Number(r.rows[0]?.n || 0);
        }
        return counts;
      } finally {
        client.release();
      }
    },

    async snapshot(tables) {
      const out: Record<string, any[]> = {};
      if (!neonPool) return out;
      const client = await neonPool.connect();
      try {
        const existing = await existingTables(client, tables);
        for (const table of tables) {
          if (!existing.has(table)) { out[table] = []; continue; }
          const r = await client.query(`SELECT * FROM ${qi(table)}`);
          out[table] = r.rows;
        }
        return out;
      } finally {
        client.release();
      }
    },

    async deleteScope(tables, ctx) {
      const deleted: Record<string, number> = {};
      if (!neonPool) return deleted;
      const client = await neonPool.connect();
      try {
        await client.query("BEGIN");
        const existing = await existingTables(client, tables);
        // Filhos antes dos pais (automation_runs antes de automations).
        const ordered = [...tables].sort((a, b) =>
          (a === "aura_marketing_automation_runs" ? -1 : 0) -
          (b === "aura_marketing_automation_runs" ? -1 : 0));
        for (const table of ordered) {
          if (!existing.has(table)) { deleted[table] = 0; continue; }
          const p = await predicate(client, table, ctx);
          if (!p) { deleted[table] = 0; continue; }
          const r = await client.query(
            `DELETE FROM ${qi(table)} WHERE ${p.where}`, p.params);
          deleted[table] = Number(r.rowCount || 0);
        }
        await client.query("COMMIT");
        return deleted;
      } catch (e) {
        await client.query("ROLLBACK").catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },

    async restoreAll(snapshot) {
      const restored: Record<string, number> = {};
      if (!neonPool) return restored;
      const client = await neonPool.connect();
      try {
        await client.query("BEGIN");
        const tables = Object.keys(snapshot);
        const existing = await existingTables(client, tables);
        const ordered = [...tables].sort((a, b) =>
          (a === "aura_marketing_automations" ? -1 : 0) -
          (b === "aura_marketing_automations" ? -1 : 0));
        for (const table of ordered) {
          if (!existing.has(table)) { restored[table] = 0; continue; }
          await client.query(`DELETE FROM ${qi(table)}`);
          const rows = snapshot[table] || [];
          const cols = await columnsOf(client, table);
          let inserted = 0;
          for (const row of rows) {
            const keys = Object.keys(row).filter((k) => cols.has(k));
            if (!keys.length) continue;
            const pk = (EXTERNAL_PK[table] || ["id"]).filter((k) => keys.includes(k));
            const placeholders = keys.map((_, i) => `$${i + 1}`).join(",");
            const conflict = pk.length
              ? ` ON CONFLICT (${pk.map(qi).join(",")}) DO UPDATE SET ` +
                keys.filter((k) => !pk.includes(k))
                  .map((k) => `${qi(k)} = EXCLUDED.${qi(k)}`).join(", ")
              : "";
            const sql = conflict && keys.some((k) => !pk.includes(k))
              ? `INSERT INTO ${qi(table)}(${keys.map(qi).join(",")}) VALUES(${placeholders})${conflict}`
              : `INSERT INTO ${qi(table)}(${keys.map(qi).join(",")}) VALUES(${placeholders})` +
                (pk.length ? ` ON CONFLICT (${pk.map(qi).join(",")}) DO NOTHING` : "");
            const values = keys.map((k) => {
              const v = row[k];
              return v !== null && typeof v === "object" && !(v instanceof Date)
                ? JSON.stringify(v) : v;
            });
            await client.query(sql, values);
            inserted++;
          }
          restored[table] = inserted;
        }
        await client.query("COMMIT");
        return restored;
      } catch (e) {
        await client.query("ROLLBACK").catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
  };
}
