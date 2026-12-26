// server/replicaStatusLogic.ts — lógica pura do status/gate das réplicas
// de contingência (25/12/2026, correção Supabase/Neon). Sem imports:
// testável isolada (scripts/verify-replica-heartbeat.ts).
//
// Causas provadas que isto fecha:
// - Badge local media o env do processo: a chave privilegiada do Supabase
//   (corretamente) não desce ao APK, então o aparelho dizia
//   "NÃO CONFIGURADO" mesmo com o servidor sincronizando. No modo local o
//   Supabase é lido do heartbeat que a frente canônica grava no Neon
//   (aura_replica_status) e o Neon é lido da durability do próprio
//   aparelho (aura_durable_rows), nunca do snapshot canônico.
// - "NÃO CONFIGURADO" só é afirmado com heartbeat FRESCO configured=false.
//   Sem linha/sem leitura = SERVIDOR SEM CONTATO; heartbeat velho =
//   DESATUALIZADO. Erro vigente tem precedência sobre
//   sincronizando/sincronizado/configuração.
// - Snapshot total periódico cego (10min) queimava cota: agora só roda
//   com geração/hash mudados, manual ou diário, com circuit-breaker e
//   backoff em erro de cota/timeout.

export type ReplicaProvider = "supabase" | "neon";

export type ReplicaDisplayState =
  | "SINCRONIZADO"
  | "SINCRONIZANDO"
  | "ERRO"
  | "NÃO CONFIGURADO"
  | "SERVIDOR SEM CONTATO"
  | "DESATUALIZADO"
  | "AGUARDANDO";

export interface ReplicaHeartbeat {
  provider: ReplicaProvider;
  configured: boolean;
  running: boolean;
  lastSuccessAt: number | null;
  lastError: string | null;
  /** Geração durável já confirmada na réplica (gate pós-restart). */
  generation: number | null;
  /** Fingerprint do plano já confirmado na réplica (gate pós-restart). */
  snapshotHash: string | null;
  /** Contagens do último snapshot confirmado (prova sem segredo). */
  rowCount: number | null;
  tableCount: number | null;
  updatedAt: number;
}

export interface ReplicaProviderDisplay {
  provider: ReplicaProvider;
  state: ReplicaDisplayState;
  ok: boolean;
  /** null = desconhecido (sem contato); nunca fingir false. */
  configured: boolean | null;
  running: boolean;
  pending: boolean;
  lastSuccessAt: number | null;
  lastError: string | null;
  /** updated_at do heartbeat (Supabase local) ou última leitura local. */
  updatedAt: number | null;
  source: "heartbeat" | "durability" | "canonical" | "none";
  detail: string | null;
  circuitOpenUntil: number | null;
  /** Linhas/tabelas do último snapshot confirmado; null = desconhecido. */
  rowCount: number | null;
  tableCount: number | null;
}

/** Erro de provedor pode ecoar URL com credencial, header ou corpo com
 *  chave: sanitiza ANTES de gravar no heartbeat/exibir. */
export function sanitizeReplicaError(input: unknown): string | null {
  if (input === null || input === undefined) return null;
  let text = input instanceof Error ? `${input.name}: ${input.message}` : String(input);
  text = text
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "[url-redigida]")
    .replace(/\bBearer\s+\S+/gi, "Bearer [redigido]")
    .replace(/\b(sb_secret|sb_publishable)_\S+/gi, "$1_[redigido]")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+){1,2}\b/g, "[jwt-redigido]")
    .replace(/\b(apikey|api_key|authorization|password|passwd|secret|token|key)\b(\s*[:=]\s*)\S+/gi, "$1$2[redigido]")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return null;
  return text.length > 300 ? text.slice(0, 297) + "..." : text;
}

export type ReplicaErrorKind = "quota" | "timeout" | "other";

export function classifyReplicaError(input: unknown): ReplicaErrorKind {
  const text = (input instanceof Error ? `${input.name} ${input.message}` : String(input ?? "")).toLowerCase();
  if (
    /\b429\b|quota|rate[ _-]?limit|too many requests|too many connections|resource[ _-]?exhausted|exceeded|53300|compute time|egress/.test(text)
  ) return "quota";
  if (/timeout|timed out|etimedout|aborterror|57014|statement timeout|query_canceled/.test(text)) return "timeout";
  return "other";
}

/** Backoff do circuit-breaker: cota/timeout esperam muito (retentar cedo
 *  só queima mais cota); erro comum espera pouco. Dobra a cada falha
 *  consecutiva, com teto. */
