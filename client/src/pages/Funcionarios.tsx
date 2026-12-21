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
import { b64uToBuf, bufToB64u, sensorAvailable, TimeClockPanel, useCamera } from "./TimeClock";
import { CalendarClock, Camera, Check, ClipboardList, Clock, CreditCard, Fingerprint, PiggyBank, Plus, ScanFace, UserRound, Wallet, X } from "lucide-react";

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

function ProfileForm({ employee, master, onSaved, saveUrl, showPayment = true }: any) {
  const { toast } = useToast();
  const [form, setForm] = useState<any>({});
  useEffect(() => { setForm(formFromEmployee(employee)); }, [employee.id]);
  const save = useMutation({
    mutationFn: async () => {
      const r = await apiRequest("PUT", saveUrl || `/api/employees/${employee.id}`, { ...form, ...paymentBody(form) });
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
      {master && showPayment && <PaymentFields form={form} setForm={setForm} />}
      {master
        ? <Button disabled={save.isPending} onClick={() => save.mutate()} className="bg-cyan-400 text-black font-black">
            {save.isPending ? "Salvando..." : "Salvar dados"}</Button>
        : <p className="text-xs text-white/40">Você pode ver suas informações aqui. Para alterar qualquer dado, peça à Conta Mestre.</p>}
    </CardContent>
  </Card>;
}


function PaymentForm({ employee, onSaved }: any) {
  const { toast } = useToast();
  const [form, setForm] = useState<any>({});
  useEffect(() => { setForm(formFromEmployee(employee)); }, [employee.id]);
  const save = useMutation({
    mutationFn: async () => {
      const r = await apiRequest("PUT", `/api/employees/${employee.id}`, paymentBody(form));
      return r.json();
    },
    onSuccess: () => { toast({ title: "Pagamento salvo" }); onSaved(); },
    onError: (e: Error) => toast({ title: "Não foi possível salvar", description: errMsg(e), variant: "destructive" }),
  });
  return <Card className="bg-white/[.03] border-white/10">
    <CardHeader><CardTitle className="text-sm text-white flex items-center gap-2"><Wallet className="w-4 h-4 text-cyan-300" />
      Pagamento, tolerância e crédito</CardTitle></CardHeader>
    <CardContent className="space-y-4">
      <PaymentFields form={form} setForm={setForm} />
      <Button disabled={save.isPending} onClick={() => save.mutate()} className="bg-cyan-400 text-black font-black">
        {save.isPending ? "Salvando..." : "Salvar pagamento"}</Button>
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
        <Button size="sm" variant="outline" className="bg-cyan-400/15 hover:bg-cyan-400/25 active:bg-cyan-400/35 border-cyan-300/40 text-white font-semibold shadow-sm"
          onClick={async () => { await saveDraft(step); cam.stop(); onClose(); }}>
          <X className="w-4 h-4 mr-1" />Fechar (rascunho salvo)</Button>
      </div>
      <div className="flex flex-wrap gap-1.5 my-4">
        {STEP_NAMES.map((n, i) => {
          const done = i < 6 && stepsDone[STEP_KEYS[i]];
          return <span key={n} className={`text-[11px] px-2.5 py-1 rounded-full border flex items-center gap-1 ${
            step === i + 1 ? "bg-cyan-400 text-black font-black border-cyan-400"
            : done ? "border-emerald-400/40 text-emerald-300" : "bg-cyan-400/15 hover:bg-cyan-400/25 active:bg-cyan-400/35 border-cyan-300/40 text-white font-semibold shadow-sm/50"}`}>
            {done && <Check className="w-3 h-3" />}{i + 1}. {n}</span>;
        })}
      </div>
      <div className="h-1.5 rounded-full bg-white/10 mb-5">
        <div className="h-full rounded-full bg-cyan-400 transition-all" style={{ width: `${(step / 7) * 100}%` }} />
      </div>
      <p className="text-xs text-white/40 mb-4">Etapa {step} de 7 — {STEP_NAMES[step - 1]}. Uma função precisa da outra: o cadastro só fecha com tudo registradinho.</p>

      {step === 1 && <PersonalFields form={form} setForm={setForm} />}
      {step === 2 && <div className="space-y-3"><PaymentFields form={form} setForm={setForm} />
        <p className="text-xs text-white/40">Freelancer recebe pelas horas/dias reais do ponto. Tolerância de 15 min: atraso ou saída cedo dentro dela não penaliza; chegar cedo ou ficar a mais dentro dela não paga além do combinado.</p>
        {emp?.id && <div>
          <p className="text-sm text-white/70 mb-2">Calendário do funcionário, já no cadastro: marque as folgas negociadas
            (só o dia, o dia da semana no mês ou o ano inteiro) e veja salário/crédito recalcularem na hora.</p>
          <EmployeeCalendar employee={emp} editable onChanged={() => refreshEmp()}
            beforeToggle={async () => {
              if (paymentValid(form)) {
                const r = await apiRequest("PUT", `/api/employees/${emp.id}`, paymentBody(form));
                setEmp((await r.json()).employee);
              }
            }} />
        </div>}
      </div>}
      {step === 3 && <div className="space-y-3">
        {emp?.faceEnrolled
          ? <p className="text-sm text-emerald-300 flex items-center gap-2"><ScanFace className="w-4 h-4" />Foto de referência já cadastrada. Avance, ou recapture abaixo.</p>
          : <p className="text-sm text-white/60">Com o funcionário presente neste aparelho, cadastre a foto de referência para conferência de cada batida do ponto.</p>}
        <div className="relative rounded-xl overflow-hidden bg-black/60 border border-white/10 aspect-[4/3] max-w-md">
          <video ref={cam.videoRef} playsInline muted className="w-full h-full object-cover" />
          {!cam.on && <div className="absolute inset-0 flex items-center justify-center text-white/40 text-sm">Câmera desligada</div>}
        </div>
        {!cam.on && <Button variant="outline" className="bg-cyan-400/15 hover:bg-cyan-400/25 active:bg-cyan-400/35 border-cyan-300/40 text-white font-semibold shadow-sm" onClick={() => cam.start().catch(fail)}>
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
        {step > 1 && <Button disabled={busy} variant="outline" className="bg-cyan-400/15 hover:bg-cyan-400/25 active:bg-cyan-400/35 border-cyan-300/40 text-white font-semibold shadow-sm"
          onClick={() => go(step - 1)}>Voltar</Button>}
        <Button disabled={busy} onClick={advance} className="flex-1 bg-cyan-400 text-black font-black h-11">
          {busy ? "Salvando..." : step === 7 ? "Concluir cadastro" : step === 3 && !emp?.faceEnrolled ? "Capturar foto e avançar" : "Salvar e avançar"}
        </Button>
      </div>
    </div>
  </div>;
}

const MONTH_NAMES = ["Janeiro", "Fevereiro", "Março", "Abril", "Maio", "Junho", "Julho", "Agosto", "Setembro", "Outubro", "Novembro", "Dezembro"];
const WEEKDAY_NAMES = ["Dom", "Seg", "Ter", "Qua", "Qui", "Sex", "Sáb"];

// Calendário do funcionário (Victor, 21/12/2026 19:32): mês/ano inteiro,
// master clica num dia e marca/desmarca folga — só o dia, o mesmo dia da
// semana no mês ou no ano inteiro. Salário freelancer base 30 dias: dia
// marcado conta, folga não; a contabilização muda na mesma tela, junto
// com o crédito. Funcionário vê somente leitura (edita só com senha mestre).
function EmployeeCalendar({ employee, editable, onChanged, beforeToggle }: any) {
  const { toast } = useToast();
  const now = new Date();
  const [year, setYear] = useState(now.getFullYear());
  const [month, setMonth] = useState(now.getMonth() + 1);
  const [scope, setScope] = useState<"day" | "month" | "year">("day");
  const qc = useQueryClient();
  const q = useQuery<any>({
    queryKey: ["employee-calendar", employee.id, year, month],
    queryFn: async () => {
      const r = await fetch(`/api/employees/${employee.id}/calendar?year=${year}&month=${month}`);
      if (!r.ok) throw new Error("Falha ao carregar o calendário");
      return r.json();
    },
    initialData: employee.calendar && employee.calendar.year === year && employee.calendar.month === month
      ? { calendar: employee.calendar, editable } : undefined,
  });
  const cal = q.data?.calendar;
  const toggle = useMutation({
    mutationFn: async (date: string) => {
      if (beforeToggle) await beforeToggle();
      const r = await apiRequest("POST", `/api/employees/${employee.id}/calendar/toggle`, { date, scope });
      return r.json();
    },
    onSuccess: (d: any) => {
      qc.setQueryData(["employee-calendar", employee.id, year, month], { calendar: d.calendar, editable });
      toast({ title: d.applied.status === "off" ? "Folga marcada" : "Dia trabalhado marcado",
        description: `${d.applied.count} dia(s) • salário do mês ${brl(d.calendar.salary)} • crédito ${brl(d.calendar.creditLimit)}` });
      onChanged?.();
    },
    onError: (e: Error) => toast({ title: "Não foi possível alterar o calendário", description: errMsg(e), variant: "destructive" }),
  });
  const move = (delta: number) => {
    const d = new Date(year, month - 1 + delta, 1);
    setYear(d.getFullYear()); setMonth(d.getMonth() + 1);
  };
  const firstWeekday = cal?.days?.[0]?.weekday ?? new Date(year, month - 1, 1).getDay();
  const scopeBtn = (v: typeof scope, label: string) => <Button size="sm" variant="outline"
    onClick={() => setScope(v)}
    className={scope === v ? "bg-cyan-400 text-black font-black border-cyan-400" : "bg-cyan-400/15 hover:bg-cyan-400/25 active:bg-cyan-400/35 border-cyan-300/40 text-white font-semibold shadow-sm"}>{label}</Button>;
  return <Card className="bg-white/[.03] border-white/10">
    <CardHeader><CardTitle className="text-sm text-white flex items-center gap-2">
      <CalendarClock className="w-4 h-4 text-cyan-300" />Calendário do funcionário — salário base 30 dias
      {!editable && <Badge className="text-white/50 border-white/20 bg-white/5">somente leitura</Badge>}
    </CardTitle></CardHeader>
    <CardContent className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" className="bg-cyan-400/15 hover:bg-cyan-400/25 active:bg-cyan-400/35 border-cyan-300/40 text-white font-semibold shadow-sm" onClick={() => move(-1)}>‹</Button>
        <b className="text-white min-w-[170px] text-center">{MONTH_NAMES[month - 1]} de {year}</b>
        <Button size="sm" variant="outline" className="bg-cyan-400/15 hover:bg-cyan-400/25 active:bg-cyan-400/35 border-cyan-300/40 text-white font-semibold shadow-sm" onClick={() => move(1)}>›</Button>
        <Button size="sm" variant="outline" className="bg-cyan-400/15 hover:bg-cyan-400/25 active:bg-cyan-400/35 border-cyan-300/40 text-white font-semibold shadow-sm"
          onClick={() => { setYear(now.getFullYear()); setMonth(now.getMonth() + 1); }}>Este mês</Button>
        {editable && <div className="flex flex-wrap items-center gap-1.5 ml-auto">
          <span className="text-xs text-white/40">Ao clicar, aplicar:</span>
          {scopeBtn("day", "Só este dia")}
          {scopeBtn("month", "Este dia da semana no mês")}
          {scopeBtn("year", "Ano inteiro")}
        </div>}
      </div>
      {editable && <p className="text-xs text-white/40">Clique num dia para marcar/desmarcar <b className="text-amber-300">folga</b>.
        Dia marcado conta no salário, folga não conta — salário, crédito e desconto recalculam na hora, aqui mesmo.</p>}
      {q.isLoading && !cal ? <p className="text-white/40 text-sm">Carregando calendário...</p> : cal && <>
        <div className="grid grid-cols-7 gap-1.5">
          {WEEKDAY_NAMES.map((w) => <div key={w} className="text-center text-[10px] font-black uppercase tracking-widest text-white/40 py-1">{w}</div>)}
          {Array.from({ length: firstWeekday }).map((_, i) => <div key={`blank-${i}`} />)}
          {cal.days.map((d: any) => {
            const off = d.status === "off" && !d.hasPunch;
            return <button key={d.date} type="button" disabled={!editable || toggle.isPending}
              onClick={() => toggle.mutate(d.date)}
              title={`${d.date.split("-").reverse().join("/")} • ${off ? "Folga" : "Trabalhado"} • ${brl(d.value)}${d.hasPunch ? ` • ponto ${Math.round(d.punchMinutes / 6) / 10}h` : ""}`}
              className={`rounded-lg border p-1.5 min-h-[52px] text-left transition ${
                off ? "border-amber-300/50 bg-amber-500/20 text-amber-100"
                : "border-emerald-300/40 bg-emerald-500/15 text-emerald-50"} ${
                d.isToday ? "ring-2 ring-cyan-300" : ""} ${editable ? "hover:brightness-150 cursor-pointer" : "cursor-default"}`}>
              <div className="font-black text-sm leading-none">{d.day}</div>
              <div className="text-[9px] font-black uppercase tracking-wide mt-1">{off ? "Folga" : "Trabalha"}</div>
              {d.hasPunch && <div className="text-[9px] text-cyan-300">ponto {Math.round(d.punchMinutes / 6) / 10}h</div>}
            </button>;
          })}
        </div>
        <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
          <Stat title="Dias trabalhados" value={`${cal.workedDays} / ${cal.baseDays}`} Icon={CalendarClock} />
          <Stat title="Folgas no mês" value={cal.offDays} Icon={CalendarClock} />
          <Stat title="Valor do dia" value={brl(cal.dayValue)} Icon={Wallet} />
          <Stat title="Salário do mês" value={brl(cal.salary)} Icon={Wallet} />
          <Stat title={`Crédito (${cal.creditPct}%)`} value={brl(cal.creditLimit)} Icon={CreditCard} />
          <Stat title="Em aberto" value={brl(employee.openDebt)} Icon={PiggyBank} />
        </div>
        <p className="text-xs text-white/40">Base de 30 dias: salário do mês = dias marcados × valor do dia.
          Dia com ponto completo paga as horas reais do ponto, mesmo se estava marcado folga — trabalhou, conta.</p>
      </>}
    </CardContent>
  </Card>;
}

function EmployeeDashboard({ employee, master, onChanged, onContinue, editable, initialTab }: any) {
  const { toast } = useToast();
  // Opção ÚNICA do funcionário (Victor, 21/12/2026 20:00): tudo do
  // funcionário em abas internas organizadas, nada separado no menu.
  const tabs = master
    ? [["cadastro", "Cadastro em cadeia", ClipboardList], ["pagamento", "Pagamento/Calendário", CalendarClock],
       ["ponto", "Ponto", Clock], ["credito", "Crédito/Compras", CreditCard], ["perfil", "Perfil", UserRound]]
    : [["resumo", "Resumo/Crédito", Wallet], ["ponto", "Ponto", Clock],
       ["calendario", "Calendário", CalendarClock], ["perfil", "Perfil/Dados", UserRound],
       ["compras", "Compras/Descontos", CreditCard]];
  const [tab, setTab] = useState<string>(initialTab || tabs[0][0]);
  useEffect(() => { if (initialTab) setTab(initialTab); }, [initialTab]);
  const settle = useMutation({
    mutationFn: async () => {
      const r = await apiRequest("POST", `/api/employees/${employee.id}/settle`, { competence: employee.competence });
      return r.json();
    },
    onSuccess: (d: any) => { toast({ title: `Folha fechada: ${brl(d.total)} descontado do salário` }); onChanged(); },
    onError: (e: Error) => toast({ title: "Não foi possível concluir", description: errMsg(e), variant: "destructive" }),
  });
  const statusBadge = (st: string) => st === "open"
    ? <Badge className="text-amber-300 border-amber-400/30 bg-amber-500/10">A descontar</Badge>
    : st === "settled"
      ? <Badge className="text-emerald-300 border-emerald-400/30 bg-emerald-500/10">Descontado</Badge>
      : <Badge className="text-white/50 border-white/20 bg-white/5">Cancelado</Badge>;
  const ob = employee.onboarding;
  const stats = <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
    <Stat title="Salário do mês (calendário)" value={brl(employee.salary)} Icon={Wallet} />
    <Stat title="Horas / dias no mês" value={`${employee.timeClock?.totalHours ?? 0}h • ${employee.timeClock?.daysWorked ?? 0}d`} Icon={CalendarClock} />
    <Stat title={`Crédito mensal (${employee.creditPct}%)`} value={brl(employee.creditLimit)} Icon={CreditCard} />
    <Stat title="Em aberto" value={brl(employee.openDebt)} Icon={PiggyBank} />
    <Stat title="Disponível" value={brl(employee.available)} Icon={CreditCard} />
    <Stat title={`Desconto ${employee.competence}`} value={brl(employee.competenceTotal)} Icon={CalendarClock} />
    <Stat title="Salário após desconto" value={brl(employee.salaryAfterDeductions)} Icon={Wallet} />
  </div>;
  const compras = <Card className="bg-white/[.03] border-white/10">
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
  </Card>;
  return <div className="space-y-4">
    {ob && !ob.complete && <div className="rounded-xl border border-amber-400/30 bg-amber-500/10 p-4 text-sm text-amber-200 flex flex-wrap items-center gap-3">
      <span className="flex-1">Cadastro em cadeia incompleto: {ob.done}/{ob.total} etapas. Falta: {STEP_KEYS
        .map((k, i) => ob.steps[k] ? null : STEP_NAMES[i]).filter(Boolean).join(", ")}.</span>
      {master
        ? <Button size="sm" onClick={onContinue} className="bg-cyan-400 text-black font-black">Continuar cadastro em cadeia</Button>
        : <span>Peça à Conta Mestre para completar.</span>}
    </div>}
    <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Funções do funcionário">
      {tabs.map(([id, label, Icon]: any) => <Button key={id} size="sm" variant="outline" role="tab"
        aria-selected={tab === id} onClick={() => setTab(id)}
        className={tab === id ? "bg-cyan-400 text-black font-black border-cyan-400" : "bg-cyan-400/15 hover:bg-cyan-400/25 active:bg-cyan-400/35 border-cyan-300/40 text-white font-semibold shadow-sm"}>
        <Icon className="w-3.5 h-3.5 mr-1.5" />{label}</Button>)}
    </div>
    {tab === "resumo" && stats}
    {tab === "cadastro" && <div className="space-y-4">
      {stats}
      <Card className="bg-white/[.03] border-white/10">
        <CardHeader><CardTitle className="text-sm text-white flex items-center gap-2">
          <ClipboardList className="w-4 h-4 text-cyan-300" />Cadastro em cadeia</CardTitle></CardHeader>
        <CardContent className="space-y-2">
          {STEP_NAMES.map((n, i) => {
            const done = i < 6 ? ob?.steps?.[STEP_KEYS[i]] : ob?.complete;
            return <div key={n} className="flex items-center gap-3 p-3 rounded-lg border border-white/5 bg-black/20">
              <span className={`w-6 h-6 rounded-full flex items-center justify-center ${done ? "bg-emerald-500/20 text-emerald-300" : "bg-amber-500/20 text-amber-300"}`}>
                {done ? <Check className="w-3.5 h-3.5" /> : "!"}</span>
              <b className="text-white text-sm flex-1">{i + 1}. {n}</b>
              <span className="text-sm text-white/50">{done ? "registrado" : "faltando"}</span>
            </div>;
          })}
          {ob && !ob.complete
            ? <Button onClick={onContinue} className="w-full bg-cyan-400 text-black font-black">Continuar cadastro em cadeia</Button>
            : <p className="text-sm text-emerald-300">Cadastro completo, tudo registradinho em cadeia.</p>}
        </CardContent>
      </Card>
    </div>}
    {tab === "pagamento" && <div className="space-y-4">
      <PaymentForm employee={employee} onSaved={onChanged} />
      <EmployeeCalendar employee={employee} editable onChanged={onChanged} />
    </div>}
    {tab === "calendario" && <EmployeeCalendar employee={employee} editable={Boolean(editable)} onChanged={onChanged} />}
    {tab === "ponto" && <TimeClockPanel master={Boolean(master)} employeeId={employee.id} />}
    {tab === "credito" && <div className="space-y-4">
      {stats}
      <Card className="bg-white/[.03] border-white/10">
        <CardHeader><CardTitle className="text-sm text-white">Fechamento de folha</CardTitle></CardHeader>
        <CardContent className="space-y-2">
          <p className="text-sm text-white/60">Competência {employee.competence}: <b className="text-white">{brl(employee.competenceTotal)}</b> a descontar do salário de {brl(employee.salary)}.</p>
          <Button disabled={settle.isPending || !employee.competenceTotal} onClick={() => settle.mutate()} className="w-full bg-cyan-400 text-black font-black">
            Fechar folha e descontar
          </Button>
        </CardContent>
      </Card>
      {compras}
    </div>}
    {tab === "compras" && compras}
    {tab === "perfil" && <ProfileForm employee={employee} master={Boolean(master || editable)}
      showPayment={!master} onSaved={onChanged} saveUrl={master ? undefined : "/api/employees/me"} />}
  </div>;
}

export default function Funcionarios() {
  const { data: user } = useUser();
  const qc = useQueryClient();
  const isMaster = String((user as any)?.role || "").toLowerCase() === "owner" ||
    String((user as any)?.username || "").toLowerCase() === "skelletu";
  const [selected, setSelected] = useState<number | null>(null);
  const [wizard, setWizard] = useState<any>(null); // { employee: any|null }
  // Edição na conta do funcionário só com a senha da Conta Mestre
  // (21/12/2026 19:34): sem ela, perfil/calendário somente leitura.
  const [editUntil, setEditUntil] = useState<number>(0);
  const [askPassword, setAskPassword] = useState(false);
  const [masterPassword, setMasterPassword] = useState("");
  const [unlocking, setUnlocking] = useState(false);
  const { toast } = useToast();
  const editing = editUntil > Date.now();
  const unlockEdit = async () => {
    try {
      setUnlocking(true);
      const r = await apiRequest("POST", "/api/auth/authorize-master", { masterPassword });
      const d = await r.json();
      setMasterPassword("");
      const s = await apiRequest("POST", "/api/employees/me/edit-session", {});
      const sd = await s.json();
      setEditUntil(Number(sd.expiresAt || d.expiresAt || Date.now() + 5 * 60000));
      setAskPassword(false);
      toast({ title: "Edição liberada por 5 minutos", description: "Sessão de edição temporária registrada. Ao terminar, encerre a edição." });
      qc.invalidateQueries({ queryKey: ["employees-me"] });
    } catch (e: any) {
      setMasterPassword("");
      toast({ title: "Senha da Conta Mestre inválida", description: errMsg(e), variant: "destructive" });
    } finally { setUnlocking(false); }
  };
  const endEdit = async () => {
    try { await apiRequest("POST", "/api/employees/me/edit-session/end", {}); } catch {}
    setEditUntil(0);
    toast({ title: "Edição encerrada", description: "Perfil voltou a somente leitura." });
    qc.invalidateQueries({ queryKey: ["employees-me"] });
  };
  const me = useQuery<any>({
    queryKey: ["employees-me"], enabled: !!user && !isMaster,
    queryFn: async () => { const r = await fetch("/api/employees/me"); if (!r.ok) throw new Error("Falha"); return r.json(); },
  });
  const list = useQuery<any>({
    queryKey: ["employees-list"], enabled: !!user && isMaster,
    queryFn: async () => { const r = await fetch("/api/employees"); if (!r.ok) throw new Error("Falha"); return r.json(); },
  });
  const employees: any[] = list.data?.employees || [];
  const initialTab = new URLSearchParams(window.location.search).get("aba") || undefined;
  const current = employees.find((e) => e.id === selected) || employees[0];
  const refreshList = () => qc.invalidateQueries({ queryKey: ["employees-list"] });
  return <div className="min-h-screen px-4 md:px-8 pt-24 pb-24 text-white"><div className="max-w-[1750px] mx-auto">
    <div className="flex flex-wrap items-end justify-between gap-4 mb-6">
      <div>
        <div className="text-[10px] font-black uppercase tracking-[.45em] text-cyan-400/60">Funcionários</div>
        <h1 className="text-4xl md:text-5xl font-black mt-2">{isMaster ? "Funcionários" : "Meu Perfil"}</h1>
        <p className="text-white/40 text-sm mt-2">{isMaster
          ? "Cadastro em cadeia, salário, crédito mensal, compras e desconto de cada funcionário."
          : "Resumo e crédito, ponto, calendário, seus dados e compras — tudo aqui, somente para ver."}</p>
      </div>
      {isMaster && <Button onClick={() => setWizard({ employee: null })} className="bg-cyan-400 text-black font-black uppercase tracking-widest">
        <Plus className="w-4 h-4 mr-2" />Cadastrar funcionário</Button>}
      {!isMaster && (editing
        ? <div className="flex items-center gap-2">
            <Badge className="text-emerald-300 border-emerald-400/30 bg-emerald-500/10">
              Edição liberada até {new Date(editUntil).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}</Badge>
            <Button onClick={endEdit} className="bg-amber-400 text-black font-black uppercase tracking-widest">Encerrar edição</Button>
          </div>
        : <Button onClick={() => setAskPassword(true)} className="bg-cyan-400 text-black font-black uppercase tracking-widest">
            Editar perfil/funções</Button>)}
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
        ? <EmployeeDashboard employee={me.data.employee} master={false} editable={editing} initialTab={initialTab} onChanged={() => qc.invalidateQueries({ queryKey: ["employees-me"] })} />
        : <p className="text-white/40">Conta não vinculada a um funcionário.</p>)}
    {isMaster && (list.isLoading
      ? <p className="text-white/40">Carregando...</p>
      : <>
        <div className="flex flex-wrap gap-2 mb-4">
          {employees.map((e) => <Button key={e.id} size="sm" variant="outline"
            onClick={() => setSelected(e.id)}
            className={current?.id === e.id ? "bg-cyan-400 text-black font-black border-cyan-400" : "bg-cyan-400/15 hover:bg-cyan-400/25 active:bg-cyan-400/35 border-cyan-300/40 text-white font-semibold shadow-sm"}>
            {e.fullName || e.username || `Funcionário ${e.id}`} • {brl(e.openDebt)} em aberto
            {e.onboarding && !e.onboarding.complete ? ` • cadastro ${e.onboarding.done}/${e.onboarding.total}` : ""}
          </Button>)}
          {employees.length === 0 && <p className="text-white/40">Nenhum funcionário ainda. Aperte “Cadastrar funcionário”.</p>}
        </div>
        {current && <EmployeeDashboard employee={current} master initialTab={initialTab} onChanged={refreshList}
          onContinue={() => setWizard({ employee: current })} />}
      </>)}
    {askPassword && <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="w-full max-w-md rounded-2xl border border-cyan-400/20 bg-[#0a0f1a] p-6 text-white space-y-4">
        <div>
          <div className="text-[10px] font-black uppercase tracking-[.4em] text-cyan-400/60">Conta Mestre</div>
          <h2 className="text-2xl font-black mt-1">Senha da Conta Mestre</h2>
          <p className="text-sm text-white/50 mt-2">Editar perfil, funções e calendário do funcionário exige a senha da
            Conta Mestre. Sem ela, é impossível editar — o perfil segue somente leitura. A liberação dura 5 minutos e fica registrada.</p>
        </div>
        <div>
          <Label className="text-white/60 text-xs">Senha da Conta Mestre</Label>
          <Input type="password" value={masterPassword} autoFocus
            onChange={(e) => setMasterPassword(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && masterPassword) unlockEdit(); }}
            className="bg-white/5 border-white/10 text-white" placeholder="••••••••" />
        </div>
        <div className="flex gap-2">
          <Button variant="outline" className="bg-cyan-400/15 hover:bg-cyan-400/25 active:bg-cyan-400/35 border-cyan-300/40 text-white font-semibold shadow-sm"
            onClick={() => { setAskPassword(false); setMasterPassword(""); }}>Cancelar</Button>
          <Button disabled={unlocking || !masterPassword} onClick={unlockEdit}
            className="flex-1 bg-cyan-400 text-black font-black h-11">
            {unlocking ? "Validando..." : "Liberar edição"}</Button>
        </div>
      </div>
    </div>}
    {wizard && <RegistrationWizard employee={wizard.employee}
      onClose={() => { setWizard(null); refreshList(); }}
      onDone={(emp: any) => { setWizard(null); setSelected(emp.id); refreshList(); }} />}
  </div></div>;
}
