import { useEffect, useState } from "react";
import { useSmartInterval } from "@/hooks/use-smart-interval";
import { useUser } from "@/hooks/use-auth";
import { useQuery } from "@tanstack/react-query";
import { format } from "date-fns";
import { ptBR } from "date-fns/locale";
import { Database, User as UserIcon, Clock, Calendar, ArrowUpRight, Monitor, CloudOff, Cloud } from "lucide-react";
import { useLocation } from "wouter";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import DatabaseControl from "@/components/DatabaseControl";

interface DBStatus {
  status: "online" | "offline" | "unstable" | "degraded";
  message: string;
  latency?: number;
  lastAction?: string;
  timestamp?: number;
  serverBuild?: string;
  bootGrace?: boolean;
  errorCurrent?: boolean;
}

// Build do cliente embutido no bundle (vite define): versão visível na
// barra p/ saber na hora se o app instalado já pegou a versão nova.
declare const __AURA_BUILD__: string;
const CLIENT_BUILD = typeof __AURA_BUILD__ !== "undefined" ? __AURA_BUILD__ : "dev";
const shortBuild = (build?: string) => (build && build !== "dev" ? build.slice(0, 7) : "dev");
// Papel legado no banco ("barber") é exibido como Funcionário (Victor 21/12/2026).
const roleLabel = (role?: string) => ({ barber: "Funcionário", admin: "Administradora", owner: "Master", trader: "Trader" } as Record<string,string>)[String(role||"").toLowerCase()] || role;

interface GoogleDriveStatus {
  available: boolean;
  localMode?: boolean;
  driveRequired?: boolean;
  message?: string;
  lastSuccessfulBackupAt: number | null;
  lastErrorMessage: string | null;
}

