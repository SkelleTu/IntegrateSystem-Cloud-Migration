// Painel Bit Action / Sola Action: análise, veredito, logs, configurações e estado de risco.
// Execução é AUTOMÁTICA (demo e real) quando o sinal valida — sem confirmação manual.
import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, Bot, Check, Eraser, Loader2, Play, Save, ShieldAlert, X } from "lucide-react";
import {
  analisarAtivo, buscarConfigEstrategia, buscarEstadoEstrategia, buscarLogsEstrategia,
  buscarVeredito, fmtHora, fmtNumero, rotuloErro, salvarConfigEstrategia,
  type StrategyAsset, type StrategyLog, type StrategySettings, type StrategyState, type StrategyVerdict,
} from "./api";

const ATIVOS: { asset: StrategyAsset; nome: string }[] = [
  { asset: "BTC", nome: "Bit Action · BTC" },
  { asset: "ETH", nome: "Bit Action · ETH" },
  { asset: "SOL", nome: "Sola Action · SOL" },
];

const classeNivel = (level: string): string => {
  const l = level.toLowerCase();
  if (l.includes("error") || l.includes("erro") || l.includes("fail")) return "text-red-400";
  if (l.includes("warn") || l.includes("aviso")) return "text-amber-300";
  if (l.includes("signal") || l.includes("sinal") || l.includes("trade") || l.includes("success") || l.includes("ok")) return "text-emerald-300";
  if (l.includes("debug")) return "text-zinc-500";
  return "text-cyan-100/80";
};

const inputCls = "w-full rounded-md border border-white/10 bg-black/50 px-2.5 py-1.5 text-sm text-white outline-none focus:border-cyan-400/60";
const rotuloCls = "mb-1 block text-[11px] font-semibold uppercase tracking-wider text-zinc-400";

