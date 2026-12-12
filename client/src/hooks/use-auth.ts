import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "@shared/routes";
import type { LoginRequest } from "@shared/schema";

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

export function useUser() {
  return useQuery({
    queryKey: [api.auth.me.path],
    queryFn: async () => {
      const controller = new AbortController();
      const timeout = window.setTimeout(() => controller.abort(), 15000);
      try {
        const res = await fetch(api.auth.me.path, { credentials: "include", signal: controller.signal, cache: "no-store" });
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
      return transient && failureCount < 12;
    },
    retryDelay: (attempt: number) => Math.min(1000 * 2 ** attempt, 5000),
    staleTime: 30000,
  });
}

export function useLogin() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (credentials: LoginRequest) => {
      const res = await fetch(api.auth.login.path, {
        method: api.auth.login.method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(credentials),
        credentials: "include",
      });
      
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.message || "Login failed");
      }
      return data;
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
      await fetch(api.auth.logout.path, { 
        method: api.auth.logout.method,
        credentials: "include" 
      });
    },
    onSuccess: () => {
      queryClient.setQueryData([api.auth.me.path], null);
    },
  });
}
