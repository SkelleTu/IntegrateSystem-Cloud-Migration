# Terminal Deriv nativo (Renda Variável)

Substitui o iframe da Invista PRO V10 por um terminal nativo na rota
`/renda-variavel` (menu mantido), com login por e-mail, papel `trader` e
isolamento total por `user_id` (credenciais, operações, posições, análises,
logs e metas). O sócio tem conta própria e não vê as contas do Victor.

## Variáveis de ambiente novas (nome e finalidade, sem valor)

| Variável | Finalidade |
|---|---|
| `TERMINAL_MASTER_KEY` | Chave mestra AES-256-GCM (32 bytes, base64 ou hex de 64 chars) que criptografa as credenciais Deriv/Binance no Neon. **Se for perdida, as credenciais guardadas viram lixo.** Gerar fora do repo e guardar no Secret Manager / env do Cloud Run. |
| `DERIV_APP_ID` | App ID padrão da Deriv enviado no header `Deriv-App-ID` (o usuário pode informar o dele ao conectar; PAT sozinho também funciona). |
| `PG_POOL_MAX` | (já existia) tamanho do pool do Neon; para muitos usuários no terminal, avaliar subir de 5. |
| `DERIV_OAUTH_CLIENT_ID` | App ID do app tipo **OAuth** registrado em developers.deriv.com (login "Entrar com a Deriv"). Sem ele, o botão fica desabilitado com o aviso "login Deriv aguardando ativação" e só o PAT funciona. Guardar no secret `aura-env`. |
| `DERIV_OAUTH_REDIRECT_URI` | (opcional) redirect URI exata do callback. Padrão: URL do Cloud Run + `/api/terminal/brokers/deriv/oauth/callback`. Só sobrescrever com domínio próprio, registrando o mesmo valor na Deriv. |
| `DERIV_OAUTH_SCOPE` | Ignorado de propósito: o escopo é travado em `trade` no código (nunca `payment`/`account_manage`). |

## Banco (Neon PostgreSQL)

Tabelas criadas de forma idempotente no boot (`ensureTerminalTables`):
`terminal_broker_credentials`, `terminal_operations`, `terminal_positions`,
`terminal_strategy_analyses`, `terminal_strategy_logs`,
`terminal_auto_executions` (claim idempotente por `signal_key`),
`terminal_profit_goals`, `terminal_strategy_settings`.
Operações/logs ficam no Neon, **não** no SQLite do Drive.

## Login Deriv OAuth + conexão guiada Binance (21/12/2026)

### Deriv: "Entrar com a Deriv" (OAuth2 + PKCE)

Botão principal na Renda Variável; o PAT manual continua em
"Avançado: conectar com token". Fluxo Authorization Code + PKCE S256
(`server/terminal/derivOAuth.ts`): `/api/terminal/brokers/deriv/oauth/start`
(exige sessão, state de uso único hasheado + verifier criptografado em
`terminal_oauth_states`, 10 min) → `auth.deriv.com/oauth2/auth` (scope
`trade`) → callback troca o code em `auth.deriv.com/oauth2/token`, lista
as contas, salva `{authType:"oauth", accessToken, expiresAt, accounts}`
criptografado por `user_id` e seleciona a **demo** por padrão. Token
OAuth não leva header `Deriv-App-ID`. **Não há refresh token**: vencido
ou 401, `/status` mostra `needsReconnect`, a tela pede reconexão
("login Deriv expirou, reconecte") e o motor não opera com token morto.
O callback é isento do gate de hibernação (`server/app.ts`) para quem
demorar logando na Deriv não perder o fluxo; quem autentica é o state.

**Ativação (Victor, uma vez):**

1. Em <https://developers.deriv.com> → Dashboard, criar app tipo
   **OAuth**, scope **trade**, redirect URI **exatamente**:
   `https://integratesystem-cloud-migration-2209374970.southamerica-east1.run.app/api/terminal/brokers/deriv/oauth/callback`
2. Copiar o **App ID** do app e gravar no secret `aura-env` como
   `DERIV_OAUTH_CLIENT_ID=<App ID>` (sem aspas; nova revisão do Cloud Run
   pega o valor).
3. Conferir na Renda Variável: o botão "Entrar com a Deriv" habilita
   (antes disso mostra "login Deriv aguardando ativação"). Cada usuário
   (Victor, Lucas) loga com a própria conta Deriv; isolamento por
   `user_id` igual ao PAT.

### Binance: conexão guiada em 1 minuto (sem OAuth falso)

A Binance só libera OAuth/Fast API para parceiros de ecossistema
aprovados (KYB empresarial + auditoria) — não é self-service, então
**não existe botão de login Binance**. O assistente na tela: (1) abre
`binance.com/en/my/settings/api-management`, (2) checklist com rótulo
copiável `Aura Renda Variável`, **Reading ON, Spot ON, Withdrawals OFF**
(obrigatório) e **sem restrição de IP** (o IP da nuvem muda; a trava é
o saque desligado), (3) cola Key+Secret uma única vez. O servidor valida
em `GET /api/v3/account` e **recusa sem salvar** chave com
`canWithdraw=true` ou `canTrade=false` (`assertBinanceKeySafe`).
Geo-block 451 continua recusando sem salvar, como antes.

Verificação: `npm run test:terminal-deriv-oauth`.

## Corretoras

