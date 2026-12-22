/**
 * Contagem das guardas de risco POR OPERAÇÃO — paridade 22/12/2026.
 *
 * Bug (terminal interno, corrigido lá e espelhado aqui): uma operação
 * Bit Action / cópia de teste abre 2 contratos (pernas). Se cada perna
 * virar uma linha contável, o fechamento líquido negativo da MESMA
 * operação conta 2 losses — pausa de 1h após "2 losses seguidos" numa
 * operação só e 2/3 do limite diário consumidos de uma vez.
 *
 * Regra: a unidade das guardas é a OPERAÇÃO, nunca a perna/contrato.
 * - Linhas da mesma operação (mesmo signal_key; sem signal_key, a
 *   própria linha) são agrupadas e o PnL é o LÍQUIDO somado das pernas.
 * - A operação só entra na contagem de loss quando TODAS as pernas
 *   fecharam (parcial de 50% no TP1 + restante no break-even/trailing
 *   continuam sendo uma operação só, julgada pelo resultado líquido).
 * - 2 operações líquidas negativas seguidas = pausa de 1h; 3 no dia =
 *   para o dia. Operação líquida positiva ou zerada quebra a sequência.
 *
 * Na Aura, terminal_positions já grava 1 linha por operação
 * (contract_ids com os 2 contratos, pnl líquido parcial+restante), mas
 * a guarda contava LINHAS (COUNT(*) / linha a linha) — qualquer linha
 * por perna (legado, manual, sync futuro) reintroduziria o bug. Este
 * módulo torna a contagem por operação explícita e testável.
 * Stop <= 1,5%, RR >= 1:2, parcial 50%/break-even/trailing intocados.
 */

export interface GuardPositionRow {
  /** id da linha em terminal_positions (dedupe entre consultas). */
  id?: string | number | null;
  /** Chave da operação (signal_key); pernas da mesma operação a dividem. */
  signalKey?: string | null;
  status?: string | null;
  /** PnL da linha/perna; null = desconhecido (nunca vira loss). */
  pnl?: number | null;
  openedAt?: Date | string | number | null;
  closedAt?: Date | string | number | null;
}

export interface GuardOperationSummary {
  opsToday: number;
  lossesToday: number;
  pnlToday: number;
  consecutiveLosses: number;
  /** Fechamento (ms) da operação negativa mais recente da sequência. */
  lastLossAt: number | null;
}

interface Operation {
  openedAt: number | null;
  /** Só quando todas as pernas fecharam; senão null (ainda aberta). */
  closedAt: number | null;
  /** PnL líquido das pernas; null se alguma perna fechada não tem PnL. */
  netPnl: number | null;
}

function toMs(value: GuardPositionRow["openedAt"]): number | null {
  if (value === null || value === undefined) return null;
  const ms =
    value instanceof Date
      ? value.getTime()
      : typeof value === "number"
        ? value
        : Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

/** Agrupa linhas/pernas em operações (signal_key; fallback: a linha). */
export function groupGuardOperations(
  rows: GuardPositionRow[],
): Operation[] {
  const seenIds = new Set<string>();
  const byKey = new Map<
    string,
    {
      openedAt: number | null;
      closedAt: number | null;
      allClosed: boolean;
      netPnl: number | null;
    }
  >();
  rows.forEach((row, index) => {
    if (row.id !== null && row.id !== undefined) {
      const id = String(row.id);
      if (seenIds.has(id)) return; // mesma linha vinda de 2 consultas
      seenIds.add(id);
    }
    const key =
      row.signalKey !== null &&
      row.signalKey !== undefined &&
      String(row.signalKey) !== ""
        ? `signal:${row.signalKey}`
        : `row:${row.id ?? index}`;
    const openedAt = toMs(row.openedAt);
    const closedAt = toMs(row.closedAt);
    const closed = row.status === "closed";
    const pnl =
      row.pnl === null || row.pnl === undefined
        ? null
        : Number.isFinite(Number(row.pnl))
          ? Number(row.pnl)
          : null;
    const op = byKey.get(key) ?? {
      openedAt: null,
      closedAt: null,
      allClosed: true,
      netPnl: 0,
    };
    if (openedAt !== null) {
      op.openedAt =
        op.openedAt === null ? openedAt : Math.min(op.openedAt, openedAt);
    }
    if (!closed) {
      op.allClosed = false;
    } else {
      if (closedAt !== null) {
        op.closedAt =
          op.closedAt === null ? closedAt : Math.max(op.closedAt, closedAt);
      }
      // Perna fechada sem PnL conhecido: líquido desconhecido, nunca loss.
      op.netPnl =
        op.netPnl === null || pnl === null ? null : op.netPnl + pnl;
    }
    byKey.set(key, op);
  });
  return [...byKey.values()].map((op) => ({
    openedAt: op.openedAt,
    closedAt: op.allClosed ? op.closedAt : null,
    netPnl: op.allClosed ? op.netPnl : null,
  }));
}

/**
 * Resumo das guardas a partir das linhas de posição: operações de hoje,
 * losses de hoje, PnL de hoje e losses consecutivos — tudo por
 * operação líquida, nunca por perna/contrato.
 */
export function summarizeGuardOperations(
  rows: GuardPositionRow[],
  dayStartMs: number,
): GuardOperationSummary {
  const operations = groupGuardOperations(rows);
  let opsToday = 0;
  let lossesToday = 0;
  let pnlToday = 0;
  for (const op of operations) {
    if (op.openedAt !== null && op.openedAt >= dayStartMs) opsToday += 1;
    if (op.closedAt !== null && op.closedAt >= dayStartMs) {
      if (op.netPnl !== null) {
        pnlToday += op.netPnl;
        if (op.netPnl < 0) lossesToday += 1;
      }
    }
  }
  // Sequência: operações fechadas mais recentes primeiro; positiva,
  // zerada ou sem PnL conhecido quebra (mesma semântica anterior).
  const closed = operations
    .filter((op) => op.closedAt !== null)
    .sort((a, b) => (b.closedAt as number) - (a.closedAt as number));
  let consecutiveLosses = 0;
  let lastLossAt: number | null = null;
  for (const op of closed) {
    if (op.netPnl === null || op.netPnl >= 0) break;
    consecutiveLosses += 1;
    if (lastLossAt === null) lastLossAt = op.closedAt;
  }
  return { opsToday, lossesToday, pnlToday, consecutiveLosses, lastLossAt };
}

/** Início do dia em America/Sao_Paulo (ms), sem depender do banco. */
export function saoPauloDayStartMs(now: Date = new Date()): number {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value ?? 0);
  // Instante UTC correspondente ao relógio de parede de São Paulo agora;
  // a diferença p/ o instante real é o offset vigente do fuso.
  const wallAsUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour"),
    get("minute"),
    get("second"),
  );
  const offsetMs = wallAsUtc - Math.floor(now.getTime() / 1000) * 1000;
  const midnightWallAsUtc = Date.UTC(get("year"), get("month") - 1, get("day"));
  return midnightWallAsUtc - offsetMs;
}
