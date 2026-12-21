const CACHE_NAME = "aura-system-pwa-v17";
const SHELL = ["/", "/manifest.json", "/aura-app-icon-192.png", "/aura-app-icon-512.png"];

// PWA instalável (Android/Windows): o app roda no aparelho e sincroniza com
// o mesmo backend da web. API nunca é cacheada (dado sempre do servidor);
// só o shell estático fica em cache para abertura rápida/offline parcial.
// v9 (21/12/2026): só response.ok entra no cache (erro cacheado prendia o
// app numa versão quebrada), navegação no-store e arquivo sem hash fora
// do cache-first (só asset versionado do Vite é cache-first).
const HASHED_ASSET = /\/assets\/[^/]+-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/i;

async function putIfOk(request, response) {
  if (!response || !response.ok) return;
  const copy = response.clone();
  const cache = await caches.open(CACHE_NAME);
  await cache.put(request, copy);
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      for (const path of SHELL) {
        try {
          const response = await fetch(path, { cache: "no-store" });
          await putIfOk(path, response);
        } catch {}
      }
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    Promise.all([
      self.clients.claim(),
      caches.keys().then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith("aura-system-pwa-") && key !== CACHE_NAME)
            .map((key) => caches.delete(key)),
        ),
      ),
    ]),
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/ws")) return; // rede sempre

  if (event.request.mode === "navigate") {
    // Network-first no-store: shell sempre fresco; cache só offline.
    event.respondWith(
      fetch(event.request, { cache: "no-store" })
        .then(async (response) => {
          await putIfOk("/", response);
          return response;
        })
        .catch(() => caches.match("/")),
    );
    return;
  }

  if (HASHED_ASSET.test(url.pathname)) {
    // Asset versionado (hash no nome): cache-first é seguro.
    event.respondWith(
      caches.match(event.request).then((cached) => {
        const network = fetch(event.request)
          .then(async (response) => {
            await putIfOk(event.request, response);
            return response;
          })
          .catch(() => cached);
        return cached || network;
      }),
    );
    return;
  }

  // Sem hash (manifest, ícones, sw.js...): network-first, cache só
  // como fallback offline e só com response.ok.
  event.respondWith(
    fetch(event.request, { cache: "no-store" })
      .then(async (response) => {
        await putIfOk(event.request, response);
        return response;
      })
      .catch(() => caches.match(event.request)),
  );
});
