import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Database, Server, HardDrive, Cloud, ShieldCheck, RefreshCw, UploadCloud, CheckCircle2, AlertTriangle, Clock3, FileArchive, Activity, Layers3 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";

type ReplicaDisplay = {
  state: "SINCRONIZADO" | "SINCRONIZANDO" | "ERRO" | "NÃO CONFIGURADO" | "SERVIDOR SEM CONTATO" | "DESATUALIZADO" | "AGUARDANDO";
  ok: boolean; configured: boolean | null; running: boolean; pending: boolean;
  lastSuccessAt: number | null; lastError: string | null; updatedAt: number | null;
  source: "heartbeat" | "durability" | "canonical" | "none"; detail: string | null;
  circuitOpenUntil: number | null;
  rowCount: number | null; tableCount: number | null;
};

type Status = {
  database: { primary: string; connected: boolean; latencyMs: number | null; tables: number; rows: number };
  sqlite: { enabled: boolean; fileSizeBytes: number; lastSyncAt: number | null };
  backup: { enabled: boolean; configured: boolean; lastAttemptAt: number | null; lastSuccessAt: number | null; lastFileName: string | null; lastDriveFileId: string | null; lastError: string | null; retentionDays: number; intervalMs: number; timezone: string };
  drive: { configured: boolean; folderConfigured: boolean; lastFiles: Array<{ id: string; name: string; modifiedTime?: string; size?: string }> };
  replicas: {
    intervalMs: number; localMode: boolean;
    supabase: ReplicaDisplay; neon: ReplicaDisplay;
    lastSupabaseSuccessAt: number | null; lastNeonSuccessAt: number | null;
    lastSupabaseError: string | null; lastNeonError: string | null;
  };
};

async function fetchStatus(): Promise<Status> {
  const response = await fetch("/api/database/status");
  if (!response.ok) throw new Error("Não foi possível consultar os bancos de dados.");
  return response.json();
}

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function formatDate(value: number | string | null | undefined) {
  if (!value) return "—";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "—";
  return new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Sao_Paulo",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(date);
}

function StateBadge({ ok, children }: { ok: boolean; children: React.ReactNode }) {
  return <Badge className={ok ? "bg-emerald-500/10 text-emerald-300 border-emerald-400/20" : "bg-amber-500/10 text-amber-300 border-amber-400/20"} variant="outline">{ok ? <CheckCircle2 className="w-3 h-3 mr-1" /> : <AlertTriangle className="w-3 h-3 mr-1" />}{children}</Badge>;
}

