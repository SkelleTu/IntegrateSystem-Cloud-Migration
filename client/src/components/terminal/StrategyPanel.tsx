// Painel Bit Action / Sola Action: análise, veredito, logs, configurações e estado de risco.
// Execução é AUTOMÁTICA (demo e real) quando o sinal valida — sem confirmação manual.
import { useCallback, useEffect, useRef, useState } from "react";
import { Activity, AlertTriangle, Bot, Check, Eraser, Loader2, Play, RefreshCw, Save, ShieldAlert, X } from "lucide-react";
import {
  analisarAtivo, ativarOverrideSessao, buscarConfigEstrategia, buscarCopiaTeste, buscarEstadoEstrategia, buscarEstrategiaTeste, buscarLogsEstrategia,
  buscarOverrideSessao, buscarSaudeAutomacao, buscarVeredito, definirCopiaTeste, definirEstrategiaTeste, fmtHora, fmtMs, fmtNumero, restaurarOverrideSessao, rodarCopiaTeste, rodarEstrategiaTeste,
  rotuloErro, salvarConfigEstrategia,
  type AutomationHealth, type CopySessionMode, type CopyTestState, type OriginalSessionOverrideState, type StrategyAsset, type StrategyLog, type StrategySettings, type StrategyState,
  type StrategyVerdict, type TestStrategyState,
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

// Risco da saúde da automação: mostra os campos conhecidos e, para o resto,
// só valores simples (número/texto/booleano) — objeto aninhado não vira chute.
const ROTULOS_RISCO: Record<string, string> = {
  canTrade: "Pode operar", sessionOpen: "Sessão aberta", pausedUntil: "Pausado até",
  opsToday: "Operações hoje", lossesToday: "Losses hoje", pnlToday: "PnL hoje",
  dailyLossLimit: "Limite perda/dia", bankroll: "Banca", enabled: "Automação ligada",
  stake: "Stake", riskPct: "Risco (%)", riskAmount: "Risco/operação",
};
function linhasRisco(risco: AutomationHealth["risk"] | undefined): { rotulo: string; valor: string }[] {
  if (!risco) return [];
  const linhas: { rotulo: string; valor: string }[] = [];
  for (const [chave, valor] of Object.entries(risco)) {
    if (chave === "reasons" || valor === null || valor === undefined) continue;
    const rotulo = ROTULOS_RISCO[chave] ?? chave;
    if (typeof valor === "boolean") linhas.push({ rotulo, valor: valor ? "SIM" : "NÃO" });
    else if (typeof valor === "number") linhas.push({ rotulo, valor: fmtNumero(valor) });
    else if (typeof valor === "string" && valor) {
      linhas.push({ rotulo, valor: chave === "pausedUntil" ? fmtHora(valor) : valor });
    }
  }
  return linhas;
}

const inputCls = "w-full rounded-md border border-white/10 bg-black/50 px-2.5 py-1.5 text-sm text-white outline-none focus:border-cyan-400/60";
const rotuloCls = "mb-1 block text-[11px] font-semibold uppercase tracking-wider text-zinc-400";

// Estratégia de Teste (paridade 17/12/2026): prova DEMO na mesma estrutura
// autônoma — sinal simples BTC 1M vs MA5, stake fixo USD 4 em 2 contratos,
// sessão desviada só nesta prova, monitor fecha em até 4min. Toggle próprio.
function TestStrategyCard({ onDone }: { onDone?: () => void }) {
  const [st, setSt] = useState<TestStrategyState | null>(null);
  const [rodando, setRodando] = useState(false);
  const [alternando, setAlternando] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const carregar = useCallback(async () => {
    try { setSt(await buscarEstrategiaTeste()); } catch { /* card complementar */ }
  }, []);
  useEffect(() => {
    void carregar();
    const id = window.setInterval(() => { if (!document.hidden) void carregar(); }, 10000);
    return () => window.clearInterval(id);
  }, [carregar]);

  const rodar = async () => {
    setRodando(true); setMsg(null);
    try {
      const r = await rodarEstrategiaTeste();
      setMsg(r.reason);
      onDone?.();
    } catch (e) {
      setMsg(`Estratégia de Teste não concluiu: ${rotuloErro(e)}`);
    } finally { setRodando(false); void carregar(); }
  };
  const alternar = async () => {
    if (!st) return;
    setAlternando(true);
    try {
      const novo = await definirEstrategiaTeste(!st.enabled);
      setSt(novo);
      setMsg(novo.enabled
        ? "Estratégia de Teste ativada — pronta para rodar a prova na DEMO."
        : "Estratégia de Teste desativada — nenhuma nova prova dispara.");
    } catch (e) {
      setMsg(`Não foi possível ${st.enabled ? "desativar" : "ativar"} a Estratégia de Teste: ${rotuloErro(e)}`);
    } finally { setAlternando(false); }
  };

  const open = st?.openManaged ?? null;
  return (
    <section aria-label="Estratégia de Teste — prova na conta DEMO"
      className="rounded-lg border border-violet-400/30 bg-violet-400/[0.06] p-3">
      <div className="flex flex-wrap items-baseline gap-x-2">
        <h3 className="text-xs font-black uppercase italic tracking-wide text-white">Estratégia de Teste</h3>
        <span className="rounded bg-violet-400/20 px-1.5 py-0.5 text-[10px] font-black uppercase text-violet-200">prova · DEMO</span>
        <span className={`ml-auto text-[11px] font-bold ${!st ? "text-zinc-500" : st.enabled ? "text-emerald-300" : "text-red-300"}`}>
          {!st ? "verificando…" : st.enabled ? "ativada" : "desativada"}
        </span>
      </div>
      <p className="mt-1 text-[11px] leading-relaxed text-zinc-400">
        Sinal bem simples no BTC (último fechamento de 1M vs média móvel curta de 5 velas, sem IA) na{" "}
        <strong className="text-zinc-100">mesma estrutura autônoma da Bit Action</strong>: guardas, claim único,
        2 contratos divididos, posição gerenciada e monitoramento contínuo (parcial de 50% no alvo 1, break-even após
        1:1, trailing). Só na conta <strong className="text-zinc-100">DEMO</strong>{st?.accountId ? <> ({st.accountId})</> : null}{" "}
        (a real nunca é tocada), stake fixo de USD 4 no total, fecha sozinha em até 4 minutos pelo monitor.
        Só a guarda de sessão é desviada nesta prova rotulada — todas as outras valem.
      </p>
      {open && (
        <p className="mt-1.5 text-[11px] font-semibold tabular-nums text-amber-200" aria-live="polite">
          Prova aberta agora: posição gerenciada #{open.id ?? "—"} · {open.direction.toUpperCase()} BTC
          {" · entrada "}{fmtNumero(open.entry)}{" · alvo 1 "}{fmtNumero(open.tp1)}{" · alvo 2 "}{fmtNumero(open.tp2)}
          {" — o monitoramento fecha em até 4 min."}
        </p>
      )}
      {!open && st?.lastManaged?.state === "closed" && (
        <p className="mt-1.5 text-[11px] text-zinc-500">
          Última prova encerrada (posição #{st.lastManaged.id ?? "—"}
          {st.lastManaged.closedReason ? `: ${st.lastManaged.closedReason}` : ""}).
        </p>
      )}
      <div className="mt-2 flex gap-2">
        <button type="button" onClick={() => void rodar()} disabled={rodando || !st?.enabled}
          className="flex min-w-0 flex-1 items-center justify-center gap-1.5 rounded-lg bg-violet-400 px-3 py-2.5 text-[11px] font-black uppercase italic tracking-wide text-black transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50">
          {rodando ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
          {rodando
            ? "Estratégia de Teste disparando na DEMO…"
            : open
              ? "Prova já aberta — acompanhar no monitoramento"
              : "Rodar Estratégia de Teste agora (DEMO)"}
        </button>
        <button type="button" onClick={() => void alternar()} disabled={alternando || !st}
          aria-label={st?.enabled ? "Desativar Estratégia de Teste" : "Ativar Estratégia de Teste"}
          className="flex-none rounded-lg border border-white/15 bg-white/5 px-3 py-2.5 text-[11px] font-bold text-zinc-200 hover:text-white disabled:opacity-50">
          {st?.enabled ? "Desativar" : "Ativar"}
        </button>
      </div>
      {msg && <p role="status" className="mt-1.5 text-[11px] leading-relaxed text-zinc-300">{msg}</p>}
    </section>
  );
}

// Override temporário de sessão da Bit Action ORIGINAL (18/12/2026):
// janela de teste de 15min fora do padrão do sócio, só BTC/ETH, execução
// SOMENTE na DEMO DOT93175186 com teto USD 4; auto-restaura ao expirar.
function SessionOverrideCard({ onDone }: { onDone?: () => void }) {
  const [st, setSt] = useState<OriginalSessionOverrideState | null>(null);
  const [ocupado, setOcupado] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [agora, setAgora] = useState(Date.now());

  const carregar = useCallback(async () => {
    try { setSt(await buscarOverrideSessao()); } catch { /* card complementar */ }
  }, []);
  useEffect(() => {
    void carregar();
    const id = window.setInterval(() => { if (!document.hidden) void carregar(); }, 10000);
    const tick = window.setInterval(() => setAgora(Date.now()), 1000);
    return () => { window.clearInterval(id); window.clearInterval(tick); };
  }, [carregar]);

  const alternar = async () => {
    if (!st) return;
    setOcupado(true); setMsg(null);
    try {
      const novo = st.active
        ? await restaurarOverrideSessao()
        : await ativarOverrideSessao();
      setSt(novo);
      setMsg(novo.active
        ? "Override ATIVO por 15 min — rode a análise BTC/ETH agora, dentro da janela (só DEMO, teto USD 4). O padrão volta sozinho ao expirar."
        : "Padrão do sócio restaurado — sessões normais de Brasília, conta e sizing normais.");
      onDone?.();
    } catch (e) {
      setMsg(`Não foi possível ${st.active ? "restaurar o padrão" : "ativar o override"}: ${rotuloErro(e)}`);
    } finally { setOcupado(false); void carregar(); }
  };

  const segundosRestantes = st?.active && st.endsAt
    ? Math.max(0, Math.ceil((new Date(st.endsAt).getTime() - agora) / 1000))
    : 0;
  const mm = String(Math.floor(segundosRestantes / 60)).padStart(2, "0");
  const ss = String(segundosRestantes % 60).padStart(2, "0");

  return (
    <section aria-label="Override temporário de sessão da Bit Action original"
      className={`rounded-lg border p-3 ${st?.active ? "border-amber-400/50 bg-amber-400/[0.08]" : "border-amber-400/25 bg-amber-400/[0.04]"}`}>
      <div className="flex flex-wrap items-baseline gap-x-2">
        <h3 className="text-xs font-black uppercase italic tracking-wide text-white">
          Override temporário de sessão — Bit Action original
        </h3>
        <span className="rounded bg-amber-400/20 px-1.5 py-0.5 text-[10px] font-black uppercase text-amber-200">
          original · DEMO · teto USD 4
        </span>
        <span className={`ml-auto text-[11px] font-bold tabular-nums ${!st ? "text-zinc-500" : st.active ? "text-amber-300" : "text-zinc-400"}`} aria-live="polite">
          {!st ? "verificando…" : st.active ? `ATIVO — restam ${mm}:${ss}` : "inativo — padrão do sócio"}
        </span>
      </div>
      <p className="mt-1 text-[11px] leading-relaxed text-zinc-400">
        Abre uma <strong className="text-zinc-100">janela de teste de 15 minutos</strong> na estratégia{" "}
        <strong className="text-zinc-100">original</strong> (BTC/ETH), fora das sessões padrão{" "}
        {st?.standardWindows ?? "04h–07h, 09h30–12h, 14h–17h (Brasília)"} — o padrão não é alterado e{" "}
        <strong className="text-zinc-100">volta sozinho ao expirar</strong> (ou restaure na hora).
        Durante o override, execução <strong className="text-zinc-100">somente na conta DEMO {st?.accountId ?? "DOT93175186"}</strong>{" "}
        com <strong className="text-zinc-100">teto rígido de USD 4</strong> (2× USD 2); a conta real é recusada
        mesmo se selecionada. Checklist 7/7, guardas, claim e monitor idênticos. SOL, cópia e teste não mudam.
      </p>
      {st && (
        <p className="mt-1 text-[11px] leading-relaxed text-zinc-300" aria-live="polite">
          Sessão da original agora:{" "}
          <strong className={st.sessionOpen ? "text-emerald-300" : "text-zinc-400"}>
            {st.sessionOpen ? "ABERTA" : "FECHADA"}
          </strong>{" "}— {st.sessionLabel}
        </p>
      )}
      {st && !st.accountAvailable && (
        <p className="mt-1 text-[11px] font-semibold leading-relaxed text-red-300">
          Conta DEMO {st.accountId} não encontrada na credencial Deriv — sob o override nenhuma ordem sai (sem fallback para outra conta).
        </p>
      )}
      {st && !st.automationEnabled && (
        <p className="mt-1 text-[11px] font-semibold leading-relaxed text-amber-200">
          Automação original desligada nas configurações — o override não desvia esse interruptor; ligue a automação para a rodada executar.
        </p>
      )}
      {st?.mirrorMode && (
        <p className="mt-1 text-[11px] font-semibold leading-relaxed text-amber-200">
          Modo espelho ligado: a Aura analisa e grava, quem executa é o ambiente interno.
        </p>
      )}
      <button type="button" onClick={() => void alternar()} disabled={ocupado || !st}
        aria-pressed={Boolean(st?.active)}
        className={`mt-2 flex w-full items-center justify-center gap-1.5 rounded-lg px-3 py-2.5 text-[11px] font-black uppercase italic tracking-wide transition disabled:cursor-not-allowed disabled:opacity-50 ${st?.active ? "border border-amber-400/50 bg-amber-400/10 text-amber-100 hover:bg-amber-400/20" : "bg-amber-400 text-black hover:brightness-110"}`}>
        {ocupado ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
        {st?.active
          ? "Restaurar padrão do sócio agora"
          : "Ativar override de sessão por 15 min (só DEMO, teto USD 4)"}
      </button>
      {msg && <p role="status" className="mt-1.5 text-[11px] leading-relaxed text-zinc-300">{msg}</p>}
    </section>
  );
}


// Cópia de teste — sessões alternáveis (18/12/2026): aba própria com
// cópia fiel de Bit Action BTC/ETH e Sola Action SOL (mesma análise,
// checklist 7/7, stop/RR e estrutura), DEMO apenas, teto USD 4,
// interruptor próprio e modo de sessão alternável com efeito imediato.
const MODOS_COPIA: { mode: CopySessionMode; titulo: string; detalhe: string }[] = [
  {
    mode: "normal",
    titulo: "Sessões normais",
    detalhe: "04h–07h, 09h30–12h e 14h–17h (Brasília) — igual às originais.",
  },
  {
    mode: "janela-teste",
    titulo: "Janela de teste agora (~1 min)",
    detalhe: "Operável já, por cerca de 1 minuto, só na cópia DEMO. Selecionar de novo rearma.",
  },
  {
    mode: "sempre-operavel",
    titulo: "Sempre operável",
    detalhe: "Sessão da cópia sempre aberta (só a cópia na DEMO; originais seguem normais).",
  },
];

function CopyTestCard({ onDone }: { onDone?: () => void }) {
  const [st, setSt] = useState<CopyTestState | null>(null);
  const [ocupado, setOcupado] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [logsCopia, setLogsCopia] = useState<StrategyLog[]>([]);
  const [agora, setAgora] = useState(Date.now());

  const carregar = useCallback(async () => {
    try { setSt(await buscarCopiaTeste()); } catch { /* aba complementar */ }
    try {
      const r = await buscarLogsEstrategia(undefined, 200);
      setLogsCopia((r.logs ?? []).filter((l) => l.message.includes("Cópia de teste")).slice(-12));
    } catch { /* logs são complementares */ }
  }, []);
  useEffect(() => {
    void carregar();
    const id = window.setInterval(() => { if (!document.hidden) void carregar(); }, 5000);
    const tick = window.setInterval(() => setAgora(Date.now()), 1000);
    return () => { window.clearInterval(id); window.clearInterval(tick); };
  }, [carregar]);

  const aplicar = async (input: { enabled?: boolean; sessionMode?: CopySessionMode }, texto: string) => {
    setOcupado(true); setMsg(null);
    try {
      const novo = await definirCopiaTeste(input);
      setSt(novo);
      setMsg(novo.runReason ? `${texto} ${novo.runReason}` : texto);
      onDone?.();
    } catch (e) {
      setMsg(`Não foi possível aplicar na cópia: ${rotuloErro(e)}`);
    } finally { setOcupado(false); void carregar(); }
  };

  const rodar = async () => {
    setOcupado(true); setMsg(null);
    try {
      const r = await rodarCopiaTeste();
      setSt(r.state);
      setMsg(r.reason);
      onDone?.();
    } catch (e) {
      setMsg(`Cópia de teste não disparou: ${rotuloErro(e)}`);
    } finally { setOcupado(false); void carregar(); }
  };

  const segundosJanela = st?.windowEndsAt
    ? Math.max(0, Math.ceil((new Date(st.windowEndsAt).getTime() - agora) / 1000))
    : 0;

  return (
    <section aria-label="Cópia de teste — sessões alternáveis"
      className="rounded-lg border border-emerald-400/30 bg-emerald-400/[0.05] p-3">
      <div className="flex flex-wrap items-baseline gap-x-2">
        <h3 className="text-xs font-black uppercase italic tracking-wide text-white">
          Cópia de teste — sessões alternáveis
        </h3>
        <span className="rounded bg-emerald-400/20 px-1.5 py-0.5 text-[10px] font-black uppercase text-emerald-200">
          cópia · DEMO · teto USD 4
        </span>
        <span className={`ml-auto text-[11px] font-bold ${!st ? "text-zinc-500" : st.enabled ? "text-emerald-300" : "text-red-300"}`}>
          {!st ? "verificando…" : st.enabled ? (st.running ? "ligada · rodando agora" : "ligada") : "desligada"}
        </span>
      </div>
      <p className="mt-1 text-[11px] leading-relaxed text-zinc-400">
        Cópia fiel da <strong className="text-zinc-100">Bit Action (BTC/ETH)</strong> e da{" "}
        <strong className="text-zinc-100">Sola Action (SOL)</strong>: mesma análise, checklist 7/7,
        stop ≤ 1,5%, RR ≥ 1:2, guardas de risco, claim único, 2 contratos divididos e monitoramento
        (parcial, break-even, trailing). Só na conta <strong className="text-zinc-100">DEMO</strong>
        {st?.accountId ? <> ({st.accountId})</> : null} — a real nunca é tocada — com{" "}
        <strong className="text-zinc-100">teto duro de USD 4 no total</strong> e interruptor próprio.
        As estratégias originais ficam intactas, nas sessões normais.
      </p>
      <p className="mt-1 text-[11px] leading-relaxed text-amber-200/90">
        SOL honesto: a Sola Action analisa e grava veredito na cópia, mas{" "}
        <strong>não executa</strong> — SOL não existe na Deriv e a cópia não usa Binance
        (para nunca tocar conta real). BTC e ETH executam na DEMO.
      </p>

      <div className="mt-2 flex items-center justify-between gap-3 rounded-md border border-white/10 bg-black/40 px-3 py-2.5">
        <span className="text-xs">
          <strong className="text-white">Interruptor da cópia</strong><br />
          <span className="text-zinc-500">
            {st?.enabled
              ? "Ligada: analisa/executa na DEMO conforme o modo de sessão abaixo."
              : "Desligada: nenhuma nova análise/execução da cópia (posição aberta segue gerenciada)."}
          </span>
        </span>
        <button type="button" disabled={ocupado || !st}
          onClick={() => void aplicar({ enabled: !st?.enabled }, st?.enabled ? "Cópia desligada com efeito imediato." : "Cópia ligada com efeito imediato.")}
          aria-pressed={Boolean(st?.enabled)}
          className={`flex-none rounded-lg px-3 py-2.5 text-[11px] font-black uppercase italic tracking-wide transition disabled:opacity-50 ${st?.enabled ? "border border-red-400/40 bg-red-500/10 text-red-200" : "bg-emerald-400 text-black hover:brightness-110"}`}>
          {st?.enabled ? "Desligar cópia" : "Ligar cópia"}
        </button>
      </div>

      <fieldset className="mt-2">
        <legend className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
          Modo de sessão da cópia (efeito imediato, registrado em log)
        </legend>
        <div className="grid grid-cols-1 gap-2 min-[520px]:grid-cols-3" role="radiogroup" aria-label="Modo de sessão da cópia">
          {MODOS_COPIA.map(({ mode, titulo, detalhe }) => {
            const ativo = st?.sessionMode === mode;
            return (
              <button key={mode} type="button" role="radio" aria-checked={ativo} disabled={ocupado || !st}
                onClick={() => void aplicar({ sessionMode: mode }, `Modo da cópia: ${titulo} — valendo já.`)}
                className={`rounded-lg border p-2.5 text-left transition disabled:opacity-50 ${ativo ? "border-emerald-400/70 bg-emerald-400/15 shadow-[0_0_14px_rgba(52,211,153,.25)]" : "border-white/10 bg-white/[0.03] hover:border-emerald-400/40"}`}>
                <span className={`block text-xs font-black ${ativo ? "text-emerald-200" : "text-white"}`}>
                  {ativo ? "● " : "○ "}{titulo}
                </span>
                <span className="mt-0.5 block text-[11px] leading-relaxed text-zinc-400">{detalhe}</span>
              </button>
            );
          })}
        </div>
      </fieldset>

      {st && (
        <p className="mt-2 text-[11px] leading-relaxed text-zinc-300" aria-live="polite">
          Sessão da cópia agora:{" "}
          <strong className={st.sessionOpen ? "text-emerald-300" : "text-zinc-400"}>
            {st.sessionOpen ? "ABERTA" : "FECHADA"}
          </strong>{" "}
          — {st.sessionLabel}
          {st.sessionMode === "janela-teste" && segundosJanela > 0 && (
            <> · <strong className="tabular-nums text-emerald-200">fecha em {segundosJanela}s</strong></>
          )}
          {st.sessionMode === "janela-teste" && segundosJanela === 0 && (
            <> · selecione “Janela de teste agora” de novo para rearmar ~1 min</>
          )}
        </p>
      )}

      <button type="button" onClick={() => void rodar()} disabled={ocupado || !st?.enabled}
        className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-lg bg-emerald-400 px-3 py-2.5 text-[11px] font-black uppercase italic tracking-wide text-black transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50">
        {ocupado || st?.running ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
        {st?.running ? "Cópia rodando agora (BTC → ETH → SOL)…" : "Rodar cópia agora (BTC → ETH → SOL, DEMO)"}
      </button>
      {msg && <p role="status" className="mt-1.5 text-[11px] leading-relaxed text-zinc-300">{msg}</p>}

      {st && st.openPositions.length > 0 && (
        <div className="mt-2">
          <h4 className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">Posições abertas da cópia (DEMO)</h4>
          <ul className="space-y-1 text-[11px] tabular-nums text-amber-200">
            {st.openPositions.map((pos) => (
              <li key={String(pos.id)} className="rounded-md border border-white/10 bg-black/40 px-2 py-1.5">
                #{pos.id ?? "—"} · {pos.direction.toUpperCase()} {pos.asset} · entrada {fmtNumero(pos.entry)}
                {" · alvo 1 "}{fmtNumero(pos.tp1)}{" · alvo 2 "}{fmtNumero(pos.tp2)}
                {pos.contractIds.length > 0 && <> · contratos {pos.contractIds.map((id) => `#${id}`).join(" e ")}</>}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="mt-2">
        <h4 className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">Últimos vereditos da cópia</h4>
        <ul className="space-y-1.5">
          {["BTC", "ETH", "SOL"].map((asset) => {
            const v = st?.lastVerdicts.find((x) => x.asset === asset);
            const info = st?.assets.find((x) => x.asset === asset);
            return (
              <li key={asset} className="rounded-md border border-white/10 bg-black/40 p-2 text-xs leading-relaxed">
                <span className="font-black text-white">{asset}</span>{" "}
                <span className={`rounded px-1.5 py-0.5 text-[10px] font-black uppercase ${info?.tradable ? "bg-emerald-400/20 text-emerald-200" : "bg-amber-400/20 text-amber-200"}`}>
                  {info?.tradable ? "executa na DEMO" : "só análise"}
                </span>{" "}
                {v ? (
                  <>
                    <span className="font-bold text-cyan-200">{v.verdict || "—"}</span>
                    <span className="text-zinc-500"> · {fmtHora(v.createdAt)} · sessão da cópia {v.sessionOpen ? "aberta" : "fechada"}</span>
                    {v.summary && <span className="block text-zinc-300">{v.summary}</span>}
                  </>
                ) : <span className="text-zinc-500">sem veredito da cópia ainda — ligue e rode agora.</span>}
              </li>
            );
          })}
        </ul>
      </div>

      {logsCopia.length > 0 && (
        <div className="mt-2">
          <h4 className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">Logs recentes da cópia</h4>
          <div className="max-h-40 overflow-y-auto rounded-md border border-white/10 bg-black/60 p-2 font-mono text-[11px] leading-relaxed">
            {logsCopia.map((l) => (
              <p key={String(l.id)} className="whitespace-pre-wrap break-words">
                <span className="text-zinc-600">{fmtHora(l.createdAt)}</span>{" "}
                <span className="font-bold text-violet-300">[{l.asset}]</span>{" "}
                <span className={classeNivel(l.level)}>{l.message}</span>
              </p>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

export default function StrategyPanel({ onAnalyzeDone }: { onAnalyzeDone?: () => void }) {
  const [aba, setAba] = useState<"originais" | "copia">("originais");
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
  const [saude, setSaude] = useState<AutomationHealth | null>(null);
  const [saudeErro, setSaudeErro] = useState<string | null>(null);
  const [carregandoSaude, setCarregandoSaude] = useState(false);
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

  // Logs: 5s durante a rodada, 30s fora dela. Estado de risco acompanha no mesmo ritmo lento.
  useEffect(() => {
    void carregarLogs();
    const id = window.setInterval(() => { if (!document.hidden) void carregarLogs(); }, analisando ? 5000 : 30000);
    return () => window.clearInterval(id);
  }, [carregarLogs, analisando]);

  useEffect(() => {
    const id = window.setInterval(() => { if (!document.hidden) void carregarEstado(); }, 30000);
    return () => window.clearInterval(id);
  }, [carregarEstado]);

  // Saúde da automação: leitura modesta a cada 45s (custo da Aura), erro visível
  // no próprio card e última leitura boa preservada.
  const carregarSaude = useCallback(async () => {
    setCarregandoSaude(true);
    try { setSaude(await buscarSaudeAutomacao()); setSaudeErro(null); }
    catch (e) { setSaudeErro(rotuloErro(e)); }
    finally { setCarregandoSaude(false); }
  }, []);
  useEffect(() => {
    void carregarSaude();
    const id = window.setInterval(() => { if (!document.hidden) void carregarSaude(); }, 45000);
    return () => window.clearInterval(id);
  }, [carregarSaude]);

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
      <div className="grid grid-cols-2 gap-2" role="tablist" aria-label="Estratégias originais ou cópia de teste">
        <button type="button" role="tab" aria-selected={aba === "originais"} onClick={() => setAba("originais")}
          className={`rounded-lg px-3 py-2.5 text-xs font-black uppercase italic tracking-wide transition ${aba === "originais" ? "bg-[#00e5ff] text-black shadow-[0_0_18px_rgba(0,229,255,.45)]" : "border border-cyan-400/30 bg-cyan-400/10 text-cyan-100 hover:bg-cyan-400/20"}`}>
          Bit Action · Sola Action
        </button>
        <button type="button" role="tab" aria-selected={aba === "copia"} onClick={() => setAba("copia")}
          className={`rounded-lg px-3 py-2.5 text-xs font-black uppercase italic tracking-wide transition ${aba === "copia" ? "bg-emerald-400 text-black shadow-[0_0_18px_rgba(52,211,153,.4)]" : "border border-emerald-400/30 bg-emerald-400/10 text-emerald-100 hover:bg-emerald-400/20"}`}>
          Cópia de teste — sessões alternáveis
        </button>
      </div>
      {aba === "copia" ? (
        <CopyTestCard onDone={() => { void carregarLogs(); void carregarEstado(); void carregarSaude(); onAnalyzeDone?.(); }} />
      ) : (
      <>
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

      <SessionOverrideCard onDone={() => { void carregarLogs(); void carregarEstado(); void carregarSaude(); onAnalyzeDone?.(); }} />

      <TestStrategyCard onDone={() => { void carregarLogs(); void carregarEstado(); void carregarSaude(); onAnalyzeDone?.(); }} />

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

      {/* Saúde da automação (análise, monitor, canal, contas, risco) */}
      <section aria-label="Saúde da automação" className="rounded-lg border border-white/10 bg-white/[0.03] p-3">
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <h3 className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-zinc-300">
            <Activity className="h-4 w-4 text-cyan-300" /> Saúde da automação
          </h3>
          <span className="text-[11px] text-zinc-500">
            {saude ? `atualizado em ${fmtHora(saude.generatedAt)} · relê a cada 45s` : "relê a cada 45s"}
          </span>
          <button type="button" disabled={carregandoSaude} onClick={() => void carregarSaude()}
            className="ml-auto flex items-center gap-1 rounded-md bg-white/5 px-2 py-1 text-[11px] font-bold text-zinc-300 hover:text-white disabled:opacity-40">
            {carregandoSaude ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />} Atualizar
          </button>
        </div>
        {saudeErro && (
          <p role="alert" className="mb-2 rounded-md border border-red-500/40 bg-red-500/10 p-2 text-xs text-red-200">
            Falha ao ler a saúde da automação: {saudeErro}
            {saude ? ` Mostrando a última leitura boa (${fmtHora(saude.generatedAt)}).` : ""}
          </p>
        )}
        {saude ? (
          <div className="space-y-3">
            <dl className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-xs min-[420px]:grid-cols-4">
              <div><dt className="text-zinc-500">Monitor</dt>
                <dd className={saude.monitor.alive ? "font-bold text-emerald-300" : "font-bold text-red-300"}>
                  {saude.monitor.alive ? "Vivo" : "MORTO"}{saude.monitor.running ? " · rodando" : ""}
                </dd></div>
              <div><dt className="text-zinc-500">Último ciclo</dt><dd className="font-bold tabular-nums text-white">{fmtHora(saude.monitor.lastCycleAt)}</dd></div>
              <div><dt className="text-zinc-500">Análise</dt>
                <dd className={saude.analysis.stuck ? "font-bold text-red-300" : saude.analysis.running ? "font-bold text-cyan-200" : "font-bold text-zinc-300"}>
                  {saude.analysis.stuck ? "TRAVADA" : saude.analysis.running ? "Rodando" : "Parada"}
                </dd></div>
              <div><dt className="text-zinc-500">Recuperações</dt><dd className="font-bold tabular-nums text-white">{saude.analysis.recoveries}</dd></div>
              <div><dt className="text-zinc-500">Última rodada</dt><dd className="font-bold tabular-nums text-white">{fmtHora(saude.analysis.lastRoundCompletedAt ?? saude.analysis.lastRoundStartedAt)}</dd></div>
              <div><dt className="text-zinc-500">Próxima rodada</dt><dd className="font-bold tabular-nums text-white">{fmtHora(saude.analysis.nextRoundAt)}</dd></div>
              <div><dt className="text-zinc-500">Posições gerenciadas</dt><dd className="font-bold tabular-nums text-white">{saude.positions.openManaged} aberta(s)</dd></div>
              <div><dt className="text-zinc-500">Estratégia de Teste</dt>
                <dd className="font-bold text-white">
                  {saude.testStrategy
                    ? `${saude.testStrategy.enabled ? "ativada" : "desativada"}${saude.testStrategy.openManaged ? ` · prova aberta #${saude.testStrategy.openManaged.id ?? "—"}` : saude.testStrategy.lastManaged?.state === "closed" ? ` · última prova #${saude.testStrategy.lastManaged.id ?? "—"} encerrada` : ""}`
                    : "—"}
                </dd></div>
              <div><dt className="text-zinc-500">Cópia de teste</dt>
                <dd className="font-bold text-white">
                  {saude.copyTest
                    ? `${saude.copyTest.enabled ? "ligada" : "desligada"} · ${saude.copyTest.sessionModeLabel} · sessão ${saude.copyTest.sessionOpen ? "aberta" : "fechada"}${saude.copyTest.openPositions.length ? ` · ${saude.copyTest.openPositions.length} posição(ões) DEMO` : ""}`
                    : "—"}
                </dd></div>
              <div><dt className="text-zinc-500">Conta selecionada</dt><dd className="truncate font-bold text-white">{saude.selectedAccountId || "—"}</dd></div>
              <div><dt className="text-zinc-500">Canal de abertura</dt>
                <dd className={saude.channel.ready ? "font-bold text-emerald-300" : saude.channel.preparing ? "font-bold text-cyan-200" : "font-bold text-red-300"}>
                  {saude.channel.ready ? "Pronto" : saude.channel.preparing ? "Preparando…" : "Não pronto"}
                </dd></div>
              <div><dt className="text-zinc-500">Latência de abertura</dt><dd className="font-bold tabular-nums text-white">{fmtMs(saude.channel.lastOpeningLatencyMs)}</dd></div>
              <div><dt className="text-zinc-500">Proposta / compra</dt>
                <dd className="font-bold tabular-nums text-white">{fmtMs(saude.channel.lastProposalMs)} / {fmtMs(saude.channel.lastBuyMs)}</dd></div>
              <div><dt className="text-zinc-500">Canal preparado em</dt><dd className="font-bold tabular-nums text-white">{fmtHora(saude.channel.preparedAt)}</dd></div>
            </dl>

            {saude.analysis.lastRoundError && (
              <p role="alert" className="rounded-md border border-red-500/40 bg-red-500/10 p-2 text-xs text-red-200">
                <strong>Erro da última rodada:</strong> {saude.analysis.lastRoundError}
              </p>
            )}
            {saude.channel.lastError && (
              <p role="alert" className="rounded-md border border-red-500/40 bg-red-500/10 p-2 text-xs text-red-200">
                <strong>Erro do canal:</strong> {saude.channel.lastError}
              </p>
            )}

            <div>
              <h4 className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">Últimos vereditos</h4>
              <ul className="space-y-1.5">
                {["BTC", "ETH"].map((asset) => {
                  const v = saude.analysis.lastVerdicts?.find((x) => x.asset?.toUpperCase() === asset);
                  return (
                    <li key={asset} className="rounded-md border border-white/10 bg-black/40 p-2 text-xs leading-relaxed">
                      <span className="font-black text-white">{asset}</span>{" "}
                      {v ? (
                        <>
                          <span className="font-bold text-cyan-200">{v.verdict || "—"}</span>
                          <span className="text-zinc-500"> · {fmtHora(v.createdAt)} · sessão {v.sessionOpen ? "aberta" : "fechada"}</span>
                          {v.summary && <span className="block text-zinc-300">{v.summary}</span>}
                        </>
                      ) : <span className="text-zinc-500">sem veredito registrado ainda.</span>}
                    </li>
                  );
                })}
                {(saude.analysis.lastVerdicts ?? [])
                  .filter((v) => !["BTC", "ETH"].includes(v.asset?.toUpperCase()))
                  .map((v, i) => (
                    <li key={`${v.asset}-${i}`} className="rounded-md border border-white/10 bg-black/40 p-2 text-xs leading-relaxed">
                      <span className="font-black text-white">{v.asset}</span>{" "}
                      <span className="font-bold text-cyan-200">{v.verdict || "—"}</span>
                      <span className="text-zinc-500"> · {fmtHora(v.createdAt)} · sessão {v.sessionOpen ? "aberta" : "fechada"}</span>
                      {v.summary && <span className="block text-zinc-300">{v.summary}</span>}
                    </li>
                  ))}
              </ul>
            </div>

            <div className="grid gap-3 min-[420px]:grid-cols-2">
              <div>
                <h4 className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">Saldos</h4>
                {saude.accounts?.length ? (
                  <ul className="space-y-1 text-xs">
                    {saude.accounts.map((a, i) => {
                      const id = a.id ?? a.accountId ?? `conta-${i + 1}`;
                      const selecionada = a.selected === true || (saude.selectedAccountId != null && id === saude.selectedAccountId);
                      return (
                        <li key={String(id)} className="flex items-center gap-2 rounded-md border border-white/10 bg-black/40 px-2 py-1.5">
                          {a.type && (
                            <span className={`rounded px-1.5 py-0.5 text-[10px] font-black uppercase ${/demo|virtual/i.test(a.type) ? "bg-cyan-400/20 text-cyan-200" : "bg-red-500/20 text-red-200"}`}>
                              {/demo|virtual/i.test(a.type) ? "Demo" : "Real"}
                            </span>
                          )}
                          <span className="min-w-0 flex-1 truncate text-zinc-300">{id}{selecionada ? " · selecionada" : ""}</span>
                          <strong className="tabular-nums text-white">{fmtNumero(a.balance)}{a.currency ? ` ${a.currency}` : ""}</strong>
                        </li>
                      );
                    })}
                  </ul>
                ) : <p className="text-xs text-zinc-500">Sem contas na leitura de saúde.</p>}
              </div>
              <div>
                <h4 className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">Risco</h4>
                {linhasRisco(saude.risk).length ? (
                  <dl className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-xs">
                    {linhasRisco(saude.risk).map((l) => (
                      <div key={l.rotulo}><dt className="text-zinc-500">{l.rotulo}</dt><dd className="font-bold tabular-nums text-white">{l.valor}</dd></div>
                    ))}
                  </dl>
                ) : <p className="text-xs text-zinc-500">Sem estado de risco na leitura.</p>}
                {Array.isArray(saude.risk?.reasons) && saude.risk.reasons.length > 0 && (
                  <ul className="mt-1.5 list-disc space-y-0.5 pl-4 text-xs text-zinc-400">
                    {saude.risk.reasons.map((r, i) => <li key={i}>{r}</li>)}
                  </ul>
                )}
              </div>
            </div>
          </div>
        ) : (
          !saudeErro && <p className="flex items-center gap-1.5 text-xs text-zinc-500"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Lendo a saúde da automação…</p>
        )}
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
          <span className="text-[11px] text-zinc-500">{analisando ? "atualizando a cada 5s…" : "atualiza a cada 30s"}</span>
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
      </>
      )}
    </div>
  );
}
