/**
 * Retry silencioso para falhas transitórias de WebSocket da Deriv.
 *
 * Contexto (13/12/2026): salvar configurações disparava, junto dos pollings
 * do terminal (ticker 2s, candles 15s, posições 5s), uma rajada de novas
 * conexões WS; um handshake recusado virava banner vermelho e a cotação
 * caía para "—", mesmo com a Deriv no ar e reconexão automática segundos
 * depois. Leitura (candles, ticker, símbolos, proposal, saldo, portfolio)
 * pode repetir com backoff curto; ordem (buy/sell) NUNCA usa este retry,
 * para não arriscar duplicar execução.
 */

export const WS_TRANSIENT_CODES = new Set([
  "DERIV_WS_CONNECT",
  "DERIV_WS_TIMEOUT",
  "DERIV_WS_CLOSED",
  "DERIV_WS_SEND",
]);

export function isTransientWsError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && WS_TRANSIENT_CODES.has(code);
}

export interface WsRetryOptions {
  /** Tentativas totais (padrão 3: original + 2 repetições). */
  attempts?: number;
  /** Esperas entre tentativas, em ms (padrão 250ms, 750ms). */
  delaysMs?: number[];
  /** Injetável para teste; padrão setTimeout. */
  sleep?: (ms: number) => Promise<void>;
  /** Chamado antes de cada repetição (ex.: invalidar conexão compartilhada). */
  onRetry?: (attempt: number, err: unknown) => void;
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Executa `fn` repetindo só em erro transitório de WS, com backoff.
 * Erro de negócio (ex.: stake mínimo, símbolo inválido) sobe na hora.
 */
export async function retryTransientWs<T>(
  fn: (attempt: number) => Promise<T>,
  options: WsRetryOptions = {},
): Promise<T> {
  const attempts = Math.max(1, Math.trunc(options.attempts ?? 3));
  const delays = options.delaysMs ?? [250, 750];
  const sleep = options.sleep ?? defaultSleep;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      if (attempt >= attempts || !isTransientWsError(err)) throw err;
      options.onRetry?.(attempt, err);
      await sleep(delays[Math.min(attempt - 1, delays.length - 1)] ?? 250);
    }
  }
  throw lastErr;
}
