import { useEffect, useState } from "react";
import { Download, Monitor, Smartphone, X } from "lucide-react";
import { Button } from "@/components/ui/button";

// Downloads Aura System (Victor, 24/12/2026): botões SEMPRE visíveis na
// landing e no login, antes de entrar — APK Android e aplicativo Windows
// reais e estáveis no Drive do Victor (leitura por link), sem segredo no
// arquivo. APK v1.1.17 provado no tablet (SHA-256
// 7cd91c3ef0bb09325b1cf221ad88997fcd9fa384a9b5e1b8cd83d4f64875919a);
// Windows portátil 23/12/2026 (SHA-256
// badd1617463a4d26b8946d770176202442737f462a858ab862ae9bf779a378a3).
// Ao publicar versão nova: atualizar o arquivo no Drive mantendo o ID
// (files update) ou trocar as URLs abaixo — nunca deixar botão morto.
export const AURA_ANDROID_APK_URL =
  "https://drive.google.com/uc?id=12AcycyvuYz3Vjb08TaeLKmF0fHcJxPvc&export=download";
export const AURA_WINDOWS_INSTALLER_URL =
  "https://drive.google.com/uc?id=1O8BMozu83zI5KttPOEFq8rxR1mvqMRz4&export=download";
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

// Elemento independente: downloads sempre visíveis (landing, login e
// banner pós-login), mesmo com PWA instalado — Victor baixa o APK no
// tablet novo e o Windows no PC a partir daqui (24/12/2026).
export function InstallAppButtons({ compact = false }: { compact?: boolean }) {
  return (
    <div className="flex flex-col items-center gap-3">
      <div className={`flex flex-col sm:flex-row ${compact ? "gap-2" : "gap-4"} justify-center`}>
        <Button
          size={compact ? "sm" : "lg"}
          variant="outline"
          asChild
          className="border-primary/50 bg-[#0b1220] text-white font-bold hover:bg-[#12203a] hover:border-primary"
        >
          <a href={AURA_ANDROID_APK_URL} data-testid="link-download-android-apk">
            <Smartphone className="mr-2 h-5 w-5" /> Baixar APK Android
          </a>
        </Button>
        <Button
          size={compact ? "sm" : "lg"}
          variant="outline"
          asChild
          className="border-primary/50 bg-[#0b1220] text-white font-bold hover:bg-[#12203a] hover:border-primary"
        >
          <a href={AURA_WINDOWS_INSTALLER_URL} data-testid="link-download-windows">
            <Monitor className="mr-2 h-5 w-5" /> Baixar aplicativo Windows
          </a>
        </Button>
      </div>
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