- **Deriv**: login OAuth (acima) ou PAT do usuário; REST
  `https://api.derivws.com` (`Authorization: Bearer`; `Deriv-App-ID` só
  no PAT), OTP por conta
  (`POST /trading/v1/options/accounts/{id}/otp`, 120 s, uso único), WS público
  `wss://api.derivws.com/trading/v1/options/ws/public`. O WS clássico
  (`ws.derivws.com`) retorna 520 e não é usado. Limite de 50 assinaturas por
  conexão: assinar só ativos visíveis (máx. 45 streams), keepalive 25 s,
  reconexão com backoff 2 s→30 s com jitter, handshake 12 s, watchdog 70 s.
  Boom 300 = `BOOM300N`; Volatility 100 (1s) = `1HZ100V`; 75 (1s) = `1HZ75V`.
  Cripto na Deriv: só BTC/USD e ETH/USD — **não existe SOL** (mostrado como
  indisponível).
- **Binance**: API Key + Secret (HMAC-SHA256), spot, **saques sempre OFF**.
  Credenciais criptografadas no servidor ⇒ a Binance executa mesmo com o
  terminal fechado (ganho central). Se a `api.binance.com` bloquear a região
  (HTTP 451, típico de IPs dos EUA; o serviço roda em `southamerica-east1`),
  a conexão é recusada com erro claro `BINANCE_GEO_BLOCKED` e nada é salvo —
  fallback documentado: chamadas assinadas no navegador (não implementado
  nesta entrega; verificar da região antes de prometer).

## Estratégias

Bit Action (BTC/ETH) e Sola Action (SOL/Binance): sessões de Brasília
04h–07h, 09h30–12h, 14h–17h; tendência 4H/1H; zonas/FVG/order blocks;
confirmação 15M; entrada 5M/1M com padrão + rejeição + volume; checklist de
7 itens; stop ≤ 1,5%; RR ≥ 1:2; parcial 50% no TP1; break-even após 1:1;
trailing atrás de swings 5M; risco 1–2%/operação; pausa 1 h após 2 losses;
para o dia após 3 losses; máx. 5 operações/dia; sem martingale.
**Execução automática sem confirmação** (demo e real idênticos), uma execução
por sinal por conta (claim idempotente). Ticket manual mantém cotação +
confirmação. Guardas nunca são afrouxados para forçar trade.

### Autoconfiguração pela banca (13/12/2026)

Todas as configurações gerais da modalidade automatizada capturam sozinhas a
banca atual da conta conectada/selecionada de cada usuário (isolada por
`user_id`) e se configuram de modo recomendado, milimetricamente baseado
nela (`server/terminal/autoConfig.ts`):

- capital da estratégia = saldo atual da conta selecionada;
- risco por operação = 1% (padrão seguro na faixa 1–2%; ajuste manual
  explícito continua valendo, com clamp 1–2%);
- stake: Deriv = valor em risco (multiplicador dimensionado para o stop
  consumir a stake); Binance = valor em risco ÷ distância do stop,
  limitada ao capital;
- limite de perda diária = 3% da banca (guarda nova, além de parar após
  3 losses e máx. 5 operações/dia);
- metas recomendadas: diária 2%, semanal 5%, mensal 15% da banca.

Recalcula a cada leitura da tela (15–30 s), na execução de cada sinal e,
portanto, ao conectar, trocar demo/real e após operação fechada. Ajuste
manual explícito (capital/metas) desliga o automático daquele item e a tela
mostra qual valor está valendo e de onde veio; quem já tinha capital/metas
manuais antes desta regra continua no manual (backfill na criação das
colunas `auto_config`/`auto_goals`). Banca zerada ou sem corretora =
**aguardando banca**: nenhum valor é inventado e o motor não dimensiona.
Exemplo (banca USD 8.215,87): risco 1% = USD 82,16/operação, stake base
USD 82,16, limite de perda diária USD 246,48, metas USD 164,32 /
USD 410,79 / USD 1.232,38. Verificação: `npm run test:terminal-auto-config`.

## Criar a conta do sócio

`POST /api/admin/register-trader` (owner/admin) com `{email, password}` —
e-mail único e obrigatório, senha ≥ 8. **Pendente: o e-mail do sócio, que o
Victor ainda vai passar.** Ele conecta as próprias credenciais Deriv/Binance.

## Roteiro de verificação manual

1. Login por e-mail (trader) e por username (contas antigas seguem iguais).
2. Conectar Deriv demo; conferir contas demo/real e saldos.
3. Ciclo manual demo: cotação → comprar → posições → fechar.
4. Troca demo/real (real com saldo zero não opera).
5. Análise Bit Action dentro de uma sessão: veredito + logs detalhados.
6. Conectar Binance (key/secret, saques OFF); saldos e pares.
7. Isolamento: dois usuários, cada um só vê as próprias credenciais,
   operações, posições, logs e metas (tentar acesso cruzado deve falhar).
8. Lucro e metas: filtros, KPIs, gráficos e metas salvas.
9. Responsivo: 390 px (coluna), 768–1439 px (grade), ≥1440 px (janelas).

## Limites honestos

- Execução automática real só é provada com setup de mercado válido e conta
  fondeada (a real do Victor está com USD 0,00).
- Calendário de notícias não integrado: o item do checklist é marcado com
  ressalva e o fechamento pré-notícia forte ainda é manual.
- Lucro Binance é bruto de taxas.
- O monitor de posições roda no processo do Cloud Run: exige instância
  sempre ativa (min-instances ≥ 1) para operar com o terminal fechado.
