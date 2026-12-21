import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useUser } from "@/hooks/use-auth";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Camera, Clock, Fingerprint, ScanFace } from "lucide-react";

// Ponto do funcionário freelancer (21/12/2026): batido no aparelho mestre
// da padaria. Câmera com foto de presença + prova de vida (piscar/mexer a
// cabeça) + PIN do funcionário; foto de referência cadastrada uma vez com
// consentimento para conferência visual do master. Horas/dias reais somam
// o salário da competência e geram o crédito (Funcionários → Meu Crédito).
const brl = (v: any) => new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(Number(v || 0));
const errMsg = (e: Error) => { let m = e.message; try { m = JSON.parse(m.replace(/^\d+:\s*/, "")).message || m; } catch {} return m; };


// Digital (WebAuthn) no aparelho mestre: onde houver sensor, a batida é
// digital + PIN + foto; sem sensor (notebook/tablet), PIN + foto seguem.
export const b64uToBuf = (v: string) => Uint8Array.from(atob(v.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)).buffer;
export const bufToB64u = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export async function sensorAvailable(): Promise<boolean> {
  try {
    return Boolean((window as any).PublicKeyCredential &&
      await (window as any).PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable?.());
  } catch { return false; }
}

export function useCamera() {
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const [on, setOn] = useState(false);
  const start = async () => {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "user", width: { ideal: 640 } }, audio: false });
    streamRef.current = stream;
    if (videoRef.current) { videoRef.current.srcObject = stream; await videoRef.current.play(); }
    setOn(true);
  };
  const stop = () => { streamRef.current?.getTracks().forEach((t) => t.stop()); streamRef.current = null; setOn(false); };
  useEffect(() => () => stop(), []);
  const capture = (): string | null => {
    const v = videoRef.current; if (!v || !v.videoWidth) return null;
    const c = document.createElement("canvas");
    const scale = Math.min(1, 480 / v.videoWidth);
    c.width = Math.round(v.videoWidth * scale); c.height = Math.round(v.videoHeight * scale);
    c.getContext("2d")?.drawImage(v, 0, 0, c.width, c.height);
    return c.toDataURL("image/jpeg", 0.72);
  };
  // Prova de vida simples: diferença entre quadros enquanto a pessoa pisca
  // e mexe levemente a cabeça; foto parada não gera movimento suficiente.
  const liveness = async (ms = 3500): Promise<number> => {
    const v = videoRef.current; if (!v) return 0;
    const c = document.createElement("canvas"); c.width = 96; c.height = 72;
    const ctx = c.getContext("2d"); if (!ctx) return 0;
    let prev: Uint8ClampedArray | null = null, events = 0, lastEvent = 0;
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      ctx.drawImage(v, 0, 0, 96, 72);
      const data = ctx.getImageData(0, 0, 96, 72).data;
      if (prev) {
        let diff = 0;
        for (let i = 0; i < data.length; i += 16) diff += Math.abs(data[i] - prev[i]);
        const avg = diff / (data.length / 16);
        if (avg > 6 && Date.now() - lastEvent > 500) { events++; lastEvent = Date.now(); }
      }
      prev = data;
      await new Promise((r) => setTimeout(r, 120));
    }
    return events;
  };
  return { videoRef, on, start, stop, capture, liveness };
}

