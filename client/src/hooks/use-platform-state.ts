import { useCallback, useEffect, useRef, useState } from "react";
import {
  PlatformState, PlatformStateEnvelope, defaultPlatformState,
  mergePlatformStates, sanitizePlatformState, touchSection,
} from "@/features/cashier/platform-state";
import { takeBootPlatformEnvelope } from "@/lib/boot-progress";

export type SaveStatus = "loading" | "saved" | "saving" | "dirty" | "error" | "conflict-resolved";
type Section = keyof PlatformState["sectionUpdatedAt"];

// Registro global p/ o logout aguardar o flush ANTES de encerrar a sessão
// (ver INTEGRATION-PATCH.md §2). Sem isso, o último debounce se perderia.
let flushRegistry: (() => Promise<void>) | null = null;
export async function flushPlatformState(): Promise<void> {
  if (flushRegistry) await flushRegistry();
}

/**
 * Fonte da verdade = servidor (GET/PUT /api/platform-state, escopo sessão:
 * usuário+empresa). Regras que garantem restauração íntegra pós logout/login:
 * 1. HIDRATAÇÃO ANTES DE EDITAR: `ready=false` até o GET voltar — a tela mostra
 *    loading e NENHUM save sai com estado default por cima do salvo.
 * 2. Save debounced (400ms) + fila serial: nunca dois PUTs concorrentes.
 * 3. Concorrência otimista: If-Match: revision; 409 => GET + merge por seção
 *    (mais nova vence) + novo PUT. Outro aparelho/aba não apaga este rascunho.
 * 4. Flush em visibilitychange(hidden)/pagehide com keepalive e no logout.
 * 5. Erro de rede: mantém dirty e tenta de novo (backoff), sem descartar edição.
 */
