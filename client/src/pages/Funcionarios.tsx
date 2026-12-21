import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useToast } from "@/hooks/use-toast";
import { useUser } from "@/hooks/use-auth";
import { apiRequest } from "@/lib/queryClient";
import { b64uToBuf, bufToB64u, sensorAvailable, useCamera } from "./TimeClock";
import { CalendarClock, Camera, Check, CreditCard, Fingerprint, PiggyBank, Plus, ScanFace, UserRound, Wallet, X } from "lucide-react";

// Funcionários + crédito mensal + cadastro EM CADEIA (Victor, 21/12/2026
// 19:09): apertar "Cadastrar funcionário" abre o wizard que solicita em
// ordem dados pessoais → pagamento/valor → foto de referência → PIN →
// digital (sem leitor, etapa pulada com registro) → vínculo e crédito →
// resumo para o master conferir. Rascunho salvo se interromper; quem já
// existe (ex.: Nataly) continua das etapas faltantes, sem duplicar.
// Funcionário acessa o próprio perfil SOMENTE para ver, sem mexer em nada.
const brl = (v: any) => new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(Number(v || 0));
const maskCpf = (v: any) => String(v || "").replace(/\D/g, "").slice(0, 11)
  .replace(/(\d{3})(\d)/, "$1.$2").replace(/(\d{3})(\d)/, "$1.$2").replace(/(\d{3})(\d{1,2})$/, "$1-$2");
const errMsg = (e: Error) => { let m = e.message; try { m = JSON.parse(m.replace(/^\d+:\s*/, "")).message || m; } catch {} return m; };
const num = (v: any) => Number(String(v ?? "").replace(/\./g, "").replace(",", ".")) || 0;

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

function PersonalFields({ form, setForm, readOnly }: any) {
  return <div className="grid md:grid-cols-2 gap-3">
    {PERSONAL_FIELDS.map(([k, l]) => <div key={k}>
      <Label className="text-white/60 text-xs">{l}</Label>
      <Input value={form[k] || ""} disabled={readOnly} inputMode={k === "cpf" ? "numeric" : undefined}
        placeholder={k === "cpf" ? "000.000.000-00" : undefined}
        onChange={(e) => setForm({ ...form, [k]: k === "cpf" ? maskCpf(e.target.value) : e.target.value })}
        className="bg-white/5 border-white/10 text-white disabled:opacity-70" />
    </div>)}
  </div>;
}

function PaymentFields({ form, setForm }: any) {
  const f = (k: string, l: string, props: any = {}) => <div>
    <Label className="text-white/60 text-xs">{l}</Label>
    <Input value={form[k] ?? ""} onChange={(e) => setForm({ ...form, [k]: e.target.value })}
      className="bg-white/5 border-white/10 text-white" {...props} />
  </div>;
  return <div className="grid md:grid-cols-2 gap-3">
    <div><Label className="text-white/60 text-xs">Forma de pagamento (freelancer) *</Label>
      <select value={form.payMode || "hourly"} onChange={(e) => setForm({ ...form, payMode: e.target.value })}
        className="w-full h-10 rounded-md bg-white/5 border border-white/10 text-white px-2">
        <option value="hourly">Por hora trabalhada (ponto)</option>
        <option value="daily">Por dia trabalhado (ponto)</option>
        <option value="monthly">Salário mensal fixo</option>
      </select></div>
    {(form.payMode || "hourly") === "hourly" && f("hourlyRate", "Valor da hora (R$) *", { inputMode: "decimal" })}
    {form.payMode === "daily" && f("dailyRate", "Valor da diária (R$) *", { inputMode: "decimal" })}
    {form.payMode === "monthly" && f("salary", "Salário mensal (R$) *", { inputMode: "decimal" })}
    {f("toleranceMinutes", "Tolerância do ponto (minutos)", { inputMode: "numeric" })}
    {f("expectedStart", "Horário combinado — entrada", { type: "time" })}
    {f("expectedEnd", "Horário combinado — saída", { type: "time" })}
    {f("creditPct", "Crédito mensal (% do salário)", { inputMode: "decimal" })}
    {f("closingDay", "Dia de fechamento (desconto no salário)", { inputMode: "numeric" })}
  </div>;
}
const paymentBody = (form: any) => ({
  payMode: form.payMode || "hourly", hourlyRate: num(form.hourlyRate), dailyRate: num(form.dailyRate),
  salary: num(form.salary), toleranceMinutes: Number(form.toleranceMinutes ?? 15),
  expectedStart: form.expectedStart || "", expectedEnd: form.expectedEnd || "",
  creditPct: Number(form.creditPct ?? 30), closingDay: Number(form.closingDay ?? 25),
});
const paymentValid = (form: any) =>
  (form.payMode || "hourly") === "hourly" ? num(form.hourlyRate) > 0
  : form.payMode === "daily" ? num(form.dailyRate) > 0 : num(form.salary) > 0;

