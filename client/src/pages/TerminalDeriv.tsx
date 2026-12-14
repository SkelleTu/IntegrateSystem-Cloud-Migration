// Terminal Deriv/Binance da Aura — página imersiva (a rota já aplica pt-20 e overflow-hidden).
// Desktop ≥1440px: janelas flutuantes arrastáveis/redimensionáveis (layout salvo e saneado).
// Tablet 768–1439px: grade de tiles. Mobile: coluna única empilhada. Sem dado = "—", nunca preço inventado.
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import {
  BarChart3, Briefcase, ChevronDown, Eye, LayoutGrid, LineChart, Link2, Link2Off, Loader2,
  Maximize2, Minimize2, PiggyBank, Search, Star, TrendingDown, TrendingUp, Wallet, X, Bot, Copy, RefreshCw,
} from "lucide-react";
import Chart from "@/components/terminal/Chart";
import ProfitPanel from "@/components/terminal/ProfitPanel";
import StrategyPanel from "@/components/terminal/StrategyPanel";
import {
  buscarCandles, buscarPosicoes, buscarSimbolos, buscarStatus, buscarTicker, conectarBinance,
  conectarDeriv, cotar, desconectarBinance, desconectarDeriv, executarManual, fecharPosicao,
  aprovarPareamento, buscarEspelho, criarTokenSync, definirModoEspelho, listarTokensSync, revogarTokenSync,
  fmtNumero, fmtPct, fmtPreco, rotuloErro, selecionarContaDeriv,
  type Broker, type Candle, type Direction, type Position, type Quote, type SymbolGroup,
  type SyncTokenMeta, type TerminalStatus, type Ticker, type Timeframe,
} from "@/components/terminal/api";

type WindowId = "market" | "chart" | "boleta" | "positions" | "strategy" | "profit";
interface WinState { x: number; y: number; w: number; h: number; open: boolean; z: number; max: boolean }
type Layout = Record<WindowId, WinState>;

const JANELAS: { id: WindowId; titulo: string }[] = [
  { id: "market", titulo: "Market Watch" }, { id: "chart", titulo: "Gráfico" },
  { id: "boleta", titulo: "Boleta" }, { id: "positions", titulo: "Posições" },
  { id: "strategy", titulo: "Bit Action / Sola Action" }, { id: "profit", titulo: "Lucro" },
];

const layoutPadrao = (): Layout => ({
  market: { x: 12, y: 12, w: 300, h: 560, open: true, z: 1, max: false },
  chart: { x: 324, y: 12, w: 760, h: 560, open: true, z: 2, max: false },
  boleta: { x: 1096, y: 12, w: 320, h: 380, open: true, z: 3, max: false },
  positions: { x: 324, y: 584, w: 760, h: 240, open: true, z: 4, max: false },
  strategy: { x: 1096, y: 404, w: 340, h: 420, open: true, z: 5, max: false },
  profit: { x: 180, y: 60, w: 980, h: 640, open: false, z: 6, max: false },
});

const CHAVE_LAYOUT = "aura-terminal-layout-v1";
const CHAVE_FAVORITOS = "aura-terminal-favoritos-v1";

// Descarta layout salvo se estiver bagunçado/fora da tela; senão, limita cada janela à área útil.
function sanearLayout(bruto: unknown, largura: number, altura: number): Layout | null {
  if (!bruto || typeof bruto !== "object") return null;
  const base = layoutPadrao();
  const saida = { ...base };
  for (const { id } of JANELAS) {
    const w = (bruto as Record<string, unknown>)[id] as Partial<WinState> | undefined;
    if (!w) continue;
    const nums = [w.x, w.y, w.w, w.h];
    if (nums.some((n) => typeof n !== "number" || !Number.isFinite(n))) return null;
    const [x, y, larg, alt] = nums as number[];
    // Janela quase toda fora da tela ou com tamanho absurdo = layout bagunçado, descarta tudo.
    if (larg < 220 || alt < 140 || larg > largura + 80 || alt > altura + 80) return null;
    if (x + larg < 80 || y + alt < 60 || x > largura - 60 || y > altura - 40) return null;
    saida[id] = {
      x: Math.max(0, Math.min(x, Math.max(0, largura - 160))),
      y: Math.max(0, Math.min(y, Math.max(0, altura - 80))),
      w: Math.min(larg, largura), h: Math.min(alt, altura),
      open: typeof w.open === "boolean" ? w.open : base[id].open,
      z: typeof w.z === "number" && Number.isFinite(w.z) ? w.z : base[id].z,
      max: false,
    };
  }
  return saida;
}

const TIMEFRAMES: { valor: Timeframe; rotulo: string }[] = [
  { valor: "ticks", rotulo: "Ticks" }, { valor: "1m", rotulo: "M1" }, { valor: "5m", rotulo: "M5" },
  { valor: "15m", rotulo: "M15" }, { valor: "30m", rotulo: "M30" }, { valor: "1h", rotulo: "H1" },
  { valor: "4h", rotulo: "H4" }, { valor: "1d", rotulo: "D1" },
];

const inputCls = "w-full rounded-md border border-white/10 bg-black/50 px-2.5 py-2 text-sm text-white outline-none focus:border-cyan-400/60";
const rotuloCls = "mb-1 block text-[11px] font-semibold uppercase tracking-wider text-zinc-400";
const ehSol = (s: string) => /(^|[^A-Z])SOL([^A-Z]|$)/i.test(s);

