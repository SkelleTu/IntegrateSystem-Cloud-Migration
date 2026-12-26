import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Circle, Loader2, TriangleAlert } from "lucide-react";
import {
  BOOT_STAGES,
  BootStageError,
  runBootStages,
  setBootSeed,
  shouldShowBootGate,
  type BootContext,
  type BootSnapshot,
} from "@/lib/boot-progress";

/**
 * Tela de abertura com barra REAL (Victor, 25/12/2026): substitui os
 * spinners independentes em sequência e qualquer mensagem de
 * carregamento do servidor. O percentual vem só de etapas concluídas de
 * verdade (ver lib/boot-progress.ts), nunca volta atrás, erro para na
 * etapa com "Tentar de novo" retomando dela, e o app só entra a 100%.
 * Na web pública não aparece (shouldShowBootGate).
 */

const ROUTE_CHUNKS: Record<string, () => Promise<unknown>> = {
  "/app": () => import("@/pages/Home"),
  "/caixa": () => import("@/pages/Cashier"),
  "/financeiro": () => import("@/pages/Financeiro"),
  "/inventory": () => import("@/pages/Inventory"),
  "/funcionarios": () => import("@/pages/Funcionarios"),
  "/renda-variavel": () => import("@/pages/TerminalDeriv"),
  "/login": () => import("@/pages/Login"),
  "/setup": () => import("@/pages/SetupEnterprise"),
};

/** Importa de verdade o chunk da tela em que a abertura vai cair. */
async function prepareEntryModule(context: BootContext): Promise<void> {
  if (context.session !== "logado") {
    await ROUTE_CHUNKS["/login"]();
    return;
  }
  const pathname = window.location.pathname;
  const savedRoute = (context.platformEnvelope as { state?: { screen?: { route?: string } } } | null)
    ?.state?.screen?.route;
  const target =
    pathname !== "/" && pathname !== "/app" && ROUTE_CHUNKS[pathname]
      ? pathname
      : savedRoute && ROUTE_CHUNKS[savedRoute]
        ? savedRoute
        : "/app";
  await ROUTE_CHUNKS[target]();
}

export function BootGate({ children }: { children: ReactNode }) {
  const [gate] = useState(shouldShowBootGate);
  const [snapshot, setSnapshot] = useState<BootSnapshot | null>(null);
  const [entered, setEntered] = useState(!gate);
  const runningRef = useRef(false);
  const resumeRef = useRef<{ completed: BootSnapshot["completed"]; context: BootContext } | null>(null);
  const queryClient = useQueryClient();

  const run = useCallback(async () => {
    if (runningRef.current) return;
    runningRef.current = true;
    try {
      const result = await runBootStages({
        completed: resumeRef.current?.completed,
        context: resumeRef.current?.context,
        prepareModules: prepareEntryModule,
        onSnapshot: setSnapshot,
      });
      // Semeia o que a abertura já buscou: sem 2º spinner depois dos 100%.
      setBootSeed({ user: result.context.user, platformEnvelope: result.context.platformEnvelope });
      queryClient.setQueryData(["/api/user"], result.context.user ?? null);
      setEntered(true);
    } catch (err) {
      if (err instanceof BootStageError) {
        resumeRef.current = { completed: err.completed, context: err.context };
      }
      // O snapshot de erro já foi emitido pelo runner (barra parada na etapa).
    } finally {
      runningRef.current = false;
    }
  }, [queryClient]);

  useEffect(() => {
    if (gate) void run();
  }, [gate, run]);

  if (entered) return <>{children}</>;

  const percent = snapshot?.percent ?? 0;
  const completed = new Set(snapshot?.completed ?? []);
  const currentStage = BOOT_STAGES.find((s) => s.id === snapshot?.current);
  const error = snapshot?.error ?? null;

  return (
    <div className="min-h-[100dvh] w-full bg-[#05070a] text-white flex items-center justify-center px-6">
      <div className="w-full max-w-md">
        <div className="flex flex-col items-center text-center">
          <img src="/aura-system-logo.webp?v=1" alt="Aura System" className="h-16 w-auto" />
          <h1 className="mt-3 text-xl font-black tracking-tight">Aura System</h1>
          <p className="mt-1 text-sm text-zinc-400" aria-live="polite">
            {error
              ? "A abertura parou numa etapa."
              : currentStage
                ? `${currentStage.runningLabel}…`
                : "Abrindo…"}
          </p>
        </div>

        <div
          className="mt-8 h-2.5 w-full overflow-hidden rounded-full bg-white/10"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          aria-label="Progresso de abertura"
        >
          <div
            className={`h-full rounded-full transition-[width] duration-300 ease-out ${error ? "bg-red-400" : "bg-cyan-400"}`}
            style={{ width: `${percent}%` }}
          />
        </div>
        <div className="mt-2 flex items-center justify-between text-xs font-bold text-zinc-400">
          <span>{snapshot?.context.detail || " "}</span>
          <span className="text-base font-black text-white">{percent}%</span>
        </div>

        <ul className="mt-6 space-y-2.5">
          {BOOT_STAGES.map((stage) => {
            const isDone = completed.has(stage.id);
            const isCurrent = snapshot?.current === stage.id;
            const isError = error?.stage === stage.id;
            return (
              <li key={stage.id} className="flex items-center gap-2.5 text-sm">
                {isDone ? (
                  <CheckCircle2 className="h-[18px] w-[18px] shrink-0 text-emerald-400" />
                ) : isError ? (
                  <TriangleAlert className="h-[18px] w-[18px] shrink-0 text-red-400" />
                ) : isCurrent ? (
                  <Loader2 className="h-[18px] w-[18px] shrink-0 animate-spin text-cyan-300" />
                ) : (
                  <Circle className="h-[18px] w-[18px] shrink-0 text-zinc-600" />
                )}
                <span className={isDone ? "text-zinc-200" : isCurrent || isError ? "font-bold text-white" : "text-zinc-500"}>
                  {isCurrent && !isDone ? stage.runningLabel : stage.label}
                </span>
                <span className="ml-auto text-[11px] font-bold text-zinc-600">{stage.weight}%</span>
              </li>
            );
          })}
        </ul>

        {error && (
          <div className="mt-6 rounded-2xl border border-red-400/30 bg-red-950/40 p-4">
            <p className="text-sm font-bold text-red-200">Não foi possível concluir a abertura.</p>
            <p className="mt-1 text-sm leading-relaxed text-red-100/80">{error.message}</p>
            <button
              type="button"
              onClick={() => void run()}
              className="mt-4 w-full rounded-xl bg-cyan-500 px-5 py-3 text-sm font-black text-white transition hover:bg-cyan-400"
            >
              Tentar de novo
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