export default function DatabaseManager() {
  const queryClient = useQueryClient();
  const { data, isLoading, isError, isFetching } = useQuery<Status>({ queryKey: ["/api/database/status"], queryFn: fetchStatus, refetchInterval: 30000 });
  const backup = useMutation({
    mutationFn: async () => {
      const response = await fetch("/api/database/backup", { method: "POST" });
      const body = await response.json();
      if (!response.ok) throw new Error(body.message || "Backup não concluído.");
      return body;
    },
    onSettled: () => { void queryClient.invalidateQueries({ queryKey: ["/api/database/status"] }); },
  });

  if (isLoading) return <div className="min-h-screen pt-24 px-5 md:px-8 text-white"><div className="max-w-7xl mx-auto animate-pulse text-sm text-zinc-400">Carregando central de bancos de dados...</div></div>;
  if (isError || !data) return <div className="min-h-screen pt-24 px-5 md:px-8 text-white"><Card className="max-w-2xl mx-auto bg-black/50 border-red-400/20"><CardContent className="p-6 text-red-300">Não foi possível carregar a Central de Bancos de Dados.</CardContent></Card></div>;

  const configured = data.backup.configured;
  const healthy = data.database.connected && configured;

  return (
    <div className="min-h-screen pt-24 pb-10 px-4 md:px-8 text-white">
      <div className="max-w-[1700px] mx-auto space-y-5">
        <div className="flex flex-col xl:flex-row xl:items-end xl:justify-between gap-4">
          <div>
            <div className="flex items-center gap-3">
              <div className="w-11 h-11 rounded-2xl border border-cyan-400/20 bg-cyan-400/10 flex items-center justify-center shadow-[0_0_25px_rgba(0,229,255,.08)]"><Database className="w-5 h-5 text-cyan-300" /></div>
              <div>
                <p className="text-[9px] uppercase tracking-[0.35em] text-cyan-300/60 font-black">Aura System · Infraestrutura</p>
                <h1 className="text-2xl md:text-3xl font-black tracking-tight">Banco de Dados</h1>
              </div>
            </div>
            <p className="mt-2 text-xs text-zinc-500 max-w-2xl">SQLite como base principal, Google Drive como armazenamento durável e bancos secundários como réplicas de contingência.</p>
          </div>
          <div className="flex items-center gap-2">
            <StateBadge ok={healthy}>{healthy ? "Operação protegida" : "Atenção necessária"}</StateBadge>
            <Button variant="outline" className="h-9 border-cyan-400/15 bg-black/30 text-zinc-200 hover:bg-cyan-400/5" onClick={() => void queryClient.invalidateQueries({ queryKey: ["/api/database/status"] })} disabled={isFetching}><RefreshCw className={`w-3.5 h-3.5 mr-2 ${isFetching ? "animate-spin" : ""}`} />Atualizar</Button>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3">
          <Metric icon={Server} label="Banco principal" value={data.database.primary === "sqlite-google-drive" ? "SQLite + Google Drive" : data.database.primary} sub={data.database.connected ? "Fonte principal ativa" : "Offline"} ok={data.database.connected} />
          <Metric icon={Layers3} label="Estrutura" value={`${data.database.tables} tabelas`} sub={`${data.database.rows.toLocaleString("pt-BR")} registros estimados`} ok={data.database.connected} />
          <Metric icon={HardDrive} label="SQLite principal" value={formatBytes(data.sqlite.fileSizeBytes)} sub={data.backup.lastSuccessAt ? `Checkpoint íntegro · ${formatDate(data.backup.lastSuccessAt)}` : "Aguardando checkpoint"} ok={data.sqlite.enabled} />
          <Metric icon={Cloud} label="Google Drive" value={data.drive.configured ? "Conectado" : "Não configurado"} sub={data.drive.folderConfigured ? "Pasta de backup definida" : "Pasta de destino ausente"} ok={data.drive.configured} />
        </div>

        <Card className="bg-black/35 border-white/8 backdrop-blur-xl">
          <CardHeader className="pb-3">
            <CardTitle className="text-sm flex items-center gap-2"><Layers3 className="w-4 h-4 text-cyan-300" />Réplicas de contingência</CardTitle>
            <CardDescription className="text-xs text-zinc-500">Cópias secundárias sincronizadas a partir do SQLite principal. Elas nunca substituem a base oficial.</CardDescription>
          </CardHeader>
          <CardContent className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div className="rounded-xl border border-white/6 bg-white/[0.02] p-4 space-y-2">
              <div className="flex items-center justify-between gap-2"><span className="text-xs font-semibold text-zinc-200">Supabase</span><StateBadge ok={data.replicas.supabase.ok}>{data.replicas.supabase.state}</StateBadge></div>
              <p className="text-[10px] text-zinc-500">Última sincronização: {formatDate(data.replicas.supabase.lastSuccessAt)}</p>
              {data.replicas.supabase.rowCount !== null && <p className="text-[10px] text-zinc-600">Réplica: {data.replicas.supabase.rowCount.toLocaleString("pt-BR")} registros em {data.replicas.supabase.tableCount ?? "—"} tabelas</p>}
              {data.replicas.supabase.source === "heartbeat" && <p className="text-[10px] text-zinc-600">Heartbeat do servidor: {formatDate(data.replicas.supabase.updatedAt)}</p>}
              {data.replicas.supabase.detail && <p className="text-[10px] text-zinc-600 break-words">{data.replicas.supabase.detail}</p>}
              {data.replicas.supabase.lastError && <p className="text-[10px] text-amber-300 break-words">{data.replicas.supabase.lastError}</p>}
            </div>
            <div className="rounded-xl border border-white/6 bg-white/[0.02] p-4 space-y-2">
              <div className="flex items-center justify-between gap-2"><span className="text-xs font-semibold text-zinc-200">Neon PostgreSQL</span><StateBadge ok={data.replicas.neon.ok}>{data.replicas.neon.state}</StateBadge></div>
              <p className="text-[10px] text-zinc-500">Última sincronização: {formatDate(data.replicas.neon.lastSuccessAt)}</p>
              {data.replicas.neon.rowCount !== null && <p className="text-[10px] text-zinc-600">Réplica: {data.replicas.neon.rowCount.toLocaleString("pt-BR")} registros em {data.replicas.neon.tableCount ?? "—"} tabelas</p>}
              {data.replicas.neon.detail && <p className="text-[10px] text-zinc-600 break-words">{data.replicas.neon.detail}</p>}
              {data.replicas.neon.lastError && <p className="text-[10px] text-amber-300 break-words">{data.replicas.neon.lastError}</p>}
            </div>
            <p className="md:col-span-2 text-[10px] text-zinc-600">Verificação a cada {Math.round(data.replicas.intervalMs / 60000)} min · Snapshot completo só com geração/hash mudados, manual ou diário (lotes de 500); registros obsoletos só são removidos após concluir todos os lotes sem erro.</p>
          </CardContent>
        </Card>

        <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">
          <Card className="xl:col-span-2 bg-black/35 border-white/8 backdrop-blur-xl">
            <CardHeader className="pb-3">
              <CardTitle className="text-sm flex items-center gap-2"><ShieldCheck className="w-4 h-4 text-cyan-300" />Proteção e backup</CardTitle>
              <CardDescription className="text-xs text-zinc-500">Backup binário SQLite validado por hash; o arquivo diário é atualizado no Google Drive e mantém no máximo 30 arquivos.</CardDescription>
            </CardHeader>
            <CardContent className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <Info label="Origem" value="SQLite principal · Google Drive" />
              <Info label="Formato" value="SQLite binário (.db)" />
              <Info label="Nome diário" value="sqlite-DD-MM-YYYY.db" />
              <Info label="Fuso" value="America/Sao_Paulo" />
              <Info label="Retenção" value={`${data.drive.lastFiles.length}/30 arquivos`} />
              <Info label="Frequência" value={`A cada ${Math.round(data.backup.intervalMs / 60000)} min + acionamento manual`} />
              <Info label="Último arquivo" value={data.drive.lastFiles[0]?.name || data.backup.lastFileName || "Ainda não enviado"} />
              <Info label="Último sucesso" value={formatDate(data.backup.lastSuccessAt)} />
            </CardContent>
            <div className="px-6 pb-6 flex flex-col sm:flex-row gap-2">
              <Button className="bg-cyan-500/15 border border-cyan-300/20 text-cyan-100 hover:bg-cyan-500/25" onClick={() => backup.mutate()} disabled={backup.isPending || !configured}><UploadCloud className={`w-4 h-4 mr-2 ${backup.isPending ? "animate-pulse" : ""}`} />{backup.isPending ? "Gerando e enviando backup SQLite..." : "Executar backup agora"}</Button>
              {!configured && <p className="text-[11px] text-amber-300/80 self-center">Configure as credenciais OAuth e a pasta do Google Drive no ambiente de produção.</p>}
            </div>
            {backup.isError && <div className="mx-6 mb-6 rounded-xl border border-red-400/20 bg-red-400/5 p-3 text-xs text-red-300">{(backup.error as Error).message}</div>}
            {backup.isSuccess && <div className="mx-6 mb-6 rounded-xl border border-emerald-400/20 bg-emerald-400/5 p-3 text-xs text-emerald-300">Backup enviado e validado no Google Drive.</div>}
            {data.backup.lastError && <div className="mx-6 mb-6 rounded-xl border border-amber-400/20 bg-amber-400/5 p-3 text-xs text-amber-300">{data.backup.lastError}</div>}
          </Card>

          <Card className="bg-black/35 border-white/8 backdrop-blur-xl">
            <CardHeader className="pb-3"><CardTitle className="text-sm flex items-center gap-2"><Activity className="w-4 h-4 text-cyan-300" />Estado operacional</CardTitle></CardHeader>
            <CardContent className="space-y-3">
              <Row label="SQLite principal" ok={data.database.connected} value={data.database.connected ? "ONLINE" : "OFFLINE"} />
              <Row label="Checkpoint no Drive" ok={!!data.backup.lastSuccessAt} value={data.backup.lastSuccessAt ? "ÍNTEGRO" : "PENDENTE"} />
              <Row label="Google Drive" ok={data.drive.configured} value={data.drive.configured ? "ONLINE" : "AGUARDANDO CONFIGURAÇÃO"} />
              <Row label="Retenção" ok={data.drive.lastFiles.length <= 30} value={`${data.drive.lastFiles.length}/30 arquivos`} />
              <Row label="Arquivo diário" ok={!!data.drive.lastFiles[0]?.name} value={data.drive.lastFiles[0]?.name || "—"} />
            </CardContent>
          </Card>
        </div>

        <Card className="bg-black/35 border-white/8 backdrop-blur-xl">
          <CardHeader className="pb-3"><CardTitle className="text-sm flex items-center gap-2"><FileArchive className="w-4 h-4 text-cyan-300" />Arquivos dos últimos 30 dias</CardTitle><CardDescription className="text-xs text-zinc-500">Somente arquivos no padrão diário são considerados para retenção.</CardDescription></CardHeader>
          <CardContent>
            {data.drive.lastFiles.length === 0 ? <div className="py-8 text-center text-xs text-zinc-600">Nenhum arquivo diário confirmado no Google Drive.</div> : <div className="overflow-x-auto"><table className="w-full text-left text-xs"><thead className="text-[9px] uppercase tracking-widest text-zinc-600"><tr><th className="py-2">Arquivo</th><th className="py-2">Tamanho</th><th className="py-2">Modificado</th><th className="py-2">ID</th></tr></thead><tbody>{data.drive.lastFiles.map((file) => <tr key={file.id} className="border-t border-white/5"><td className="py-2.5 font-mono text-cyan-100">{file.name}</td><td className="py-2.5 text-zinc-400">{file.size ? formatBytes(Number(file.size)) : "—"}</td><td className="py-2.5 text-zinc-400">{formatDate(file.modifiedTime)}</td><td className="py-2.5 font-mono text-zinc-600 max-w-[220px] truncate">{file.id}</td></tr>)}</tbody></table></div>}
          </CardContent>
        </Card>

        <DatabaseFormatPanel />

        <div className="flex items-center gap-2 text-[10px] text-zinc-600"><Clock3 className="w-3 h-3" />Última tentativa: {formatDate(data.backup.lastAttemptAt)} · O mesmo dia sempre reutiliza o arquivo correspondente.</div>
      </div>
    </div>
  );
}