// Moldura de janela: flutuante (arrastar/redimensionar/maximizar) ou tile empilhado.
function WindowFrame(props: {
  titulo: string; icone: ReactNode; estado: WinState; flutuante: boolean; alturaTile: string;
  limiteW: number; limiteH: number;
  onFechar: () => void; onFoco: () => void;
  onMover: (x: number, y: number) => void; onRedimensionar: (w: number, h: number) => void;
  onMaximizar: () => void; children: ReactNode;
}) {
  const { estado, flutuante } = props;
  const arrasto = useRef<{ tipo: "mover" | "redimensionar"; px: number; py: number; x: number; y: number; w: number; h: number } | null>(null);

  const iniciar = (tipo: "mover" | "redimensionar") => (e: ReactPointerEvent) => {
    if (!flutuante || estado.max) return;
    if ((e.target as HTMLElement).closest("button")) return;
    e.preventDefault();
    props.onFoco();
    arrasto.current = { tipo, px: e.clientX, py: e.clientY, x: estado.x, y: estado.y, w: estado.w, h: estado.h };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };
  const mover = (e: ReactPointerEvent) => {
    const a = arrasto.current;
    if (!a) return;
    const dx = e.clientX - a.px; const dy = e.clientY - a.py;
    if (a.tipo === "mover") {
      props.onMover(
        Math.max(0, Math.min(a.x + dx, Math.max(0, props.limiteW - 140))),
        Math.max(0, Math.min(a.y + dy, Math.max(0, props.limiteH - 44))),
      );
    } else {
      props.onRedimensionar(
        Math.max(260, Math.min(a.w + dx, props.limiteW - estado.x)),
        Math.max(180, Math.min(a.h + dy, props.limiteH - estado.y)),
      );
    }
  };
  const terminar = () => { arrasto.current = null; };

  const estilo = flutuante
    ? estado.max
      ? { left: 0, top: 0, width: "100%", height: "100%", zIndex: estado.z }
      : { left: estado.x, top: estado.y, width: estado.w, height: estado.h, zIndex: estado.z }
    : undefined;

  return (
    <section
      aria-label={props.titulo}
      onPointerDown={flutuante ? props.onFoco : undefined}
      style={estilo}
      className={`flex min-h-0 flex-col overflow-hidden rounded-xl border border-cyan-400/15 bg-[#0a0e14]/85 backdrop-blur-md shadow-[0_18px_50px_rgba(0,0,0,.65)] ${
        flutuante ? "absolute" : `relative w-full ${props.alturaTile}`}`}
    >
      <header
        onPointerDown={iniciar("mover")} onPointerMove={mover} onPointerUp={terminar} onPointerCancel={terminar}
        className={`flex shrink-0 touch-none select-none items-center gap-2 border-b border-white/10 bg-gradient-to-r from-cyan-400/10 via-white/[0.03] to-violet-500/10 px-3 py-2 ${flutuante && !estado.max ? "cursor-grab active:cursor-grabbing" : ""}`}
      >
        <span className="text-cyan-300">{props.icone}</span>
        <h2 className="truncate text-xs font-black uppercase italic tracking-wider text-white">{props.titulo}</h2>
        <span className="ml-auto flex shrink-0 items-center gap-1">
          {flutuante && (
            <button type="button" onClick={props.onMaximizar} aria-label={estado.max ? `Restaurar ${props.titulo}` : `Maximizar ${props.titulo}`}
              className="rounded p-1 text-zinc-400 hover:bg-white/10 hover:text-white">
              {estado.max ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
            </button>
          )}
          <button type="button" onClick={props.onFechar} aria-label={`Fechar ${props.titulo}`}
            className="rounded p-1 text-zinc-400 hover:bg-red-500/20 hover:text-red-200">
            <X className="h-4 w-4" />
          </button>
        </span>
      </header>
      <div className="relative min-h-0 flex-1">{props.children}</div>
      {flutuante && !estado.max && (
        <div role="separator" aria-label={`Redimensionar ${props.titulo}`}
          onPointerDown={iniciar("redimensionar")} onPointerMove={mover} onPointerUp={terminar} onPointerCancel={terminar}
          className="absolute bottom-0 right-0 h-5 w-5 cursor-nwse-resize touch-none"
          style={{ background: "linear-gradient(135deg, transparent 55%, rgba(0,229,255,.45) 56%, rgba(0,229,255,.45) 65%, transparent 66%, transparent 78%, rgba(0,229,255,.45) 79%)" }} />
      )}
    </section>
  );
}

export default function TerminalDeriv() {
  const [status, setStatus] = useState<TerminalStatus | null>(null);
  const [broker, setBroker] = useState<Broker>("deriv");
  const [simbolo, setSimbolo] = useState<string>("");
  const [timeframe, setTimeframe] = useState<Timeframe>("5m");
  const [grupos, setGrupos] = useState<SymbolGroup[]>([]);
  const [busca, setBusca] = useState("");
  const [soFavoritos, setSoFavoritos] = useState(false);
  const [favoritos, setFavoritos] = useState<string[]>(() => {
    try { const v = JSON.parse(localStorage.getItem(CHAVE_FAVORITOS) ?? "[]") as unknown; return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []; }
    catch { return []; }
  });
  const [colapsados, setColapsados] = useState<Record<string, boolean>>({});
  const [candles, setCandles] = useState<Candle[]>([]);
  const [ticker, setTicker] = useState<Ticker | null>(null);
  const [direcao, setDirecao] = useState<Direction>("buy");
  const [stakeTexto, setStakeTexto] = useState("10");
  const [cotacao, setCotacao] = useState<Quote | null>(null);
  const [confirmando, setConfirmando] = useState(false);
  const [posicoes, setPosicoes] = useState<Position[]>([]);
  const [erro, setErro] = useState<string | null>(null);
  const [aviso, setAviso] = useState<string | null>(null);
  const [ocupado, setOcupado] = useState<string | null>(null);
  const [menuAberto, setMenuAberto] = useState<string | null>(null);
  // Espelho automático interno -> Aura (token só em memória, exibido 1x).
  const [espelhoAberto, setEspelhoAberto] = useState(false);
  const [tokensSync, setTokensSync] = useState<SyncTokenMeta[]>([]);
  const [modoEspelho, setModoEspelho] = useState<boolean | null>(null);
  const [tokenNovo, setTokenNovo] = useState<string | null>(null);
  const [tokenCopiado, setTokenCopiado] = useState(false);
  const [codigoPareamento, setCodigoPareamento] = useState("");
  const [larguraTela, setLarguraTela] = useState(() => window.innerWidth);
  const [area, setArea] = useState({ w: 1440, h: 800 });
  const [layout, setLayout] = useState<Layout>(layoutPadrao);
  const areaRef = useRef<HTMLDivElement>(null);
  const layoutCarregado = useRef(false);

  // Formulários de conexão (segredos só em memória, nunca salvos no navegador).
  const [pat, setPat] = useState(""); const [appId, setAppId] = useState("");
  const [apiKey, setApiKey] = useState(""); const [apiSecret, setApiSecret] = useState("");
  const [testnet, setTestnet] = useState(false);

  const conectado = broker === "deriv" ? Boolean(status?.brokers?.deriv.connected) : Boolean(status?.brokers?.binance.connected);
  const contaSelecionadaId = status?.brokers?.deriv.selectedAccountId ?? null;
  const contaDeriv = status?.brokers?.deriv?.accounts?.find((a) => a.id === contaSelecionadaId)
    ?? status?.brokers?.deriv?.accounts?.[0] ?? null;
  const ehDemo = contaDeriv ? /demo|virtual/i.test(contaDeriv.type) : null;
  const flutuante = larguraTela >= 1440;
  const tablet = larguraTela >= 768 && larguraTela < 1440;

  useEffect(() => {
    const aoRedimensionar = () => setLarguraTela(window.innerWidth);
    window.addEventListener("resize", aoRedimensionar);
    return () => window.removeEventListener("resize", aoRedimensionar);
  }, []);

  useEffect(() => {
    if (!areaRef.current) return;
    const obs = new ResizeObserver(([e]) => setArea({ w: e.contentRect.width, h: e.contentRect.height }));
    obs.observe(areaRef.current);
    return () => obs.disconnect();
  }, []);

  // Carrega o layout salvo uma vez (saneado); depois persiste cada mudança.
  useEffect(() => {
    if (layoutCarregado.current || area.w < 300) return;
    layoutCarregado.current = true;
    try {
      const salvo = sanearLayout(JSON.parse(localStorage.getItem(CHAVE_LAYOUT) ?? "null") as unknown, area.w, area.h);
      if (salvo) setLayout(salvo);
      else localStorage.removeItem(CHAVE_LAYOUT);
    } catch { localStorage.removeItem(CHAVE_LAYOUT); }
  }, [area]);
  useEffect(() => {
    if (layoutCarregado.current) localStorage.setItem(CHAVE_LAYOUT, JSON.stringify(layout));
  }, [layout]);
  useEffect(() => { localStorage.setItem(CHAVE_FAVORITOS, JSON.stringify(favoritos)); }, [favoritos]);

  const atualizarStatus = useCallback(async (): Promise<boolean> => {
    try { setStatus(await buscarStatus()); setErro(null); return true; }
    catch (e) { setErro(rotuloErro(e)); return false; }
  }, []);
  useEffect(() => {
    let vivo = true; let timer = 0;
    const ciclo = async () => {
      const ok = await atualizarStatus();
      if (vivo) timer = window.setTimeout(() => { void ciclo(); }, ok ? 30000 : 4000);
    };
    void ciclo();
    return () => { vivo = false; window.clearTimeout(timer); };
  }, [atualizarStatus]);

  // Símbolos ao trocar de corretora (só busca com a corretora conectada).
  useEffect(() => {
    setGrupos([]); setCandles([]); setTicker(null); setCotacao(null);
    if (!conectado) { setSimbolo(""); return; }
    let vivo = true;
    void (async () => {
      try {
        const r = await buscarSimbolos(broker);
        if (!vivo) return;
        setErro(null);
        setGrupos(r.groups ?? []);
        const todos = (r.groups ?? []).flatMap((g) => g.symbols);
        const preferido = todos.find((s) => /BTC/i.test(s.symbol) && s.marketOpen)
          ?? todos.find((s) => s.marketOpen && !(broker === "deriv" && ehSol(s.symbol)))
          ?? todos[0];
        setSimbolo((atual) => (todos.some((s) => s.symbol === atual) ? atual : preferido?.symbol ?? ""));
      } catch (e) { if (vivo) setErro(rotuloErro(e)); }
    })();
    return () => { vivo = false; };
  }, [broker, conectado]);

  const falhasCandles = useRef(0);
  const temCandles = useRef(false);
  const atualizarCandles = useCallback(async () => {
    if (!conectado || !simbolo) return;
    try {
      const novos = (await buscarCandles(broker, simbolo, timeframe, 300)).candles ?? [];
      temCandles.current = novos.length > 0;
      setCandles(novos);
      falhasCandles.current = 0;
      setErro(null);
    } catch (e) {
      // Polling de fundo: falha transitória (ex.: handshake WS recusado
      // durante um salvamento) não vira banner vermelho se já há gráfico;
      // só avisa se persistir por 3 ciclos seguidos (~45s).
      falhasCandles.current += 1;
      if (!temCandles.current || falhasCandles.current >= 3) setErro(rotuloErro(e));
    }
  }, [broker, simbolo, timeframe, conectado]);

  useEffect(() => {
    void atualizarCandles();
    const id = window.setInterval(() => { if (!document.hidden) void atualizarCandles(); }, 30000);
    return () => window.clearInterval(id);
  }, [atualizarCandles]);

  // Ticker a cada 2s. Falha transitória mantém o último preço por até
  // 15s (salvar configurações não derruba a cotação); depois disso, sem
  // dado mostra "—" (nunca inventa preço).
  useEffect(() => {
    setTicker(null);
    if (!conectado || !simbolo) return;
    let vivo = true;
    let ultimoOk = 0;
    const buscar = async () => {
      try {
        const t = await buscarTicker(broker, simbolo);
        if (vivo) { setTicker(t); ultimoOk = Date.now(); }
      } catch {
        if (vivo && Date.now() - ultimoOk > 15000) setTicker(null);
      }
    };
    void buscar();
    const id = window.setInterval(() => { if (!document.hidden) void buscar(); }, 5000);
    return () => { vivo = false; window.clearInterval(id); };
  }, [broker, simbolo, conectado]);

  const atualizarPosicoes = useCallback(async () => {
    if (!conectado) { setPosicoes([]); return; }
    try { setPosicoes((await buscarPosicoes(broker)).positions ?? []); }
    catch { /* posições são complementares; erro principal já aparece no banner */ }
  }, [broker, conectado]);
  useEffect(() => {
    void atualizarPosicoes();
    const id = window.setInterval(() => { if (!document.hidden) void atualizarPosicoes(); }, 10000);
    return () => window.clearInterval(id);
  }, [atualizarPosicoes]);

  // Cotação velha não vale: qualquer mudança na boleta invalida.
  useEffect(() => { setCotacao(null); }, [broker, simbolo, direcao, stakeTexto]);

  const acao = async (chave: string, fn: () => Promise<void>) => {
    setOcupado(chave); setErro(null);
    try { await fn(); } catch (e) { setErro(rotuloErro(e)); } finally { setOcupado(null); }
  };

  const conectar = () => void acao("conectar", async () => {
    if (broker === "deriv") {
      if (!pat.trim()) throw new Error("Cole o PAT (token) da Deriv para conectar.");
      await conectarDeriv(pat.trim(), appId.trim() || undefined);
      setPat(""); setAviso("Deriv conectada.");
    } else {
      if (!apiKey.trim() || !apiSecret.trim()) throw new Error("Informe a API Key e o Secret da Binance.");
      await conectarBinance(apiKey.trim(), apiSecret.trim(), testnet);
      setApiKey(""); setApiSecret(""); setAviso(`Binance conectada${testnet ? " (testnet)" : ""}.`);
    }
    await atualizarStatus();
  });

  const desconectar = () => void acao("desconectar", async () => {
    if (broker === "deriv") await desconectarDeriv(); else await desconectarBinance();
    setAviso(`${broker === "deriv" ? "Deriv" : "Binance"} desconectada.`);
    await atualizarStatus();
  });

  const carregarEspelho = useCallback(async () => {
    const [lista, espelho] = await Promise.all([listarTokensSync(), buscarEspelho()]);
    setTokensSync(lista.tokens ?? []);
    setModoEspelho(Boolean(espelho.mirrorMode));
  }, []);
  const abrirEspelho = () => {
    setEspelhoAberto(true); setTokenNovo(null); setTokenCopiado(false);
    void acao("espelho", carregarEspelho);
  };
  const criarTokenEspelho = () => void acao("criar-token-sync", async () => {
    const criado = await criarTokenSync();
    setTokenNovo(criado.token); setTokenCopiado(false);
    await carregarEspelho();
  });
  const copiarTokenEspelho = () => void acao("copiar-token-sync", async () => {
    if (!tokenNovo) return;
    await navigator.clipboard.writeText(tokenNovo);
    setTokenCopiado(true);
  });
  const revogarTokenEspelho = (id: number) => void acao(`revogar-token-${id}`, async () => {
    await revogarTokenSync(id);
    setAviso("Token de sincronização revogado.");
    await carregarEspelho();
  });
  const aprovarCodigoPareamento = () => void acao("aprovar-pareamento", async () => {
    const r = await aprovarPareamento(codigoPareamento.trim());
    setModoEspelho(r.mirrorMode);
    setCodigoPareamento("");
    setAviso("Pareamento aprovado: o terminal interno recebe o token sozinho, sem copiar nada.");
    await carregarEspelho();
  });
  const alternarModoEspelho = (enabled: boolean) => void acao("modo-espelho", async () => {
    const r = await definirModoEspelho(enabled);
    setModoEspelho(r.mirrorMode);
    setAviso(r.mirrorMode
      ? "Modo espelho ligado: a Aura reflete o terminal interno e não executa automação por conta própria."
      : "Modo espelho desligado.");
  });

  const stake = Number(stakeTexto.replace(",", "."));
  const cotarAgora = () => void acao("cotar", async () => {
    if (!simbolo) throw new Error("Selecione um ativo no Market Watch.");
    if (!Number.isFinite(stake) || stake <= 0) throw new Error("Informe um stake válido (maior que zero).");
    setCotacao(await cotar(broker, simbolo, direcao, stake));
  });

  const executar = () => void acao("executar", async () => {
    await executarManual(broker, simbolo, direcao, stake, cotacao?.quoteId);
    setConfirmando(false); setCotacao(null);
    setAviso(`Ordem manual enviada: ${direcao === "buy" ? "COMPRAR" : "VENDER"} ${simbolo} · stake ${fmtNumero(stake)}.`);
    await Promise.all([atualizarPosicoes(), atualizarStatus()]);
  });

  const alternarFavorito = (s: string) => {
    const chave = `${broker}:${s}`;
    setFavoritos((f) => (f.includes(chave) ? f.filter((x) => x !== chave) : [...f, chave]));
  };

  const gruposFiltrados = useMemo(() => {
    const termo = busca.trim().toLowerCase();
    return grupos
      .map((g) => ({
        ...g,
        symbols: g.symbols.filter((s) =>
          (!termo || s.symbol.toLowerCase().includes(termo) || s.display.toLowerCase().includes(termo))
          && (!soFavoritos || favoritos.includes(`${broker}:${s.symbol}`))),
      }))
      .filter((g) => g.symbols.length > 0);
  }, [grupos, busca, soFavoritos, favoritos, broker]);

  const temSolNaLista = grupos.some((g) => g.symbols.some((s) => ehSol(s.symbol)));
  const saldoBinance = status?.brokers?.binance?.balances?.find((b) => b.asset === "USDT")
    ?? status?.brokers?.binance?.balances?.[0] ?? null;

  const trazerParaFrente = (id: WindowId) =>
    setLayout((l) => ({ ...l, [id]: { ...l[id], z: Math.max(...JANELAS.map((j) => l[j.id].z)) + 1 } }));
  const alternarJanela = (id: WindowId) =>
    setLayout((l) => ({ ...l, [id]: { ...l[id], open: !l[id].open, z: Math.max(...JANELAS.map((j) => l[j.id].z)) + 1 } }));

  const itemMenu = "flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-zinc-200 hover:bg-cyan-400/10";
  const menu = (nome: string, conteudo: ReactNode) => (
    <div className="relative">
      <button type="button" aria-expanded={menuAberto === nome}
        onClick={() => setMenuAberto((m) => (m === nome ? null : nome))}
        className="flex items-center gap-0.5 rounded px-2 py-1 text-xs font-semibold text-zinc-300 hover:bg-white/10 hover:text-white">
        {nome} <ChevronDown className="h-3 w-3" />
      </button>
      {menuAberto === nome && (
        <div className="absolute left-0 top-full z-[90] mt-1 min-w-[220px] overflow-hidden rounded-lg border border-white/15 bg-[#0b1018] py-1 shadow-2xl"
          onClick={() => setMenuAberto(null)}>
          {conteudo}
        </div>
      )}
    </div>
  );

  // --- Conteúdos das janelas ---
  const conteudoMarket = (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-white/10 p-2">
        <label className="relative flex-1">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
          <input aria-label="Buscar ativo" placeholder="Buscar ativo…" value={busca} onChange={(e) => setBusca(e.target.value)}
            className="w-full rounded-md border border-white/10 bg-black/50 py-1.5 pl-7 pr-2 text-xs text-white outline-none focus:border-cyan-400/60" />
        </label>
        <button type="button" aria-pressed={soFavoritos} onClick={() => setSoFavoritos((v) => !v)}
          className={`flex items-center gap-1 rounded-md px-2 py-1.5 text-[11px] font-bold ${soFavoritos ? "bg-amber-400 text-black" : "bg-white/5 text-zinc-400"}`}>
          <Star className="h-3.5 w-3.5" /> Favoritos
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
        {!conectado && <p className="p-3 text-xs leading-relaxed text-zinc-500">Conecte a {broker === "deriv" ? "Deriv" : "Binance"} para carregar os ativos.</p>}
        {conectado && gruposFiltrados.length === 0 && <p className="p-3 text-xs text-zinc-500">Nenhum ativo para este filtro.</p>}
        {gruposFiltrados.map((g) => (
          <div key={g.name} className="mb-1">
            <button type="button" onClick={() => setColapsados((c) => ({ ...c, [g.name]: !c[g.name] }))}
              aria-expanded={!colapsados[g.name]}
              className="flex w-full items-center gap-1.5 rounded px-2 py-1.5 text-left text-[11px] font-black uppercase tracking-wider text-cyan-200 hover:bg-white/5">
              <ChevronDown className={`h-3.5 w-3.5 transition ${colapsados[g.name] ? "-rotate-90" : ""}`} />
              {g.name} <span className="rounded-full bg-white/10 px-1.5 py-px text-[10px] font-bold text-zinc-300">{g.symbols.length}</span>
            </button>
            {!colapsados[g.name] && g.symbols.map((s) => {
              const solDeriv = broker === "deriv" && ehSol(s.symbol);
              const fav = favoritos.includes(`${broker}:${s.symbol}`);
              return (
                <div key={s.symbol}
                  className={`group flex items-center gap-1 rounded-md px-1.5 py-1 ${simbolo === s.symbol ? "bg-cyan-400/15 outline outline-1 outline-cyan-400/40" : "hover:bg-white/5"} ${solDeriv ? "opacity-60" : ""}`}>
                  <button type="button" aria-label={fav ? `Desfavoritar ${s.display}` : `Favoritar ${s.display}`}
                    onClick={() => alternarFavorito(s.symbol)} className="shrink-0 rounded p-1">
                    <Star className={`h-3.5 w-3.5 ${fav ? "fill-amber-300 text-amber-300" : "text-zinc-600 group-hover:text-zinc-400"}`} />
                  </button>
                  <button type="button" disabled={solDeriv}
                    onClick={() => setSimbolo(s.symbol)}
                    title={solDeriv ? "SOL não está disponível na Deriv — use a Binance ou a Sola Action." : s.symbol}
                    className="min-w-0 flex-1 text-left disabled:cursor-not-allowed">
                    <span className="block truncate text-xs font-semibold text-zinc-100">{s.display}</span>
                    <span className="block truncate text-[10px] text-zinc-500">{s.symbol}</span>
                  </button>
                  {solDeriv
                    ? <span className="shrink-0 rounded bg-amber-400/15 px-1.5 py-0.5 text-[9px] font-black uppercase text-amber-200">Indisponível na Deriv</span>
                    : !s.marketOpen && <span className="shrink-0 rounded bg-zinc-500/20 px-1.5 py-0.5 text-[9px] font-black uppercase text-zinc-400">Mercado fechado</span>}
                </div>
              );
            })}
          </div>
        ))}
        {broker === "deriv" && conectado && !temSolNaLista && (
          <p className="m-1.5 rounded-md border border-amber-400/25 bg-amber-400/10 p-2 text-[11px] leading-relaxed text-amber-100">
            <strong>SOL — indisponível na Deriv.</strong> Para operar SOL, conecte a Binance; a análise da Sola Action roda no painel de estratégia.
          </p>
        )}
      </div>
    </div>
  );

  const conteudoGrafico = (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-white/10 px-2 py-1.5">
        <span className="mr-1 truncate text-xs font-bold text-white">{simbolo || "—"}</span>
        <span className="mr-2 text-xs tabular-nums text-cyan-200">{fmtPreco(ticker?.price)}</span>
        <span className={`mr-2 text-[11px] tabular-nums ${(ticker?.changePct ?? 0) >= 0 ? "text-emerald-300" : "text-red-300"}`}>{fmtPct(ticker?.changePct)}</span>
        <span className="ml-auto flex flex-wrap gap-0.5" role="group" aria-label="Timeframe">
          {TIMEFRAMES.map((t) => (
            <button key={t.valor} type="button" onClick={() => setTimeframe(t.valor)} aria-pressed={timeframe === t.valor}
              className={`rounded px-1.5 py-1 text-[11px] font-bold ${timeframe === t.valor ? "bg-[#00e5ff] text-black" : "bg-white/5 text-zinc-400 hover:text-white"}`}>{t.rotulo}</button>
          ))}
        </span>
      </div>
      <div className="relative min-h-0 flex-1">
        {conectado && simbolo
          ? <Chart candles={candles} symbol={simbolo} broker={broker} livePrice={ticker?.price ?? null} />
          : <p className="flex h-full items-center justify-center p-6 text-center text-sm text-zinc-500">
              {conectado ? "Selecione um ativo no Market Watch." : `Conecte a ${broker === "deriv" ? "Deriv" : "Binance"} para ver o gráfico.`}
            </p>}
      </div>
    </div>
  );

  const conteudoBoleta = (
    <div className="flex h-full min-h-0 flex-col gap-3 overflow-y-auto p-3">
      <p className="text-xs text-zinc-400">
        Ativo: <strong className="text-white">{simbolo || "—"}</strong> · {broker === "deriv" ? "Deriv" : "Binance"}
        {broker === "deriv" && ehDemo !== null && (
          <span className={`ml-2 rounded px-1.5 py-0.5 text-[10px] font-black uppercase ${ehDemo ? "bg-cyan-400/20 text-cyan-200" : "bg-red-500/20 text-red-200"}`}>
            {ehDemo ? "Demo" : "Real"}
          </span>
        )}
      </p>
      <div className="grid grid-cols-2 gap-2" role="group" aria-label="Direção">
        <button type="button" onClick={() => setDirecao("sell")} aria-pressed={direcao === "sell"}
          className={`flex items-center justify-center gap-1.5 rounded-lg px-3 py-3 text-sm font-black uppercase italic tracking-wide transition ${direcao === "sell" ? "bg-red-500 text-white shadow-[0_0_22px_rgba(239,68,68,.55)]" : "border border-red-500/40 bg-red-500/10 text-red-300 hover:bg-red-500/20"}`}>
          <TrendingDown className="h-4 w-4" /> Vender
        </button>
        <button type="button" onClick={() => setDirecao("buy")} aria-pressed={direcao === "buy"}
          className={`flex items-center justify-center gap-1.5 rounded-lg px-3 py-3 text-sm font-black uppercase italic tracking-wide transition ${direcao === "buy" ? "bg-emerald-500 text-white shadow-[0_0_22px_rgba(16,185,129,.55)]" : "border border-emerald-500/40 bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/20"}`}>
          <TrendingUp className="h-4 w-4" /> Comprar
        </button>
      </div>
      <div>
        <label htmlFor="boleta-stake" className={rotuloCls}>Stake</label>
        <input id="boleta-stake" inputMode="decimal" value={stakeTexto} onChange={(e) => setStakeTexto(e.target.value)} className={inputCls} />
      </div>
      <dl className="grid grid-cols-3 gap-2 text-center text-xs">
        <div className="rounded-lg border border-white/10 bg-black/40 p-2"><dt className="text-zinc-500">Preço</dt><dd className="mt-0.5 font-bold tabular-nums text-white">{fmtPreco(ticker?.price)}</dd></div>
        <div className="rounded-lg border border-white/10 bg-black/40 p-2"><dt className="text-zinc-500">Cotação</dt><dd className="mt-0.5 font-bold tabular-nums text-white">{fmtPreco(cotacao?.askPrice)}</dd></div>
        <div className="rounded-lg border border-white/10 bg-black/40 p-2"><dt className="text-zinc-500">Payout</dt><dd className="mt-0.5 font-bold tabular-nums text-emerald-300">{fmtNumero(cotacao?.payout)}</dd></div>
      </dl>
      <button type="button" disabled={!conectado || !simbolo || ocupado !== null} onClick={cotarAgora}
        className="flex items-center justify-center gap-1.5 rounded-lg border border-cyan-400/40 bg-cyan-400/10 px-3 py-2.5 text-xs font-black uppercase italic tracking-wide text-cyan-100 transition hover:bg-cyan-400/20 disabled:cursor-not-allowed disabled:opacity-40">
        {ocupado === "cotar" ? <Loader2 className="h-4 w-4 animate-spin" /> : null} Cotar
      </button>
      <button type="button" disabled={!conectado || !simbolo || ocupado !== null}
        onClick={() => {
          if (!Number.isFinite(stake) || stake <= 0) { setErro("Informe um stake válido (maior que zero)."); return; }
          setConfirmando(true);
        }}
        className={`flex items-center justify-center gap-1.5 rounded-lg px-3 py-3 text-sm font-black uppercase italic tracking-wide text-white transition disabled:cursor-not-allowed disabled:opacity-40 ${direcao === "buy" ? "bg-emerald-500 shadow-[0_0_22px_rgba(16,185,129,.5)] hover:brightness-110" : "bg-red-500 shadow-[0_0_22px_rgba(239,68,68,.5)] hover:brightness-110"}`}>
        Executar {direcao === "buy" ? "compra" : "venda"}
      </button>
      <p className="text-[11px] leading-relaxed text-zinc-500">
        Ordem manual sempre pede confirmação. Já a automação Bit/Sola Action executa sozinha quando o sinal valida.
      </p>
    </div>
  );

  const conteudoPosicoes = (
    <div className="h-full min-h-0 overflow-auto p-2">
      {posicoes.length === 0
        ? <p className="p-3 text-xs text-zinc-500">{conectado ? "Nenhuma posição aberta nesta corretora." : "Conecte a corretora para ver as posições."}</p>
        : (
          <table className="w-full min-w-[480px] text-left text-xs">
            <thead><tr className="border-b border-white/10 text-zinc-500">
              <th className="px-2 py-1.5 font-semibold">Ativo</th><th className="px-2 py-1.5 font-semibold">Direção</th>
              <th className="px-2 py-1.5 text-right font-semibold">Stake</th><th className="px-2 py-1.5 text-right font-semibold">Entrada</th>
              <th className="px-2 py-1.5 text-right font-semibold">Atual</th><th className="px-2 py-1.5 text-right font-semibold">Lucro</th>
              <th className="px-2 py-1.5 font-semibold">Estratégia</th><th className="px-2 py-1.5" />
            </tr></thead>
            <tbody>
              {posicoes.map((p) => (
                <tr key={p.id} className="border-b border-white/5">
                  <td className="px-2 py-1.5 font-semibold text-white">{p.symbol}</td>
                  <td className={`px-2 py-1.5 font-bold ${/buy|long|compr/i.test(p.direction) ? "text-emerald-300" : "text-red-300"}`}>{p.direction}</td>
                  <td className="px-2 py-1.5 text-right tabular-nums">{fmtNumero(p.stake)}</td>
                  <td className="px-2 py-1.5 text-right tabular-nums">{fmtPreco(p.entryPrice)}</td>
                  <td className="px-2 py-1.5 text-right tabular-nums">{fmtPreco(p.currentPrice)}</td>
                  <td className={`px-2 py-1.5 text-right font-bold tabular-nums ${(p.profit ?? 0) > 0 ? "text-emerald-300" : (p.profit ?? 0) < 0 ? "text-red-300" : "text-zinc-300"}`}>{fmtNumero(p.profit)}</td>
                  <td className="px-2 py-1.5 text-zinc-400">{p.strategy || "—"}</td>
                  <td className="px-2 py-1.5 text-right">
                    <button type="button" disabled={ocupado !== null}
                      onClick={() => void acao(`fechar-${p.id}`, async () => {
                        await fecharPosicao(broker, p.id);
                        setAviso(`Posição ${p.symbol} fechada.`);
                        await Promise.all([atualizarPosicoes(), atualizarStatus()]);
                      })}
                      className="rounded-md border border-red-500/40 bg-red-500/10 px-2 py-1 text-[11px] font-bold text-red-200 hover:bg-red-500/20 disabled:opacity-40">
                      Fechar
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
    </div>
  );

  const conteudos: Record<WindowId, { icone: ReactNode; alturaTile: string; corpo: ReactNode }> = {
    market: { icone: <BarChart3 className="h-4 w-4" />, alturaTile: "h-[440px] min-[768px]:h-[560px]", corpo: conteudoMarket },
    chart: { icone: <LineChart className="h-4 w-4" />, alturaTile: "h-[420px] min-[768px]:h-[560px] min-[768px]:col-span-2", corpo: conteudoGrafico },
    boleta: { icone: <Wallet className="h-4 w-4" />, alturaTile: "h-[430px]", corpo: conteudoBoleta },
    positions: { icone: <Briefcase className="h-4 w-4" />, alturaTile: "h-[300px] min-[768px]:col-span-2", corpo: conteudoPosicoes },
    strategy: { icone: <Bot className="h-4 w-4" />, alturaTile: "h-[640px] min-[768px]:col-span-2", corpo: <StrategyPanel onAnalyzeDone={() => { void atualizarPosicoes(); void atualizarStatus(); }} /> },
    profit: { icone: <PiggyBank className="h-4 w-4" />, alturaTile: "h-[720px] min-[768px]:col-span-2", corpo: <ProfitPanel defaultBroker={broker} /> },
  };

  const formularioConexao = !conectado && (
    <section aria-label={`Conectar ${broker === "deriv" ? "Deriv" : "Binance"}`}
      className="shrink-0 border-b border-cyan-400/20 bg-[#0a0e14]/95 p-3">
      <div className="mx-auto grid max-w-3xl gap-3 min-[640px]:grid-cols-[1fr_auto] min-[640px]:items-end">
        <div>
          <h2 className="mb-1 flex items-center gap-1.5 text-sm font-black uppercase italic tracking-wide text-white">
            <Link2 className="h-4 w-4 text-cyan-300" /> Conectar {broker === "deriv" ? "Deriv" : "Binance"}
          </h2>
          {status && !status.masterKeyConfigured && (
            <p className="mb-2 rounded-md border border-amber-400/25 bg-amber-400/10 p-2 text-xs text-amber-100">
              Chave mestra de criptografia não configurada no servidor — as credenciais podem não ser salvas com segurança. Avise o administrador.
            </p>
          )}
          {broker === "binance" && status?.brokers?.binance.geoBlocked && (
            <p className="mb-2 rounded-md border border-red-500/30 bg-red-500/10 p-2 text-xs text-red-200">
              A Binance bloqueou o acesso a partir da região do servidor (geo-block). A conexão pode falhar mesmo com chaves válidas.
            </p>
          )}
          {broker === "deriv" ? (
            <div className="grid gap-2 min-[640px]:grid-cols-[1fr_180px]">
              <div><label htmlFor="deriv-pat" className={rotuloCls}>PAT (token da Deriv)</label>
                <input id="deriv-pat" type="password" autoComplete="off" placeholder="Cole o token…" value={pat} onChange={(e) => setPat(e.target.value)} className={inputCls} /></div>
              <div><label htmlFor="deriv-appid" className={rotuloCls}>App ID (opcional)</label>
                <input id="deriv-appid" autoComplete="off" placeholder="Padrão da Aura" value={appId} onChange={(e) => setAppId(e.target.value)} className={inputCls} /></div>
            </div>
          ) : (
            <div className="grid gap-2 min-[640px]:grid-cols-2">
              <div><label htmlFor="binance-key" className={rotuloCls}>API Key</label>
                <input id="binance-key" type="password" autoComplete="off" placeholder="API Key…" value={apiKey} onChange={(e) => setApiKey(e.target.value)} className={inputCls} /></div>
              <div><label htmlFor="binance-secret" className={rotuloCls}>API Secret</label>
                <input id="binance-secret" type="password" autoComplete="off" placeholder="API Secret…" value={apiSecret} onChange={(e) => setApiSecret(e.target.value)} className={inputCls} /></div>
              <label className="flex cursor-pointer items-center gap-2 text-xs text-zinc-300">
                <input type="checkbox" checked={testnet} onChange={(e) => setTestnet(e.target.checked)} className="h-4 w-4 accent-cyan-400" />
                Usar testnet (ambiente de testes)
              </label>
              <p className="text-[11px] leading-relaxed text-amber-200 min-[640px]:col-span-2">
                Segurança: crie a chave com <strong>saques DESLIGADOS (OFF)</strong> e, se possível, restrita ao IP do servidor. Nunca compartilhe o Secret.
              </p>
            </div>
          )}
        </div>
        <button type="button" disabled={ocupado !== null} onClick={conectar}
          className="flex items-center justify-center gap-1.5 rounded-lg bg-[#00e5ff] px-5 py-3 text-xs font-black uppercase italic tracking-wide text-black shadow-[0_0_20px_rgba(0,229,255,.45)] transition hover:brightness-110 disabled:opacity-50">
          {ocupado === "conectar" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Link2 className="h-4 w-4" />} Conectar
        </button>
      </div>
    </section>
  );

  return (
    <div className="relative flex flex-col overflow-hidden bg-transparent text-zinc-200"
      style={{ height: "calc(100dvh - 5rem)" }}>
      {/* Brilhos ciano/violeta de fundo */}
      <div aria-hidden="true" className="pointer-events-none absolute -left-32 -top-32 h-96 w-96 rounded-full bg-cyan-500/15 blur-3xl" />
      <div aria-hidden="true" className="pointer-events-none absolute -bottom-40 -right-24 h-96 w-96 rounded-full bg-violet-600/15 blur-3xl" />

      {/* Menu fino + status compacto (sem cabeçalho grande) */}
      <div className="relative z-[80] flex shrink-0 flex-wrap items-center gap-x-1 gap-y-1 border-b border-white/10 bg-[#070a10]/95 px-2 py-1.5 backdrop-blur">
        {menu("Corretora", <>
          {(["deriv", "binance"] as Broker[]).map((b) => (
            <button key={b} type="button" className={itemMenu} onClick={() => setBroker(b)}>
              <span className={`h-2 w-2 rounded-full ${(b === "deriv" ? status?.brokers?.deriv.connected : status?.brokers?.binance.connected) ? "bg-emerald-400" : "bg-zinc-600"}`} />
              {b === "deriv" ? "Deriv" : "Binance"}{broker === b ? " · ativa" : ""}
            </button>
          ))}
          <div className="my-1 border-t border-white/10" />
          {conectado
            ? <button type="button" className={itemMenu} onClick={desconectar}><Link2Off className="h-3.5 w-3.5" /> Desconectar {broker === "deriv" ? "Deriv" : "Binance"}</button>
            : <p className="px-3 py-2 text-xs text-zinc-500">Use o formulário abaixo para conectar.</p>}
        </>)}
        {menu("Conta", broker === "deriv" ? (
          status?.brokers?.deriv?.accounts?.length
            ? (status.brokers?.deriv?.accounts ?? []).map((a) => (
              <button key={a.id} type="button" className={itemMenu}
                onClick={() => void acao("conta", async () => { await selecionarContaDeriv(a.id); await atualizarStatus(); })}>
                <span className={`rounded px-1.5 py-0.5 text-[10px] font-black uppercase ${/demo|virtual/i.test(a.type) ? "bg-cyan-400/20 text-cyan-200" : "bg-red-500/20 text-red-200"}`}>
                  {/demo|virtual/i.test(a.type) ? "Demo" : "Real"}
                </span>
                <span className="min-w-0 flex-1 truncate">{a.id}</span>
                <span className="tabular-nums text-zinc-400">{fmtNumero(a.balance)} {a.currency}</span>
                {contaDeriv?.id === a.id && <span className="font-bold text-cyan-300">✓</span>}
              </button>
            ))
            : <p className="px-3 py-2 text-xs text-zinc-500">Nenhuma conta Deriv conectada.</p>
        ) : (
          status?.brokers?.binance?.balances?.length
            ? (status.brokers?.binance?.balances ?? []).slice(0, 8).map((b) => (
              <p key={b.asset} className="flex items-center justify-between px-3 py-1.5 text-xs">
                <strong className="text-white">{b.asset}</strong>
                <span className="tabular-nums text-zinc-400">{fmtNumero(b.free, 6)} livre{b.locked ? ` · ${fmtNumero(b.locked, 6)} travado` : ""}</span>
              </p>
            ))
            : <p className="px-3 py-2 text-xs text-zinc-500">Sem saldos Binance para mostrar.</p>
        ))}
        {menu("Gráfico", TIMEFRAMES.map((t) => (
          <button key={t.valor} type="button" className={itemMenu} onClick={() => setTimeframe(t.valor)}>
            <LineChart className="h-3.5 w-3.5 text-cyan-300" /> {t.rotulo}{timeframe === t.valor ? " · atual" : ""}
          </button>
        )))}
        {menu("Janelas", <>
          {JANELAS.map((j) => (
            <button key={j.id} type="button" className={itemMenu} onClick={() => alternarJanela(j.id)}>
              <LayoutGrid className="h-3.5 w-3.5 text-cyan-300" /> {j.titulo}
              <span className="ml-auto text-zinc-500">{layout[j.id].open ? "aberta" : "fechada"}</span>
            </button>
          ))}
          <div className="my-1 border-t border-white/10" />
          <button type="button" className={itemMenu} onClick={() => { setLayout(layoutPadrao()); setAviso("Layout das janelas restaurado."); }}>
            Restaurar layout padrão
          </button>
        </>)}
        {menu("Exibir", <>
          <button type="button" className={itemMenu} onClick={() => setSoFavoritos((v) => !v)}>
            <Star className="h-3.5 w-3.5 text-amber-300" /> Só favoritos {soFavoritos ? "· ligado" : ""}
          </button>
          <button type="button" className={itemMenu} onClick={() => { if (!layout.profit.open) alternarJanela("profit"); else trazerParaFrente("profit"); }}>
            <Eye className="h-3.5 w-3.5 text-cyan-300" /> Mostrar janela de Lucro
          </button>
          <div className="my-1 border-t border-white/10" />
          <button type="button" className={itemMenu} onClick={abrirEspelho}>
            <RefreshCw className="h-3.5 w-3.5 text-cyan-300" /> Espelho automático
            {modoEspelho ? <span className="ml-auto font-bold text-emerald-300">ligado</span> : null}
          </button>
        </>)}

        {/* Seletor Deriv|Binance + status/saldo compactos */}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <div className="flex overflow-hidden rounded-lg border border-white/15" role="group" aria-label="Corretora ativa">
            {(["deriv", "binance"] as Broker[]).map((b) => (
              <button key={b} type="button" onClick={() => setBroker(b)} aria-pressed={broker === b}
                className={`px-3 py-1.5 text-xs font-black uppercase italic tracking-wide ${broker === b ? "bg-[#00e5ff] text-black" : "bg-white/5 text-zinc-400 hover:text-white"}`}>
                {b === "deriv" ? "Deriv" : "Binance"}
              </button>
            ))}
          </div>
          <span className="flex items-center gap-1.5 text-[11px] text-zinc-400">
            <span className={`h-2 w-2 rounded-full ${conectado ? "bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,.9)]" : "bg-red-400"}`} />
            {status ? (conectado ? "Conectado" : "Desconectado") : "Carregando…"}
          </span>
          {broker === "deriv" && contaDeriv && (
            <span className="flex items-center gap-1.5 text-[11px] text-zinc-400">
              <span className={`rounded px-1.5 py-0.5 text-[10px] font-black uppercase ${ehDemo ? "bg-cyan-400/20 text-cyan-200" : "bg-red-500/20 text-red-200"}`}>{ehDemo ? "Demo" : "Real"}</span>
              <strong className="tabular-nums text-white">{fmtNumero(contaDeriv.balance)} {contaDeriv.currency}</strong>
            </span>
          )}
          {broker === "binance" && saldoBinance && (
            <strong className="text-[11px] tabular-nums text-white">{fmtNumero(saldoBinance.free, 6)} {saldoBinance.asset}</strong>
          )}
          {simbolo && (
            <span className="hidden text-[11px] tabular-nums text-zinc-400 min-[640px]:inline">
              {simbolo} <strong className="text-cyan-200">{fmtPreco(ticker?.price)}</strong>{" "}
              <span className={(ticker?.changePct ?? 0) >= 0 ? "text-emerald-300" : "text-red-300"}>{fmtPct(ticker?.changePct)}</span>
            </span>
          )}
        </div>
      </div>
      {menuAberto && <button type="button" aria-label="Fechar menu" className="fixed inset-0 z-[70] cursor-default" onClick={() => setMenuAberto(null)} />}

      {(erro || aviso) && (
        <div className="relative z-[60] shrink-0 px-3 pt-2">
          {erro && (
            <p role="alert" className="mb-1 flex items-start justify-between gap-3 rounded-lg border border-red-500/40 bg-red-950/80 px-3 py-2 text-xs text-red-100">
              <span>{erro}</span>
              <button type="button" aria-label="Dispensar erro" onClick={() => setErro(null)} className="shrink-0 text-red-300 hover:text-white"><X className="h-4 w-4" /></button>
            </p>
          )}
          {aviso && (
            <p className="mb-1 flex items-start justify-between gap-3 rounded-lg border border-cyan-400/30 bg-cyan-950/80 px-3 py-2 text-xs text-cyan-100">
              <span>{aviso}</span>
              <button type="button" aria-label="Dispensar aviso" onClick={() => setAviso(null)} className="shrink-0 text-cyan-300 hover:text-white"><X className="h-4 w-4" /></button>
            </p>
          )}
        </div>
      )}

      {formularioConexao}

      {/* Área das janelas */}
      <div ref={areaRef} className={`relative min-h-0 flex-1 ${flutuante ? "overflow-hidden" : "overflow-y-auto"}`}>
        <div className={flutuante ? "absolute inset-0" : tablet ? "grid grid-cols-2 gap-3 p-3" : "flex flex-col gap-3 p-3"}>
          {JANELAS.filter((j) => layout[j.id].open).map((j) => (
            <WindowFrame key={j.id} titulo={j.titulo} icone={conteudos[j.id].icone}
              estado={layout[j.id]} flutuante={flutuante} alturaTile={conteudos[j.id].alturaTile}
              limiteW={area.w} limiteH={area.h}
              onFechar={() => alternarJanela(j.id)}
              onFoco={() => trazerParaFrente(j.id)}
              onMover={(x, y) => setLayout((l) => ({ ...l, [j.id]: { ...l[j.id], x, y } }))}
              onRedimensionar={(w, h) => setLayout((l) => ({ ...l, [j.id]: { ...l[j.id], w, h } }))}
              onMaximizar={() => setLayout((l) => ({ ...l, [j.id]: { ...l[j.id], max: !l[j.id].max } }))}>
              {conteudos[j.id].corpo}
            </WindowFrame>
          ))}
          {JANELAS.every((j) => !layout[j.id].open) && (
            <p className="p-8 text-center text-sm text-zinc-500">
              Todas as janelas estão fechadas. Reabra pelo menu <strong className="text-zinc-300">Janelas</strong>.
            </p>
          )}
        </div>
      </div>

      {/* Espelho automático interno -> Aura */}
      {espelhoAberto && (
        <div className="fixed inset-0 z-[100] flex items-end justify-center bg-black/70 p-3 backdrop-blur-sm min-[640px]:items-center" role="dialog" aria-modal="true" aria-label="Espelho automático">
          <div className="max-h-[90dvh] w-full max-w-lg overflow-y-auto rounded-2xl border border-white/15 bg-[#0b1018] p-5 shadow-2xl">
            <div className="flex items-start justify-between gap-3">
              <h2 className="flex items-center gap-2 text-base font-black uppercase italic tracking-wide text-white">
                <RefreshCw className="h-4 w-4 text-cyan-300" /> Espelho automático
              </h2>
              <button type="button" aria-label="Fechar espelho automático" onClick={() => { setEspelhoAberto(false); setTokenNovo(null); }}
                className="rounded p-1 text-zinc-400 hover:bg-white/10 hover:text-white"><X className="h-4 w-4" /></button>
            </div>
            <p className="mt-2 text-xs leading-relaxed text-zinc-400">
              O terminal interno do Muse é a fonte; esta Aura pública reflete settings, conta, banca,
              logs, veredito e posições em tempo real. Segredo de corretora nunca viaja.
            </p>

            <div className="mt-4 flex items-center justify-between gap-3 rounded-lg border border-white/10 bg-white/[0.03] px-3 py-2.5">
              <span className="text-xs text-zinc-300">
                Modo espelho{" "}
                <strong className={modoEspelho ? "text-emerald-300" : "text-zinc-500"}>
                  {modoEspelho === null ? "carregando…" : modoEspelho ? "ligado" : "desligado"}
                </strong>
                <span className="block text-[11px] text-zinc-500">Ligado, a Aura não executa automação por conta própria.</span>
              </span>
              <button type="button" role="switch" aria-checked={Boolean(modoEspelho)} aria-label="Modo espelho"
                disabled={ocupado !== null || modoEspelho === null}
                onClick={() => alternarModoEspelho(!modoEspelho)}
                className={`relative h-6 w-11 shrink-0 rounded-full transition disabled:opacity-50 ${modoEspelho ? "bg-emerald-500" : "bg-zinc-700"}`}>
                <span className={`absolute top-0.5 h-5 w-5 rounded-full bg-white transition-all ${modoEspelho ? "left-[22px]" : "left-0.5"}`} />
              </button>
            </div>

            <div className="mt-4 rounded-lg border border-cyan-400/30 bg-cyan-400/10 p-3">
              <p className="text-xs font-bold text-cyan-100">Pareamento automático (recomendado)</p>
              <p className="mt-1 text-[11px] leading-relaxed text-cyan-200/90">
                Digite o código mostrado no terminal interno e aprove — ele recebe o token sozinho,
                sem ninguém copiar token.
              </p>
              <div className="mt-2 flex items-center gap-2">
                <input value={codigoPareamento} onChange={(e) => setCodigoPareamento(e.target.value.toUpperCase())}
                  placeholder="CÓDIGO DE PAREAMENTO" aria-label="Código de pareamento do terminal interno"
                  className="min-w-0 flex-1 rounded-md border border-white/15 bg-black/60 px-2.5 py-2 font-mono text-xs tracking-widest text-white outline-none" />
                <button type="button" disabled={ocupado !== null || codigoPareamento.trim().length < 8} onClick={aprovarCodigoPareamento}
                  className="flex shrink-0 items-center gap-1.5 rounded-lg bg-[#00e5ff] px-3 py-2 text-xs font-black uppercase italic tracking-wide text-black hover:brightness-110 disabled:opacity-50">
                  {ocupado === "aprovar-pareamento" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Link2 className="h-3.5 w-3.5" />}
                  Aprovar pareamento
                </button>
              </div>
            </div>

            <button type="button" disabled={ocupado !== null} onClick={criarTokenEspelho}
              className="mt-4 flex w-full items-center justify-center gap-1.5 rounded-lg bg-[#00e5ff] px-5 py-3 text-xs font-black uppercase italic tracking-wide text-black shadow-[0_0_20px_rgba(0,229,255,.45)] transition hover:brightness-110 disabled:opacity-50">
              {ocupado === "criar-token-sync" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Link2 className="h-4 w-4" />}
              Criar token de sincronização
            </button>

            {tokenNovo && (
              <div className="mt-3 rounded-lg border border-amber-400/30 bg-amber-400/10 p-3">
                <p className="text-xs font-bold text-amber-100">Token criado — ele aparece uma única vez.</p>
                <p className="mt-1 text-[11px] leading-relaxed text-amber-200/90">
                  Copie e cole no terminal interno em <strong>Exibir → Espelho automático na Aura</strong>.
                  Não cole em chat nem compartilhe.
                </p>
                <div className="mt-2 flex items-center gap-2">
                  <input readOnly value={tokenNovo} aria-label="Token de sincronização (exibido uma única vez)"
                    onFocus={(e) => e.target.select()}
                    className="min-w-0 flex-1 rounded-md border border-white/15 bg-black/60 px-2.5 py-2 font-mono text-[11px] text-white outline-none" />
                  <button type="button" disabled={ocupado !== null} onClick={copiarTokenEspelho}
                    className="flex shrink-0 items-center gap-1.5 rounded-lg border border-white/15 bg-white/10 px-3 py-2 text-xs font-black uppercase italic tracking-wide text-white hover:bg-white/20 disabled:opacity-50">
                    <Copy className="h-3.5 w-3.5" /> {tokenCopiado ? "Copiado" : "Copiar"}
                  </button>
                </div>
              </div>
            )}

            <h3 className="mt-5 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">Tokens existentes</h3>
            {tokensSync.length === 0 ? (
              <p className="mt-2 text-xs text-zinc-500">Nenhum token criado ainda.</p>
            ) : (
              <ul className="mt-2 space-y-1.5">
                {tokensSync.map((t) => (
                  <li key={t.id} className="flex items-center gap-2 rounded-lg border border-white/10 bg-white/[0.03] px-3 py-2 text-xs">
                    <span className="min-w-0 flex-1">
                      <strong className="text-white">{t.label || "muse-internal"}</strong>
                      <span className="block text-[11px] text-zinc-500">
                        #{t.id} · criado em {new Date(t.created_at).toLocaleString("pt-BR")}
                        {t.last_used_at ? ` · último uso ${new Date(t.last_used_at).toLocaleString("pt-BR")}` : " · nunca usado"}
                      </span>
                    </span>
                    {t.revoked_at ? (
                      <span className="shrink-0 font-bold text-red-300">revogado</span>
                    ) : (
                      <button type="button" disabled={ocupado !== null} onClick={() => revogarTokenEspelho(t.id)}
                        className="flex shrink-0 items-center gap-1 rounded-md border border-red-500/30 bg-red-500/10 px-2.5 py-1.5 text-[11px] font-black uppercase italic tracking-wide text-red-200 hover:bg-red-500/20 disabled:opacity-50">
                        {ocupado === `revogar-token-${t.id}` ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Link2Off className="h-3.5 w-3.5" />} Revogar
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      {/* Confirmação da ordem manual */}
      {confirmando && (
        <div className="fixed inset-0 z-[100] flex items-end justify-center bg-black/70 p-3 backdrop-blur-sm min-[640px]:items-center" role="dialog" aria-modal="true" aria-label="Confirmar ordem manual">
          <div className="w-full max-w-md rounded-2xl border border-white/15 bg-[#0b1018] p-5 shadow-2xl">
            <h2 className="text-base font-black uppercase italic tracking-wide text-white">Confirmar ordem manual</h2>
            <dl className="mt-4 space-y-2 text-sm">
              <div className="flex justify-between"><dt className="text-zinc-500">Corretora</dt><dd className="font-bold capitalize text-white">{broker}</dd></div>
              {broker === "deriv" && contaDeriv && (
                <div className="flex justify-between"><dt className="text-zinc-500">Conta</dt>
                  <dd className={`font-black uppercase ${ehDemo ? "text-cyan-300" : "text-red-300"}`}>{ehDemo ? "Demo" : "Real"} · {contaDeriv.id}</dd></div>
              )}
              <div className="flex justify-between"><dt className="text-zinc-500">Ativo</dt><dd className="font-bold text-white">{simbolo}</dd></div>
              <div className="flex justify-between"><dt className="text-zinc-500">Direção</dt>
                <dd className={`font-black uppercase ${direcao === "buy" ? "text-emerald-300" : "text-red-300"}`}>{direcao === "buy" ? "Comprar" : "Vender"}</dd></div>
              <div className="flex justify-between"><dt className="text-zinc-500">Stake</dt><dd className="font-bold tabular-nums text-white">{fmtNumero(stake)}</dd></div>
              <div className="flex justify-between"><dt className="text-zinc-500">Cotação</dt><dd className="font-bold tabular-nums text-white">{fmtPreco(cotacao?.askPrice)}</dd></div>
              <div className="flex justify-between"><dt className="text-zinc-500">Payout</dt><dd className="font-bold tabular-nums text-emerald-300">{fmtNumero(cotacao?.payout)}</dd></div>
            </dl>
            {!cotacao && <p className="mt-3 rounded-md border border-amber-400/25 bg-amber-400/10 p-2 text-xs text-amber-100">Sem cotação prévia: o preço final será o do momento da execução. Para ver o payout antes, cancele e toque em “Cotar”.</p>}
            {broker === "deriv" && ehDemo === false && <p className="mt-3 rounded-md border border-red-500/30 bg-red-500/10 p-2 text-xs text-red-200">Conta REAL selecionada: esta ordem usa dinheiro de verdade.</p>}
            <div className="mt-5 grid grid-cols-2 gap-2">
              <button type="button" disabled={ocupado !== null} onClick={() => setConfirmando(false)}
                className="rounded-lg border border-white/15 bg-white/5 px-3 py-3 text-xs font-black uppercase italic tracking-wide text-zinc-200 hover:bg-white/10 disabled:opacity-50">
                Cancelar
              </button>
              <button type="button" disabled={ocupado !== null} onClick={executar}
                className={`flex items-center justify-center gap-1.5 rounded-lg px-3 py-3 text-xs font-black uppercase italic tracking-wide text-white disabled:opacity-50 ${direcao === "buy" ? "bg-emerald-500 shadow-[0_0_20px_rgba(16,185,129,.5)]" : "bg-red-500 shadow-[0_0_20px_rgba(239,68,68,.5)]"}`}>
                {ocupado === "executar" ? <Loader2 className="h-4 w-4 animate-spin" /> : null} Confirmar e executar
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
