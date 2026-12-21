type RuntimeData = Record<string, unknown>;

declare global {
  interface Window {
    __AURA_RUNTIME_INSTALLED__?: boolean;
  }
}

const ENDPOINT = "/api/runtime/event";
const startedAt = Date.now();
let sequence = 0;
let heartbeatTimer: number | undefined;
let lastRoute = window.location.href;
let pendingRequests = 0;
const telemetryFetch = window.fetch.bind(window);

function trim(value: unknown, max = 300): string {
  const text = String(value ?? "");
  return text.length > max ? text.slice(0, max) + "…" : text;
}

function safeUrl(input: string): string {
  try {
    const url = new URL(input, window.location.href);
    return url.pathname + (url.search ? "[query]" : "");
  } catch {
    return trim(input, 300);
  }
}

function elementDescriptor(element: Element | null): RuntimeData {
  if (!element) return {};

  const html = element as HTMLElement;
  const attrs: RuntimeData = {
    tag: element.tagName.toLowerCase(),
    id: html.id || undefined,
    role: html.getAttribute("role") || undefined,
    ariaLabel: html.getAttribute("aria-label") || undefined,
    name: html.getAttribute("name") || undefined,
    type: html.getAttribute("type") || undefined,
    testId: html.getAttribute("data-testid") || undefined,
    href: html.getAttribute("href")
      ? safeUrl(html.getAttribute("href") || "")
      : undefined,
  };

  return Object.fromEntries(
    Object.entries(attrs).filter(([, value]) => value !== undefined && value !== ""),
  );
}

// Custo Cloud Run (13/12/2026): telemetria em lote. Antes era 1 POST por
// evento (heartbeat 1s + start/fim de cada fetch = ~132 mil requests/dia).
// Agora os eventos acumulam e saem num único POST a cada 30s (ou 50 eventos);
// erros saem em até 5s. Aba oculta não gera heartbeat nem flush periódico.
const FLUSH_MS = 30_000;
const ERROR_FLUSH_MS = 5_000;
const MAX_BATCH = 50;
const MAX_QUEUE = 200;
type QueuedEvent = { event: string; message: string; data: RuntimeData };
const queue: QueuedEvent[] = [];
let flushTimer: number | undefined;

function flushQueue(useBeacon = false) {
  if (flushTimer) { window.clearTimeout(flushTimer); flushTimer = undefined; }
  if (!queue.length) return;
  const events = queue.splice(0, queue.length);
  try {
    const body = JSON.stringify({ events });
    if (useBeacon && navigator.sendBeacon) {
      navigator.sendBeacon(ENDPOINT, new Blob([body], { type: "application/json" }));
      return;
    }
    void telemetryFetch(ENDPOINT, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body,
      keepalive: body.length < 60_000,
    }).catch(() => {});
  } catch {
    // Observability must never interfere with the product.
  }
}

function scheduleFlush(ms: number) {
  if (flushTimer) return;
  flushTimer = window.setTimeout(() => flushQueue(), ms);
}

function postEvent(event: string, message: string, data: RuntimeData = {}) {
  sequence += 1;
  if (queue.length >= MAX_QUEUE) queue.shift();
  queue.push({
    event,
    message,
    data: {
      source: "renderer",
      sequence,
      elapsedMs: Date.now() - startedAt,
      route: window.location.pathname,
      url: safeUrl(window.location.href),
      ...data,
    },
  });
  const isError = /error|failed|rejection/.test(event);
  if (queue.length >= MAX_BATCH) flushQueue();
  else scheduleFlush(isError ? ERROR_FLUSH_MS : FLUSH_MS);
}

function routeChanged(source: string) {
  const nextRoute = window.location.href;
  if (nextRoute === lastRoute) return;

  const previous = lastRoute;
  lastRoute = nextRoute;

  postEvent("route-change", "Navegação da interface detectada", {
    source,
    from: safeUrl(previous),
    to: safeUrl(nextRoute),
  });
}

function installHistoryTracking() {
  const historyAny = window.history as History & {
    __auraPushState?: History["pushState"];
    __auraReplaceState?: History["replaceState"];
  };

  if (!historyAny.__auraPushState) {
    const originalPushState = window.history.pushState.bind(window.history);
    const originalReplaceState = window.history.replaceState.bind(window.history);

    historyAny.__auraPushState = originalPushState;
    historyAny.__auraReplaceState = originalReplaceState;

    window.history.pushState = function (...args) {
      const result = originalPushState(...args);
      routeChanged("history.pushState");
      return result;
    };

    window.history.replaceState = function (...args) {
      const result = originalReplaceState(...args);
      routeChanged("history.replaceState");
      return result;
    };
  }

  window.addEventListener("popstate", () => routeChanged("popstate"));
  window.addEventListener("hashchange", () => routeChanged("hashchange"));
}