function Metric({ icon: Icon, label, value, sub, ok }: { icon: any; label: string; value: string; sub: string; ok: boolean }) {
  return <Card className="bg-black/35 border-white/8 backdrop-blur-xl"><CardContent className="p-4"><div className="flex items-center gap-3"><div className={`w-9 h-9 rounded-xl border flex items-center justify-center ${ok ? "border-cyan-400/15 bg-cyan-400/5" : "border-amber-400/15 bg-amber-400/5"}`}><Icon className={`w-4 h-4 ${ok ? "text-cyan-300" : "text-amber-300"}`} /></div><div className="min-w-0"><p className="text-[9px] uppercase tracking-[0.22em] text-zinc-600 font-black">{label}</p><p className="text-sm font-black text-white truncate">{value}</p><p className="text-[10px] text-zinc-500 truncate">{sub}</p></div></div></CardContent></Card>;
}
function Info({ label, value }: { label: string; value: string }) { return <div className="rounded-xl border border-white/6 bg-white/[0.02] p-3"><p className="text-[9px] uppercase tracking-[0.18em] text-zinc-600">{label}</p><p className="mt-1 text-xs font-semibold text-zinc-200 break-all">{value}</p></div>; }
function Row({ label, ok, value }: { label: string; ok: boolean; value: string }) { return <div className="flex items-center justify-between gap-3 rounded-xl border border-white/5 bg-white/[0.02] px-3 py-2.5"><span className="text-xs text-zinc-400">{label}</span><span className={`text-[10px] font-black tracking-widest ${ok ? "text-emerald-300" : "text-amber-300"}`}>{value}</span></div>; }

