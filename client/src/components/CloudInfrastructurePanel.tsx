import { Activity, AlertTriangle, ArrowUpRight, CheckCircle2, Cloud, Gauge, ShieldCheck, Wallet } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

const project = "river-clover-517021-b7";
const billing = "0154B3-CC3C5E-DE9A6C";

const services = [
  { name: "Cloud Run", detail: "Serviço da Aura System em execução", state: "Ativo", ok: true, url: `https://console.cloud.google.com/run?project=${project}` },
  { name: "Cloud Storage", detail: "Bucket de exportação ainda não criado", state: "Não configurado", ok: false, url: `https://console.cloud.google.com/storage/browser?project=${project}` },
  { name: "Cloud SQL", detail: "Nenhuma instância criada", state: "Não criado", ok: false, url: `https://console.cloud.google.com/sql/instances?project=${project}` },
  { name: "Cloud Scheduler", detail: "Nenhuma rotina de transferência criada", state: "Não configurado", ok: false, url: `https://console.cloud.google.com/cloudscheduler?project=${project}` },
  { name: "Secret Manager", detail: "Segredo de ambiente da aplicação ativo", state: "Configurado", ok: true, url: `https://console.cloud.google.com/security/secret-manager?project=${project}` },
  { name: "Cloud Build", detail: "API habilitada; execução de build deve ser conferida", state: "API habilitada", ok: true, url: `https://console.cloud.google.com/cloud-build/builds?project=${project}` },
];

const freeTierProducts = [
  { name: "Cloud Run", note: "CPU, memória, requisições e tráfego" },
  { name: "Cloud Storage", note: "Armazenamento, operações e tráfego" },
  { name: "Cloud SQL", note: "Sem instância criada neste projeto" },
  { name: "Cloud Build", note: "Minutos de build" },
  { name: "Logging e Monitoring", note: "Ingestão, retenção e métricas" },
];

function ExternalLink({ href }: { href: string }) {
  return <a href={href} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-[11px] font-semibold text-cyan-200 hover:text-white">Abrir no Google Cloud <ArrowUpRight className="h-3 w-3" /></a>;
}

export function CloudInfrastructurePanel() {
  return (
    <section className="space-y-4">
      <div className="flex flex-col gap-1">
        <p className="text-[9px] font-black uppercase tracking-[0.3em] text-cyan-300/60">Google Cloud · gestão de infraestrutura</p>
        <h2 className="text-lg font-black text-white">Consumo, franquias e custos</h2>
        <p className="max-w-3xl text-xs leading-relaxed text-zinc-500">Visão separada dos bancos de dados. Os percentuais de franquia só serão exibidos quando houver uma métrica oficial e verificável para cada produto.</p>
      </div>

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-3">
        <Card className="border-cyan-400/15 bg-black/35 backdrop-blur-xl xl:col-span-2">
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2 text-sm"><Gauge className="h-4 w-4 text-cyan-300" />Franquias gratuitas por serviço</CardTitle>
            <CardDescription className="text-xs text-zinc-500">Acompanhamento por produto; não existe um percentual único que represente toda a conta Google Cloud.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            {freeTierProducts.map((item) => (
              <div key={item.name} className="flex flex-col gap-2 rounded-xl border border-white/5 bg-white/[0.02] p-3 sm:flex-row sm:items-center sm:justify-between">
                <div><p className="text-xs font-bold text-zinc-200">{item.name}</p><p className="mt-0.5 text-[10px] text-zinc-500">{item.note}</p></div>
                <div className="flex items-center gap-2 self-start sm:self-center"><span className="rounded-full border border-amber-300/15 bg-amber-300/5 px-2.5 py-1 text-[10px] font-bold text-amber-200">Métrica não conectada</span><span className="min-w-16 text-right text-xs font-black text-zinc-400">— %</span></div>
              </div>
            ))}
            <div className="flex items-start gap-2 rounded-lg border border-amber-300/15 bg-amber-300/5 p-3 text-[11px] leading-relaxed text-amber-100/80">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              A integração ainda não recebe o uso oficial das franquias por produto. Por isso, não há barras ou percentuais fictícios. Consulte as cotas e métricas oficiais no Google Cloud.
            </div>
            <ExternalLink href={`https://console.cloud.google.com/iam-admin/quotas?project=${project}`} />
          </CardContent>
        </Card>

        <Card className="border-emerald-400/15 bg-black/35 backdrop-blur-xl">
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2 text-sm"><Wallet className="h-4 w-4 text-emerald-300" />Alertas globais de custos</CardTitle>
            <CardDescription className="text-xs text-zinc-500">Orçamento informativo mensal configurado no faturamento.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="rounded-xl border border-white/5 bg-white/[0.02] p-3"><p className="text-[9px] uppercase tracking-widest text-zinc-500">Referência mensal</p><p className="mt-1 text-2xl font-black text-white">R$ 40,00</p><p className="text-[10px] text-zinc-500">Não é bloqueio automático de cobranças.</p></div>
            {[{p:"50%",v:"R$ 20,00",c:"Primeiro aviso"},{p:"80%",v:"R$ 32,00",c:"Atenção"},{p:"100%",v:"R$ 40,00",c:"Orçamento atingido"}].map((x) => (
              <div key={x.p} className="flex items-center justify-between gap-2 border-b border-white/5 pb-2 last:border-0 last:pb-0">
                <div><p className="text-xs font-bold text-zinc-200">{x.p}</p><p className="text-[10px] text-zinc-500">{x.c}</p></div><p className="text-sm font-black tabular-nums text-cyan-100">{x.v}</p>
              </div>
            ))}
            <p className="text-[10px] leading-relaxed text-zinc-500">Estes alertas medem custo acumulado, não o consumo das franquias gratuitas. O processamento do faturamento pode ter atraso.</p>
            <ExternalLink href={`https://console.cloud.google.com/billing/${billing}/budgets?project=${project}`} />
          </CardContent>
        </Card>
      </div>

      <Card className="border-white/8 bg-black/35 backdrop-blur-xl">
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2 text-sm"><Cloud className="h-4 w-4 text-cyan-300" />Serviços e infraestrutura do projeto</CardTitle>
          <CardDescription className="text-xs text-zinc-500">Situação conhecida dos recursos da migração para Google Cloud. A habilitação de uma API não significa que exista um recurso provisionado.</CardDescription>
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

      <div className="flex items-start gap-2 text-[10px] leading-relaxed text-zinc-600"><ShieldCheck className="h-3.5 w-3.5 shrink-0" />A central é somente informativa. Ela não altera cotas, não ativa serviços pagos e não impede cobranças. A disponibilidade de métricas depende das permissões e APIs de cada produto.</div>
    </section>
  );
}
