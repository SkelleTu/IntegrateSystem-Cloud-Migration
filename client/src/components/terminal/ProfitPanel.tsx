// Painel de Lucro: realizado + aberto, KPIs, curva acumulada, barras, pizzas,
// filtros, metas editáveis com anel de %, histórico e notas honestas da API.
// Gráficos em SVG próprio (sem biblioteca) para caber em qualquer janela.
import { useCallback, useEffect, useMemo, useState } from "react";
import { Info, Loader2, RefreshCw, Save, Target } from "lucide-react";
import {
  buscarLucro, fmtHora, fmtNumero, fmtPct, rotuloErro, salvarMetas,
  type Broker, type PieSlice, type ProfitBar, type ProfitResponse,
} from "./api";

const PERIODOS = [
  { valor: "15m", rotulo: "15 min" }, { valor: "1h", rotulo: "1h" }, { valor: "6h", rotulo: "6h" },
  { valor: "today", rotulo: "Hoje" }, { valor: "7d", rotulo: "7 dias" }, { valor: "30d", rotulo: "30 dias" },
  { valor: "all", rotulo: "Tudo" }, { valor: "custom", rotulo: "Personalizado" },
] as const;

const CORES = ["#00e5ff", "#a78bfa", "#34d399", "#fbbf24", "#f87171", "#60a5fa", "#f472b6", "#94a3b8"];
const inputCls = "w-full rounded-md border border-white/10 bg-black/50 px-2 py-1.5 text-xs text-white outline-none focus:border-cyan-400/60";
const rotuloCls = "mb-1 block text-[10px] font-semibold uppercase tracking-wider text-zinc-500";
const corValor = (v: number) => (v > 0 ? "text-emerald-300" : v < 0 ? "text-red-300" : "text-zinc-200");

// Curva acumulada em SVG com linha do zero.
function CurvaAcumulada({ serie }: { serie: ProfitResponse["series"] }) {
  const pontos = useMemo(() => {
    if (serie.length < 2) return null;
    const valores = serie.map((p) => p.cumulative);
    const min = Math.min(0, ...valores); const max = Math.max(0, ...valores);
    const faixa = max - min || 1;
    const W = 640; const H = 180; const pad = 8;
    const xy = serie.map((p, i) => [
      pad + (i / (serie.length - 1)) * (W - pad * 2),
      pad + (1 - (p.cumulative - min) / faixa) * (H - pad * 2),
    ] as const);
    return { W, H, linha: xy.map(([x, y]) => `${x},${y}`).join(" "),
      area: `${pad},${H - pad} ${xy.map(([x, y]) => `${x},${y}`).join(" ")} ${W - pad},${H - pad}`,
      zeroY: pad + (1 - (0 - min) / faixa) * (H - pad * 2), ultimo: valores[valores.length - 1] };
  }, [serie]);
  if (!pontos) return <p className="py-6 text-center text-xs text-zinc-500">Sem operações suficientes no período para desenhar a curva.</p>;
  const cor = pontos.ultimo >= 0 ? "#34d399" : "#f87171";
  return (
    <svg viewBox={`0 0 ${pontos.W} ${pontos.H}`} className="h-36 w-full" role="img" aria-label="Curva de lucro acumulado">
      <line x1="0" x2={pontos.W} y1={pontos.zeroY} y2={pontos.zeroY} stroke="rgba(255,255,255,.18)" strokeDasharray="4 4" />
      <polygon points={pontos.area} fill={cor} opacity="0.12" />
      <polyline points={pontos.linha} fill="none" stroke={cor} strokeWidth="2.5" strokeLinejoin="round" />
    </svg>
  );
}

