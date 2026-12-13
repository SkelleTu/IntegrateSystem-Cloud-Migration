import { useEffect, useRef } from "react";
import { useLocation } from "wouter";
import { CheckCircle2, CloudOff, Loader2 } from "lucide-react";
import type { SaveStatus } from "@/hooks/use-platform-state";
import { isRestorableRoute, type PlatformState } from "@/features/cashier/platform-state";

/**
 * Restaura a tela após login e mantém `screen.route` atualizado.
 * - Só redireciona se o usuário caiu na home (/app) sem deep-link: quem abriu
 *   /inventory direto fica em /inventory (deep-link vence o estado salvo).
 * - Rotas públicas/auth nunca são restauradas (allowlist em platform-state.ts).
 */
export function useRestoreScreen(state: PlatformState, ready: boolean,
  update: (section: "screen", mutate: (d: PlatformState) => PlatformState) => void) {
  const [location, setLocation] = useLocation();
  const restoredRef = useRef(false);

  useEffect(() => {
    if (!ready || restoredRef.current) return;
    restoredRef.current = true;
    const saved = state.screen.route;
    if ((location === "/app" || location === "/") && isRestorableRoute(saved) && saved !== location) {
      setLocation(saved);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready]);

  useEffect(() => {
    if (!ready || !restoredRef.current) return;
    // Corrida da restauração: ao cair em /app pós-login, este efeito rodava
    // no mesmo ciclo e gravava /app por cima da rota salva antes da
    // navegação concluir — a tela nunca restaurava. Só grava rota nova
    // depois que a restauração assentou (location === rota salva ou o
    // usuário navegou de verdade para fora da home).
    if ((location === "/app" || location === "/") && isRestorableRoute(state.screen.route) && state.screen.route !== location) return;
    if (isRestorableRoute(location) && state.screen.route !== location) {
      update("screen", (draft) => { draft.screen.route = location; return draft; });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location, ready]);
}

/** Indicador discreto: operador sabe se o rascunho já está salvo no servidor. */
export function SaveStatusBadge({ status }: { status: SaveStatus }) {
  if (status === "saved") return (
    <span className="flex items-center gap-1 text-[9px] font-black uppercase text-emerald-400/80">
      <CheckCircle2 className="h-3 w-3" /> Salvo</span>);
  if (status === "error") return (
    <span className="flex items-center gap-1 text-[9px] font-black uppercase text-red-400">
      <CloudOff className="h-3 w-3" /> Sem conexão — tentando salvar</span>);
  return (
    <span className="flex items-center gap-1 text-[9px] font-black uppercase text-zinc-500">
      <Loader2 className="h-3 w-3 animate-spin" /> {status === "loading" ? "Restaurando" : "Salvando"}</span>);
}
