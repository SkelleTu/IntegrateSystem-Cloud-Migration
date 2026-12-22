#!/usr/bin/env node
// Build do APK Android local da Aura (Victor, 21/12/2026).
// Frontend embutido (dist/public via Capacitor), API no backend local
// configurável — sem Render/Google Cloud como requisito, sem segredos no APK.
//
// Uso:
//   node scripts/build-android.mjs            # frontend + cap sync (prova embutido)
//   node scripts/build-android.mjs --apk      # + assembleDebug (exige JDK 21 + Android SDK)
// Requisitos do --apk: JAVA_HOME (JDK 21) e ANDROID_HOME/ANDROID_SDK_ROOT
// apontando para o SDK (platforms;android-35, build-tools;35.0.0).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const wantApk = process.argv.includes("--apk");
const run = (cmd, args, opts = {}) => {
  console.log(`\n$ ${cmd} ${args.join(" ")}`);
  execFileSync(cmd, args, { cwd: root, stdio: "inherit", shell: process.platform === "win32", ...opts });
};

// 1) Frontend (só o cliente; não apaga o dist do servidor/Windows)
run("npx", ["vite", "build"]);
if (!existsSync(path.join(root, "dist/public/index.html"))) {
  throw new Error("dist/public/index.html não gerado pelo vite build");
}
if (!existsSync(path.join(root, "dist/public/aura-local-runtime.js"))) {
  throw new Error("aura-local-runtime.js fora do dist/public — shim de backend local ausente");
}

// 2) Projeto Android (cria na primeira vez) + sync do frontend embutido
if (!existsSync(path.join(root, "android"))) run("npx", ["cap", "add", "android"]);
run("npx", ["cap", "sync", "android"]);

// 3) CSP do pacote embutido: a web mantém connect-src restrito; no APK a
//    API é o backend local da rede (http/ws), então libera http:/ws: só na
//    cópia dentro do android/. Nenhuma origem de nuvem vira requisito.
const embeddedIndex = path.join(root, "android/app/src/main/assets/public/index.html");
let html = readFileSync(embeddedIndex, "utf8");
html = html.replace(
  /connect-src 'self' http:\/\/localhost:5010 ws:\/\/localhost:5010 https: wss:;/,
  "connect-src 'self' http: https: ws: wss:;",
);
// Sem dependencia de nuvem no pacote: fora o frame-src do Render.
html = html.replace(/frame-src 'self' https:\/\/[^;]*;/, "frame-src 'self' https:;");
writeFileSync(embeddedIndex, html);

// Poda da cópia embutida: instaladores Windows (downloads/*.exe,
// attached_assets/dist_windows) não vão no APK — download continua pelo
// backend local (/api/download/app). Frontend real fica ~6 MB.
for (const junk of ["downloads", "attached_assets"]) {
  rmSync(path.join(root, "android/app/src/main/assets/public", junk), { recursive: true, force: true });
}
console.log("[android] frontend embutido em android/app/src/main/assets/public (CSP local aplicada)");

if (!wantApk) {
  console.log("\n[android] sync pronto. Para o APK debug: node scripts/build-android.mjs --apk");
  process.exit(0);
}

// 4) APK debug
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
if (!sdk || !existsSync(sdk)) {
  console.error("\n[android] BLOQUEIO: ANDROID_HOME/ANDROID_SDK_ROOT não aponta para um Android SDK.");
  console.error("Instale JDK 21 + cmdline-tools e: sdkmanager \"platforms;android-35\" \"build-tools;35.0.0\" \"platform-tools\"");
  process.exit(2);
}
writeFileSync(path.join(root, "android/local.properties"), `sdk.dir=${sdk.replace(/\\/g, "/")}\n`);
// Java/Gradle nao leem https_proxy do ambiente (rede com proxy de saida):
// traduz para system properties so no processo filho, sem imprimir nada.
const gradleEnv = { ...process.env };
try {
  const proxy = new URL(process.env.https_proxy || process.env.HTTPS_PROXY || "");
  if (proxy.hostname) {
    const props = [
      `-Dhttp.proxyHost=${proxy.hostname}`, `-Dhttp.proxyPort=${proxy.port || 3128}`,
      `-Dhttps.proxyHost=${proxy.hostname}`, `-Dhttps.proxyPort=${proxy.port || 3128}`,
      "-Dhttp.nonProxyHosts=localhost|127.0.0.1", "-Djdk.http.auth.tunneling.disabledSchemes=",
    ];
    if (proxy.username) props.push(`-Dhttp.proxyUser=${decodeURIComponent(proxy.username)}`, `-Dhttps.proxyUser=${decodeURIComponent(proxy.username)}`);
    if (proxy.password) props.push(`-Dhttp.proxyPassword=${decodeURIComponent(proxy.password)}`, `-Dhttps.proxyPassword=${decodeURIComponent(proxy.password)}`);
    gradleEnv.JAVA_TOOL_OPTIONS = [process.env.JAVA_TOOL_OPTIONS, ...props].filter(Boolean).join(" ");
    gradleEnv.GRADLE_OPTS = [process.env.GRADLE_OPTS, ...props].filter(Boolean).join(" ");
  }
} catch {}
const gradlew = process.platform === "win32" ? "gradlew.bat" : "./gradlew";
run(gradlew, ["assembleDebug"], { cwd: path.join(root, "android"), env: gradleEnv });
const apk = path.join(root, "android/app/build/outputs/apk/debug/app-debug.apk");
console.log(`\n[android] APK debug: ${apk} (existe: ${existsSync(apk)})`);
