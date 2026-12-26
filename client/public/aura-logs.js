/* Aura Logs (Victor, 22/12/2026): captura global JS/WebView/native,
 * fila offline no aparelho, envio ao backend nosso (/api/app-logs) quando
 * houver conexao, tela de logs no app. Sem senha/segredo: tudo sanitizado
 * antes de gravar/enviar. Muse le via GET /api/app-logs (admin/MCP) e
 * pelo arquivo logs/app-logs.jsonl do backend local. */
(function () {
  "use strict";
  if (window.AuraLogs) return;
  var APP_VERSION = "1.1.34";
  var LS_QUEUE = "aura.logs.queue", LS_DEVICE = "aura.logs.deviceId", LS_BASE = "aura.apiBase";
  var MAX_QUEUE = 300, flushing = false, failures = 0;

  function deviceId() {
    try {
      var id = localStorage.getItem(LS_DEVICE);
      if (!id) {
        id = "dev-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
        localStorage.setItem(LS_DEVICE, id);
      }
      return id;
    } catch (e) { return "dev-unknown"; }
  }
  function sanitize(value) {
    var s = String(value == null ? "" : value);
    s = s.replace(/(password|senha|token|authorization|secret|api[_-]?key|cookie)\s*[:=]\s*[^\s,;\"']+/gi, "$1=[redigido]");
    s = s.replace(/Bearer\s+[A-Za-z0-9._\-]+/g, "Bearer [redigido]");
    return s.slice(0, 4000);
  }
  function queue() {
    try { return JSON.parse(localStorage.getItem(LS_QUEUE) || "[]"); } catch (e) { return []; }
  }
  function saveQueue(q) {
    try { localStorage.setItem(LS_QUEUE, JSON.stringify(q.slice(-MAX_QUEUE))); } catch (e) {}
    updateBadge();
  }
  function apiBase() {
    try {
      var stored = (localStorage.getItem(LS_BASE) || "").replace(/\/+$/, "");
      if (stored) return stored;
    } catch (e) {}
    var native = location.protocol === "https:" && location.hostname === "localhost" && !location.port;
    return native ? "http://127.0.0.1:5010" : location.origin;
  }
  function log(level, event, message, data) {
    var entry = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
      ts: new Date().toISOString(), level: level || "info",
      event: sanitize(event || "log").slice(0, 120),
      message: sanitize(message || ""),
      stack: data && data.stack ? sanitize(data.stack) : undefined,
      url: sanitize(location.pathname + location.search).slice(0, 300),
      deviceId: deviceId(), appVersion: APP_VERSION,
      ua: sanitize(navigator.userAgent).slice(0, 200),
    };
    var q = queue(); q.push(entry); saveQueue(q);
    if (level === "error") scheduleFlush(300);
    return entry;
  }
  var timer = null;
  function scheduleFlush(delay) {
    if (timer) return;
    timer = setTimeout(function () { timer = null; flush(); }, delay || 2000);
  }
  function flush() {
    if (flushing) return Promise.resolve(false);
    var q = queue();
    if (!q.length) return Promise.resolve(true);
    flushing = true;
    var batch = q.slice(0, 50);
    var headers = { "Content-Type": "application/json", "x-aura-client": "installed-app", "x-aura-native": "1" };
    try {
      var t = localStorage.getItem("aura.sessionToken") || "";
      if (t) headers.Authorization = "Bearer " + t;
    } catch (e) {}
    return fetch(apiBase() + "/api/app-logs", {
      method: "POST", headers: headers, credentials: "include",
      body: JSON.stringify({ deviceId: deviceId(), appVersion: APP_VERSION, events: batch }),
    }).then(function (res) {
      flushing = false;
      if (!res.ok) throw new Error("app-logs " + res.status);
      failures = 0;
      var sent = {};
      batch.forEach(function (e) { sent[e.id] = 1; });
      saveQueue(queue().filter(function (e) { return !sent[e.id]; }));
      if (queue().length) scheduleFlush(500);
      return true;
    }).catch(function () {
      flushing = false; failures++;
      scheduleFlush(Math.min(60000, 5000 * failures));
      return false;
    });
  }

  // Captura global
  window.addEventListener("error", function (ev) {
    if (ev.target && ev.target !== window && (ev.target.src || ev.target.href)) {
      log("error", "resource-error", "Falha ao carregar: " + (ev.target.src || ev.target.href));
    } else {
      log("error", "window-error", ev.message || "Erro JS",
        { stack: ev.error && ev.error.stack || (ev.filename + ":" + ev.lineno + ":" + ev.colno) });
    }
  }, true);
  window.addEventListener("unhandledrejection", function (ev) {
    var r = ev.reason || {};
    log("error", "unhandled-rejection", r.message || String(r), { stack: r.stack });
  });
  ["error", "warn"].forEach(function (level) {
    var original = console[level].bind(console);
    console[level] = function () {
      try {
        log(level === "error" ? "error" : "warn", "console-" + level,
          Array.prototype.map.call(arguments, function (a) {
            return a instanceof Error ? a.message : (typeof a === "object" ? JSON.stringify(a) : String(a));
          }).join(" "),
          { stack: arguments[0] instanceof Error ? arguments[0].stack : undefined });
      } catch (e) {}
      return original.apply(null, arguments);
    };
  });
  // Falhas de API (sem recursao no proprio endpoint de logs)
  var originalFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    var raw = typeof input === "string" ? input : (input && input.url) || "";
    if (String(raw).indexOf("/api/app-logs") >= 0) return originalFetch(input, init);
    return originalFetch(input, init).then(function (res) {
      if (!res.ok && String(raw).indexOf("/api/") >= 0) {
        log("warn", "api-http", res.status + " " + sanitize(raw).slice(0, 300));
      }
      return res;
    }, function (err) {
      if (String(raw).indexOf("/api/") >= 0) {
        log("error", "api-network", sanitize(raw).slice(0, 300) + " — " + (err && err.message || err));
      }
      throw err;
    });
  };
  window.addEventListener("online", function () { log("info", "online", "Conexao voltou"); flush(); });
  document.addEventListener("visibilitychange", function () { if (!document.hidden) flush(); });
  setInterval(flush, 20000);

  // Logs nativos (crash/console do WebView) gravados pelo MainActivity
  function drainNative() {
    try {
      if (window.AuraNative && window.AuraNative.getPendingNativeLogs) {
        var raw = window.AuraNative.getPendingNativeLogs();
        if (raw) {
          JSON.parse(raw).forEach(function (n) {
            log(n.level || "error", n.event || "native", n.message || "", { stack: n.stack });
          });
          if (window.AuraNative.clearNativeLogs) window.AuraNative.clearNativeLogs();
        }
      }
    } catch (e) {}
  }

  // Tela de logs + botao flutuante
  var badge = null;
  function updateBadge() {
    if (badge) badge.textContent = "Logs" + (queue().length ? " (" + queue().length + ")" : "");
  }
  function show() {
    if (document.getElementById("aura-logs-screen")) return;
    var q = queue().slice().reverse();
    var box = document.createElement("div");
    box.id = "aura-logs-screen";
    box.setAttribute("style", "position:fixed;inset:0;z-index:2147483646;background:#05070a;color:#e8f6ff;" +
      "font-family:system-ui,sans-serif;padding:16px;overflow:auto");
    var rows = q.map(function (e) {
      var color = e.level === "error" ? "#f87171" : e.level === "warn" ? "#fbbf24" : "#7dd3fc";
      return '<div style="border:1px solid #1e3a4f;border-radius:10px;padding:10px;margin:8px 0;background:#0d1521">' +
        '<div style="color:' + color + ';font-weight:700;font-size:13px">' + e.level.toUpperCase() + " · " +
        escapeHtml(e.event) + '</div><div style="font-size:12px;opacity:.7">' + e.ts + " · v" + e.appVersion + "</div>" +
        '<div style="font-size:14px;margin-top:4px;word-break:break-word">' + escapeHtml(e.message) + "</div>" +
        (e.stack ? '<pre style="font-size:11px;opacity:.75;white-space:pre-wrap;word-break:break-word">' +
          escapeHtml(e.stack.slice(0, 1200)) + "</pre>" : "") + "</div>";
    }).join("") || '<p style="opacity:.8">Nenhum log pendente. Erros novos aparecem aqui e sao enviados ao Muse quando houver conexao.</p>';
    box.innerHTML = '<h1 style="font-size:20px;margin:0 0 4px">Aura System — Logs</h1>' +
      '<p style="opacity:.8;font-size:13px;margin:0 0 12px">Aparelho ' + deviceId() + " · versao " + APP_VERSION +
      " · pendentes " + q.length + " · destino " + escapeHtml(apiBase()) + "/api/app-logs</p>" +
      '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
      '<button id="aura-logs-send" style="flex:1;padding:12px;border:0;border-radius:10px;background:#0ea5e9;color:#fff;font-weight:600">Enviar agora</button>' +
      '<button id="aura-logs-copy" style="flex:1;padding:12px;border:1px solid #2b4a5f;border-radius:10px;background:#0d1521;color:#e8f6ff">Copiar</button>' +
      '<button id="aura-logs-clear" style="flex:1;padding:12px;border:1px solid #2b4a5f;border-radius:10px;background:#0d1521;color:#e8f6ff">Limpar</button>' +
      '<button id="aura-logs-close" style="flex:1;padding:12px;border:1px solid #2b4a5f;border-radius:10px;background:#0d1521;color:#e8f6ff">Fechar</button></div>' +
      '<h2 style="font-size:16px;margin:16px 0 4px">Sistema 100% — backend, rotas, erros (tempo real)</h2>' +
      '<p id="aura-sys-status" style="opacity:.8;font-size:13px;margin:0 0 8px">Carregando logs do backend...</p>' +
      '<div id="aura-sys-logs"></div>' +
      '<h2 style="font-size:16px;margin:16px 0 4px">Frontend / aparelho</h2>' + rows;
    document.body.appendChild(box);
    var sysTimer = null;
    function loadSystem() {
      var st = document.getElementById("aura-sys-status");
      var el = document.getElementById("aura-sys-logs");
      if (!st || !el) { if (sysTimer) clearInterval(sysTimer); return; }
      originalFetch(internalBase() + "/api/runtime/observability?limit=150", { credentials: "include" })
        .then(function (r) { return r.json(); })
        .then(function (d) {
          var evs = (d && (d.events || d.items || d.logs)) || [];
          var errs = evs.filter(function (e) {
            return /error|erro|fail|falha|401|403|404|500|503/i.test(JSON.stringify(e).slice(0, 500));
          }).length;
          st.innerHTML = errs
            ? '<b style="color:#f87171">ERRO ACUSADO: ' + errs + ' evento(s) de erro/falha no backend</b> · ' + evs.length + ' eventos · atualiza a cada 3s'
            : '<b style="color:#34d399">Sem erro acusado</b> · ' + evs.length + ' eventos do backend · atualiza a cada 3s';
          el.innerHTML = evs.slice().reverse().map(function (e) {
            var txt = sanitize(typeof e === "string" ? e : JSON.stringify(e));
            var bad = /error|erro|fail|falha/i.test(txt.slice(0, 500));
            return '<div style="border:1px solid ' + (bad ? "#7f1d1d" : "#1e3a4f") + ';border-radius:10px;padding:8px;margin:6px 0;background:#0d1521;font-size:12px;word-break:break-word">' +
              escapeHtml(txt.slice(0, 900)) + "</div>";
          }).join("") || '<p style="opacity:.8">Backend sem eventos ainda.</p>';
        })
        .catch(function (err) {
          st.innerHTML = '<b style="color:#f87171">ERRO ACUSADO: backend de logs nao respondeu</b> — ' + escapeHtml(err && err.message || err);
        });
    }
    loadSystem();
    sysTimer = setInterval(loadSystem, 3000);
    document.getElementById("aura-logs-close").onclick = function () { if (sysTimer) clearInterval(sysTimer); box.remove(); };
    document.getElementById("aura-logs-clear").onclick = function () { saveQueue([]); box.remove(); show(); };
    document.getElementById("aura-logs-copy").onclick = function () {
      try { navigator.clipboard.writeText(JSON.stringify(queue(), null, 2)); } catch (e) {}
    };
    document.getElementById("aura-logs-send").onclick = function () {
      flush().then(function () { box.remove(); show(); });
    };
  }
  function escapeHtml(s) {
    return String(s || "").replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function mountButton() {
    if (badge || !document.body) return;
    badge = document.createElement("button");
    badge.setAttribute("style", "position:fixed;right:10px;bottom:10px;z-index:2147483645;padding:8px 12px;" +
      "border:1px solid #2b4a5f;border-radius:999px;background:#0d1521;color:#7dd3fc;font-size:12px;opacity:.92");
    badge.onclick = show;
    document.body.appendChild(badge);
    updateBadge();
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mountButton);
  else mountButton();

  window.AuraLogs = { log: log, flush: flush, show: show, queue: queue, deviceId: deviceId, version: APP_VERSION };
  drainNative();
  setTimeout(drainNative, 1500);
  log("info", "app-start", "Aura abriu (logs ativos)");
  scheduleFlush(1500);
})();
