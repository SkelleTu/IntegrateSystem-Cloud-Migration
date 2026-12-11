// Final serialized build: Secret Manager, Artifact Registry, Cloud Build, Cloud Run, Logging and technical quotas.
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, ArrowUpRight, CheckCircle2, Cloud, Gauge, ShieldCheck, Wallet, Wrench } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

const project = "river-clover-517021-b7";
const billing = "0154B3-CC3C5E-DE9A6C";

const services = [
  { name: "Cloud Run", detail: "Serviço da Aura System em execução · cobrança por solicitação", state: "Ativo", ok: true, url: `https://console.cloud.google.com/run?project=${project}` },
  { name: "Artifact Registry", detail: "Repositório de imagens do Cloud Run; tamanho instantâneo monitorado separadamente", state: "Monitorado", ok: true, url: `https://console.cloud.google.com/artifacts?project=${project}` },
  { name: "Cloud Storage", detail: "Bucket de exportação ainda não criado; franquia regional não aplicável sem bucket elegível", state: "Não provisionado", ok: false, url: `https://console.cloud.google.com/storage/browser?project=${project}` },
  { name: "Cloud SQL", detail: "Nenhuma instância criada; sem consumo de instância neste projeto", state: "Não provisionado", ok: false, url: `https://console.cloud.google.com/sql/instances?project=${project}` },
  { name: "Cloud Scheduler", detail: "Nenhuma rotina de transferência criada", state: "Não provisionado", ok: false, url: `https://console.cloud.google.com/cloudscheduler?project=${project}` },
  { name: "Secret Manager", detail: "Versões ativas e franquia gratuita monitoradas pela API", state: "Monitorado", ok: true, url: `https://console.cloud.google.com/security/secret-manager?project=${project}` },
  { name: "Cloud Build", detail: "Minutos de builds do pool padrão monitorados pela API; outros projetos da conta não estão somados", state: "Monitorado", ok: true, url: `https://console.cloud.google.com/cloud-build/builds?project=${project}` },
];

type Metric = { available: boolean; used: number | null; limit: number; unit: string; percent: number | null; remainingInProject: number | null; level: string };
type Usage = {
  ok: boolean; status: string; projectId: string; scope: string; accountWideCoverage: boolean; monthStart: string; measuredAt: string;
  freeTier: { cloudRun: { requests: Metric; cpu: Metric; memory: Metric; billingMode: string; service: string }; cloudLogging: { bytes: Metric; gibibytesUsed: number | null }; cloudBuild: { metric: Metric; includedBuilds: number; excludedMachineTypes: number; scope: string; note: string } | { metric: Metric; error: string }; artifactRegistry: { storageSnapshot: Metric; gibibytesNow: number | null; note: string }; secretManager: { metric: Metric; secrets: number | null; activeVersions: number | null; error?: string } };
  technicalQuotas: { status: string; items: Array<{ service: string; location: string; quota: string; used: number; limit: number | null; percent: number | null }>; description: string; error?: string }; limitations: string[];
};

async function fetchUsage(): Promise<Usage> {
  const response = await fetch("/api/cloud/free-tier", { credentials: "same-origin", cache: "no-store" });
  const body = await response.json();
  if (!response.ok) throw new Error(body.message || "Não foi possível consultar as métricas oficiais.");
  return body;
}

function fmt(value: number | null, unit: string) {
  if (value === null) return "Sem dados";
  if (unit === "requests") return Math.round(value).toLocaleString("pt-BR");
  if (unit === "bytes") return `${(value / 1024 ** 3).toFixed(3)} GiB`;
  return value.toLocaleString("pt-BR", { maximumFractionDigits: 2 });
}

function stateLabel(level: string) {
  return level === "excedido" ? "Limite atingido" : level === "critico" ? "Crítico · 90%" : level === "alto" ? "Alto · 80%" : level === "atencao" ? "Atenção · 50%" : level === "normal" ? "Dentro do limite" : "Métrica indisponível";
}

function UsageMetric({ title, metric, unitLabel }: { title: string; metric: Metric; unitLabel: string }) {
  const percent = metric.percent ?? 0;
  const color = percent >= 90 ? "bg-red-400" : percent >= 80 ? "bg-orange-400" : percent >= 50 ? "bg-amber-300" : "bg-emerald-400";
  return (
    <div className="rounded-xl border border-white/8 bg-white/[0.025] p-3 space-y-2">
      <div className="flex items-start justify-between gap-2">
        <p className="text-xs font-bold text-zinc-100">{title}</p>
        <span className={`rounded-full border px-2 py-1 text-[9px] font-bold ${metric.available ? "border-cyan-300/15 text-cyan-100" : "border-amber-300/15 text-amber-200"}`}>{stateLabel(metric.level)}</span>
      </div>
      <div className="flex items-baseline gap-1.5">
        <span className="text-xl font-black tabular-nums text-white">{fmt(metric.used, metric.unit)}</span>
        <span className="text-[10px] text-zinc-500">/ {fmt(metric.limit, metric.unit)} {unitLabel}</span>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-white/10">
        <div className={`h-full rounded-full ${color}`} style={{ width: `${Math.min(100, percent)}%` }} />
      </div>
      <p className="text-[10px] text-zinc-500">{metric.percent === null ? "Aguardando série temporal oficial" : `${metric.percent.toLocaleString("pt-BR")}% do limite de referência · margem deste projeto: ${fmt(metric.remainingInProject, metric.unit)}`}</p>
    </div>
  );
}

