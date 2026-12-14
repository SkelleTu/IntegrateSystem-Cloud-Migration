import { useEffect, useState } from "react";
import { Moon, Sun } from "lucide-react";
import { useUser } from "@/hooks/use-auth";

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

export function HibernationOverlay() {
  const hibernating = useHibernating();
  const [error, setError] = useState("");
  if (!hibernating) return null;
  // Botão sempre visível no overlay (sem depender de useUser/sessão restaurada):
  // quem barra não-mestre é o servidor (403), exibido aqui.
  return (
    <div className="fixed inset-0 z-[20000] bg-black/95 flex flex-col items-center justify-center gap-4 text-center p-6">
      <Moon className="w-16 h-16 text-primary" />
      <h1 className="text-2xl font-black uppercase tracking-widest">Aura hibernando</h1>
      <p className="text-zinc-400 max-w-md">Plataforma pausada para custo mínimo. Dados preservados. Somente a conta mestre pode acordar.</p>
      <button type="button"
        onClick={() => { setError(""); setHibernation(false).catch((e) => setError(e?.message || "Falha ao acordar")); }}
        className="flex items-center gap-2 px-6 py-3 font-black uppercase text-sm tracking-widest rounded-md bg-primary text-white">
        <Sun className="h-5 w-5" /> ACORDAR
      </button>
      {error && <p className="text-red-400 text-sm">{error}</p>}
    </div>
  );
}
