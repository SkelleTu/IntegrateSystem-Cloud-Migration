# Conectar a Muse (Meta AI) ao MCP da Aura System no Render

## URL de produção

- **Serviço Render (produção):** `https://integrated-system-1c86.onrender.com`
  - Fonte: `server/direct-mcp.ts` — valor padrão de `AURA_MCP_RESOURCE_URL` /
    `MCP_RESOURCE_URL` e de `MCP_OAUTH_ISSUER`.
  - Não existe `render.yaml` no repositório; o deploy é configurado no painel
    do Render.
- **Endpoint MCP:** `https://integrated-system-1c86.onrender.com/mcp`
  (Streamable HTTP, servidor MCP `"Aura System"` v1.2.0)
- **Discovery OAuth:** `https://integrated-system-1c86.onrender.com/.well-known/oauth-protected-resource/mcp`
  - Authorization server: `https://integrated-system-1c86.onrender.com/.well-known/oauth-authorization-server`
  - Authorize: `/oauth/authorize` · Token: `/oauth/token` · JWKS: `/.well-known/jwks.json`
- **Escopos:** `aura.read` (leitura) e `aura.execute` (escrita/consequencial).
  Sem token válido o servidor responde 401/403 — isso é o comportamento
  esperado, não um erro de deploy.

## Teste realizado (11/12/2026, sem credencial)

- `GET https://integrated-system-1c86.onrender.com/mcp` → **HTTP 403**
  (acesso negado sem token). O endpoint existe e exige OAuth.
- `https://integrated-system-qa-aura.onrender.com/` e `/mcp` → **HTTP 404**
  (QA desatualizado ou fora do ar; mesmo resultado em 09/12/2026).
- **Não foi testada** uma conexão autenticada de ponta a ponta: nenhum token
  OAuth válido estava disponível para este teste, e tokens/credenciais nunca
  vão em código, commit ou chat. A conexão só estará ativa depois do passo 3.

## Passo a passo

1. **Deploy com o código novo.** Faça deploy no Render da branch
   `feat/mcp-geral-muse-aura` (ou do merge dela na `main`). As ferramentas
   do MCP GERAL só existem no servidor depois desse deploy — o deploy atual
   em produção é anterior a este código.
2. **Confira as variáveis no Render** (só as que for usar; nunca em código):
   `AURA_MCP_RESOURCE_URL` / `MCP_OAUTH_ISSUER` (padrão já aponta para a URL
   acima), `MUSE_BASE_URL` + `MUSE_API_KEY` (modo compatível da ponte Muse),
   `MUSE_MODEL` (padrão `muse-spark-1.3`), `MUSE_BRIDGE_TOKEN` (ponte de
   tarefas) e as chaves dos demais provedores de IA.
3. **Conecte a Muse ao MCP.** No cliente MCP da Muse, adicione um servidor
   MCP remoto com URL `https://integrated-system-1c86.onrender.com/mcp` e
   autenticação OAuth 2.0. Autorize com a conta Aura (o usuário que tem
   acesso ao estabelecimento) e aceite os escopos `aura.read` e
   `aura.execute` — sem `aura.execute`, só leitura funciona.
4. **Confira.** A Muse deve listar 54 tools, incluindo `get_aura_capabilities`
   (que devolve o inventário completo), `aura_products`, `aura_manage_sales`,
   `aura_cash_register`, `aura_credit_internal`, `marketing_get_overview` e
   as demais do módulo de marketing. Comece com uma leitura
   (`get_runtime_status` ou `marketing_get_overview`) antes de qualquer escrita.
5. **Modo alternativo (ponte Muse, sem MCP direto).** A Central de Marketing
   também aceita a ponte por fila de tarefas (`/api/marketing/ai/muse/tasks`)
   ou endpoint OpenAI-compatível — ver o card "Muse Meta AI — ao vivo" no
   MarketingHub e `marketing_get_muse_status` no MCP.

## O que o MCP GERAL expõe

54 tools: 29 anteriores (incluindo as 19 de marketing) + 25 novas, por módulo:
produtos/estoque/cardápio, vendas/tickets/serviços/fila, caixa, financeiro/
fiscal, ponto, empresas/contas-filiais, sistema/saúde, backups, crédito
interno, auditoria, usuário/sessões e IA de marketing. Cada ação chama uma
rota real existente; `read_api`/`execute_api` continuam como fallback
universal para qualquer `/api/*`.

## Lacunas intencionais (não expostas como tools)

- Login/logout/troca de senha/autorização master/digital: o MCP usa OAuth,
  não senha.
- Cadastro público (`/api/public/*`), uploads multipart e download de
  documentos de cadastro.
- `POST /api/audit/e2e/cash` (teste E2E de caixa, bloqueado em produção).
- Download binário (`/api/download/app`) e página placeholder
  (`/api/windows/stream`).
- Feed SSE (`/api/marketing/events`); use `marketing_get_activity`.
- WebSocket `/ws/labels` e infra OAuth (`/.well-known/*`, `/oauth/*`).
- Não existem no repo: gateway de pagamento, terminal Deriv (só
  `GET /api/renda-variavel/health`), `/api/reports`, `POST /api/categories`.
