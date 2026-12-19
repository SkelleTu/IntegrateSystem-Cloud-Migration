// client/src/pages/DuzzyMobility.tsx — Duzzy Mobility (19/12/2026).
// Dashboard do particular: entradas (corridas) x saídas (combustível etc.)
// dia/semana(seg–dom)/mês, calculados NO SERVIDOR (/api/mobility/*).
// Dentro: sistema elétrico do carro (/duzzy-mobility/eletrico) reaproveitando
// a página/dashboard do carro (gauges em arco, 15 luzes, elétrico item a
// item) + OBD2 BLE real (Vgate iCar Pro BLE, ainda a comprar).
// Sem polling/refetchInterval: busca ao abrir e após cada lançamento.
import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import {
  Bar, BarChart, CartesianGrid, Cell, Pie, PieChart,
  ResponsiveContainer, Tooltip, XAxis, YAxis,
} from "recharts";
import {
  Battery, Bluetooth, CalendarDays, Car, Fuel, Gauge, MapPin, MessageSquare,
  Pencil, Plus, RefreshCw, Save, Trash2, TrendingDown, TrendingUp, User,
  Wrench, Zap,
} from "lucide-react";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { formatBrl, parseMoneyToCents } from "@shared/mobility-core";
import { Obd2BleClient, webBluetoothAvailable } from "@/lib/obd2-ble";

// Estilo do painel do carro: cluster escuro em gradiente, roxo/violeta,
// cards 20–26px, pills 999px, Sora + JetBrains Mono.
const FONT = "'Sora', system-ui, sans-serif";
const MONO = "'JetBrains Mono', ui-monospace, monospace";
const card: React.CSSProperties = {
  background: "rgba(21,25,35,.92)", border: "1px solid #232a3d",
  borderRadius: 22, padding: 18, color: "#eef1f7",
};
const pill = (bg: string, fg: string): React.CSSProperties => ({
  display: "inline-flex", alignItems: "center", gap: 6, borderRadius: 999,
  padding: "6px 12px", fontSize: 12, fontWeight: 700, background: bg, color: fg,
  border: "1px solid #232a3d", cursor: "pointer",
});
const input: React.CSSProperties = {
  width: "100%", background: "#0b0d12", border: "1px solid #232a3d",
  borderRadius: 14, padding: "11px 13px", color: "#eef1f7", fontFamily: FONT,
  fontSize: 14, outline: "none",
};
const label: React.CSSProperties = {
  display: "block", fontSize: 11, fontWeight: 700, letterSpacing: ".1em",
  textTransform: "uppercase", color: "#8b93a5", marginBottom: 6,
};

type Period = "day" | "week" | "month";
const PERIOD_LABEL: Record<Period, string> = { day: "Hoje", week: "Semana (seg–dom)", month: "Mês" };

interface Summary {
  period: Period; startDate: string; endDate: string;
  incomeCents: number; expenseCents: number; balanceCents: number;
  rides: number; avgTicketCents: number; fuelCents: number;
  maintenanceCents: number; otherExpenseCents: number; otherIncomeCents: number;
  series: { label: string; incomeCents: number; expenseCents: number; balanceCents: number; rides: number }[];
}
interface Entry {
  id: number; kind: string; category: string; amountCents: number;
  occurredAtMs: number; clientName: string | null; origin: string | null;
  destination: string | null; km: number | null; liters: number | null;
  source: string; externalRef: string | null; note: string | null;
  cancelledAt: number | null;
}

const CATEGORY_LABEL: Record<string, string> = {
  corrida: "Corrida", combustivel: "Combustível", manutencao: "Manutenção", outro: "Outro",
};
const SOURCE_LABEL: Record<string, string> = {
  manual: "manual", chat: "chat (Muse)", import: "importado", agenda: "Google Agenda",
};

function fmtWhen(ms: number) {
  return new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit",
    hour: "2-digit", minute: "2-digit",
  }).format(new Date(ms));
}

function ArcGauge({ frac, color, value, unit, big }: {
  frac: number; color: string; value: string; unit: string; big?: boolean;
}) {
  const f = Math.max(0, Math.min(1, frac));
  return (
    <div style={{ textAlign: "center", minWidth: 0 }}>
      <svg viewBox="0 0 200 130" style={{ width: "100%", maxWidth: big ? 300 : 230, display: "block", margin: "0 auto" }} aria-hidden="true">
        <path d="M25 115 A82 82 0 0 1 175 115" fill="none" stroke="#232a3d" strokeWidth="13" strokeLinecap="round" />
        <path d="M25 115 A82 82 0 0 1 175 115" fill="none" stroke={color} strokeWidth="13"
          strokeLinecap="round" strokeDasharray="258" strokeDashoffset={258 * (1 - f)}
          style={{ transition: "stroke-dashoffset .35s" }} />
      </svg>
      <div style={{ fontFamily: MONO, fontWeight: 700, fontSize: big ? 34 : 24, lineHeight: 1, marginTop: big ? -44 : -34 }}>{value}</div>
      <div style={{ color: "#8b93a5", fontSize: 11, fontWeight: 700, letterSpacing: ".14em", textTransform: "uppercase", marginTop: 4 }}>{unit}</div>
    </div>
  );
}

function Shell({ tab, children }: { tab: "mobility" | "eletrico"; children: React.ReactNode }) {
  return (
    <div style={{ fontFamily: FONT, maxWidth: 1180, margin: "0 auto", padding: "96px 16px 56px", color: "#eef1f7" }}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "center", justifyContent: "space-between", marginBottom: 14 }}>
        <div>
          <h1 style={{ margin: 0, fontSize: 30, fontWeight: 800, letterSpacing: "-.02em" }}>
            <Car size={28} style={{ verticalAlign: -4, color: "#a78bfa" }} /> Duzzy Mobility
          </h1>
          <p style={{ margin: "4px 0 0", color: "#9aa3b5", fontSize: 14 }}>
            Particular contabilizado: corridas entram, combustível sai — dia, semana e mês.
          </p>
        </div>
        <nav style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <Link href="/duzzy-mobility" style={pill(tab === "mobility" ? "#6d28d9" : "#151923", "#fff")}>
            <Gauge size={14} /> Dashboard
          </Link>
          <Link href="/duzzy-mobility/eletrico" style={pill(tab === "eletrico" ? "#6d28d9" : "#151923", "#fff")}>
            <Zap size={14} /> Sistema elétrico do carro
          </Link>
        </nav>
      </div>
      {children}
    </div>
  );
}

