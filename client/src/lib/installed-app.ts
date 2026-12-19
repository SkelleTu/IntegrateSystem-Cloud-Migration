// App instalado (PWA standalone / Electron) é independente da Aura web
// hibernando (Victor 19/12/2026): nunca pede acordar a web, bancos e
// login da funcionária funcionam sem wake. O app se identifica ao
// servidor em toda chamada /api; o gate de hibernação libera o app e
// segue valendo para a web comum.
export const AURA_CLIENT_HEADER = "x-aura-client";
export const AURA_INSTALLED_APP = "installed-app";

export function isInstalledApp(): boolean {
  try {
    if (window.matchMedia("(display-mode: standalone)").matches) return true;
    if ((window.navigator as { standalone?: boolean }).standalone === true) return true;
    if (/Electron/i.test(window.navigator.userAgent || "")) return true;
  } catch {}
  return false;
}

let installed = false;
// Wrapper global: cobre apiRequest, React Query e fetch direto das telas.
export function installInstalledAppHeader() {
  if (installed || typeof window === "undefined" || !isInstalledApp()) return;
  installed = true;
  const original = window.fetch.bind(window);
  window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    try {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        window.location.origin,
      );
      if (url.origin === window.location.origin && url.pathname.startsWith("/api/")) {
        const headers = new Headers(
          init?.headers || (typeof input === "object" && "headers" in input ? input.headers : undefined),
        );
        headers.set(AURA_CLIENT_HEADER, AURA_INSTALLED_APP);
        return original(input, { ...init, headers });
      }
    } catch {}
    return original(input, init);
  };
}
