package com.aurasystem.app;

import android.app.Activity;
import android.app.DownloadManager;
import android.content.Context;
import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.net.Uri;
import android.os.Bundle;
import android.os.Environment;
import android.system.Os;
import android.util.Log;
import android.view.ViewGroup;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import java.io.BufferedReader;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.FileReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.HashMap;
import java.util.Map;
import org.json.JSONObject;

// Aura System Android — app local independente (Victor, 21-25/12/2026).
// REGRESSAO v1.1.32 (25/12 22:34, tela branca no Lenovo): o MainActivity
// real foi sobrescrito pelo stub do repo (so loadUrl file:// sem backend
// e sem interceptacao). Os assets usam caminhos absolutos (/assets/...),
// que em file:// apontam para a raiz do filesystem e nao carregam:
// WebView branca, sem barra, backend nunca sobe. Correcao v1.1.33:
// restaurar o comportamento provado da v1.1.30 — backend Node embutido
// em 127.0.0.1:5010 + front de https://localhost/ via interceptacao.
// Barra REAL de abertura no front (BootSplash/boot-progress), splash
// nativo so fundo escuro. Sem senha na instalacao: sem env/cache o
// backend sobe em bootstrap vazio, front entra na conta local e o login
// real dispara /api/local/activate (Drive/Neon/Turso). Nenhum segredo
// no APK: aura-env.properties fica so no aparelho (pareamento).
public class MainActivity extends Activity {
    private WebView webView;
    private native int startNode(String script);
    private static boolean backendStarted = false;
    private static final int AURA_BG = Color.parseColor("#05070A");
    private final StringBuilder nativeLog = new StringBuilder();
    private void nlog(String msg) {
        Log.i("AuraNode", msg);
        synchronized (nativeLog) {
            nativeLog.append(new java.util.Date()).append(" ").append(msg).append("\n");
            if (nativeLog.length() > 20000) nativeLog.delete(0, nativeLog.length() - 20000);
        }
    }

    private void startEmbeddedBackend() {
        if (backendStarted) return;
        backendStarted = true;
        new Thread(() -> {
            try {
                File dir = new File(getFilesDir(), "backend");
                dir.mkdirs();
                for (String name : new String[]{"aura-backend.mjs", "sql-wasm.wasm"}) {
                    File out = new File(dir, name);
                    try (InputStream in = getAssets().open("backend/" + name);
                         FileOutputStream fos = new FileOutputStream(out)) {
                        byte[] buf = new byte[65536]; int n;
                        while ((n = in.read(buf)) > 0) fos.write(buf, 0, n);
                    }
                }
                File internal = new File(getFilesDir(), "aura-env.properties");
                File external = getExternalFilesDir(null) == null ? null
                        : new File(getExternalFilesDir(null), "aura-env.properties");
                if (!internal.exists() && external != null && external.exists()) {
                    try (InputStream in = new FileInputStream(external);
                         FileOutputStream fos = new FileOutputStream(internal)) {
                        byte[] buf = new byte[65536]; int n;
                        while ((n = in.read(buf)) > 0) fos.write(buf, 0, n);
                    }
                    if (external.delete()) Log.i("AuraNode", "env movido p/ interno, externo apagado");
                    else Log.w("AuraNode", "env externo nao apagado apos mover");
                }
                if (internal.exists()) {
                    try (BufferedReader r = new BufferedReader(new FileReader(internal))) {
                        String line;
                        while ((line = r.readLine()) != null) {
                            int i = line.indexOf('=');
                            if (i > 0 && !line.startsWith("#")) {
                                String k = line.substring(0, i).trim();
                                String v = line.substring(i + 1).trim();
                                if (v.length() >= 2 && v.startsWith("\"") && v.endsWith("\""))
                                    v = v.substring(1, v.length() - 1);
                                Os.setenv(k, v, true);
                            }
                        }
                    }
                    nlog("env carregado de aura-env.properties");
                }
                Os.setenv("AURA_LOCAL_MODE", "1", true);
                Os.setenv("AURA_LOCAL_BOOTSTRAP_EMPTY", "1", true);
                Os.setenv("PORT", "5010", true);
                Os.setenv("AURA_CACHE_PATH",
                        new File(getFilesDir(), "aura-local-cache.db").getAbsolutePath(), true);
                Os.setenv("HOME", getFilesDir().getAbsolutePath(), true);
                File runtime = new File(getFilesDir(), "runtime");
                File uploads = new File(getFilesDir(), "private_registration_uploads");
                File backups = new File(getFilesDir(), "backups");
                File tmp = new File(getFilesDir(), "tmp");
                for (File d : new File[]{runtime, uploads, backups, tmp,
                        new File(getFilesDir(), "attached_assets/uploads"),
                        new File(getFilesDir(), "attached_assets/backups"),
                        new File(getFilesDir(), "logs")}) {
                    if (!d.exists() && !d.mkdirs()) Log.w("AuraNode", "nao criou dir " + d.getName());
                }
                Os.setenv("AURA_RUNTIME_DIR", runtime.getAbsolutePath(), true);
                Os.setenv("AURA_PRIVATE_UPLOAD_DIR", uploads.getAbsolutePath(), true);
                Os.setenv("AURA_GOOGLE_DRIVE_BACKUP_DIR", backups.getAbsolutePath(), true);
                Os.setenv("TMPDIR", tmp.getAbsolutePath(), true);
                for (String k : new String[]{"VERCEL", "VERCEL_ENV", "K_SERVICE", "K_REVISION"}) {
                    try { Os.unsetenv(k); } catch (Throwable ignored) {}
                }
                nlog("Pastas e dependencias locais prontas.");
                nlog("Subindo o motor interno e conectando aos bancos (Drive principal)...");
                System.loadLibrary("c++_shared");
                System.loadLibrary("auranode");
                nlog("startNode chamando Node embutido");
                int code = startNode(new File(dir, "aura-backend.mjs").getAbsolutePath());
                nlog("backend encerrou code=" + code);
                backendStarted = false;
            } catch (Throwable e) {
                nlog("falha backend embutido: " + e);
                Log.e("AuraNode", "falha backend embutido", e);
                backendStarted = false;
            }
        }, "aura-backend").start();
    }

