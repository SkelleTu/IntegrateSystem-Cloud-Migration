import type { CapacitorConfig } from "@capacitor/cli";

// Aura System Android (APK) — frontend EMBUTIDO no aparelho (dist/public),
// sem Render/Google Cloud como requisito (Victor, 21/12/2026).
// A API aponta para o backend local configurável (aparelho/rede local),
// que é quem conecta direto nos bancos já existentes. Nenhum segredo de
// banco entra no APK: só o endereço do backend e, após o login, o token
// de sessão do próprio usuário (cache operacional local).
const config: CapacitorConfig = {
  appId: "com.aurasystem.app",
  appName: "Aura System",
  webDir: "dist/public",
  server: {
    // Origem estável do WebView: https://localhost (liberada no CORS do
    // backend local). cleartext permite backend LAN http://192.168.x.x:5010.
    androidScheme: "https",
    cleartext: true,
  },
  android: {
    allowMixedContent: true,
  },
};

export default config;
