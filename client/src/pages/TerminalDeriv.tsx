// Terminal Deriv/Binance da Aura — página imersiva (a rota já aplica pt-20 e overflow-hidden).
// Desktop ≥1440px: janelas flutuantes arrastáveis/redimensionáveis (layout salvo e saneado).
// Tablet 768–1439px: grade de tiles. Mobile: coluna única empilhada. Sem dado = "—", nunca preço inventado.
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import {
  AlertTriangle, BarChart3, Briefcase, CheckCircle2, ChevronDown, ExternalLink, Eye, LayoutGrid, LineChart, Link2, Link2Off, Loader2,
  Maximize2, Minimize2, PiggyBank, Search, ShieldAlert, Star, Timer, TrendingDown, TrendingUp, Wallet, X, Bot, Copy, RefreshCw,
} from "lucide-react";
import Chart from "@/components/terminal/Chart";
import ProfitPanel from "@/components/terminal/ProfitPanel";
import StrategyPanel from "@/components/terminal/StrategyPanel";
import {
  BINANCE_API_MANAGEMENT_URL, DERIV_OAUTH_START_URL,
  buscarCandles, buscarCanal, buscarPosicoes, buscarSimbolos, buscarStatus, buscarTicker, conectarBinance,
  conectarDeriv, cotar, desconectarBinance, desconectarDeriv, executarManual, fecharPosicao, provarDemo,
  aprovarPareamento, buscarEspelho, criarTokenSync, definirModoEspelho, listarTokensSync, revogarTokenSync,
  fmtHora, fmtMs, fmtNumero, fmtPct, fmtPreco, rotuloErro, selecionarContaDeriv,
  type Broker, type Candle, type ChannelState, type DemoProofResponse, type Direction, type Position, type Quote,
  type SymbolGroup, type SyncTokenMeta, type TerminalStatus, type Ticker, type Timeframe, type TradeTimings,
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
const CHAVE_OPERACAO = "aura-terminal-operacao-manual-v1";
const TIMEOUT_OPERACAO_MS = 4 * 60 * 1000; // 4 min sem resposta = erro visível, nunca silêncio
const ERRO_TIMEOUT_OPERACAO =
  "Sem resposta em 4 minutos. A ordem pode ter sido enviada mesmo assim — confira as Posições antes de tentar de novo, para não duplicar.";

// Última operação manual (1 clique): o estado sobrevive ao refresh da página.
interface OperacaoManual {
  status: "abrindo" | "aberta" | "erro";
  broker: Broker; symbol: string; direction: Direction; stake: number;
  accountId: string | null; demo: boolean | null;
  startedAt: number; finishedAt?: number;
  contractId?: string; balance?: number | null; currency?: string | null;
  error?: string; timings?: TradeTimings | null;
  // Restaurada de um refresh: não há requisição viva nesta aba; ao bater
  // 4 min do clique vira o erro de timeout acima.
  semRequisicao?: boolean;
}

function lerOperacaoSalva(): OperacaoManual | null {
  try {
    const bruto = JSON.parse(localStorage.getItem(CHAVE_OPERACAO) ?? "null") as Partial<OperacaoManual> | null;
    if (!bruto || typeof bruto !== "object") return null;
    if (bruto.status !== "abrindo" && bruto.status !== "aberta" && bruto.status !== "erro") return null;
    if (bruto.broker !== "deriv" && bruto.broker !== "binance") return null;
    if (bruto.direction !== "buy" && bruto.direction !== "sell") return null;
    if (typeof bruto.symbol !== "string" || !bruto.symbol) return null;
    if (typeof bruto.stake !== "number" || !Number.isFinite(bruto.stake) || bruto.stake <= 0) return null;
    if (typeof bruto.startedAt !== "number" || !Number.isFinite(bruto.startedAt)) return null;
    const op = bruto as OperacaoManual;
    if (op.status === "abrindo") {
      if (Date.now() - op.startedAt >= TIMEOUT_OPERACAO_MS) {
        return { ...op, status: "erro", error: ERRO_TIMEOUT_OPERACAO, finishedAt: op.startedAt + TIMEOUT_OPERACAO_MS, semRequisicao: undefined };
      }
      return { ...op, semRequisicao: true };
    }
    return { ...op, semRequisicao: undefined };
  } catch { return null; }
}

const relogio = (ms: number): string => {
  const total = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
};

// Tempos reais da abertura, sem esconder preparação de canal atrás de "fallback".
function textoTimings(t: TradeTimings | null | undefined): string | null {
  if (!t) return null;
  const partes: string[] = [];
  if (t.channelReadyBefore === true) partes.push("canal já estava pronto");
  else if (t.channelReadyBefore === false) partes.push(`canal foi preparado nesta abertura (${fmtMs(t.preparationMs)})`);
  if (t.proposalMs != null) partes.push(`proposta ${fmtMs(t.proposalMs)}`);
  if (t.buyMs != null) partes.push(`compra ${fmtMs(t.buyMs)}`);
  if (t.sellMs != null) partes.push(`fecho ${fmtMs(t.sellMs)}`);
  if (t.totalMs != null) partes.push(`total ${fmtMs(t.totalMs)}`);
  return partes.length ? partes.join(" · ") : null;
}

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

/** Contagem do vencimento do login Deriv: "conexão vence em X dias". */
function rotuloVencimentoDeriv(expiresAt: string): string {
  const ms = Date.parse(expiresAt) - Date.now();
  if (!Number.isFinite(ms)) return "";
  if (ms <= 0) return "conexão vencida — reconectar";
  const dias = Math.ceil(ms / 86_400_000);
  if (dias <= 1) return "conexão vence hoje — reconectar em breve";
  return `conexão vence em ${dias} dias`;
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
  const [cotacoes, setCotacoes] = useState<{ buy: Quote | null; sell: Quote | null } | null>(null);
  // Boleta de 1 clique: operação em andamento/última, restaurada do localStorage.
  const [operacao, setOperacao] = useState<OperacaoManual | null>(lerOperacaoSalva);
  const [enviandoManual, setEnviandoManual] = useState(false);
  const [canal, setCanal] = useState<ChannelState | null>(null);
  const [prova, setProva] = useState<{
    status: "rodando" | "ok" | "erro"; startedAt: number;
    resultado?: DemoProofResponse; error?: string;
  } | null>(null);
  const [agora, setAgora] = useState(() => Date.now());
  const canalReq = useRef(0);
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
  const [rotuloCopiado, setRotuloCopiado] = useState(false);

  const conectado = broker === "deriv" ? Boolean(status?.brokers?.deriv.connected) : Boolean(status?.brokers?.binance.connected);
  const derivNeedsReconnect = Boolean(
    status?.brokers?.deriv.connected && status?.brokers?.deriv.needsReconnect,
  );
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

  // Retorno do login Deriv OAuth: aviso/erro em PT e URL limpa (sem
  // deixar motivo grudado no refresh). Token nunca vem na URL.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const deriv = params.get("deriv");
    if (!deriv) return;
    if (deriv === "conectado") {
      setBroker("deriv");
      setAviso("Deriv conectada pelo login. Conta demo selecionada por padrão.");
    } else if (deriv === "erro") {
      const motivos: Record<string, string> = {
        cancelado: "Login na Deriv cancelado. Nada foi conectado.",
        nao_configurado:
          "login Deriv aguardando ativação no servidor. Por enquanto, conecte com token no Avançado.",
        estado_invalido:
          "O retorno do login expirou ou já foi usado. Toque em \u201cEntrar com a Deriv\u201d de novo.",
        sessao:
          "A sessão da Aura mudou durante o login. Entre na Aura e tente de novo.",
        sem_codigo: "A Deriv não concluiu a autorização. Tente de novo.",
        troca_falhou: "A Deriv recusou a conclusão do login. Tente de novo.",
        autorizacao_falhou: "A autorização na Deriv falhou. Tente de novo.",
        sem_contas:
          "Login concluído, mas a Deriv não retornou contas. Confira sua conta Deriv e tente de novo.",
        salvar_falhou:
          "Login concluído, mas não deu para salvar a conexão. Tente de novo.",
        banco: "Banco indisponível no momento. Tente de novo em instantes.",
        rede: "Falha de rede ao concluir o login na Deriv. Tente de novo.",
      };
      setErro(motivos[params.get("motivo") ?? ""] ?? "Não deu para conectar a Deriv pelo login. Tente de novo.");
    }
    params.delete("deriv");
    params.delete("motivo");
    const qs = params.toString();
    window.history.replaceState(
      null,
      "",
      `${window.location.pathname}${qs ? `?${qs}` : ""}${window.location.hash}`,
    );
  }, []);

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
    setGrupos([]); setCandles([]); setTicker(null); setCotacoes(null);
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
  useEffect(() => { setCotacoes(null); }, [broker, simbolo, stakeTexto]);

  // Persiste a última operação manual: refresh não apaga o que aconteceu.
  useEffect(() => {
    try {
      if (operacao) localStorage.setItem(CHAVE_OPERACAO, JSON.stringify(operacao));
      else localStorage.removeItem(CHAVE_OPERACAO);
    } catch { /* armazenamento indisponível: o card continua na tela */ }
  }, [operacao]);

  // Relógio do card de progresso (só enquanto algo está abrindo/rodando) e
  // timeout visível de 4 min para operação restaurada sem requisição viva.
  const algoRodando = operacao?.status === "abrindo" || prova?.status === "rodando";
  useEffect(() => {
    if (!algoRodando) return;
    setAgora(Date.now());
    const id = window.setInterval(() => {
      setAgora(Date.now());
      setOperacao((op) => (op?.status === "abrindo" && op.semRequisicao
        && Date.now() - op.startedAt >= TIMEOUT_OPERACAO_MS
        ? { ...op, status: "erro", error: ERRO_TIMEOUT_OPERACAO, finishedAt: Date.now(), semRequisicao: undefined }
        : op));
    }, 500);
    return () => window.clearInterval(id);
  }, [algoRodando]);

  // Canal Deriv: prepara ao abrir o terminal e ao trocar de conta; enquanto
  // o servidor disser "preparando", confere só leitura a cada 3s (no máx. ~60s).
  const derivConectada = Boolean(status?.brokers?.deriv.connected);
  const prepararCanal = useCallback(async (accountId: string) => {
    const req = ++canalReq.current;
    setCanal((atual) => ({
      accountId, ready: atual?.accountId === accountId ? atual.ready : false, preparing: true,
      preparedAt: atual?.accountId === accountId ? atual.preparedAt : null, lastError: null,
      lastOpeningLatencyMs: atual?.accountId === accountId ? atual.lastOpeningLatencyMs : null,
      lastProposalMs: atual?.accountId === accountId ? atual.lastProposalMs : null,
      lastBuyMs: atual?.accountId === accountId ? atual.lastBuyMs : null,
    }));
    try {
      let estado = await buscarCanal(true);
      for (let tentativa = 0; estado.preparing && !estado.ready && !estado.lastError && tentativa < 20; tentativa += 1) {
        if (canalReq.current !== req) return;
        setCanal(estado);
        await new Promise((r) => { window.setTimeout(r, 3000); });
        if (canalReq.current !== req) return;
        estado = await buscarCanal(false);
      }
      if (canalReq.current === req) setCanal(estado);
    } catch (e) {
      if (canalReq.current === req) {
        setCanal({
          accountId, ready: false, preparing: false, preparedAt: null, lastError: rotuloErro(e),
          lastOpeningLatencyMs: null, lastProposalMs: null, lastBuyMs: null,
        });
      }
    }
  }, []);
  useEffect(() => {
    if (derivConectada && !derivNeedsReconnect && contaSelecionadaId) void prepararCanal(contaSelecionadaId);
    else { canalReq.current += 1; setCanal(null); }
  }, [derivConectada, derivNeedsReconnect, contaSelecionadaId, prepararCanal]);
  // Sincroniza o estado do canal (só leitura) 1x/min — custo baixo, sem preparar de novo.
  useEffect(() => {
    if (!derivConectada || !contaSelecionadaId) return;
    const id = window.setInterval(() => {
      if (document.hidden) return;
      const req = canalReq.current;
      void buscarCanal(false)
        .then((estado) => { if (canalReq.current === req) setCanal(estado); })
        .catch(() => { /* mantém o último estado conhecido; erro aparece ao preparar */ });
    }, 60000);
    return () => window.clearInterval(id);
  }, [derivConectada, contaSelecionadaId]);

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
      const resultado = await conectarBinance(apiKey.trim(), apiSecret.trim(), testnet);
      setApiKey(""); setApiSecret("");
      setAviso(
        `Binance conectada${testnet ? " (testnet)" : ""}.` +
          (resultado.warnings?.length ? ` ${resultado.warnings.join(" ")}` : ""),
      );
    }
    await atualizarStatus();
  });

  const copiarRotuloBinance = async () => {
    try {
      await navigator.clipboard.writeText("Aura Renda Variável");
      setRotuloCopiado(true);
      window.setTimeout(() => setRotuloCopiado(false), 2500);
    } catch {
      setErro("Não deu para copiar automaticamente. Digite o rótulo: Aura Renda Variável");
    }
  };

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
  const stakeValido = Number.isFinite(stake) && stake > 0;
  // Cotar mostra o payout dos dois lados; o clique em COMPRAR/VENDER executa direto.
  const cotarAgora = () => void acao("cotar", async () => {
    if (!simbolo) throw new Error("Selecione um ativo no Market Watch.");
    if (!stakeValido) throw new Error("Informe um stake válido (maior que zero).");
    const [compra, venda] = await Promise.allSettled([
      cotar(broker, simbolo, "buy", stake),
      cotar(broker, simbolo, "sell", stake),
    ]);
    if (compra.status === "rejected" && venda.status === "rejected") throw compra.reason;
    setCotacoes({
      buy: compra.status === "fulfilled" ? compra.value : null,
      sell: venda.status === "fulfilled" ? venda.value : null,
    });
    if (compra.status === "rejected") setErro(`Cotação de compra falhou: ${rotuloErro(compra.reason)}`);
    if (venda.status === "rejected") setErro(`Cotação de venda falhou: ${rotuloErro(venda.reason)}`);
  });

  // Um clique executa (sem card de confirmação). O progresso vive no card
  // logo abaixo dos botões e persiste no localStorage.
  const executarDirecao = async (dir: Direction, alvo?: OperacaoManual) => {
    const opBroker = alvo?.broker ?? broker;
    const opSimbolo = alvo?.symbol ?? simbolo;
    const opStake = alvo?.stake ?? stake;
    if (enviandoManual || prova?.status === "rodando") return;
    if (!alvo) {
      if (!conectado) { setErro(`Conecte a ${broker === "deriv" ? "Deriv" : "Binance"} antes de operar.`); return; }
      if (!opSimbolo) { setErro("Selecione um ativo no Market Watch."); return; }
      if (!stakeValido) { setErro("Informe um stake válido (maior que zero)."); return; }
    }
    setDirecao(dir);
    setErro(null);
    const base: OperacaoManual = {
      status: "abrindo", broker: opBroker, symbol: opSimbolo, direction: dir, stake: opStake,
      accountId: opBroker === "deriv" ? (alvo?.accountId ?? contaDeriv?.id ?? null) : null,
      demo: opBroker === "deriv" ? (alvo?.demo ?? ehDemo) : null,
      startedAt: Date.now(),
    };
    setOperacao(base);
    setEnviandoManual(true);
    const controle = new AbortController();
    const timeout = window.setTimeout(() => controle.abort(), TIMEOUT_OPERACAO_MS);
    try {
      const r = await executarManual(opBroker, opSimbolo, dir, opStake,
        alvo ? undefined : cotacoes?.[dir]?.quoteId, controle.signal);
      if (r.channel) { canalReq.current += 1; setCanal(r.channel); }
      // Saldo: o da resposta; sem ele, busca o status fresco (nunca chuta).
      let saldo = r.balance ?? r.balanceAfter ?? r.accountBalance ?? null;
      let moeda = r.currency ?? null;
      try {
        const fresco = await buscarStatus();
        setStatus(fresco);
        if (saldo === null) {
          if (opBroker === "deriv") {
            const conta = fresco.brokers.deriv.accounts.find((a) => a.id === base.accountId)
              ?? fresco.brokers.deriv.accounts.find((a) => a.id === fresco.brokers.deriv.selectedAccountId);
            if (conta) { saldo = conta.balance; moeda = moeda ?? conta.currency; }
          } else {
            const usdt = fresco.brokers.binance.balances.find((b) => b.asset === "USDT")
              ?? fresco.brokers.binance.balances[0];
            if (usdt) { saldo = usdt.free; moeda = moeda ?? usdt.asset; }
          }
        }
      } catch { /* saldo fica "—" no card; a posição aberta é o fato principal */ }
      setCotacoes(null);
      setOperacao({
        ...base, status: "aberta", finishedAt: Date.now(),
        contractId: r.contractId != null ? String(r.contractId) : r.id,
        balance: saldo, currency: moeda, timings: r.timings ?? null,
      });
      void atualizarPosicoes();
    } catch (e) {
      const estourou = controle.signal.aborted;
      setOperacao({
        ...base, status: "erro", finishedAt: Date.now(),
        error: estourou ? ERRO_TIMEOUT_OPERACAO : rotuloErro(e),
      });
      // Erro pode ter derrubado o canal: relê o estado (só leitura) para o chip mostrar a verdade.
      if (opBroker === "deriv") {
        const req = canalReq.current;
        void buscarCanal(false)
          .then((estado) => { if (canalReq.current === req) setCanal(estado); })
          .catch(() => { /* chip mantém o último estado conhecido */ });
      }
    } finally {
      window.clearTimeout(timeout);
      setEnviandoManual(false);
    }
  };

  // Prova real na demo: abre e fecha posição mínima e mostra os tempos medidos.
  const provarAgoraDemo = async () => {
    if (enviandoManual || prova?.status === "rodando") return;
    const inicioProva = Date.now();
    setProva({ status: "rodando", startedAt: inicioProva });
    const controle = new AbortController();
    const timeout = window.setTimeout(() => controle.abort(), TIMEOUT_OPERACAO_MS);
    try {
      const resultado = await provarDemo(controle.signal);
      setProva({ status: "ok", startedAt: inicioProva, resultado });
      const req = canalReq.current;
      void buscarCanal(false)
        .then((estado) => { if (canalReq.current === req) setCanal(estado); })
        .catch((e: unknown) => {
          if (canalReq.current === req) {
            setCanal({
              accountId: contaSelecionadaId, ready: false, preparing: false, preparedAt: null,
              lastError: rotuloErro(e), lastOpeningLatencyMs: null, lastProposalMs: null, lastBuyMs: null,
            });
          }
        });
      void Promise.all([atualizarPosicoes(), atualizarStatus()]);
    } catch (e) {
      setProva({
        status: "erro", startedAt: inicioProva,
        error: controle.signal.aborted ? ERRO_TIMEOUT_OPERACAO : rotuloErro(e),
      });
    } finally {
      window.clearTimeout(timeout);
    }
  };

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

  const canalDaConta = canal && contaSelecionadaId && canal.accountId === contaSelecionadaId ? canal : null;
  const boletaOcupada = enviandoManual || prova?.status === "rodando";
  const rotuloStake = stakeValido ? fmtNumero(stake) : "—";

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

      {/* Estado do canal de abertura Deriv, colado na boleta */}
      {broker === "deriv" && (
        <div aria-live="polite" className={`flex items-start gap-2 rounded-lg border p-2.5 text-[11px] leading-relaxed ${
          canalDaConta?.ready ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-100"
            : canalDaConta?.lastError ? "border-red-500/40 bg-red-500/10 text-red-100"
              : "border-cyan-400/25 bg-cyan-400/10 text-cyan-100"}`}>
          {canalDaConta?.ready
            ? <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-300" />
            : canalDaConta?.lastError
              ? <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-300" />
              : <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-cyan-300" />}
          <span className="min-w-0 flex-1">
            {!conectado
              ? "Canal de abertura: conecte a Deriv para preparar."
              : canalDaConta?.ready
                ? <>Canal pronto{canalDaConta.preparedAt ? <> desde {fmtHora(canalDaConta.preparedAt)}</> : null}
                    {canalDaConta.lastOpeningLatencyMs != null && <> · última abertura {fmtMs(canalDaConta.lastOpeningLatencyMs)}</>}</>
                : canalDaConta?.lastError
                  ? <>Erro ao preparar o canal: {canalDaConta.lastError}</>
                  : canalDaConta?.preparing || !canalDaConta
                    ? "Preparando canal de abertura…"
                    : "Canal ainda não está pronto."}
          </span>
          {conectado && contaSelecionadaId && !canalDaConta?.ready && !canalDaConta?.preparing && (
            <button type="button" onClick={() => void prepararCanal(contaSelecionadaId)}
              className="shrink-0 rounded-md border border-white/20 bg-white/10 px-2 py-1 font-black uppercase italic tracking-wide text-white hover:bg-white/20">
              Preparar canal
            </button>
          )}
        </div>
      )}

      <div>
        <label htmlFor="boleta-stake" className={rotuloCls}>Stake</label>
        <input id="boleta-stake" inputMode="decimal" value={stakeTexto} onChange={(e) => setStakeTexto(e.target.value)} className={inputCls} />
      </div>

      {/* Um clique executa direto — sem card de confirmação */}
      <div className="grid grid-cols-2 gap-2" role="group" aria-label="Executar ordem manual">
        <button type="button" disabled={!conectado || !simbolo || boletaOcupada}
          aria-label={`Vender ${simbolo || "ativo"} com stake ${rotuloStake}`}
          onClick={() => void executarDirecao("sell")}
          className={`flex flex-col items-center justify-center gap-0.5 rounded-lg bg-red-500 px-3 py-3 text-white shadow-[0_0_22px_rgba(239,68,68,.5)] transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40 ${direcao === "sell" ? "ring-2 ring-white/70" : ""}`}>
          <span className="flex items-center gap-1.5 text-sm font-black uppercase italic tracking-wide">
            {enviandoManual && operacao?.direction === "sell" ? <Loader2 className="h-4 w-4 animate-spin" /> : <TrendingDown className="h-4 w-4" />} Vender
          </span>
          <span className="text-[11px] font-bold tabular-nums opacity-90">stake {rotuloStake}</span>
        </button>
        <button type="button" disabled={!conectado || !simbolo || boletaOcupada}
          aria-label={`Comprar ${simbolo || "ativo"} com stake ${rotuloStake}`}
          onClick={() => void executarDirecao("buy")}
          className={`flex flex-col items-center justify-center gap-0.5 rounded-lg bg-emerald-500 px-3 py-3 text-white shadow-[0_0_22px_rgba(16,185,129,.5)] transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40 ${direcao === "buy" ? "ring-2 ring-white/70" : ""}`}>
          <span className="flex items-center gap-1.5 text-sm font-black uppercase italic tracking-wide">
            {enviandoManual && operacao?.direction === "buy" ? <Loader2 className="h-4 w-4 animate-spin" /> : <TrendingUp className="h-4 w-4" />} Comprar
          </span>
          <span className="text-[11px] font-bold tabular-nums opacity-90">stake {rotuloStake}</span>
        </button>
      </div>

      {/* Progresso/resultado da última operação, logo abaixo dos botões */}
      {operacao && (
        <div aria-live="polite" className={`rounded-lg border p-3 text-xs leading-relaxed ${
          operacao.status === "aberta" ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-50"
            : operacao.status === "erro" ? "border-red-500/40 bg-red-500/10 text-red-50"
              : "border-cyan-400/30 bg-cyan-400/10 text-cyan-50"}`}>
          <div className="flex items-start gap-2">
            {operacao.status === "abrindo"
              ? <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-cyan-300" />
              : operacao.status === "aberta"
                ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-300" />
                : <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-red-300" />}
            <div className="min-w-0 flex-1">
              <p className="font-black uppercase italic tracking-wide">
                {operacao.status === "abrindo" ? "Abrindo posição…"
                  : operacao.status === "aberta" ? "Posição aberta" : "Não abriu"}
                {" · "}{operacao.direction === "buy" ? "Comprar" : "Vender"} {operacao.symbol}
                {" · "}stake <span className="tabular-nums">{fmtNumero(operacao.stake)}</span>
                {operacao.demo !== null && (
                  <span className={`ml-2 rounded px-1.5 py-0.5 text-[10px] font-black uppercase ${operacao.demo ? "bg-cyan-400/20 text-cyan-200" : "bg-red-500/20 text-red-200"}`}>
                    {operacao.demo ? "Demo" : "Real"}
                  </span>
                )}
              </p>
              {operacao.status === "abrindo" && (
                <p className="mt-1 flex items-center gap-1.5 tabular-nums text-cyan-100">
                  <Timer className="h-3.5 w-3.5" /> {relogio(agora - operacao.startedAt)}
                  {operacao.semRequisicao && <span>· página recarregou durante a abertura; confira as Posições</span>}
                </p>
              )}
              {operacao.status === "aberta" && (
                <>
                  <p className="mt-1 tabular-nums">
                    Contrato <strong>{operacao.contractId || "—"}</strong>
                    {" · "}saldo <strong>{fmtNumero(operacao.balance)}{operacao.currency ? ` ${operacao.currency}` : ""}</strong>
                  </p>
                  {textoTimings(operacao.timings) && <p className="mt-0.5 text-emerald-100/80">{textoTimings(operacao.timings)}</p>}
                </>
              )}
              {operacao.status === "erro" && (
                <>
                  <p role="alert" className="mt-1 break-words">{operacao.error || "Erro desconhecido ao abrir a posição."}</p>
                  <button type="button" disabled={boletaOcupada}
                    onClick={() => void executarDirecao(operacao.direction, operacao)}
                    className="mt-2 flex items-center gap-1.5 rounded-md border border-red-400/50 bg-red-500/20 px-2.5 py-1.5 text-[11px] font-black uppercase italic tracking-wide text-red-50 hover:bg-red-500/30 disabled:cursor-not-allowed disabled:opacity-40">
                    <RefreshCw className="h-3.5 w-3.5" /> Tentar de novo
                  </button>
                </>
              )}
            </div>
            {operacao.status !== "abrindo" && (
              <button type="button" aria-label="Dispensar resultado da operação" onClick={() => setOperacao(null)}
                className="shrink-0 rounded p-1 text-zinc-400 hover:bg-white/10 hover:text-white">
                <X className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>
      )}

      {broker === "deriv" && ehDemo === false && (
        <p className="rounded-md border border-red-500/30 bg-red-500/10 p-2 text-[11px] leading-relaxed text-red-200">
          Conta <strong>REAL</strong> selecionada: um clique em Comprar/Vender executa direto, com dinheiro de verdade.
        </p>
      )}
      <dl className="grid grid-cols-3 gap-2 text-center text-xs">
        <div className="rounded-lg border border-white/10 bg-black/40 p-2"><dt className="text-zinc-500">Preço</dt><dd className="mt-0.5 font-bold tabular-nums text-white">{fmtPreco(ticker?.price)}</dd></div>
        <div className="rounded-lg border border-white/10 bg-black/40 p-2"><dt className="text-zinc-500">Payout compra</dt><dd className="mt-0.5 font-bold tabular-nums text-emerald-300">{fmtNumero(cotacoes?.buy?.payout)}</dd></div>
        <div className="rounded-lg border border-white/10 bg-black/40 p-2"><dt className="text-zinc-500">Payout venda</dt><dd className="mt-0.5 font-bold tabular-nums text-red-300">{fmtNumero(cotacoes?.sell?.payout)}</dd></div>
      </dl>
      <button type="button" disabled={!conectado || !simbolo || ocupado !== null} onClick={cotarAgora}
        className="flex items-center justify-center gap-1.5 rounded-lg border border-cyan-400/40 bg-cyan-400/10 px-3 py-2.5 text-xs font-black uppercase italic tracking-wide text-cyan-100 transition hover:bg-cyan-400/20 disabled:cursor-not-allowed disabled:opacity-40">
        {ocupado === "cotar" ? <Loader2 className="h-4 w-4 animate-spin" /> : null} Cotar compra e venda
      </button>
      <p className="text-[11px] leading-relaxed text-zinc-500">
        Um clique em Comprar/Vender executa na hora, com o stake do botão — sem confirmação. Confira ativo, stake e conta (demo/real) antes de clicar.
      </p>

      {/* Prova real de abertura na demo, com os tempos medidos */}
      {broker === "deriv" && ehDemo === true && (
        <section aria-label="Prova de abertura na demo" className="rounded-lg border border-cyan-400/25 bg-white/[0.03] p-3">
          <button type="button" disabled={!conectado || boletaOcupada} onClick={() => void provarAgoraDemo()}
            className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-[#00e5ff] px-3 py-2.5 text-xs font-black uppercase italic tracking-wide text-black shadow-[0_0_18px_rgba(0,229,255,.35)] transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40">
            {prova?.status === "rodando" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Timer className="h-4 w-4" />}
            Provar agora na demo
          </button>
          <p className="mt-1.5 text-[11px] leading-relaxed text-zinc-500">
            Abre e fecha uma posição mínima na conta demo e mede os tempos reais de preparação, proposta, compra e fecho.
          </p>
          {prova?.status === "rodando" && (
            <p aria-live="polite" className="mt-2 flex items-center gap-1.5 text-xs tabular-nums text-cyan-100">
              <Loader2 className="h-3.5 w-3.5 animate-spin" /> Provando na demo… {relogio(agora - prova.startedAt)}
            </p>
          )}
          {prova?.status === "ok" && prova.resultado && (
            <div aria-live="polite" className="mt-2 rounded-md border border-emerald-500/30 bg-emerald-500/10 p-2.5 text-xs leading-relaxed text-emerald-50">
              <p className="font-bold">Prova concluída · contrato {String(prova.resultado.contractId)}</p>
              <dl className="mt-1.5 grid grid-cols-2 gap-x-3 gap-y-1 tabular-nums">
                <div className="flex justify-between"><dt className="text-emerald-100/70">Preparação</dt><dd className="font-bold">{fmtMs(prova.resultado.timings.preparationMs)}</dd></div>
                <div className="flex justify-between"><dt className="text-emerald-100/70">Proposta</dt><dd className="font-bold">{fmtMs(prova.resultado.timings.proposalMs)}</dd></div>
                <div className="flex justify-between"><dt className="text-emerald-100/70">Compra</dt><dd className="font-bold">{fmtMs(prova.resultado.timings.buyMs)}</dd></div>
                <div className="flex justify-between"><dt className="text-emerald-100/70">Fecho</dt><dd className="font-bold">{fmtMs(prova.resultado.timings.sellMs)}</dd></div>
                <div className="col-span-2 flex justify-between border-t border-emerald-500/20 pt-1"><dt className="text-emerald-100/70">Total</dt><dd className="font-black">{fmtMs(prova.resultado.timings.totalMs)}</dd></div>
              </dl>
              <p className="mt-1.5">
                {prova.resultado.timings.channelReadyBefore
                  ? "O canal já estava pronto antes da prova."
                  : `O canal NÃO estava pronto: foi preparado nesta prova (${fmtMs(prova.resultado.timings.preparationMs)}), às claras.`}
              </p>
            </div>
          )}
          {prova?.status === "erro" && (
            <div aria-live="polite" className="mt-2 rounded-md border border-red-500/40 bg-red-500/10 p-2.5 text-xs leading-relaxed text-red-50">
              <p role="alert" className="break-words"><strong>Prova falhou:</strong> {prova.error || "erro desconhecido."}</p>
              <button type="button" disabled={boletaOcupada} onClick={() => void provarAgoraDemo()}
                className="mt-2 flex items-center gap-1.5 rounded-md border border-red-400/50 bg-red-500/20 px-2.5 py-1.5 text-[11px] font-black uppercase italic tracking-wide text-red-50 hover:bg-red-500/30 disabled:cursor-not-allowed disabled:opacity-40">
                <RefreshCw className="h-3.5 w-3.5" /> Tentar de novo
              </button>
            </div>
          )}
        </section>
      )}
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
    boleta: { icone: <Wallet className="h-4 w-4" />, alturaTile: "h-[620px]", corpo: conteudoBoleta },
    positions: { icone: <Briefcase className="h-4 w-4" />, alturaTile: "h-[300px] min-[768px]:col-span-2", corpo: conteudoPosicoes },
    strategy: { icone: <Bot className="h-4 w-4" />, alturaTile: "h-[640px] min-[768px]:col-span-2", corpo: <StrategyPanel onAnalyzeDone={() => { void atualizarPosicoes(); void atualizarStatus(); }} /> },
    profit: { icone: <PiggyBank className="h-4 w-4" />, alturaTile: "h-[720px] min-[768px]:col-span-2", corpo: <ProfitPanel defaultBroker={broker} /> },
  };

  const formularioConexao = (!conectado || (broker === "deriv" && derivNeedsReconnect)) && (
    <section aria-label={`Conectar ${broker === "deriv" ? "Deriv" : "Binance"}`}
      className="max-h-[60dvh] shrink-0 overflow-y-auto border-b border-cyan-400/20 bg-[#0a0e14]/95 p-3">
      <div className="mx-auto max-w-3xl">
        <h2 className="mb-2 flex items-center gap-1.5 text-sm font-black uppercase italic tracking-wide text-white">
          <Link2 className="h-4 w-4 text-cyan-300" />
          {broker === "deriv"
            ? derivNeedsReconnect ? "Reconectar Deriv" : "Conectar Deriv"
            : "Conectar Binance em 1 minuto"}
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
          <div className="grid gap-3">
            {derivNeedsReconnect && (
              <p role="alert" className="flex items-start gap-2 rounded-md border border-red-500/40 bg-red-500/10 p-2.5 text-xs font-semibold text-red-100">
                <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-red-300" />
                login Deriv expirou, reconecte tocando em “Entrar com a Deriv”. A automação não opera com login vencido.
              </p>
            )}
            <div>
              <button type="button"
                disabled={!status?.derivOAuthConfigured}
                onClick={() => window.location.assign(DERIV_OAUTH_START_URL)}
                className="flex w-full items-center justify-center gap-2 rounded-lg bg-[#00e5ff] px-5 py-3.5 text-sm font-black uppercase italic tracking-wide text-black shadow-[0_0_20px_rgba(0,229,255,.45)] transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40 disabled:shadow-none">
                <Link2 className="h-5 w-5" /> Entrar com a Deriv
              </button>
              <p className="mt-1.5 text-center text-[11px] text-zinc-400">
                {status?.derivOAuthConfigured
                  ? "login na Deriv, sem token — você autoriza na página da Deriv e volta conectado (demo por padrão)."
                  : "login Deriv aguardando ativação — por enquanto, conecte com token no Avançado abaixo."}
              </p>
            </div>
            <details className="rounded-lg border border-white/10 bg-white/[0.03] p-3">
              <summary className="cursor-pointer text-xs font-bold uppercase tracking-wide text-zinc-300">
                Avançado: conectar com token
              </summary>
              <div className="mt-3 grid gap-2 min-[640px]:grid-cols-[1fr_180px_auto] min-[640px]:items-end">
                <div><label htmlFor="deriv-pat" className={rotuloCls}>PAT (token da Deriv)</label>
                  <input id="deriv-pat" type="password" autoComplete="off" placeholder="Cole o token…" value={pat} onChange={(e) => setPat(e.target.value)} className={inputCls} /></div>
                <div><label htmlFor="deriv-appid" className={rotuloCls}>App ID (opcional)</label>
                  <input id="deriv-appid" autoComplete="off" placeholder="Padrão da Aura" value={appId} onChange={(e) => setAppId(e.target.value)} className={inputCls} /></div>
                <button type="button" disabled={ocupado !== null} onClick={conectar}
                  className="flex items-center justify-center gap-1.5 rounded-lg border border-cyan-400/40 bg-cyan-400/10 px-4 py-2.5 text-xs font-black uppercase italic tracking-wide text-cyan-100 transition hover:bg-cyan-400/20 disabled:opacity-50">
                  {ocupado === "conectar" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Link2 className="h-4 w-4" />} Conectar com token
                </button>
              </div>
            </details>
          </div>
        ) : (
          <div className="grid gap-3">
            <p className="text-[11px] leading-relaxed text-zinc-400">
              A Binance não libera login direto para apps de terceiros: a chave é criada na página oficial dela e colada aqui uma única vez. A Aura recusa chave com saque ligado.
            </p>
            <ol className="grid gap-3 text-xs leading-relaxed text-zinc-300">
              <li>
                <strong className="text-white">1. Abra a página de chaves da Binance</strong> e toque em <em>Create API</em>.
                <a href={BINANCE_API_MANAGEMENT_URL} target="_blank" rel="noopener noreferrer"
                  className="mt-1.5 flex w-full items-center justify-center gap-2 rounded-lg bg-[#00e5ff] px-5 py-3 text-xs font-black uppercase italic tracking-wide text-black shadow-[0_0_20px_rgba(0,229,255,.45)] transition hover:brightness-110">
                  <ExternalLink className="h-4 w-4" /> Abrir página de API da Binance
                </a>
              </li>
              <li>
                <strong className="text-white">2. Configure a chave assim:</strong>
                <ul className="mt-1.5 grid gap-1.5">
                  <li className="flex flex-wrap items-center gap-2">
                    Rótulo (label):
                    <code className="rounded bg-white/10 px-2 py-0.5 font-semibold text-white">Aura Renda Variável</code>
                    <button type="button" onClick={() => void copiarRotuloBinance()}
                      className="flex items-center gap-1 rounded-md border border-white/15 bg-white/5 px-2 py-1 text-[11px] font-bold text-zinc-200 hover:bg-white/10">
                      {rotuloCopiado ? <CheckCircle2 className="h-3.5 w-3.5 text-emerald-300" /> : <Copy className="h-3.5 w-3.5" />}
                      {rotuloCopiado ? "Copiado" : "Copiar"}
                    </button>
                  </li>
                  <li><strong className="text-emerald-300">Reading: LIGADO (ON)</strong> · <strong className="text-emerald-300">Spot: LIGADO (ON)</strong></li>
                  <li><strong className="text-red-300">Withdrawals (saques): DESLIGADO (OFF)</strong> — obrigatório; com saque ligado a Aura recusa a chave.</li>
                  <li>Sem restrição de IP: o IP da nuvem muda, então não trave a chave por IP — a trava de segurança é o saque desligado.</li>
                </ul>
              </li>
              <li>
                <strong className="text-white">3. Cole a chave e o secret aqui</strong> (uma única vez; ficam criptografados no servidor):
                <div className="mt-1.5 grid gap-2 min-[640px]:grid-cols-2">
                  <div><label htmlFor="binance-key" className={rotuloCls}>API Key</label>
                    <input id="binance-key" type="password" autoComplete="off" placeholder="API Key…" value={apiKey} onChange={(e) => setApiKey(e.target.value)} className={inputCls} /></div>
                  <div><label htmlFor="binance-secret" className={rotuloCls}>API Secret</label>
                    <input id="binance-secret" type="password" autoComplete="off" placeholder="API Secret…" value={apiSecret} onChange={(e) => setApiSecret(e.target.value)} className={inputCls} /></div>
                  <label className="flex cursor-pointer items-center gap-2 text-xs text-zinc-300">
                    <input type="checkbox" checked={testnet} onChange={(e) => setTestnet(e.target.checked)} className="h-4 w-4 accent-cyan-400" />
                    Usar testnet (ambiente de testes)
                  </label>
                </div>
                <button type="button" disabled={ocupado !== null} onClick={conectar}
                  className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-lg bg-[#00e5ff] px-5 py-3 text-xs font-black uppercase italic tracking-wide text-black shadow-[0_0_20px_rgba(0,229,255,.45)] transition hover:brightness-110 disabled:opacity-50">
                  {ocupado === "conectar" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Link2 className="h-4 w-4" />} Validar e conectar
                </button>
              </li>
            </ol>
          </div>
        )}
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
            <span className={`h-2 w-2 rounded-full ${conectado && !(broker === "deriv" && derivNeedsReconnect) ? "bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,.9)]" : conectado ? "bg-amber-400" : "bg-red-400"}`} />
            {status
              ? conectado
                ? broker === "deriv" && derivNeedsReconnect
                  ? "Login expirado — reconecte"
                  : "Conectado"
                : "Desconectado"
              : "Carregando…"}
          </span>
          {broker === "deriv" && status?.brokers?.deriv.connected && (
            <span className="text-[11px] text-zinc-500">
              {status.brokers.deriv.authType === "oauth"
                ? `via login Deriv${status.brokers.deriv.expiresAt ? ` · ${rotuloVencimentoDeriv(status.brokers.deriv.expiresAt)}` : ""}`
                : "via token"}
            </span>
          )}
          {broker === "binance" && status?.brokers?.binance.connected && status?.brokers?.binance.canWithdraw && (
            <span className="flex items-center gap-1 text-[11px] font-bold text-red-300">
              <ShieldAlert className="h-3.5 w-3.5" /> saque LIGADO nesta chave — desligue Withdrawals na Binance
            </span>
          )}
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

    </div>
  );
}
