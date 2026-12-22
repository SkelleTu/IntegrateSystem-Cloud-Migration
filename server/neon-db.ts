import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "../shared/pg-schema.js";

const connectionString = process.env.DATABASE_URL?.trim();

// QA isolado só com marca explícita (ex.: serviço Cloud Run de homologação
// com AURA_QA_RUNTIME=true); em produção DATABASE_URL continua obrigatória.
const allowEphemeralQa = process.env.AURA_QA_RUNTIME === "true";
// MODO LOCAL (app no aparelho): Neon é uma das fontes possíveis via env;
// sem DATABASE_URL o app segue com Turso/checkpoint Drive/cache operacional.
const localMode = /^(1|true|yes)$/i.test(String(process.env.AURA_LOCAL_MODE || "").trim());

if (process.env.NODE_ENV === "production" && !connectionString && !allowEphemeralQa && !localMode) {
  throw new Error("[DB] DATABASE_URL is required in production before Neon can be activated.");
}

export const neonPool = connectionString
  ? new Pool({
      connectionString,
      ssl: { rejectUnauthorized: true },
      max: Number(process.env.PG_POOL_MAX || 5),
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      // Sem query_timeout, uma query Neon pendurada segurava o initApp
      // (setupDatabase) indefinidamente e a API nunca ficava pronta.
      query_timeout: 15_000,
      statement_timeout: 15_000,
      keepAlive: true,
    })
  : null;

// Neon poolers reject startup "options"; set the schema on each physical
// connection before application queries use it.
if (neonPool) {
  neonPool.on("connect", (client) => {
    void client.query("SET search_path TO public").catch((error) => {
      console.error("[DB] Failed to set Neon search_path to public:", error);
    });
  });
}

export const neonDb = neonPool ? drizzle(neonPool, { schema }) : null;

export async function verifyNeonConnection(): Promise<{ ok: boolean; latencyMs: number }> {
  if (!neonPool) throw new Error("[DB] Neon is not configured.");
  const startedAt = Date.now();
  const result = await neonPool.query("SELECT current_schema() AS schema");
  if (result.rows[0]?.schema !== "public") {
    throw new Error(`[DB] Expected public schema, received: ${String(result.rows[0]?.schema || "none")}`);
  }
  return { ok: true, latencyMs: Date.now() - startedAt };
}

export async function closeNeonPool(): Promise<void> {
  if (neonPool) await neonPool.end();
}