function formFromEmployee(employee: any) {
  const base = {
    fullName: employee?.fullName || "", cpf: employee?.cpf || "", address: employee?.address || "",
    addressNumber: employee?.addressNumber || "", complement: employee?.complement || "",
    neighborhood: employee?.neighborhood || "", city: employee?.city || "", state: employee?.state || "",
    zipCode: employee?.zipCode || "", phone: employee?.phone || "", email: employee?.email || "",
    salary: employee?.fixedSalary || "", creditPct: employee?.creditPct ?? 30, closingDay: employee?.closingDay ?? 25,
    payMode: employee?.payMode || "hourly", hourlyRate: employee?.hourlyRate || "", dailyRate: employee?.dailyRate || "",
    toleranceMinutes: employee?.toleranceMinutes ?? 15, expectedStart: employee?.expectedStart || "", expectedEnd: employee?.expectedEnd || "",
  };
  return { ...base, ...(employee?.onboarding?.draft || {}) };
}

function ProfileForm({ employee, master, onSaved }: any) {
  const { toast } = useToast();
  const [form, setForm] = useState<any>({});
  useEffect(() => { setForm(formFromEmployee(employee)); }, [employee.id]);
  const save = useMutation({
    mutationFn: async () => {
      const r = await apiRequest("PUT", `/api/employees/${employee.id}`, { ...form, ...paymentBody(form) });
      return r.json();
    },
    onSuccess: () => { toast({ title: "Dados salvos" }); onSaved(); },
    onError: (e: Error) => toast({ title: "Não foi possível salvar", description: errMsg(e), variant: "destructive" }),
  });
  return <Card className="bg-white/[.03] border-white/10">
    <CardHeader><CardTitle className="text-sm text-white flex items-center gap-2"><UserRound className="w-4 h-4 text-cyan-300" />
      {master ? "Ficha completa do funcionário" : "Meus dados (somente leitura)"}</CardTitle></CardHeader>
    <CardContent className="space-y-4">
      <PersonalFields form={form} setForm={setForm} readOnly={!master} />
      {master && <PaymentFields form={form} setForm={setForm} />}
      {master
        ? <Button disabled={save.isPending} onClick={() => save.mutate()} className="bg-cyan-400 text-black font-black">
            {save.isPending ? "Salvando..." : "Salvar dados"}</Button>
        : <p className="text-xs text-white/40">Você pode ver suas informações aqui. Para alterar qualquer dado, peça à Conta Mestre.</p>}
    </CardContent>
  </Card>;
}

const STEP_NAMES = ["Dados pessoais", "Pagamento e valor", "Foto de referência", "PIN", "Digital", "Vínculo e crédito", "Resumo"];
const STEP_KEYS = ["personal", "payment", "photo", "pin", "fingerprint", "linkCredit"];

