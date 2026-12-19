import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { Loader2, PauseCircle, PlayCircle, Printer, Trash2 } from "lucide-react";
import { cashierApi } from "@/features/cashier/cashier-api";
import { centsToInput, discountAmountCents, formatBRL, parseBRLToCents } from "@/features/cashier/money";
import type {
  CashierSettings, DenominationCount, DiscountDraft, DrawerMovementKind,
  PaperProfileId, PrinterSettings, PrintTransportKind, ShiftReport, SuspendedSale,
} from "@/features/cashier/types";
import { DenominationCounter } from "@/components/cashier/DenominationCounter";
import {
  PAPER_PROFILE_LIST, buildDrawerMovementReceipt, buildShiftReportDocument,
  denominationBreakdown, emptyDenominationCounts, normalizePrinterSettings,
  printDocumentWithQueue, printTransportAvailability, resolvePrinterSettings,
  type PrintDocument,
} from "@/lib/print-system";

const shell = "bg-zinc-950 border-white/10 text-white rounded-2xl";
const titleCls = "uppercase italic font-black tracking-tighter";
const inputCls = "h-12 bg-black border-white/10 text-white font-black italic rounded-xl focus:border-primary/50";
const primaryBtn = "h-12 bg-primary text-black font-black uppercase italic rounded-xl";

/** Imprime sem travar o fluxo do caixa: falha enfileirável vira fila local
 *  com retry; falha local (browser/USB/BLE) avisa e o registro já feito fica. */
async function printCashierDocument(doc: PrintDocument,
  printerSettings: PrinterSettings | undefined, drawerKick: boolean,
  toast: ReturnType<typeof useToast>["toast"]) {
  try {
    const result = await printDocumentWithQueue(doc, resolvePrinterSettings(printerSettings),
      { drawerKick });
    if (result.queued) {
      toast({ title: "Impressão na fila local", description: result.warnings.join(" ") });
    }
  } catch (e) {
    toast({ title: "Não foi possível imprimir",
      description: String((e as Error)?.message || e).slice(0, 240), variant: "destructive" });
  }
}

function useErrToast() {
  const { toast } = useToast();
  return (e: unknown) => toast({
    title: "Não foi possível concluir",
    description: String((e as Error)?.message || e).replace(/^\d+:\s*/, "").slice(0, 300),
    variant: "destructive",
  });
}

