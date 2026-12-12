# Deploy automático — Aura System no Google Cloud Run

> **Status (11/12/2026):** o serviço **já existe e está no ar** — não é um deploy
> do zero. O alvo deste pipeline é o serviço existente, não um serviço novo.
>
> | Item | Valor |
> |---|---|
> | Projeto GCP | Integrate System Cloud — ID **`river-clover-517021-b7`**, nº **2209374970** |
> | Serviço Cloud Run | **`integratesystem-cloud-migration`** |
> | Região | **`southamerica-east1`** (São Paulo) |
> | URL pública | https://integratesystem-cloud-migration-2209374970.southamerica-east1.run.app |
> | Revisão em produção (09/12/2026 15:22) | `integratesystem-cloud-migration-00004-pqz` |
> | Imagem em produção | `gcr.io/river-clover-517021-b7/integratesystem-cloud-migration@sha256:0c9a6a0e…` |
> | Faturamento (01–11/12/2026) | R$ 0,06 (conta paga) |
>
> A revisão `00004` foi publicada **fora deste pipeline** (a imagem está no
> GCR, mas não há registro de deploy automatizado). O primeiro deploy por
> este workflow vai substituí-la — o rollback está documentado abaixo.

## 1. O fluxo completo

```
Mudança no Muse ──► push via integração GitHub (App meta-muse-ai)
  ──► push na branch main ou migration/google-cloud-run
    ──► GitHub Actions (.github/workflows/deploy-cloud-run.yml)
      ──► build da imagem Docker ──► push p/ gcr.io
        ──► deploy no Cloud Run com 0% de tráfego
          ──► health-check na URL temporária da revisão
            ──► promove 100% do tráfego ──► verifica a URL pública
```

- **Muse → GitHub:** não há git local aqui. Toda mudança feita no Muse é
  enviada ao repositório pela integração GitHub (GitHub App `meta-muse-ai`,
  instalada por Victor só neste repositório, com escrita em código). Cada
  push dispara o workflow sozinho — nada manual, em tempo real.
- **GitHub → Cloud Run:** o workflow `deploy-cloud-run.yml` faz tudo:
  build, push da imagem, deploy, health-check e promoção de tráfego.
- **Google Cloud é a única plataforma** (decisão de 12/12/2026): o Render
  foi removido de vez — não é mais nem contingência. Não há deploy, fallback
  nem failover para fora do Google Cloud.

## 2. O que dispara o deploy (e o que não dispara)

| Evento | O que acontece |
|---|---|
| Push na `main` | Deploy completo (build → GCR → Cloud Run → health-check → 100% tráfego) |
| Push na `migration/google-cloud-run` | Deploy completo (mesmo fluxo; é a branch onde vive o `Dockerfile` hoje) |
| Push em `feat/*`, `fix/*` ou qualquer outra branch | **Nada.** Nenhum deploy. O workflow nem existe nessas branches |
| PR para `main` ou `migration/google-cloud-run` | Só **build de verificação** (a imagem é construída, sem push e sem deploy) |
| `workflow_dispatch` (botão Run workflow) | Deploy completo do HEAD da branch selecionada (útil para republicar) |
| Push que só mexe fora dos `paths` do workflow (ex.: só docs) | Nada — o workflow filtra por `Dockerfile`, `.dockerignore`, `package.json`, `package-lock.json`, `client/**`, `server/**`, `shared/**`, `script/**`, `vite.config.*`, `tsconfig.json` e o próprio workflow |

> **Atenção:** hoje o `Dockerfile` e este workflow existem **só** na branch
> `migration/google-cloud-run` — na `main` não há `Dockerfile`. Enquanto a
> migração não for mergeada na `main`, só os pushes na branch de migração
> fazem deploy. O caminho para a `main` deployar é o merge da branch de
> migração (ver seção 6).

## 3. Pré-requisitos — o que só o Victor pode fornecer (uma vez)

O workflow **não roda** sem os dois secrets abaixo. Não há chave JSON de
service account em lugar nenhum — a autenticação é por **Workload Identity
Federation (WIF)**: o GitHub prova quem é com um token OIDC de curta duração
e assume uma service account do projeto. Nenhuma senha ou token precisa ser
colada em chat.

