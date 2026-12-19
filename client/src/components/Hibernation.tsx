import { useEffect, useRef, useState } from "react";
import { Moon, Sun } from "lucide-react";
import { useUser } from "@/hooks/use-auth";

const AUTO_HIBERNATE_MS = 5 * 60_000;
const HOLD_KEY = "aura-hibernate-hold";
const EVENT = "aura:hibernation";
type HibDetail = { hibernating: boolean; epoch?: string };
function emit(detail: HibDetail) { window.dispatchEvent(new CustomEvent<HibDetail>(EVENT, { detail })); }
// APP INSTALADO NUNCA ACORDA A WEB (Victor 19/12/2026): entrou no app
// com conta de funcionária e apareceu "acordar a Aura web" — errado. O
// instalável (PWA standalone / Electron) roda no aparelho, independente
// da web hibernando; sincroniza em silêncio quando houver servidor.
// Nada de overlay, botão ACORDAR/HIBERNAR nem ping de atividade no app,
// para nenhuma conta — subordinada então, jamais.
export function isInstalledApp(): boolean {
  try {
    if (window.matchMedia("(display-mode: standalone)").matches) return true;
    if ((window.navigator as { standalone?: boolean }).standalone === true) return true;
    if (/Electron/i.test(window.navigator.userAgent || "")) return true;
  } catch {}
  return false;
}
function navigationType(): string {
  try { return (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined)?.type || "navigate"; } catch { return "navigate"; }
}

export function useHibernating() {
  const [hibernating, setHibernating] = useState(false);
  useEffect(() => {
    if (isInstalledApp()) return; // app: estado da web não interessa
    // Uma consulta só, sem polling: hibernando não pode acordar a instância.
    fetch("/api/hibernation").then((r) => r.json())
      .then((d) => setHibernating(Boolean(d.hibernating))).catch(() => {});
    const onEvent = (e: Event) => setHibernating(Boolean((e as CustomEvent<HibDetail>).detail?.hibernating));
    window.addEventListener(EVENT, onEvent);
    return () => window.removeEventListener(EVENT, onEvent);
  }, []);
  return hibernating;
}

export async function setHibernation(value: boolean) {
  const r = await fetch("/api/hibernation", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ hibernating: value }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || "Falha ao alternar hibernação");
  if (value) {
    // BUG 18/12: reload aqui disparava wake-on-entry e acordava na hora.
    // Hibernar mostra o overlay na mesma página, sem reload; o marcador
    // da sessão impede auto-wake num reload posterior desta aba.
    try { sessionStorage.setItem(HOLD_KEY, String(data.epoch || "1")); } catch {}
    emit({ hibernating: true, epoch: data.epoch });
    return;
  }
  try { sessionStorage.removeItem(HOLD_KEY); } catch {}
  emit({ hibernating: false, epoch: data.epoch });
  window.location.reload(); // acordar recarrega p/ restaurar dados/queries
}
async function wakeOnNewEntry(): Promise<boolean> {
  const r = await fetch("/api/hibernation/wake-entry", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ navigationType: navigationType() }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || data.hibernating) return false;
  try { sessionStorage.removeItem(HOLD_KEY); } catch {}
  emit({ hibernating: false, epoch: data.epoch });
  if (data.woke) window.location.reload();
  return true;
}

