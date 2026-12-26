import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { Loader2 } from "lucide-react";
import { useUser } from "@/hooks/use-auth";
import { usePlatformState, type SaveStatus } from "@/hooks/use-platform-state";
import type { PlatformState } from "@/features/cashier/platform-state";
import { useRestoreScreen } from "./PlatformStateGate";

interface PlatformStateContextValue {
  state: PlatformState;
  ready: boolean;
  status: SaveStatus;
  update: ReturnType<typeof usePlatformState>["update"];
  updateFilters: ReturnType<typeof usePlatformState>["updateFilters"];
  flush: () => Promise<void>;
}

const Ctx = createContext<PlatformStateContextValue | null>(null);

export function usePlatformStateContext(): PlatformStateContextValue {
  const value = useContext(Ctx);
  if (!value) throw new Error("usePlatformStateContext fora do PlatformStateProvider");
  return value;
}

/**
 * Montar UMA vez no App.tsx, dentro do QueryClientProvider e só na área
 * autenticada. Enquanto o estado do servidor não volta, mostra loading —
 * nenhuma tela edita (e sobrescreve) o estado salvo com defaults.
 * Sem usuário (login/público), renderiza os filhos direto, sem buscar estado.
 *
 * Backend interno ainda subindo (app instalado): a espera tem teto
 * visual — depois de ~6s o "Restaurando seu estado..." vira tela útil
 * (tentar de novo / ir para o login), em vez de spinner infinito.
 * Nenhuma edição é liberada sem o GET do estado, então nada
 * sobrescreve o estado salvo.
 */
export function PlatformStateProvider({ children }: { children: ReactNode }) {
  const { data: user, isLoading, error } = useUser();
  const platform = usePlatformState(!!user, user ? `${user.id}:${user.enterpriseId ?? 0}` : "");
  useRestoreScreen(platform.state, platform.ready, platform.update);
  // Login/setup NUNCA atras do gate de restauracao: com sessao local
  // bootstrap o user existe mas o estado pode nao hidratar, e o botao
  // "Ir para o login" recarregava /login caindo no mesmo gate
  // (v1.1.29 no Lenovo: RESTAURANDO eterno, login inalcancavel e com
  // ele a ativacao da conta real que reconecta o Drive).
  const authPage = ["/login", "/register", "/setup"].includes(window.location.pathname);
  const waiting = !authPage && (isLoading || (!!user && !platform.ready));
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    // v1.0.8: teto desde a montagem; retry nao reinicia o relogio.
    const t = window.setTimeout(() => setSlow(true), 6000);
    return () => window.clearTimeout(t);
  }, []);

  if (waiting) {
    const offline = slow || !!error || platform.status === "error";
    return (
      <div className="min-h-screen bg-black flex flex-col items-center justify-center gap-4 px-6 text-center">
        <Loader2 className="w-12 h-12 text-primary animate-spin" />
        <p className="text-white/40 text-xs font-black uppercase tracking-widest animate-pulse">
          {platform.status === "error" ? "Reconectando para restaurar seu estado..." : "Restaurando seu estado..."}
        </p>
        {offline && (
          <div className="mt-2 flex w-full max-w-sm flex-col gap-3">
            <p className="text-sm leading-relaxed text-white/70">
              O backend interno da Aura ainda está iniciando neste
              aparelho. Aguarde alguns segundos e tente de novo, ou
              entre pela tela de login.
            </p>
            <button
              type="button"
              className="w-full rounded-xl border border-sky-900 bg-slate-900 px-4 py-3 text-sky-100"
              onClick={() => window.location.reload()}
            >
              Tentar de novo
            </button>
            <button
              type="button"
              className="w-full rounded-xl border border-sky-900 bg-transparent px-4 py-3 text-sky-100"
              onClick={() => window.location.assign("/login")}
            >
              Ir para o login
            </button>
          </div>
        )}
      </div>
    );
  }
  // Erro na hidratação: continua no loading (hook repete o GET com espera).
  // Liberar a edição antes do GET arriscaria sobrescrever o estado salvo.
  return <Ctx.Provider value={platform}>{children}</Ctx.Provider>;
}
