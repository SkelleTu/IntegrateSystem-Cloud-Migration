/**
 * Guarda de memória do checkpoint SQLite -> Google Drive (22/12/2026).
 *
 * Causa do restart no Render Free (512MiB): o sql.js vive em RAM
 * (RSS ~287MiB com o banco restaurado) e localSqlite.export() cria uma
 * CÓPIA inteira do banco (~179MiB); o upload antigo ainda passava esse
 * Buffer como body do fetch e calculava MD5 sobre ele 2x. A guarda
 * antiga (adiar só acima de 1400MiB, teto do Cloud Run 2Gi) nunca
 * disparava no Free — o processo estourava os 512MiB e reiniciava.
 *
 * Sem imports: testável isolada (scripts/verify-render-aura.ts).
 */
import { isRenderRuntime } from "./cloud-run-url.js";

type EnvLike = Record<string, string | undefined>;

/** Limite de memória do container, em MiB; null = sem limite conhecido. */
export function memoryLimitMb(env: EnvLike = process.env): number | null {
  const override = Number(env.AURA_MEMORY_LIMIT_MB || 0);
  if (Number.isFinite(override) && override > 0) return Math.floor(override);
  if (isRenderRuntime(env)) return 512; // Render Free
  if (String(env.K_SERVICE || "").trim()) return 2048; // Cloud Run (2Gi)
  return null;
}

export type BackupMemoryDecision = {
  allow: boolean;
  rssMb: number;
  exportMb: number;
  projectedMb: number;
  ceilingMb: number;
  limitMb: number | null;
  reason: string;
};

/**
 * Decide se o export cabe: pico estimado = RSS atual + cópia do export
 * + folga fixa de 16MiB (chunks de stream/MD5). Teto = limite - 16MiB
 * de reserva para o resto do processo não morrer junto. Sem limite
 * conhecido mantém o comportamento antigo (adiar acima de 1400MiB RSS).
 * Adiar NÃO é erro: escrita crítica já está durável no Neon
 * (durability.ts); o checkpoint tenta de novo quando o RSS baixar.
 */
export function backupMemoryDecision(input: {
  rssMb: number;
  exportMb: number;
  limitMb: number | null;
}): BackupMemoryDecision {
  const rssMb = Math.max(0, Math.round(input.rssMb));
  const exportMb = Math.max(0, Math.round(input.exportMb));
  const projectedMb = rssMb + exportMb + 16;
  if (!input.limitMb) {
    const allow = rssMb <= 1400;
    return {
      allow,
      rssMb,
      exportMb,
      projectedMb,
      ceilingMb: 1400,
      limitMb: null,
      reason: allow
        ? "sem limite conhecido; RSS abaixo de 1400MiB"
        : `rss=${rssMb}MiB acima do teto seguro de 1400MiB`,
    };
  }
  const ceilingMb = input.limitMb - 16;
  const allow = projectedMb <= ceilingMb;
  return {
    allow,
    rssMb,
    exportMb,
    projectedMb,
    ceilingMb,
    limitMb: input.limitMb,
    reason: allow
      ? `pico estimado ${projectedMb}MiB cabe no limite de ${input.limitMb}MiB`
      : `pico estimado ${projectedMb}MiB (rss=${rssMb}MiB + export=${exportMb}MiB) ` +
        `acima do teto seguro de ${ceilingMb}MiB (limite ${input.limitMb}MiB)`,
  };
}

/** Coalescência do checkpoint após escrita durável: no Free, agrupar. */
export function durableCheckpointDelayMs(env: EnvLike = process.env): number {
  const limit = memoryLimitMb(env);
  return limit !== null && limit <= 512 ? 30_000 : 1_500;
}

/** Primeira exportação após o boot: no Free, esperar o RSS assentar. */
export function firstExportDelayMs(env: EnvLike = process.env): number {
  const limit = memoryLimitMb(env);
  return limit !== null && limit <= 512 ? 300_000 : 120_000;
}
