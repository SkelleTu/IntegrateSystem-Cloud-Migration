// Lógica pura do status da bolinha (21/12/2026, correção definitiva).
// Sem imports: testável isolada (scripts/verify-bolinha-definitiva.ts) e
// usada por /api/db/status para subordinada E master com a mesma regra.
//
// Regras:
// - Erro só é "vigente" se ocorreu DEPOIS do último checkpoint confirmado.
//   Erro antigo (de outra instância, de listagem, pré-restore) nunca pinta
//   amarelo para sempre: sucesso posterior aposenta o erro.
// - Verde = checkpoint confirmado há <=30min (export de ~180MB leva
//   minutos e o intervalo é 5min; exigir <=10min fazia piscar). Erro
//   vigente dentro da janela é exposto nos campos, mas a cor segue a
//   idade do checkpoint confirmado — retry transitório não pisca.
// - Graça de boot honesta: relógio a partir do ready/scheduler (não do
//   nascimento do processo), só com checkpoint restaurado, Drive
//   disponível, nenhum sucesso novo ainda e NENHUM erro vigente (erro na
//   1ª tentativa cancela a graça na hora). `durable` continua exigindo
//   checkpoint fresco: graça nunca finge confirmação.
// - Graça de WAKE (21/12 16:59, bolinha amarela voltou): entre usos a
//   instância hiberna, o checkpoint envelhece >30min e, ao reabrir, a
//   graça de boot não valia (já havia sucesso posterior ao restore) —
//   amarelo em operação saudável até o export de ~179MB fechar. Verde =
//   operando sem erro real: scheduler (re)iniciado há <15min (wake/boot)
//   OU export em andamento (tentativa há <30min), sempre sem erro
//   vigente. Idade do checkpoint sozinha nunca amarela quem está
//   operando/exportando; `durable` segue separado e honesto.
// - Checkpoint confirmado pode vir do metadado do Drive (outra instância
//   escreveu): confirmedSource="drive" — a servidora aprende o alheio.

export type BackupErrorInfo = {
  message: string;
  at: number;
  stage: string;
};

export const CHECKPOINT_FRESH_MS = 10 * 60_000;
export const CHECKPOINT_HEALTHY_MS = 30 * 60_000;
// 1ª exportação sai 120s após o scheduler e o export+upload de ~180MB
// leva minutos (21/12: graça de 7min do uptime expirou antes do 1º
// checkpoint fechar). 15min do ready cobre com folga; erro cancela antes.
export const BOOT_GRACE_MS = 15 * 60_000;

export function isCurrentBackupError(
  error: BackupErrorInfo | null | undefined,
  confirmedAt: number | null,
): boolean {
  if (!error || !Number.isFinite(error.at)) return false;
  return confirmedAt === null || error.at > confirmedAt;
}

export type DbStatusInput = {
  now: number;
  driveAvailable: boolean;
  /** Último sucesso confirmado nesta instância (ou checkpoint restaurado). */
  localConfirmedAt: number | null;
  /** modifiedTime do canônico no Drive (checkpoint de outra instância). */
  driveConfirmedAt: number | null;
  /** modifiedTime do checkpoint restaurado no boot, se houve restore. */
  restoredAt: number | null;
  /** Quando o scheduler de backup (re)iniciou: relógio da graça. */
  schedulerStartedAt: number | null;
  /** Erro canônico com timestamp/estágio (listagem/diário têm os seus). */
  error: BackupErrorInfo | null;
  /** Export de checkpoint em andamento agora. */
  exportInFlight?: boolean;
  /** Início da última tentativa de export. */
  lastAttemptAt?: number | null;
  /** Export adiado (RSS/lock) — retry curto, não é erro. */
  deferredAt?: number | null;
  /** Há escrita durável ainda não checkpointada (informação nova). */
  durableCheckpointPending?: boolean;
  /** CONTINGÊNCIA (Victor, 23/12/2026 11:33): o Google Drive é o banco
   *  PRINCIPAL em todos os dispositivos/aplicativos; Neon/Turso/SQLite
   *  local são contingência/espelho. Sync Neon recente sem pendência =
   *  contingência saudável, NUNCA verde perfeito nem "Drive não exigido":
   *  sem Drive provisionado/sincronizando o status é instável (amarelo
   *  honesto) até o principal conectar. */
  localNeonSync?: {
    configured: boolean;
    lastSyncAt: number | null;
    pending: number;
  } | null;
};

