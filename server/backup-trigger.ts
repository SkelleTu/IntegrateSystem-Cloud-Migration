/**
 * Gatilho do checkpoint SQLite -> Google Drive (22/12/2026, ordem Victor).
 *
 * Regra: backup só consome quando há informação nova para trocar.
 * Plataforma parada (sem escrita durável pendente) NÃO exporta o banco
 * inteiro (~179MiB) — nem por idade do checkpoint, nem a cada boot/wake
 * do Render Free, nem em retry de erro antigo sem escrita nova.
 *
 * Exporta somente quando:
 *  - há escrita durável ainda não checkpointada (pendingWrites > 0), ou
 *  - ainda não existe checkpoint confirmado nenhum (primeiro backup).
 *
 * Sem imports: testável isolada (scripts/verify-backup-so-com-mudanca.ts).
 */
export function shouldExportBackup(input: {
  /** Escritas duráveis ainda não confirmadas no checkpoint. */
  pendingWrites: number;
  /** Último checkpoint confirmado (local, restaurado ou do Drive). */
  confirmedAt: number | null;
}): boolean {
  if (input.pendingWrites > 0) return true;
  return input.confirmedAt === null;
}
