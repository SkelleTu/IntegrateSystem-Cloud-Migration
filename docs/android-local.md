# Aura System Android (APK local)

Correção do Victor (21/12/2026): os apps rodam separadamente, **sem Render
nem Google Cloud**, conectados direto aos bancos que já temos; cache local
só operacional.

## Arquitetura

- **Frontend embutido no APK** (Capacitor 7, `webDir: dist/public`,
  appId `com.aurasystem.app` — o mesmo do Windows/Electron). O app abre
  offline; nenhuma página vem de nuvem.
- **API no backend local configurável**: `client/public/aura-local-runtime.js`
  redireciona toda chamada relativa `/api` (fetch/XHR/EventSource/WebSocket)
  para o backend local — neste aparelho (`http://127.0.0.1:5010`) ou no
  computador da rede local (ex.: `http://192.168.0.10:5010`, o Windows com a
  Aura local rodando). É esse backend que conecta **direto nos bancos**
  existentes (Neon/Turso/SQLite conforme a configuração dele).
- **Nenhum segredo no APK**: nem credencial de banco, nem chave. Só o
  endereço do backend (localStorage) e, após o login, o id da própria
  sessão do usuário (cache operacional), apresentado como
  `Authorization: Bearer` porque o cookie de sessão (Secure/SameSite=Lax)
  não atravessa da origem `https://localhost` do WebView para o backend
  LAN. O backend emite esse id no header `X-Aura-Session` só no login de
  quem manda `X-Aura-Native: 1`, e a ponte em `server/routes.ts` o converte
  no cookie assinado equivalente antes do `express-session`. CORS libera
  só as origens do app (`https://localhost`, `capacitor://localhost`).
- **Primeira abertura** pede o endereço do backend local. Reconfigurar:
  3 toques no canto superior esquerdo, ou `window.AuraLocal.configure()`,
  ou abrir com `?auraApi=http://host:5010`.
- O backend **não roda dentro do APK** (Node/Express + drivers de banco não
  executam no WebView; plugin nodejs-mobile é inviável/sem manutenção para
  este backend). O desenho aprovado é o da correção: backend local do
  aparelho/rede + bancos diretos, sem nuvem como requisito.

## Build

```bash
node scripts/build-android.mjs          # vite build + cap sync (frontend embutido)
node scripts/build-android.mjs --apk    # + assembleDebug -> android/app/build/outputs/apk/debug/app-debug.apk
# ou: npm run android:sync / npm run android:apk
```

Requisitos do `--apk`: JDK 21 e Android SDK (`platforms;android-35`,
`build-tools;35.0.0`, `platform-tools`) com `ANDROID_HOME`/`ANDROID_SDK_ROOT`
apontando para ele. O script aplica, só na cópia embutida em
`android/app/src/main/assets/public/index.html`, o CSP com
`connect-src http: ws:` para o backend LAN (a web mantém o CSP restrito).

## Backend local (lado servidor)

Rodar a Aura local na rede (porta 5010, `0.0.0.0` já é o padrão de
`server/index.ts`) com as variáveis dos bancos já existentes. O celular
precisa enxergar esse endereço na rede local. Login, caixa, funcionários
etc. usam a mesma sessão/permissões da web — só muda o transporte.

## Prova nesta máquina (21/12/2026)

- APK debug gerado e assinado (debug keystore):
  `android/app/build/outputs/apk/debug/app-debug.apk` (12,6 MB,
  sha256 `57911dd1fcb7502712c7f680408a49aa232dfdb4011aad0fd9063920ca3b3115`),
  `com.aurasystem.app` v1.0, minSdk 23, target/compileSdk 35, label
  "Aura System", frontend embutido em `assets/public/` (index +
  `aura-local-runtime.js`), sem segredos no pacote (varredura feita).
- Bloqueio real do caminho Gradle **nesta** máquina: não havia Java/SDK;
  JDK 21 (Temurin) + SDK 35 foram instalados em `~/jdk` e `~/android-sdk`,
  mas o daemon do Gradle não alcança a rede pelo proxy de saída da
  máquina (conexão resetada; `sdkmanager` idem). Por isso o APK acima foi
  montado pelo caminho manual equivalente (`android-tools/manual-apk.py`
  resolve/baixa as dependências via curl; `android-tools/manual-assemble.py`
  roda aapt2+javac+d8+zipalign+apksigner). Numa máquina com rede comum,
  `npm run android:apk` (Gradle) é o caminho normal e gera o mesmo APK.
- Não testado em aparelho/emulador (nenhum disponível aqui): instalar o
  APK, informar o backend local na primeira abertura e logar é a prova
  que falta no aparelho do Victor/funcionária.