/* ---------------- Gaveta: abertura manual / sangria / suprimento ---------------- */
export function DrawerDialog({ kind, open, onOpenChange, requireReason, operatorName, printerSettings }: {
  kind: DrawerMovementKind | null; open: boolean;
  onOpenChange: (o: boolean) => void; requireReason: boolean;
  operatorName?: string; printerSettings?: PrinterSettings;
}) {
  const { toast } = useToast(); const onError = useErrToast();
  const queryClient = useQueryClient();
  const [amount, setAmount] = useState(""); const [reason, setReason] = useState("");
  useEffect(() => { if (open) { setAmount(""); setReason(""); } }, [open, kind]);

  const mutation = useMutation({
    mutationFn: async () => {
      if (kind === "abertura_manual") return cashierApi.openDrawer(reason.trim());
      const cents = parseBRLToCents(amount);
      if (!cents) throw new Error("Informe um valor válido.");
      return cashierApi.addMovement(kind!, cents, reason.trim());
    },
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/cash-register/drawer/movements"] });
      queryClient.invalidateQueries({ queryKey: ["/api/cash-register/open"] });
      toast({ title: kind === "sangria" ? "Sangria registrada" : kind === "suprimento" ? "Suprimento registrado" : "Gaveta aberta" });
      const settings = resolvePrinterSettings(printerSettings);
      if (kind && settings.autoPrintDrawerMovement) {
        const movement = data?.movement ?? data;
        void printCashierDocument(buildDrawerMovementReceipt({
          kind, amountCents: movement?.amountCents ?? parseBRLToCents(amount) ?? 0,
          reason: movement?.reason ?? reason.trim(), operatorName,
          createdAt: movement?.createdAt ?? new Date(),
        }), printerSettings, settings.drawerKick, toast);
      }
      onOpenChange(false);
    },
    onError,
  });

  const label = kind === "sangria" ? "Sangria (retirada da gaveta)"
    : kind === "suprimento" ? "Suprimento (entrada na gaveta)" : "Abrir gaveta";
  const valid = (kind === "abertura_manual" || (parseBRLToCents(amount) ?? 0) > 0)
    && (!requireReason || reason.trim().length >= 3);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={`${shell} max-w-sm`}>
        <DialogHeader><DialogTitle className={titleCls}>{label}</DialogTitle></DialogHeader>
        <div className="space-y-4">
          {kind !== "abertura_manual" && (
            <div className="space-y-2">
              <Label className="text-[10px] uppercase tracking-widest text-zinc-500">Valor (R$)</Label>
              <Input autoFocus inputMode="decimal" placeholder="0,00" value={amount}
                onChange={(e) => setAmount(e.target.value)} className={`${inputCls} text-2xl text-center`} />
            </div>
          )}
          <div className="space-y-2">
            <Label className="text-[10px] uppercase tracking-widest text-zinc-500">
              Motivo {requireReason ? "(obrigatório)" : "(opcional)"}
            </Label>
            <Input placeholder="Ex.: depósito no cofre" value={reason}
              onChange={(e) => setReason(e.target.value)} className={inputCls} />
          </div>
          <p className="text-[10px] text-zinc-500 font-bold uppercase tracking-wider">
            Fica registrado no turno e entra no esperado da gaveta (Leitura X / Redução Z).
          </p>
        </div>
        <DialogFooter>
          <Button variant="outline" className="rounded-xl border-white/10" onClick={() => onOpenChange(false)}>Cancelar</Button>
          <Button className={primaryBtn} disabled={!valid || mutation.isPending} onClick={() => mutation.mutate()}>
            {mutation.isPending ? <Loader2 className="animate-spin" /> : "Confirmar"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ---------------- Desconto ---------------- */
export function DiscountDialog({ open, onOpenChange, subtotalCents, current, settings, isAdmin, onApply }: {
  open: boolean; onOpenChange: (o: boolean) => void; subtotalCents: number;
  current: DiscountDraft | null; settings: CashierSettings; isAdmin: boolean;
  onApply: (d: DiscountDraft | null) => void;
}) {
  const [kind, setKind] = useState<"percent" | "fixed">(current?.kind ?? "percent");
  const [value, setValue] = useState(current ? String(current.value).replace(".", ",") : "");
  const [reason, setReason] = useState(current?.reason ?? "");
  useEffect(() => {
    if (!open) return;
    setKind(current?.kind ?? "percent");
    setValue(current ? (current.kind === "fixed" ? centsToInput(current.value) : String(current.value).replace(".", ",")) : "");
    setReason(current?.reason ?? "");
  }, [open, current]);

  const parsed = kind === "fixed" ? parseBRLToCents(value) : Number(value.replace(",", "."));
  const draft: DiscountDraft | null = parsed && parsed > 0 ? { kind, value: parsed, reason: reason.trim() } : null;
  const amount = discountAmountCents(subtotalCents, draft);
  const percent = subtotalCents > 0 ? (amount / subtotalCents) * 100 : 0;
  const overLimit = !isAdmin && percent > settings.maxDiscountPercent;
  const valid = !!draft && !overLimit && (!settings.requireDiscountReason || reason.trim().length >= 3);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={`${shell} max-w-sm`}>
        <DialogHeader><DialogTitle className={titleCls}>Desconto</DialogTitle></DialogHeader>
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-2">
            {(["percent", "fixed"] as const).map((k) => (
              <Button key={k} variant="outline" onClick={() => setKind(k)}
                className={`h-11 rounded-xl font-black uppercase italic text-[11px] ${kind === k ? "border-primary/60 bg-primary/10 text-primary" : "border-white/10 text-zinc-400"}`}>
                {k === "percent" ? "Percentual %" : "Valor R$"}
              </Button>
            ))}
          </div>
          <Input autoFocus inputMode="decimal" placeholder={kind === "percent" ? "10" : "0,00"}
            value={value} onChange={(e) => setValue(e.target.value)} className={`${inputCls} text-2xl text-center`} />
          <Input placeholder={settings.requireDiscountReason ? "Motivo (obrigatório)" : "Motivo"}
            value={reason} onChange={(e) => setReason(e.target.value)} className={inputCls} />
          <div className="rounded-xl border border-white/10 bg-white/5 p-3 text-[11px] font-black uppercase">
            <div className="flex justify-between"><span className="text-zinc-500">Subtotal</span><span>{formatBRL(subtotalCents)}</span></div>
            <div className="flex justify-between mt-1"><span className="text-zinc-500">Desconto</span>
              <span className={overLimit ? "text-red-400" : "text-amber-400"}>- {formatBRL(amount)} ({percent.toFixed(1)}%)</span></div>
            <div className="flex justify-between mt-1"><span className="text-zinc-500">Total</span><span className="text-primary">{formatBRL(subtotalCents - amount)}</span></div>
          </div>
          {overLimit && <p className="text-[10px] font-bold text-red-400 uppercase">
            Acima do limite do operador ({settings.maxDiscountPercent}%). Exige admin/owner.</p>}
        </div>
        <DialogFooter className="gap-2">
          {current && <Button variant="outline" className="rounded-xl border-red-500/30 text-red-400"
            onClick={() => { onApply(null); onOpenChange(false); }}>Remover</Button>}
          <Button className={primaryBtn} disabled={!valid}
            onClick={() => { onApply(draft); onOpenChange(false); }}>Aplicar desconto</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ---------------- Suspender / retomar ---------------- */
export function SuspendSaleDialog({ open, onOpenChange, onSuspend }: {
  open: boolean; onOpenChange: (o: boolean) => void; onSuspend: (label: string) => Promise<void>;
}) {
  const [label, setLabel] = useState(""); const [busy, setBusy] = useState(false);
  const onError = useErrToast();
  useEffect(() => { if (open) setLabel(""); }, [open]);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={`${shell} max-w-sm`}>
        <DialogHeader><DialogTitle className={titleCls}>Suspender venda</DialogTitle></DialogHeader>
        <div className="space-y-3">
          <p className="text-[11px] text-zinc-400 font-bold uppercase tracking-wider">
            Carrinho, desconto e pagamentos ficam salvos no servidor. Pode atender outro cliente e retomar depois — mesmo após logout.
          </p>
          <Input autoFocus placeholder="Identificação (ex.: nome do cliente)" value={label}
            onChange={(e) => setLabel(e.target.value)} className={inputCls} />
        </div>
        <DialogFooter>
          <Button className={primaryBtn} disabled={busy} onClick={async () => {
            setBusy(true);
            try { await onSuspend(label.trim() || "Venda suspensa"); onOpenChange(false); }
            catch (e) { onError(e); } finally { setBusy(false); }
          }}>{busy ? <Loader2 className="animate-spin" /> : <><PauseCircle className="h-4 w-4 mr-2" /> Suspender</>}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function SuspendedSalesDialog({ open, onOpenChange, onResume, resumeDisabledReason }: {
  open: boolean; onOpenChange: (o: boolean) => void; onResume: (sale: SuspendedSale) => void;
  resumeDisabledReason?: string | null;
}) {
  const onError = useErrToast(); const queryClient = useQueryClient();
  const { data: sales = [], isLoading, error: listError } = useQuery({
    queryKey: ["/api/cash-register/suspended-sales"], queryFn: cashierApi.listSuspended, enabled: open,
  });
  const resume = useMutation({
    mutationFn: cashierApi.resumeSuspended,
    onSuccess: (sale) => {
      queryClient.invalidateQueries({ queryKey: ["/api/cash-register/suspended-sales"] });
      onResume(sale); onOpenChange(false);
    }, onError,
  });
  const discard = useMutation({
    mutationFn: cashierApi.discardSuspended,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["/api/cash-register/suspended-sales"] }),
    onError,
  });
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={`${shell} max-w-md`}>
        <DialogHeader><DialogTitle className={titleCls}>Vendas suspensas</DialogTitle></DialogHeader>
        <div className="space-y-2 max-h-[55vh] overflow-y-auto custom-scrollbar">
          {isLoading && <Loader2 className="animate-spin mx-auto text-primary" />}
          {listError && <p className="text-center text-red-400 text-[11px] font-black uppercase py-4">
            Falha ao consultar vendas suspensas: {String((listError as Error)?.message || listError).slice(0, 200)}</p>}
          {resumeDisabledReason && <p className="text-center text-amber-400 text-[11px] font-black uppercase py-2">{resumeDisabledReason}</p>}
          {!isLoading && sales.length === 0 && (
            <p className="text-center text-zinc-500 text-[11px] font-black uppercase py-8">Nenhuma venda suspensa</p>)}
          {sales.map((sale) => (
            <div key={sale.id} className="flex items-center gap-3 rounded-xl border border-white/10 bg-white/5 p-3">
              <div className="flex-1 min-w-0">
                <p className="font-black uppercase italic text-xs truncate">{sale.label}</p>
                <p className="text-[10px] text-zinc-500 font-bold uppercase">
                  {sale.itemCount} itens · {formatBRL(sale.subtotalCents)} · {new Date(sale.createdAt).toLocaleString("pt-BR")}
                </p>
              </div>
              <Button size="icon" variant="ghost" className="text-red-400 hover:bg-red-500/10"
                aria-label={`Descartar ${sale.label}`} onClick={() => discard.mutate(sale.id)}>
                <Trash2 className="h-4 w-4" /></Button>
              <Button className="h-10 rounded-xl bg-primary text-black font-black uppercase italic text-[10px]"
                disabled={resume.isPending || !!resumeDisabledReason} onClick={() => resume.mutate(sale.id)}>
                <PlayCircle className="h-4 w-4 mr-1" /> Retomar</Button>
            </div>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/* ---------------- Leitura X / Redução Z / relatório do turno ---------------- */
function ReportBody({ report }: { report: ShiftReport }) {
  const row = (label: string, cents: number, cls = "") => (
    <div className="flex justify-between"><span className="text-zinc-500">{label}</span>
      <span className={cls}>{formatBRL(cents)}</span></div>
  );
  return (
    <div className="rounded-xl border border-white/10 bg-white/5 p-4 space-y-1.5 text-[11px] font-black uppercase">
      <div className="flex justify-between"><span className="text-zinc-500">Caixa / turno</span><span>#{report.registerId}</span></div>
      <div className="flex justify-between"><span className="text-zinc-500">Vendas</span><span>{report.salesCount}</span></div>
      {row("Abertura", report.openingAmountCents)}
      {row("Bruto", report.grossCents)}
      {row("Descontos", -report.discountCents, "text-amber-400")}
      {row("Líquido", report.netCents, "text-primary")}
      {row("Dinheiro", report.byMethod.cash)} {row("Cartão", report.byMethod.card)}
      {row("Pix", report.byMethod.pix)} {row("Crédito interno", report.byMethod.credit_internal)}
      {row("Sangrias", -report.sangriaCents, "text-red-400")}
      {row("Suprimentos", report.suprimentoCents, "text-emerald-400")}
      {row("Esperado na gaveta", report.expectedDrawerCents, "text-primary")}
      {report.countedDrawerCents != null && row("Contado", report.countedDrawerCents)}
      {report.differenceCents != null && row("Diferença", report.differenceCents,
        report.differenceCents === 0 ? "text-emerald-400" : "text-red-400")}
      {(report.operatorName || report.openedByName) && (
        <div className="flex justify-between"><span className="text-zinc-500">Operador</span>
          <span>{report.operatorName || report.openedByName}</span></div>)}
      {report.operators?.map((op, i) => (
        <div key={`${op.operatorName}-${i}`} className="flex justify-between">
          <span className="text-zinc-500">{op.operatorName} · {op.salesCount} vendas</span>
          <span>{formatBRL(op.netCents)}</span></div>))}
      {report.openingBreakdown?.length ? row("Contagem abertura",
        report.openingBreakdown.reduce((sum, r) => sum + r.totalCents, 0)) : null}
      {(report.countedBreakdown?.length || report.closingBreakdown?.length) ? row("Contagem fechamento",
        (report.countedBreakdown?.length ? report.countedBreakdown : report.closingBreakdown)!
          .reduce((sum, r) => sum + r.totalCents, 0)) : null}
    </div>
  );
}

export function ShiftReportDialog({ mode, open, onOpenChange, onClosed, operatorName, printerSettings }: {
  mode: "x" | "z" | "report" | null; open: boolean;
  onOpenChange: (o: boolean) => void; onClosed?: () => void;
  operatorName?: string; printerSettings?: PrinterSettings;
}) {
  const { toast } = useToast();
  const onError = useErrToast(); const queryClient = useQueryClient();
  const [counted, setCounted] = useState(""); const [zReport, setZReport] = useState<ShiftReport | null>(null);
  const [countedCounts, setCountedCounts] = useState<DenominationCount[]>(emptyDenominationCounts());
  useEffect(() => {
    if (open) { setCounted(""); setZReport(null); setCountedCounts(emptyDenominationCounts()); }
  }, [open, mode]);

  const { data: xReport, isLoading, error: xError } = useQuery({
    queryKey: ["/api/cash-register/shift-report", "x"], queryFn: cashierApi.shiftReportX,
    enabled: open,
  });
  const closeZ = useMutation({
    mutationFn: () => cashierApi.shiftReportZ(parseBRLToCents(counted) ?? 0,
      denominationBreakdown(countedCounts)),
    onSuccess: (report) => {
      setZReport(report);
      const settings = resolvePrinterSettings(printerSettings);
      if (settings.autoPrintShiftReport) {
        void printCashierDocument(buildShiftReportDocument({
          ...report,
          countedBreakdown: report.countedBreakdown?.length
            ? report.countedBreakdown : denominationBreakdown(countedCounts),
        }, { operatorName }), printerSettings, false, toast);
      }
      queryClient.setQueryData(["/api/cash-register/open"], null);
      queryClient.invalidateQueries({ queryKey: ["/api/cash-register/open"] });
      queryClient.invalidateQueries({ queryKey: ["/api/cash-registers/history"] });
      onClosed?.();
    }, onError,
  });

  const report = mode === "z" ? zReport : xReport;
  const heading = mode === "x" ? "Leitura X — parcial do turno"
    : mode === "z" ? "Redução Z — fechar turno" : "Relatório do turno";
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={`${shell} max-w-md max-h-[90vh] overflow-y-auto custom-scrollbar`}>
        <DialogHeader><DialogTitle className={titleCls}>{heading}</DialogTitle></DialogHeader>
        <div className="space-y-4">
          {mode === "x" && <p className="text-[10px] text-zinc-500 font-bold uppercase">Não fecha o caixa; só confere o turno até agora.</p>}
          {isLoading && mode !== "z" && <Loader2 className="animate-spin mx-auto text-primary" />}
          {xError && mode !== "z" && <p className="text-red-400 text-[11px] font-black uppercase">
            Falha ao gerar o relatório do turno: {String((xError as Error)?.message || xError).slice(0, 200)}</p>}
          {report && <ReportBody report={report} />}
          {mode === "z" && !zReport && (
            <>
              <p className="text-[10px] text-amber-400 font-bold uppercase">
                A Redução Z encerra o turno e não pode ser desfeita. Conte a gaveta antes de confirmar.</p>
              <DenominationCounter compact title="Contagem do fechamento" value={countedCounts}
                expectedCents={xReport?.expectedDrawerCents ?? null}
                onChange={(counts, totalCents) => {
                  setCountedCounts(counts);
                  setCounted((totalCents / 100).toFixed(2).replace(".", ","));
                }} />
              <Input inputMode="decimal" placeholder="Valor contado na gaveta (R$)"
                value={counted} onChange={(e) => {
                  setCounted(e.target.value);
                  setCountedCounts(emptyDenominationCounts()); // manual ≠ contagem
                }}
                className={`${inputCls} text-2xl text-center`} />
            </>
          )}
        </div>
        <DialogFooter className="gap-2">
          {report && (
            <Button variant="outline" className="rounded-xl border-white/10" onClick={() =>
              void printCashierDocument(buildShiftReportDocument(report, { operatorName }),
                printerSettings, false, toast)}>
              <Printer className="h-4 w-4 mr-2" /> Imprimir</Button>
          )}
          {mode === "z" && !zReport ? (
            <Button className="h-12 bg-red-600 text-white font-black uppercase italic rounded-xl"
              disabled={parseBRLToCents(counted) == null || closeZ.isPending}
              onClick={() => closeZ.mutate()}>
              {closeZ.isPending ? <Loader2 className="animate-spin" /> : "Emitir Z e fechar turno"}</Button>
          ) : (
            <Button className={primaryBtn} onClick={() => onOpenChange(false)}>Fechar</Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ---------------- Configurações do caixa ---------------- */
export function CashierSettingsDialog({ open, onOpenChange, settings, onSave }: {
  open: boolean; onOpenChange: (o: boolean) => void;
  settings: CashierSettings; onSave: (s: CashierSettings) => void;
}) {
  const [draft, setDraft] = useState(settings);
  useEffect(() => {
    if (open) setDraft({ ...settings, printer: normalizePrinterSettings(settings.printer) });
  }, [open, settings]);
  const printer = normalizePrinterSettings(draft.printer);
  const setPrinter = (patch: Partial<PrinterSettings>) =>
    setDraft({ ...draft, printer: normalizePrinterSettings({ ...printer, ...patch }) });
  const printerToggle = (key: "drawerKick" | "cut" | "autoPrintOpening"
      | "autoPrintShiftReport" | "autoPrintDrawerMovement", label: string) => (
    <div className="flex items-center justify-between gap-3 rounded-xl border border-white/10 bg-white/5 p-3">
      <Label className="text-[11px] font-black uppercase">{label}</Label>
      <Switch checked={!!printer[key]} onCheckedChange={(v) => setPrinter({ [key]: v })} />
    </div>
  );
  const selectCls = "h-12 w-full bg-black border border-white/10 text-white font-black italic rounded-xl px-3";
  const toggle = (key: keyof CashierSettings, label: string) => (
    <div className="flex items-center justify-between gap-3 rounded-xl border border-white/10 bg-white/5 p-3">
      <Label className="text-[11px] font-black uppercase">{label}</Label>
      <Switch checked={!!draft[key]} onCheckedChange={(v) => setDraft({ ...draft, [key]: v })} />
    </div>
  );
  const number = (key: keyof CashierSettings, label: string, min: number, max: number) => (
    <div className="space-y-1.5">
      <Label className="text-[10px] uppercase tracking-widest text-zinc-500">{label}</Label>
      <Input type="number" min={min} max={max} value={Number(draft[key])}
        onChange={(e) => setDraft({ ...draft, [key]: Math.min(max, Math.max(min, Number(e.target.value) || min)) })}
        className={inputCls} />
    </div>
  );
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={`${shell} max-w-md max-h-[88vh] overflow-y-auto custom-scrollbar`}>
        <DialogHeader><DialogTitle className={titleCls}>Configurações do caixa</DialogTitle></DialogHeader>
        <div className="space-y-3">
          <p className="text-[10px] text-zinc-500 font-bold uppercase">
            Salvas no servidor por usuário/empresa e restauradas no próximo login.</p>
          <div className="grid grid-cols-2 gap-2">
            {(["cards", "list"] as const).map((v) => (
              <Button key={v} variant="outline" onClick={() => setDraft({ ...draft, viewMode: v })}
                className={`h-11 rounded-xl font-black uppercase italic text-[11px] ${draft.viewMode === v ? "border-primary/60 bg-primary/10 text-primary" : "border-white/10 text-zinc-400"}`}>
                {v === "cards" ? "Produtos em cards" : "Produtos em lista"}</Button>
            ))}
          </div>
          <div className="grid grid-cols-2 gap-3">
            {number("maxDiscountPercent", "Desconto máx. operador (%)", 0, 100)}
            {number("maxInstallments", "Parcelas máx. cartão", 1, 12)}
            {number("minInstallmentCents", "Parcela mínima (centavos)", 0, 100000)}
            {number("closeToleranceCents", "Tolerância fechamento (centavos)", 0, 100000)}
          </div>
          {toggle("requireDiscountReason", "Exigir motivo do desconto")}
          {toggle("requireDrawerReason", "Exigir motivo de gaveta/sangria")}
          {toggle("printReceiptOnSale", "Imprimir comprovante ao vender")}
          {toggle("openDrawerOnCashSale", "Abrir gaveta em venda em dinheiro")}
          {toggle("confirmBeforeClearCart", "Confirmar antes de limpar carrinho")}

          <p className="pt-2 text-[10px] font-black uppercase tracking-widest text-zinc-500">
            Impressão (abertura, X/Z, sangria, etiquetas)
          </p>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label className="text-[10px] uppercase tracking-widest text-zinc-500">Papel</Label>
              <select aria-label="Papel" className={selectCls} value={printer.paper}
                onChange={(e) => setPrinter({ paper: e.target.value as PaperProfileId })}>
                {PAPER_PROFILE_LIST.map((profile) => (
                  <option key={profile.id} value={profile.id}>{profile.label}</option>))}
              </select>
            </div>
            <div className="space-y-1.5">
              <Label className="text-[10px] uppercase tracking-widest text-zinc-500">Transporte</Label>
              <select aria-label="Transporte de impressão" className={selectCls} value={printer.transport}
                onChange={(e) => setPrinter({ transport: e.target.value as PrintTransportKind })}>
                {printTransportAvailability().map((t) => (
                  <option key={t.kind} value={t.kind} disabled={!t.available}>
                    {{ browser: "Navegador", pdf: "PDF (diálogo)", "aura-printer": "AuraPrinter",
                       network: "Rede via AuraPrinter", webusb: "WebUSB ESC/POS",
                       webbluetooth: "WebBluetooth ESC/POS" }[t.kind]}
                    {t.available ? "" : " (indisponível)"}
                  </option>))}
              </select>
            </div>
            <div className="space-y-1.5">
              <Label className="text-[10px] uppercase tracking-widest text-zinc-500">Cópias</Label>
              <Input type="number" min={1} max={10} value={printer.copies} className={inputCls}
                onChange={(e) => setPrinter({ copies: Number(e.target.value) || 1 })} />
            </div>
            <div className="space-y-1.5">
              <Label className="text-[10px] uppercase tracking-widest text-zinc-500">Impressora (nome)</Label>
              <Input placeholder="Padrão do AuraPrinter" className={inputCls}
                value={printer.target.printerName ?? ""}
                onChange={(e) => setPrinter({ target: { ...printer.target, printerName: e.target.value } })} />
            </div>
            <div className="space-y-1.5">
              <Label className="text-[10px] uppercase tracking-widest text-zinc-500">Rede: host/IP</Label>
              <Input placeholder="192.168.0.50" className={inputCls}
                value={printer.target.host ?? ""}
                onChange={(e) => setPrinter({ target: { ...printer.target, host: e.target.value } })} />
            </div>
            <div className="space-y-1.5">
              <Label className="text-[10px] uppercase tracking-widest text-zinc-500">Rede: porta</Label>
              <Input type="number" min={1} max={65535} className={inputCls}
                value={printer.target.port ?? 9100}
                onChange={(e) => setPrinter({ target: { ...printer.target, port: Number(e.target.value) || 9100 } })} />
            </div>
          </div>
          {printerToggle("autoPrintOpening", "Imprimir abertura de caixa")}
          {printerToggle("autoPrintShiftReport", "Imprimir Redução Z ao fechar")}
          {printerToggle("autoPrintDrawerMovement", "Imprimir sangria/suprimento/gaveta")}
          {printerToggle("drawerKick", "Pulso ESC/POS na gaveta")}
          {printerToggle("cut", "Cortar papel ao fim (térmica)")}
        </div>
        <DialogFooter>
          <Button variant="outline" className="rounded-xl border-white/10" onClick={() => onOpenChange(false)}>Cancelar</Button>
          <Button className={primaryBtn} onClick={() => { onSave(draft); onOpenChange(false); }}>Salvar configurações</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