### 3.1. Criar a service account e o WIF (rodar no Cloud Shell do projeto)

```bash
export PROJECT_ID=river-clover-517021-b7
export PROJECT_NUMBER=2209374970
gcloud config set project $PROJECT_ID

# 1) Service account exclusiva para o deploy via GitHub Actions
gcloud iam service-accounts create github-deploy \
  --display-name="GitHub Actions deploy" --project=$PROJECT_ID
SA="github-deploy@${PROJECT_ID}.iam.gserviceaccount.com"

# 2) Permissões mínimas para deploy no Cloud Run + push da imagem no GCR
gcloud projects add-iam-policy-binding $PROJECT_ID \
  --member="serviceAccount:${SA}" --role="roles/run.admin"
gcloud projects add-iam-policy-binding $PROJECT_ID \
  --member="serviceAccount:${SA}" --role="roles/iam.serviceAccountUser"
gcloud projects add-iam-policy-binding $PROJECT_ID \
  --member="serviceAccount:${SA}" --role="roles/storage.admin"

# 3) Pool e provedor OIDC do GitHub
gcloud iam workload-identity-pools create github-pool \
  --location=global --display-name="GitHub Actions" --project=$PROJECT_ID
gcloud iam workload-identity-pools providers create-oidc github-provider \
  --location=global --workload-identity-pool=github-pool \
  --display-name="GitHub" \
  --issuer-uri="https://token.actions.githubusercontent.com" \
  --attribute-mapping="google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.ref=assertion.ref" \
  --attribute-condition="assertion.repository=='SkelleTu/IntegrateSystem-Cloud-Migration'" \
  --project=$PROJECT_ID

# 4) Permitir que o pool assuma a service account (só este repositório)
gcloud iam service-accounts add-iam-policy-binding $SA \
  --role="roles/iam.workloadIdentityUser" \
  --member="principalSet://iam.googleapis.com/projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/github-pool/attribute.repository/SkelleTu/IntegrateSystem-Cloud-Migration" \
  --project=$PROJECT_ID

# 5) Nome completo do provedor (vai para o secret do GitHub)
gcloud iam workload-identity-pools providers describe github-provider \
  --location=global --workload-identity-pool=github-pool \
  --project=$PROJECT_ID --format="value(name)"
# saída esperada:
# projects/2209374970/locations/global/workloadIdentityPools/github-pool/providers/github-provider
```

### 3.2. Cadastrar os dois secrets no GitHub

Repositório → **Settings → Secrets and variables → Actions → New repository secret**:

| Secret | Valor |
|---|---|
| `GCP_WORKLOAD_IDENTITY_PROVIDER` | `projects/2209374970/locations/global/workloadIdentityPools/github-pool/providers/github-provider` (saída do passo 5 acima) |
| `GCP_SERVICE_ACCOUNT` | `github-deploy@river-clover-517021-b7.iam.gserviceaccount.com` |

Projeto, região, serviço e imagem **não** são secrets — já estão fixos no
workflow (e o projeto/serviço já são públicos pela própria URL `run.app`).

### 3.3. Checklist da primeira vez

- [ ] WIF criado e secrets cadastrados (seção 3.1–3.2).
- [ ] Confirmar no Console que o serviço `integratesystem-cloud-migration`
      tem o secret de ambiente montado. O boot (`scripts/start.mjs`) procura,
      nesta ordem: `$AURA_ENV_FILE`, `/etc/secrets/aura.env` (nome novo) e
      `/etc/secrets/render.env` (nome antigo, fallback durante a troca). O
      workflow **não** mexe em env vars nem secrets — o deploy preserva a
      configuração existente. Se nenhum arquivo existir, o container sobe
      só com `process.env` e o health-check barra a promoção se faltar
      variável obrigatória (a produção continua na revisão antiga).

### 3.4. Troca do secret de ambiente (nome antigo → nome novo)

