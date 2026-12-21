import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useToast } from "@/hooks/use-toast";
import { useUser } from "@/hooks/use-auth";
import { apiRequest } from "@/lib/queryClient";
import { CalendarClock, CreditCard, PiggyBank, Plus, UserRound, Wallet } from "lucide-react";

const brl = (v: any) => new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(Number(v || 0));
const maskCpf = (v: any) => String(v || "").replace(/\D/g, "").slice(0, 11)
  .replace(/(\d{3})(\d)/, "$1.$2").replace(/(\d{3})(\d)/, "$1.$2").replace(/(\d{3})(\d{1,2})$/, "$1-$2");

function Stat({ title, value, Icon }: any) {
  return <Card className="bg-black/40 border-cyan-400/10"><CardContent className="p-4 flex items-center gap-3">
    <div className="w-10 h-10 rounded-xl bg-white/5 border border-white/10 flex items-center justify-center"><Icon className="w-4 h-4 text-cyan-300" /></div>
    <div><div className="text-[9px] uppercase tracking-[.2em] text-white/40 font-black">{title}</div>
    <div className="text-xl font-black text-white">{value}</div></div>
  </CardContent></Card>;
}

const PERSONAL_FIELDS: [string, string][] = [
  ["fullName", "Nome completo *"], ["cpf", "CPF *"], ["address", "Endereço *"], ["addressNumber", "Número"],
  ["complement", "Complemento"], ["neighborhood", "Bairro"], ["city", "Cidade"], ["state", "UF"],
  ["zipCode", "CEP"], ["phone", "Telefone"], ["email", "E-mail"],
];

