import { useState, useEffect } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  FileText, Printer, Barcode, Terminal, Play, Settings2, Loader2,
  ShieldCheck, History, Download, Eye, Wand2, Search, ExternalLink,
  Info, Lock, RefreshCw, Pencil, Building2, AlertCircle
} from "lucide-react";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { format } from "date-fns";
import { ptBR } from "date-fns/locale";

// ─── helpers visuais ──────────────────────────────────────────────────────────

type FieldOrigin = "cadastro" | "cep" | "cnpj" | "sistema";

const ORIGIN_META: Record<FieldOrigin, { label: string; color: string }> = {
  cadastro: { label: "Do cadastro",          color: "bg-blue-500/10 text-blue-400 border-blue-500/20" },
  cep:      { label: "Via CEP",              color: "bg-emerald-500/10 text-emerald-400 border-emerald-500/20" },
  cnpj:     { label: "Receita Federal",      color: "bg-violet-500/10 text-violet-400 border-violet-500/20" },
  sistema:  { label: "Sistema",              color: "bg-yellow-500/10 text-yellow-400 border-yellow-500/20" },
};

function AutoField({
  label, value, origin, onUnlock,
}: {
  label: string; value: string | number | undefined;
  origin: FieldOrigin; onUnlock?: () => void;
}) {
  const { label: originLabel, color } = ORIGIN_META[origin];
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between">
        <Label className="text-white/30 uppercase font-black text-[10px] tracking-widest">{label}</Label>
        <span className={`text-[9px] font-black uppercase tracking-widest px-2 py-0.5 rounded-full border ${color} flex items-center gap-1`}>
          <Lock className="w-2.5 h-2.5" /> {originLabel}
        </span>
      </div>
      <div className="relative">
        <Input value={value ?? ""} readOnly
          className="bg-black/20 border-white/5 text-white/40 font-bold h-12 rounded-xl cursor-not-allowed pr-10" />
        {onUnlock && (
          <button type="button" onClick={onUnlock} title="Editar manualmente"
            className="absolute right-3 top-1/2 -translate-y-1/2 text-white/20 hover:text-primary transition-colors">
            <Pencil className="w-3.5 h-3.5" />
          </button>
        )}
      </div>
    </div>
  );
}

function ManualField({
  label, value, onChange, placeholder, help, link, linkLabel, type = "text",
}: {
  label: string; value: string; onChange: (v: string) => void;
  placeholder?: string; help: string; link?: string; linkLabel?: string; type?: string;
}) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between">
        <Label className="text-white/60 uppercase font-black text-[10px] tracking-widest">{label}</Label>
        <span className="text-[9px] font-black uppercase tracking-widest px-2 py-0.5 rounded-full border bg-orange-500/10 text-orange-400 border-orange-500/20 flex items-center gap-1">
          <Pencil className="w-2.5 h-2.5" /> Manual
        </span>
      </div>
      <Input type={type} value={value} onChange={e => onChange(e.target.value)} placeholder={placeholder}
        className="bg-black/40 border-white/20 text-white font-bold h-12 rounded-xl focus:border-primary/50 transition-colors" />
      <p className="text-[10px] text-white/30 flex items-start gap-1.5 mt-1 leading-relaxed">
        <Info className="w-3 h-3 flex-shrink-0 mt-0.5 text-orange-400/60" />
        <span>
          {help}{link && (<>{" "}<a href={link} target="_blank" rel="noopener noreferrer"
            className="text-primary/70 underline hover:text-primary inline-flex items-center gap-0.5">
            {linkLabel ?? "Acessar"} <ExternalLink className="w-2.5 h-2.5" />
          </a></>)}
        </span>
      </p>
    </div>
  );
}

// ─── componente principal ─────────────────────────────────────────────────────

const REGIME_LABEL: Record<string, string> = {
  "1": "Simples Nacional",
  "2": "Simples Nacional (Excesso de Sublimite)",
  "3": "Regime Normal (Lucro Presumido / Real)",
};