O secret atual no Secret Manager chama-se `integrate-system-render-env` e é
montado em `/etc/secrets/render.env` — herança da época do Render. Para
aposentar o nome, sem janela de quebra:

1. No Secret Manager, crie o secret **`aura-env`** com o **mesmo conteúdo**
   da versão atual de `integrate-system-render-env` (copie o valor no
   Console; nunca cole segredo em chat/código). Aproveite para remover/
   corrigir linhas antigas `AURA_MCP_RESOURCE_URL` e `MCP_OAUTH_ISSUER`
   apontando para host removido — o código já ignora esses valores, mas o
   secret limpo é o estado final.
2. No Cloud Run (serviço `integratesystem-cloud-migration` → Editar →
   Variáveis e segredos), monte `aura-env` como volume em
   `/etc/secrets/aura.env` (mantenha o mount antigo nesta revisão).
3. Publique a nova revisão e confirme `/health` + login + auditoria MCP
   manual. O boot prefere `aura.env` automaticamente.
4. Remova o mount de `/etc/secrets/render.env` numa revisão seguinte e
   confirme de novo.
5. Só então apague o secret `integrate-system-render-env` no Secret
   Manager e desligue/apague os serviços antigos fora do Google Cloud.
- [ ] Fazer um push pequeno na `migration/google-cloud-run` (ou um
      `workflow_dispatch`) e acompanhar a run em
      Actions → "Deploy to Cloud Run (production)" até o resumo final com
      a URL e a revisão nova.

## 4. Como o deploy se protege (e como reverter)

1. **A revisão nova nasce com 0% de tráfego** (`gcloud run deploy
   --no-traffic --tag r-<sha-curto>`). Ela ganha uma URL temporária
   `https://r-<sha>---integratesystem-cloud-migration-2209374970.southamerica-east1.run.app`.
2. **Health-check (até 10 min):** o workflow chama essa URL até 40 vezes
   esperando `HTTP 200` com o texto `Aura System` no HTML. Se falhar, o
   workflow **para e não move tráfego** — a produção continua na revisão
   anterior, e a revisão ruim fica com 0% (dá para apagar depois no Console).
3. **Promoção:** só com o health-check verde, o tráfego vai 100% para a
   revisão nova (`update-traffic --to-revisions <nova>=100`).
4. **Verificação final (até 5 min):** a URL pública é testada do mesmo jeito.
5. **A revisão anterior é registrada no resumo da run** — é o alvo do rollback.

### Rollback (reverter um deploy ruim)

```bash
export PROJECT_ID=river-clover-517021-b7
export REGION=southamerica-east1
export SERVICE=integratesystem-cloud-migration

# Voltar o tráfego para a revisão anterior (o nome está no resumo da run):
gcloud run services update-traffic $SERVICE \
  --project $PROJECT_ID --region $REGION \
  --to-revisions <revisao-anterior>=100

# Ver qual revisão está servindo agora:
gcloud run services describe $SERVICE \
  --project $PROJECT_ID --region $REGION \
  --format='value(status.latestReadyRevisionName)'
```

Também dá para reverter pelo Console: Cloud Run → serviço → aba
**Revisions** → selecionar a revisão anterior → **Manage traffic** → 100%.

Para republicar uma imagem antiga sem novo commit: `workflow_dispatch`
não resolve (ele rebuilda o HEAD). Nesse caso, faça o rollback por tráfego
(comando acima) ou suba um commit revertendo a mudança — o deploy
automático cuida do resto.

## 5. Custos e comportamento em produção

- **Custo medido:** R$ 0,06 de 01 a 11/12/2026 (conta paga). Cloud Run cobra
  por uso; com `min-instances: 0` o serviço escala a zero e há **cold start**
  (a primeira requisição após inatividade levou ~18 s na verificação de
  11/12/2026 — é o boot + download do checkpoint do SQLite no Google Drive).
- **O app escuta `$PORT`** (`server/index.ts`: `parseInt(process.env.PORT
  || "5010")`) — o Cloud Run injeta `PORT=8080`, igual ao `Dockerfile`.