function ProfileForm({ employee, master, onSaved }: any) {
  const { toast } = useToast();
  const [form, setForm] = useState<any>({});
  useEffect(() => {
    setForm({
      fullName: employee.fullName || "", cpf: employee.cpf || "", address: employee.address || "",
      addressNumber: employee.addressNumber || "", complement: employee.complement || "",
      neighborhood: employee.neighborhood || "", city: employee.city || "", state: employee.state || "",
      zipCode: employee.zipCode || "", phone: employee.phone || "", email: employee.email || "",
      salary: employee.fixedSalary ?? employee.salary ?? "", creditPct: employee.creditPct ?? 30, closingDay: employee.closingDay ?? 25,
      payMode: employee.payMode || "hourly", hourlyRate: employee.hourlyRate || "", dailyRate: employee.dailyRate || "",
      toleranceMinutes: employee.toleranceMinutes ?? 15, expectedStart: employee.expectedStart || "", expectedEnd: employee.expectedEnd || "",
    });
  }, [employee.id]);
  const save = useMutation({
    mutationFn: async () => {
      const body: any = { ...form };
      if (!master) { for (const k of ["salary","creditPct","closingDay","payMode","hourlyRate","dailyRate","toleranceMinutes","expectedStart","expectedEnd"]) delete body[k]; }
      else { body.salary = Number(String(form.salary).replace(",", ".")) || 0; body.creditPct = Number(form.creditPct); body.closingDay = Number(form.closingDay);
        body.hourlyRate = Number(String(form.hourlyRate).replace(",", ".")) || 0;
        body.dailyRate = Number(String(form.dailyRate).replace(",", ".")) || 0;
        body.toleranceMinutes = Number(form.toleranceMinutes); }
      const r = await apiRequest("PUT", master ? `/api/employees/${employee.id}` : "/api/employees/me", body);
      return r.json();
    },
    onSuccess: () => { toast({ title: "Dados salvos" }); onSaved(); },
    onError: (e: Error) => {
      let m = e.message;
      try { m = JSON.parse(m.replace(/^\d+:\s*/, "")).message || m; } catch {}
      toast({ title: "Não foi possível salvar", description: m, variant: "destructive" });
    },
  });
  return <Card className="bg-white/[.03] border-white/10">
    <CardHeader><CardTitle className="text-sm text-white flex items-center gap-2"><UserRound className="w-4 h-4 text-cyan-300" />Meus dados</CardTitle></CardHeader>
    <CardContent>
      <div className="grid md:grid-cols-2 gap-3">
        {PERSONAL_FIELDS.map(([k, l]) => <div key={k}>
          <Label className="text-white/60 text-xs">{l}</Label>
          <Input value={form[k] || ""} inputMode={k === "cpf" ? "numeric" : undefined}
            placeholder={k === "cpf" ? "000.000.000-00" : undefined}
            onChange={(e) => setForm({ ...form, [k]: k === "cpf" ? maskCpf(e.target.value) : e.target.value })}
            className="bg-white/5 border-white/10 text-white" />
        </div>)}
        {master && <>
          <div><Label className="text-white/60 text-xs">Salário mensal (R$)</Label>
            <Input value={form.salary} inputMode="decimal" onChange={(e) => setForm({ ...form, salary: e.target.value })} className="bg-white/5 border-white/10 text-white" /></div>
          <div><Label className="text-white/60 text-xs">Crédito mensal (% do salário)</Label>
            <Input value={form.creditPct} inputMode="decimal" onChange={(e) => setForm({ ...form, creditPct: e.target.value })} className="bg-white/5 border-white/10 text-white" /></div>
          <div><Label className="text-white/60 text-xs">Forma de pagamento (freelancer)</Label>
            <select value={form.payMode} onChange={(e) => setForm({ ...form, payMode: e.target.value })}
              className="w-full h-10 rounded-md bg-white/5 border border-white/10 text-white px-2">
              <option value="hourly">Por hora trabalhada (ponto)</option>
              <option value="daily">Por dia trabalhado (ponto)</option>
              <option value="monthly">Salário mensal fixo</option>
            </select></div>
          <div><Label className="text-white/60 text-xs">Valor da hora (R$)</Label>
            <Input value={form.hourlyRate} inputMode="decimal" onChange={(e) => setForm({ ...form, hourlyRate: e.target.value })} className="bg-white/5 border-white/10 text-white" /></div>
          <div><Label className="text-white/60 text-xs">Valor da diária (R$)</Label>
            <Input value={form.dailyRate} inputMode="decimal" onChange={(e) => setForm({ ...form, dailyRate: e.target.value })} className="bg-white/5 border-white/10 text-white" /></div>
          <div><Label className="text-white/60 text-xs">Tolerância do ponto (minutos)</Label>
            <Input value={form.toleranceMinutes} inputMode="numeric" onChange={(e) => setForm({ ...form, toleranceMinutes: e.target.value })} className="bg-white/5 border-white/10 text-white" /></div>
          <div><Label className="text-white/60 text-xs">Horário combinado — entrada</Label>
            <Input value={form.expectedStart} type="time" onChange={(e) => setForm({ ...form, expectedStart: e.target.value })} className="bg-white/5 border-white/10 text-white" /></div>
          <div><Label className="text-white/60 text-xs">Horário combinado — saída</Label>
            <Input value={form.expectedEnd} type="time" onChange={(e) => setForm({ ...form, expectedEnd: e.target.value })} className="bg-white/5 border-white/10 text-white" /></div>
          <div><Label className="text-white/60 text-xs">Dia de fechamento (desconto no salário)</Label>
            <Input value={form.closingDay} inputMode="numeric" onChange={(e) => setForm({ ...form, closingDay: e.target.value })} className="bg-white/5 border-white/10 text-white" /></div>
        </>}
      </div>
      <Button disabled={save.isPending} onClick={() => save.mutate()} className="mt-4 bg-cyan-400 text-black font-black">
        {save.isPending ? "Salvando..." : "Salvar dados"}
      </Button>
    </CardContent>
  </Card>;
}