export function HibernationButton() {
  const { data: user } = useUser();
  const hibernating = useHibernating();
  const [pending, setPending] = useState(false);
  const isMaster = String((user as any)?.role || "").toLowerCase() === "owner" ||
    String((user as any)?.username || "").toLowerCase() === "skelletu";
  if (isInstalledApp() || !isMaster) return null;
  return (
    <button type="button" disabled={pending}
      onClick={() => { setPending(true); void setHibernation(!hibernating).catch(() => {}).finally(() => setPending(false)); }}
      className="flex items-center gap-2 px-3 py-2 font-bold uppercase text-[10px] tracking-widest">
      {hibernating ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
      {hibernating ? "ACORDAR" : "HIBERNAR"}
    </button>
  );
}

// AUTO-HIBERNAR (ordem Victor 14/12/2026): só atividade REAL reseta o
// relógio — clique, tecla, scroll, toque, roda do mouse, navegação.
// Polling automático e aba aberta sem interação NÃO contam: nenhum
// fetch de fundo chama o ping de atividade. O servidor é a autoridade
// (hiberna sozinho aos 5 min); aqui só avisamos a atividade (throttle
// 20s) e, vencidos 5 min locais sem interação, conferimos 1× o estado
// para mostrar o overlay sem polling.
function useRealActivity(onIdleCheck: () => void) {
  const lastPing = useRef(0);
  const idleTimer = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (isInstalledApp()) return; // app não mantém a web acordada nem hiberna
    const ping = () => {
      const now = Date.now();
      if (now - lastPing.current < 20_000) return;
      lastPing.current = now;
      fetch("/api/hibernation/activity", { method: "POST" }).catch(() => {});
    };
    const arm = () => {
      window.clearTimeout(idleTimer.current);
      idleTimer.current = window.setTimeout(onIdleCheck, AUTO_HIBERNATE_MS);
    };
    const onActivity = () => { ping(); arm(); };
    const events: Array<[string, AddEventListenerOptions | undefined]> = [
      ["pointerdown", { passive: true }],
      ["keydown", undefined],
      ["wheel", { passive: true }],
      ["touchstart", { passive: true }],
      ["scroll", { passive: true, capture: true }],
      ["popstate", undefined],
    ];
    for (const [name, opts] of events) window.addEventListener(name, onActivity, opts);
    ping(); // carregar/navegar até aqui é atividade real
    arm();
    return () => {
      for (const [name, opts] of events) window.removeEventListener(name, onActivity, opts);
      window.clearTimeout(idleTimer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

export function HibernationOverlay() {
  const [hibernating, setHibernating] = useState(false);
  const [error, setError] = useState("");
  const [dismissed, setDismissed] = useState(false); // AUDITORIA 18/12: overlay nunca tranca o login
  const check = (attempt = 99, autoWake = false) => {
    fetch("/api/hibernation").then((r) => r.json())
      .then((d) => {
        const h = Boolean(d.hibernating);
        if (h) {
          let hold = "";
          try { hold = sessionStorage.getItem(HOLD_KEY) || ""; } catch {}
          if (!document.referrer && navigationType() !== "reload") hold = "";
          if (window.opener && navigationType() !== "reload") hold = "";
          // Reload da mesma sessão/aba ou marcador presente: NÃO acorda.
          // Entrada nova (sem marcador, navigation != reload): acorda.
          const isReload = navigationType() === "reload";
          if (autoWake && !isReload && !hold) {
            void wakeOnNewEntry().then((ok) => { if (!ok) setHibernating(true); });
          } else {
            try { sessionStorage.setItem(HOLD_KEY, String(d.epoch || hold || "1")); } catch {}
            setHibernating(true);
          }
          return;
        }
        setHibernating(false);
        if (attempt < 10) window.setTimeout(() => check(attempt + 1, autoWake), 20_000);
      }).catch(() => { if (attempt < 10) window.setTimeout(() => check(attempt + 1, autoWake), 20_000); });
  };
  useEffect(() => {
    if (isInstalledApp()) return; // app: sem overlay, sem wake, sem consulta
    check(99, true);
    const onEvent = (e: Event) => {
      const detail = (e as CustomEvent<HibDetail>).detail;
      setHibernating(Boolean(detail?.hibernating));
      if (detail?.hibernating) setDismissed(false);
    };
    window.addEventListener(EVENT, onEvent);
    return () => window.removeEventListener(EVENT, onEvent);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useRealActivity(() => check(0)); // servidor hiberna no tick de 15s apos 5min: reconferir 10x a cada 20s
  if (isInstalledApp() || !hibernating || dismissed) return null;
  // Botão sempre visível no overlay (sem depender de useUser/sessão restaurada):
  // quem barra não-mestre é o servidor (403), exibido aqui.
  return (
    <div className="fixed inset-0 z-[20000] bg-black/95 flex flex-col items-center justify-center gap-4 text-center p-6">
      <Moon className="w-16 h-16 text-primary" />
      <h1 className="text-2xl font-black uppercase tracking-widest">Aura hibernando</h1>
      <p className="text-zinc-400 max-w-md">Plataforma pausada para custo mínimo (manual ou 5 min sem uso). Dados preservados. Somente a conta mestre pode acordar.</p>
      <button type="button"
        onClick={() => { setError(""); setHibernation(false).catch((e) => setError(e?.message || "Falha ao acordar")); }}
        className="flex items-center gap-2 px-6 py-3 font-black uppercase text-sm tracking-widest rounded-md bg-primary text-white">
        <Sun className="h-5 w-5" /> ACORDAR
      </button>
      <button type="button" onClick={() => setDismissed(true)} className="text-zinc-300 underline text-sm">Ir para o login</button>
      {error && <p className="text-red-400 text-sm">{error}</p>}
    </div>
  );
}