export default function DuzzyMobility() {
  const { toast } = useToast();
  const [period, setPeriod] = useState<Period>("day");
  const [editing, setEditing] = useState<Entry | null>(null);
  const [form, setForm] = useState({
    type: "corrida", amount: "15", clientName: "", origin: "", destination: "",
    liters: "", note: "",
  });

  const overview = useQuery<{ day: Summary; week: Summary; month: Summary }>({
    queryKey: ["/api/mobility/overview"],
    queryFn: async () => (await apiRequest("GET", "/api/mobility/overview")).json(),
  });
  const entries = useQuery<Entry[]>({
    queryKey: ["/api/mobility/entries", period],
    queryFn: async () =>
      (await apiRequest("GET", `/api/mobility/entries?period=${period}&limit=300`)).json(),
  });

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ["/api/mobility/overview"] });
    queryClient.invalidateQueries({ queryKey: ["/api/mobility/entries"] });
  };
  const save = useMutation({
    mutationFn: async () => {
      const cents = parseMoneyToCents(form.amount);
      if (cents === null) throw new Error("Valor inválido. Ex.: 15 ou 15,50.");
      const isRide = form.type === "corrida";
      const payload: any = {
        kind: isRide ? "income" : "expense",
        category: form.type,
        amountCents: cents,
        clientName: form.clientName || null,
        origin: form.origin || null,
        destination: form.destination || null,
        liters: form.liters ? Number(form.liters.replace(",", ".")) : null,
        note: form.note || null,
        source: "manual",
        idempotencyKey: editing ? undefined : `manual-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
      };
      if (editing) return (await apiRequest("PATCH", `/api/mobility/entries/${editing.id}`, payload)).json();
      return (await apiRequest("POST", "/api/mobility/entries", payload)).json();
    },
    onSuccess: () => {
      toast({ title: editing ? "Lançamento atualizado" : "Lançamento registrado no Duzzy Mobility" });
      setEditing(null);
      setForm((f) => ({ ...f, clientName: "", origin: "", destination: "", liters: "", note: "" }));
      invalidate();
    },
    onError: (e: any) => toast({ title: "Não salvou", description: e.message, variant: "destructive" }),
  });
  const cancel = useMutation({
    mutationFn: async (id: number) => (await apiRequest("DELETE", `/api/mobility/entries/${id}`)).json(),
    onSuccess: () => { toast({ title: "Lançamento cancelado (saiu das contas)" }); invalidate(); },
    onError: (e: any) => toast({ title: "Não cancelou", description: e.message, variant: "destructive" }),
  });

  const summary = overview.data?.[period];
  const chartData = useMemo(() => (summary?.series || []).map((b) => ({
    label: b.label,
    Entradas: b.incomeCents / 100,
    Saídas: b.expenseCents / 100,
    Saldo: b.balanceCents / 100,
  })), [summary]);
  const pieData = useMemo(() => {
    if (!summary) return [];
    return [
      { name: "Combustível", value: summary.fuelCents / 100, color: "#f59e0b" },
      { name: "Manutenção", value: summary.maintenanceCents / 100, color: "#60a5fa" },
      { name: "Outras saídas", value: summary.otherExpenseCents / 100, color: "#a78bfa" },
    ].filter((d) => d.value > 0);
  }, [summary]);

  const startEdit = (e: Entry) => {
    setEditing(e);
    setForm({
      type: e.category, amount: (e.amountCents / 100).toFixed(2).replace(".", ","),
      clientName: e.clientName || "", origin: e.origin || "",
      destination: e.destination || "", liters: e.liters ? String(e.liters) : "",
      note: e.note || "",
    });
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  if (overview.isError) {
    return (
      <Shell tab="mobility">
        <div style={card}>
          <h2 style={{ marginTop: 0 }}>Duzzy Mobility é exclusivo do dono</h2>
          <p style={{ color: "#9aa3b5", lineHeight: 1.6 }}>
            {(overview.error as Error)?.message || "Sem acesso."} Entre com a conta owner da
            empresa para ver corridas, combustível e o sistema elétrico do carro.
          </p>
        </div>
      </Shell>
    );
  }

  return (
    <Shell tab="mobility">
      {/* Integração honesta: chat/manual/agenda, sem sync inventado */}
      <div style={{ ...card, borderRadius: 20, marginBottom: 16, display: "grid", gap: 10 }}>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <span style={pill("#151923", "#c4b5fd")}><MessageSquare size={14} /> IA do Muse: fala no chat, entra aqui</span>
          <span style={pill("#151923", "#c4b5fd")}><CalendarDays size={14} /> Google Agenda: compromisso lá, valor aqui</span>
          <span style={pill("#151923", "#c4b5fd")}><Plus size={14} /> Manual: formulário abaixo</span>
        </div>
        <p style={{ margin: 0, color: "#9aa3b5", fontSize: 14, lineHeight: 1.6 }}>
          Como funciona: corrida agendada continua no <b style={{ color: "#eef1f7" }}>Google Agenda</b> e o
          valor que você confirmar no chat com a Muse é lançado aqui (origem “chat” ou “Google Agenda”,
          sem duplicar). Combustível você fala no chat ou lança manual. Não existe sincronização
          automática com o Google neste módulo — nenhum valor é inventado: só entra o que você
          confirmar ou digitar. Regra bairro a bairro: <b style={{ color: "#eef1f7" }}>R$ 15</b>, exceções confirmadas com você.
        </p>
      </div>

      {/* Cards dia/semana/mês */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(240px,1fr))", gap: 14, marginBottom: 16 }}>
        {(["day", "week", "month"] as Period[]).map((p) => {
          const s = overview.data?.[p];
          const active = period === p;
          return (
            <button key={p} onClick={() => setPeriod(p)} style={{
              ...card, textAlign: "left", cursor: "pointer", fontFamily: FONT,
              borderColor: active ? "#7c3aed" : "#232a3d",
              boxShadow: active ? "0 14px 36px rgba(124,58,237,.28)" : undefined,
            }}>
              <div style={{ color: "#8b93a5", fontSize: 11, fontWeight: 800, letterSpacing: ".12em", textTransform: "uppercase" }}>
                {PERIOD_LABEL[p]}{s ? ` · ${s.startDate.split("-").reverse().join("/")} a ${s.endDate.split("-").reverse().join("/")}` : ""}
              </div>
              <div style={{ fontFamily: MONO, fontSize: 30, fontWeight: 700, margin: "8px 0 2px", color: (s?.balanceCents ?? 0) >= 0 ? "#4ade80" : "#f87171" }}>
                {s ? formatBrl(s.balanceCents) : "—"}
              </div>
              <div style={{ fontSize: 13, color: "#9aa3b5", lineHeight: 1.7 }}>
                <span style={{ color: "#4ade80" }}><TrendingUp size={13} /> {s ? formatBrl(s.incomeCents) : "—"}</span>
                {"  ·  "}
                <span style={{ color: "#f87171" }}><TrendingDown size={13} /> {s ? formatBrl(s.expenseCents) : "—"}</span>
                <br />
                {s ? `${s.rides} corrida(s) · ticket médio ${formatBrl(s.avgTicketCents)} · combustível ${formatBrl(s.fuelCents)}` : "carregando…"}
              </div>
            </button>
          );
        })}
      </div>

      {/* Cluster: saldo do período em gauge + gráficos arredondados */}
      <section style={{
        background: "radial-gradient(120% 160% at 50% -20%,#1d2436 0%,#0b0d12 58%)",
        border: "1px solid #232a3d", borderRadius: 26, padding: "22px 20px 18px",
        boxShadow: "0 22px 50px rgba(0,0,0,.35)", marginBottom: 16,
      }}>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(260px,1fr))", gap: 18, alignItems: "center" }}>
          <ArcGauge big
            frac={summary && summary.incomeCents + summary.expenseCents > 0
              ? summary.incomeCents / (summary.incomeCents + summary.expenseCents) : 0}
            color="#a78bfa"
            value={summary ? formatBrl(summary.balanceCents) : "—"}
            unit={`Saldo · ${PERIOD_LABEL[period]}`} />
          <div style={{ minHeight: 230 }}>
            <ResponsiveContainer width="100%" height={230}>
              <BarChart data={chartData} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
                <CartesianGrid stroke="#232a3d" strokeDasharray="3 3" />
                <XAxis dataKey="label" tick={{ fill: "#8b93a5", fontSize: 11 }} interval="preserveStartEnd" />
                <YAxis tick={{ fill: "#8b93a5", fontSize: 11 }} tickFormatter={(v: number) => `R$ ${v}`} width={64} />
                <Tooltip
                  contentStyle={{ background: "#151923", border: "1px solid #232a3d", borderRadius: 14, color: "#eef1f7" }}
                  formatter={(v: any) => [`R$ ${Number(v).toFixed(2).replace(".", ",")}`]} />
                <Bar dataKey="Entradas" fill="#4ade80" radius={[8, 8, 0, 0]} />
                <Bar dataKey="Saídas" fill="#f87171" radius={[8, 8, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
          <div style={{ minHeight: 230, textAlign: "center" }}>
            {pieData.length ? (
              <ResponsiveContainer width="100%" height={200}>
                <PieChart>
                  <Pie data={pieData} dataKey="value" nameKey="name" innerRadius={52} outerRadius={82}
                    cornerRadius={10} paddingAngle={3} stroke="#0b0d12" strokeWidth={2}>
                    {pieData.map((d) => <Cell key={d.name} fill={d.color} />)}
                  </Pie>
                  <Tooltip contentStyle={{ background: "#151923", border: "1px solid #232a3d", borderRadius: 14, color: "#eef1f7" }}
                    formatter={(v: any, name: any) => [`R$ ${Number(v).toFixed(2).replace(".", ",")}`, name]} />
                </PieChart>
              </ResponsiveContainer>
            ) : (
              <p style={{ color: "#8b93a5", fontSize: 14, paddingTop: 70 }}>Sem saídas no período — nada de combustível lançado ainda.</p>
            )}
            <div style={{ display: "flex", gap: 6, justifyContent: "center", flexWrap: "wrap" }}>
              {pieData.map((d) => (
                <span key={d.name} style={pill("#151923", d.color)}>{d.name}: R$ {d.value.toFixed(2).replace(".", ",")}</span>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* Formulário rápido */}
      <section style={{ ...card, marginBottom: 16 }}>
        <h2 style={{ margin: "0 0 4px", fontSize: 17 }}>{editing ? `Editar lançamento #${editing.id}` : "Lançamento rápido"}</h2>
        <p style={{ margin: "0 0 14px", color: "#9aa3b5", fontSize: 13.5 }}>
          Corrida particular (valor, cliente, origem, destino) ou combustível (valor e litros).
        </p>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 14 }}>
          {[
            { id: "corrida", label: "Corrida", icon: <Car size={14} /> },
            { id: "combustivel", label: "Combustível", icon: <Fuel size={14} /> },
            { id: "manutencao", label: "Manutenção", icon: <Wrench size={14} /> },
            { id: "outro", label: "Outra saída", icon: <TrendingDown size={14} /> },
          ].map((t) => (
            <button key={t.id} onClick={() => setForm((f) => ({ ...f, type: t.id }))}
              style={pill(form.type === t.id ? "#6d28d9" : "#0b0d12", "#fff")}>
              {t.icon} {t.label}
            </button>
          ))}
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(170px,1fr))", gap: 12 }}>
          <div><span style={label}>Valor (R$)</span>
            <input style={input} inputMode="decimal" value={form.amount}
              onChange={(e) => setForm((f) => ({ ...f, amount: e.target.value }))} placeholder="15,00" /></div>
          {form.type === "corrida" && (<>
            <div><span style={label}><User size={11} /> Cliente</span>
              <input style={input} value={form.clientName}
                onChange={(e) => setForm((f) => ({ ...f, clientName: e.target.value }))} placeholder="Nome do cliente" /></div>
            <div><span style={label}><MapPin size={11} /> Origem (bairro)</span>
              <input style={input} value={form.origin}
                onChange={(e) => setForm((f) => ({ ...f, origin: e.target.value }))} placeholder="Belvedere" /></div>
            <div><span style={label}><MapPin size={11} /> Destino (bairro)</span>
              <input style={input} value={form.destination}
                onChange={(e) => setForm((f) => ({ ...f, destination: e.target.value }))} placeholder="Dom Pedro" /></div>
          </>)}
          {form.type === "combustivel" && (
            <div><span style={label}>Litros</span>
              <input style={input} inputMode="decimal" value={form.liters}
                onChange={(e) => setForm((f) => ({ ...f, liters: e.target.value }))} placeholder="20,5" /></div>
          )}
          <div><span style={label}>Observação</span>
            <input style={input} value={form.note}
              onChange={(e) => setForm((f) => ({ ...f, note: e.target.value }))} placeholder="Opcional" /></div>
        </div>
        <div style={{ display: "flex", gap: 8, marginTop: 16, flexWrap: "wrap" }}>
          <button disabled={save.isPending} onClick={() => save.mutate()}
            style={{ ...pill("#6d28d9", "#fff"), padding: "12px 20px", fontSize: 14, opacity: save.isPending ? 0.6 : 1 }}>
            <Plus size={16} /> {editing ? "Salvar edição" : "Lançar no Duzzy Mobility"}
          </button>
          {editing && (
            <button onClick={() => setEditing(null)} style={{ ...pill("#0b0d12", "#eef1f7"), padding: "12px 18px" }}>
              Cancelar edição
            </button>
          )}
        </div>
      </section>

      {/* Lista do período */}
      <section style={card}>
        <h2 style={{ margin: "0 0 12px", fontSize: 17 }}>Lançamentos — {PERIOD_LABEL[period]}</h2>
        {entries.isLoading && <p style={{ color: "#9aa3b5" }}>Carregando…</p>}
        {entries.data && entries.data.length === 0 && (
          <p style={{ color: "#9aa3b5", lineHeight: 1.6 }}>
            Nenhum lançamento no período. Fala a corrida ou o combustível no chat com a Muse,
            ou lança manual aqui em cima.
          </p>
        )}
        <div style={{ display: "grid", gap: 10 }}>
          {(entries.data || []).map((e) => (
            <div key={e.id} style={{
              display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap",
              background: "#0b0d12", border: "1px solid #232a3d", borderRadius: 18, padding: "12px 14px",
            }}>
              <span style={pill("#151923", e.kind === "income" ? "#4ade80" : "#f87171")}>
                {e.category === "corrida" ? <Car size={13} /> : e.category === "combustivel" ? <Fuel size={13} /> : <Wrench size={13} />}
                {CATEGORY_LABEL[e.category] || e.category}
              </span>
              <div style={{ flex: 1, minWidth: 180 }}>
                <div style={{ fontWeight: 700, fontSize: 14 }}>
                  {e.clientName || (e.category === "combustivel" ? "Abastecimento" : CATEGORY_LABEL[e.category])}
                  {e.origin || e.destination ? ` · ${e.origin || "?"} → ${e.destination || "?"}` : ""}
                </div>
                <div style={{ color: "#8b93a5", fontSize: 12.5 }}>
                  {fmtWhen(e.occurredAtMs)} · origem: {SOURCE_LABEL[e.source] || e.source}
                  {e.liters ? ` · ${e.liters} L` : ""}{e.note ? ` · ${e.note}` : ""}
                </div>
              </div>
              <div style={{ fontFamily: MONO, fontWeight: 700, color: e.kind === "income" ? "#4ade80" : "#f87171" }}>
                {e.kind === "income" ? "+" : "−"} {formatBrl(e.amountCents)}
              </div>
              <button title="Editar" onClick={() => startEdit(e)} style={pill("#151923", "#eef1f7")}><Pencil size={13} /></button>
              <button title="Cancelar lançamento" disabled={cancel.isPending}
                onClick={() => { if (window.confirm("Cancelar este lançamento? Ele sai das contas do Duzzy Mobility.")) cancel.mutate(e.id); }}
                style={pill("#151923", "#f87171")}><Trash2 size={13} /></button>
            </div>
          ))}
        </div>
      </section>
    </Shell>
  );
}