function EmployeeDashboard({ employee, master, onChanged }: any) {
  const { toast } = useToast();
  const [purchase, setPurchase] = useState<any>({});
  const err = (e: Error) => {
    let m = e.message;
    try { m = JSON.parse(m.replace(/^\d+:\s*/, "")).message || m; } catch {}
    toast({ title: "Não foi possível concluir", description: m, variant: "destructive" });
  };
  const buy = useMutation({
    mutationFn: async () => {
      const r = await apiRequest("POST", "/api/employees/me/purchases",
        { description: purchase.description, amount: Number(String(purchase.amount || "").replace(",", ".")) || 0 });
      return r.json();
    },
    onSuccess: () => { toast({ title: "Compra lançada no seu crédito" }); setPurchase({}); onChanged(); },
    onError: err,
  });
  const settle = useMutation({
    mutationFn: async () => {
      const r = await apiRequest("POST", `/api/employees/${employee.id}/settle`, { competence: employee.competence });
      return r.json();
    },
    onSuccess: (d: any) => { toast({ title: `Folha fechada: ${brl(d.total)} descontado do salário` }); onChanged(); },
    onError: err,
  });
  const statusBadge = (s: string) => s === "open"
    ? <Badge className="text-amber-300 border-amber-400/30 bg-amber-500/10">A descontar</Badge>
    : s === "settled"
      ? <Badge className="text-emerald-300 border-emerald-400/30 bg-emerald-500/10">Descontado</Badge>
      : <Badge className="text-white/50 border-white/20 bg-white/5">Cancelado</Badge>;
  return <div className="space-y-4">
    {!employee.profileComplete && <div className="rounded-xl border border-amber-400/30 bg-amber-500/10 p-4 text-sm text-amber-200">
      Complete nome completo, CPF e endereço para usar o crédito mensal. No caixa, a compra é lançada pelo seu CPF.
    </div>}
    <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
      <Stat title={employee.payMode === "monthly" ? "Salário" : "Salário apurado (ponto)"} value={brl(employee.salary)} Icon={Wallet} />
      <Stat title="Horas / dias no mês" value={`${employee.timeClock?.totalHours ?? 0}h • ${employee.timeClock?.daysWorked ?? 0}d`} Icon={CalendarClock} />
      <Stat title={`Crédito mensal (${employee.creditPct}%)`} value={brl(employee.creditLimit)} Icon={CreditCard} />
      <Stat title="Em aberto" value={brl(employee.openDebt)} Icon={PiggyBank} />
      <Stat title="Disponível" value={brl(employee.available)} Icon={CreditCard} />
      <Stat title={`Desconto ${employee.competence}`} value={brl(employee.competenceTotal)} Icon={CalendarClock} />
      <Stat title="Salário após desconto" value={brl(employee.salaryAfterDeductions)} Icon={Wallet} />
    </div>
    <div className="grid lg:grid-cols-2 gap-4">
      <ProfileForm employee={employee} master={master} onSaved={onChanged} />
      <div className="space-y-4">
        {!master && <Card className="bg-white/[.03] border-white/10">
          <CardHeader><CardTitle className="text-sm text-white">Lançar compra no meu crédito</CardTitle></CardHeader>
          <CardContent className="space-y-2">
            <Input placeholder="Descrição" value={purchase.description || ""} onChange={(e) => setPurchase({ ...purchase, description: e.target.value })} className="bg-black/30 border-white/10 text-white" />
            <Input placeholder="Valor R$" inputMode="decimal" value={purchase.amount || ""} onChange={(e) => setPurchase({ ...purchase, amount: e.target.value })} className="bg-black/30 border-white/10 text-white" />
            <Button disabled={buy.isPending} onClick={() => buy.mutate()} className="w-full bg-cyan-400 text-black font-black">Lançar no crédito</Button>
            <p className="text-xs text-white/40">Desconta do salário no fechamento (dia {employee.closingDay}). Compras no caixa pelo CPF entram aqui automaticamente.</p>
          </CardContent>
        </Card>}
        {master && <Card className="bg-white/[.03] border-white/10">
          <CardHeader><CardTitle className="text-sm text-white">Fechamento de folha</CardTitle></CardHeader>
          <CardContent className="space-y-2">
            <p className="text-sm text-white/60">Competência {employee.competence}: <b className="text-white">{brl(employee.competenceTotal)}</b> a descontar do salário de {brl(employee.salary)}.</p>
            <Button disabled={settle.isPending || !employee.competenceTotal} onClick={() => settle.mutate()} className="w-full bg-cyan-400 text-black font-black">
              Fechar folha e descontar
            </Button>
          </CardContent>
        </Card>}
        <Card className="bg-white/[.03] border-white/10">
          <CardHeader><CardTitle className="text-sm text-white">Compras e descontos</CardTitle></CardHeader>
          <CardContent className="space-y-2">
            {(employee.deductions || []).length === 0 && <p className="text-sm text-white/40">Nenhuma compra no crédito ainda.</p>}
            {(employee.deductions || []).map((d: any) => <div key={d.id} className="p-3 rounded-lg border border-white/5 bg-black/20 flex flex-wrap items-center gap-3">
              <div className="flex-1 min-w-[180px]">
                <b className="text-white text-sm">{d.description}</b>
                <div className="text-xs text-white/40">{new Date(d.created_at).toLocaleDateString("pt-BR")} • competência {d.competence} • {d.source === "caixa" ? "caixa (CPF)" : d.source === "funcionario" ? "lançado pelo funcionário" : "crédito interno"}</div>
              </div>
              <b className="text-white">{brl(d.amount)}</b>
              {statusBadge(d.status)}
            </div>)}
          </CardContent>
        </Card>
      </div>
    </div>
  </div>;
}

