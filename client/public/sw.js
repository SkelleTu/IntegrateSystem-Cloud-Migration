const CACHE_NAME = "aura-system-pwa-v6";

// Google Cloud Run é a única origem de produção (12/12/2026). O failover
// entre os dois endereços antigos foi removido; este service worker só
// limpa caches de versões anteriores e ativa imediatamente.
self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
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
