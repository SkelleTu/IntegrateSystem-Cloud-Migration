import { useEffect, useRef, useState } from "react";
import { Moon, Sun } from "lucide-react";
import { useUser } from "@/hooks/use-auth";

const AUTO_HIBERNATE_MS = 5 * 60_000;

export function useHibernating() {
  const [hibernating, setHibernating] = useState(false);
  useEffect(() => {
    // Uma consulta só, sem polling: hibernando não pode acordar a instância.
    fetch("/api/hibernation").then((r) => r.json())
      .then((d) => setHibernating(Boolean(d.hibernating))).catch(() => {});
  }, []);
  return hibernating;
}

export async function setHibernation(value: boolean) {
  const r = await fetch("/api/hibernation", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ hibernating: value }),
  });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || "Falha ao alternar hibernação");
  window.location.reload();
}

export function HibernationButton() {
  const { data: user } = useUser();
  const hibernating = useHibernating();
  const isMaster = String((user as any)?.role || "").toLowerCase() === "owner" ||
    String((user as any)?.username || "").toLowerCase() === "skelletu";
  if (!isMaster) return null;
  return (
    <button type="button" onClick={() => void setHibernation(!hibernating)}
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
      .then((d) => { const h = Boolean(d.hibernating); if (h && autoWake) { void setHibernation(false).catch(() => setHibernating(true)); } else setHibernating(h); /* auto-wake; ACORDAR fallback */ if (!h && attempt < 10) window.setTimeout(() => check(attempt + 1, autoWake), 20_000); }).catch(() => { if (attempt < 10) window.setTimeout(() => check(attempt + 1, autoWake), 20_000); });
  };
  useEffect(() => check(99, true), []);
  useRealActivity(() => check(0)); // servidor hiberna no tick de 15s apos 5min: reconferir 10x a cada 20s
  if (!hibernating || dismissed) return null;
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