function ExternalLink({ href }: { href: string }) {
  return <a href={href} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-[11px] font-semibold text-cyan-200 hover:text-white">Abrir no Google Cloud <ArrowUpRight className="h-3 w-3" /></a>;
}

export function CloudInfrastructurePanel() {
  const { data, isLoading, isError, error, dataUpdatedAt } = useQuery<Usage>({
    queryKey: ["/api/cloud/free-tier"], queryFn: fetchUsage, refetchInterval: 60000, retry: 1,
  });

  return (
    <section className="space-y-4">
      <div className="flex flex-col gap-1">
        <p className="text-[9px] font-black uppercase tracking-[0.3em] text-cyan-300/60">Google Cloud · gestão de infraestrutura</p>
        <h2 className="text-lg font-black text-white">Consumo, franquias e custos</h2>
        <p className="max-w-3xl text-xs leading-relaxed text-zinc-500">Franquias gratuitas, cotas técnicas e orçamento financeiro ficam separados e também são apresentados em conjunto nesta central.</p>
      </div>

      <Card className="border-cyan-400/15 bg-black/35 backdrop-blur-xl">
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2 text-sm"><Gauge className="h-4 w-4 text-cyan-300" />1 · Franquias gratuitas — prioridade máxima</CardTitle>
          <CardDescription className="text-xs text-zinc-500">Leitura automática das métricas oficiais do Google Cloud para o mês atual. Atualização a cada minuto.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {isLoading && <p className="text-xs text-zinc-400">Conectando ao Cloud Monitoring...</p>}
          {isError && <div className="rounded-lg border border-red-300/15 bg-red-300/5 p-3 text-xs text-red-200">Medição indisponível: {(error as Error).message}</div>}
          {data && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-zinc-500">
                <span>Projeto: {data.projectId} · início do mês: {new Date(data.monthStart).toLocaleDateString("pt-BR")}</span>
                <span className={data.status === "connected" ? "text-emerald-300" : "text-amber-200"}>{data.status === "connected" ? "Métricas conectadas" : "Conexão parcial"}</span>
              </div>
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
                <UsageMetric title="Cloud Run · solicitações" metric={data.freeTier.cloudRun.requests} unitLabel="solicitações/mês" />
                <UsageMetric title="Cloud Run · CPU" metric={data.freeTier.cloudRun.cpu} unitLabel="vCPU-s/mês" />
                <UsageMetric title="Cloud Run · memória" metric={data.freeTier.cloudRun.memory} unitLabel="GiB-s/mês" />
                <UsageMetric title="Cloud Logging · ingestão" metric={data.freeTier.cloudLogging.bytes} unitLabel="50 GiB/mês" />
                <UsageMetric title="Cloud Build · minutos" metric={data.freeTier.cloudBuild.metric} unitLabel="2.500 min/mês" />
                <UsageMetric title="Artifact Registry · tamanho atual" metric={data.freeTier.artifactRegistry.storageSnapshot} unitLabel="0,5 GiB de referência" />
                <UsageMetric title="Secret Manager · versões ativas" metric={data.freeTier.secretManager.metric} unitLabel="6 versões ativas" />
              </div>
              <div className="rounded-lg border border-amber-300/15 bg-amber-300/5 p-3 text-[10px] leading-relaxed text-amber-100/90">
                <AlertTriangle className="mr-1 inline h-3.5 w-3.5" />
                Cobertura parcial por projeto: Cloud Run, Cloud Build, Artifact Registry e Secret Manager são agregados pela conta de faturamento. O painel mede este projeto, não soma outros projetos e não representa o saldo global garantido. Artifact Registry é uma leitura instantânea de tamanho; Secret Manager mostra versões ativas no momento; Cloud Logging pode atrasar.
              </div>
              <p className="text-[10px] text-zinc-600">Última leitura: {new Date(data.measuredAt).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" })} · atualização da tela: {dataUpdatedAt ? new Date(dataUpdatedAt).toLocaleTimeString("pt-BR") : "—"}</p>
            </>
          )}
          <ExternalLink href={`https://console.cloud.google.com/monitoring/metrics-explorer?project=${project}`} />
        </CardContent>
      </Card>

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
        <Card className="border-violet-400/15 bg-black/35 backdrop-blur-xl">
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2 text-sm"><Wrench className="h-4 w-4 text-violet-300" />2 · Cotas técnicas — área independente</CardTitle>
            <CardDescription className="text-xs text-zinc-500">Limites de APIs, concorrência e capacidade por serviço. Não são franquias gratuitas nem valores de faturamento.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            {data?.technicalQuotas?.status === "connected" ? <div className="space-y-2">{data.technicalQuotas.items.map((item, index) => <div key={item.service + item.quota + index} className="flex items-center justify-between gap-3 border-b border-white/5 pb-2 last:border-0"><div className="min-w-0"><p className="truncate text-[10px] font-bold text-zinc-200">{item.service}</p><p className="truncate text-[9px] text-zinc-500">{item.quota} · {item.location}</p></div><p className="shrink-0 text-[10px] tabular-nums text-violet-100">{item.percent === null || item.limit === null ? String(item.used) : item.percent + "% · " + item.used + "/" + item.limit}</p></div>)}</div> : <p className="text-xs text-amber-200">{data ? "Métricas de cota técnica ainda não retornaram séries para este projeto. O painel mantém essa área separada e não inventa percentuais." : "Conectando às cotas técnicas..."}</p>}
            <p className="text-[10px] text-zinc-500">{data?.technicalQuotas?.description || "Aguardando consulta de cotas técnicas."}</p>
            <ExternalLink href={`https://console.cloud.google.com/iam-admin/quotas?project=${project}`} />
          </CardContent>
        </Card>

        <Card className="border-emerald-400/15 bg-black/35 backdrop-blur-xl">
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2 text-sm"><Wallet className="h-4 w-4 text-emerald-300" />3 · Custos e orçamento</CardTitle>
            <CardDescription className="text-xs text-zinc-500">Camada financeira complementar. Não representa o consumo das franquias.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="rounded-xl border border-white/5 bg-white/[0.02] p-3"><p className="text-[9px] uppercase tracking-widest text-zinc-500">Referência mensal</p><p className="mt-1 text-2xl font-black text-white">R$ 40,00</p><p className="text-[10px] text-zinc-500">Orçamento informativo; não é bloqueio automático de cobranças.</p></div>
            {[{p:"50%",v:"R$ 20,00",c:"Primeiro aviso"},{p:"80%",v:"R$ 32,00",c:"Atenção"},{p:"100%",v:"R$ 40,00",c:"Orçamento atingido"}].map((x) => (
              <div key={x.p} className="flex items-center justify-between gap-2 border-b border-white/5 pb-2 last:border-0 last:pb-0">
                <div><p className="text-xs font-bold text-zinc-200">{x.p}</p><p className="text-[10px] text-zinc-500">{x.c}</p></div><p className="text-sm font-black tabular-nums text-cyan-100">{x.v}</p>
              </div>
            ))}
            <p className="text-[10px] leading-relaxed text-zinc-500">Alertas de orçamento medem custo acumulado e podem ter atraso de faturamento.</p>
            <ExternalLink href={`https://console.cloud.google.com/billing/${billing}/budgets?project=${project}`} />
          </CardContent>
        </Card>
      </div>

      <Card className="border-white/8 bg-black/35 backdrop-blur-xl">
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2 text-sm"><Cloud className="h-4 w-4 text-cyan-300" />4 · Serviços e infraestrutura do projeto</CardTitle>
          <CardDescription className="text-xs text-zinc-500">Estado conhecido dos recursos. API habilitada não significa recurso provisionado nem franquia consumida.</CardDescription>
        </CardHeader>
        <CardContent className="grid grid-cols-1 gap-2 md:grid-cols-2 xl:grid-cols-3">
          {services.map((service) => (
            <div key={service.name} className="rounded-xl border border-white/5 bg-white/[0.02] p-3">
              <div className="flex items-center justify-between gap-2"><p className="text-xs font-bold text-zinc-200">{service.name}</p>{service.ok ? <CheckCircle2 className="h-4 w-4 text-emerald-300" /> : <AlertTriangle className="h-4 w-4 text-amber-300" />}</div>
              <p className="mt-1 text-[10px] leading-relaxed text-zinc-500">{service.detail}</p>
              <div className="mt-2 flex items-center justify-between gap-2"><span className={`text-[9px] font-black uppercase tracking-wider ${service.ok ? "text-emerald-300" : "text-amber-300"}`}>{service.state}</span><a href={service.url} target="_blank" rel="noreferrer" className="text-[10px] font-semibold text-cyan-200 hover:text-white">Detalhes ↗</a></div>
            </div>
          ))}
        </CardContent>
      </Card>

      <div className="flex items-start gap-2 text-[10px] leading-relaxed text-zinc-600"><ShieldCheck className="h-3.5 w-3.5 shrink-0" />A central não bloqueia serviços nem impede cobranças. Os avisos de franquia são preventivos; o orçamento global permanece como proteção financeira complementar.</div>
    </section>
  );
}