export default function Funcionarios() {
  const { data: user } = useUser();
  const qc = useQueryClient();
  const { toast } = useToast();
  const isMaster = String((user as any)?.role || "").toLowerCase() === "owner" ||
    String((user as any)?.username || "").toLowerCase() === "skelletu";
  const [selected, setSelected] = useState<number | null>(null);
  const me = useQuery<any>({
    queryKey: ["employees-me"], enabled: !!user && !isMaster,
    queryFn: async () => { const r = await fetch("/api/employees/me"); if (!r.ok) throw new Error("Falha"); return r.json(); },
  });
  const list = useQuery<any>({
    queryKey: ["employees-list"], enabled: !!user && isMaster,
    queryFn: async () => { const r = await fetch("/api/employees"); if (!r.ok) throw new Error("Falha"); return r.json(); },
  });
  const create = useMutation({
    mutationFn: async () => { const r = await apiRequest("POST", "/api/employees", {}); return r.json(); },
    onSuccess: (d: any) => { qc.invalidateQueries({ queryKey: ["employees-list"] }); setSelected(d.employee.id); },
    onError: () => toast({ title: "Não foi possível criar", variant: "destructive" }),
  });
  const employees: any[] = list.data?.employees || [];
  const current = employees.find((e) => e.id === selected) || employees[0];
  return <div className="min-h-screen px-4 md:px-8 pt-24 pb-24 text-white"><div className="max-w-[1750px] mx-auto">
    <div className="flex flex-wrap items-end justify-between gap-4 mb-6">
      <div>
        <div className="text-[10px] font-black uppercase tracking-[.45em] text-cyan-400/60">Funcionários</div>
        <h1 className="text-4xl md:text-5xl font-black mt-2">{isMaster ? "Funcionários" : "Meu Crédito"}</h1>
        <p className="text-white/40 text-sm mt-2">{isMaster
          ? "Salário, crédito mensal, compras e desconto de cada funcionário."
          : "Seu salário, seu crédito mensal, suas compras e o desconto no fechamento."}</p>
      </div>
      {isMaster && <Button disabled={create.isPending} onClick={() => create.mutate()} className="bg-cyan-400 text-black font-black uppercase tracking-widest">
        <Plus className="w-4 h-4 mr-2" />Novo funcionário</Button>}
    </div>
    {!isMaster && (me.isLoading
      ? <p className="text-white/40">Carregando...</p>
      : me.data?.employee
        ? <EmployeeDashboard employee={me.data.employee} master={false} onChanged={() => qc.invalidateQueries({ queryKey: ["employees-me"] })} />
        : <p className="text-white/40">Conta não vinculada a um funcionário.</p>)}
    {isMaster && (list.isLoading
      ? <p className="text-white/40">Carregando...</p>
      : <>
        <div className="flex flex-wrap gap-2 mb-4">
          {employees.map((e) => <Button key={e.id} size="sm" variant="outline"
            onClick={() => setSelected(e.id)}
            className={current?.id === e.id ? "bg-cyan-400 text-black font-black border-cyan-400" : "border-white/15 text-white"}>
            {e.fullName || e.username || `Funcionário ${e.id}`} • {brl(e.openDebt)} em aberto
          </Button>)}
          {employees.length === 0 && <p className="text-white/40">Nenhum funcionário ainda.</p>}
        </div>
        {current && <EmployeeDashboard employee={current} master onChanged={() => qc.invalidateQueries({ queryKey: ["employees-list"] })} />}
      </>)}
  </div></div>;
}
