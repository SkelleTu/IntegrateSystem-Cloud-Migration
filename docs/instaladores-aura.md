# Instaladores Aura System — Android, Windows e web sincronizados

Decisão (13/12/2026): caminho mais econômico reaproveitando o que já existe —
**PWA instalável** (Android e também Windows/Chrome) + **Electron com
instalador NSIS** (Windows), sem Tauri/Capacitor novos (exigiriam toolchain e
lojas/assinatura sem ganho aqui: a UI já é web e o gargalo é o backend).

## Como cada cliente roda

| Cliente | Instalação | Onde roda a UI | Dados/sync |
|---|---|---|---|
| Android | Landing ou pós-login → "Instalar no Android" (`beforeinstallprompt`; fallback menu ⋮ → Instalar app). Manifesto, ícones 192/512 maskable e service worker já servidos pela origem pública | CPU/GPU do aparelho, tela cheia standalone, atalhos Caixa/Painel | Mesma origem/backend da web; `/api` nunca cacheado pelo SW |
| Windows | "Baixar para Windows" → `AuraSystem-Setup.exe` (NSIS, release `aura-system-windows-latest`); AuraPrinter continua em `/api/download/app` (release `auraprinter-latest`) | Electron no PC do usuário com **backend embutido local** (correção 21/12/2026 21:50, sem Render/Google Cloud): `electron/main.cjs` sobe `dist/index.js` via `ELECTRON_RUN_AS_NODE`, `AURA_LOCAL_MODE=1`, `127.0.0.1` em porta livre, espera `/health` e carrega a origem local; ao fechar, mata o backend | Backend local conecta **direto nos bancos existentes** (credenciais em `<userData>/aura.env`, nunca no instalador); `<userData>` é só cache operacional (sqlite, uploads, runtime, logs, segredo de sessão gerado). Etiquetas pelo AuraPrinter local |
| Web | URL pública | Navegador | Idem |

Sincronização em tempo real é a já existente (mesma sessão/conta, APIs e
WebSockets do backend; checkpoint Drive + réplicas Neon/Supabase preservados —
nada foi alterado em banco/sync). Instalar não cria banco local divergente:
o estado íntegro continua no servidor e reaparece ao logar em qualquer cliente.

## Arquitetura de custo (honesta)

- O custo Google é **só o backend leve** (sync/auth/fiscal/terminal/APIs):
  renderização e interação ficam no aparelho instalado ou no navegador.
- Hoje o Cloud Run roda instance-based `min=max=1`, CPU sempre alocada
  (checkpoint/monitor precisam de CPU fora de request) — esse é o piso atual
  e o item dominante, independente de quantos apps instalados existam.
- Alvo scale-to-zero/cobrança por uso: request-based com `min-instances=0`
  só depois de tirar checkpoint/monitor do processo (ex.: Cloud Scheduler +
  job) e aceitar cold start de alguns segundos no primeiro acesso. Sem isso,
  min=0 arrisca perder checkpoint — não foi alterado aqui.
- Projeção 12 h/dia de uso ativo, 1 vCPU/2 GiB: instance-based 24/7 fica na
  casa de dezenas de dólares/mês (conferir fatura; PR de custo trata polling);
  request-based cobrando só ~12 h/dia de CPU ativa cai aproximadamente pela
  metade ou mais, e com concorrência alta o custo por usuário tende a ~zero.
  Teto de R$ 50/mês é atingível no request-based com polling enxuto; no
  instance-based atual, depende do câmbio/fatura — medir antes de prometer.
- Downloads não custam Cloud Run: instalador Windows e AuraPrinter saem das
  releases do GitHub; o PWA Android é servido como estático pela própria origem.

## Publicação do instalador Windows

O job `build-electron` do workflow `windows-printer-build.yml` já compila o
Electron; falta publicar na release (arquivo de workflow aguarda upload pelo
navegador — o App do GitHub não tem permissão `workflows`). Depois disso,
`AuraSystem-Setup.exe` passa a existir no link dos botões. Sem assinatura de
código, o Windows SmartScreen pode avisar na primeira instalação
("Mais informações → Executar assim mesmo").

## Como verificar

1. Android: abrir a URL pública no Chrome → botão "Instalar no Android" na
   landing (ou banner pós-login) → app na tela inicial, abre standalone,
   login com a mesma conta, caixa/estoque iguais aos da web.
2. Windows: baixar `AuraSystem-Setup.exe`, instalar, colocar o `aura.env`
   com as credenciais dos bancos em `%APPDATA%/Aura System/aura.env`, abrir
   pelo atalho — deve subir o backend embutido em `127.0.0.1` (porta livre,
   sem Render/Google Cloud) e carregar a interface local após o `/health`.
   Conferência de configuração: `npm run verify:electron-local`.
   Empacotamento: `npm run build:electron` (electron-builder NSIS x64,
   saída em `release/`, `dist/**` + `node_modules` de runtime incl.
   `sql.js` wasm; payloads de `dist/public/downloads/` ficam fora).
3. Sync: alterar algo num cliente (ex.: abrir caixa) e conferir no outro
   sem recarregar manualmente onde já há tempo real; deslogar/logar mantém
   o mesmo estado.
4. PWA: DevTools → Application → Manifest/Service Worker sem erros;
   `/manifest.json` e `/sw.js` respondem 200 na origem pública.

## Desenho seguro de integração (refino Victor 13/12 14:58)

```
Android/Windows instalado ──HTTPS/WSS──▶ URL pública fina (Google Cloud Run)
Web pública (navegador)   ──HTTPS/WSS──▶ gateway leve: auth, sync, fiscal,
                                          terminal, APIs, WebSockets
Muse (cérebro/espelho)  ──conexão de SAÍDA──▶ gateway (MCP/OAuth, polling
                                          ou WebSocket iniciado pelo Muse)
```

- A URL pública é só porta/gateway leve scale-to-zero com cobrança por uso:
  acorda o mínimo para autenticar, sincronizar e despachar; processamento
  pesado (renderização, interação, impressão via AuraPrinter, trabalho local)
  fica nos instaladores Android/Windows, no hardware do aparelho.
- O Muse sincroniza como espelho/cérebro **sempre por conexão de saída**
  (ele chama o gateway; MCP/OAuth já existentes). **Nunca** expor a VM do
  Muse direto na internet, nunca túnel público para ela, nenhuma porta de
  entrada nela — se o gateway cair, o Muse só reconecta de dentro para fora.
- Web pública sem instalação continua funcionando, mas só acorda o mínimo do
  backend; quem usa o dia todo instala o app e tira carga do Google.
- Meta R$ 50/mês com 12 h/dia: gateway request-based scale-to-zero + polling
  enxuto; caixa, terminal e persistência (checkpoint Drive, réplicas
  Neon/Supabase, estado íntegro ao relogar) preservados sem alteração.

## Isolamento estrito da URL pública (Victor 13/12 15:00)

Somente a página/plataforma Aura participa da integração de URL pública.
Todo o resto continua separado: nenhum outro dado, arquivo, conta ou função
do Muse fica acessível por essa URL — nem workspace, memória, chats, outras
contas conectadas ou ferramentas. O gateway expõe apenas as rotas da própria
Aura (auth/sync/fiscal/terminal/APIs dela, com login dela); a sincronização
do Muse é conexão de saída dele para o gateway, sem abrir caminho inverso
para o ambiente do Muse.

Verificação de isolamento: acessar a URL pública sem login só mostra
landing/login da Aura; nenhuma rota dela lista ou entrega arquivo/dado fora
da plataforma; instaladores só falam com a origem da Aura.