export type DbStatusComputed = {
  confirmedAt: number | null;
  confirmedSource: "local" | "drive" | null;
  checkpointAgeMs: number | null;
  checkpointFresh: boolean;
  checkpointHealthy: boolean;
  bootGrace: boolean;
  wakeGrace: boolean;
  exporting: boolean;
  /** Parado e íntegro: checkpoint confirmado, sem escrita pendente. */
  idleHealthy: boolean;
  errorCurrent: boolean;
  /** Contingência Neon sincronizada (não substitui o Drive principal). */
  localSyncHealthy: boolean;
  /** Operando só na contingência: Neon ok, Drive principal ausente. */
  contingencyOnly: boolean;
  online: boolean;
};

export function computeDbStatus(input: DbStatusInput): DbStatusComputed {
  const { now, driveAvailable } = input;
  const local = input.localConfirmedAt;
  const drive = input.driveConfirmedAt;
  const confirmedAt =
    local === null && drive === null ? null : Math.max(local ?? 0, drive ?? 0);
  const confirmedSource: DbStatusComputed["confirmedSource"] =
    confirmedAt === null ? null : drive !== null && drive >= (local ?? 0) ? "drive" : "local";
  const checkpointAgeMs =
    confirmedAt === null ? null : Math.max(0, now - confirmedAt);
  const errorCurrent = isCurrentBackupError(input.error, confirmedAt);
  const checkpointFresh =
    driveAvailable && checkpointAgeMs !== null && checkpointAgeMs <= CHECKPOINT_FRESH_MS;
  const checkpointHealthy =
    driveAvailable && checkpointAgeMs !== null && checkpointAgeMs <= CHECKPOINT_HEALTHY_MS;
  // Erro ANTERIOR ao (re)início do scheduler (pré-hibernação/outra vida
  // da instância) não cancela a graça do wake: ele já está sendo
  // retentado pelo scheduler novo. Só erro DEPOIS do wake cancela
  // (21/12 17:15, Android amarelo com checkpoint confirmando).
  const errorAfterScheduler =
    input.error !== null &&
    input.schedulerStartedAt !== null &&
    input.error.at > input.schedulerStartedAt;
  const bootGrace =
    driveAvailable &&
    input.restoredAt !== null &&
    input.schedulerStartedAt !== null &&
    now - input.schedulerStartedAt < BOOT_GRACE_MS &&
    !errorAfterScheduler &&
    (confirmedAt === null || confirmedAt <= input.restoredAt + 1000);
  // Wake pós-hibernação: scheduler reiniciou há pouco e nenhum erro
  // vigente — operando, mesmo com checkpoint velho e sucesso anterior
  // ao restore (caso 21/12 16:59). Erro cancela na hora.
  const wakeGrace =
    driveAvailable &&
    input.schedulerStartedAt !== null &&
    now - input.schedulerStartedAt < BOOT_GRACE_MS &&
    !errorAfterScheduler;
  // Export em andamento (tentativa recente): operando/exportando nunca
  // amarela por idade do checkpoint. Tentativa >30min = travado, cai.
  // Retry em andamento DEPOIS do erro também é operando: o erro vigente
  // só amarela se ninguém está tentando de novo agora.
  const retryingAfterError =
    !errorCurrent ||
    (input.lastAttemptAt != null && input.error !== null && input.lastAttemptAt > input.error.at) ||
    (input.deferredAt != null && input.error !== null && input.deferredAt > input.error.at);
  const exporting =
    driveAvailable &&
    retryingAfterError &&
    ((Boolean(input.exportInFlight) &&
      (input.lastAttemptAt == null || now - input.lastAttemptAt < CHECKPOINT_HEALTHY_MS)) ||
      (input.deferredAt != null && now - input.deferredAt < BOOT_GRACE_MS));
  // 22/12/2026 (ordem Victor): backup só consome com informação nova.
  // Checkpoint velho SEM escrita pendente e sem erro vigente é estado
  // saudável parado — idade sozinha nunca amarela nem força export.
  const idleHealthy =
    driveAvailable &&
    confirmedAt !== null &&
    !input.durableCheckpointPending &&
    !errorCurrent;
  const localSyncHealthy = Boolean(
    input.localNeonSync?.configured &&
    input.localNeonSync.pending === 0 &&
    input.localNeonSync.lastSyncAt !== null &&
    now - input.localNeonSync.lastSyncAt <= 3 * 30_000 + 15_000,
  );
  return {
    confirmedAt,
    confirmedSource,
    checkpointAgeMs,
    checkpointFresh,
    checkpointHealthy,
    bootGrace,
    wakeGrace,
    exporting,
    idleHealthy,
    errorCurrent,
    localSyncHealthy,
    contingencyOnly: localSyncHealthy && !driveAvailable,
    // Verde perfeito só com o Drive principal saudável/operando.
    online: checkpointHealthy || bootGrace || wakeGrace || exporting || idleHealthy,
  };
}