export function replicaBackoffMs(kind: ReplicaErrorKind, consecutiveFailures: number): number {
  const failures = Math.max(1, Math.floor(consecutiveFailures) || 1);
  const base = kind === "quota" ? 30 * 60_000 : kind === "timeout" ? 15 * 60_000 : 5 * 60_000;
  const cap = kind === "other" ? 60 * 60_000 : 6 * 60 * 60_000;
  return Math.min(cap, base * 2 ** (failures - 1));
}

export const REPLICA_DAILY_MS = 24 * 60 * 60_000;

export type SnapshotDecisionReason =
  | "manual"
  | "changed"
  | "daily"
  | "unchanged"
  | "circuit-open"
  | "not-configured";

export interface SnapshotDecision {
  run: boolean;
  reason: SnapshotDecisionReason;
  retryAt: number | null;
}

/** Gate do snapshot total: manual, geração/hash mudados ou diário.
 *  Circuit-breaker aberto segura até manual (cota não se resolve
 *  insistindo); o scheduler retenta quando o circuito fechar. */
export function decideProviderSnapshot(input: {
  now: number;
  manual: boolean;
  configured: boolean;
  generation: number;
  hash: string;
  syncedGeneration: number | null;
  syncedHash: string | null;
  lastSuccessAt: number | null;
  circuitOpenUntil: number | null;
  dailyMs?: number;
}): SnapshotDecision {
  if (!input.configured) return { run: false, reason: "not-configured", retryAt: null };
  if (input.circuitOpenUntil !== null && input.now < input.circuitOpenUntil) {
    return { run: false, reason: "circuit-open", retryAt: input.circuitOpenUntil };
  }
  if (input.manual) return { run: true, reason: "manual", retryAt: null };
  const changed =
    input.syncedGeneration === null ||
    input.syncedHash === null ||
    input.generation !== input.syncedGeneration ||
    input.hash !== input.syncedHash;
  if (changed) return { run: true, reason: "changed", retryAt: null };
  const dailyMs = input.dailyMs ?? REPLICA_DAILY_MS;
  if (input.lastSuccessAt === null || input.now - input.lastSuccessAt >= dailyMs) {
    return { run: true, reason: "daily", retryAt: null };
  }
  return { run: false, reason: "unchanged", retryAt: null };
}

function display(
  partial: Omit<ReplicaProviderDisplay, "ok">,
): ReplicaProviderDisplay {
  return { ...partial, ok: partial.state === "SINCRONIZADO" };
}

/** Supabase no modo local: verdade é o heartbeat da frente canônica.
 *  Precedência: sem contato > desatualizado > erro > não configurado >
 *  sincronizando > sincronizado > aguardando. */
export function supabaseDisplayFromHeartbeat(input: {
  now: number;
  heartbeat: ReplicaHeartbeat | null;
  readError?: string | null;
  freshMs: number;
}): ReplicaProviderDisplay {
  const base = {
    provider: "supabase" as const,
    running: false,
    pending: false,
    lastSuccessAt: input.heartbeat?.lastSuccessAt ?? null,
    lastError: sanitizeReplicaError(input.heartbeat?.lastError),
    updatedAt: input.heartbeat?.updatedAt ?? null,
    circuitOpenUntil: null,
    rowCount: input.heartbeat?.rowCount ?? null,
    tableCount: input.heartbeat?.tableCount ?? null,
  };
  if (!input.heartbeat) {
    return display({
      ...base,
      state: "SERVIDOR SEM CONTATO",
      configured: null,
      source: "none",
      lastError: null,
      detail: input.readError
        ? `Sem leitura do heartbeat no Neon: ${sanitizeReplicaError(input.readError)}`
        : "A frente canônica ainda não gravou heartbeat no Neon (aura_replica_status).",
    });
  }
  const hb = input.heartbeat;
  if (input.now - hb.updatedAt > input.freshMs) {
    return display({
      ...base,
      state: "DESATUALIZADO",
      configured: hb.configured,
      source: "heartbeat",
      detail: "Heartbeat do servidor velho: a frente canônica pode estar hibernando ou fora do ar.",
    });
  }
  if (base.lastError) {
    return display({
      ...base,
      state: "ERRO",
      configured: hb.configured,
      running: hb.running,
      pending: hb.running,
      source: "heartbeat",
      detail: "Erro reportado pela frente canônica (precedência sobre sincronizando/sincronizado).",
    });
  }
  if (!hb.configured) {
    return display({
      ...base,
      state: "NÃO CONFIGURADO",
      configured: false,
      source: "heartbeat",
      detail: "Heartbeat fresco do servidor confirma: credencial do Supabase ausente na frente canônica.",
    });
  }
  if (hb.running) {
    return display({
      ...base,
      state: "SINCRONIZANDO",
      configured: true,
      running: true,
      pending: true,
      source: "heartbeat",
      detail: "Snapshot em andamento na frente canônica.",
    });
  }
  if (hb.lastSuccessAt !== null) {
    return display({
      ...base,
      state: "SINCRONIZADO",
      configured: true,
      source: "heartbeat",
      detail: "Heartbeat fresco; snapshot só repete com mudança, manual ou diário.",
    });
  }
  return display({
    ...base,
    state: "AGUARDANDO",
    configured: true,
    source: "heartbeat",
    detail: "Configurado no servidor, aguardando o primeiro snapshot confirmado.",
  });
}