// Ruído esperado NÃO é erro do renderer (21/12/2026): 401 de sessão
// pós-logout/hibernação e 404 do GET cash-register/open (turno fechado é
// estado normal) viravam janelinha de erros. Filtra na coleta.
const EXPECTED_401_PATHS = new Set([
  "/api/user", "/api/auth/me", "/api/hibernation", "/api/hibernation/activity",
]);
function isExpectedHttpNoise(method: string, rawUrl: string, status: number): boolean {
  let path = rawUrl;
  try { path = new URL(rawUrl, window.location.href).pathname; } catch { /* mantém cru */ }
  if (status === 401 && (EXPECTED_401_PATHS.has(path)
    || window.location.pathname.startsWith("/login"))) return true;
  if (status === 404 && method === "GET" && path === "/api/cash-register/open") return true;
  return false;
}

function requestFinished(
  event: string,
  message: string,
  data: RuntimeData,
) {
  pendingRequests = Math.max(0, pendingRequests - 1);
  postEvent(event, message, {
    ...data,
    pendingRequests,
  });
}

function installConsoleTracking() {
  const methods = ["warn", "error"] as const;

  for (const level of methods) {
    const original = console[level].bind(console);

    console[level] = (...args: unknown[]) => {
      original(...args);

      postEvent("renderer-console", args.map((value) => {
        if (value instanceof Error) {
          return {
            name: value.name,
            message: value.message,
            stack: value.stack,
          };
        }

        if (
          value === null ||
          typeof value === "string" ||
          typeof value === "number" ||
          typeof value === "boolean"
        ) {
          return value;
        }

        try {
          const serialized = JSON.stringify(value);
          return serialized && serialized.length <= 8000
            ? JSON.parse(serialized)
            : trim(value, 8000);
        } catch {
          return trim(value, 8000);
        }
      }).map((value) =>
        typeof value === "string" ? value : JSON.stringify(value)
      ).join(" "), {
        level,
        arguments: args.map((value) => {
          if (value instanceof Error) {
            return {
              name: value.name,
              message: value.message,
              stack: value.stack,
            };
          }
          try {
            return JSON.parse(JSON.stringify(value));
          } catch {
            return trim(value, 8000);
          }
        }),
      });
    };
  }
}