export default function StrategyPanel({ onAnalyzeDone }: { onAnalyzeDone?: () => void }) {
  const [ativo, setAtivo] = useState<StrategyAsset>("BTC");
  const [analisando, setAnalisando] = useState<StrategyAsset | null>(null);
  const [veredito, setVeredito] = useState<StrategyVerdict | null>(null);
  const [logs, setLogs] = useState<StrategyLog[]>([]);
  const [filtroLog, setFiltroLog] = useState<string>("todos");
  const [seguir, setSeguir] = useState(true);
  const [ocultosAte, setOcultosAte] = useState<string | number | null>(null);
  const [config, setConfig] = useState<StrategySettings | null>(null);
  const [autoConfig, setAutoConfig] = useState(true);
  const [capitalTexto, setCapitalTexto] = useState("");
  const [riscoTexto, setRiscoTexto] = useState("");
  const [ativado, setAtivado] = useState(false);
  const [estado, setEstado] = useState<StrategyState | null>(null);
  const [erro, setErro] = useState<string | null>(null);
  const [aviso, setAviso] = useState<string | null>(null);
  const [salvando, setSalvando] = useState(false);
  const consoleRef = useRef<HTMLDivElement>(null);

  const carregarLogs = useCallback(async () => {
    try {
      const r = await buscarLogsEstrategia(filtroLog === "todos" ? undefined : filtroLog, 150);
      setLogs(r.logs ?? []); setErro(null);
    } catch (e) { setErro(rotuloErro(e)); }
  }, [filtroLog]);

  const carregarVeredito = useCallback(async (a: StrategyAsset) => {
    try { setVeredito((await buscarVeredito(a)).verdict); setErro(null); }
    catch (e) { setErro(rotuloErro(e)); }
  }, []);

  const carregarEstado = useCallback(async () => {
    try { setEstado(await buscarEstadoEstrategia()); } catch { /* estado é complementar */ }
  }, []);

  const carregarConfig = useCallback(async (preencherCampos = false) => {
    try {
      const c = await buscarConfigEstrategia();
      setConfig(c);
      setAutoConfig(c.autoConfig !== false);
      if (preencherCampos) {
        setCapitalTexto(c.manualCapital == null ? "" : String(c.manualCapital));
        setRiscoTexto(String(c.riskPct ?? ""));
        setAtivado(Boolean(c.enabled));
      }
      setErro(null);
    } catch (e) { setErro(rotuloErro(e)); }
  }, []);

  useEffect(() => {
    void carregarConfig(true);
    void carregarEstado();
  }, [carregarConfig, carregarEstado]);

  // Autoconfiguração: recalcula pela banca atual a cada 15s (conexão, troca
  // demo/real e operação fechada refletem sem ajuste manual).
  useEffect(() => {
    const id = window.setInterval(() => { if (!document.hidden) void carregarConfig(); }, 30000);
    return () => window.clearInterval(id);
  }, [carregarConfig]);

  useEffect(() => { void carregarVeredito(ativo); }, [ativo, carregarVeredito]);

  // Logs: 2s durante a rodada, 10s fora dela. Estado de risco acompanha no mesmo ritmo lento.
  useEffect(() => {
    void carregarLogs();
    const id = window.setInterval(() => { if (!document.hidden) void carregarLogs(); }, analisando ? 5000 : 30000);
    return () => window.clearInterval(id);
  }, [carregarLogs, analisando]);

  useEffect(() => {
    const id = window.setInterval(() => { if (!document.hidden) void carregarEstado(); }, 30000);
    return () => window.clearInterval(id);
  }, [carregarEstado]);

  // "Seguir": rola o console para o fim quando chegam logs novos.
  useEffect(() => {
    if (seguir && consoleRef.current) consoleRef.current.scrollTop = consoleRef.current.scrollHeight;
  }, [logs, seguir]);

  const analisar = async (a: StrategyAsset) => {
    setAtivo(a); setAnalisando(a); setErro(null); setAviso(null);
    try {
      await analisarAtivo(a);
      setAviso(`Rodada de ${a} concluída. Confira o veredito e os logs.`);
      await Promise.all([carregarVeredito(a), carregarLogs(), carregarEstado()]);
      onAnalyzeDone?.();
    } catch (e) {
      setErro(rotuloErro(e));
      await carregarLogs();
    } finally { setAnalisando(null); }
  };

  const salvar = async () => {
    const capital = capitalTexto.trim() === "" ? null : Number(capitalTexto.replace(",", "."));
    const risco = Number(riscoTexto.replace(",", "."));
    if (!autoConfig && capital !== null && (!Number.isFinite(capital) || capital <= 0)) { setErro("Informe um capital válido (maior que zero) ou deixe em branco."); return; }
    if (!Number.isFinite(risco) || risco < 1 || risco > 2) { setErro("Risco por operação deve ficar entre 1% e 2% (regra da estratégia)."); return; }
    setSalvando(true); setErro(null);
    try {
      const c = await salvarConfigEstrategia({
        autoConfig,
        // No automático o capital manual não é tocado; no manual ele é o
        // ajuste explícito que passa a valer (origem mostrada na tela).
        ...(autoConfig ? {} : { capital }),
        riskPct: risco,
        enabled: ativado,
      });
      setConfig(c);
      setAviso(autoConfig
        ? "Autoconfiguração pela banca ativada: capital, stake, limites e metas se ajustam sozinhos."
        : "Configurações manuais salvas — são elas que valem agora.");
    } catch (e) { setErro(rotuloErro(e)); } finally { setSalvando(false); }
  };

  const logsVisiveis = ocultosAte === null ? logs : logs.filter((l) => String(l.id) !== String(ocultosAte) && logs.indexOf(l) > logs.findIndex((x) => String(x.id) === String(ocultosAte)));

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 overflow-y-auto p-3 text-sm text-zinc-200">
      <div className="flex items-start gap-2 rounded-lg border border-amber-400/30 bg-amber-400/10 p-2.5 text-xs leading-relaxed text-amber-100">
        <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" />
        <p><strong>Execução automática, sem confirmação:</strong> quando o sinal valida no checklist, a ordem é enviada sozinha — na conta <strong>demo e na real</strong>. Confira capital, risco e a conta selecionada antes de ativar.</p>
      </div>

      {erro && <p role="alert" className="rounded-lg border border-red-500/40 bg-red-500/10 p-2.5 text-xs text-red-200">{erro}</p>}
      {aviso && <p className="rounded-lg border border-cyan-400/30 bg-cyan-400/10 p-2.5 text-xs text-cyan-100">{aviso}</p>}

      {/* Botões de análise */}
      <div className="grid grid-cols-1 gap-2 min-[420px]:grid-cols-3">
        {ATIVOS.map(({ asset, nome }) => (
          <button key={asset} type="button" disabled={analisando !== null} onClick={() => void analisar(asset)}
            className={`flex items-center justify-center gap-1.5 rounded-lg px-2 py-2.5 text-xs font-black uppercase italic tracking-wide transition disabled:cursor-not-allowed disabled:opacity-50 ${ativo === asset ? "bg-[#00e5ff] text-black shadow-[0_0_18px_rgba(0,229,255,.45)]" : "border border-cyan-400/30 bg-cyan-400/10 text-cyan-100 hover:bg-cyan-400/20"}`}>
            {analisando === asset ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
            Analisar {asset}
            <span className="sr-only">({nome})</span>
          </button>
        ))}
      </div>
      <p className="-mt-1 text-[11px] text-zinc-500">Bit Action: BTC e ETH · Sola Action: SOL. Sessões (Brasília): 04h–07h, 09h30–12h e 14h–17h.</p>

      {/* Estado de risco / sessão */}
      <section aria-label="Estado de risco e sessão" className="rounded-lg border border-white/10 bg-white/[0.03] p-3">
        <h3 className="mb-2 flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-zinc-300"><Bot className="h-4 w-4 text-cyan-300" /> Risco e sessão</h3>
        {estado ? (
          <>
            <dl className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-xs min-[420px]:grid-cols-4">
              <div><dt className="text-zinc-500">Sessão</dt><dd className={estado.sessionOpen ? "font-bold text-emerald-300" : "font-bold text-zinc-400"}>{estado.sessionOpen ? "Aberta" : "Fechada"}</dd></div>
              <div><dt className="text-zinc-500">Pode operar</dt><dd className={estado.canTrade ? "font-bold text-emerald-300" : "font-bold text-red-300"}>{estado.canTrade ? "SIM" : "NÃO"}</dd></div>
              <div><dt className="text-zinc-500">Operações hoje</dt><dd className="font-bold text-white">{estado.opsToday}</dd></div>
              <div><dt className="text-zinc-500">Losses hoje</dt><dd className="font-bold text-white">{estado.lossesToday}</dd></div>
              <div><dt className="text-zinc-500">Banca atual</dt><dd className="font-bold text-white">{estado.bankrollStatus === "aguardando-banca" ? "aguardando banca" : fmtNumero(estado.bankroll)}</dd></div>
              <div><dt className="text-zinc-500">PnL hoje</dt><dd className="font-bold text-white">{fmtNumero(estado.pnlToday)}</dd></div>
              <div><dt className="text-zinc-500">Limite perda/dia</dt><dd className="font-bold text-white">{fmtNumero(estado.dailyLossLimit)}</dd></div>
              <div><dt className="text-zinc-500">Origem config</dt><dd className="font-bold text-white">{estado.configSource === "manual" ? "manual" : "automática (banca)"}</dd></div>
            </dl>
            {estado.pausedUntil && <p className="mt-2 text-xs text-amber-200">Pausado até {fmtHora(estado.pausedUntil)} (regra de losses).</p>}
            {estado.reasons?.length > 0 && (
              <ul className="mt-2 list-disc space-y-0.5 pl-4 text-xs text-zinc-400">
                {estado.reasons.map((r, i) => <li key={i}>{r}</li>)}
              </ul>
            )}
          </>
        ) : <p className="text-xs text-zinc-500">Estado indisponível no momento — sem dado, sem chute.</p>}
      </section>

      {/* Veredito */}
      <section aria-label="Veredito da última rodada" className="rounded-lg border border-white/10 bg-white/[0.03] p-3">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-300">Veredito da última rodada</h3>
          <div className="flex gap-1" role="tablist" aria-label="Ativo do veredito">
            {ATIVOS.map(({ asset }) => (
              <button key={asset} type="button" onClick={() => setAtivo(asset)}
                className={`rounded px-2 py-1 text-[11px] font-bold ${ativo === asset ? "bg-[#00e5ff] text-black" : "bg-white/5 text-zinc-400 hover:text-white"}`}>{asset}</button>
            ))}
          </div>
        </div>
        {veredito ? (
          <div className="space-y-2">
            <p className="text-xs text-zinc-400">
              {veredito.strategy} · {veredito.asset} · {fmtHora(veredito.createdAt)} · sessão {veredito.sessionOpen ? "aberta" : "fechada"}
              {veredito.signal && <span className="ml-2 rounded bg-emerald-500/20 px-1.5 py-0.5 font-bold text-emerald-300">SINAL: {veredito.signal}</span>}
            </p>
            {veredito.summary && <p className="text-sm leading-relaxed text-zinc-100">{veredito.summary}</p>}
            <ul className="divide-y divide-white/5">
              {veredito.checklist?.map((item, i) => (
                <li key={i} className="flex items-start gap-2 py-1.5 text-xs">
                  {item.ok
                    ? <span className="flex shrink-0 items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 font-black text-emerald-300"><Check className="h-3 w-3" />SIM</span>
                    : <span className="flex shrink-0 items-center gap-1 rounded bg-red-500/15 px-1.5 py-0.5 font-black text-red-300"><X className="h-3 w-3" />NÃO</span>}
                  <span><strong className="text-zinc-100">{item.label}</strong>{item.detail ? <span className="text-zinc-400"> — {item.detail}</span> : null}</span>
                </li>
              ))}
            </ul>
            {veredito.missingTrigger && (
              <p className="flex items-start gap-1.5 rounded-md border border-amber-400/25 bg-amber-400/10 p-2 text-xs text-amber-100">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span><strong>Gatilho que falta:</strong> {veredito.missingTrigger}</span>
              </p>
            )}
          </div>
        ) : (
          <p className="text-xs leading-relaxed text-zinc-500">Nenhuma rodada registrada para {ativo} ainda. Toque em “Analisar {ativo}” para gerar o veredito com o checklist completo.</p>
        )}
      </section>

      {/* Configurações */}
      <section aria-label="Configurações da estratégia" className="rounded-lg border border-white/10 bg-white/[0.03] p-3">
        <h3 className="mb-2 text-xs font-bold uppercase tracking-wider text-zinc-300">Configurações</h3>

        <label className="mb-2 flex cursor-pointer items-center justify-between gap-3 rounded-md border border-cyan-400/25 bg-cyan-400/5 px-3 py-2.5">
          <span className="text-xs">
            <strong className="text-white">Autoconfiguração pela banca</strong><br />
            <span className="text-zinc-400">Capital, risco, stake, limite diário e metas se configuram sozinhos pela banca atual da conta selecionada.</span>
          </span>
          <input type="checkbox" checked={autoConfig} onChange={(e) => setAutoConfig(e.target.checked)}
            className="h-5 w-5 shrink-0 accent-cyan-400" aria-label="Autoconfiguração pela banca" />
        </label>

        {config && (
          <div className="mb-2 rounded-md border border-white/10 bg-black/40 p-2.5 text-xs leading-relaxed">
            <p>
              <strong className="text-white">Valendo agora ({config.source === "manual" ? "manual explícito" : "automático pela banca"}):</strong>{" "}
              {config.bankrollStatus === "aguardando-banca"
                ? "aguardando banca — conecte uma corretora com saldo na conta selecionada."
                : <>capital <strong className="tabular-nums text-white">{fmtNumero(config.effective?.capital)}</strong>
                  {config.bankroll ? <> (banca {config.bankroll.broker}{config.bankroll.accountId ? ` · ${config.bankroll.accountId}` : ""} · {config.bankroll.currency})</> : null}
                  {" · "}risco <strong className="tabular-nums text-white">{fmtNumero(config.effective?.riskPct)}%</strong>
                  {" = "}<strong className="tabular-nums text-white">{fmtNumero(config.effective?.riskAmount)}</strong>/operação
                  {" · "}stake base <strong className="tabular-nums text-white">{fmtNumero(config.effective?.stake)}</strong>
                  {" · "}limite de perda/dia <strong className="tabular-nums text-white">{fmtNumero(config.effective?.dailyLossLimit)}</strong>
                  {" · "}metas <strong className="tabular-nums text-white">{fmtNumero(config.effective?.goals.daily)} / {fmtNumero(config.effective?.goals.weekly)} / {fmtNumero(config.effective?.goals.monthly)}</strong>
                </>}
            </p>
            <p className="mt-1 text-[11px] text-zinc-500">
              Recomendado: risco 1% (faixa 1–2%), limite de perda diária 3% da banca, metas 2% / 5% / 15% da banca.
              Na Binance a stake é recalculada pelo stop do sinal; na Deriv o multiplicador consome a stake no stop.
              Recalcula sozinho ao conectar, trocar demo/real e após operação fechada.
            </p>
          </div>
        )}

        {config?.warning && (
          <p className="mb-2 flex items-start gap-1.5 rounded-md border border-amber-400/25 bg-amber-400/10 p-2 text-xs text-amber-100">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{config.warning}</span>
          </p>
        )}

        <div className="grid grid-cols-2 gap-2">
          <div>
            <label htmlFor="strat-capital" className={rotuloCls}>Capital manual {autoConfig ? "(desligado no automático)" : "(explícito)"}</label>
            <input id="strat-capital" inputMode="decimal" placeholder="Ex.: 1000" value={capitalTexto} disabled={autoConfig}
              onChange={(e) => setCapitalTexto(e.target.value)} className={`${inputCls} disabled:opacity-40`} />
          </div>
          <div>
            <label htmlFor="strat-risco" className={rotuloCls}>Risco por operação (%)</label>
            <input id="strat-risco" inputMode="decimal" placeholder="Ex.: 1" value={riscoTexto}
              onChange={(e) => setRiscoTexto(e.target.value)} className={inputCls} />
          </div>
        </div>
        <p className="mt-1.5 text-[11px] text-zinc-500">
          {autoConfig
            ? "No automático, só o risco pode ser ajustado (1–2%); o resto deriva da banca. Desligue o automático para usar capital manual."
            : "No manual, o capital informado é o que vale — a banca da conta não sobrescreve seu ajuste."}
        </p>
        <label className="mt-3 flex cursor-pointer items-center justify-between gap-3 rounded-md border border-white/10 bg-black/40 px-3 py-2.5">
          <span className="text-xs"><strong className="text-white">Ativar automação</strong><br /><span className="text-zinc-500">Executa sozinha quando o sinal valida (demo e real).</span></span>
          <input type="checkbox" checked={ativado} onChange={(e) => setAtivado(e.target.checked)}
            className="h-5 w-5 shrink-0 accent-cyan-400" aria-label="Ativar automação" />
        </label>
        <button type="button" disabled={salvando} onClick={() => void salvar()}
          className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-lg bg-[#00e5ff] px-3 py-2.5 text-xs font-black uppercase italic tracking-wide text-black shadow-[0_0_18px_rgba(0,229,255,.35)] transition hover:brightness-110 disabled:opacity-50">
          {salvando ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} Salvar configurações
        </button>
      </section>

      {/* Console de logs */}
      <section aria-label="Logs da análise" className="flex min-h-[180px] flex-1 flex-col rounded-lg border border-white/10 bg-black/60 p-3">
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-300">Logs da análise</h3>
          <span className="text-[11px] text-zinc-500">{analisando ? "atualizando a cada 2s…" : "atualiza a cada 10s"}</span>
          <div className="ml-auto flex items-center gap-1.5">
            <select aria-label="Filtrar logs por ativo" value={filtroLog} onChange={(e) => { setFiltroLog(e.target.value); setOcultosAte(null); }}
              className="rounded-md border border-white/10 bg-zinc-900 px-2 py-1 text-xs text-white outline-none">
              <option value="todos">Todos</option><option value="BTC">BTC</option><option value="ETH">ETH</option><option value="SOL">SOL</option>
            </select>
            <button type="button" onClick={() => setSeguir((s) => !s)} aria-pressed={seguir}
              className={`rounded-md px-2 py-1 text-xs font-bold ${seguir ? "bg-[#00e5ff] text-black" : "bg-white/5 text-zinc-400"}`}>Seguir</button>
            <button type="button" onClick={() => setOcultosAte(logs.length ? logs[logs.length - 1].id : null)}
              className="flex items-center gap-1 rounded-md bg-white/5 px-2 py-1 text-xs font-bold text-zinc-300 hover:text-white">
              <Eraser className="h-3.5 w-3.5" /> Limpar
            </button>
          </div>
        </div>
        <div ref={consoleRef} className="min-h-0 flex-1 overflow-y-auto font-mono text-[11px] leading-relaxed">
          {logsVisiveis.length === 0
            ? <p className="text-zinc-600">Sem logs para este filtro ainda.</p>
            : logsVisiveis.map((l) => (
              <p key={String(l.id)} className="whitespace-pre-wrap break-words">
                <span className="text-zinc-600">{fmtHora(l.createdAt)}</span>{" "}
                <span className="font-bold text-violet-300">[{l.asset}]</span>{" "}
                <span className={classeNivel(l.level)}>{l.message}</span>
              </p>
            ))}
        </div>
      </section>
    </div>
  );
}