export function MasterBoard({ fixedEmployeeId }: { fixedEmployeeId?: number } = {}) {
  const { toast } = useToast();
  const qc = useQueryClient();
  const cam = useCamera();
  const [selected, setSelected] = useState<number | null>(null);
  const [pin, setPin] = useState("");
  const [newPin, setNewPin] = useState("");
  const [consent, setConsent] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState("");
  const [hasSensor, setHasSensor] = useState<boolean | null>(null);
  useEffect(() => { sensorAvailable().then(setHasSensor); }, []);
  const board = useQuery<any>({
    queryKey: ["timeclock-board"],
    queryFn: async () => { const r = await fetch("/api/employees/timeclock/board"); if (!r.ok) throw new Error("Falha"); return r.json(); },
  });
  const employees: any[] = board.data?.employees || [];
  const emp = employees.find((e) => e.id === (fixedEmployeeId ?? selected)) || employees[0];
  const refresh = () => { qc.invalidateQueries({ queryKey: ["timeclock-board"] }); qc.invalidateQueries({ queryKey: ["employees-list"] }); };
  const fail = (e: Error) => toast({ title: "Não foi possível", description: errMsg(e), variant: "destructive" });

  const enroll = useMutation({
    mutationFn: async () => {
      if (!consent) throw new Error("Confirme o consentimento do funcionário.");
      if (!cam.on) await cam.start();
      await new Promise((r) => setTimeout(r, 600));
      const photo = cam.capture();
      if (!photo) throw new Error("Câmera não capturou a foto.");
      const r = await apiRequest("POST", `/api/employees/${emp.id}/face-enroll`, { photo, consent: true });
      return r.json();
    },
    onSuccess: () => { toast({ title: "Foto de referência cadastrada" }); setConsent(false); refresh(); },
    onError: fail,
  });
  const removeEnroll = useMutation({
    mutationFn: async () => { const r = await apiRequest("DELETE", `/api/employees/${emp.id}/face-enroll`); return r.json(); },
    onSuccess: () => { toast({ title: "Foto de referência apagada" }); refresh(); },
    onError: fail,
  });
  const setPinMut = useMutation({
    mutationFn: async () => { const r = await apiRequest("POST", `/api/employees/${emp.id}/pin`, { pin: newPin }); return r.json(); },
    onSuccess: () => { toast({ title: "PIN definido" }); setNewPin(""); refresh(); },
    onError: fail,
  });
  const enrollFinger = useMutation({
    mutationFn: async () => {
      if (!(await sensorAvailable())) throw new Error("Este aparelho não tem leitor de digital/biometria.");
      const opt = await (await apiRequest("POST", `/api/employees/${emp.id}/webauthn/register/options`, {})).json();
      const cred: any = await navigator.credentials.create({ publicKey: {
        ...opt, challenge: b64uToBuf(opt.challenge),
        user: { ...opt.user, id: b64uToBuf(opt.user.id) },
        excludeCredentials: (opt.excludeCredentials || []).map((c: any) => ({ ...c, id: b64uToBuf(c.id) })),
      } });
      if (!cred) throw new Error("Cadastro da digital cancelado.");
      const r = await apiRequest("POST", `/api/employees/${emp.id}/webauthn/register/verify`, {
        credentialId: bufToB64u(cred.rawId),
        clientDataJSON: bufToB64u(cred.response.clientDataJSON),
        attestationObject: bufToB64u(cred.response.attestationObject),
        transports: cred.response.getTransports?.() || [],
      });
      return r.json();
    },
    onSuccess: () => { toast({ title: "Digital cadastrada neste aparelho" }); refresh(); },
    onError: fail,
  });
  const removeFinger = useMutation({
    mutationFn: async () => { const r = await apiRequest("DELETE", `/api/employees/${emp.id}/webauthn`); return r.json(); },
    onSuccess: () => { toast({ title: "Digital apagada" }); refresh(); },
    onError: fail,
  });
  const punch = async (fallback = false) => {
    try {
      setBusy(fallback ? "fallback" : "punch");
      let photo: string | null = null, blinks = 0;
      if (!fallback) {
        if (!cam.on) await cam.start();
        toast({ title: "Olhe para a câmera", description: "Pisque e mexa levemente a cabeça..." });
        blinks = await cam.liveness();
        photo = cam.capture();
        if (!photo) throw new Error("Câmera não capturou a foto.");
        if (blinks < 1) throw new Error("Prova de vida não detectada: pisque e mexa a cabeça olhando para a câmera.");
      }
      const sensor = fallback ? false : await sensorAvailable();
      let webauthn: any = null;
      if (!fallback && sensor) {
        if (!emp.fingerprintEnrolled) throw new Error("Cadastre a digital do funcionário neste aparelho antes de bater o ponto.");
        toast({ title: "Digital do funcionário", description: "Peça para ele colocar o dedo no sensor..." });
        const opt = await (await apiRequest("POST", "/api/employees/timeclock/webauthn/options", { employeeId: emp.id })).json();
        const assertion: any = await navigator.credentials.get({ publicKey: {
          ...opt, challenge: b64uToBuf(opt.challenge),
          allowCredentials: (opt.allowCredentials || []).map((c: any) => ({ ...c, id: b64uToBuf(c.id) })),
        } });
        if (!assertion) throw new Error("Digital cancelada.");
        webauthn = { credentialId: bufToB64u(assertion.rawId),
          clientDataJSON: bufToB64u(assertion.response.clientDataJSON),
          authenticatorData: bufToB64u(assertion.response.authenticatorData),
          signature: bufToB64u(assertion.response.signature) };
      }
      const r = await apiRequest("POST", "/api/employees/timeclock/punch",
        { employeeId: emp.id, pin, photo, blinks, fallback, reason, sensorAvailable: sensor, webauthn });
      const d = await r.json();
      toast({ title: d.punch.type === "in" ? `Entrada registrada — ${d.employeeName}` : `Saída registrada — ${d.employeeName}`,
        description: `${d.totalHours}h em ${d.daysWorked} dia(s) • salário apurado ${brl(d.accruedSalary)}` });
      setPin(""); setReason(""); refresh();
    } catch (e: any) { fail(e); } finally { setBusy(""); }
  };

  if (board.isLoading) return <p className="text-white/40">Carregando...</p>;
  if (!emp) return <p className="text-white/40">Nenhum funcionário ativo. Cadastre em Funcionários.</p>;
  return <div className="space-y-4">
    {!fixedEmployeeId && <div className="flex flex-wrap gap-2">
      {employees.map((e) => <Button key={e.id} size="sm" variant="outline" onClick={() => setSelected(e.id)}
        className={emp.id === e.id ? "bg-cyan-400 text-black font-black border-cyan-400" : "bg-cyan-400/15 hover:bg-cyan-400/25 active:bg-cyan-400/35 border-cyan-300/40 text-white font-semibold shadow-sm"}>
        {e.fullName || e.username} • {e.openShift ? "trabalhando" : "fora"} • {e.totalHours}h
      </Button>)}
    </div>}
    <div className="grid lg:grid-cols-2 gap-4">
      <Card className="bg-white/[.03] border-white/10">
        <CardHeader><CardTitle className="text-sm text-white flex items-center gap-2"><ScanFace className="w-4 h-4 text-cyan-300" />Bater ponto — {emp.fullName || emp.username}</CardTitle></CardHeader>
        <CardContent className="space-y-3">
          <div className="relative rounded-xl overflow-hidden bg-black/60 border border-white/10 aspect-[4/3]">
            <video ref={cam.videoRef} playsInline muted className="w-full h-full object-cover" />
            {!cam.on && <div className="absolute inset-0 flex items-center justify-center text-white/40 text-sm">Câmera desligada</div>}
            {emp.referencePhoto && <img src={emp.referencePhoto} alt="Referência" className="absolute bottom-2 right-2 w-16 h-16 object-cover rounded-lg border border-cyan-400/50" />}
          </div>
          <p className="text-xs text-white/50">
            {emp.faceEnrolled ? "Foto de referência cadastrada (canto da câmera, para conferência)." : "Sem foto de referência: cadastre uma vez ao lado."}
            {" "}{emp.openShift ? "Próxima batida: SAÍDA." : "Próxima batida: ENTRADA."}
            {" "}{hasSensor === null ? "" : hasSensor
              ? (emp.fingerprintEnrolled ? "Digital cadastrada: batida com digital + PIN + foto." : "Este aparelho tem digital: cadastre a do funcionário ao lado.")
              : "Sem leitor de digital neste aparelho: batida com PIN + foto."}
            {" "}Tolerância de {emp.toleranceMinutes} min. Mês: {emp.totalHours}h em {emp.daysWorked} dia(s), salário apurado {brl(emp.accruedSalary)}.
          </p>
          <div>
            <Label className="text-white/60 text-xs">PIN do funcionário</Label>
            <Input value={pin} inputMode="numeric" type="password" maxLength={6} onChange={(e) => setPin(e.target.value.replace(/\D/g, ""))}
              className="bg-white/5 border-white/10 text-white text-center text-2xl tracking-[.5em]" placeholder="••••" />
          </div>
          <div className="flex gap-2">
            {!cam.on && <Button variant="outline" className="bg-cyan-400/15 hover:bg-cyan-400/25 active:bg-cyan-400/35 border-cyan-300/40 text-white font-semibold shadow-sm" onClick={() => cam.start().catch(fail)}><Camera className="w-4 h-4 mr-2" />Ligar câmera</Button>}
            <Button disabled={!!busy || pin.length < 4} onClick={() => punch(false)} className="flex-1 bg-cyan-400 text-black font-black h-12">
              {busy === "punch" ? "Verificando..." : emp.openShift ? "Registrar SAÍDA" : "Registrar ENTRADA"}
            </Button>
          </div>
          <div className="pt-2 border-t border-white/10 space-y-2">
            <Label className="text-white/60 text-xs">Exceção aprovada pelo master (sem câmera/digital)</Label>
            <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Motivo (ex.: câmera quebrada, dedo machucado)"
              className="bg-white/5 border-white/10 text-white" />
            <Button disabled={!!busy || pin.length < 4 || !reason.trim()} variant="outline" onClick={() => punch(true)}
              className="w-full bg-amber-400/15 hover:bg-amber-400/25 active:bg-amber-400/35 border-amber-300/50 text-amber-200 font-semibold shadow-sm">Bater com exceção do master (auditado)</Button>
          </div>
        </CardContent>
      </Card>
      <div className="space-y-4">
        <Card className="bg-white/[.03] border-white/10">
          <CardHeader><CardTitle className="text-sm text-white">Cadastro da foto de referência</CardTitle></CardHeader>
          <CardContent className="space-y-3">
            <p className="text-xs text-white/50">Uma vez só, com o funcionário presente neste aparelho. A foto fica guardada para conferência visual de cada batida e pode ser apagada pelo master a qualquer momento.</p>
            <label className="flex items-start gap-2 text-sm text-white/70">
              <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} className="mt-1" />
              O funcionário consente guardar a foto de referência para o ponto.
            </label>
            <Button disabled={enroll.isPending || !consent} onClick={() => enroll.mutate()} className="w-full bg-cyan-400 text-black font-black">
              {enroll.isPending ? "Capturando..." : emp.faceEnrolled ? "Recadastrar foto" : "Cadastrar foto"}
            </Button>
            {emp.faceEnrolled && <Button disabled={removeEnroll.isPending} variant="outline" onClick={() => removeEnroll.mutate()}
              className="w-full bg-red-400/15 hover:bg-red-400/25 active:bg-red-400/35 border-red-300/50 text-red-200 font-semibold shadow-sm">Apagar foto de referência</Button>}
          </CardContent>
        </Card>
        <Card className="bg-white/[.03] border-white/10">
          <CardHeader><CardTitle className="text-sm text-white flex items-center gap-2"><Fingerprint className="w-4 h-4 text-cyan-300" />Digital do funcionário</CardTitle></CardHeader>
          <CardContent className="space-y-3">
            <p className="text-xs text-white/50">{hasSensor === false
              ? "Este aparelho não tem leitor de digital: o ponto segue com PIN + foto, sem travar."
              : emp.fingerprintEnrolled
                ? "Digital cadastrada neste aparelho. A batida exige digital + PIN + foto."
                : "Cadastre uma vez, com o funcionário presente colocando o dedo no sensor deste aparelho."}</p>
            <Button disabled={enrollFinger.isPending || hasSensor === false} onClick={() => enrollFinger.mutate()} className="w-full bg-cyan-400 text-black font-black">
              {enrollFinger.isPending ? "Aguardando o dedo..." : emp.fingerprintEnrolled ? "Cadastrar outra digital" : "Cadastrar digital"}
            </Button>
            {emp.fingerprintEnrolled && <Button disabled={removeFinger.isPending} variant="outline" onClick={() => removeFinger.mutate()}
              className="w-full bg-red-400/15 hover:bg-red-400/25 active:bg-red-400/35 border-red-300/50 text-red-200 font-semibold shadow-sm">Apagar digital cadastrada</Button>}
          </CardContent>
        </Card>
        <Card className="bg-white/[.03] border-white/10">
          <CardHeader><CardTitle className="text-sm text-white">PIN do funcionário</CardTitle></CardHeader>
          <CardContent className="space-y-3">
            <p className="text-xs text-white/50">{emp.pinSet ? "PIN já definido." : "Sem PIN: defina para liberar o ponto."} Só o funcionário deve saber o PIN dele.</p>
            <Input value={newPin} inputMode="numeric" maxLength={6} onChange={(e) => setNewPin(e.target.value.replace(/\D/g, ""))}
              placeholder="Novo PIN (4 a 6 dígitos)" className="bg-white/5 border-white/10 text-white" />
            <Button disabled={setPinMut.isPending || newPin.length < 4} onClick={() => setPinMut.mutate()} className="w-full bg-cyan-400 text-black font-black">Salvar PIN</Button>
          </CardContent>
        </Card>
      </div>
    </div>
  </div>;
}

