# Custo Cloud Run — redução de polling/telemetria (13/12/2026)

## Diagnóstico (13/12/2026)
- Dezembro: bruto R$ 36,87, líquido R$ 3,41 após cota. Hoje: bruto R$ 7,79, líquido R$ 3,06.
- 177.288 request logs hoje; 96% = `POST /api/runtime/event` (132.217) + `/api/terminal/*` (38.523).
- Causa raiz: heartbeat do renderer a cada 1s + evento de início/fim de CADA fetch/XHR +
  clique/foco/console no cliente; no servidor, cada evento gravava em arquivo JSONL e
  dual-write em `runtime_events` (SQLite + Neon/Turso), e cada request HTTP gerava outro evento.
- 2–4 instâncias apesar de max=1: sobreposição de revisões no deploy (nova revisão com
  tag 0% + antiga com tráfego) e reinícios por OOM (>2 GiB), boot ~45s.

## O que mudou no código
- Cliente (`client/src/lib/runtimeMonitor.ts`): telemetria em lote — 1 POST a cada 30s
  ou 50 eventos (erros em até 5s, beacon no unload); heartbeat 60s só com aba visível;
  fetch/XHR só geram evento em erro; console só warn/error; sem clique/foco/mudança.
- Servidor (`server/app.ts`, `server/runtimeMonitor.ts`): endpoint aceita `{events:[...]}`;
  request HTTP só vira evento persistido se status ≥400 ou >2s; log de rotina não grava;
  eventos ruidosos (heartbeat/sucesso/navegação) não gravam em arquivo nem banco;
  heartbeat do servidor 250ms → 30s.
- Terminal: ticker 2s→5s, posições 5s→10s, candles 15s→30s, config/estado 15s→30s,
  logs 2/10s→5/30s, lucro 30s→60s; todos pausam com `document.hidden`.
  StatusBar (db/drive) 10s→60s (React Query já pausa com aba oculta).
- OOM: heap do Node limitado a 1,5 GiB (`scripts/start.mjs`, container de 2 GiB,
  folga para sql.js/WASM); fim da escrita de telemetria por request reduz crescimento
  de `runtime_events` e do JSONL.

## Decisão de billing: manter instance-based (CPU sempre alocada), min=max=1
Request-based (CPU throttling) cobraria menos em idle, MAS o processo precisa de CPU
fora de requests: checkpoint do SQLite no Drive a cada 5 min, réplicas, monitor do
terminal (análise 60s/monitor 5s), marketing automation e WebSockets da Deriv.
Com throttling, esses timers congelam entre requests e a persistência/terminal quebram.
Portanto: manter `--no-cpu-throttling --min-instances=1 --max-instances=1
--cpu=1 --memory=2Gi --concurrency=80`. O ganho vem de cortar requests/CPU, não do billing.

## Eliminar sobreposição de instâncias (operacional, pós-deploy)
O deploy cria revisão nova com tag (0%) e depois promove a 100%; durante a janela há
2 instâncias. Para não pagar revisão antiga parada:
```bash
gcloud run services update-traffic integratesystem-cloud-migration \
  --region southamerica-east1 --to-latest
# listar e apagar revisões antigas sem tráfego (manter a atual + 1 rollback):
gcloud run revisions list --service integratesystem-cloud-migration --region southamerica-east1
gcloud run revisions delete <revisao-antiga> --region southamerica-east1
```
Confirmar config: `gcloud run services describe integratesystem-cloud-migration
--region southamerica-east1 --format='yaml(spec.template.spec,metadata.annotations)'`
(annotations `autoscaling.knative.dev/minScale|maxScale`, `run.googleapis.com/cpu-throttling: "false"`).

## Números esperados (por aba aberta, por dia)
| Fonte | Antes | Depois |
|---|---|---|
| runtime/event | ~132 mil/dia (1/s + 2/fetch) | ≤ ~2,9 mil/dia (1/30s) e ~0 com aba oculta |
| terminal (ticker+posições+candles+logs) | ~38,5 mil/dia | ~40% disso, 0 com aba oculta |
| StatusBar | 17.280/dia | 2.880/dia |
| Total request logs | 177.288/dia | ordem de 10–20 mil/dia |

## Como verificar a queda
1. Cloud Logging: contar por `httpRequest.requestUrl` nas 24h pós-deploy vs 13/12
   (`resource.type="cloud_run_revision"`), principalmente `/api/runtime/event`.
2. Billing: custo bruto diário do Cloud Run deve cair de ~R$ 7,79 para perto do piso
   de 1 instância instance-based 24h (sem sobreposição de revisões).
