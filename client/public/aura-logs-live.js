/* Aura Logs ao vivo (Victor 23/12/2026): painel 100% do sistema em tempo
 * real — rotas, console, códigos/stacks, erros e furos — ABERTO na
 * landing/login com o app aberto, escancarado para modificar/corrigir.
 * Fora da landing/login vira selo com contagem de erros (clique abre).
 * Fonte: SSE /api/logs/stream (loopback no aparelho / admin na nuvem) +
 * captura local do cliente (console, window.onerror, fetch). */
(function () {
  if (window.__AURA_LOGS_LIVE__) return;
  window.__AURA_LOGS_LIVE__ = true;
  var MAX = 800, lines = [], errors = 0, lastError = "", filter = "all", paused = false, open = false;
  var LANDING = ["/", "/login", "/register", "/quem-somos", "/solucoes", "/casos-de-sucesso", "/blog", "/contato", "/privacy", "/terms"];
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); }
  function now() { return new Date().toTimeString().slice(0, 8); }

  var root = document.createElement("div");
  root.id = "aura-logs-live";
  root.style.cssText = "position:fixed;right:10px;bottom:42px;z-index:2147483000;font-family:ui-monospace,Menlo,Consolas,monospace";
  root.innerHTML =
    '<button id="all-badge" style="display:none;background:#0d1521;color:#e8f6ff;border:1px solid #2b4a5f;border-radius:999px;padding:7px 12px;font-size:11px;cursor:pointer">LOGS <span id="all-badge-err" style="color:#f87171;font-weight:700"></span></button>' +
    '<div id="all-panel" style="display:none;width:min(680px,94vw);height:min(52vh,520px);background:rgba(5,10,18,.97);border:1px solid #155e75;border-radius:12px;box-shadow:0 18px 50px rgba(0,0,0,.6);flex-direction:column;overflow:hidden">' +
    '<div style="display:flex;gap:6px;align-items:center;padding:8px 10px;border-bottom:1px solid #12303f;color:#a5f3fc;font-size:11px;font-weight:700;letter-spacing:.08em">' +
    '<span>LOGS 100% TEMPO REAL</span><span id="all-conn" style="color:#facc15">conectando…</span>' +
    '<span style="flex:1"></span>' +
    '<button data-f="all" class="all-btn">Tudo</button><button data-f="error" class="all-btn">Erros</button><button data-f="http-route" class="all-btn">Rotas</button>' +
    '<button id="all-pause" class="all-btn">Pausar</button><button id="all-copy" class="all-btn">Copiar</button><button id="all-close" class="all-btn">Fechar</button></div>' +
    '<div id="all-alert" style="display:none;background:#7f1d1d;color:#fecaca;padding:7px 10px;font-size:11px;font-weight:700"></div>' +
    '<div id="all-body" style="flex:1;overflow:auto;padding:8px 10px;font-size:11px;line-height:1.5;color:#cbd5e1;white-space:pre-wrap;word-break:break-word"></div></div>' +
    '<style>.all-btn{background:#0d1521;color:#bae6fd;border:1px solid #2b4a5f;border-radius:7px;padding:4px 8px;font-size:10px;cursor:pointer}</style>';
  function mount() { if (!document.body) return setTimeout(mount, 50); document.body.appendChild(root); wire(); applyRoute(); }
  var badge, panel, body, alertBox, conn, badgeErr;
  function wire() {
    badge = root.querySelector("#all-badge"); panel = root.querySelector("#all-panel");
    body = root.querySelector("#all-body"); alertBox = root.querySelector("#all-alert");
    conn = root.querySelector("#all-conn"); badgeErr = root.querySelector("#all-badge-err");
    badge.onclick = function () { setOpen(true); };
    root.querySelector("#all-close").onclick = function () { setOpen(false); };
    root.querySelector("#all-pause").onclick = function (e) { paused = !paused; e.target.textContent = paused ? "Retomar" : "Pausar"; };
    root.querySelector("#all-copy").onclick = function () {
      var txt = lines.map(function (l) { return l.text; }).join("\n");
      if (navigator.clipboard) navigator.clipboard.writeText(txt);
    };
    root.querySelectorAll("[data-f]").forEach(function (b) { b.onclick = function () { filter = b.getAttribute("data-f"); render(); }; });
  }
  function setOpen(v) {
    open = v;
    if (panel) panel.style.display = v ? "flex" : "none";
    if (badge) badge.style.display = v ? "none" : "block";
    if (v) render();
  }
  function applyRoute() {
    var p = location.pathname;
    setOpen(LANDING.indexOf(p) >= 0 || p.indexOf("/login") === 0);
  }
  var lastPath = location.pathname;
  setInterval(function () { if (location.pathname !== lastPath) { lastPath = location.pathname; applyRoute(); } }, 500);

  function render() {
    if (!body || !open) return;
    var show = lines.filter(function (l) { return filter === "all" || (filter === "error" ? l.level === "error" : l.event === filter); });
    body.innerHTML = show.slice(-300).map(function (l) {
      var color = l.level === "error" ? "#f87171" : l.level === "warn" ? "#facc15" : "#94a3b8";
      return '<div><span style="color:#475569">' + esc(l.time) + '</span> <span style="color:' + color + ';font-weight:700">' + esc(l.level.toUpperCase()) + '</span> <span style="color:#67e8f9">' + esc(l.event) + '</span> ' + esc(l.message) + (l.detail ? '\n<span style="color:#64748b">' + esc(l.detail) + "</span>" : "") + "</div>";
    }).join("");
    body.scrollTop = body.scrollHeight;
  }
  function push(level, event, message, detail) {
    var line = { time: now(), level: level, event: event, message: String(message || "").slice(0, 600), detail: detail ? String(detail).slice(0, 1200) : "" };
    line.text = line.time + " " + level.toUpperCase() + " " + event + " " + line.message + (line.detail ? "\n" + line.detail : "");
    lines.push(line); if (lines.length > MAX) lines.splice(0, lines.length - MAX);
    if (level === "error") {
      errors++; lastError = line.message;
      if (alertBox) { alertBox.style.display = "block"; alertBox.textContent = "ERRO ACUSADO (" + errors + "): " + lastError; }
      if (badgeErr) badgeErr.textContent = "● " + errors + " erro(s)";
      if (LANDING.indexOf(location.pathname) >= 0) setOpen(true);
    }
    if (!paused) render();
  }

  /* Captura local do cliente: console, erros JS, promessas, fetch/rotas. */
  ["error", "warn", "log", "info"].forEach(function (lv) {
    var orig = console[lv].bind(console);
    console[lv] = function () {
      orig.apply(null, arguments);
      try { push(lv === "log" || lv === "info" ? "info" : lv, "client-console", Array.prototype.map.call(arguments, function (a) { return a instanceof Error ? a.message : String(a); }).join(" ")); } catch (e) {}
    };
  });
  window.addEventListener("error", function (e) { push("error", "client-error", e.message || "erro JS", e.error && e.error.stack); });
  window.addEventListener("unhandledrejection", function (e) { push("error", "client-rejection", (e.reason && e.reason.message) || String(e.reason), e.reason && e.reason.stack); });
  var origFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    var url = typeof input === "string" ? input : (input && input.url) || "";
    var method = (init && init.method) || (input && input.method) || "GET";
    var t0 = Date.now();
    return origFetch(input, init).then(function (res) {
      if (url.indexOf("/api/logs") < 0 && url.indexOf("/api/runtime/event") < 0) {
        push(res.status >= 500 ? "error" : res.status >= 400 ? "warn" : "info", "client-route",
          method + " " + url.replace(location.origin, "") + " " + res.status + " " + (Date.now() - t0) + "ms");
      }
      return res;
    }, function (err) {
      push("error", "client-route-failed", method + " " + url + " " + (err && err.message));
      throw err;
    });
  };

  /* Servidor: SSE com reconexão; 401 = sem permissão (nuvem sem admin). */
  function connect() {
    var es;
    var native = location.protocol === "https:" && location.hostname === "localhost" && !location.port;
    var internalBase = native ? "http://127.0.0.1:5010" : location.origin;
    try { es = new EventSource(internalBase + "/api/logs/stream"); } catch (e) { return setTimeout(connect, 5000); }
    es.onopen = function () { if (conn) { conn.textContent = "ao vivo"; conn.style.color = "#4ade80"; } };
    es.onmessage = function (ev) {
      try {
        var r = JSON.parse(ev.data);
        var d = r.data || {};
        var detail = d.stack || (d.path ? d.method + " " + d.path + " -> " + d.statusCode + " " + d.durationMs + "ms" : "");
        push(r.level || "info", r.event, r.message, detail);
      } catch (e) {}
    };
    es.onerror = function () {
      if (conn) { conn.textContent = "reconectando…"; conn.style.color = "#facc15"; }
      es.close(); setTimeout(connect, 4000);
    };
  }
  mount();
  connect();
  push("info", "logs-live", "Painel de logs aberto em " + location.pathname);
})();