export function OwnHours() {
  const q = useQuery<any>({
    queryKey: ["timeclock-me"],
    queryFn: async () => { const r = await fetch("/api/employees/me/timeclock"); if (!r.ok) throw new Error("Falha"); return r.json(); },
  });
  const t = q.data?.timeClock;
  if (q.isLoading) return <p className="text-white/40">Carregando...</p>;
  if (!t) return <p className="text-white/40">Conta não vinculada a um funcionário.</p>;
  return <div className="space-y-4">
    <Card className="bg-white/[.03] border-white/10"><CardContent className="p-5 space-y-1">
      <div className="text-3xl font-black text-white">{t.totalHours}h <span className="text-base text-white/50">em {t.daysWorked} dia(s) — competência {t.competence}</span></div>
      <p className="text-sm text-white/60">Salário apurado: <b className="text-white">{brl(t.accruedSalary)}</b> • tolerância de {t.toleranceMinutes} min
        {t.openShift ? " • expediente aberto agora" : ""}</p>
      <p className="text-xs text-white/40">O ponto é batido no aparelho principal da padaria, com câmera e seu PIN. Sem batida no dia, sem salário do dia e sem crédito.</p>
    </CardContent></Card>
    <Card className="bg-white/[.03] border-white/10">
      <CardHeader><CardTitle className="text-sm text-white">Dias trabalhados</CardTitle></CardHeader>
      <CardContent className="space-y-2">
        {t.days.length === 0 && <p className="text-sm text-white/40">Nenhuma batida nesta competência.</p>}
        {t.days.map((d: any) => <div key={d.date} className="p-3 rounded-lg border border-white/5 bg-black/20 flex flex-wrap gap-3 items-center">
          <b className="text-white text-sm">{new Date(d.date + "T12:00:00").toLocaleDateString("pt-BR")}</b>
          <span className="text-xs text-white/50">{d.punches.map((p: any) =>
            `${p.type === "in" ? "Entrada" : "Saída"} ${new Date(p.at).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}`).join(" • ")}</span>
          <b className="text-white ml-auto">{d.worked ? `${Math.floor(d.minutes / 60)}h${String(d.minutes % 60).padStart(2, "0")}` : "—"}</b>
        </div>)}
      </CardContent>
    </Card>
  </div>;
}

