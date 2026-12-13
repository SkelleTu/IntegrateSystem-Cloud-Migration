import { createContext, useContext, type ReactNode } from "react";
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
 */
export function PlatformStateProvider({ children }: { children: ReactNode }) {
  const { data: user, isLoading } = useUser();
  const platform = usePlatformState(!!user, user ? `${user.id}:${user.enterpriseId ?? 0}` : "");
  useRestoreScreen(platform.state, platform.ready, platform.update);

  if (isLoading || (user && !platform.ready)) {
    return (
      <div className="min-h-screen bg-black flex flex-col items-center justify-center gap-4">
        <Loader2 className="w-12 h-12 text-primary animate-spin" />
        <p className="text-white/40 text-xs font-black uppercase tracking-widest animate-pulse">
          {platform.status === "error" ? "Reconectando para restaurar seu estado..." : "Restaurando seu estado..."}
        </p>
      </div>
    );
  }
  // Erro na hidratação: continua no loading (hook repete o GET com espera).
  // Liberar a edição antes do GET arriscaria sobrescrever o estado salvo.
  return <Ctx.Provider value={platform}>{children}</Ctx.Provider>;
}
