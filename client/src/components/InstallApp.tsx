import { useEffect, useState } from "react";
import { Download, Monitor, Smartphone, X } from "lucide-react";
import { Button } from "@/components/ui/button";

// Instaladores Aura System (13/12/2026).
// Android: PWA instalável (manifesto + service worker + ícones já servidos
// pela origem pública) — o app roda na CPU/hardware do aparelho e sincroniza
// com o mesmo backend/banco da web. Windows: instalador NSIS do Electron
// publicado na release "aura-system-windows-latest" pelo workflow
// windows-printer-build; o app carrega a mesma origem de produção.
export const AURA_WINDOWS_INSTALLER_URL =
  "https://github.com/SkelleTu/IntegrateSystem-Cloud-Migration/releases/download/aura-system-windows-latest/AuraSystem-Setup.exe";
export const AURA_PRINTER_URL = "/api/download/app";

type BeforeInstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
};

function useInstallPrompt() {
  const [deferred, setDeferred] = useState<BeforeInstallPromptEvent | null>(null);
  const [installed, setInstalled] = useState(
    () =>
      typeof window !== "undefined" &&
      (window.matchMedia("(display-mode: standalone)").matches ||
        (window.navigator as { standalone?: boolean }).standalone === true),
  );

  useEffect(() => {
    const onPrompt = (event: Event) => {
      event.preventDefault();
      setDeferred(event as BeforeInstallPromptEvent);
    };
    const onInstalled = () => {
      setInstalled(true);
      setDeferred(null);
    };
    window.addEventListener("beforeinstallprompt", onPrompt);
    window.addEventListener("appinstalled", onInstalled);
    return () => {
      window.removeEventListener("beforeinstallprompt", onPrompt);
      window.removeEventListener("appinstalled", onInstalled);
    };
  }, []);

  const install = async () => {
    if (!deferred) return false;
    await deferred.prompt();
    const choice = await deferred.userChoice;
    if (choice.outcome === "accepted") setInstalled(true);
    setDeferred(null);
    return choice.outcome === "accepted";
  };

  return { deferred, installed, install };
}

export function InstallAppButtons({ compact = false }: { compact?: boolean }) {
  const { deferred, installed, install } = useInstallPrompt();
  const [hint, setHint] = useState(false);

  if (installed) return null;

  const onAndroid = async () => {
    if (deferred) {
      await install();
    } else {
      // Sem prompt nativo (ex.: já recusado ou navegador sem suporte):
      // instrução curta do caminho manual do Chrome Android.
      setHint(true);
    }
  };

  return (
    <div className="flex flex-col items-center gap-3">
      <div className={`flex flex-col sm:flex-row ${compact ? "gap-2" : "gap-4"} justify-center`}>
        <Button
          size={compact ? "sm" : "lg"}
          variant="outline"
          onClick={onAndroid}
          className="border-primary/30 bg-white/5 text-white font-bold hover:bg-primary/10 hover:border-primary/50 backdrop-blur-md"
          data-testid="button-install-android"
        >
          <Smartphone className="mr-2 h-5 w-5" /> Instalar no Android
        </Button>
        <Button
          size={compact ? "sm" : "lg"}
          variant="outline"
          asChild
          className="border-primary/30 bg-white/5 text-white font-bold hover:bg-primary/10 hover:border-primary/50 backdrop-blur-md"
        >
          <a href={AURA_WINDOWS_INSTALLER_URL} data-testid="link-download-windows">
            <Monitor className="mr-2 h-5 w-5" /> Baixar para Windows
          </a>
        </Button>
      </div>
      {hint && (
        <p className="max-w-md text-center text-xs text-zinc-400">
          No Chrome do Android: menu ⋮ → <strong className="text-zinc-200">Instalar app</strong> /
          Adicionar à tela inicial. O Aura abre em tela cheia, com ícone próprio, e sincroniza com a
          mesma conta da web.
        </p>
      )}
    </div>
  );
}

// Banner pós-login: visível dentro da plataforma até o app estar instalado
// ou o usuário dispensar (persistido no aparelho).
export function InstallAppBanner() {
  const { installed } = useInstallPrompt();
  const [dismissed, setDismissed] = useState(
    () => typeof window !== "undefined" && window.localStorage.getItem("aura-install-dismissed") === "1",
  );

  if (installed || dismissed) return null;

  return (
    <div className="fixed bottom-16 left-1/2 z-[9998] w-[calc(100%-2rem)] max-w-xl -translate-x-1/2 rounded-2xl border border-primary/30 bg-black/80 p-4 shadow-[0_0_30px_rgba(0,229,255,0.25)] backdrop-blur-md sm:bottom-6">
      <div className="flex items-start gap-3">
        <Download className="mt-1 h-5 w-5 shrink-0 text-primary" />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-black uppercase tracking-wide text-white">Aura no seu aparelho</p>
          <p className="mb-3 text-xs leading-relaxed text-zinc-400">
            Instale o app: o processamento pesado roda no seu aparelho e a nuvem só sincroniza. Mesma conta, dados em tempo real com a web.
          </p>
          <InstallAppButtons compact />
        </div>
        <button
          type="button"
          aria-label="Dispensar"
          className="shrink-0 text-zinc-500 hover:text-white"
          onClick={() => {
            window.localStorage.setItem("aura-install-dismissed", "1");
            setDismissed(true);
          }}
        >
          <X className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}
