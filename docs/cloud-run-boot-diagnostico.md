# Boot Cloud Run — diagnostico 13/12/2026 (revisao 00092-coh, deploy #56)

Sintoma: container nao escuta PORT=8080 e ZERO logs da aplicacao, nem o
`[BOOT] start.mjs` — ou seja, o Node nunca executou. Dockerfile, CMD e
scripts/start.mjs estao integros e inalterados desde o deploy bom de
12/12; o PR #26 so mexeu em bundle/health/timeouts.

Causa: falha ANTES do processo — configuracao do servico Cloud Run
preservada pelo deploy (o workflow nao fixa command/args/porta/secret/
recursos): command/args override quebrado, secret mount
/etc/secrets/aura.env inacessivel (versao desabilitada ou service
account sem secretAccessor) ou porta divergente. Qualquer um desses
impede o container de iniciar, sem log de aplicacao.

## Conferir (Cloud Shell)

gcloud run services describe integratesystem-cloud-migration --project river-clover-517021-b7 --region southamerica-east1 --format=yaml(spec.template.spec)

Olhar: containers[0].command, args, ports, volumeMounts, resources e
serviceAccountName. E o erro exato da revisao:

gcloud run revisions describe integratesystem-cloud-migration-00092-coh --project river-clover-517021-b7 --region southamerica-east1

## Corrigir fixando a configuracao no deploy

Adicionar ao `gcloud run deploy` do workflow:

--port=8080 --command=node --args=scripts/start.mjs --memory=2Gi --cpu=1 --min-instances=1 --max-instances=1 --concurrency=80 --service-account=2209374970-compute@developer.gserviceaccount.com --set-secrets=/etc/secrets/aura.env=aura-env:latest

e garantir o acesso ao secret:

gcloud secrets add-iam-policy-binding aura-env --project river-clover-517021-b7 --member=serviceAccount:2209374970-compute@developer.gserviceaccount.com --role=roles/secretmanager.secretAccessor