export function usePlatformState(enabled: boolean, identityKey = "") {
  const [state, setState] = useState<PlatformState>(defaultPlatformState);
  const [ready, setReady] = useState(false);
  const [status, setStatus] = useState<SaveStatus>("loading");
  const [attempt, setAttempt] = useState(0);
  const revisionRef = useRef(0);
  const stateRef = useRef(state);
  const dirtyRef = useRef(false);
  const savingRef = useRef<Promise<void> | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryRef = useRef(0);
  const hydratedRef = useRef(false);
  const bootstrapTriedRef = useRef(false);
  const identityRef = useRef(identityKey);
  stateRef.current = state;

  // Troca de usuário/empresa no mesmo aparelho: zera tudo e re-hidrata.
  // Sem isto, o estado do usuário anterior seria salvo na conta nova.
  useEffect(() => {
    if (identityRef.current === identityKey) return;
    identityRef.current = identityKey;
    if (timerRef.current) clearTimeout(timerRef.current);
    hydratedRef.current = false;
    dirtyRef.current = false;
    revisionRef.current = 0;
    retryRef.current = 0;
    bootstrapTriedRef.current = false;
    const fresh = defaultPlatformState();
    stateRef.current = fresh;
    setState(fresh);
    setReady(false);
    setStatus("loading");
    setAttempt((a) => a + 1);
  }, [identityKey]);

  const put = useCallback(async (keepalive = false): Promise<void> => {
    if (!dirtyRef.current || !hydratedRef.current) return; // nunca salvar antes do GET
    if (savingRef.current) { await savingRef.current; return put(keepalive); }
    const snapshot = stateRef.current;
    dirtyRef.current = false;
    setStatus("saving");
    const run = (async () => {
      try {
        const res = await fetch("/api/platform-state", {
          method: "PUT", credentials: "include", keepalive,
          headers: { "Content-Type": "application/json", "If-Match": String(revisionRef.current) },
          body: JSON.stringify({ state: snapshot }),
        });
        if (res.status === 409) {
          const server = (await res.json()) as PlatformStateEnvelope;
          const merged = mergePlatformStates(snapshot, sanitizePlatformState(server.state));
          revisionRef.current = server.revision;
          stateRef.current = merged; setState(merged);
          dirtyRef.current = true; setStatus("conflict-resolved");
          return;
        }
        if (!res.ok) throw new Error(`platform-state ${res.status}`);
        const saved = (await res.json()) as PlatformStateEnvelope;
        revisionRef.current = saved.revision;
        retryRef.current = 0;
        setStatus(dirtyRef.current ? "dirty" : "saved");
      } catch {
        dirtyRef.current = true; // edição preservada em memória; retry com backoff
        setStatus("error");
        retryRef.current = Math.min(retryRef.current + 1, 5);
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => void put(), 1000 * 2 ** retryRef.current);
      } finally { savingRef.current = null; }
    })();
    savingRef.current = run;
    await run;
    // Correção 23/12/2026: `status` aqui é closure velha (nunca
    // "error" na mesma chamada) — em falha de rede o put recursava
    // na hora, sem backoff, gerando milhares de PUTs/erros por
    // segundo no caixa do tablet. Só recursar se a última tentativa
    // NÃO falhou (retryRef>0 = falhou; o timer de backoff cuida).
    if (dirtyRef.current && retryRef.current === 0) await put(keepalive);
  }, []);

  const scheduleSave = useCallback(() => {
    dirtyRef.current = true;
    setStatus((s) => (s === "saving" ? s : "dirty"));
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => void put(), 400);
  }, [put]);

  // Hidratação (uma vez por sessão autenticada)
  useEffect(() => {
    if (!enabled || ready) return;
    let cancelled = false;
    (async () => {
      try {
        // Abertura com barra real já buscou o envelope (etapa "estado"):
        // hidrata dele, sem segundo GET/spinner depois dos 100%.
        const seeded = takeBootPlatformEnvelope(identityKey) as PlatformStateEnvelope | null;
        if (seeded) {
          revisionRef.current = seeded.revision;
          hydratedRef.current = true;
          const restored = sanitizePlatformState(seeded.state);
          stateRef.current = restored; setState(restored);
          setReady(true); setStatus("saved");
          return;
        }
        const res = await fetch("/api/platform-state", { credentials: "include", cache: "no-store" });
        if (res.status === 401) {
          // NUNCA retornar em silencio: ready ficava false para sempre e
          // a tela prendia em "Restaurando seu estado..." (v1.1.29).
          // Aparelho local sem fontes: re-bootstrap uma vez (o header
          // X-Aura-Session salva o token) e tenta de novo; persistindo
          // 401, cai no retry com espera do catch abaixo.
          if (!bootstrapTriedRef.current) {
            bootstrapTriedRef.current = true;
            const boot = await fetch("/api/local/bootstrap-session", { method: "POST", credentials: "include", cache: "no-store" }).catch(() => null);
            if (boot?.ok && !cancelled) { setAttempt((a) => a + 1); return; }
          }
          throw new Error("platform-state 401");
        }
        if (!res.ok) throw new Error(`platform-state ${res.status}`);
        const envelope = (await res.json()) as PlatformStateEnvelope;
        if (cancelled) return;
        revisionRef.current = envelope.revision;
        hydratedRef.current = true;
        const restored = sanitizePlatformState(envelope.state);
        stateRef.current = restored; setState(restored);
        setReady(true); setStatus("saved");
      } catch {
        if (!cancelled) { setStatus("error"); setTimeout(() => setAttempt((a) => a + 1), 3000); }
      }
    })();
    return () => { cancelled = true; };
  }, [enabled, ready, attempt]);

  // Flush ao esconder/fechar a aba + registro p/ logout
  useEffect(() => {
    if (!ready) return;
    const flush = async () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      await put(true);
    };
    flushRegistry = flush;
    const onVisibility = () => { if (document.hidden) void flush(); };
    const onPageHide = () => { void flush(); };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
      if (flushRegistry === flush) flushRegistry = null;
    };
  }, [ready, put]);

  const update = useCallback((section: Section, mutate: (draft: PlatformState) => PlatformState) => {
    setState((prev) => {
      const next = touchSection(mutate(structuredClone(prev)), section);
      stateRef.current = next;
      return next;
    });
    scheduleSave();
  }, [scheduleSave]);

  /** Filtros de qualquer tela: updateFilters("/inventory", { q: "arroz" }) */
  const updateFilters = useCallback((route: string, patch: Record<string, string | number | boolean | null>) => {
    update("filters", (draft) => {
      draft.filters[route] = { ...(draft.filters[route] ?? {}), ...patch };
      return draft;
    });
  }, [update]);

  return { state, ready, status, update, updateFilters, flush: () => put(true) };
}
