import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "@shared/routes";
import type { LoginRequest } from "@shared/schema";
import { flushPlatformState } from "@/hooks/use-platform-state";

export function useAuth() {
  const { data: user, isLoading, error } = useUser();
  return { user, isLoading, error, role: user?.role };
}

// Garante campos textuais como string: um objeto inesperado vindo da API
// nunca pode ser renderizado como filho React (derrubava o /app no login).
function normalizeUser(data: any): any {
  const user = data && typeof data === "object" && data.user && typeof data.user === "object" ? data.user : data;
  if (!user || typeof user !== "object") return null;
  const out: any = { ...user };
  for (const key of ["username", "email", "role", "name", "accountStatus"]) {
    if (out[key] != null && typeof out[key] !== "string") out[key] = String(out[key]);
  }
  return out;
}

// App instalado (APK): backend interno ainda subindo, a validação de
// sessão NÃO pode prender a abertura em "Restaurando seu estado..."
// (v1.0.6 no tablet, 22/12/2026: retry 12x com espera crescente segurava
// a tela por ~1 min ou mais). No nativo: timeout curto e poucas
// tentativas; esgotou, cai para a tela de login/offline útil.
// Na web o comportamento de boot (503 transitório) fica intacto.
export function isNativeApp(): boolean {
  try {
    const local = (window as any).AuraLocal;
    if (local && typeof local.isNative === "boolean") return local.isNative;
  } catch {}
  return window.location.protocol === "https:" && window.location.hostname === "localhost" && !window.location.port;
}

export function useUser() {
  const native = isNativeApp();
  return useQuery({
    queryKey: [api.auth.me.path],
    queryFn: async () => {
      const controller = new AbortController();
      const timeout = window.setTimeout(() => controller.abort(), native ? 25000 : 15000);
      try {
        const res = await fetch(api.auth.me.path, { credentials: "include", signal: controller.signal, cache: "no-store" });
        if (res.status === 401 && native) {
          const boot = await fetch("/api/local/bootstrap-session", { method: "POST", credentials: "include", cache: "no-store" }).catch(() => null);
          if (boot?.ok) return normalizeUser(await boot.json());
          return null;
        }
        if (res.status === 401) return null;
        if (!res.ok) {
          const err: any = new Error("Falha ao validar a sessão.");
          err.status = res.status;
          throw err;
        }
        const data: any = api.auth.me.responses[200].parse(await res.json());
        return normalizeUser(data);
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") {
          throw new Error("O servidor demorou para responder à validação da sessão. Atualize a página para tentar novamente.");
        }
        throw error;
      } finally {
        window.clearTimeout(timeout);
      }
    },
    // Boot do servidor responde 503 por alguns segundos: tentar de novo
    // com espera crescente em vez de cair na tela de erro de sessão.
    retry: (failureCount: number, error: any) => {
      const status = error?.status;
      const transient = status === 503 || status === 502 || status === 504 || status === undefined;
      return transient && failureCount < (native ? 6 : 12);
    },
    retryDelay: (attempt: number) => (native ? 2000 : Math.min(1000 * 2 ** attempt, 5000)),
    staleTime: 120000,
  });
}

export function useLogin() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (credentials: LoginRequest) => {
      // Correção 12/12/2026: 503/502/504/rede durante o boot NÃO é
      // credencial inválida — tentar de novo por até ~30s antes de desistir.
      // Só 401/403/429 são resposta definitiva do servidor.
      let lastError: any = null;
      for (let attempt = 0; attempt < 9; attempt++) {
        if (attempt > 0) {
          await new Promise((resolve) => window.setTimeout(resolve, Math.min(1500 * attempt, 5000)));
        }
        try {
          const res = await fetch(api.auth.login.path, {
            method: api.auth.login.method,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(credentials),
            credentials: "include",
          });
          const data = await res.json().catch(() => ({}));
          if (res.ok) return data;
          const err: any = new Error(data.message || "Login failed");
          err.status = res.status;
          if (res.status !== 503 && res.status !== 502 && res.status !== 504) throw err;
          lastError = err;
        } catch (error: any) {
          if (error?.status && error.status !== 503 && error.status !== 502 && error.status !== 504) {
            throw error;
          }
          lastError = error;
        }
      }
      throw lastError || new Error("Não foi possível concluir o login agora. Tente de novo em instantes.");
    },
    onSuccess: (data: any) => {
      queryClient.setQueryData([api.auth.me.path], normalizeUser(data));
    },
  });
}

export function useLogout() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      await Promise.race([flushPlatformState(), new Promise(r=>setTimeout(r,3000))]);
      // Logout honesto (bug PC 23/12 15:21): antes qualquer falha/timeout
      // era engolido e a tela ia para /login com a sessão VIVA no
      // servidor — segundos depois /api/user respondia 200 e o menu
      // logado voltava. Agora só sai com confirmação do servidor;
      // logout é idempotente, então tenta 2x antes de desistir.
      let lastError: any = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const res = await fetch(api.auth.logout.path, {
            method: api.auth.logout.method,
            credentials: "include",
            cache: "no-store",
            signal: AbortSignal.timeout(10000),
          });
          if (res.ok) return;
          lastError = new Error(`Logout recusado pelo servidor (${res.status}).`);
        } catch (error) {
          lastError = error;
        }
        if (attempt === 0) await new Promise((r) => setTimeout(r, 800));
      }
      throw lastError || new Error("Não foi possível encerrar a sessão.");
    },
    onSuccess: () => {
      queryClient.setQueryData([api.auth.me.path], null);
      queryClient.removeQueries({ predicate: (q:any) => q.queryKey[0] !== api.auth.me.path });
      window.location.replace("/login");
    },
    onError: () => {
      // Continua logado de verdade: avisa em vez de fingir que saiu.
      window.alert("Não foi possível sair agora (servidor não confirmou). Você continua conectado — tente sair de novo em instantes.");
    },
  });
}
