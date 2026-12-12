# Conectar a Muse (Meta AI) ao MCP da Aura System no Google Cloud Run

> **12/12/2026:** o Google Cloud é a única plataforma de produção da Aura
> System. O Render foi removido de vez (não é mais nem contingência) e este
> documento substitui o antigo `docs/muse-mcp-render.md`.

## URL de produção

- **Serviço Cloud Run (produção):**
  `https://integratesystem-cloud-migration-2209374970.southamerica-east1.run.app`
  (projeto `river-clover-517021-b7`, região `southamerica-east1`)
- **Endpoint MCP:**
  `https://integratesystem-cloud-migration-2209374970.southamerica-east1.run.app/mcp`
  (Streamable HTTP, servidor MCP `"Aura System"`)
- **Discovery OAuth:**
  `https://integratesystem-cloud-migration-2209374970.southamerica-east1.run.app/.well-known/oauth-protected-resource/mcp`
  - Authorization server:
    `https://integratesystem-cloud-migration-2209374970.southamerica-east1.run.app/.well-known/oauth-authorization-server`
  - Authorize: `/oauth/authorize` · Token: `/oauth/token` · JWKS:
    `/.well-known/jwks.json`
- **Escopos:** `aura.read` (leitura) e `aura.execute` (escrita/consequencial).
  Sem token válido o servidor responde 401/403 — isso é o comportamento
  esperado, não um erro de deploy.

Os metadados anunciam sempre a origem do Cloud Run: valores de env
(`AURA_MCP_RESOURCE_URL`, `MCP_RESOURCE_URL`, `MCP_OAUTH_ISSUER`) apontando
para hosts antigos removidos são ignorados pelo código
(`server/cloud-run-url.ts`). Tokens emitidos para a audiência antiga expiram
e o cliente MCP reautentica pelo fluxo OAuth normal.

## Passo a passo

1. **Deploy.** Push na `main` dispara o workflow
   `.github/workflows/deploy-cloud-run.yml` (build → GCR → Cloud Run com
   health-check → 100% do tráfego). Ver `docs/deploy-cloud-run.md`.
2. **Variáveis/segredos** ficam no Secret Manager do Google Cloud, montados
   no Cloud Run como arquivo de ambiente (`/etc/secrets/aura.env`; o nome
   antigo `/etc/secrets/render.env` ainda é aceito como fallback durante a
   troca do secret — ver `docs/deploy-cloud-run.md`). Só as que for usar;
   nunca em código: `MUSE_BASE_URL` + `MUSE_API_KEY` (modo compatível da
   ponte Muse), `MUSE_MODEL` (padrão `muse-spark-1.3`),
   `MUSE_BRIDGE_TOKEN` (ponte de tarefas) e as chaves dos demais
   provedores de IA.
3. **Conecte a Muse ao MCP.** No cliente MCP da Muse, adicione um servidor
   MCP remoto com a URL do endpoint acima e autenticação OAuth 2.0. Autorize
   com a conta Aura e aceite os escopos `aura.read` e `aura.execute` — sem
   `aura.execute`, só leitura funciona.
4. **Confira.** A Muse deve listar as tools do MCP GERAL, incluindo
   `get_aura_capabilities` (inventário completo). Comece com uma leitura
   (`get_runtime_status` ou `marketing_get_overview`) antes de qualquer
   escrita.
5. **Modo alternativo (ponte Muse, sem MCP direto).** A Central de Marketing
   também aceita a ponte por fila de tarefas (`/api/marketing/ai/muse/tasks`)
   ou endpoint OpenAI-compatível — ver o card "Muse Meta AI — ao vivo" no
   MarketingHub e `marketing_get_muse_status` no MCP.

## Verificação

Depois de um deploy, dispare manualmente o workflow **Aura MCP Full Audit**
(`workflow_dispatch`) — a run disparada pelo push testa a revisão anterior,
porque auditoria e deploy rodam em paralelo. A auditoria valida os
metadados `/.well-known/*`, o fluxo OAuth PKCE completo, `tools/list` e o
Conduct Register contra a produção no Cloud Run.

## Lacunas intencionais (não expostas como tools)

- Login/logout/troca de senha/autorização master/digital: o MCP usa OAuth,
  não senha.
- Cadastro público (`/api/public/*`), uploads multipart e download de
  documentos de cadastro.
- `POST /api/audit/e2e/cash` (teste E2E de caixa, bloqueado em produção;
  só roda num runtime de QA explicitamente marcado com
  `AURA_QA_RUNTIME=true`).
- Download binário (`/api/download/app`) e página placeholder
  (`/api/windows/stream`).
- Feed SSE (`/api/marketing/events`); use `marketing_get_activity`.
- WebSocket `/ws/labels` e infra OAuth (`/.well-known/*`, `/oauth/*`).