function RegistrationWizard({ employee, onClose, onDone }: any) {
  const { toast } = useToast();
  const cam = useCamera();
  const [emp, setEmp] = useState<any>(employee || null);
  const [form, setForm] = useState<any>(() => formFromEmployee(employee));
  const [step, setStep] = useState<number>(() => {
    if (!employee) return 1;
    const ob = employee.onboarding;
    return ob?.complete ? 7 : Math.min(ob?.savedStep || ob?.nextStep || 1, 7);
  });
  const [pin, setPin] = useState("");
  const [consent, setConsent] = useState(false);
  const [linkUserId, setLinkUserId] = useState<any>(employee?.userId || "");
  const [hasSensor, setHasSensor] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const skippedRef = useRef(false);
  useEffect(() => { sensorAvailable().then(setHasSensor); }, []);
  const linkable = useQuery<any>({
    queryKey: ["employees-linkable"], enabled: step === 6,
    queryFn: async () => { const r = await fetch("/api/employees/linkable-users"); if (!r.ok) throw new Error("Falha"); return r.json(); },
  });
  const fail = (e: Error) => toast({ title: "Não foi possível avançar", description: errMsg(e), variant: "destructive" });
  const refreshEmp = async (id = emp?.id) => {
    if (!id) return null;
    const r = await fetch("/api/employees"); const d = await r.json();
    const found = (d.employees || []).find((e: any) => e.id === id);
    if (found) setEmp(found);
    return found;
  };
  const saveDraft = async (nextStep: number, id = emp?.id) => {
    if (!id) return;
    try { await apiRequest("POST", `/api/employees/${id}/onboarding`, { step: nextStep, draft: form }); } catch {}
  };
  const go = async (next: number) => { await saveDraft(next); setStep(next); };

  // Sem leitor de digital: etapa 5 é pulada automaticamente, com registro.
  useEffect(() => {
    if (step !== 5 || hasSensor !== false || !emp?.id || skippedRef.current) return;
    if (emp.fingerprintEnrolled || emp.onboarding?.steps?.fingerprint) { setStep(6); return; }
    skippedRef.current = true;
    (async () => {
      try {
        const r = await apiRequest("POST", `/api/employees/${emp.id}/onboarding/skip-fingerprint`,
          { reason: "sem_leitor_neste_aparelho" });
        const d = await r.json(); setEmp(d.employee);
        toast({ title: "Sem leitor de digital neste aparelho", description: "Etapa da digital pulada e registrada. O ponto segue com PIN + foto." });
        await saveDraft(6, emp.id); setStep(6);
      } catch (e: any) { skippedRef.current = false; fail(e); }
    })();
  }, [step, hasSensor, emp?.id]);

  const advance = async () => {
    try {
      setBusy(true);
      if (step === 1) {
        if (!form.fullName?.trim() || String(form.cpf || "").replace(/\D/g, "").length !== 11 || !form.address?.trim())
          throw new Error("Preencha nome completo, CPF e endereço.");
        let id = emp?.id;
        if (!id) {
          const r = await apiRequest("POST", "/api/employees", form);
          const d = await r.json(); id = d.employee.id; setEmp(d.employee);
        } else {
          const r = await apiRequest("PUT", `/api/employees/${id}`, form);
          setEmp((await r.json()).employee);
        }
        await saveDraft(2, id); setStep(2);
      } else if (step === 2) {
        if (!paymentValid(form)) throw new Error("Informe o valor (hora, diária ou salário) maior que zero.");
        const r = await apiRequest("PUT", `/api/employees/${emp.id}`, paymentBody(form));
        setEmp((await r.json()).employee);
        await go(3);
      } else if (step === 3) {
        if (!emp.faceEnrolled) {
          if (!consent) throw new Error("Confirme o consentimento do funcionário.");
          if (!cam.on) await cam.start();
          await new Promise((r) => setTimeout(r, 600));
          const photo = cam.capture();
          if (!photo) throw new Error("Câmera não capturou a foto.");
          await apiRequest("POST", `/api/employees/${emp.id}/face-enroll`, { photo, consent: true });
          cam.stop(); await refreshEmp();
        }
        await go(4);
      } else if (step === 4) {
        if (pin) {
          if (!/^\d{4,6}$/.test(pin)) throw new Error("PIN deve ter de 4 a 6 dígitos.");
          await apiRequest("POST", `/api/employees/${emp.id}/pin`, { pin });
          setPin(""); await refreshEmp();
        } else if (!emp.pinSet) throw new Error("Defina o PIN do funcionário (4 a 6 dígitos).");
        await go(5);
      } else if (step === 5) {
        if (!emp.fingerprintEnrolled && !emp.onboarding?.steps?.fingerprint)
          throw new Error("Cadastre a digital do funcionário neste aparelho para avançar.");
        await go(6);
      } else if (step === 6) {
        if (!linkUserId) throw new Error("Selecione a conta subordinada para vincular. Se ainda não existe, crie em Ramificação de contas e volte — o rascunho fica salvo.");
        const r = await apiRequest("POST", `/api/employees/${emp.id}/link`, { userId: Number(linkUserId) });
        setEmp((await r.json()).employee);
        await go(7);
      } else if (step === 7) {
        const r = await apiRequest("POST", `/api/employees/${emp.id}/onboarding/complete`, {});
        const d = await r.json();
        toast({ title: "Cadastro concluído em cadeia", description: `${d.employee.fullName || "Funcionário"} registradinho, com tudo ligado.` });
        onDone(d.employee);
      }
    } catch (e: any) { fail(e); } finally { setBusy(false); }
  };

  const enrollFinger = async () => {
    try {
      setBusy(true);
      if (!(await sensorAvailable())) throw new Error("Este aparelho não tem leitor de digital/biometria.");
      const opt = await (await apiRequest("POST", `/api/employees/${emp.id}/webauthn/register/options`, {})).json();
      const cred: any = await navigator.credentials.create({ publicKey: {
        ...opt, challenge: b64uToBuf(opt.challenge),
        user: { ...opt.user, id: b64uToBuf(opt.user.id) },
        excludeCredentials: (opt.excludeCredentials || []).map((c: any) => ({ ...c, id: b64uToBuf(c.id) })),
      } });
      if (!cred) throw new Error("Cadastro da digital cancelado.");
      await apiRequest("POST", `/api/employees/${emp.id}/webauthn/register/verify`, {
        credentialId: bufToB64u(cred.rawId),
        clientDataJSON: bufToB64u(cred.response.clientDataJSON),
        attestationObject: bufToB64u(cred.response.attestationObject),
        transports: cred.response.getTransports?.() || [],
      });
      toast({ title: "Digital cadastrada neste aparelho" });
      await refreshEmp();
    } catch (e: any) { fail(e); } finally { setBusy(false); }
  };

  const stepsDone = emp?.onboarding?.steps || {};
  const users: any[] = (linkable.data?.users || []).filter((u: any) => !u.employeeId || u.employeeId === emp?.id);
  const summaryRow = (label: string, value: any, ok: boolean) => <div className="flex items-center gap-3 p-3 rounded-lg border border-white/5 bg-black/20">
    <span className={`w-6 h-6 rounded-full flex items-center justify-center ${ok ? "bg-emerald-500/20 text-emerald-300" : "bg-amber-500/20 text-amber-300"}`}>
      {ok ? <Check className="w-3.5 h-3.5" /> : "!"}</span>
    <b className="text-white text-sm flex-1">{label}</b><span className="text-sm text-white/60 text-right">{value}</span>
  </div>;

  return <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm overflow-y-auto p-4">
    <div className="max-w-3xl mx-auto my-6 rounded-2xl border border-cyan-400/20 bg-[#0a0f1a] p-5 md:p-7 text-white">
      <div className="flex items-start justify-between gap-4 mb-1">
        <div>
          <div className="text-[10px] font-black uppercase tracking-[.4em] text-cyan-400/60">Cadastro em cadeia</div>
          <h2 className="text-2xl font-black mt-1">{emp?.fullName && emp.fullName !== "Novo funcionário" ? emp.fullName : "Cadastrar funcionário"}</h2>
        </div>
        <Button size="sm" variant="outline" className="border-white/15 text-white"
          onClick={async () => { await saveDraft(step); cam.stop(); onClose(); }}>
          <X className="w-4 h-4 mr-1" />Fechar (rascunho salvo)</Button>
      </div>
      <div className="flex flex-wrap gap-1.5 my-4">
        {STEP_NAMES.map((n, i) => {
          const done = i < 6 && stepsDone[STEP_KEYS[i]];
          return <span key={n} className={`text-[11px] px-2.5 py-1 rounded-full border flex items-center gap-1 ${
            step === i + 1 ? "bg-cyan-400 text-black font-black border-cyan-400"
            : done ? "border-emerald-400/40 text-emerald-300" : "border-white/15 text-white/50"}`}>
            {done && <Check className="w-3 h-3" />}{i + 1}. {n}</span>;
        })}
      </div>
      <div className="h-1.5 rounded-full bg-white/10 mb-5">
        <div className="h-full rounded-full bg-cyan-400 transition-all" style={{ width: `${(step / 7) * 100}%` }} />
      </div>
      <p className="text-xs text-white/40 mb-4">Etapa {step} de 7 — {STEP_NAMES[step - 1]}. Uma função precisa da outra: o cadastro só fecha com tudo registradinho.</p>

      {step === 1 && <PersonalFields form={form} setForm={setForm} />}
      {step === 2 && <div className="space-y-3"><PaymentFields form={form} setForm={setForm} />
        <p className="text-xs text-white/40">Freelancer recebe pelas horas/dias reais do ponto. Tolerância de 15 min: atraso ou saída cedo dentro dela não penaliza; chegar cedo ou ficar a mais dentro dela não paga além do combinado.</p></div>}
      {step === 3 && <div className="space-y-3">
        {emp?.faceEnrolled
          ? <p className="text-sm text-emerald-300 flex items-center gap-2"><ScanFace className="w-4 h-4" />Foto de referência já cadastrada. Avance, ou recapture abaixo.</p>
          : <p className="text-sm text-white/60">Com o funcionário presente neste aparelho, cadastre a foto de referência para conferência de cada batida do ponto.</p>}
        <div className="relative rounded-xl overflow-hidden bg-black/60 border border-white/10 aspect-[4/3] max-w-md">
          <video ref={cam.videoRef} playsInline muted className="w-full h-full object-cover" />
          {!cam.on && <div className="absolute inset-0 flex items-center justify-center text-white/40 text-sm">Câmera desligada</div>}
        </div>
        {!cam.on && <Button variant="outline" className="border-white/15 text-white" onClick={() => cam.start().catch(fail)}>
          <Camera className="w-4 h-4 mr-2" />Ligar câmera</Button>}
        <label className="flex items-start gap-2 text-sm text-white/70">
          <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} className="mt-1" />
          O funcionário consente guardar a foto de referência para o ponto.
        </label>
      </div>}
      {step === 4 && <div className="space-y-3 max-w-sm">
        <p className="text-sm text-white/60">{emp?.pinSet
          ? "PIN já definido. Deixe em branco para manter, ou digite um novo para trocar."
          : "Defina o PIN do funcionário. Só ele deve saber o PIN dele."}</p>
        <Label className="text-white/60 text-xs">PIN (4 a 6 dígitos)</Label>
        <Input value={pin} inputMode="numeric" type="password" maxLength={6}
          onChange={(e) => setPin(e.target.value.replace(/\D/g, ""))}
          className="bg-white/5 border-white/10 text-white text-center text-2xl tracking-[.5em]" placeholder="••••" />
      </div>}
      {step === 5 && <div className="space-y-3">
        <p className="text-sm text-white/60 flex items-center gap-2"><Fingerprint className="w-4 h-4 text-cyan-300" />
          {hasSensor === null ? "Verificando se este aparelho tem leitor de digital..."
            : hasSensor === false ? "Sem leitor de digital neste aparelho: etapa pulada automaticamente, com registro. O ponto segue com PIN + foto."
            : emp?.fingerprintEnrolled ? "Digital já cadastrada neste aparelho."
            : "Com o funcionário presente, cadastre a digital dele no sensor deste aparelho (uma vez só)."}</p>
        {hasSensor && !emp?.fingerprintEnrolled && <Button disabled={busy} onClick={enrollFinger} className="bg-cyan-400 text-black font-black">
          {busy ? "Aguardando o dedo..." : "Cadastrar digital"}</Button>}
      </div>}
      {step === 6 && <div className="space-y-3">
        <p className="text-sm text-white/60">Vincule a conta subordinada do funcionário e o crédito mensal nasce do salário apurado ({form.creditPct ?? 30}%, fechamento dia {form.closingDay ?? 25}). Compras no caixa pelo CPF descontam no fechamento.</p>
        <Label className="text-white/60 text-xs">Conta subordinada *</Label>
        <select value={linkUserId} onChange={(e) => setLinkUserId(e.target.value)}
          className="w-full h-10 rounded-md bg-white/5 border border-white/10 text-white px-2">
          <option value="">Selecione a conta...</option>
          {users.map((u: any) => <option key={u.id} value={u.id}>{u.username} ({u.role || "funcionário"})</option>)}
        </select>
        {linkable.isSuccess && users.length === 0 && <p className="text-sm text-amber-300">
          Nenhuma conta subordinada livre. Crie a conta em Ramificação de contas e volte aqui — o rascunho deste cadastro fica salvo.</p>}
      </div>}
      {step === 7 && emp && <div className="space-y-2">
        <p className="text-sm text-white/60 mb-2">Confira tudo antes de concluir. Depois, a ficha completa fica na sua Conta Mestre para analisar; o funcionário vê o próprio perfil somente leitura.</p>
        {summaryRow("Dados pessoais", `${emp.fullName || form.fullName} • CPF ${emp.cpf || form.cpf}`, stepsDone.personal)}
        {summaryRow("Pagamento e valor", emp.payMode === "monthly" ? `${brl(emp.fixedSalary)}/mês`
          : emp.payMode === "daily" ? `${brl(emp.dailyRate)}/dia` : `${brl(emp.hourlyRate)}/hora`, stepsDone.payment)}
        {summaryRow("Foto de referência", emp.faceEnrolled ? "cadastrada com consentimento" : "faltando", stepsDone.photo)}
        {summaryRow("PIN", emp.pinSet ? "definido" : "faltando", stepsDone.pin)}
        {summaryRow("Digital", emp.fingerprintEnrolled ? "cadastrada neste aparelho"
          : emp.onboarding?.fingerprintSkipped ? "pulada — sem leitor neste aparelho (registrado)" : "faltando", stepsDone.fingerprint)}
        {summaryRow("Vínculo e crédito", `${emp.username || "sem conta"} • crédito ${emp.creditPct}% • fecha dia ${emp.closingDay}`, stepsDone.linkCredit)}
      </div>}

      <div className="flex gap-2 mt-6">
        {step > 1 && <Button disabled={busy} variant="outline" className="border-white/15 text-white"
          onClick={() => go(step - 1)}>Voltar</Button>}
        <Button disabled={busy} onClick={advance} className="flex-1 bg-cyan-400 text-black font-black h-11">
          {busy ? "Salvando..." : step === 7 ? "Concluir cadastro" : step === 3 && !emp?.faceEnrolled ? "Capturar foto e avançar" : "Salvar e avançar"}
        </Button>
      </div>
    </div>
  </div>;
}