export default function FiscalConfig() {
  const { toast } = useToast();

  const { data: settings, isLoading } = useQuery<any>({
    queryKey: ["/api/fiscal/settings"],
    refetchOnWindowFocus: true,
    staleTime: 0,
  });

  const { data: history, isLoading: isLoadingHistory } = useQuery<any[]>({
    queryKey: ["/api/fiscal/history"],
  });

  const { data: fiscalLogs = [], isLoading: isLoadingLogs } = useQuery<any[]>({
    queryKey: ["/api/fiscal/logs"],
  });

  const mutation = useMutation({
    mutationFn: async (data: any) => {
      const res = await apiRequest("POST", "/api/fiscal/settings", data);
      return res.json();
    },
    onSuccess: (data) => {
      queryClient.setQueryData(["/api/fiscal/settings"], data);
      queryClient.invalidateQueries({ queryKey: ["/api/fiscal/settings"] });
      toast({ title: "Sucesso", description: "Configurações fiscais salvas." });
    },
  });

  const [formData, setFormData]         = useState<any>(null);
  const [cepLoading, setCepLoading]     = useState(false);
  const [cepFilled, setCepFilled]       = useState(false);
  const [cnpjFetched, setCnpjFetched]   = useState(false);
  const [cnpjLoading, setCnpjLoading]   = useState(false);
  const [cnpjNotFound, setCnpjNotFound] = useState(false);
  const [unlocked, setUnlocked]         = useState<Set<string>>(new Set());

  const unlock = (field: string) => setUnlocked(prev => new Set(Array.from(prev).concat(field)));
  const set    = (field: string, value: any) => setFormData((prev: any) => ({ ...prev, [field]: value }));

  // Inicializa formData quando settings chegam
  if (settings && !formData) {
    setFormData(settings);
    if (settings.logradouro && settings.codigoIbge) {
      setCepFilled(true);
      setCnpjFetched(true);
    }
  }

  // Sincroniza simulacaoReal (pode mudar pelo Caixa)
  if (settings && formData && settings.simulacaoReal !== formData.simulacaoReal) {
    setFormData((prev: any) => ({ ...prev, simulacaoReal: settings.simulacaoReal }));
  }

  // ── Busca CNPJ na Receita Federal (auto ou manual) ──
  const fetchCnpjData = async (cnpjRaw: string) => {
    const cnpjLimpo = cnpjRaw.replace(/\D/g, "");
    if (cnpjLimpo.length !== 14) return;
    setCnpjLoading(true);
    setCnpjNotFound(false);
    try {
      const res  = await fetch(`https://brasilapi.com.br/api/cnpj/v1/${cnpjLimpo}`);
      const data = await res.json();

      if (data.message || !data.razao_social) {
        setCnpjNotFound(true);
        toast({
          title: "⚠️ CNPJ não encontrado na Receita Federal",
          description: "Verifique se o CNPJ está correto ou preencha os campos de endereço manualmente.",
          variant: "destructive",
        });
        return;
      }

      // Formatações
      const cepFmt  = data.cep
        ? data.cep.replace(/^(\d{5})(\d{3})$/, "$1-$2")
        : "";
      const cnpjFmt = data.cnpj
        ? data.cnpj.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, "$1.$2.$3/$4-$5")
        : cnpjRaw;
      const logradouro = [data.descricao_tipo_de_logradouro, data.logradouro]
        .filter(Boolean).join(" ");

      // Regime tributário
      let regime = "3";
      if (data.opcao_pelo_mei)      regime = "1";
      else if (data.opcao_pelo_simples) regime = "1";
      else if (Array.isArray(data.regime_tributario) && data.regime_tributario.length > 0) {
        const ultimo = data.regime_tributario[data.regime_tributario.length - 1];
        const forma  = (ultimo.forma_de_tributacao ?? "").toUpperCase();
        if (forma.includes("SIMPLES")) regime = forma.includes("EXCESSO") ? "2" : "1";
      }

      setFormData((prev: any) => ({
        ...(prev ?? settings),
        razaoSocial:      data.razao_social                             ?? prev?.razaoSocial ?? "",
        nomeFantasia:     (data.nome_fantasia || data.razao_social)     ?? prev?.nomeFantasia ?? "",
        cnpj:             cnpjFmt,
        cep:              cepFmt,
        logradouro:       logradouro                                    || (prev?.logradouro ?? ""),
        numero:           data.numero                                   ?? prev?.numero ?? "",
        bairro:           data.bairro                                   ?? prev?.bairro ?? "",
        municipio:        data.municipio                                ?? prev?.municipio ?? "",
        uf:               data.uf                                       ?? prev?.uf ?? "SP",
        codigoIbge:       data.codigo_municipio_ibge ? String(data.codigo_municipio_ibge) : prev?.codigoIbge ?? "",
        regimeTributario: regime,
      }));
      setCnpjFetched(true);
      setCepFilled(true);
      setCnpjNotFound(false);
      setUnlocked(new Set());

      toast({
        title: "✅ Dados preenchidos automaticamente",
        description: `${data.razao_social} — informações obtidas direto da Receita Federal.`,
      });
    } catch {
      setCnpjNotFound(true);
      toast({
        title: "⚠️ Erro ao consultar a Receita Federal",
        description: "Sem conexão ou serviço indisponível. Preencha os campos manualmente.",
        variant: "destructive",
      });
    } finally {
      setCnpjLoading(false);
    }
  };

  // ── Disparo automático assim que o CNPJ do cadastro estiver disponível ──
  // Só busca se os campos de endereço ainda não estiverem preenchidos
  useEffect(() => {
    if (!settings?.cnpj) return;
    if (settings.bairro && settings.cep && settings.codigoIbge) return; // já tem dados completos
    fetchCnpjData(settings.cnpj);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings?.cnpj]);

  // ── Busca por CEP (manual, para campos não cobertos pelo CNPJ) ──
  const buscarCep = async () => {
    const cep = (formData?.cep || "").replace(/\D/g, "");
    if (cep.length !== 8) {
      toast({ title: "CEP inválido", description: "Digite um CEP com 8 dígitos.", variant: "destructive" });
      return;
    }
    setCepLoading(true);
    try {
      const res  = await fetch(`https://viacep.com.br/ws/${cep}/json/`);
      const data = await res.json();
      if (data.erro) {
        toast({ title: "CEP não encontrado", description: "Verifique o CEP digitado.", variant: "destructive" });
        return;
      }
      setFormData((prev: any) => ({
        ...prev,
        logradouro: data.logradouro || prev.logradouro,
        bairro:     data.bairro     || prev.bairro,
        municipio:  data.localidade || prev.municipio,
        uf:         data.uf         || prev.uf,
        codigoIbge: data.ibge       || prev.codigoIbge,
      }));
      setCepFilled(true);
      toast({ title: "CEP encontrado!", description: "Endereço atualizado automaticamente." });
    } catch {
      toast({ title: "Erro ao buscar CEP", description: "Verifique sua conexão.", variant: "destructive" });
    } finally {
      setCepLoading(false);
    }
  };

  const handleSave = () => mutation.mutate(formData);
  // ── Certificado A1 / tributos / ações fiscais (lote fiscal 18/12) ──
  const [certFile, setCertFile] = useState<File | null>(null);
  const [certSenha, setCertSenha] = useState("");
  const [certLoading, setCertLoading] = useState(false);
  const [inut, setInut] = useState<any>({ modelo: "65", serie: "", numeroInicial: "", numeroFinal: "", justificativa: "" });
  const { data: contingencias = [] } = useQuery<any[]>({ queryKey: ["/api/fiscal/contingencia"] });
  const taxCfg = (() => { try { return JSON.parse(formData?.taxConfig || "{}"); } catch { return {}; } })();
  const setTax = (path: string, value: any) => {
    const cfg = JSON.parse(JSON.stringify(taxCfg));
    const parts = path.split("."); let cur = cfg;
    for (const part of parts.slice(0, -1)) cur = cur[part] = cur[part] || {};
    const last = parts[parts.length - 1];
    if (value === "" || value === null) delete cur[last]; else cur[last] = value;
    set("taxConfig", JSON.stringify(cfg));
  };
  const taxNum = (path: string) => {
    let cur: any = taxCfg; for (const part of path.split(".")) cur = cur?.[part];
    return cur ?? "";
  };
  const uploadCertificado = async () => {
    if (!certFile || !certSenha) { toast({ title: "Certificado", description: "Escolha o arquivo .pfx/.p12 e informe a senha.", variant: "destructive" }); return; }
    setCertLoading(true);
    try {
      const fd = new FormData(); fd.append("certificado", certFile); fd.append("senha", certSenha);
      const res = await fetch("/api/fiscal/certificado", { method: "POST", body: fd, credentials: "include" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || "Falha no upload do certificado");
      queryClient.setQueryData(["/api/fiscal/settings"], data);
      setFormData((prev: any) => ({ ...prev, ...data }));
      setCertFile(null); setCertSenha("");
      toast({ title: "Certificado A1 salvo", description: `Titular: ${data.certificado?.titular || ""} · válido até ${data.certificado?.validoAte?.slice(0, 10) || ""}` });
    } catch (e: any) { toast({ title: "Certificado recusado", description: e.message, variant: "destructive" }); }
    finally { setCertLoading(false); }
  };
  const removerCertificado = async () => {
    if (!window.confirm("Remover o certificado A1 salvo? A emissão real para até enviar outro.")) return;
    const res = await apiRequest("DELETE", "/api/fiscal/certificado");
    const data = await res.json();
    queryClient.setQueryData(["/api/fiscal/settings"], data);
    setFormData((prev: any) => ({ ...prev, ...data }));
    toast({ title: "Certificado removido" });
  };
  const fiscalAction = async (label: string, fn: () => Promise<any>) => {
    try {
      const data = await fn();
      toast({ title: label, description: data?.xMotivo || data?.message || "Concluído." });
      queryClient.invalidateQueries({ queryKey: ["/api/fiscal/history"] });
      queryClient.invalidateQueries({ queryKey: ["/api/fiscal/contingencia"] });
      queryClient.invalidateQueries({ queryKey: ["/api/fiscal/logs"] });
    } catch (e: any) { toast({ title: label, description: e.message, variant: "destructive" }); }
  };
  const consultarDoc = (doc: any) => fiscalAction("Consulta SEFAZ", async () => {
    const res = await apiRequest("GET", `/api/fiscal/nfce/${doc.id}/consulta`); return res.json();
  });
  const cancelarDoc = (doc: any) => {
    const justificativa = window.prompt(`Cancelar NFC-e ${doc.serie}/${doc.numero}. Justificativa (15 a 255 caracteres):`) || "";
    if (justificativa.trim().length < 15) { toast({ title: "Cancelamento", description: "Justificativa precisa de pelo menos 15 caracteres.", variant: "destructive" }); return; }
    fiscalAction("Cancelamento", async () => {
      const res = await apiRequest("POST", `/api/fiscal/nfce/${doc.id}/cancelar`, { justificativa }); return res.json();
    });
  };
  const transmitirContingencias = () => fiscalAction("Contingências", async () => {
    const res = await apiRequest("POST", "/api/fiscal/contingencia/transmitir", {});
    const data = await res.json();
    return { ...data, xMotivo: `${data.total} pendente(s) processada(s).` };
  });
  const inutilizarFaixa = () => fiscalAction("Inutilização", async () => {
    const res = await apiRequest("POST", "/api/fiscal/inutilizar", {
      modelo: inut.modelo, serie: inut.serie ? Number(inut.serie) : undefined,
      numeroInicial: Number(inut.numeroInicial), numeroFinal: Number(inut.numeroFinal || inut.numeroInicial),
      justificativa: inut.justificativa,
    }); return res.json();
  });


  const handleFillFakeData = () => {
    const fakeData = {
      ...formData,
      razaoSocial: "EMPRESA DE TESTES ALEATORIOS LTDA", nomeFantasia: "LOJA VIRTUAL TESTE",
      cnpj: "12.345.678/0001-99", regimeTributario: "1", ambiente: "homologacao",
      serieNfce: 1, inscricaoEstadual: "123456789", uf: "SP", municipio: "SAO PAULO",
      codigoIbge: "3550308", logradouro: "AVENIDA PAULISTA", numero: "1000",
      bairro: "BELA VISTA", cep: "01310-100", ultimoNumeroNfce: 1,
      cscToken: "ABC123DEF456GHI789", cscId: "000001",
    };
    setFormData(fakeData);
    setCnpjFetched(true);
    setCepFilled(true);
    mutation.mutate(fakeData);
    toast({ title: "Dados de Teste Gerados", description: "Campos preenchidos para homologação." });
  };

  // Helpers de lock
  const isRfLocked  = (field: string) => cnpjFetched && !unlocked.has(field) && !!formData?.[field];
  const isCepLocked = (field: string) => !cnpjFetched && cepFilled && !unlocked.has(field) && !!formData?.[field];
  const fieldOrigin = (field: string): FieldOrigin => cnpjFetched ? "cnpj" : "cep";

  if (isLoading) {
    return (
      <div className="flex items-center justify-center min-h-screen">
        <Loader2 className="w-10 h-10 animate-spin text-primary" />
      </div>
    );
  }

  return (
    <div className="p-4 md:p-8 lg:p-12 space-y-8 max-w-[1600px] mx-auto bg-transparent">
      {/* Cabeçalho */}
      <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-6 panel-translucent p-6">
        <div className="flex items-center gap-6">
          <div className="p-3 bg-primary/10 rounded-2xl border border-primary/20">
            <FileText className="w-8 h-8 text-primary" />
          </div>
          <div>
            <h1 className="text-white text-3xl md:text-5xl font-black uppercase italic tracking-tighter leading-none">
              📄 Fiscal / <span className="text-primary">Impressão</span>
            </h1>
            <p className="text-[10px] font-bold text-white/40 uppercase tracking-[0.4em] mt-2">
              Módulo de Gestão Tributária e Hardware
            </p>
          </div>
        </div>
      </div>

      {/* Banner de carregamento automático */}
      {cnpjLoading && (
        <div className="flex items-center gap-3 p-4 rounded-xl border border-violet-500/20 bg-violet-500/5">
          <Loader2 className="w-4 h-4 text-violet-400 animate-spin flex-shrink-0" />
          <p className="text-[11px] text-violet-400/80 font-bold">
            Consultando dados na Receita Federal... Aguarde.
          </p>
        </div>
      )}

      {/* Banner de CNPJ não encontrado */}
      {cnpjNotFound && !cnpjLoading && (
        <div className="flex items-center justify-between gap-3 p-4 rounded-xl border border-orange-500/30 bg-orange-500/5">
          <div className="flex items-center gap-3">
            <AlertCircle className="w-4 h-4 text-orange-400 flex-shrink-0" />
            <p className="text-[11px] text-orange-400/90 font-bold">
              CNPJ não encontrado na Receita Federal — preencha o endereço fiscal manualmente ou verifique se o CNPJ está correto.
            </p>
          </div>
          {formData?.cnpj && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => fetchCnpjData(formData.cnpj)}
              className="flex-shrink-0 h-8 px-3 text-[10px] font-black uppercase tracking-widest border-orange-500/30 text-orange-400 hover:bg-orange-500 hover:text-black transition-all"
            >
              <RefreshCw className="w-3 h-3 mr-1" /> Tentar novamente
            </Button>
          )}
        </div>
      )}

      {/* Legenda */}
      <div className="flex flex-wrap gap-3 px-1">
        {(Object.entries(ORIGIN_META) as [FieldOrigin, { label: string; color: string }][]).map(([key, { label, color }]) => (
          <span key={key} className={`text-[10px] font-bold flex items-center gap-1.5 px-2 py-1 rounded-full border ${color}`}>
            <Lock className="w-2.5 h-2.5" /> {label}
          </span>
        ))}
        <span className="text-[10px] font-bold flex items-center gap-1.5 text-orange-400/70 border border-orange-500/20 bg-orange-500/10 px-2 py-1 rounded-full">
          <Pencil className="w-2.5 h-2.5" /> Preenchimento manual necessário
        </span>
      </div>

      <Tabs defaultValue="config" className="w-full">
        <TabsList className="bg-black/40 border border-white/10 p-1 rounded-xl mb-8 flex-wrap h-auto gap-2">
          <TabsTrigger value="config" className="data-[state=active]:bg-primary data-[state=active]:text-black font-black uppercase italic tracking-widest text-[10px] py-3 px-6 rounded-lg transition-all gap-2">
            <Settings2 className="w-4 h-4" /> Configuração Fiscal
          </TabsTrigger>
          <TabsTrigger value="history" className="data-[state=active]:bg-primary data-[state=active]:text-black font-black uppercase italic tracking-widest text-[10px] py-3 px-6 rounded-lg transition-all gap-2">
            <History className="w-4 h-4" /> Histórico NFC-e
          </TabsTrigger>
          <TabsTrigger value="printers" className="data-[state=active]:bg-primary data-[state=active]:text-black font-black uppercase italic tracking-widest text-[10px] py-3 px-6 rounded-lg transition-all gap-2">
            <Printer className="w-4 h-4" /> Impressoras
          </TabsTrigger>
          <TabsTrigger value="barcode" className="data-[state=active]:bg-primary data-[state=active]:text-black font-black uppercase italic tracking-widest text-[10px] py-3 px-6 rounded-lg transition-all gap-2">
            <Barcode className="w-4 h-4" /> Leitor de Barras
          </TabsTrigger>
          <TabsTrigger value="simulacao" className="data-[state=active]:bg-primary data-[state=active]:text-black font-black uppercase italic tracking-widest text-[10px] py-3 px-6 rounded-lg transition-all gap-2">
            <Play className="w-4 h-4" /> Testes (Simulação)
          </TabsTrigger>
          <TabsTrigger value="logs" className="data-[state=active]:bg-primary data-[state=active]:text-black font-black uppercase italic tracking-widest text-[10px] py-3 px-6 rounded-lg transition-all gap-2">
            <Terminal className="w-4 h-4" /> Logs Fiscais
          </TabsTrigger>
        </TabsList>

        {/* ─── ABA CONFIG ─────────────────────────────────────── */}
        <TabsContent value="config" className="space-y-6">

          <div className="flex justify-end gap-3">
            <Button variant="outline" size="sm" onClick={handleFillFakeData}
              className="bg-primary/10 border-primary/20 text-primary font-black uppercase italic tracking-widest text-[10px] h-10 px-4 gap-2 hover:bg-primary hover:text-black transition-all">
              <Wand2 className="w-4 h-4" /> Modo Teste — Dados Fictícios
            </Button>
            <Button onClick={handleSave} disabled={mutation.isPending}
              className="h-10 px-6 bg-primary text-black font-black uppercase italic tracking-widest text-[10px] rounded-xl hover:bg-primary/90 transition-all">
              {mutation.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : "Salvar Configurações"}
            </Button>
          </div>

          {/* ── Seção 1: Dados da Empresa ── */}
          <Card className="panel-translucent border-white/10">
            <CardHeader className="pb-2">
              <CardTitle className="text-white font-black uppercase italic tracking-tighter text-xl flex items-center gap-3">
                <Building2 className="w-5 h-5 text-violet-400" /> Dados da Empresa
              </CardTitle>
              <CardDescription className="text-white/30 text-[10px] font-bold uppercase tracking-widest">
                {cnpjFetched
                  ? "Preenchido automaticamente pela Receita Federal — clique em ✏️ para corrigir se necessário"
                  : "Pré-preenchido do cadastro — será atualizado automaticamente quando o CNPJ for válido"}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
                {/* Razão Social */}
                {isRfLocked("razaoSocial") && !unlocked.has("razaoSocial") ? (
                  <AutoField label="Razão Social" value={formData?.razaoSocial} origin="cnpj" onUnlock={() => unlock("razaoSocial")} />
                ) : (
                  <div className="space-y-1.5">
                    <Label className="text-white/60 uppercase font-black text-[10px] tracking-widest">Razão Social</Label>
                    <Input value={formData?.razaoSocial || ""} onChange={e => set("razaoSocial", e.target.value)}
                      className="bg-black/40 border-white/20 text-white font-bold h-12 rounded-xl" />
                  </div>
                )}

                {/* Nome Fantasia */}
                {isRfLocked("nomeFantasia") && !unlocked.has("nomeFantasia") ? (
                  <AutoField label="Nome Fantasia" value={formData?.nomeFantasia} origin="cnpj" onUnlock={() => unlock("nomeFantasia")} />
                ) : (
                  <div className="space-y-1.5">
                    <Label className="text-white/60 uppercase font-black text-[10px] tracking-widest">Nome Fantasia</Label>
                    <Input value={formData?.nomeFantasia || ""} onChange={e => set("nomeFantasia", e.target.value)}
                      className="bg-black/40 border-white/20 text-white font-bold h-12 rounded-xl" />
                  </div>
                )}

                {/* CNPJ — sempre do cadastro */}
                {!unlocked.has("cnpj") ? (
                  <AutoField label="CNPJ" value={formData?.cnpj} origin="cadastro" onUnlock={() => unlock("cnpj")} />
                ) : (
                  <div className="space-y-1.5">
                    <Label className="text-white/60 uppercase font-black text-[10px] tracking-widest">CNPJ</Label>
                    <Input value={formData?.cnpj || ""} onChange={e => set("cnpj", e.target.value)}
                      className="bg-black/40 border-white/20 text-white font-bold h-12 rounded-xl" />
                  </div>
                )}
              </div>
            </CardContent>
          </Card>

          {/* ── Seção 2: Regime e Ambiente ── */}
          <Card className="panel-translucent border-white/10">
            <CardHeader className="pb-2">
              <CardTitle className="text-white font-black uppercase italic tracking-tighter text-xl flex items-center gap-3">
                <Settings2 className="w-5 h-5 text-orange-400" /> Regime Tributário e Ambiente
              </CardTitle>
              <CardDescription className="text-white/30 text-[10px] font-bold uppercase tracking-widest">
                {cnpjFetched ? "Regime detectado automaticamente pela Receita Federal" : "Escolha conforme o registro da empresa"}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">

                {/* Regime Tributário */}
                {isRfLocked("regimeTributario") && !unlocked.has("regimeTributario") ? (
                  <AutoField
                    label="Regime Tributário"
                    value={REGIME_LABEL[formData?.regimeTributario] ?? formData?.regimeTributario}
                    origin="cnpj"
                    onUnlock={() => unlock("regimeTributario")}
                  />
                ) : (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <Label className="text-white/60 uppercase font-black text-[10px] tracking-widest">Regime Tributário</Label>
                      <span className="text-[9px] font-black uppercase tracking-widest px-2 py-0.5 rounded-full border bg-orange-500/10 text-orange-400 border-orange-500/20 flex items-center gap-1">
                        <Pencil className="w-2.5 h-2.5" /> Manual
                      </span>
                    </div>
                    <Select value={formData?.regimeTributario} onValueChange={v => set("regimeTributario", v)}>
                      <SelectTrigger className="bg-black/40 border-white/20 text-white font-bold h-12 rounded-xl">
                        <SelectValue placeholder="Selecione" />
                      </SelectTrigger>
                      <SelectContent className="bg-zinc-900 border-white/10 text-white font-bold">
                        <SelectItem value="1">1 — Simples Nacional</SelectItem>
                        <SelectItem value="2">2 — Simples Nacional (Excesso de Sublimite)</SelectItem>
                        <SelectItem value="3">3 — Regime Normal (Lucro Presumido/Real)</SelectItem>
                      </SelectContent>
                    </Select>
                    <p className="text-[10px] text-white/30 flex items-start gap-1.5 leading-relaxed">
                      <Info className="w-3 h-3 flex-shrink-0 mt-0.5 text-orange-400/60" />
                      Consulte no{" "}
                      <a href="https://solucoes.receita.fazenda.gov.br/Servicos/cnpjreva/Cnpjreva_Solicitacao.asp"
                        target="_blank" rel="noopener noreferrer"
                        className="text-primary/70 underline hover:text-primary inline-flex items-center gap-0.5">
                        Cartão CNPJ <ExternalLink className="w-2.5 h-2.5" />
                      </a> ou com seu contador.
                    </p>
                  </div>
                )}

                {/* Ambiente */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <Label className="text-white/60 uppercase font-black text-[10px] tracking-widest">Ambiente NFC-e</Label>
                    <span className="text-[9px] font-black uppercase tracking-widest px-2 py-0.5 rounded-full border bg-orange-500/10 text-orange-400 border-orange-500/20 flex items-center gap-1">
                      <Pencil className="w-2.5 h-2.5" /> Manual
                    </span>
                  </div>
                  <Select value={formData?.ambiente} onValueChange={v => set("ambiente", v)}>
                    <SelectTrigger className="bg-black/40 border-white/20 text-white font-bold h-12 rounded-xl">
                      <SelectValue placeholder="Selecione" />
                    </SelectTrigger>
                    <SelectContent className="bg-zinc-900 border-white/10 text-white font-bold">
                      <SelectItem value="homologacao">🧪 Homologação — testes, sem valor fiscal</SelectItem>
                      <SelectItem value="producao">✅ Produção — emissão real, válida juridicamente</SelectItem>
                    </SelectContent>
                  </Select>
                  <p className="text-[10px] text-white/30 flex items-start gap-1.5 leading-relaxed">
                    <Info className="w-3 h-3 flex-shrink-0 mt-0.5 text-orange-400/60" />
                    Use <strong className="text-white/40">Homologação</strong> nos testes. Mude para{" "}
                    <strong className="text-white/40">Produção</strong> somente quando validado.
                  </p>
                </div>

                {/* Inscrição Estadual — sempre manual */}
                <ManualField
                  label="Inscrição Estadual"
                  value={formData?.inscricaoEstadual || ""}
                  onChange={v => set("inscricaoEstadual", v)}
                  placeholder="Ex: 123456789"
                  help="Consta no Cartão CNPJ emitido pela Receita Federal ou no certificado de inscrição estadual da SEFAZ do seu estado."
                  link="https://solucoes.receita.fazenda.gov.br/Servicos/cnpjreva/Cnpjreva_Solicitacao.asp"
                  linkLabel="Emitir Cartão CNPJ"
                />
              </div>
            </CardContent>
          </Card>

          {/* ── Seção 3: Endereço Fiscal ── */}
          <Card className="panel-translucent border-white/10">
            <CardHeader className="pb-2">
              <CardTitle className="text-white font-black uppercase italic tracking-tighter text-xl flex items-center gap-3">
                <Search className="w-5 h-5 text-emerald-400" /> Endereço Fiscal
              </CardTitle>
              <CardDescription className="text-white/30 text-[10px] font-bold uppercase tracking-widest">
                {cnpjFetched
                  ? "Endereço obtido automaticamente pela Receita Federal"
                  : "Digite o CEP e clique em 🔍 para preencher automaticamente"}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-6">
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
                {/* CEP */}
                {isRfLocked("cep") && !unlocked.has("cep") ? (
                  <AutoField label="CEP" value={formData?.cep} origin="cnpj" onUnlock={() => unlock("cep")} />
                ) : (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <Label className="text-white/60 uppercase font-black text-[10px] tracking-widest">CEP</Label>
                      <span className="text-[9px] font-black uppercase tracking-widest px-2 py-0.5 rounded-full border bg-orange-500/10 text-orange-400 border-orange-500/20 flex items-center gap-1">
                        <Pencil className="w-2.5 h-2.5" /> Manual
                      </span>
                    </div>
                    <div className="flex gap-2">
                      <Input value={formData?.cep || ""}
                        onChange={e => { set("cep", e.target.value); setCepFilled(false); }}
                        onKeyDown={e => e.key === "Enter" && buscarCep()}
                        placeholder="00000-000" maxLength={9}
                        className="bg-black/40 border-white/20 text-white font-bold h-12 rounded-xl flex-1" />
                      <Button type="button" onClick={buscarCep} disabled={cepLoading}
                        className="h-12 px-3 bg-emerald-500/10 border border-emerald-500/20 text-emerald-400 hover:bg-emerald-500 hover:text-black transition-all rounded-xl"
                        title="Buscar endereço pelo CEP">
                        {cepLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Search className="w-4 h-4" />}
                      </Button>
                    </div>
                    <p className="text-[10px] text-white/30 flex items-start gap-1.5 leading-relaxed">
                      <Info className="w-3 h-3 flex-shrink-0 mt-0.5 text-orange-400/60" />
                      Não sabe o CEP?{" "}
                      <a href="https://buscacepinter.correios.com.br/app/endereco/index.php" target="_blank" rel="noopener noreferrer"
                        className="text-primary/70 underline hover:text-primary inline-flex items-center gap-0.5">
                        Correios <ExternalLink className="w-2.5 h-2.5" />
                      </a>
                    </p>
                  </div>
                )}

                {/* Número — sempre manual */}
                <ManualField label="Número" value={formData?.numero || ""} onChange={v => set("numero", v)}
                  placeholder="Ex: 1000"
                  help="O número do imóvel não está disponível pela API — informe manualmente." />

                {/* Logradouro */}
                {(isRfLocked("logradouro") || isCepLocked("logradouro")) && !unlocked.has("logradouro") ? (
                  <AutoField label="Logradouro" value={formData?.logradouro} origin={fieldOrigin("logradouro")} onUnlock={() => unlock("logradouro")} />
                ) : (
                  <div className="space-y-1.5">
                    <Label className="text-white/40 uppercase font-black text-[10px] tracking-widest">Logradouro</Label>
                    <Input value={formData?.logradouro || ""} onChange={e => set("logradouro", e.target.value)}
                      placeholder="Preenchido automaticamente"
                      className="bg-black/40 border-white/10 text-white/60 font-bold h-12 rounded-xl border-dashed" />
                  </div>
                )}

                {/* Bairro */}
                {(isRfLocked("bairro") || isCepLocked("bairro")) && !unlocked.has("bairro") ? (
                  <AutoField label="Bairro" value={formData?.bairro} origin={fieldOrigin("bairro")} onUnlock={() => unlock("bairro")} />
                ) : (
                  <div className="space-y-1.5">
                    <Label className="text-white/40 uppercase font-black text-[10px] tracking-widest">Bairro</Label>
                    <Input value={formData?.bairro || ""} onChange={e => set("bairro", e.target.value)}
                      placeholder="Preenchido automaticamente"
                      className="bg-black/40 border-white/10 text-white/60 font-bold h-12 rounded-xl border-dashed" />
                  </div>
                )}
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
                {/* Município */}
                {(isRfLocked("municipio") || isCepLocked("municipio")) && !unlocked.has("municipio") ? (
                  <AutoField label="Município" value={formData?.municipio} origin={fieldOrigin("municipio")} onUnlock={() => unlock("municipio")} />
                ) : (
                  <div className="space-y-1.5">
                    <Label className="text-white/40 uppercase font-black text-[10px] tracking-widest">Município</Label>
                    <Input value={formData?.municipio || ""} onChange={e => set("municipio", e.target.value)}
                      placeholder="Preenchido automaticamente"
                      className="bg-black/40 border-white/10 text-white/60 font-bold h-12 rounded-xl border-dashed" />
                  </div>
                )}

                {/* UF */}
                {(isRfLocked("uf") || isCepLocked("uf")) && !unlocked.has("uf") ? (
                  <AutoField label="UF" value={formData?.uf} origin={fieldOrigin("uf")} onUnlock={() => unlock("uf")} />
                ) : (
                  <div className="space-y-1.5">
                    <Label className="text-white/40 uppercase font-black text-[10px] tracking-widest">UF</Label>
                    <Select value={formData?.uf} onValueChange={v => set("uf", v)}>
                      <SelectTrigger className="bg-black/40 border-white/10 text-white/60 font-bold h-12 rounded-xl border-dashed">
                        <SelectValue placeholder="Preenchido automaticamente" />
                      </SelectTrigger>
                      <SelectContent className="bg-zinc-900 border-white/10 text-white font-bold">
                        {["AC","AL","AP","AM","BA","CE","DF","ES","GO","MA","MT","MS","MG","PA","PB","PR","PE","PI","RJ","RN","RS","RO","RR","SC","SP","SE","TO"].map(uf => (
                          <SelectItem key={uf} value={uf}>{uf}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                )}

                {/* Código IBGE */}
                {(isRfLocked("codigoIbge") || isCepLocked("codigoIbge")) && !unlocked.has("codigoIbge") ? (
                  <AutoField label="Código IBGE" value={formData?.codigoIbge} origin={fieldOrigin("codigoIbge")} onUnlock={() => unlock("codigoIbge")} />
                ) : (
                  <ManualField label="Código IBGE" value={formData?.codigoIbge || ""} onChange={v => set("codigoIbge", v)}
                    placeholder="Preenchido automaticamente (ex: 3550308)"
                    help="Preenchido automaticamente pelo CNPJ ou CEP. Se precisar manualmente:"
                    link="https://www.ibge.gov.br/explica/codigos-dos-municipios.php"
                    linkLabel="Tabela IBGE" />
                )}
              </div>

              {!cnpjFetched && !cepFilled && (
                <div className="flex items-center gap-3 p-4 rounded-xl border border-emerald-500/20 bg-emerald-500/5">
                  <RefreshCw className="w-4 h-4 text-emerald-400 flex-shrink-0" />
                  <p className="text-[11px] text-emerald-400/80 font-bold">
                    Digite o CEP acima e clique em 🔍 para preencher logradouro, bairro, município, UF e código IBGE.
                  </p>
                </div>
              )}
            </CardContent>
          </Card>

          {/* ── Seção 4: CSC ── */}
          <Card className="panel-translucent border-white/10">
            <CardHeader className="pb-2">
              <CardTitle className="text-white font-black uppercase italic tracking-tighter text-xl flex items-center gap-3">
                <Lock className="w-5 h-5 text-orange-400" /> Credenciais NFC-e (CSC)
              </CardTitle>
              <CardDescription className="text-white/30 text-[10px] font-bold uppercase tracking-widest">
                Obtidos no portal da SEFAZ do seu estado — não disponíveis pela Receita Federal
              </CardDescription>
            </CardHeader>
            <CardContent>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                <ManualField label="CSC Token" type="password" value={formData?.cscToken === "***" ? "" : (formData?.cscToken || "")} onChange={v => set("cscToken", v)}
                  placeholder={formData?.hasCscToken ? "•••••••• (salvo — digite só para trocar)" : "Ex: 0123456789ABCDEF"}
                  help='Gerado no portal da SEFAZ do seu estado ao credenciar o CNPJ para NFC-e. Pesquise: "credenciamento CSC NFC-e [seu estado]" ou acesse o portal nacional:'
                  link="https://www.nfe.fazenda.gov.br/portal/principal.aspx"
                  linkLabel="Portal NF-e Nacional" />
                <ManualField label="CSC ID" value={formData?.cscId || ""} onChange={v => set("cscId", v)}
                  placeholder="Ex: 000001"
                  help="Número sequencial gerado junto com o CSC Token no portal da SEFAZ. Geralmente é 000001 para o primeiro credenciamento." />
              </div>
            </CardContent>
          </Card>

          {/* ── Seção 4B: Certificado A1 ── */}
          <Card className="panel-translucent border-white/10">
            <CardHeader className="pb-2">
              <CardTitle className="text-white font-black uppercase italic tracking-tighter text-xl flex items-center gap-3">
                <ShieldCheck className="w-5 h-5 text-emerald-400" /> Certificado Digital A1
              </CardTitle>
              <CardDescription className="text-white/30 text-[10px] font-bold uppercase tracking-widest">
                Arquivo .pfx/.p12 + senha — validado no servidor, nunca exibido de volta
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {formData?.hasCertificadoA1 ? (
                <div className={`p-4 rounded-xl border text-xs font-bold ${formData.certificadoExpirado ? "border-red-500/30 bg-red-500/5 text-red-300" : (formData.certificadoDiasRestantes ?? 99) < 30 ? "border-yellow-500/30 bg-yellow-500/5 text-yellow-200" : "border-emerald-500/20 bg-emerald-500/5 text-emerald-300"}`}>
                  Certificado salvo{formData.certificadoTitular ? `: ${formData.certificadoTitular}` : ""}
                  {formData.certificadoValidade ? ` · válido até ${String(formData.certificadoValidade).slice(0, 10)} (${formData.certificadoDiasRestantes} dias)` : ""}
                  {formData.certificadoExpirado ? " · EXPIRADO — renove e envie o novo" : ""}
                </div>
              ) : (
                <div className="p-4 rounded-xl border border-yellow-500/20 bg-yellow-500/5 text-xs font-bold text-yellow-200">
                  Nenhum certificado A1 salvo — emissão real e contingência offline ficam bloqueadas.
                </div>
              )}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                <div className="space-y-1.5">
                  <Label className="text-white/60 uppercase font-black text-[10px] tracking-widest">Arquivo .pfx / .p12</Label>
                  <Input type="file" accept=".pfx,.p12" onChange={e => setCertFile(e.target.files?.[0] || null)}
                    className="bg-black/40 border-white/20 text-white font-bold h-12 rounded-xl" />
                </div>
                <ManualField label="Senha do certificado" type="password" value={certSenha} onChange={setCertSenha}
                  placeholder="Senha do A1" help="Usada só para abrir e validar o arquivo; fica guardada no servidor e nunca volta para a tela." />
              </div>
              <div className="flex gap-3">
                <Button type="button" onClick={uploadCertificado} disabled={certLoading} className="h-11 px-6 bg-emerald-500 text-black font-black uppercase tracking-widest rounded-xl">
                  {certLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : "Enviar e validar certificado"}
                </Button>
                {formData?.hasCertificadoA1 && (
                  <Button type="button" variant="outline" onClick={removerCertificado} className="h-11 px-6 border-red-500/40 text-red-300 font-black uppercase tracking-widest rounded-xl">Remover</Button>
                )}
              </div>
            </CardContent>
          </Card>

          {/* ── Seção 4C: Tributos configuráveis ── */}
          <Card className="panel-translucent border-white/10">
            <CardHeader className="pb-2">
              <CardTitle className="text-white font-black uppercase italic tracking-tighter text-xl flex items-center gap-3">
                <Settings2 className="w-5 h-5 text-violet-400" /> Tributos (padrão da empresa)
              </CardTitle>
              <CardDescription className="text-white/30 text-[10px] font-bold uppercase tracking-widest">
                Definidos com o contador — o sistema não inventa alíquota. Produto pode sobrescrever.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
                <ManualField label="CSOSN (Simples)" value={taxNum("icms.csosn")} onChange={v => setTax("icms.csosn", v)} placeholder="Ex: 102, 400, 500" help="Código de situação do ICMS no Simples Nacional." />
                <ManualField label="CST ICMS (Regime Normal)" value={taxNum("icms.cst")} onChange={v => setTax("icms.cst", v)} placeholder="Ex: 00, 20, 40, 60" help="Só para CRT 3." />
                <ManualField label="Alíquota ICMS %" type="number" value={taxNum("icms.aliquota")} onChange={v => setTax("icms.aliquota", v === "" ? "" : Number(v))} placeholder="Ex: 18" help="Percentual, quando o CST/CSOSN tributa." />
                <ManualField label="CST PIS" value={taxNum("pis.cst")} onChange={v => setTax("pis.cst", v)} placeholder="Ex: 49" help="Conforme orientação do contador." />
                <ManualField label="Alíquota PIS %" type="number" value={taxNum("pis.aliquota")} onChange={v => setTax("pis.aliquota", v === "" ? "" : Number(v))} placeholder="Ex: 0" help="Zero só se for o caso — explícito." />
                <ManualField label="CST COFINS" value={taxNum("cofins.cst")} onChange={v => setTax("cofins.cst", v)} placeholder="Ex: 49" help="Conforme orientação do contador." />
                <ManualField label="Alíquota COFINS %" type="number" value={taxNum("cofins.aliquota")} onChange={v => setTax("cofins.aliquota", v === "" ? "" : Number(v))} placeholder="Ex: 0" help="Zero só se for o caso — explícito." />
                <ManualField label="Alíquota FCP %" type="number" value={taxNum("icms.fcpAliquota")} onChange={v => setTax("icms.fcpAliquota", v === "" ? "" : Number(v))} placeholder="Se houver" help="Fundo de Combate à Pobreza, quando aplicável." />
                <ManualField label="Tributos aprox. % (Lei 12.741)" type="number" value={taxNum("totTrib.federal")} onChange={v => setTax("totTrib.federal", v === "" ? "" : Number(v))} placeholder="Tabela IBPT" help="Percentual aproximado p/ vTotTrib/infCpl. Sem preencher, não sai no XML." />
                <ManualField label="Série de contingência" type="number" value={formData?.serieContingencia ?? ""} onChange={v => set("serieContingencia", v === "" ? null : Number(v))} placeholder="Ex: 2" help="Série própria p/ contingência offline (recomendado por terminal)." />
                <ManualField label="Série NF-e 55" type="number" value={formData?.serieNfe ?? 1} onChange={v => set("serieNfe", Number(v))} placeholder="1" help="Numeração da NF-e modelo 55 é separada da NFC-e." />
              </div>
              <p className="text-[10px] text-white/30 mt-4">Salve com o botão abaixo. NCM/CFOP/CEST e alíquotas por produto ficam no cadastro do produto.</p>
            </CardContent>
          </Card>

          {/* ── Seção 5: Numeração — sistema gerencia ── */}
          <Card className="panel-translucent border-white/10">
            <CardHeader className="pb-2">
              <CardTitle className="text-white font-black uppercase italic tracking-tighter text-xl flex items-center gap-3">
                <RefreshCw className="w-5 h-5 text-yellow-400" /> Numeração NFC-e
              </CardTitle>
              <CardDescription className="text-white/30 text-[10px] font-bold uppercase tracking-widest">
                Controlado automaticamente pelo sistema — não altere
              </CardDescription>
            </CardHeader>
            <CardContent>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                <AutoField label="Série NFC-e" value={formData?.serieNfce ?? 1} origin="sistema" />
                <div className="space-y-1.5">
                  <AutoField label="Último Número NFC-e Emitido" value={formData?.ultimoNumeroNfce ?? 0} origin="sistema" />
                  <p className="text-[10px] text-white/20 flex items-center gap-1.5 mt-1">
                    <RefreshCw className="w-3 h-3 text-yellow-400/50" />
                    Incrementado a cada NFC-e emitida com sucesso.
                  </p>
                </div>
              </div>
            </CardContent>
          </Card>

          <div className="flex justify-end">
            <Button onClick={handleSave} disabled={mutation.isPending}
              className="h-12 px-10 bg-primary text-black font-black uppercase italic tracking-widest rounded-xl hover:bg-primary/90 transition-all">
              {mutation.isPending ? <Loader2 className="w-5 h-5 animate-spin" /> : "Salvar Configurações"}
            </Button>
          </div>
        </TabsContent>

        {/* ─── ABA IMPRESSORAS ─────────────────────────────────── */}
        <TabsContent value="printers">
          <Card className="panel-translucent border-white/10">
            <CardHeader>
              <CardTitle className="text-white font-black uppercase italic tracking-tighter text-2xl flex items-center gap-3">
                <Printer className="w-6 h-6 text-primary" /> Impressoras
              </CardTitle>
              <CardDescription className="text-white/40 uppercase font-bold text-[10px] tracking-widest">
                Estado do gateway local de impressão
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="rounded-xl border border-orange-500/20 bg-orange-500/5 p-5">
                <div className="flex items-center justify-between">
                  <div>
                    <p className="font-black uppercase text-white">Gateway Windows</p>
                    <p className="text-xs text-white/40 mt-1">A impressão física depende do aplicativo Windows conectado.</p>
                  </div>
                  <Badge className="bg-orange-500/10 text-orange-400 border-orange-500/20">OFFLINE</Badge>
                </div>
              </div>
              <Button type="button" variant="outline" disabled className="border-white/10 text-white/40">
                <Printer className="w-4 h-4 mr-2" /> Testar impressão
              </Button>
            </CardContent>
          </Card>
        </TabsContent>

        {/* ─── ABA LEITOR ────────────────────────────────────── */}
        <TabsContent value="barcode">
          <Card className="panel-translucent border-white/10">
            <CardHeader>
              <CardTitle className="text-white font-black uppercase italic tracking-tighter text-2xl flex items-center gap-3">
                <Barcode className="w-6 h-6 text-primary" /> Leitor de Barras
              </CardTitle>
              <CardDescription className="text-white/40 uppercase font-bold text-[10px] tracking-widest">
                Diagnóstico seguro do fluxo de leitura
              </CardDescription>
            </CardHeader>
            <CardContent>
              <div className="rounded-xl border border-white/10 bg-black/20 p-5">
                <p className="text-sm font-bold text-white">Leitor pronto para receber EAN/GTIN.</p>
                <p className="text-xs text-white/40 mt-2">A busca e o cadastro permanecem integrados ao Estoque. Nenhum produto é alterado durante o teste.</p>
                <div className="mt-4 flex items-center gap-2">
                  <Badge className="bg-primary/10 text-primary border-primary/20">WEB</Badge>
                  <span className="text-xs text-white/40">Use o leitor do Estoque para localizar o produto por código.</span>
                </div>
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        {/* ─── ABA SIMULAÇÃO ─────────────────────────────────── */}
        <TabsContent value="simulacao">
          <Card className="panel-translucent border-white/10">
            <CardHeader>
              <CardTitle className="text-white font-black uppercase italic tracking-tighter text-2xl flex items-center gap-3">
                <Play className="w-6 h-6 text-primary" /> Testes de Simulação
              </CardTitle>
              <CardDescription className="text-white/40 uppercase font-bold text-[10px] tracking-widest">
                Ambiente seguro, sem emissão fiscal real
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="rounded-xl border border-blue-500/20 bg-blue-500/5 p-5">
                <p className="font-black text-blue-300 uppercase">Homologação</p>
                <p className="text-xs text-white/50 mt-1">A configuração atual deve permanecer em Homologação durante testes. A emissão real só deve ocorrer após a configuração fiscal estar completa.</p>
              </div>
              <div className="rounded-xl border border-white/10 p-4 text-xs text-white/50">
                Fluxo previsto: Caixa → Venda → Fiscal → Histórico. Esta aba é informativa; nenhum teste foi executado e nenhuma venda foi criada. A emissão permanece bloqueada até completar os dados fiscais e credenciais da SEFAZ.
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        {/* ─── ABA LOGS ──────────────────────────────────────── */}
        <TabsContent value="logs">
          <Card className="panel-translucent border-white/10">
            <CardHeader>
              <CardTitle className="text-white font-black uppercase italic tracking-tighter text-2xl flex items-center gap-3">
                <Terminal className="w-6 h-6 text-primary" /> Logs Fiscais
              </CardTitle>
              <CardDescription className="text-white/40 uppercase font-bold text-[10px] tracking-widest">
                Eventos registrados pelo módulo fiscal
              </CardDescription>
            </CardHeader>
            <CardContent>
              {isLoadingLogs ? (
                <div className="flex justify-center p-12"><Loader2 className="w-8 h-8 animate-spin text-primary" /></div>
              ) : fiscalLogs.length === 0 ? (
                <div className="rounded-xl border border-white/10 p-12 text-center text-white/30 font-bold uppercase tracking-widest">
                  Nenhum log fiscal registrado
                </div>
              ) : (
                <div className="rounded-xl border border-white/10 overflow-hidden">
                  <Table>
                    <TableHeader className="bg-black/40">
                      <TableRow>
                        <TableHead>Data/Hora</TableHead><TableHead>Evento</TableHead><TableHead>Detalhes</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {fiscalLogs.map((log: any, i: number) => (
                        <TableRow key={log.id ?? i} className="border-white/10">
                          <TableCell className="text-xs text-white/60">{log.createdAt ? format(new Date(log.createdAt), "dd/MM/yyyy HH:mm", { locale: ptBR }) : "-"}</TableCell>
                          <TableCell className="text-xs font-bold text-primary">{log.type ?? log.event ?? "Evento fiscal"}</TableCell>
                          <TableCell className="text-xs text-white/50">{log.message ?? log.details ?? JSON.stringify(log)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* ─── ABA HISTÓRICO ─────────────────────────────────── */}
        <TabsContent value="history">
          <Card className="panel-translucent border-white/10">
            <CardHeader>
              <CardTitle className="text-white font-black uppercase italic tracking-tighter text-2xl flex items-center gap-3">
                <History className="w-6 h-6 text-primary" /> Histórico de Emissões
              </CardTitle>
              <CardDescription className="text-white/40 uppercase font-bold text-[10px] tracking-widest">Lista de todas as NFC-e emitidas</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {contingencias.length > 0 && (
                <div className="flex flex-wrap items-center gap-3 p-4 rounded-xl border border-yellow-500/30 bg-yellow-500/5">
                  <span className="text-xs font-black text-yellow-200 uppercase tracking-widest">
                    {contingencias.length} NFC-e em contingência aguardando transmissão
                  </span>
                  <Button type="button" onClick={transmitirContingencias} className="h-9 px-4 bg-yellow-400 text-black font-black uppercase tracking-widest rounded-lg">Transmitir agora</Button>
                </div>
              )}
              <div className="grid grid-cols-2 md:grid-cols-6 gap-3 p-4 rounded-xl border border-white/10">
                <Input placeholder="Modelo (65/55)" value={inut.modelo} onChange={e => setInut({ ...inut, modelo: e.target.value })} className="bg-black/40 border-white/20 text-white h-10 rounded-lg" />
                <Input placeholder="Série" type="number" value={inut.serie} onChange={e => setInut({ ...inut, serie: e.target.value })} className="bg-black/40 border-white/20 text-white h-10 rounded-lg" />
                <Input placeholder="Nº inicial" type="number" value={inut.numeroInicial} onChange={e => setInut({ ...inut, numeroInicial: e.target.value })} className="bg-black/40 border-white/20 text-white h-10 rounded-lg" />
                <Input placeholder="Nº final" type="number" value={inut.numeroFinal} onChange={e => setInut({ ...inut, numeroFinal: e.target.value })} className="bg-black/40 border-white/20 text-white h-10 rounded-lg" />
                <Input placeholder="Justificativa (15+ caracteres)" value={inut.justificativa} onChange={e => setInut({ ...inut, justificativa: e.target.value })} className="bg-black/40 border-white/20 text-white h-10 rounded-lg md:col-span-1" />
                <Button type="button" variant="outline" onClick={inutilizarFaixa} className="h-10 border-orange-500/40 text-orange-300 font-black uppercase tracking-widest rounded-lg">Inutilizar faixa</Button>
              </div>
              {isLoadingHistory ? (
                <div className="flex justify-center p-12"><Loader2 className="w-8 h-8 animate-spin text-primary" /></div>
              ) : (
                <div className="rounded-xl border border-white/10 overflow-hidden">
                  <Table>
                    <TableHeader className="bg-black/40">
                      <TableRow className="border-white/10 hover:bg-white/5">
                        <TableHead className="text-white/40 uppercase font-black text-[10px] tracking-widest">Data/Hora</TableHead>
                        <TableHead className="text-white/40 uppercase font-black text-[10px] tracking-widest">Número</TableHead>
                        <TableHead className="text-white/40 uppercase font-black text-[10px] tracking-widest">Chave de Acesso</TableHead>
                        <TableHead className="text-white/40 uppercase font-black text-[10px] tracking-widest">Valor</TableHead>
                        <TableHead className="text-white/40 uppercase font-black text-[10px] tracking-widest">Status</TableHead>
                        <TableHead className="text-white/40 uppercase font-black text-[10px] tracking-widest text-right">Ações</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {history?.map((doc) => (
                        <TableRow key={doc.id} className="border-white/10 hover:bg-white/5 transition-colors">
                          <TableCell className="text-white font-bold text-xs">
                            {doc.dataEmissao ? format(new Date(doc.dataEmissao), "dd/MM/yyyy HH:mm", { locale: ptBR }) : "-"}
                          </TableCell>
                          <TableCell className="text-white font-black italic">{doc.serie}/{doc.numero}</TableCell>
                          <TableCell className="text-white/60 font-mono text-[10px] break-all" title={doc.chaveAcesso}>{String(doc.chaveAcesso||"").replace(/(.{4})/g,"$1 ").trim()}</TableCell>
                          <TableCell className="text-primary font-black">R$ {(doc.valorTotal / 100).toFixed(2)}</TableCell>
                          <TableCell>
                            <Badge className={
                              doc.status === "authorized" ? "bg-primary/20 text-primary border-primary/20" :
                              doc.status === "contingency_pending" ? "bg-yellow-500/20 text-yellow-300 border-yellow-500/20" :
                              (doc.status === "simulated" || doc.status === "simulation") ? "bg-blue-500/20 text-blue-400 border-blue-500/20" :
                              "bg-red-500/20 text-red-500 border-red-500/20"
                            }>
                              {doc.status === "authorized" ? "AUTORIZADO" :
                               doc.status === "contingency_pending" ? "CONTINGÊNCIA" :
                               doc.status === "cancelled" ? "CANCELADO" :
                               doc.status === "denied" ? "DENEGADO" :
                               doc.status === "pending_consulta" ? "CONSULTAR" :
                               (doc.status === "simulated" || doc.status === "simulation") ? "SIMULADO" : "REJEITADO"}
                            </Badge>
                          </TableCell>
                          <TableCell className="text-right">
                            <div className="flex justify-end gap-2">
                              <Button size="sm" variant="outline" title="Consultar protocolo na SEFAZ" onClick={() => consultarDoc(doc)} className="h-8 border-white/10 hover:bg-primary hover:text-black text-[10px] font-black uppercase">Consultar</Button>
                              {doc.status === "authorized" && (
                                <Button size="sm" variant="outline" title="Cancelar por evento SEFAZ" onClick={() => cancelarDoc(doc)} className="h-8 border-red-500/40 text-red-300 hover:bg-red-500 hover:text-white text-[10px] font-black uppercase">Cancelar</Button>
                              )}
                            </div>
                          </TableCell>
                        </TableRow>
                      ))}
                      {(!history || history.length === 0) && (
                        <TableRow>
                          <TableCell colSpan={6} className="text-center py-12 text-white/20 font-bold uppercase tracking-widest">Nenhum documento encontrado</TableCell>
                        </TableRow>
                      )}
                    </TableBody>
                  </Table>
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  );
}
