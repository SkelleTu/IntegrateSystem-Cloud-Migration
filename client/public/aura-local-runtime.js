/* Aura local runtime (Android/APK + app local) — Victor, 21/12/2026.
 *
 * O frontend vai EMBUTIDO no APK (Capacitor, origem https://localhost) e
 * toda chamada relativa /api é redirecionada para o backend LOCAL
 * configurável (neste aparelho ou na rede local — ex.: o PC Windows com a
 * Aura local rodando e conectada direto nos bancos). Render/Google Cloud
 * NÃO são requisito. Nenhum segredo de banco fica no APK.
 *
 * Na web comum (mesma origem do servidor) este script é no-op.
 * Configuração: primeira abertura no app pede o endereço do backend;
 * depois, toque 3x no canto superior esquerdo ou chame
 * window.AuraLocal.configure(). Também aceita ?auraApi=http://host:5010
 */
(function () {
  "use strict";
  var LS_BASE = "aura.apiBase";
  var LS_TOKEN = "aura.sessionToken";
  var DEFAULT_BASE = "http://127.0.0.1:5010";

  function isNative() {
    try {
      if (window.Capacitor && typeof window.Capacitor.isNativePlatform === "function") {
        return window.Capacitor.isNativePlatform();
      }
    } catch (e) {}
    // Capacitor Android serve o frontend embutido em https://localhost (sem porta).
    return location.protocol === "https:" && location.hostname === "localhost" && !location.port;
  }

  function normalizeBase(value) {
    var v = String(value || "").trim().replace(/\/+$/, "");
    if (!v) return "";
    if (!/^https?:\/\//i.test(v)) v = "http://" + v;
    try { return new URL(v).origin; } catch (e) { return ""; }
  }

  var params = new URLSearchParams(location.search);
  var fromQuery = normalizeBase(params.get("auraApi") || "");
  if (fromQuery) { try { localStorage.setItem(LS_BASE, fromQuery); } catch (e) {} }

  var native = isNative();
  var stored = "";
  try { stored = normalizeBase(localStorage.getItem(LS_BASE) || ""); } catch (e) {}
  // Só redireciona no app nativo (ou se um backend local foi configurado
  // explicitamente via ?auraApi=). Web same-origin continua intacta.
  var apiBase = native ? (stored || DEFAULT_BASE) : fromQuery;
  if (!apiBase) return;

  function token() {
    try { return localStorage.getItem(LS_TOKEN) || ""; } catch (e) { return ""; }
  }
  function saveToken(v) {
    try {
      if (v) localStorage.setItem(LS_TOKEN, v);
      else localStorage.removeItem(LS_TOKEN);
    } catch (e) {}
  }

  function rewrite(rawUrl) {
    try {
      var url = new URL(String(rawUrl), location.origin);
      var sameOrigin = url.origin === location.origin;
      var isApi = url.pathname === "/api" || url.pathname.indexOf("/api/") === 0;
      var isWs = url.pathname === "/ws" || url.pathname.indexOf("/ws/") === 0;
      if (sameOrigin && (isApi || isWs)) return apiBase + url.pathname + url.search;
    } catch (e) {}
    return null;
  }

  function decorate(headers) {
    var h = new Headers(headers || undefined);
    h.set("x-aura-client", "installed-app");
    h.set("x-aura-native", "1");
    var t = token();
    if (t && !h.has("Authorization")) h.set("Authorization", "Bearer " + t);
    return h;
  }

  // fetch
  var originalFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    try {
      var raw = typeof input === "string" ? input : (input instanceof URL ? input.href : input.url);
      var target = rewrite(raw);
      if (target) {
        var headers = decorate(init && init.headers ? init.headers
          : (typeof input === "object" && "headers" in input ? input.headers : undefined));
        var isLogout = /\/api\/auth\/logout(\?|$)/.test(target);
        // Correção 23/12/2026: wrappers externos (master-access) chamam
        // fetch(Request) sem init; sem preservar o Request, método/corpo
        // se perdiam e todo POST da tela virava GET vazio no backend
        // interno (login "credenciais inválidas", runtime/event 401).
        var forwarded;
        if (typeof Request !== "undefined" && input instanceof Request && !init) {
          forwarded = new Request(target, input);
          headers.forEach(function (v, k) { forwarded.headers.set(k, v); });
        } else {
          forwarded = new Request(target, Object.assign({}, init, { headers: headers, credentials: "include" }));
        }
        return originalFetch(forwarded)
          .then(function (res) {
            var issued = res.headers.get("x-aura-session");
            if (issued) saveToken(issued);
            if (isLogout && res.ok) saveToken("");
            return res;
          });
      }
    } catch (e) {}
    return originalFetch(input, init);
  };

  // XMLHttpRequest (uploads legados)
  var originalOpen = XMLHttpRequest.prototype.open;
  var originalSetHeader = XMLHttpRequest.prototype.setRequestHeader;
  XMLHttpRequest.prototype.open = function (method, url) {
    var target = rewrite(url);
    this.__auraLocal = Boolean(target);
    var args = Array.prototype.slice.call(arguments);
    if (target) args[1] = target;
    return originalOpen.apply(this, args);
  };
  var originalSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (body) {
    if (this.__auraLocal) {
      try {
        originalSetHeader.call(this, "x-aura-client", "installed-app");
        originalSetHeader.call(this, "x-aura-native", "1");
        var t = token();
        if (t) originalSetHeader.call(this, "Authorization", "Bearer " + t);
        this.withCredentials = true;
      } catch (e) {}
    }
    return originalSend.call(this, body);
  };

  // EventSource (SSE não manda header: token vai na query, o backend só
  // aceita esse caminho na rota de eventos — ver server/routes.ts).
  if (window.EventSource) {
    var OriginalEventSource = window.EventSource;
    window.EventSource = function (url, init) {
      var target = rewrite(url);
      if (target) {
        var t = token();
        if (t) target += (target.indexOf("?") >= 0 ? "&" : "?") + "aura_token=" + encodeURIComponent(t);
        return new OriginalEventSource(target, Object.assign({}, init, { withCredentials: true }));
      }
      return new OriginalEventSource(url, init);
    };
    window.EventSource.prototype = OriginalEventSource.prototype;
  }

  // WebSocket relativo -> backend local
  if (window.WebSocket) {
    var OriginalWebSocket = window.WebSocket;
    window.WebSocket = function (url, protocols) {
      var target = rewrite(url);
      if (target) target = target.replace(/^http/, "ws");
      return protocols ? new OriginalWebSocket(target || url, protocols)
                       : new OriginalWebSocket(target || url);
    };
    window.WebSocket.prototype = OriginalWebSocket.prototype;
    ["CONNECTING", "OPEN", "CLOSING", "CLOSED"].forEach(function (k) {
      window.WebSocket[k] = OriginalWebSocket[k];
    });
  }

  // Tela de configuração do backend local (primeira abertura / reconfigurar)
  function configure() {
    if (document.getElementById("aura-local-config")) return;
    var box = document.createElement("div");
    box.id = "aura-local-config";
    box.setAttribute("style",
      "position:fixed;inset:0;z-index:2147483647;background:rgba(5,7,10,.96);color:#e8f6ff;" +
      "display:flex;align-items:center;justify-content:center;font-family:system-ui,sans-serif;padding:24px");
    box.innerHTML =
      '<div style="max-width:420px;width:100%">' +
      '<h1 style="font-size:22px;margin:0 0 8px">Aura System — backend local</h1>' +
      '<p style="opacity:.85;line-height:1.5;margin:0 0 16px">O app roda no aparelho, sem nuvem. ' +
      'Informe o endereço do backend local da Aura (neste aparelho ou no computador da rede local, ' +
      'que conecta direto nos bancos).</p>' +
      '<label style="display:block;font-size:13px;opacity:.8;margin-bottom:6px">Endereço do backend</label>' +
      '<input id="aura-local-base" inputmode="url" autocomplete="off" ' +
      'style="width:100%;box-sizing:border-box;padding:12px;border-radius:10px;border:1px solid #2b4a5f;' +
      'background:#0b1220;color:#e8f6ff;font-size:16px" />' +
      '<p style="opacity:.7;font-size:13px;line-height:1.5">Ex.: http://192.168.0.10:5010 (PC da rede) ' +
      'ou http://127.0.0.1:5010 (backend neste aparelho).</p>' +
      '<button id="aura-local-save" style="width:100%;padding:14px;border:0;border-radius:10px;' +
      'background:#0ea5e9;color:#fff;font-size:16px;font-weight:600">Salvar e entrar</button>' +
      (stored ? '<button id="aura-local-cancel" style="width:100%;padding:12px;margin-top:10px;border:1px solid #2b4a5f;' +
        'border-radius:10px;background:transparent;color:#e8f6ff;font-size:15px">Cancelar</button>' : "") +
      "</div>";
    document.body.appendChild(box);
    var input = document.getElementById("aura-local-base");
    input.value = stored || DEFAULT_BASE;
    document.getElementById("aura-local-save").addEventListener("click", function () {
      var base = normalizeBase(input.value);
      if (!base) { input.focus(); return; }
      try { localStorage.setItem(LS_BASE, base); } catch (e) {}
      if (base !== apiBase) saveToken(""); // sessão é do backend antigo
      location.reload();
    });
    var cancel = document.getElementById("aura-local-cancel");
    if (cancel) cancel.addEventListener("click", function () { box.remove(); });
  }

  window.AuraLocal = {
    apiBase: apiBase,
    isNative: native,
    configure: configure,
    setApiBase: function (value) {
      var base = normalizeBase(value);
      if (!base) return false;
      try { localStorage.setItem(LS_BASE, base); } catch (e) {}
      saveToken("");
      location.reload();
      return true;
    },
  };

  // 3 toques no canto superior esquerdo reabrem a configuração.
  var taps = [];
  document.addEventListener("pointerdown", function (ev) {
    if (ev.clientX > 64 || ev.clientY > 64) { taps = []; return; }
    var now = Date.now();
    taps = taps.filter(function (t) { return now - t < 1200; });
    taps.push(now);
    if (taps.length >= 3) { taps = []; configure(); }
  }, true);

  if (native && !stored) {
    // Backend embutido neste aparelho e o padrao: primeira abertura NAO
    // pede endereco (instalacao sem senha/configuracao manual). A tela
    // de configurar continua nos 3 toques no canto superior esquerdo.
    try { localStorage.setItem(LS_BASE, DEFAULT_BASE); } catch (e) {}
  }
})();