- **Não há endpoint público de health** (`/api/*` exige login ou MCP) — o
  health-check do workflow usa a raiz `/` (retorna `200` + o HTML do app).
  O boot do container em si é validado pelo probe de startup do Cloud Run.

## 6. O que falta para a `main` deployar

O `Dockerfile`, o `.dockerignore`, o `ghcr-mirror.yml` e este workflow
existem hoje **só** na branch `migration/google-cloud-run` (HEAD `dab9c09`,
09/12/2026). A `main` (HEAD `d935359`, 06/12/2026) não tem nenhum deles —
verificado em 11/12/2026. O workflow já está escrito para disparar também
em push na `main`, mas ele só passa a valer quando o arquivo chegar lá.

O caminho é o merge da branch de migração na `main` via PR
(`migration/google-cloud-run` → `main`), com revisão do Victor — esse merge
traz junto o `Dockerfile`, o workflow e o código de telemetria GCP
(Cloud Build / Artifact Registry / Secret Manager) que já está na branch de
migração. **Não mergear sem revisar**: são muitos commits além da `main`.

## 7. Histórico — por que o `ghcr-mirror.yml` falhou (e foi corrigido)

- O workflow de espelho (`ghcr-mirror.yml`, criado 09/12/2026 02:33 UTC =
  08/12/2026 23:33 em Brasília) **falhou na primeira run**
  (run `48214084371`, commit `ad6de7a`): o passo "Build and publish private
  contingency image" falhou 1 segundo após iniciar, logo após o login no
  GHCR ter dado certo.
- **Causa:** a tag da imagem usava o dono do repositório com maiúscula
  (`ghcr.io/SkelleTu/...`) e o GHCR exige namespace em minúsculas.
- **Correção:** commit `a1f8d43` ("fix(ci): normalize GHCR namespace to
  lowercase", 09/12/2026 02:35 UTC) — a run seguinte passou, e todas as
  runs posteriores do `ghcr-mirror` foram `success` (ou `cancelled` pelo
  `concurrency: cancel-in-progress`). Nada mais a corrigir ali; o workflow
  segue como backup da imagem (GHCR privado).

## 8. Solução de problemas

| Sintoma | Causa provável | O que fazer |
|---|---|---|
| Run falha em "Authenticate to Google Cloud" | Secrets `GCP_WORKLOAD_IDENTITY_PROVIDER` / `GCP_SERVICE_ACCOUNT` ausentes ou errados; ou o WIF não confia no repositório | Conferir os valores dos secrets e a `--attribute-condition` do provedor (tem que ser exatamente `SkelleTu/IntegrateSystem-Cloud-Migration`) |
| `Permission denied` no `gcloud run deploy` | Falta `roles/run.admin` ou `roles/iam.serviceAccountUser` na service account | Rodar os bindings do passo 2 da seção 3.1 |
| `denied` no push para o `gcr.io` | Falta `roles/storage.admin` (o GCR guarda a imagem num bucket GCS) | Rodar o binding do passo 2 da seção 3.1 |
| Health-check falha (novo deploy não promove) | O container não subiu — quase sempre falta o secret de ambiente (`/etc/secrets/aura.env`) ou alguma env var que o boot exige | Ver os logs da revisão no Console (Cloud Run → serviço → Logs). A produção **não** foi afetada. Corrigir o secret/env e republicar |
| Build Docker falha | Erro de `npm ci` / `npm run build` | Reproduzir localmente com `docker build .` — o erro aparece no log do passo "Build and push image to GCR" |
| Push não dispara nada | O push foi numa branch sem o workflow, ou só mexeu em arquivos fora dos `paths` | Ver a tabela da seção 2. Push na `main` só deploya depois do merge da seção 6 |

## 9. Referências

- Workflow: `.github/workflows/deploy-cloud-run.yml`
- Espelho de backup: `.github/workflows/ghcr-mirror.yml`
- Imagem: `Dockerfile` (multi-stage, `node:22`, porta `8080`)
- Serviço: https://integratesystem-cloud-migration-2209374970.southamerica-east1.run.app
- Console do projeto: https://console.cloud.google.com/run?project=river-clover-517021-b7