export function StatusBar() {
  const { data: user } = useUser();
  const [, setLocation] = useLocation();
  const [time, setTime] = useState(new Date());
  const [displayAction, setDisplayAction] = useState<string>("Sistema ocioso");

  // Bolinha definitiva (21/12/2026): poll também ao voltar visível/foco
  // (staleTime 0 + refetchOnWindowFocus) e retry curto em erro — nunca
  // congelar um "INSTÁVEL" velho porque a aba ficou oculta ou o refetch
  // falhou (React Query mantém o dado anterior em erro).
  const statusQueryOptions = {
    staleTime: 0,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    retry: 2,
    retryDelay: 3000,
    // Instável/erro: repoll em 10s até verde — 60s fazia o amarelo
    // parecer congelado no Android mesmo após o checkpoint confirmar
    // (21/12 17:15). Online: 60s basta.
    refetchInterval: (query: { state: { status: string; data?: { status?: string } } }) =>
      document.hidden ? false
        : query.state.status === "error" ? 10000
        : query.state.data?.status && query.state.data.status !== "online" ? 10000
        : 60000,
    refetchIntervalInBackground: false,
  } as const;
  const { data: dbStatus, isError: dbStatusError, dataUpdatedAt: dbStatusUpdatedAt, refetch: refetchDbStatus } = useQuery<DBStatus>({
    queryKey: ["/api/db/status"],
    ...statusQueryOptions,
  });

  const { data: googleDriveStatus, isError: googleDriveError, refetch: refetchDriveStatus } = useQuery<GoogleDriveStatus>({
    queryKey: ["/api/google-drive/status"],
    ...statusQueryOptions,
  });

  useEffect(() => {
    const onVisible = () => {
      if (document.hidden) return;
      void refetchDbStatus();
      void refetchDriveStatus();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    window.addEventListener("online", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
      window.removeEventListener("online", onVisible);
    };
  }, [refetchDbStatus, refetchDriveStatus]);

  useEffect(() => {
    if (dbStatus?.lastAction) setDisplayAction(dbStatus.lastAction);
  }, [dbStatus?.lastAction, dbStatus?.timestamp]);

  useSmartInterval(() => setTime(new Date()), 1000);

  const getStatusColor = (status: string) => {
    switch (status) {
      case "online": return "bg-green-500 shadow-[0_0_10px_rgba(34,197,94,0.6)]";
      case "unstable": return "bg-yellow-500 shadow-[0_0_10px_rgba(234,179,8,0.6)]";
      case "offline": return "bg-red-500 shadow-[0_0_10px_rgba(239,68,68,0.6)]";
      default: return "bg-zinc-500";
    }
  };

  const dbStatusStale = Boolean(dbStatus) && time.getTime() - dbStatusUpdatedAt > 180_000;
  const effectiveDbStatus = dbStatusError || dbStatusStale
    ? "offline"
    : dbStatus?.status === "degraded" ? "unstable" : dbStatus?.status;
  const driveChecking = !googleDriveStatus && !googleDriveError;
  const driveUnavailable = !googleDriveStatus || (googleDriveStatus.available === false && googleDriveStatus.driveRequired !== false);
  const driveError = googleDriveStatus?.lastErrorMessage
    || (googleDriveError ? "Não foi possível consultar a integração do Google Drive." : "Google Drive ainda não foi verificado.");
  const driveTooltip = driveChecking
    ? "Verificando a configuração e a disponibilidade do Google Drive..."
    : driveUnavailable
      ? driveError
      : googleDriveStatus.lastSuccessfulBackupAt
        ? `Último backup confirmado em ${format(new Date(googleDriveStatus.lastSuccessfulBackupAt), "dd/MM/yyyy HH:mm", { locale: ptBR })}.`
        : googleDriveStatus.driveRequired === false
          ? (googleDriveStatus.message || "Drive não exigido neste aparelho; sincronização via Neon (banco).")
          : "Integração conectada, mas ainda não há backup concluído confirmado.";

  return (
    <div className="fixed bottom-0 left-0 w-full h-8 bg-black/80 backdrop-blur-md border-t border-white/10 z-[10000] px-2 md:px-4 flex items-center justify-between text-[10px] uppercase tracking-widest font-bold text-zinc-400 select-none overflow-visible">
      <div className="flex items-center gap-3 md:gap-6 min-w-0 flex-1 overflow-hidden">
        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger asChild>
              <div className="flex items-center gap-1.5 cursor-help shrink-0">
                <div className={cn("w-2 h-2 rounded-full", effectiveDbStatus ? "animate-pulse" : "", getStatusColor(effectiveDbStatus || "unknown"))} />
                <span className={cn("inline", effectiveDbStatus === "online" ? "text-green-500" : effectiveDbStatus === "unstable" ? "text-yellow-500" : effectiveDbStatus ? "text-red-500" : "text-zinc-500")}>
                  {effectiveDbStatus === "online" ? "CONEXÃO ÍNTEGRA" : effectiveDbStatus === "unstable" ? "INSTÁVEL" : effectiveDbStatus ? "SEM CONEXÃO" : "VERIFICANDO"}
                </span>
                <span className="inline text-[8px] text-zinc-600 normal-case tracking-normal" title={`Cliente ${CLIENT_BUILD} · Servidor ${dbStatus?.serverBuild || "?"}`}>
                  · versão {CLIENT_BUILD !== "dev" ? shortBuild(CLIENT_BUILD) : shortBuild(dbStatus?.serverBuild)}{CLIENT_BUILD !== "dev" && dbStatus?.serverBuild ? `/${shortBuild(dbStatus.serverBuild)}` : ""}
                </span>
              </div>
            </TooltipTrigger>
            <TooltipContent className="bg-zinc-900 border-white/10 text-white text-[10px] p-2"><p>{dbStatusError || dbStatusStale ? "Sem conexão com o servidor no momento; tentando de novo automaticamente." : dbStatus?.message || "Verificando conexão..."}</p></TooltipContent>
          </Tooltip>
        </TooltipProvider>

        {user && (
          <div className="flex items-center gap-1.5 border-l border-white/5 pl-3 md:pl-6 shrink-0">
            <UserIcon className="w-3 h-3 text-primary" />
            <span className="text-zinc-200 truncate max-w-[80px] md:max-w-none">{user.username}</span>
            <span className="hidden sm:inline text-[8px] bg-white/10 px-1.5 py-0.5 rounded text-zinc-400">{roleLabel(user.role)}</span>
          </div>
        )}

        {user?.username === "SkelleTu" && (
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <button onClick={() => setLocation("/admin/windows-app")} className="hidden md:flex items-center gap-2 border-l border-white/5 pl-6 hover:text-primary transition-colors cursor-pointer group shrink-0">
                  <Monitor className="w-3 h-3 text-zinc-500 group-hover:text-primary transition-colors" />
                  <span className="text-[9px] text-zinc-500 group-hover:text-primary transition-colors">WINDOWS</span>
                </button>
              </TooltipTrigger>
              <TooltipContent className="bg-zinc-900 border-white/10 text-white text-[10px] p-2"><p>Executar Aura System (Versão Windows)</p></TooltipContent>
            </Tooltip>
          </TooltipProvider>
        )}

        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger asChild>
              <div className={cn(
                "hidden sm:flex items-center gap-2 border-l pl-3 md:pl-6 overflow-hidden min-w-0 cursor-help",
                driveUnavailable ? "border-red-500/20" : "border-white/5"
              )}>
                {driveChecking ? (
                  <>
                    <Cloud className="w-3 h-3 text-zinc-500 shrink-0" />
                    <span className="text-[9px] text-zinc-500 truncate">GOOGLE DRIVE VERIFICANDO</span>
                  </>
                ) : driveUnavailable ? (
                  <>
                    <CloudOff className="w-3 h-3 text-red-400 shrink-0" />
                    <span className="text-[9px] text-red-400 truncate">GOOGLE DRIVE INDISPONÍVEL</span>
                  </>
                ) : googleDriveStatus?.driveRequired === false ? (
                  <>
                    <Cloud className="w-3 h-3 text-green-400 shrink-0" />
                    <span className="text-[9px] text-green-400 truncate">SYNC VIA NEON</span>
                  </>
                ) : (
                  <>
                    <Cloud className="w-3 h-3 text-green-400 shrink-0" />
                    <span className="text-[9px] text-green-400 truncate">GOOGLE DRIVE CONECTADO</span>
                  </>
                )}
              </div>
            </TooltipTrigger>
            <TooltipContent className="bg-zinc-900 border-white/10 text-white text-[10px] p-2 max-w-sm">
              <p>{driveTooltip}</p>
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>

        <div className="hidden lg:flex items-center gap-2 border-l border-white/5 pl-6 overflow-hidden min-w-0">
          <Database className="w-3 h-3 text-zinc-600 shrink-0" />
          <span className="text-[9px] text-zinc-600 truncate">{dbStatus?.message || "Banco de dados"}</span>
        </div>

        <DatabaseControl embedded />
      </div>

      <div className="hidden lg:flex items-center gap-4 text-[9px] text-primary italic truncate max-w-md animate-in fade-in slide-in-from-bottom-1 px-4 shrink-0">
        <div className="flex items-center gap-2 min-w-0"><ArrowUpRight className="w-3 h-3 text-green-500 shrink-0" /><span className="font-mono tracking-tighter truncate">{displayAction}</span></div>
      </div>

      <div className="flex items-center gap-2 md:gap-6 shrink-0">
        <div className="hidden md:flex items-center gap-2"><Calendar className="w-3 h-3 text-zinc-500" /><span>{format(time, "dd 'DE' MMMM 'DE' yyyy", { locale: ptBR })}</span></div>
        <div className="flex items-center gap-1.5 md:gap-2 md:border-l md:border-white/5 md:pl-6"><Clock className="w-3 h-3 text-primary" /><span className="text-zinc-200 tabular-nums">{format(time, "HH:mm:ss")}</span></div>
      </div>
    </div>
  );
}