function installFetchTracking() {
  const originalFetch = window.fetch.bind(window);

  window.fetch = async function (input, init) {
    const started = performance.now();
    const method = (
      init?.method ||
      (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    const rawUrl = typeof input === "string" ? input : input instanceof Request ? input.url : input.toString();

    pendingRequests += 1;

    try {
      const response = await originalFetch(input, init);

      // Só erro HTTP vira telemetria; sucesso é o caminho normal e não
      // precisa custar request nem escrita no servidor.
      if (!response.ok && isExpectedHttpNoise(method, rawUrl, response.status)) {
        pendingRequests = Math.max(0, pendingRequests - 1);
      } else if (!response.ok) {
        requestFinished(
          "network-request-http-error",
          `${method} ${safeUrl(rawUrl)} ${response.status}`,
          {
            method,
            url: safeUrl(rawUrl),
            status: response.status,
            ok: false,
            durationMs: Math.round(performance.now() - started),
          },
        );
      } else {
        pendingRequests = Math.max(0, pendingRequests - 1);
      }

      return response;
    } catch (error) {
      requestFinished(
        "network-request-failed",
        `${method} ${safeUrl(rawUrl)} falhou`,
        {
          method,
          url: safeUrl(rawUrl),
          durationMs: Math.round(performance.now() - started),
          error:
            error instanceof Error
              ? { name: error.name, message: error.message, stack: error.stack }
              : { value: trim(error, 2000) },
        },
      );

      throw error;
    }
  };
}

function installXHRTracking() {
  const proto = XMLHttpRequest.prototype;
  const originalOpen = proto.open;
  const originalSend = proto.send;

  const meta = new WeakMap<XMLHttpRequest, {
    method: string;
    url: string;
    started: number;
  }>();

  proto.open = function (
    method: string,
    url: string | URL,
    ...rest: any[]
  ) {
    const normalizedMethod = String(method || "GET").toUpperCase();
    const normalizedUrl = safeUrl(String(url));

    meta.set(this, {
      method: normalizedMethod,
      url: normalizedUrl,
      started: performance.now(),
    });

    return (originalOpen as any).call(this, method, url, ...rest);
  };

  proto.send = function (body?: Document | XMLHttpRequestBodyInit | null) {
    const info = meta.get(this) || {
      method: "GET",
      url: "unknown",
      started: performance.now(),
    };

    pendingRequests += 1;

    const finish = (event: string, message: string, data: RuntimeData = {}) => {
      requestFinished(event, message, {
        method: info.method,
        url: info.url,
        durationMs: Math.round(performance.now() - info.started),
        ...data,
      });
    };

    this.addEventListener(
      "load",
      () => {
        if ((this.status >= 200 && this.status < 400)
          || isExpectedHttpNoise(info.method, info.url, this.status)) {
          pendingRequests = Math.max(0, pendingRequests - 1);
          return;
        }
        finish("xhr-request-http-error", `${info.method} ${info.url} ${this.status}`, {
          status: this.status, ok: false,
        });
      },
      { once: true },
    );

    this.addEventListener(
      "error",
      () => finish("xhr-request-failed", `${info.method} ${info.url} falhou`, {
        status: this.status,
      }),
      { once: true },
    );

    this.addEventListener(
      "abort",
      () => finish("xhr-request-aborted", `${info.method} ${info.url} abortado`, {
        status: this.status,
      }),
      { once: true },
    );

    this.addEventListener(
      "timeout",
      () => finish("xhr-request-timeout", `${info.method} ${info.url} expirou`, {
        status: this.status,
      }),
      { once: true },
    );

    // Never store or inspect request bodies. This keeps credentials and form data out of diagnostics.
    void body;
    return originalSend.call(this, body);
  };
}

function installDomTracking() {
  // Clique/mudança/foco não viram telemetria (volume sem valor operacional).
  document.addEventListener(
    "submit",
    (event) => {
      const target = event.target instanceof Element ? event.target : null;
      postEvent("ui-submit", "Envio de formulário detectado", {
        element: elementDescriptor(target),
      });
    },
    true,
  );
}

function installEnvironmentTracking() {
  window.addEventListener("online", () => {
    postEvent("browser-online", "Renderer voltou a ficar online");
  });

  window.addEventListener("offline", () => {
    postEvent("browser-offline", "Renderer ficou offline");
  });

  document.addEventListener("visibilitychange", () => {
    postEvent("visibility-change", "Visibilidade da interface mudou", {
      visibilityState: document.visibilityState,
    });
  });

  window.addEventListener(
    "error",
    (event) => {
      const target = event.target instanceof Element ? event.target : null;

      if (target && target !== document.documentElement) {
        postEvent("resource-error", "Falha ao carregar recurso", {
          element: elementDescriptor(target),
          source:
            (target as HTMLImageElement).src ||
            (target as HTMLScriptElement).src ||
            (target as HTMLLinkElement).href ||
            undefined,
        });
      }
    },
    true,
  );
}

function installErrorTracking() {
  window.addEventListener("error", (event) => {
    postEvent("renderer-error", "Erro JavaScript no renderer", {
      error: {
        name: event.error?.name || "ErrorEvent",
        message: trim(event.message, 2000),
        stack: trim(event.error?.stack, 6000),
      },
      sourceFile: safeUrl(event.filename || ""),
      line: event.lineno,
      column: event.colno,
    });
  });

  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason;
    postEvent(
      "renderer-unhandled-rejection",
      "Promise rejeitada sem tratamento",
      {
        reason:
          reason instanceof Error
            ? {
                name: reason.name,
                message: reason.message,
                stack: reason.stack,
              }
            : { value: trim(reason, 2000) },
      },
    );
  });
}

function startHeartbeat() {
  // 60s e só com a aba visível (antes: 1s sempre = 86.400 POSTs/dia/aba).
  heartbeatTimer = window.setInterval(() => {
    if (document.hidden) return;
    postEvent("renderer-heartbeat", "Renderer ativo", {
      uptimeMs: Date.now() - startedAt,
      pendingRequests,
      visibilityState: document.visibilityState,
      online: navigator.onLine,
    });
  }, 60_000);
}

export function reportAuraRuntimeEvent(
  event: string,
  message: string,
  data: RuntimeData = {},
) {
  postEvent(event, message, data);
}

export function installAuraRuntimeMonitor() {
  if (window.__AURA_RUNTIME_INSTALLED__) return;
  window.__AURA_RUNTIME_INSTALLED__ = true;

  installHistoryTracking();
  installConsoleTracking();
  installFetchTracking();
  installXHRTracking();
  installDomTracking();
  installEnvironmentTracking();
  installErrorTracking();
  startHeartbeat();

  postEvent("renderer-monitor-start", "Monitor do renderer iniciado", {
    phase: "renderer",
    progress: 100,
  });

  window.addEventListener("load", () => {
    postEvent("renderer-load-complete", "DOM da interface terminou de carregar", {
      phase: "renderer",
      progress: 100,
    });
  });

  window.addEventListener("beforeunload", () => {
    if (heartbeatTimer) {
      window.clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }

    postEvent("renderer-beforeunload", "Renderer encerrando", {
      phase: "shutdown",
      progress: 100,
    });
    flushQueue(true);
  });
}
