/**
 * Barra REAL de abertura (Victor, 25/12/2026).
 *
 * Uma única fonte de verdade para a abertura do app instalado/local:
 * cada etapa só avança quando conclui de verdade (resposta real dos
 * endpoints existentes), com peso definido. Nada de timer fingindo
 * progresso, nada de mensagem de carregamento do servidor, e o percentual
 * nunca volta atrás dentro de uma abertura — ele é a soma dos pesos
 * das etapas já concluídas (conjunto que só cresce, inclusive no
 * "Tentar de novo", que retoma da etapa que falhou).
 *
 * Etapas e endpoints (todos já existentes no server; nenhum novo):
 *  1. interface (10) — este código rodando = bundle/React carregados.
 *  2. sistema   (20) — GET /api/health responde JSON do serviço
 *                      (porta aberta; status pode ser "starting").
 *  3. banco     (30) — GET /api/health com ready=true/status="ok"
 *                      (appReady só sobe após setupDatabase + rotas)
 *                      E GET /api/runtime/status 200.
 *  4. sessao    (15) — GET /api/user conclui: 200 (logado) ou
 *                      401/403 (sem sessão, resposta definitiva).
 *  5. estado    (15) — logado: GET /api/platform-state 200 (envelope
 *                      guardado p/ hidratar o provider sem 2º spinner);
 *                      sem sessão: nada a restaurar (conclusão real).
 *  6. modulos   (10) — chunk da tela de entrada importado E duas
 *                      confirmações seguidas de health ready +
 *                      runtime/status 200 (estabilidade, não 1 leitura).
 * 100% só depois da etapa 6; aí o BootSplash libera o app.
 *
 * Causa da inconstância anterior (corrigida aqui): não havia barra
 * única — eram spinners independentes em sequência (import do App ->
 * useUser com retry/backoff próprio -> PlatformStateProvider com
 * retry próprio -> chunk lazy da rota), cada um reiniciando o visual;
 * e /api/health responde HTTP 200 desde que a porta abre (bootstrap,
 * ready=false), então quem lia só o status HTTP marcava "pronto"
 * cedo e depois batia em 503 de /api/* e /api/runtime/status até o
 * appReady — avanço seguido de recuo. Aqui quem decide é o corpo
 * (ready/status) e o percentual é monotônico por construção.
 */

export type BootStageId =
  | "interface"
  | "sistema"
  | "banco"
  | "sessao"
  | "estado"
  | "modulos";

export interface BootStage {
  id: BootStageId;
  /** Rótulo da etapa concluída (checklist). */
  label: string;
  /** Rótulo enquanto a etapa está em andamento. */
  runningLabel: string;
  weight: number;
  timeoutMs: number;
}

export const BOOT_STAGES: BootStage[] = [
  { id: "interface", label: "Interface pronta", runningLabel: "Abrindo a interface", weight: 10, timeoutMs: 5_000 },
  { id: "sistema", label: "Sistema local respondendo", runningLabel: "Acordando o sistema local", weight: 20, timeoutMs: 90_000 },
  { id: "banco", label: "Banco local aberto", runningLabel: "Abrindo o banco local", weight: 30, timeoutMs: 120_000 },
  { id: "sessao", label: "Sessão verificada", runningLabel: "Verificando a sessão", weight: 15, timeoutMs: 30_000 },
  { id: "estado", label: "Seu estado restaurado", runningLabel: "Restaurando seu estado", weight: 15, timeoutMs: 30_000 },
  { id: "modulos", label: "Módulos prontos", runningLabel: "Confirmando os módulos", weight: 10, timeoutMs: 30_000 },
];

export interface BootContext {
  session: "logado" | "sem-sessao" | null;
  /** Usuário de GET /api/user (null = sem sessão). Semeia o React Query. */
  user: unknown;
  /** Envelope de GET /api/platform-state. Semeia o usePlatformState. */
  platformEnvelope: unknown;
  /** Detalhe honesto da última conclusão (ex.: "sem sessão"). */
  detail: string;
}

export interface BootSnapshot {
  completed: BootStageId[];
  current: BootStageId | null;
  percent: number;
  done: boolean;
  error: { stage: BootStageId; message: string } | null;
  context: BootContext;
}

export class BootStageError extends Error {
  stage: BootStageId;
  completed: BootStageId[];
  context: BootContext;
  constructor(stage: BootStageId, message: string, completed: BootStageId[], context: BootContext) {
    super(message);
    this.name = "BootStageError";
    this.stage = stage;
    this.completed = completed;
    this.context = context;
  }
}