/** Neon no modo local: verdade é a durability do aparelho (pull/flush
 *  aura_durable_rows), não o snapshot canônico — pending do snapshot era
 *  eterno no aparelho porque ele nunca publica snapshot. */
export function neonDisplayFromDurability(input: {
  now: number;
  configured: boolean;
  pending: number;
  running: boolean;
  lastSyncAt: number | null;
  lastError: string | null;
}): ReplicaProviderDisplay {
  const lastError = sanitizeReplicaError(input.lastError);
  const base = {
    provider: "neon" as const,
    running: input.running,
    pending: input.pending > 0 || input.running,
    lastSuccessAt: input.lastSyncAt,
    lastError,
    updatedAt: input.now,
    source: "durability" as const,
    circuitOpenUntil: null,
    rowCount: null,
    tableCount: null,
  };
  if (!input.configured) {
    return display({
      ...base,
      state: "NÃO CONFIGURADO",
      configured: false,
      pending: false,
      detail: "DATABASE_URL (Neon) ausente neste aparelho.",
    });
  }
  if (lastError) {
    return display({
      ...base,
      state: "ERRO",
      configured: true,
      detail: "Erro do sync durável deste aparelho (precedência sobre pendência).",
    });
  }
  if (input.pending > 0 || input.running) {
    return display({
      ...base,
      state: "SINCRONIZANDO",
      configured: true,
      detail: input.pending > 0
        ? `${input.pending} linha(s) durável(is) aguardando confirmação no Neon.`
        : "Ciclo de sync durável em andamento.",
    });
  }
  if (input.lastSyncAt !== null) {
    return display({
      ...base,
      state: "SINCRONIZADO",
      configured: true,
      detail: "Pull/flush durável confirmado, fila vazia.",
    });
  }
  return display({
    ...base,
    state: "AGUARDANDO",
    configured: true,
    detail: "Aguardando o primeiro ciclo de sync durável confirmado.",
  });
}

/** Display da própria frente canônica (env daqui É a verdade daqui). */
export function canonicalProviderDisplay(input: {
  now: number;
  provider: ReplicaProvider;
  configured: boolean;
  running: boolean;
  pending: boolean;
  lastSuccessAt: number | null;
  lastError: string | null;
  circuitOpenUntil: number | null;
  rowCount?: number | null;
  tableCount?: number | null;
}): ReplicaProviderDisplay {
  const lastError = sanitizeReplicaError(input.lastError);
  const base = {
    provider: input.provider,
    running: input.running,
    pending: input.pending || input.running,
    lastSuccessAt: input.lastSuccessAt,
    lastError,
    updatedAt: input.now,
    source: "canonical" as const,
    circuitOpenUntil: input.circuitOpenUntil,
    rowCount: input.rowCount ?? null,
    tableCount: input.tableCount ?? null,
  };
  if (!input.configured) {
    return display({
      ...base,
      state: "NÃO CONFIGURADO",
      configured: false,
      pending: false,
      detail: input.provider === "supabase"
        ? "Credencial privilegiada do Supabase ausente nesta frente canônica."
        : "DATABASE_URL (Neon) ausente nesta frente canônica.",
    });
  }
  if (lastError) {
    const retry = input.circuitOpenUntil !== null && input.circuitOpenUntil > input.now
      ? ` Circuit-breaker aberto até ${new Date(input.circuitOpenUntil).toISOString()}.`
      : "";
    return display({
      ...base,
      state: "ERRO",
      configured: true,
      detail: `Último snapshot falhou; last success preservado.${retry}`,
    });
  }
  if (input.running || input.pending) {
    return display({
      ...base,
      state: "SINCRONIZANDO",
      configured: true,
      detail: input.running ? "Snapshot em andamento." : "Mudança detectada, snapshot pendente.",
    });
  }
  if (input.lastSuccessAt !== null) {
    return display({
      ...base,
      state: "SINCRONIZADO",
      configured: true,
      detail: "Snapshot confirmado; repete só com mudança, manual ou diário.",
    });
  }
  return display({
    ...base,
    state: "AGUARDANDO",
    configured: true,
    detail: "Aguardando o primeiro snapshot confirmado.",
  });
}