3. Instâncias: métrica `run.googleapis.com/container/instance_count` deve ficar em 1
   fora da janela curta de deploy; OOM some dos logs (`Memory limit exceeded`).

## Meta dura R$ 50/mês, 12h/dia (Victor, 13/12 14:50) — projeção e decisão final

Calibração pelo observado (preços BRL do SKU, não conversão USD): 1 instância
1 vCPU/2 GiB instance-based 24h ≈ R$ 1,90–2,95/dia (dezembro bruto R$ 36,87 em
~13 dias com sobreposições; hoje parcial R$ 7,79).

| Cenário | Bruto/mês | Líquido/mês (após cota) | Cabe em R$ 50? |
|---|---|---|---|
| Antes (instance-based min=1 24h + polling + sobreposição) | R$ 88–230 (hoje R$ 7,79 parcial) | R$ 55–195 | NÃO |
| Instance-based min=1 24h, sem polling/sobreposição | R$ 57–88 | R$ 24–55 | Borderline, sem folga |
| Request-based min=1 (idle 24h + ativo 12h) | R$ 35–60 | R$ 10–35 | Talvez, sem folga |
| **Request-based min=0, aberto 12h/dia (escolhido)** | **R$ 8–25** | **R$ 0–10** | **SIM, com folga** |

Conta do escolhido: após o corte, ~10–20 mil requests/dia; tempo ativo faturável
estimado 2–6h/dia (concorrência 80 compartilha a instância) a ~R$ 0,000029/s
(CPU+memória ativos) = R$ 0,21–0,63/dia = R$ 6–19/mês + taxa de requests
(~0,5M/mês, dentro dos 2M grátis) + cold starts. A cota gratuita (180k vCPU-s +
360k GiB-s + 2M requests) cobre a maior parte: líquido esperado R$ 0–10/mês.
Fora das 12h de uso: escala a zero, custo zero.

Preservação com min=0/request-based:
- Checkpoint: periódico 5 min enquanto ativo + checkpoint final no SIGTERM
  (scale-to-zero/deploy) implementado em `server/index.ts` (teto 8s).
- Caixa/persistência: estado restaura do checkpoint do Drive no boot (já era assim);
  primeiro acesso após idle paga cold start (~10–45s) — aceitável pelo teto de custo.
- Terminal: com a aba aberta, o polling (5–30s) mantém requests frequentes e o
  monitor roda; com tudo fechado, terminal não opera (não há uso fora das 12h).
- Memória/vCPU: manter 1 vCPU/2 GiB (OOM histórico com menos; memória é ~18% do
  custo ativo, CPU domina — cortar memória não compensa o risco).

Comando para o pai aplicar (não é workflow, é config do serviço):
```bash
gcloud run services update integratesystem-cloud-migration \
  --region southamerica-east1 --cpu-throttling --cpu-boost \
  --min-instances=0 --max-instances=1 --cpu=1 --memory=2Gi --concurrency=80 \
  --startup-probe=httpGet.path=/ready,httpGet.port=8080,initialDelaySeconds=0,periodSeconds=2,timeoutSeconds=3,failureThreshold=90
```


## Boot request-based/min=0: probe HTTP em /ready + startup CPU boost

Causa do "starting" ciclando: com `--cpu-throttling` (request-based), a CPU
só é alocada enquanto há request em andamento, no startup e no shutdown. A
probe padrão é TCP: ela passa assim que o bootstrap abre a porta, o startup
termina para o Cloud Run e o restore do checkpoint (download + validação +
setup) continua em background com CPU limitada quase a zero entre requests —
a instância fica em `starting`, escala a zero e repete.

Correção de configuração (comando acima, sem workflow): probe HTTP em
`/ready` (503 até `appReady`, 200 depois) com janela de 180s
(2s × 90) + `--cpu-boost`. Assim o startup só conclui quando a API está
pronta de verdade e o boost (1 vCPU → 2 vCPU durante o startup e por 10s
depois) cobre restore/setup inteiros. Não usar `/health` na probe: ele é
liveness e responde 200 já no bootstrap.

Custo: continua request-based, min=0, max=1, 1 vCPU/2 GiB, concorrência 80.
O boost cobra a CPU dobrada só nos segundos de cada cold start (ex.: 20s de
boot ≈ 20 vCPU-s extras ≈ fração de centavo por start; mesmo dezenas de
starts/dia ficam em poucos reais/mês, dentro da projeção bruta de
R$ 8–25/mês e do teto de R$ 50/mês para 12h/dia). Fora do uso, escala a
zero e custa zero. Aplicar uma vez no serviço; revisões seguintes herdam a
configuração (o workflow de deploy não sobrescreve probe/boost/escala).