/** Percentual = soma dos pesos concluídos. Só cresce: completed só cresce. */
export function bootPercent(completed: readonly BootStageId[]): number {
  const done = new Set(completed);
  return BOOT_STAGES.reduce((sum, s) => sum + (done.has(s.id) ? s.weight : 0), 0);
}

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export interface RunBootOptions {
  fetchFn?: FetchFn;
  onSnapshot?: (snapshot: BootSnapshot) => void;
  /** Etapas já concluídas (retomada do "Tentar de novo"). */
  completed?: BootStageId[];
  context?: Partial<BootContext>;
  /** Importa o chunk da tela de entrada (etapa "modulos"). */
  prepareModules?: (context: BootContext) => Promise<void>;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Sobrescreve o teto de uma etapa (prova/teste; produção usa BOOT_STAGES). */
  stageTimeoutMs?: Partial<Record<BootStageId, number>>;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function fetchJson(
  fetchFn: FetchFn,
  path: string,
): Promise<{ status: number; body: any }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4_000);
  try {
    const res = await fetchFn(path, {
      credentials: "include",
      cache: "no-store",
      signal: controller.signal,
    });
    const body = await res.json().catch(() => null);
    return { status: res.status, body };
  } finally {
    clearTimeout(timer);
  }
}

function describeFailure(err: unknown, status?: number): string {
  if (status) return `resposta ${status}`;
  if (err instanceof Error && err.name === "AbortError") return "sem resposta no tempo esperado";
  if (err instanceof Error && err.message) return err.message;
  return "sem resposta";
}

export async function runBootStages(options: RunBootOptions = {}): Promise<BootSnapshot> {
  const fetchFn: FetchFn =
    options.fetchFn ?? ((input, init) => window.fetch(input, init));
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const pollMs = options.pollMs ?? 700;

  const completed: BootStageId[] = [...(options.completed ?? [])];
  const context: BootContext = {
    session: options.context?.session ?? null,
    user: options.context?.user ?? null,
    platformEnvelope: options.context?.platformEnvelope ?? null,
    detail: options.context?.detail ?? "",
  };
  let percentShown = bootPercent(completed);

  const emit = (current: BootStageId | null, error: BootSnapshot["error"] = null) => {
    // Trava monotônica: mesmo se algo regredir por dentro, a barra não volta.
    percentShown = Math.max(percentShown, bootPercent(completed));
    const snapshot: BootSnapshot = {
      completed: [...completed],
      current,
      percent: percentShown,
      done: completed.length === BOOT_STAGES.length && !error,
      error,
      context: { ...context },
    };
    options.onSnapshot?.(snapshot);
    return snapshot;
  };

  const fail = (stage: BootStage, message: string): never => {
    emit(stage.id, { stage: stage.id, message });
    throw new BootStageError(stage.id, message, [...completed], { ...context });
  };

  /**
   * Polling real de uma etapa: repete a sondagem até ela concluir de
   * verdade ou estourar o teto da etapa (aí para NA etapa, com erro
   * claro). `probe` devolve true quando concluiu; lançar = falha
   * definitiva imediata (ex.: chunk que não importa).
   */
  const pollStage = async (
    stage: BootStage,
    probe: () => Promise<{ done: boolean; lastDetail: string }>,
  ) => {
    emit(stage.id);
    const startedAt = now();
    let lastDetail = "sem resposta";
    for (;;) {
      try {
        const result = await probe();
        lastDetail = result.lastDetail;
        if (result.done) break;
      } catch (err) {
        if (err instanceof BootStageError) throw err;
        lastDetail = describeFailure(err);
      }
      if (now() - startedAt >= (options.stageTimeoutMs?.[stage.id] ?? stage.timeoutMs)) {
        fail(
          stage,
          `A etapa "${stage.label}" não concluiu (${lastDetail}). ` +
            "Confira se o aparelho está ligado e toque em Tentar de novo — a abertura retoma desta etapa.",
        );
      }
      await sleep(pollMs);
    }
    completed.push(stage.id);
    emit(null);
  };

  for (const stage of BOOT_STAGES) {
    if (completed.includes(stage.id)) continue;

    if (stage.id === "interface") {
      // Rodar até aqui prova bundle + React montados. Sem sondagem.
      emit(stage.id);
      completed.push(stage.id);
      emit(null);
      continue;
    }

    if (stage.id === "sistema") {
      await pollStage(stage, async () => {
        const { status, body } = await fetchJson(fetchFn, "/api/health");
        const ok = status === 200 && body?.service === "integrated-system";
        return { done: ok, lastDetail: ok ? "respondendo" : describeFailure(null, status) };
      });
      continue;
    }

    if (stage.id === "banco") {
      await pollStage(stage, async () => {
        const health = await fetchJson(fetchFn, "/api/health");
        const ready = health.status === 200 && health.body?.ready === true && health.body?.status === "ok";
        if (!ready) {
          const restoreError = health.body?.restoreError;
          return {
            done: false,
            lastDetail: restoreError
              ? `restauração com erro: ${String(restoreError).slice(0, 160)}`
              : `status ${String(health.body?.status ?? health.status)}`,
          };
        }
        const runtime = await fetchJson(fetchFn, "/api/runtime/status");
        const runtimeOk = runtime.status === 200 && runtime.body?.status === "ok";
        return { done: runtimeOk, lastDetail: runtimeOk ? "pronto" : describeFailure(null, runtime.status) };
      });
      continue;
    }

    if (stage.id === "sessao") {
      await pollStage(stage, async () => {
        const { status, body } = await fetchJson(fetchFn, "/api/user");
        if (status === 200) {
          context.session = "logado";
          context.user = body?.user ?? body;
          context.detail = "sessão ativa";
          return { done: true, lastDetail: "sessão ativa" };
        }
        if (status === 401 || status === 403) {
          // Resposta definitiva: não há sessão; a entrada é o login.
          context.session = "sem-sessao";
          context.user = null;
          context.detail = "sem sessão — entrada pelo login";
          return { done: true, lastDetail: "sem sessão" };
        }
        return { done: false, lastDetail: describeFailure(null, status) };
      });
      continue;
    }

    if (stage.id === "estado") {
      if (context.session !== "logado") {
        // Sem sessão não existe estado salvo para restaurar: conclusão
        // real da etapa, registrada no detalhe (não é progresso fingido).
        emit(stage.id);
        context.detail = "sem sessão — nada a restaurar";
        completed.push(stage.id);
        emit(null);
        continue;
      }
      await pollStage(stage, async () => {
        const { status, body } = await fetchJson(fetchFn, "/api/platform-state");
        if (status === 200 && body && typeof body === "object" && "state" in body) {
          context.platformEnvelope = body;
          context.detail = "estado restaurado";
          return { done: true, lastDetail: "estado restaurado" };
        }
        if (status === 401 || status === 403) {
          context.session = "sem-sessao";
          context.user = null;
          context.detail = "sessão encerrada — entrada pelo login";
          return { done: true, lastDetail: "sem sessão" };
        }
        return { done: false, lastDetail: describeFailure(null, status) };
      });
      continue;
    }

    if (stage.id === "modulos") {
      emit(stage.id);
      if (options.prepareModules) {
        try {
          await options.prepareModules({ ...context });
        } catch (err) {
          fail(stage, `Não foi possível carregar a tela de entrada (${describeFailure(err)}). Toque em Tentar de novo.`);
        }
      }
      // Estabilidade: duas confirmações seguidas (health ready +
      // runtime/status 200), espaçadas por um ciclo de polling. Se uma
      // falhar, o contador zera — mas o percentual não volta atrás.
      let confirmations = 0;
      await pollStage(stage, async () => {
        const health = await fetchJson(fetchFn, "/api/health");
        const runtime = await fetchJson(fetchFn, "/api/runtime/status");
        const ok =
          health.status === 200 && health.body?.ready === true &&
          runtime.status === 200 && runtime.body?.status === "ok";
        confirmations = ok ? confirmations + 1 : 0;
        return {
          done: confirmations >= 2,
          lastDetail: ok ? `estável (${confirmations}/2)` : "instável",
        };
      });
      continue;
    }
  }

  return emit(null);
}