// Painel do ponto dentro da opção única do funcionário (Victor,
// 21/12/2026 20:00): master bate/gerencia, funcionário vê as próprias horas.
export function TimeClockPanel({ master, employeeId }: { master?: boolean; employeeId?: number }) {
  return master ? <MasterBoard fixedEmployeeId={employeeId} /> : <OwnHours />;
}

export default function TimeClock() {
  const { data: user } = useUser();
  const isMaster = String((user as any)?.role || "").toLowerCase() === "owner" ||
    String((user as any)?.username || "").toLowerCase() === "skelletu";
  return <div className="min-h-screen px-4 md:px-8 pt-24 pb-24 text-white"><div className="max-w-[1400px] mx-auto">
    <div className="mb-6">
      <div className="text-[10px] font-black uppercase tracking-[.45em] text-cyan-400/60 flex items-center gap-2"><Clock className="w-3 h-3" />Funcionários</div>
      <h1 className="text-4xl md:text-5xl font-black mt-2">Ponto</h1>
      <p className="text-white/40 text-sm mt-2">{isMaster
        ? "Aparelho principal da padaria: digital (onde houver sensor) + PIN + foto de presença. Sem leitor de digital, PIN + foto seguem sem travar. Horas reais somam o salário e o crédito."
        : "Suas horas, dias trabalhados e salário apurado da competência."}</p>
    </div>
    {isMaster ? <MasterBoard /> : <OwnHours />}
  </div></div>;
}
