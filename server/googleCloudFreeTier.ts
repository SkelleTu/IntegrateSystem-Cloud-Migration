type MetricSeries = {
  metric?: { labels?: Record<string, string> };
  resource?: { labels?: Record<string, string> };
  points?: Array<{ interval?: { endTime?: string }; value?: { int64Value?: string; doubleValue?: number } }>;
};
const PROJECT_ID = process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT || "river-clover-517021-b7";
const FREE_TIER_LIMITS = {
  cloudRun: { requests: 2_000_000, cpuSeconds: 180_000, memoryGiBSeconds: 360_000 },
  cloudLogging: { bytes: 50 * 1024 ** 3 },
  cloudBuild: { buildMinutes: 2_500 },
  artifactRegistry: { bytes: 0.5 * 1024 ** 3 },
  secretManager: { activeVersions: 6 },
};
async function getAccessToken(): Promise<string> {
  const response = await fetch("http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token", {
    headers: { "Metadata-Flavor": "Google" }, signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error("Não foi possível obter identidade de execução do Google Cloud (HTTP " + response.status + ").");
  const body = await response.json() as { access_token?: string };
  if (!body.access_token) throw new Error("O serviço não recebeu token de identidade do Google Cloud.");
  return body.access_token;
}
async function listMetric(token: string, metricType: string, resourceType: string, startTime: string, endTime: string, align = true): Promise<MetricSeries[]> {
  const all: MetricSeries[] = [];
  let pageToken = "";
  do {
    const url = new URL("https://monitoring.googleapis.com/v3/projects/" + encodeURIComponent(PROJECT_ID) + "/timeSeries");
    url.searchParams.set("filter", 'metric.type = "' + metricType + '" AND resource.type = "' + resourceType + '"');
    url.searchParams.set("interval.startTime", startTime);
    url.searchParams.set("interval.endTime", endTime);
    url.searchParams.set("pageSize", "10000");
    if (align) {
      url.searchParams.set("aggregation.alignmentPeriod", "3600s");
      url.searchParams.set("aggregation.perSeriesAligner", "ALIGN_SUM");
    }
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const response = await fetch(url, { headers: { Authorization: "Bearer " + token }, signal: AbortSignal.timeout(12000) });
    if (!response.ok) throw new Error("Cloud Monitoring recusou " + metricType + " (HTTP " + response.status + "): " + (await response.text()).slice(0, 500));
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
  let total = 0, count = 0;
  for (const item of series) for (const point of item.points || []) { total += numericValue(point.value); count += 1; }
  return count ? total : null;
}
function latestValues(series: MetricSeries[]) {
  return series.map((item) => {
    const point = [...(item.points || [])].sort((a, b) => String(b.interval?.endTime || "").localeCompare(String(a.interval?.endTime || "")))[0];
    return point ? { value: numericValue(point.value), metricLabels: item.metric?.labels || {}, resourceLabels: item.resource?.labels || {} } : null;
  }).filter((item): item is NonNullable<typeof item> => Boolean(item));
}
function sumLatestGauge(series: MetricSeries[]): number | null {
  const values = latestValues(series);
  return values.length ? values.reduce((sum, item) => sum + item.value, 0) : null;
}
function metricResult(value: number | null, limit: number, unit: string) {
  if (value === null) return { available: false, used: null, limit, unit, percent: null, remainingInProject: null, level: "sem_dados" };
  const percent = value / limit * 100;
  return {
    available: true, used: value, limit, unit, percent: Number(percent.toFixed(2)),
    remainingInProject: Math.max(0, limit - value),
    level: percent >= 100 ? "excedido" : percent >= 90 ? "critico" : percent >= 80 ? "alto" : percent >= 50 ? "atencao" : "normal",
  };
}
async function getSecretManagerUsage(token: string) {
  let pageToken = "";
  const secrets: Array<{ name: string }> = [];
  do {
    const url = new URL("https://secretmanager.googleapis.com/v1/projects/" + encodeURIComponent(PROJECT_ID) + "/secrets");
    url.searchParams.set("pageSize", "1000");
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const response = await fetch(url, { headers: { Authorization: "Bearer " + token }, signal: AbortSignal.timeout(12000) });
    if (!response.ok) throw new Error("Secret Manager API recusou a consulta (HTTP " + response.status + "): " + (await response.text()).slice(0, 400));
    const body = await response.json() as { secrets?: Array<{ name: string }>; nextPageToken?: string };
    secrets.push(...(body.secrets || []));
    pageToken = body.nextPageToken || "";
  } while (pageToken);
  let activeVersions = 0;
  for (let i = 0; i < secrets.length; i += 5) {
    const group = secrets.slice(i, i + 5);
    const counts = await Promise.all(group.map(async (secret) => {
      let tokenPage = "", count = 0;
      do {
        const url = new URL("https://secretmanager.googleapis.com/v1/" + secret.name + "/versions");
        url.searchParams.set("pageSize", "1000");
        if (tokenPage) url.searchParams.set("pageToken", tokenPage);
        const response = await fetch(url, { headers: { Authorization: "Bearer " + token }, signal: AbortSignal.timeout(12000) });
        if (!response.ok) throw new Error("Não foi possível consultar versões do Secret Manager (HTTP " + response.status + ").");
        const body = await response.json() as { versions?: Array<{ state?: string }>; nextPageToken?: string };
        count += (body.versions || []).filter(version => version.state === "ENABLED").length;
        tokenPage = body.nextPageToken || "";
      } while (tokenPage);
      return count;
    }));
    activeVersions += counts.reduce((sum, count) => sum + count, 0);
  }
  return { metric: metricResult(activeVersions, FREE_TIER_LIMITS.secretManager.activeVersions, "versões ativas"), secrets: secrets.length, activeVersions };
}
async function getCloudBuildUsage(token: string, monthStart: Date, now: Date) {
  let pageToken = "", totalSeconds = 0, includedBuilds = 0, excludedMachineTypes = 0, pages = 0;
  do {
    const url = new URL("https://cloudbuild.googleapis.com/v1/projects/" + encodeURIComponent(PROJECT_ID) + "/builds");
    url.searchParams.set("pageSize", "1000");
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const response = await fetch(url, { headers: { Authorization: "Bearer " + token }, signal: AbortSignal.timeout(12000) });
    if (!response.ok) throw new Error("Cloud Build API recusou a consulta (HTTP " + response.status + "): " + (await response.text()).slice(0, 400));
    const body = await response.json() as { builds?: Array<any>; nextPageToken?: string };
    const builds = body.builds || [];
    for (const build of builds) {
      const start = Date.parse(build.startTime || "");
      if (!Number.isFinite(start) || start < monthStart.getTime()) continue;
      const end = Date.parse(build.finishTime || "") || now.getTime();
      if (end <= monthStart.getTime()) continue;
      const poolName = String(build.options?.pool?.name || "");
      const machineType = String(build.options?.machineType || "E2_STANDARD_2").toUpperCase();
      if (poolName || !["E2_STANDARD_2", "UNSPECIFIED"].includes(machineType)) { excludedMachineTypes += 1; continue; }
      totalSeconds += Math.max(0, end - Math.max(start, monthStart.getTime())) / 1000;
      includedBuilds += 1;
    }
    pageToken = body.nextPageToken || "";
    pages += 1;
  } while (pageToken && pages < 20);
  return {
    metric: metricResult(totalSeconds / 60, FREE_TIER_LIMITS.cloudBuild.buildMinutes, "minutos de build"),
    includedBuilds, excludedMachineTypes, scope: "project_only",
    note: "Conta builds deste projeto no pool padrão E2_STANDARD_2; outros projetos da conta de faturamento não estão somados.",
  };
}
async function getTechnicalQuotas(token: string, now: Date) {
  const start = new Date(now.getTime() - 3 * 60 * 60 * 1000).toISOString(), end = now.toISOString();
  const [usageSeries, limitSeries] = await Promise.all([
    listMetric(token, "serviceruntime.googleapis.com/quota/allocation/usage", "consumer_quota", start, end, false),
    listMetric(token, "serviceruntime.googleapis.com/quota/limit", "consumer_quota", start, end, false),
  ]);
  const baseKey = (item: { metricLabels: Record<string,string>; resourceLabels: Record<string,string> }) =>
    [
      item.resourceLabels.service || item.resourceLabels.service_name || "",
      item.resourceLabels.location || "",
      item.metricLabels.quota_metric || item.metricLabels.limit_name || "",
    ].join("|");
  const exactKey = (item: { metricLabels: Record<string,string>; resourceLabels: Record<string,string> }) =>
    baseKey(item) + "|" + (item.metricLabels.limit_name || "");
  const limitValues = latestValues(limitSeries);
  const exactLimits = new Map(limitValues.map(item => [exactKey(item), item.value]));
  const baseLimits = new Map<string, number>();
  for (const item of limitValues) {
    const key = baseKey(item);
    baseLimits.set(key, Math.max(baseLimits.get(key) || 0, item.value));
  }
  const usageValues = latestValues(usageSeries);
  const items = usageValues.map((item) => {
    const limit = exactLimits.get(exactKey(item)) ?? baseLimits.get(baseKey(item));
    return limit === undefined ? null : {
      service: item.resourceLabels.service || item.resourceLabels.service_name || "API não identificada",
      location: item.resourceLabels.location || "global",
      quota: item.metricLabels.quota_metric || item.metricLabels.limit_name || "Cota técnica",
      used: item.value, limit,
      percent: limit > 0 ? Number((item.value / limit * 100).toFixed(1)) : null,
    };
  }).filter((item): item is NonNullable<typeof item> => Boolean(item))
   .sort((a, b) => (b.percent ?? -1) - (a.percent ?? -1)).slice(0, 12);
  return {
    status: items.length ? "connected" : usageValues.length ? "partial" : "no_data",
    items,
    description: "Cotas de API e limites de capacidade, independentes das franquias gratuitas.",
    diagnostics: {
      usageSeries: usageValues.length,
      limitSeries: limitValues.length,
      usageSample: usageValues[0] ? { metric: usageValues[0].metricLabels, resource: usageValues[0].resourceLabels } : null,
      limitSample: limitValues[0] ? { metric: limitValues[0].metricLabels, resource: limitValues[0].resourceLabels } : null,
    },
  };
}

export async function getCloudFreeTierUsage() {
  const token = await getAccessToken(), now = new Date();
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const startTime = monthStart.toISOString(), endTime = now.toISOString();
  const [requests, cpu, memory, logging, artifactRegistry, buildResult, quotaResult, secretResult] = await Promise.all([
    listMetric(token, "run.googleapis.com/request_count", "cloud_run_revision", startTime, endTime),
    listMetric(token, "run.googleapis.com/container/cpu/allocation_time", "cloud_run_revision", startTime, endTime),
    listMetric(token, "run.googleapis.com/container/memory/allocation_time", "cloud_run_revision", startTime, endTime),
    listMetric(token, "logging.googleapis.com/billing/monthly_bytes_ingested", "global", startTime, endTime, false),
    listMetric(token, "artifactregistry.googleapis.com/repository/size", "artifactregistry.googleapis.com/Repository", new Date(now.getTime() - 2 * 60 * 60 * 1000).toISOString(), endTime, false).catch(() => []),
    getCloudBuildUsage(token, monthStart, now).then(value => ({ ok: true as const, value })).catch(error => ({ ok: false as const, error: String(error) })),
    getTechnicalQuotas(token, now).then(value => ({ ok: true as const, value })).catch(error => ({ ok: false as const, error: String(error) })),
    getSecretManagerUsage(token).then(value => ({ ok: true as const, value })).catch(error => ({ ok: false as const, error: String(error) })),
  ]);
  const cloudRun = {
    requests: metricResult(sumDelta(requests), FREE_TIER_LIMITS.cloudRun.requests, "requests"),
    cpu: metricResult(sumDelta(cpu), FREE_TIER_LIMITS.cloudRun.cpuSeconds, "vCPU-segundos"),
    memory: metricResult(sumDelta(memory), FREE_TIER_LIMITS.cloudRun.memoryGiBSeconds, "GiB-segundos"),
    billingMode: "request-based", service: process.env.K_SERVICE || "integratesystem-cloud-migration",
  };
  const loggingBytes = sumLatestGauge(logging), artifactBytes = sumLatestGauge(artifactRegistry);
  const cloudLogging = metricResult(loggingBytes, FREE_TIER_LIMITS.cloudLogging.bytes, "bytes");
  const artifactSnapshot = metricResult(artifactBytes, FREE_TIER_LIMITS.artifactRegistry.bytes, "bytes");
  return {
    ok: true,
    status: [cloudRun.requests, cloudRun.cpu, cloudRun.memory, cloudLogging].every(item => item.available) ? "connected" : "partial",
    projectId: PROJECT_ID, scope: "project_only", accountWideCoverage: false,
    monthStart: startTime, measuredAt: now.toISOString(),
    dataDelay: {
      cloudRun: "As métricas do Cloud Run podem atrasar aproximadamente 2 minutos.",
      cloudLogging: "A métrica mensal de ingestão de logs pode atrasar aproximadamente 100 minutos.",
      artifactRegistry: "O tamanho do repositório é uma leitura instantânea, não uma média mensal de GiB-hora.",
    },
    freeTier: {
      cloudRun,
      cloudLogging: { bytes: cloudLogging, gibibytesUsed: loggingBytes === null ? null : Number((loggingBytes / 1024 ** 3).toFixed(3)) },
      cloudBuild: buildResult.ok ? buildResult.value : { metric: metricResult(null, FREE_TIER_LIMITS.cloudBuild.buildMinutes, "minutos de build"), error: buildResult.error },
      artifactRegistry: { storageSnapshot: artifactSnapshot, gibibytesNow: artifactBytes === null ? null : Number((artifactBytes / 1024 ** 3).toFixed(3)), note: "Comparação instantânea com 0,5 GiB; faturamento real é calculado em GiB-hora e agregado pela conta de faturamento." },
      secretManager: secretResult.ok ? secretResult.value : { metric: metricResult(null, FREE_TIER_LIMITS.secretManager.activeVersions, "versões ativas"), secrets: null, activeVersions: null, error: secretResult.error },
    },
    technicalQuotas: quotaResult.ok ? quotaResult.value : { status: "unavailable", items: [], description: "Cotas técnicas não puderam ser consultadas.", error: quotaResult.error },
    limitations: [
      "Cloud Run, Cloud Build e Artifact Registry têm franquias agregadas pela conta de faturamento. Esta leitura cobre somente este projeto; outros projetos vinculados à mesma conta não estão somados.",
      "A margem do Cloud Run e do Cloud Build é teórica para este projeto antes de considerar o consumo de outros projetos da conta de faturamento.",
      "Artifact Registry é mostrado como tamanho instantâneo; não representa a média mensal GiB-hora.",
      "Secret Manager mostra versões ativas no momento; o faturamento é por versão ativa ao longo do mês.",
      "O painel não bloqueia serviços nem impede cobranças; os alertas de orçamento continuam sendo a proteção financeira complementar.",
    ],
  };
}