// Barras (minuto/hora/dia) com valor e %.
function Barras({ titulo, barras }: { titulo: string; barras: ProfitBar[] }) {
  const max = Math.max(1, ...barras.map((b) => Math.abs(b.profit)));
  return (
    <div className="min-w-0">
      <h4 className="mb-1.5 text-[11px] font-bold uppercase tracking-wider text-zinc-400">{titulo}</h4>
      {barras.length === 0 ? <p className="text-xs text-zinc-600">Sem dados.</p> : (
        <ul className="space-y-1">
          {barras.slice(-12).map((b, i) => (
            <li key={`${b.label}-${i}`} className="grid grid-cols-[64px_1fr_92px] items-center gap-2 text-[11px]">
              <span className="truncate text-zinc-500" title={b.label}>{b.label}</span>
              <span className="h-3 overflow-hidden rounded bg-white/5">
                <span className={`block h-full rounded ${b.profit >= 0 ? "bg-emerald-400/80" : "bg-red-400/80"}`}
                  style={{ width: `${Math.max(2, (Math.abs(b.profit) / max) * 100)}%` }} />
              </span>
              <span className={`text-right tabular-nums ${corValor(b.profit)}`}>{fmtNumero(b.profit)} · {fmtPct(b.pct, 1)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// Pizza/donut em SVG com legenda e %.
function Pizza({ titulo, fatias }: { titulo: string; fatias: PieSlice[] }) {
  const total = fatias.reduce((s, f) => s + Math.abs(f.value), 0);
  let acumulado = 0;
  const R = 42; const C = 2 * Math.PI * R;
  return (
    <div className="min-w-0">
      <h4 className="mb-1.5 text-[11px] font-bold uppercase tracking-wider text-zinc-400">{titulo}</h4>
      {fatias.length === 0 || total === 0 ? <p className="text-xs text-zinc-600">Sem dados.</p> : (
        <div className="flex items-center gap-3">
          <svg viewBox="0 0 110 110" className="h-24 w-24 shrink-0 -rotate-90" role="img" aria-label={`Pizza: ${titulo}`}>
            <circle cx="55" cy="55" r={R} fill="none" stroke="rgba(255,255,255,.06)" strokeWidth="16" />
            {fatias.map((f, i) => {
              const fracao = Math.abs(f.value) / total;
              const inicio = acumulado; acumulado += fracao;
              return <circle key={`${f.label}-${i}`} cx="55" cy="55" r={R} fill="none"
                stroke={CORES[i % CORES.length]} strokeWidth="16"
                strokeDasharray={`${Math.max(0, fracao * C - 1.5)} ${C}`} strokeDashoffset={-inicio * C} />;
            })}
          </svg>
          <ul className="min-w-0 space-y-1 text-[11px]">
            {fatias.map((f, i) => (
              <li key={`${f.label}-${i}`} className="flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 shrink-0 rounded-sm" style={{ background: CORES[i % CORES.length] }} />
                <span className="truncate text-zinc-300" title={f.label}>{f.label}</span>
                <span className="ml-auto shrink-0 tabular-nums text-zinc-400">{fmtPct(f.pct, 1).replace("+", "")}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

// Anel de progresso da meta.
function AnelMeta({ pct }: { pct: number }) {
  const R = 30; const C = 2 * Math.PI * R;
  const limitado = Math.max(0, Math.min(100, pct));
  return (
    <svg viewBox="0 0 80 80" className="h-[76px] w-[76px] shrink-0 -rotate-90" role="img" aria-label={`Meta ${fmtNumero(pct, 0)}% atingida`}>
      <circle cx="40" cy="40" r={R} fill="none" stroke="rgba(255,255,255,.08)" strokeWidth="9" />
      <circle cx="40" cy="40" r={R} fill="none" stroke={pct >= 100 ? "#34d399" : "#00e5ff"} strokeWidth="9"
        strokeLinecap="round" strokeDasharray={`${(limitado / 100) * C} ${C}`} />
      <text x="40" y="45" textAnchor="middle" transform="rotate(90 40 40)" fill="#fff" fontSize="15" fontWeight="800">
        {fmtNumero(pct, 0)}%
      </text>
    </svg>
  );
}

export default function ProfitPanel({ defaultBroker }: { defaultBroker?: Broker }) {
  const [periodo, setPeriodo] = useState<string>("today");
  const [corretora, setCorretora] = useState<string>(defaultBroker ?? "");
  const [conta, setConta] = useState("");
  const [ativo, setAtivo] = useState("");
  const [estrategia, setEstrategia] = useState("");
  const [resultado, setResultado] = useState("");
  const [de, setDe] = useState("");
  const [ate, setAte] = useState("");
  const [dados, setDados] = useState<ProfitResponse | null>(null);
  const [metasTexto, setMetasTexto] = useState({ daily: "", weekly: "", monthly: "" });
  const [metasAutomaticas, setMetasAutomaticas] = useState(true);
  const [carregando, setCarregando] = useState(false);
  const [salvandoMetas, setSalvandoMetas] = useState(false);
  const [erro, setErro] = useState<string | null>(null);
  const [aviso, setAviso] = useState<string | null>(null);

  const carregar = useCallback(async () => {
    setCarregando(true);
    try {
      const r = await buscarLucro({
        period: periodo, broker: corretora || undefined, account: conta || undefined,
        symbol: ativo || undefined, strategy: estrategia || undefined, result: resultado || undefined,
        from: periodo === "custom" && de ? new Date(de).toISOString() : undefined,
        to: periodo === "custom" && ate ? new Date(ate).toISOString() : undefined,
      });
      setDados(r); setErro(null);
      setMetasAutomaticas(r.goals?.autoGoals !== false);
      setMetasTexto({ daily: String(r.goals?.daily ?? ""), weekly: String(r.goals?.weekly ?? ""), monthly: String(r.goals?.monthly ?? "") });
    } catch (e) { setErro(rotuloErro(e)); } finally { setCarregando(false); }
  }, [periodo, corretora, conta, ativo, estrategia, resultado, de, ate]);

  useEffect(() => { void carregar(); }, [carregar]);
  // Atualização leve a cada 30s (lucro aberto muda com o mercado).
  useEffect(() => {
    const id = window.setInterval(() => { if (!document.hidden) void carregar(); }, 60000);
    return () => window.clearInterval(id);
  }, [carregar]);

  const salvar = async () => {
    setSalvandoMetas(true); setErro(null);
    try {
      if (metasAutomaticas) {
        await salvarMetas({ daily: null, weekly: null, monthly: null, autoGoals: true });
        setAviso("Metas automáticas pela banca ativadas (2% / 5% / 15% da banca atual).");
      } else {
        await salvarMetas({
          daily: Number(metasTexto.daily.replace(",", ".")) || 0,
          weekly: Number(metasTexto.weekly.replace(",", ".")) || 0,
          monthly: Number(metasTexto.monthly.replace(",", ".")) || 0,
          autoGoals: false,
        });
        setAviso("Metas manuais salvas — são elas que valem agora.");
      }
      await carregar();
    } catch (e) { setErro(rotuloErro(e)); } finally { setSalvandoMetas(false); }
  };

  const realizado = dados?.summary.realized ?? null;
  const metas: { chave: "daily" | "weekly" | "monthly"; rotulo: string }[] = [
    { chave: "daily", rotulo: "Meta diária" }, { chave: "weekly", rotulo: "Meta semanal" }, { chave: "monthly", rotulo: "Meta mensal" },
  ];

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 overflow-y-auto p-3 text-sm text-zinc-200">
      {/* Filtros */}
      <section aria-label="Filtros do lucro" className="rounded-lg border border-white/10 bg-white/[0.03] p-3">
        <div className="mb-2 flex flex-wrap gap-1" role="group" aria-label="Período">
          {PERIODOS.map((p) => (
            <button key={p.valor} type="button" onClick={() => setPeriodo(p.valor)} aria-pressed={periodo === p.valor}
              className={`rounded-md px-2 py-1 text-[11px] font-bold ${periodo === p.valor ? "bg-[#00e5ff] text-black" : "bg-white/5 text-zinc-400 hover:text-white"}`}>{p.rotulo}</button>
          ))}
          <button type="button" onClick={() => void carregar()} className="ml-auto flex items-center gap-1 rounded-md bg-white/5 px-2 py-1 text-[11px] font-bold text-zinc-300 hover:text-white">
            {carregando ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />} Atualizar
          </button>
        </div>
        {periodo === "custom" && (
          <div className="mb-2 grid grid-cols-2 gap-2">
            <div><label htmlFor="lucro-de" className={rotuloCls}>De (data e hora)</label>
              <input id="lucro-de" type="datetime-local" value={de} onChange={(e) => setDe(e.target.value)} className={inputCls} /></div>
            <div><label htmlFor="lucro-ate" className={rotuloCls}>Até (data e hora)</label>
              <input id="lucro-ate" type="datetime-local" value={ate} onChange={(e) => setAte(e.target.value)} className={inputCls} /></div>
          </div>
        )}
        <div className="grid grid-cols-2 gap-2 min-[560px]:grid-cols-5">
          <div><label htmlFor="lucro-corretora" className={rotuloCls}>Corretora</label>
            <select id="lucro-corretora" value={corretora} onChange={(e) => setCorretora(e.target.value)} className={inputCls}>
              <option value="">Todas</option><option value="deriv">Deriv</option><option value="binance">Binance</option>
            </select></div>
          <div><label htmlFor="lucro-conta" className={rotuloCls}>Conta</label>
            <input id="lucro-conta" placeholder="ID da conta" value={conta} onChange={(e) => setConta(e.target.value)} className={inputCls} /></div>
          <div><label htmlFor="lucro-ativo" className={rotuloCls}>Ativo</label>
            <input id="lucro-ativo" placeholder="Ex.: BTC" value={ativo} onChange={(e) => setAtivo(e.target.value)} className={inputCls} /></div>
          <div><label htmlFor="lucro-estrategia" className={rotuloCls}>Estratégia</label>
            <select id="lucro-estrategia" value={estrategia} onChange={(e) => setEstrategia(e.target.value)} className={inputCls}>
              <option value="">Todas</option><option value="manual">Manual</option>
              <option value="bit-action">Bit Action</option><option value="sola-action">Sola Action</option>
            </select></div>
          <div><label htmlFor="lucro-resultado" className={rotuloCls}>Resultado</label>
            <select id="lucro-resultado" value={resultado} onChange={(e) => setResultado(e.target.value)} className={inputCls}>
              <option value="">Todos</option><option value="win">Lucro (win)</option>
              <option value="loss">Prejuízo (loss)</option><option value="open">Em aberto</option>
            </select></div>
        </div>
      </section>

      {erro && <p role="alert" className="rounded-lg border border-red-500/40 bg-red-500/10 p-2.5 text-xs text-red-200">{erro}</p>}
      {aviso && <p className="rounded-lg border border-cyan-400/30 bg-cyan-400/10 p-2.5 text-xs text-cyan-100">{aviso}</p>}
      {!dados && !erro && <p className="flex items-center gap-2 py-8 text-sm text-zinc-500"><Loader2 className="h-4 w-4 animate-spin" /> Carregando lucro…</p>}

      {dados && (
        <>
          {/* Resumo + KPIs */}
          <section aria-label="Resumo do lucro" className="grid grid-cols-2 gap-2 min-[560px]:grid-cols-4">
            {[
              { rotulo: "Realizado", valor: dados.summary.realized, sufixo: "", inteiro: false },
              { rotulo: "Em aberto", valor: dados.summary.open, sufixo: "", inteiro: false },
              { rotulo: "Total (real. + aberto)", valor: dados.summary.realized + dados.summary.open, sufixo: "", inteiro: false },
              { rotulo: "Operações", valor: dados.summary.count, sufixo: "", inteiro: true },
            ].map((c) => (
              <div key={c.rotulo} className="rounded-lg border border-white/10 bg-white/[0.03] p-3">
                <p className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">{c.rotulo}</p>
                <p className={`mt-1 text-xl font-black tabular-nums ${c.inteiro ? "text-white" : corValor(c.valor)}`}>
                  {fmtNumero(c.valor, c.inteiro ? 0 : 2)}
                </p>
              </div>
            ))}
          </section>

          <section aria-label="Indicadores" className="grid grid-cols-3 gap-2 min-[560px]:grid-cols-6">
            {[
              { rotulo: "Win rate", texto: fmtPct(dados.kpis.winRate, 1).replace("+", "") },
              { rotulo: "Retorno", texto: fmtPct(dados.kpis.returnPct) },
              { rotulo: "Média/op.", texto: fmtNumero(dados.kpis.average) },
              { rotulo: "Maior win", texto: fmtNumero(dados.kpis.biggestWin) },
              { rotulo: "Maior loss", texto: fmtNumero(dados.kpis.biggestLoss) },
              { rotulo: "Profit factor", texto: fmtNumero(dados.kpis.profitFactor) },
            ].map((k) => (
              <div key={k.rotulo} className="rounded-lg border border-white/10 bg-black/40 p-2.5 text-center">
                <p className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">{k.rotulo}</p>
                <p className="mt-0.5 font-bold tabular-nums text-white">{k.texto}</p>
              </div>
            ))}
          </section>

          <section aria-label="Curva acumulada" className="rounded-lg border border-white/10 bg-white/[0.03] p-3">
            <h3 className="mb-1 text-xs font-bold uppercase tracking-wider text-zinc-300">Lucro acumulado no período</h3>
            <CurvaAcumulada serie={dados.series ?? []} />
          </section>

          <section aria-label="Barras por tempo" className="grid gap-4 rounded-lg border border-white/10 bg-white/[0.03] p-3 min-[720px]:grid-cols-3">
            <Barras titulo="Por minuto" barras={dados.barsMinute ?? []} />
            <Barras titulo="Por hora" barras={dados.barsHour ?? []} />
            <Barras titulo="Por dia" barras={dados.barsDay ?? []} />
          </section>

          <section aria-label="Distribuições" className="grid gap-4 rounded-lg border border-white/10 bg-white/[0.03] p-3 min-[720px]:grid-cols-2">
            <Pizza titulo="Por resultado" fatias={dados.pie?.result ?? []} />
            <Pizza titulo="Por estratégia" fatias={dados.pie?.strategy ?? []} />
            <Pizza titulo="Por corretora" fatias={dados.pie?.broker ?? []} />
            <Pizza titulo="Por ativo" fatias={dados.pie?.asset ?? []} />
          </section>

          {/* Metas */}
          <section aria-label="Metas" className="rounded-lg border border-white/10 bg-white/[0.03] p-3">
            <h3 className="mb-2 flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-zinc-300">
              <Target className="h-4 w-4 text-cyan-300" /> Metas (comparadas ao realizado do período filtrado)
            </h3>
            <label className="mb-3 flex cursor-pointer items-center justify-between gap-3 rounded-md border border-cyan-400/25 bg-cyan-400/5 px-3 py-2.5">
              <span className="text-xs">
                <strong className="text-white">Metas automáticas pela banca</strong><br />
                <span className="text-zinc-400">
                  {dados.goals?.bankrollStatus === "aguardando-banca"
                    ? "Aguardando banca: conecte uma corretora com saldo e as metas se calculam sozinhas (2% / 5% / 15%)."
                    : dados.goals?.source === "manual"
                      ? "Valendo agora: metas manuais explícitas. Ligue para derivar da banca atual."
                      : `Valendo agora: automáticas pela banca${dados.goals?.bankroll ? ` (${fmtNumero(dados.goals.bankroll.balance)} ${dados.goals.bankroll.currency})` : ""} — diária 2%, semanal 5%, mensal 15%.`}
                </span>
              </span>
              <input type="checkbox" checked={metasAutomaticas} onChange={(e) => setMetasAutomaticas(e.target.checked)}
                className="h-5 w-5 shrink-0 accent-cyan-400" aria-label="Metas automáticas pela banca" />
            </label>
            <div className="grid gap-3 min-[720px]:grid-cols-3">
              {metas.map(({ chave, rotulo }) => {
                const meta = dados.goals?.[chave] ?? 0;
                const pct = meta > 0 && realizado !== null ? (realizado / meta) * 100 : 0;
                const falta = meta > 0 && realizado !== null ? Math.max(0, meta - realizado) : null;
                return (
                  <div key={chave} className="flex items-center gap-3 rounded-lg border border-white/10 bg-black/40 p-3">
                    <AnelMeta pct={pct} />
                    <div className="min-w-0 flex-1">
                      <label htmlFor={`meta-${chave}`} className={rotuloCls}>{rotulo}</label>
                      <input id={`meta-${chave}`} inputMode="decimal" value={metasTexto[chave]} disabled={metasAutomaticas}
                        onChange={(e) => setMetasTexto((m) => ({ ...m, [chave]: e.target.value }))} className={`${inputCls} disabled:opacity-40`} />
                      <div className="mt-2 h-2 overflow-hidden rounded bg-white/5" aria-hidden="true">
                        <div className={`h-full rounded ${pct >= 100 ? "bg-emerald-400" : "bg-[#00e5ff]"}`}
                          style={{ width: `${Math.max(0, Math.min(100, pct))}%` }} />
                      </div>
                      <p className="mt-1.5 text-[11px] text-zinc-400">
                        {meta <= 0 ? (dados.goals?.bankrollStatus === "aguardando-banca" ? "Aguardando banca para calcular." : "Defina um valor para acompanhar.")
                          : falta === 0 ? "Meta atingida no período. 🎯"
                          : `Faltam ${fmtNumero(falta)} para bater.`}
                      </p>
                    </div>
                  </div>
                );
              })}
            </div>
            <button type="button" disabled={salvandoMetas} onClick={() => void salvar()}
              className="mt-3 flex w-full items-center justify-center gap-1.5 rounded-lg bg-[#00e5ff] px-3 py-2.5 text-xs font-black uppercase italic tracking-wide text-black shadow-[0_0_18px_rgba(0,229,255,.35)] transition hover:brightness-110 disabled:opacity-50">
              {salvandoMetas ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} Salvar metas
            </button>
          </section>

          {/* Histórico */}
          <section aria-label="Histórico de operações" className="rounded-lg border border-white/10 bg-white/[0.03] p-3">
            <h3 className="mb-2 text-xs font-bold uppercase tracking-wider text-zinc-300">Histórico de operações</h3>
            {(dados.operations ?? []).length === 0
              ? <p className="text-xs text-zinc-500">Nenhuma operação no período/filtros escolhidos.</p>
              : (
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[520px] text-left text-xs">
                    <thead><tr className="border-b border-white/10 text-zinc-500">
                      <th className="py-1.5 pr-2 font-semibold">Quando</th><th className="py-1.5 pr-2 font-semibold">Ativo</th>
                      <th className="py-1.5 pr-2 font-semibold">Estratégia</th><th className="py-1.5 pr-2 font-semibold">Corretora</th>
                      <th className="py-1.5 pr-2 text-right font-semibold">Stake</th><th className="py-1.5 text-right font-semibold">Lucro</th>
                    </tr></thead>
                    <tbody>
                      {dados.operations.map((op, i) => (
                        <tr key={String(op.id ?? i)} className="border-b border-white/5">
                          <td className="whitespace-nowrap py-1.5 pr-2 text-zinc-400">{fmtHora(op.closedAt ?? op.openedAt ?? op.createdAt ?? op.time)}</td>
                          <td className="py-1.5 pr-2 font-semibold text-white">{op.symbol ?? op.asset ?? "—"}</td>
                          <td className="py-1.5 pr-2 text-zinc-300">{op.strategy ?? "—"}</td>
                          <td className="py-1.5 pr-2 capitalize text-zinc-300">{op.broker ?? "—"}</td>
                          <td className="py-1.5 pr-2 text-right tabular-nums text-zinc-300">{fmtNumero(op.stake)}</td>
                          <td className={`py-1.5 text-right font-bold tabular-nums ${op.profit === undefined ? "text-zinc-500" : corValor(op.profit)}`}>{fmtNumero(op.profit)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
          </section>

          {/* Notas honestas vindas da API */}
          {(dados.notes ?? []).length > 0 && (
            <section aria-label="Limites e observações" className="rounded-lg border border-cyan-400/20 bg-cyan-400/5 p-3">
              <h3 className="mb-1.5 flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-cyan-200">
                <Info className="h-4 w-4" /> Limites honestos destes números
              </h3>
              <ul className="list-disc space-y-1 pl-4 text-xs leading-relaxed text-zinc-400">
                {dados.notes.map((n, i) => <li key={i}>{n}</li>)}
              </ul>
            </section>
          )}
        </>
      )}
    </div>
  );
}