// ── Sistema elétrico do carro (reaproveita a página/dashboard do carro) ─────
type LightLevel = "crit" | "warn" | "info";
interface PanelLight { id: string; name: string; level: LightLevel; auto?: boolean; desc: string; act: string }
const LIGHTS: PanelLight[] = [
  { id: "oleo", name: "Pressão do óleo", level: "crit", desc: "Óleo do motor sem pressão ou nível muito baixo.", act: "Pare agora e desligue o motor. Rodar assim funde o motor em minutos. Confira o nível na vareta antes de religar." },
  { id: "temp", name: "Temperatura do motor", level: "crit", auto: true, desc: "Motor superaquecendo (acima de 105 °C).", act: "Pare em local seguro, desligue e espere esfriar. Não abra a tampa do radiador quente." },
  { id: "freio", name: "Freio / freio de mão", level: "crit", desc: "Freio de mão puxado, fluido baixo ou falha no sistema.", act: "Solte o freio de mão por completo. Se continuar acesa, confira o fluido e não rode." },
  { id: "bateria", name: "Bateria / alternador", level: "crit", auto: true, desc: "Sistema de carga falhando: rodando só na bateria.", act: "Desligue o que der (ar, som, farol alto) e vá direto a uma autoelétrica." },
  { id: "motor", name: "Injeção / motor (check engine)", level: "warn", desc: "O computador do carro registrou falha no motor/injeção.", act: "Piscando: reduza e procure oficina já. Fixa: leia os códigos no OBD2 o quanto antes." },
  { id: "combustivel", name: "Combustível na reserva", level: "warn", auto: true, desc: "Tanque abaixo de 15% — entrou na reserva.", act: "Abasteça no próximo posto. Rodar na reserva força a bomba de combustível." },
  { id: "pneu", name: "Pressão dos pneus (TPMS)", level: "warn", desc: "Um ou mais pneus com pressão baixa.", act: "Calibre os quatro pneus (e o estepe) na pressão da etiqueta da porta." },
  { id: "abs", name: "Freios ABS", level: "warn", desc: "Antibloqueio desligado/com falha. Freio comum continua.", act: "Mais distância do carro da frente e diagnóstico — em frenagem forte a roda pode travar." },
  { id: "airbag", name: "Airbag", level: "warn", desc: "Falha nos airbags ou pré-tensionadores do cinto.", act: "Em batida o airbag pode não abrir. Diagnóstico; não mexa nos conectores amarelos." },
  { id: "direcao", name: "Direção elétrica (EPS)", level: "warn", desc: "Assistência da direção reduzida — volante pesado.", act: "Segure firme, reduza e procure oficina. Confira também a tensão da bateria." },
  { id: "esp", name: "Controle de estabilidade", level: "warn", desc: "ESP/ASR atuando (piscando) ou com falha (fixa).", act: "Piscando em curva/molhado é normal: alivie o pé. Fixa pede diagnóstico." },
  { id: "porta", name: "Porta aberta", level: "info", desc: "Alguma porta ou o porta-malas não fechou direito.", act: "Pare, abra e feche firme. Confira se nada ficou preso na borracha." },
  { id: "cinto", name: "Cinto de segurança", level: "info", desc: "Motorista ou passageiro sem cinto.", act: "Afivele o cinto antes de sair." },
  { id: "farol", name: "Farol alto", level: "info", desc: "Farol alto ligado.", act: "Baixe o farol ao cruzar com outro carro." },
  { id: "chave", name: "Chave / imobilizador", level: "info", desc: "Chave não reconhecida ou bateria da chave fraca.", act: "Aproxime a chave do botão de partida e troque a pilha da chave." },
];
const ELEC: { id: string; name: string; desc: string; derived?: string }[] = [
  { id: "bateria", name: "Bateria", desc: "Guarda a energia para a partida e os acessórios.", derived: "volt" },
  { id: "alternador", name: "Alternador", desc: "Carrega a bateria com o motor ligado (13,8–14,4 V).", derived: "alt" },
  { id: "partida", name: "Motor de partida", desc: "Gira o motor na hora de ligar a chave." },
  { id: "fusiveis", name: "Fusíveis e relés", desc: "Protegem cada circuito contra curto e sobrecarga." },
  { id: "farois", name: "Faróis e lanternas", desc: "Iluminação externa e luzes de posição." },
  { id: "ventoinha", name: "Ventoinha do radiador", desc: "Resfria o motor no trânsito parado." },
  { id: "ar", name: "Ar-condicionado", desc: "Compressor, ventilador interno e comandos." },
  { id: "vidros", name: "Vidros e travas elétricas", desc: "Motores dos vidros, travas e retrovisores." },
  { id: "multimidia", name: "Multimídia e USB do cinzeiro", desc: "Som, tomadas 12 V e o USB que só carrega (5 V)." },
  { id: "alarme", name: "Alarme e imobilizador", desc: "Trava eletrônica que reconhece a sua chave." },
];
type ElecState = "ok" | "warn" | "crit";
const ELEC_LABEL: Record<ElecState, string> = { ok: "OK", warn: "Atenção", crit: "Falha" };
const LEVEL_COLOR: Record<LightLevel, string> = { crit: "#f87171", warn: "#fbbf24", info: "#60a5fa" };

