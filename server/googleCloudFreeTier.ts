type MetricSeries = { points?: Array<{ interval?: { endTime?: string }; value?: { int64Value?: string; doubleValue?: number } }> };

const PROJECT_ID = process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT || "river-clover-517021-b7";
const FREE_TIER_LIMITS = {
  cloudRun: { requests: 2_000_000, cpuSeconds: 180_000, memoryGiBSeconds: 360_000 },
  cloudLogging: { bytes: 50 * 1024 ** 3 },
};

async function getAccessToken(): Promise<string> {
  const response = await fetch(
    "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
    { headers: { "Metadata-Flavor": "Google" }, signal: AbortSignal.timeout(8000) },
  );
  if (!response.ok) throw new Error(`Não foi possível obter identidade de execução do Google Cloud (HTTP ${response.status}).`);
  const body = await response.json() as { access_token?: string };
  if (!body.access_token) throw new Error("O serviço não recebeu token de identidade do Google Cloud.");
  return body.access_token;
}

async function listMetric(token: string, metricType: string, resourceType: string, startTime: string, endTime: string, align = true): Promise<MetricSeries[]> {
  const all: MetricSeries[] = [];
  let pageToken = "";
  do {
    const url = new URL(`https://monitoring.googleapis.com/v3/projects/${encodeURIComponent(PROJECT_ID)}/timeSeries`);
    url.searchParams.set("filter", `metric.type = "${metricType}" AND resource.type = "${resourceType}"`);
    url.searchParams.set("interval.startTime", startTime);
    url.searchParams.set("interval.endTime", endTime);
    url.searchParams.set("pageSize", "10000");
    if (align) {
      url.searchParams.set("aggregation.alignmentPeriod", "3600s");
      url.searchParams.set("aggregation.perSeriesAligner", "ALIGN_SUM");
    }
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(12000) });
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 500);
      throw new Error(`Cloud Monitoring recusou a consulta de ${metricType} (HTTP ${response.status}): ${detail}`);
    }
    const body = await response.json() as { timeSeries?: MetricSeries[]; nextPageToken?: string };
    all.push(...(body.timeSeries || []));
    pageToken = body.nextPageToken || "";
  } while (pageToken);
  return all;
}

function numericValue(value: any): number {
  const parsed = Number(value?.int64Value ?? value?.doubleValue ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function sumDelta(series: MetricSeries[]): number | null {
  if (!series.length) return null;
  let total = 0;
  let count = 0;
  for (const item of series) for (const point of item.points || []) {
    total += numericValue(point.value);
    count += 1;
  }
  return count ? total : null;
}

function sumLatestGauge(series: MetricSeries[]): number | null {
  if (!series.length) return null;
  let total = 0;
  let count = 0;
  for (const item of series) {
    const latest = [...(item.points || [])].sort((a, b) => String(b.interval?.endTime || "").localeCompare(String(a.interval?.endTime || "")))[0];
    if (latest) { total += numericValue(latest.value); count += 1; }
  }
  return count ? total : null;
}

function metricResult(value: number | null, limit: number, unit: string) {
  if (value === null) return { available: false, used: null, limit, unit, percent: null, remainingInProject: null, level: "sem_dados" };
  const percent = value / limit * 100;
  return {
    available: true,
    used: value,
    limit,
    unit,
    percent: Number(percent.toFixed(2)),
    remainingInProject: Math.max(0, limit - value),
    level: percent >= 100 ? "excedido" : percent >= 90 ? "critico" : percent >= 80 ? "alto" : percent >= 50 ? "atencao" : "normal",
  };
}

export async function getCloudFreeTierUsage() {
  const token = await getAccessToken();
  const now = new Date();
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const startTime = monthStart.toISOString();
  const endTime = now.toISOString();

  const [requests, cpu, memory, logging] = await Promise.all([
    listMetric(token, "run.googleapis.com/request_count", "cloud_run_revision", startTime, endTime),
    listMetric(token, "run.googleapis.com/container/cpu/allocation_time", "cloud_run_revision", startTime, endTime),
    listMetric(token, "run.googleapis.com/container/memory/allocation_time", "cloud_run_revision", startTime, endTime),
    listMetric(token, "logging.googleapis.com/billing/monthly_bytes_ingested", "global", startTime, endTime, false),
  ]);

  const cloudRun = {
    requests: metricResult(sumDelta(requests), FREE_TIER_LIMITS.cloudRun.requests, "requests"),
    cpu: metricResult(sumDelta(cpu), FREE_TIER_LIMITS.cloudRun.cpuSeconds, "vCPU-segundos"),
    memory: metricResult(sumDelta(memory), FREE_TIER_LIMITS.cloudRun.memoryGiBSeconds, "GiB-segundos"),
    billingMode: "request-based",
    service: process.env.K_SERVICE || "integratesystem-cloud-migration",
  };
  const loggingBytes = sumLatestGauge(logging);
  const cloudLogging = metricResult(loggingBytes, FREE_TIER_LIMITS.cloudLogging.bytes, "bytes");

  return {
    ok: true,
    status: [cloudRun.requests, cloudRun.cpu, cloudRun.memory, cloudLogging].every((item) => item.available) ? "connected" : "partial",
    projectId: PROJECT_ID,
    scope: "project_only",
    accountWideCoverage: false,
    monthStart: startTime,
    measuredAt: now.toISOString(),
    dataDelay: {
      cloudRun: "As métricas do Cloud Run podem atrasar até aproximadamente 2 minutos.",
      cloudLogging: "A métrica mensal de ingestão de logs pode atrasar até aproximadamente 100 minutos.",
    },
    freeTier: {
      cloudRun,
      cloudLogging: { bytes: cloudLogging, gibibytesUsed: loggingBytes === null ? null : Number((loggingBytes / 1024 ** 3).toFixed(3)) },
    },
    technicalQuotas: {
      status: "separate_not_connected",
      description: "Cotas de API e limites de recursos são acompanhados separadamente e não são usados para calcular franquia gratuita.",
    },
    limitations: [
      "A franquia do Cloud Run é agregada pela conta de faturamento. Esta leitura cobre somente este projeto; outros projetos vinculados à mesma conta não estão somados.",
      "A margem do Cloud Run é teórica para este projeto antes de considerar o consumo de outros projetos da conta de faturamento.",
      "O painel não bloqueia serviços nem impede cobranças; os alertas de orçamento continuam sendo a proteção financeira complementar.",
    ],
  };
}