    private static String mime(String path) {
        if (path.endsWith(".html")) return "text/html";
        if (path.endsWith(".js") || path.endsWith(".mjs")) return "application/javascript";
        if (path.endsWith(".css")) return "text/css";
        if (path.endsWith(".json")) return "application/json";
        if (path.endsWith(".png")) return "image/png";
        if (path.endsWith(".jpg") || path.endsWith(".jpeg")) return "image/jpeg";
        if (path.endsWith(".webp")) return "image/webp";
        if (path.endsWith(".svg")) return "image/svg+xml";
        if (path.endsWith(".ico")) return "image/x-icon";
        if (path.endsWith(".woff2")) return "font/woff2";
        if (path.endsWith(".woff")) return "font/woff";
        if (path.endsWith(".ttf")) return "font/ttf";
        if (path.endsWith(".wasm")) return "application/wasm";
        return "application/octet-stream";
    }

    private WebResourceResponse asset(String path) {
        try {
            InputStream in = getAssets().open("public" + path);
            Map<String, String> headers = new HashMap<>();
            headers.put("Access-Control-Allow-Origin", "*");
            headers.put("Cache-Control", "no-store");
            return new WebResourceResponse(mime(path), "utf-8", 200, "OK", headers, in);
        } catch (IOException e) {
            return null;
        }
    }

    private void checkAutoUpdate() {
        new Thread(() -> {
            try {
                HttpURLConnection conn = (HttpURLConnection) new URL(
                        "https://integratesystem-cloud-migration.onrender.com/api/bootstrap/version")
                        .openConnection();
                conn.setConnectTimeout(15000);
                conn.setReadTimeout(60000);
                conn.setRequestProperty("x-aura-client", "installed-app");
                if (conn.getResponseCode() != 200) return;
                StringBuilder sb = new StringBuilder();
                try (BufferedReader r = new BufferedReader(
                        new InputStreamReader(conn.getInputStream(), "UTF-8"))) {
                    String line;
                    while ((line = r.readLine()) != null) sb.append(line);
                }
                JSONObject android = new JSONObject(sb.toString()).optJSONObject("android");
                if (android == null) return;
                int latest = android.optInt("versionCode", 0);
                int current = getPackageManager().getPackageInfo(getPackageName(), 0).versionCode;
                String apkUrl = android.optString("apkUrl", "");
                if (latest > current && !apkUrl.isEmpty()) {
                    Log.i("AuraNode", "atualizacao " + latest + " baixando sozinha");
                    DownloadManager dm = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
                    DownloadManager.Request req = new DownloadManager.Request(Uri.parse(apkUrl));
                    req.setTitle("Atualizacao Aura System");
                    req.setDestinationInExternalFilesDir(this,
                            Environment.DIRECTORY_DOWNLOADS, "AuraSystem-update.apk");
                    req.setNotificationVisibility(
                            DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
                    dm.enqueue(req);
                }
            } catch (Throwable e) {
                Log.w("AuraNode", "auto-update nao conferido: " + e.getMessage());
            }
        }, "aura-auto-update").start();
    }

    private void startApp() {
        startEmbeddedBackend();
        webView = new WebView(this);
        webView.setBackgroundColor(AURA_BG);
        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(true);
        s.setAllowContentAccess(true);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        s.setTextZoom(100);
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if ("localhost".equals(uri.getHost())) {
                    String path = uri.getPath();
                    if ("/__aura_native_log".equals(path)) {
                        String body;
                        synchronized (nativeLog) { body = nativeLog.toString(); }
                        return new WebResourceResponse("text/plain", "utf-8", 200, "OK", null,
                                new ByteArrayInputStream(body.getBytes(java.nio.charset.StandardCharsets.UTF_8)));
                    }
                    if (path == null || path.equals("/")) path = "/index.html";
                    WebResourceResponse r = asset(path);
                    if (r != null) return r;
                    if (!path.contains(".")) return asset("/index.html");
                    return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found", null,
                            new ByteArrayInputStream(new byte[0]));
                }
                return super.shouldInterceptRequest(view, request);
            }
        });
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(AURA_BG);
        int statusBar = 0;
        int resId = getResources().getIdentifier("status_bar_height", "dimen", "android");
        if (resId > 0) statusBar = getResources().getDimensionPixelSize(resId);
        root.setPadding(0, statusBar, 0, 0);
        root.addView(webView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(root);
        webView.loadUrl("https://localhost/");
        checkAutoUpdate();
    }

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        // Sem barra branca nativa no topo (action bar do tema splash
        // aparecia com titulo branco sobre branco e logo achatada).
        try { if (getActionBar() != null) getActionBar().hide(); } catch (Throwable ignored) {}
        getWindow().setBackgroundDrawable(new ColorDrawable(AURA_BG));
        startApp();
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) webView.goBack();
        else super.onBackPressed();
    }
}