function EmployeeDashboard({ employee, master, onChanged, onContinue }: any) {
  const { toast } = useToast();
  const settle = useMutation({
    mutationFn: async () => {
      const r = await apiRequest("POST", `/api/employees/${employee.id}/settle`, { competence: employee.competence });
      return r.json();
    },
    onSuccess: (d: any) => { toast({ title: `Folha fechada: ${brl(d.total)} descontado do salário` }); onChanged(); },
    onError: (e: Error) => toast({ title: "Não foi possível concluir", description: errMsg(e), variant: "destructive" }),
  });
  const statusBadge = (s: string) => s === "open"
    ? <Badge className="text-amber-300 border-amber-400/30 bg-amber-500/10">A descontar</Badge>
    : s === "settled"
      ? <Badge className="text-emerald-300 border-emerald-400/30 bg-emerald-500/10">Descontado</Badge>
      : <Badge className="text-white/50 border-white/20 bg-white/5">Cancelado</Badge>;
  const ob = employee.onboarding;
  return <div className="space-y-4">
    {ob && !ob.complete && <div className="rounded-xl border border-amber-400/30 bg-amber-500/10 p-4 text-sm text-amber-200 flex flex-wrap items-center gap-3">
      <span className="flex-1">Cadastro em cadeia incompleto: {ob.done}/{ob.total} etapas. Falta: {STEP_KEYS
        .map((k, i) => ob.steps[k] ? null : STEP_NAMES[i]).filter(Boolean).join(", ")}.</span>
      {master
        ? <Button size="sm" onClick={onContinue} className="bg-cyan-400 text-black font-black">Continuar cadastro em cadeia</Button>
        : <span>Peça à Conta Mestre para completar.</span>}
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
            {(employee.deductions || []).length === 0 && <p className="text-sm text-white/40">Nenhuma compra no crédito ainda. Compras no caixa pelo CPF entram aqui automaticamente.</p>}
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
  const isMaster = String((user as any)?.role || "").toLowerCase() === "owner" ||
    String((user as any)?.username || "").toLowerCase() === "skelletu";
  const [selected, setSelected] = useState<number | null>(null);
  const [wizard, setWizard] = useState<any>(null); // { employee: any|null }
  const me = useQuery<any>({
    queryKey: ["employees-me"], enabled: !!user && !isMaster,
    queryFn: async () => { const r = await fetch("/api/employees/me"); if (!r.ok) throw new Error("Falha"); return r.json(); },
  });
  const list = useQuery<any>({
    queryKey: ["employees-list"], enabled: !!user && isMaster,
    queryFn: async () => { const r = await fetch("/api/employees"); if (!r.ok) throw new Error("Falha"); return r.json(); },
  });
  const employees: any[] = list.data?.employees || [];
  const current = employees.find((e) => e.id === selected) || employees[0];
  const refreshList = () => qc.invalidateQueries({ queryKey: ["employees-list"] });
  return <div className="min-h-screen px-4 md:px-8 pt-24 pb-24 text-white"><div className="max-w-[1750px] mx-auto">
    <div className="flex flex-wrap items-end justify-between gap-4 mb-6">
      <div>
        <div className="text-[10px] font-black uppercase tracking-[.45em] text-cyan-400/60">Funcionários</div>
        <h1 className="text-4xl md:text-5xl font-black mt-2">{isMaster ? "Funcionários" : "Meu Crédito"}</h1>
        <p className="text-white/40 text-sm mt-2">{isMaster
          ? "Cadastro em cadeia, salário, crédito mensal, compras e desconto de cada funcionário."
          : "Seu salário, horas, crédito mensal e compras — somente para ver."}</p>
      </div>
      {isMaster && <Button onClick={() => setWizard({ employee: null })} className="bg-cyan-400 text-black font-black uppercase tracking-widest">
        <Plus className="w-4 h-4 mr-2" />Cadastrar funcionário</Button>}
    </div>
    {!isMaster && <div role="alert" className="mb-6 rounded-3xl border-2 border-amber-400/70 bg-amber-400/10 p-5 md:p-7 shadow-[0_0_40px_rgba(251,191,36,.15)]">
      <div className="text-amber-300 text-xs md:text-sm font-black uppercase tracking-[.35em]">⚠ Aviso importante</div>
      <p className="mt-3 text-xl md:text-3xl font-black leading-snug text-amber-100">
        Estas informações de salário e crédito são restritas, para uso pessoal do funcionário.
      </p>
      <p className="mt-3 text-base md:text-lg font-semibold leading-relaxed text-white/85">
        Não devem ser compartilhadas com outros funcionários nem com nenhum cliente.
        O descumprimento pode acarretar desligamento e outras medidas cabíveis.
      </p>
    </div>}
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
            {e.onboarding && !e.onboarding.complete ? ` • cadastro ${e.onboarding.done}/${e.onboarding.total}` : ""}
          </Button>)}
          {employees.length === 0 && <p className="text-white/40">Nenhum funcionário ainda. Aperte “Cadastrar funcionário”.</p>}
        </div>
        {current && <EmployeeDashboard employee={current} master onChanged={refreshList}
          onContinue={() => setWizard({ employee: current })} />}
      </>)}
    {wizard && <RegistrationWizard employee={wizard.employee}
      onClose={() => { setWizard(null); refreshList(); }}
      onDone={(emp: any) => { setWizard(null); setSelected(emp.id); refreshList(); }} />}
  </div></div>;
}