// ─── Formatar/limpar banco + checkpoints por dia (Victor, 25/12/2026) ─────
// Só conta mestre (owner/admin): o servidor valida e funcionário recebe 403.
// Checkpoint automático obrigatório antes de formatar; prévia com contagens
// por setor/tabela; confirmação digitando a frase; checkpoint nunca é
// apagado pela formatação — só por escolha separada explícita.

async function formatApi(path: string, method = "GET", body?: unknown) {
  const response = await fetch(path, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.message || `Falha (${response.status})`);
  return data;
}

export function DatabaseFormatPanel() {
  const queryClient = useQueryClient();
  const [scopeKind, setScopeKind] = useState<"employee" | "master" | "all">("employee");
  const [employeeId, setEmployeeId] = useState<number | "">("");
  const [detailed, setDetailed] = useState(false);
  const [sectors, setSectors] = useState<Set<string>>(new Set());
  const [subscopes, setSubscopes] = useState<Set<string>>(new Set());
  const [preview, setPreview] = useState<any | null>(null);
  const [confirmation, setConfirmation] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [checkpointLabel, setCheckpointLabel] = useState("");
  const [restoreTarget, setRestoreTarget] = useState<any | null>(null);
  const [restoreConfirmation, setRestoreConfirmation] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<any | null>(null);
  const [deleteConfirmation, setDeleteConfirmation] = useState("");

  const options = useQuery<any>({
    queryKey: ["/api/database/format/options"],
    queryFn: () => formatApi("/api/database/format/options"),
    retry: false,
  });
  const checkpoints = useQuery<any>({
    queryKey: ["/api/database/checkpoints"],
    queryFn: () => formatApi("/api/database/checkpoints"),
    retry: false,
    enabled: options.isSuccess,
  });

  if (options.isLoading) return <Card className="bg-black/35 border-white/8"><CardContent className="p-5 text-xs text-zinc-500">Carregando formatação e checkpoints...</CardContent></Card>;
  if (options.isError) {
    return (
      <Card className="bg-black/35 border-red-400/20">
        <CardContent className="p-5 text-xs text-red-300">
          Formatar/limpar o banco e checkpoints são exclusivos da conta mestre (owner/admin). {(options.error as Error).message}
        </CardContent>
      </Card>
    );
  }
  const data = options.data;
  const selection = () => ({
    scope: scopeKind === "employee" ? { kind: "employee", userId: Number(employeeId) } : { kind: scopeKind },
    ...(detailed
      ? { subscopes: [...subscopes] }
      : sectors.size ? { sectors: [...sectors] } : {}),
  });
  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["/api/database/checkpoints"] });
    void queryClient.invalidateQueries({ queryKey: ["/api/database/status"] });
  };
  const run = async (key: string, fn: () => Promise<string>) => {
    setBusy(key); setError(""); setMessage("");
    try {
      setMessage(await fn());
      invalidate();
    } catch (e: any) {
      setError(e?.message || String(e));
      invalidate();
    } finally { setBusy(""); }
  };
  const toggle = (set: Set<string>, setFn: (s: Set<string>) => void, key: string) => {
    const next = new Set(set);
    if (next.has(key)) next.delete(key); else next.add(key);
    setFn(next);
    setPreview(null); setConfirmation("");
  };

  return (
    <div className="space-y-4">
      <Card className="bg-black/35 border-red-400/20 backdrop-blur-xl">
        <CardHeader className="pb-3">
          <CardTitle className="text-sm flex items-center gap-2"><AlertTriangle className="w-4 h-4 text-red-300" />Formatar / limpar banco</CardTitle>
          <CardDescription className="text-xs text-zinc-500">
            Exclusivo da conta mestre. Antes de apagar, um checkpoint automático é criado em {data.checkpointStorage} e nunca é apagado pela formatação.
            Conta mestre, estrutura, segredos, checkpoints e auditoria são sempre preservados.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap gap-2">
            {([
              ["employee", "Funcionário específico"],
              ["master", "Mestre"],
              ["all", "Tudo"],
            ] as const).map(([kind, label]) => (
              <Button key={kind} size="sm" variant={scopeKind === kind ? "default" : "outline"}
                className={scopeKind === kind ? "bg-red-500/80 hover:bg-red-500 text-white" : "border-white/15 bg-black/30 text-zinc-200"}
                onClick={() => { setScopeKind(kind); setPreview(null); setConfirmation(""); }}>
                {label}
              </Button>
            ))}
            {scopeKind === "employee" && (
              <select value={employeeId} onChange={(e) => { setEmployeeId(e.target.value ? Number(e.target.value) : ""); setPreview(null); }}
                className="h-9 rounded-md border border-white/15 bg-black/60 px-2 text-xs text-white">
                <option value="">Selecione o funcionário...</option>
                {data.employees.map((emp: any) => (
                  <option key={emp.id} value={emp.id}>{emp.fullName || emp.username} ({emp.username} · #{emp.id})</option>
                ))}
              </select>
            )}
            <label className="flex items-center gap-2 text-xs text-zinc-300 ml-auto">
              <input type="checkbox" checked={detailed} onChange={(e) => { setDetailed(e.target.checked); setPreview(null); }} />
              Modo detalhado (subescopos)
            </label>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
            {data.sectors.map((sector: any) => (
              <div key={sector.id} className="rounded-xl border border-white/6 bg-white/[0.02] p-3 space-y-2">
                {!detailed ? (
                  <label className="flex items-center gap-2 text-xs font-semibold text-zinc-100">
                    <input type="checkbox"
                      checked={sectors.size === 0 || sectors.has(sector.id)}
                      onChange={() => {
                        const base = sectors.size === 0 ? new Set<string>(data.sectors.map((s: any) => s.id)) : new Set(sectors);
                        if (base.has(sector.id)) base.delete(sector.id); else base.add(sector.id);
                        setSectors(base.size === data.sectors.length ? new Set() : base);
                        setPreview(null); setConfirmation("");
                      }} />
                    {sector.label}
                  </label>
                ) : (
                  <>
                    <p className="text-xs font-semibold text-zinc-100">{sector.label}</p>
                    {sector.subscopes.map((sub: any) => {
                      const key = `${sector.id}.${sub.id}`;
                      return (
                        <label key={key} className="flex items-start gap-2 text-[11px] text-zinc-300">
                          <input type="checkbox" className="mt-0.5"
                            checked={subscopes.has(key)}
                            onChange={() => toggle(subscopes, setSubscopes, key)} />
                          <span>{sub.label}
                            <span className="block text-[10px] text-zinc-600 font-mono">
                              {sub.tables.map((tb: any) => tb.external ? `neon:${tb.table}` : tb.table).join(", ")}
                            </span>
                          </span>
                        </label>
                      );
                    })}
                  </>
                )}
              </div>
            ))}
          </div>
          {detailed && subscopes.size === 0 && (
            <p className="text-[11px] text-amber-300">Modo detalhado: marque pelo menos um subescopo (sem marcação, todos entram).</p>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" className="bg-cyan-500/15 border border-cyan-300/20 text-cyan-100 hover:bg-cyan-500/25"
              disabled={busy !== "" || (scopeKind === "employee" && !employeeId) || (detailed && subscopes.size === 0)}
              onClick={() => run("preview", async () => {
                const result = await formatApi("/api/database/format/preview", "POST", selection());
                setPreview(result.preview);
                return `Prévia gerada: ${result.preview.totalToDelete.toLocaleString("pt-BR")} registro(s) serão apagados.`;
              })}>
              {busy === "preview" ? "Gerando prévia..." : "Gerar prévia com contagens"}
            </Button>
            {preview && (
              <span className="text-xs text-zinc-300">
                Total a apagar: <strong className="text-red-300">{preview.totalToDelete.toLocaleString("pt-BR")}</strong>
                {preview.targetUser ? ` · alvo: ${preview.targetUser.username} (#${preview.targetUser.id})` : ""}
              </span>
            )}
          </div>

          {preview && (
            <div className="rounded-xl border border-white/8 bg-black/40 p-3 space-y-3 max-h-[420px] overflow-auto">
              {preview.sectors.filter((s: any) => s.selected).map((sector: any) => (
                <div key={sector.id}>
                  <p className="text-xs font-black text-zinc-100">{sector.label} — {sector.total.toLocaleString("pt-BR")}</p>
                  {sector.subscopes.filter((sub: any) => sub.selected).map((sub: any) => (
                    <div key={sub.id} className="ml-3 mt-1">
                      <p className="text-[11px] font-semibold text-zinc-300">{sub.label} — {sub.total.toLocaleString("pt-BR")}</p>
                      <table className="w-full text-left text-[11px]">
                        <tbody>
                          {sub.tables.map((tb: any, i: number) => (
                            <tr key={`${tb.table}-${tb.external}-${i}`} className="border-t border-white/5">
                              <td className="py-1 font-mono text-zinc-400">{tb.external ? `neon:${tb.table}` : tb.table}</td>
                              <td className="py-1 text-right text-zinc-200">{tb.skipped ? "—" : tb.count.toLocaleString("pt-BR")}</td>
                              <td className="py-1 pl-3 text-zinc-600">{tb.reason || ""}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ))}
                </div>
              ))}
              <p className="text-[10px] text-zinc-600">
                Preservadas sempre: {preview.protectedTables.join(", ") || "—"}
                {preview.unmappedTables.length
                  ? ` · Não mapeadas (preservadas): ${preview.unmappedTables.map((x: any) => `${x.table} (${x.count})`).join(", ")}`
                  : ""}
              </p>
            </div>
          )}

          {preview && preview.totalToDelete > 0 && (
            <div className="rounded-xl border border-red-400/25 bg-red-400/5 p-3 space-y-2">
              <p className="text-xs text-red-200">
                Para confirmar, digite exatamente <strong className="font-mono">{preview.confirmationPhrase}</strong>.
                Um checkpoint automático será criado antes de apagar.
              </p>
              <div className="flex flex-wrap gap-2">
                <input value={confirmation} onChange={(e) => setConfirmation(e.target.value)}
                  placeholder={preview.confirmationPhrase}
                  className="h-9 flex-1 min-w-[220px] rounded-md border border-red-400/30 bg-black/60 px-3 text-xs font-mono text-white" />
                <Button size="sm" className="bg-red-600 hover:bg-red-500 text-white"
                  disabled={busy !== "" || confirmation.trim().toUpperCase() !== preview.confirmationPhrase}
                  onClick={() => run("format", async () => {
                    const result = await formatApi("/api/database/format", "POST", {
                      ...selection(), confirmation, expectedTotal: preview.totalToDelete,
                    });
                    setPreview(null); setConfirmation("");
                    const warnings = result.sync?.warnings?.length ? ` Avisos: ${result.sync.warnings.join(" ")}` : "";
                    return `Formatado: ${result.totalDeleted.toLocaleString("pt-BR")} registro(s) apagados. Checkpoint automático ${result.checkpoint.id} (${result.checkpoint.day}) guardado.${warnings}`;
                  })}>
                  {busy === "format" ? "Checkpoint + formatando..." : "Formatar agora"}
                </Button>
              </div>
            </div>
          )}
          {message && <p role="status" className="text-xs text-emerald-300">{message}</p>}
          {error && <p role="alert" className="text-xs text-red-300">{error}</p>}
        </CardContent>
      </Card>

      <Card className="bg-black/35 border-white/8 backdrop-blur-xl">
        <CardHeader className="pb-3">
          <CardTitle className="text-sm flex items-center gap-2"><FileArchive className="w-4 h-4 text-cyan-300" />Checkpoints por dia</CardTitle>
          <CardDescription className="text-xs text-zinc-500">
            Criar manual, restaurar e apagar são ações separadas. Restaurar cria antes um checkpoint de segurança do estado atual
            {checkpoints.data && !checkpoints.data.canRestore ? " — restauração é exclusiva do dono do sistema." : "."}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap gap-2">
            <input value={checkpointLabel} onChange={(e) => setCheckpointLabel(e.target.value)}
              placeholder="Rótulo do checkpoint manual (opcional)"
              className="h-9 flex-1 min-w-[220px] rounded-md border border-white/15 bg-black/60 px-3 text-xs text-white" />
            <Button size="sm" className="bg-cyan-500/15 border border-cyan-300/20 text-cyan-100 hover:bg-cyan-500/25"
              disabled={busy !== ""}
              onClick={() => run("checkpoint", async () => {
                const result = await formatApi("/api/database/checkpoints", "POST", { label: checkpointLabel });
                setCheckpointLabel("");
                return `Checkpoint manual criado: ${result.checkpoint.id} (${result.checkpoint.day}, ${formatBytes(result.checkpoint.sizeBytes)}).${result.warnings?.length ? " " + result.warnings.join(" ") : ""}`;
              })}>
              {busy === "checkpoint" ? "Criando checkpoint..." : "Criar checkpoint agora"}
            </Button>
          </div>

          {checkpoints.isLoading && <p className="text-xs text-zinc-500">Carregando checkpoints...</p>}
          {checkpoints.data?.days?.length === 0 && <p className="text-xs text-zinc-600">Nenhum checkpoint ainda.</p>}
          {checkpoints.data?.days?.map((day: any) => (
            <div key={day.day} className="space-y-2">
              <p className="text-xs font-black text-zinc-200">{day.day}</p>
              {day.checkpoints.map((cp: any) => (
                <div key={cp.id} className="rounded-xl border border-white/6 bg-white/[0.02] p-3 space-y-2">
                  <div className="flex flex-wrap items-center gap-2 text-[11px]">
                    <Badge variant="outline" className="border-cyan-400/20 text-cyan-200">{cp.kind}</Badge>
                    <span className="text-zinc-200 font-semibold">{cp.label || "Checkpoint"}</span>
                    <span className="text-zinc-500">{formatDate(cp.createdAt)} · {formatBytes(cp.sizeBytes)} · {cp.storage} · {cp.status}{cp.deletedAt ? " · apagado" : ""}</span>
                    <span className="text-zinc-600 font-mono truncate max-w-[260px]">{cp.id}</span>
                    {!cp.deletedAt && cp.status === "ready" && (
                      <span className="ml-auto flex gap-2">
                        <Button size="sm" variant="outline" className="h-7 border-amber-400/25 bg-black/30 text-amber-200"
                          disabled={busy !== "" || !checkpoints.data.canRestore}
                          onClick={() => { setRestoreTarget(cp); setRestoreConfirmation(""); setDeleteTarget(null); }}>
                          Restaurar
                        </Button>
                        <Button size="sm" variant="outline" className="h-7 border-red-400/25 bg-black/30 text-red-200"
                          disabled={busy !== "" || !checkpoints.data.canRestore}
                          onClick={() => { setDeleteTarget(cp); setDeleteConfirmation(""); setRestoreTarget(null); }}>
                          Apagar checkpoint
                        </Button>
                      </span>
                    )}
                  </div>
                  {restoreTarget?.id === cp.id && (
                    <div className="rounded-lg border border-amber-400/25 bg-amber-400/5 p-2 space-y-2">
                      <p className="text-[11px] text-amber-200">
                        Restaurar substitui os dados atuais pelos deste checkpoint (conta mestre, estrutura e segredos atuais são preservados;
                        um checkpoint de segurança do estado atual é criado antes). Digite <strong className="font-mono">RESTAURAR {cp.day}</strong>:
                      </p>
                      <div className="flex flex-wrap gap-2">
                        <input value={restoreConfirmation} onChange={(e) => setRestoreConfirmation(e.target.value)}
                          placeholder={`RESTAURAR ${cp.day}`}
                          className="h-8 flex-1 min-w-[200px] rounded-md border border-amber-400/30 bg-black/60 px-2 text-xs font-mono text-white" />
                        <Button size="sm" className="bg-amber-600 hover:bg-amber-500 text-white"
                          disabled={busy !== "" || restoreConfirmation.trim().toUpperCase() !== `RESTAURAR ${cp.day}`}
                          onClick={() => run("restore", async () => {
                            const result = await formatApi(`/api/database/checkpoints/${encodeURIComponent(cp.id)}/restore`, "POST", { confirmation: restoreConfirmation });
                            setRestoreTarget(null);
                            return `Checkpoint de ${cp.day} restaurado. Segurança pré-restauração: ${result.safetyCheckpoint.id}.${result.sync?.warnings?.length ? " Avisos: " + result.sync.warnings.join(" ") : ""}`;
                          })}>
                          {busy === "restore" ? "Restaurando..." : "Confirmar restauração"}
                        </Button>
                      </div>
                    </div>
                  )}
                  {deleteTarget?.id === cp.id && (
                    <div className="rounded-lg border border-red-400/25 bg-red-400/5 p-2 space-y-2">
                      <p className="text-[11px] text-red-200">
                        Apagar este checkpoint é definitivo e separado da formatação. Digite <strong className="font-mono">APAGAR CHECKPOINT</strong>:
                      </p>
                      <div className="flex flex-wrap gap-2">
                        <input value={deleteConfirmation} onChange={(e) => setDeleteConfirmation(e.target.value)}
                          placeholder="APAGAR CHECKPOINT"
                          className="h-8 flex-1 min-w-[200px] rounded-md border border-red-400/30 bg-black/60 px-2 text-xs font-mono text-white" />
                        <Button size="sm" className="bg-red-600 hover:bg-red-500 text-white"
                          disabled={busy !== "" || deleteConfirmation.trim().toUpperCase() !== "APAGAR CHECKPOINT"}
                          onClick={() => run("delete-checkpoint", async () => {
                            await formatApi(`/api/database/checkpoints/${encodeURIComponent(cp.id)}`, "DELETE", { confirmation: deleteConfirmation });
                            setDeleteTarget(null);
                            return `Checkpoint ${cp.id} (${cp.day}) apagado.`;
                          })}>
                          {busy === "delete-checkpoint" ? "Apagando..." : "Apagar definitivamente"}
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              ))}
            </div>
          ))}

          {checkpoints.data?.audit?.length > 0 && (
            <div className="space-y-1">
              <p className="text-xs font-black text-zinc-200">Auditoria recente</p>
              {checkpoints.data.audit.slice(0, 10).map((entry: any) => (
                <p key={entry.id} className="text-[11px] text-zinc-500">
                  {formatDate(entry.createdAt)} · {entry.action} · {entry.actorUsername || "—"}
                  {entry.checkpointId ? ` · checkpoint ${entry.checkpointId}` : ""}
                  {entry.counts ? ` · ${JSON.stringify(entry.counts).slice(0, 160)}` : ""}
                </p>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
