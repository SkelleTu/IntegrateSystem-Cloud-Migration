import { useEffect, useState } from "react";
import { useLocation } from "wouter";
import { AlertTriangle, ExternalLink, X } from "lucide-react";
import { Button } from "@/components/ui/button";

const NOTICE_KEY = "aura-cloud-infrastructure-notice-dismissed";

export function CloudUsageNotice() {
  const [, setLocation] = useLocation();
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    try {
      setVisible(sessionStorage.getItem(NOTICE_KEY) !== "1");
    } catch {
      setVisible(true);
    }
  }, []);

  const dismiss = () => {
    try { sessionStorage.setItem(NOTICE_KEY, "1"); } catch { /* storage may be unavailable */ }
    setVisible(false);
  };

  if (!visible) return null;

  return (
    <aside role="status" aria-live="polite" className="fixed right-4 top-24 z-[120] w-[min(92vw,25rem)] rounded-2xl border border-amber-300/20 bg-zinc-950/95 p-4 text-white shadow-[0_18px_60px_rgba(0,0,0,.55)] backdrop-blur-xl">
      <div className="flex items-start gap-3">
        <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-amber-300/20 bg-amber-300/10">
          <AlertTriangle className="h-4 w-4 text-amber-300" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-2">
            <p className="text-sm font-black">Central de Dados e Infraestrutura</p>
            <button type="button" onClick={dismiss} aria-label="Fechar aviso" className="rounded-md p-1 text-zinc-500 hover:bg-white/10 hover:text-white">
              <X className="h-4 w-4" />
            </button>
          </div>
          <p className="mt-2 text-xs leading-relaxed text-zinc-300">
            Os alertas globais de custos do Google Cloud estão configurados em R$ 20, R$ 32 e R$ 40. Eles acompanham custos acumulados, não o percentual das franquias gratuitas.
          </p>
          <p className="mt-2 text-xs leading-relaxed text-amber-200/90">
            Os percentuais reais de uso gratuito ainda não estão conectados à Aura System. Nenhum percentual será estimado ou exibido como se fosse dado oficial.
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button size="sm" className="h-8 bg-cyan-500/15 text-cyan-100 hover:bg-cyan-500/25" onClick={() => { dismiss(); setLocation("/database"); }}>
              Abrir central
            </Button>
            <a href="https://console.cloud.google.com/billing/0154B3-CC3C5E-DE9A6C/budgets?project=river-clover-517021-b7" target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-[11px] font-semibold text-zinc-400 hover:text-cyan-200">
              Ver no Google Cloud <ExternalLink className="h-3 w-3" />
            </a>
            <button type="button" onClick={dismiss} className="ml-auto text-[11px] font-semibold text-zinc-500 hover:text-white">Entendido</button>
          </div>
        </div>
      </div>
    </aside>
  );
}