/* ------------------------------------------------------------------ */
/* Semente da abertura: o que a barra já buscou não é buscado de novo  */
/* (sem isso, 100% era seguido de um segundo spinner de restauração). */
/* ------------------------------------------------------------------ */

let bootSeed: { user: unknown; platformEnvelope: unknown } | null = null;

export function setBootSeed(seed: { user: unknown; platformEnvelope: unknown }) {
  bootSeed = seed;
}

/** Envelope semeado, só se for exatamente deste usuário+empresa. Uso único. */
export function takeBootPlatformEnvelope(identityKey: string): unknown {
  const envelope = bootSeed?.platformEnvelope as
    | { userId?: unknown; enterpriseId?: unknown }
    | null
    | undefined;
  if (!envelope || typeof envelope !== "object") return null;
  const key = `${String(envelope.userId)}:${String(envelope.enterpriseId ?? 0)}`;
  if (key !== identityKey) return null;
  if (bootSeed) bootSeed.platformEnvelope = null;
  return envelope;
}

/**
 * A barra é da abertura do app instalado/local. Na web pública
 * (landing) ela não entra — a página abre direto como sempre.
 * `?boot=1` força (prova/teste), `?boot=0` desliga.
 */
export function shouldShowBootGate(): boolean {
  if (typeof window === "undefined") return false;
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get("boot") === "1") return true;
    if (params.get("boot") === "0") return false;
    if ((import.meta as { env?: { DEV?: boolean } }).env?.DEV) return false;

    const capacitor = (window as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor;
    if (capacitor?.isNativePlatform?.()) return true;

    const { protocol, hostname, port } = window.location;
    // Capacitor Android: frontend embutido em https://localhost (sem porta).
    if (protocol === "https:" && hostname === "localhost" && !port) return true;
    // Backend local servindo o bundle (aparelho/PC da rede, Electron).
    if (hostname === "127.0.0.1" || hostname === "localhost") return true;
    // Backend local configurado explicitamente (?auraApi= / salvo).
    if (params.get("auraApi")) return true;
    try {
      if (window.localStorage.getItem("aura.apiBase")) return true;
    } catch { /* sem localStorage: segue */ }
    // PWA instalado / Electron.
    if (window.matchMedia?.("(display-mode: standalone)").matches) return true;
    if ((window.navigator as { standalone?: boolean }).standalone === true) return true;
    if (/Electron/i.test(window.navigator.userAgent || "")) return true;
  } catch { /* qualquer dúvida: não bloquear a web */ }
  return false;
}