export function DuzzyMobilityEletrico() {
  const { toast } = useToast();
  const [engine, setEngine] = useState(false);
  const [speed, setSpeed] = useState(0);
  const [fuel, setFuel] = useState(62);
  const [volt, setVolt] = useState(12.4);
  const [temp, setTemp] = useState(24);
  const [on, setOn] = useState<Record<string, boolean>>({});
  const [elec, setElec] = useState<Record<string, ElecState>>({});
  const [filter, setFilter] = useState<"all" | "on" | "crit">("all");
  const [bulb, setBulb] = useState(false);
  const [obdStatus, setObdStatus] = useState<string>(
    "Adaptador ainda não comprado: Vgate iCar Pro BLE (R$ 102,60 na Shopee, entrega prevista 27/12–11/01). Até lá, simulação rotulada abaixo.");
  const [obdName, setObdName] = useState<string | null>(null);
  const [dtcs, setDtcs] = useState<string[]>([]);
  const [live, setLive] = useState(false);
  const clientRef = useRef<Obd2BleClient | null>(null);
  const liveTimer = useRef<number | null>(null);

  const snapshots = useQuery<any[]>({
    queryKey: ["/api/mobility/vehicle-snapshots"],
    queryFn: async () => (await apiRequest("GET", "/api/mobility/vehicle-snapshots?limit=10")).json(),
  });

  const rpm = engine ? 0.8 + (speed / 180) * 4.6 : 0;
  const charging = engine && volt >= 13.0;
  const autoOn = (id: string) =>
    bulb ||
    (id === "combustivel" && fuel < 15) ||
    (id === "temp" && temp > 105) ||
    (id === "bateria" && (engine ? volt < 13.0 : volt < 11.8)) ||
    (id === "motor" && dtcs.length > 0);
  const isOn = (l: PanelLight) => bulb || (l.auto || l.id === "motor" && dtcs.length > 0 ? autoOn(l.id) : Boolean(on[l.id]));
  const critOn = LIGHTS.filter((l) => isOn(l) && l.level === "crit");
  const warnOn = LIGHTS.filter((l) => isOn(l) && l.level === "warn");
  const elecState = (item: (typeof ELEC)[number]): ElecState => {
    if (item.derived === "volt") return volt < 11.8 ? "crit" : volt < 12.2 ? "warn" : "ok";
    if (item.derived === "alt") return !engine ? "ok" : charging ? "ok" : "crit";
    return elec[item.id] || "ok";
  };

  // Simulação local rotulada (não é leitura do carro, não chama o servidor).
  useEffect(() => {
    if (!engine) return;
    const t = window.setInterval(() => {
      setTemp((v) => Math.min(90, v + 2));
      setFuel((v) => Math.max(0, v - 0.02));
    }, 700);
    return () => window.clearInterval(t);
  }, [engine]);
  useEffect(() => () => {
    if (liveTimer.current) window.clearInterval(liveTimer.current);
    clientRef.current?.disconnect();
  }, []);

  const toggleEngine = () => {
    if (!engine) {
      setEngine(true);
      if (volt < 13.8) setVolt(14.1);
    } else {
      setEngine(false);
      setSpeed(0);
      if (volt > 13) setVolt(12.6);
    }
  };

  const applyReading = (r: any) => {
    if (typeof r.rpm === "number") { setEngine(r.rpm > 0); }
    if (typeof r.speedKmh === "number") setSpeed(r.speedKmh);
    if (typeof r.fuelPct === "number") setFuel(r.fuelPct);
    if (typeof r.voltageV === "number") setVolt(Math.round(r.voltageV * 10) / 10);
    if (typeof r.coolantC === "number") setTemp(r.coolantC);
    if (Array.isArray(r.dtcs)) setDtcs(r.dtcs);
  };
  const readOnce = async () => {
    const client = clientRef.current;
    if (!client?.connected) return;
    try {
      const r = await client.readAll();
      applyReading(r);
      setObdStatus(`Leitura OBD2 real de ${client.deviceName}: RPM/velocidade/temp./tensão/combustível${r.dtcs.length ? ` · DTCs: ${r.dtcs.join(", ")}` : " · sem DTC do motor"}.`);
    } catch (e: any) {
      setObdStatus(`Falha na leitura OBD2: ${e.message}`);
    }
  };
  const connectObd = async () => {
    try {
      const client = new Obd2BleClient();
      clientRef.current = client;
      const name = await client.connect();
      setObdName(name);
      setObdStatus(`Conectado ao adaptador ${name}. Lendo o carro…`);
      await readOnce();
    } catch (e: any) {
      setObdName(null);
      setObdStatus(`Não conectou: ${e.message} Limites: Web Bluetooth só no Chrome/Edge (Android/desktop); iOS/Safari não expõe; adaptador Bluetooth clássico (SPP) não aparece — precisa ser BLE, como o Vgate iCar Pro BLE.`);
    }
  };
  const toggleLive = () => {
    if (live) {
      if (liveTimer.current) window.clearInterval(liveTimer.current);
      liveTimer.current = null;
      setLive(false);
      return;
    }
    setLive(true);
    void readOnce();
    // Leitura ao vivo fica no aparelho (BLE local); nada vai ao servidor sozinho.
    liveTimer.current = window.setInterval(() => void readOnce(), 2500);
  };

  const saveSnapshot = useMutation({
    mutationFn: async () => (await apiRequest("POST", "/api/mobility/vehicle-snapshots", {
      source: obdName ? "obd2" : "simulation",
      rpm: Math.round(rpm * 1000), speedKmh: Math.round(speed),
      fuelPct: Math.round(fuel), voltageV: volt, coolantC: Math.round(temp),
      dtcs,
      lights: Object.fromEntries(LIGHTS.map((l) => [l.id, isOn(l)])),
      electrical: Object.fromEntries(ELEC.map((i) => [i.id, elecState(i)])),
      note: obdName ? `Leitura OBD2 (${obdName}) salva manualmente` : "Simulação salva manualmente (sem adaptador)",
    })).json(),
    onSuccess: () => {
      toast({ title: "Snapshot do carro salvo no Duzzy Mobility" });
      queryClient.invalidateQueries({ queryKey: ["/api/mobility/vehicle-snapshots"] });
    },
    onError: (e: any) => toast({ title: "Não salvou snapshot", description: e.message, variant: "destructive" }),
  });

  const readout = (k: string, v: string, frac: number, tone: string) => (
    <div style={{ background: "#151923", border: "1px solid #232a3d", borderRadius: 14, padding: "11px 13px" }}>
      <div style={{ color: "#8b93a5", fontSize: 11, fontWeight: 700, letterSpacing: ".13em", textTransform: "uppercase" }}>{k}</div>
      <div style={{ fontFamily: MONO, fontWeight: 700, fontSize: 19, marginTop: 3, color: tone }}>{v}</div>
      <div style={{ height: 6, borderRadius: 99, background: "#232a3d", marginTop: 8, overflow: "hidden" }}>
        <div style={{ height: "100%", width: `${Math.max(0, Math.min(100, frac * 100))}%`, borderRadius: 99, background: "linear-gradient(90deg,#7c3aed,#c084fc)", transition: "width .35s" }} />
      </div>
    </div>
  );
  const slider = (labelText: string, value: string, min: number, max: number, step: number,
    val: number, set: (n: number) => void) => (
    <div>
      <span style={{ ...label, display: "flex", justifyContent: "space-between", textTransform: "none", letterSpacing: 0, fontSize: 13, color: "#9aa3b5" }}>
        {labelText} <output style={{ fontFamily: MONO, color: "#eef1f7", fontWeight: 700 }}>{value}</output>
      </span>
      <input type="range" min={min} max={max} step={step} value={val}
        onChange={(e) => set(Number(e.target.value))}
        style={{ width: "100%", accentColor: "#7c3aed", height: 32 }} />
    </div>
  );

  return (
    <Shell tab="eletrico">
      <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center", justifyContent: "space-between", marginBottom: 14 }}>
        <span style={pill("#151923", obdName ? "#4ade80" : "#fbbf24")}>
          <span style={{ width: 11, height: 11, borderRadius: "50%", background: obdName ? "#4ade80" : "#f59e0b", display: "inline-block" }} />
          {obdName ? `OBD2 conectado: ${obdName}` : "Modo demonstração/simulação — nenhum adaptador conectado"}
        </span>
        <span style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <span style={pill("#151923", "#f87171")}>Críticas <b style={{ fontFamily: MONO }}>{critOn.length}</b></span>
          <span style={pill("#151923", "#fbbf24")}>Atenção <b style={{ fontFamily: MONO }}>{warnOn.length}</b></span>
          <span style={pill("#151923", "#9aa3b5")}>Acesas <b style={{ fontFamily: MONO }}>{LIGHTS.filter(isOn).length}/{LIGHTS.length}</b></span>
        </span>
      </div>

      <section style={{
        ...card, borderRadius: 18, marginBottom: 16,
        borderColor: critOn.length ? "#f87171" : warnOn.length ? "#f59e0b" : "#232a3d",
      }} role="status">
        <h2 style={{ margin: "0 0 4px", fontSize: 17 }}>
          {critOn.length ? `Luz crítica acesa: ${critOn.map((l) => l.name).join(" · ")}`
            : warnOn.length ? `Atenção: ${warnOn.map((l) => l.name).join(" · ")}`
            : "Nenhuma luz de alerta acesa"}
        </h2>
        <p style={{ margin: 0, color: "#9aa3b5", fontSize: 14, lineHeight: 1.55 }}>
          {critOn.length || warnOn.length
            ? "Veja a orientação em cada luz abaixo. Luz vermelha com o carro andando (óleo, temperatura, freio, bateria) = pare em local seguro e desligue o motor."
            : "Toque nas luzes abaixo para simular, ou mexa nos controles — combustível, bateria e temperatura acendem sozinhos conforme os valores."}
        </p>
        {dtcs.length > 0 && (
          <p style={{ margin: "8px 0 0", fontFamily: MONO, color: "#fbbf24", fontSize: 14 }}>
            DTCs do motor (OBD2 modo 03): {dtcs.join(", ")}
          </p>
        )}
      </section>

      {/* Cluster de instrumentos */}
      <section style={{
        background: "radial-gradient(120% 160% at 50% -20%,#1d2436 0%,#0b0d12 58%)",
        border: "1px solid #232a3d", borderRadius: 26, padding: "22px 20px 18px",
        boxShadow: "0 22px 50px rgba(0,0,0,.35)", marginBottom: 16,
      }} aria-label="Painel de instrumentos">
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1.25fr 1fr", gap: 8, alignItems: "end" }}>
          <ArcGauge frac={rpm / 7} color="#a78bfa" value={rpm.toFixed(1)} unit="RPM ×1000" />
          <ArcGauge big frac={speed / 180} color="#f5f7fc" value={String(Math.round(speed))} unit="km/h" />
          <ArcGauge frac={fuel / 100} color={fuel < 15 ? "#f87171" : "#f59e0b"} value={`${Math.round(fuel)}%`} unit="Combustível" />
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(150px,1fr))", gap: 10, marginTop: 20 }}>
          {readout("Bateria", `${volt.toFixed(1)} V`, (volt - 9) / 6, volt < 11.8 ? "#f87171" : volt < 12.2 ? "#fbbf24" : "#4ade80")}
          {readout("Alternador", !engine ? "Parado" : charging ? "Carregando" : "Sem carga", charging ? 0.92 : engine ? 0.18 : 0, !engine ? "#eef1f7" : charging ? "#4ade80" : "#f87171")}
          {readout("Temp. do motor", `${Math.round(temp)} °C`, temp / 130, temp > 105 ? "#f87171" : temp > 98 ? "#fbbf24" : "#eef1f7")}
          {readout("Motor", engine ? "Ligado" : "Desligado", engine ? 1 : 0, engine ? "#4ade80" : "#eef1f7")}
        </div>
      </section>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(280px,1fr))", gap: 16, marginBottom: 16 }}>
        <section style={card}>
          <h2 style={{ margin: "0 0 4px", fontSize: 16 }}>Ignição — simulação</h2>
          <p style={{ margin: "0 0 14px", color: "#9aa3b5", fontSize: 13.5, lineHeight: 1.55 }}>
            Liga o motor simulado: marcha lenta, alternador carregando e temperatura subindo.
            É simulação rotulada — leitura de verdade só com o adaptador OBD2 BLE.
          </p>
          <button onClick={toggleEngine} style={{ ...pill("#6d28d9", "#fff"), width: "100%", justifyContent: "center", padding: 13, fontSize: 14 }}>
            {engine ? "Desligar o motor (simulação)" : "Ligar o motor (simulação)"}
          </button>
          <button onClick={() => { setBulb(true); window.setTimeout(() => setBulb(false), 2600); }}
            style={{ ...pill("#0b0d12", "#eef1f7"), width: "100%", justifyContent: "center", padding: 12, marginTop: 9 }}>
            Testar todas as luzes do painel
          </button>
          <button onClick={() => {
            setOn({}); setElec({}); setFuel(62); setTemp(24); setVolt(12.4); setSpeed(0); setDtcs([]);
            if (engine) setEngine(false);
          }} style={{ ...pill("#0b0d12", "#eef1f7"), width: "100%", justifyContent: "center", padding: 12, marginTop: 9 }}>
            Apagar tudo / reiniciar
          </button>
          <button disabled={saveSnapshot.isPending} onClick={() => saveSnapshot.mutate()}
            style={{ ...pill("#151923", "#c4b5fd"), width: "100%", justifyContent: "center", padding: 12, marginTop: 9 }}>
            <Save size={15} /> Salvar snapshot manual ({obdName ? "OBD2" : "simulação"})
          </button>
        </section>
        <section style={card}>
          <h2 style={{ margin: "0 0 4px", fontSize: 16 }}>Controles do veículo simulado</h2>
          <p style={{ margin: "0 0 14px", color: "#9aa3b5", fontSize: 13.5, lineHeight: 1.55 }}>
            Combustível abaixo de 15%, bateria fraca e motor acima de 105 °C acendem alerta na hora.
          </p>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(200px,1fr))", gap: "8px 22px" }}>
            {slider("Velocidade", `${Math.round(speed)} km/h`, 0, 180, 1, speed, (n) => { setSpeed(n); if (n > 0 && !engine) setEngine(true); })}
            {slider("Combustível", `${Math.round(fuel)}%`, 0, 100, 1, fuel, setFuel)}
            {slider("Tensão da bateria", `${volt.toFixed(1)} V`, 9, 15, 0.1, volt, setVolt)}
            {slider("Temperatura do motor", `${Math.round(temp)} °C`, 0, 130, 1, temp, setTemp)}
          </div>
        </section>
      </div>

      {/* OBD2 BLE real */}
      <section style={{ ...card, marginBottom: 16 }}>
        <h2 style={{ margin: "0 0 4px", fontSize: 16 }}><Bluetooth size={17} style={{ verticalAlign: -3, color: "#a78bfa" }} /> Conectar no carro de verdade (OBD2 BLE)</h2>
        <p style={{ margin: "0 0 12px", color: "#9aa3b5", fontSize: 14, lineHeight: 1.6 }}>
          Adaptador indicado: <b style={{ color: "#eef1f7" }}>Vgate iCar Pro BLE</b> — ainda a comprar
          (R$ 102,60 na Shopee, entrega prevista 27/12–11/01). Encaixe na porta OBD (embaixo do volante,
          conector de 16 pinos), ligue a ignição e toque em procurar. Lê RPM, velocidade, temperatura,
          tensão, combustível (em muitos carros) e DTCs do motor. Luzes de ABS/airbag/TPMS/direção são
          rede proprietária do fabricante: <b style={{ color: "#eef1f7" }}>não prometemos lê-las</b> pelo OBD2 padrão.
          USB do cinzeiro é só carregador (5 V) — não lê o carro.
          {!webBluetoothAvailable() && " Este navegador não tem Web Bluetooth (iOS/Safari não expõe): use Chrome no Android ou no computador."}
        </p>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {!obdName ? (
            <button onClick={() => void connectObd()} style={{ ...pill("#6d28d9", "#fff"), padding: "12px 18px", fontSize: 14 }}>
              <Bluetooth size={15} /> Procurar adaptador Bluetooth (BLE)
            </button>
          ) : (<>
            <button onClick={() => void readOnce()} style={{ ...pill("#6d28d9", "#fff"), padding: "12px 18px" }}>
              <RefreshCw size={15} /> Ler agora
            </button>
            <button onClick={toggleLive} style={{ ...pill(live ? "#6d28d9" : "#0b0d12", "#fff"), padding: "12px 18px" }}>
              {live ? "Parar leitura contínua" : "Leitura contínua (no aparelho)"}
            </button>
            <button onClick={() => {
              if (liveTimer.current) window.clearInterval(liveTimer.current);
              setLive(false); clientRef.current?.disconnect(); setObdName(null);
              setObdStatus("Adaptador desconectado. Simulação disponível abaixo.");
            }} style={{ ...pill("#0b0d12", "#f87171"), padding: "12px 18px" }}>
              Desconectar
            </button>
          </>)}
        </div>
        <p style={{ margin: "12px 0 0", color: "#9aa3b5", fontSize: 13.5, lineHeight: 1.6 }} aria-live="polite">{obdStatus}</p>
        {(snapshots.data || []).length > 0 && (
          <div style={{ marginTop: 14, display: "grid", gap: 8 }}>
            <div style={{ ...label, margin: 0 }}><Battery size={11} /> Snapshots salvos (manual)</div>
            {(snapshots.data || []).slice(0, 5).map((s: any) => (
              <div key={s.id} style={{ fontSize: 13, color: "#9aa3b5", fontFamily: MONO }}>
                {fmtWhen(s.capturedAtMs)} · {s.source} · {s.voltageV ?? "—"} V · {s.coolantC ?? "—"} °C · combustível {s.fuelPct ?? "—"}%
                {s.dtcs?.length ? ` · DTCs ${s.dtcs.join(",")}` : ""}
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Luzes do painel */}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center", justifyContent: "space-between", margin: "26px 2px 12px" }}>
        <div>
          <h2 style={{ margin: 0, fontSize: 20 }}>Luzes do painel</h2>
          <p style={{ margin: "2px 0 0", color: "#9aa3b5", fontSize: 14 }}>
            Toque numa luz para acender/apagar e ver o que fazer. As <b>AUTO</b> seguem os valores acima.
          </p>
        </div>
        <div style={{ display: "flex", gap: 7, flexWrap: "wrap" }}>
          {([["all", "Todas"], ["on", "Acesas"], ["crit", "Críticas"]] as const).map(([f, lbl]) => (
            <button key={f} onClick={() => setFilter(f)}
              style={pill(filter === f ? "#eef1f7" : "#151923", filter === f ? "#0b0d12" : "#9aa3b5")}>{lbl}</button>
          ))}
        </div>
      </div>
      <section style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(240px,1fr))", gap: 12 }} aria-label="Luzes de alerta">
        {LIGHTS.filter((l) => filter === "all" || (filter === "on" && isOn(l)) || (filter === "crit" && l.level === "crit")).map((l) => {
          const lit = isOn(l);
          const color = LEVEL_COLOR[l.level];
          return (
            <button key={l.id} aria-pressed={lit}
              onClick={() => { if (!l.auto) setOn((o) => ({ ...o, [l.id]: !o[l.id] })); }}
              style={{
                textAlign: "left", fontFamily: FONT, cursor: l.auto ? "default" : "pointer",
                background: "rgba(21,25,35,.92)", border: `1px solid ${lit ? color : "#232a3d"}`,
                borderRadius: 18, padding: 15, color: "#eef1f7", display: "flex", flexDirection: "column", gap: 8,
              }}>
              <span style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                <span style={{
                  width: 52, height: 52, borderRadius: 14, display: "grid", placeItems: "center",
                  background: lit ? color : "#0b0d12", color: lit ? "#fff" : "#8b93a5",
                  border: "1px solid #232a3d", fontFamily: MONO, fontWeight: 700, fontSize: 13,
                  boxShadow: lit ? `0 8px 22px ${color}66` : undefined,
                }}>{l.id === "abs" ? "ABS" : l.id === "esp" ? "ESP" : "●"}</span>
                {l.auto && <span style={{ ...pill("transparent", "#8b93a5"), borderStyle: "dashed", fontSize: 10 }}>AUTO</span>}
                <span style={pill(lit ? color : "#0b0d12", lit ? "#fff" : "#4ade80")}>
                  {lit ? (l.level === "crit" ? "Crítica — acesa" : l.level === "warn" ? "Atenção — acesa" : "Acesa") : "Apagada"}
                </span>
              </span>
              <span style={{ fontWeight: 700, fontSize: 15 }}>{l.name}</span>
              <span style={{ color: "#9aa3b5", fontSize: 13.5, lineHeight: 1.5 }}>{l.desc}</span>
              {lit && <span style={{ fontSize: 13.5, lineHeight: 1.55, fontWeight: 600 }}>{l.act}</span>}
            </button>
          );
        })}
      </section>

      {/* Elétrico item a item */}
      <div style={{ margin: "26px 2px 12px" }}>
        <h2 style={{ margin: 0, fontSize: 20 }}>Sistema elétrico</h2>
        <p style={{ margin: "2px 0 0", color: "#9aa3b5", fontSize: 14 }}>
          Estado de cada parte. Toque num item para alternar OK → Atenção → Falha (bateria e alternador seguem os valores).
        </p>
      </div>
      <section style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(300px,1fr))", gap: 12 }} aria-label="Sistema elétrico">
        {ELEC.map((item) => {
          const st = elecState(item);
          const color = st === "ok" ? "#4ade80" : st === "warn" ? "#fbbf24" : "#f87171";
          return (
            <button key={item.id}
              onClick={() => {
                if (item.derived) return;
                const order: ElecState[] = ["ok", "warn", "crit"];
                setElec((e) => ({ ...e, [item.id]: order[(order.indexOf(e[item.id] || "ok") + 1) % 3] }));
              }}
              style={{
                display: "flex", gap: 13, alignItems: "center", textAlign: "left", fontFamily: FONT,
                background: "rgba(21,25,35,.92)", border: "1px solid #232a3d", borderRadius: 16,
                padding: "14px 16px", color: "#eef1f7", cursor: item.derived ? "default" : "pointer",
              }}>
              <span style={{ width: 44, height: 44, borderRadius: 12, background: "#0b0d12", border: "1px solid #232a3d", display: "grid", placeItems: "center", color: "#8b93a5", flex: "0 0 auto" }}>
                <Zap size={20} />
              </span>
              <span style={{ flex: 1, minWidth: 0 }}>
                <span style={{ display: "block", fontWeight: 700, fontSize: 15 }}>{item.name}</span>
                <span style={{ display: "block", color: "#9aa3b5", fontSize: 13, lineHeight: 1.45, marginTop: 2 }}>{item.desc}</span>
              </span>
              <span style={pill("#0b0d12", color)}>
                {item.derived === "alt" && !engine ? "Parado" : ELEC_LABEL[st]}
              </span>
            </button>
          );
        })}
      </section>
      <p style={{ color: "#8b93a5", fontSize: 13, lineHeight: 1.6, textAlign: "center", marginTop: 30 }}>
        Este painel ajuda a enxergar o problema — quem confirma o diagnóstico é a leitura dos códigos
        de falha no OBD2 ou o mecânico. Leitura ao vivo fica no aparelho; snapshot só é salvo quando
        você toca em salvar.
      </p>
    </Shell>
  );
}
