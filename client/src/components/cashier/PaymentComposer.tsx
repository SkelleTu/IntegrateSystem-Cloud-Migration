import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import {
  Banknote, CheckCircle2, Copy, CreditCard, Landmark, Loader2, Minus, QrCode,
} from "lucide-react";
import { cashierApi } from "@/features/cashier/cashier-api";
import {
  centsToInput, changeCents, formatBRL, installmentPlan, newDraftId,
  paidCents, parseBRLToCents, remainingCents,
} from "@/features/cashier/money";
import type { CashierSettings, PaymentDraft, PaymentMethod, PixQr } from "@/features/cashier/types";

const METHOD_LABEL: Record<PaymentMethod, string> = {
  cash: "DINHEIRO", card: "CARTÃO", pix: "PIX", credit_internal: "CRÉDITO INTERNO",
};
const inputCls = "h-12 bg-black border-white/10 text-white font-black italic rounded-xl focus:border-primary/50 text-center text-xl";

interface Props {
  totalCents: number;
  payments: PaymentDraft[];
  onChange: (payments: PaymentDraft[]) => void;
  settings: CashierSettings;
  /** crédito interno continua com a busca existente do Cashier.tsx */
  onRequestCreditInternal: (amountCents: number) => void;
}

/**
 * Pagamentos divididos (misto): cada linha é uma forma; soma tem que fechar o
 * total. Dinheiro aceita valor entregue > linha (troco calculado); cartão tem
 * crédito/débito + parcelas; Pix gera QR do valor exato e aguarda confirmação.
 * Linhas ficam no rascunho persistido — sair e voltar não perde a composição
 * (Pix pendente expira no servidor e a linha volta a "pending" p/ regerar).
 */
export function PaymentComposer({ totalCents, payments, onChange, settings, onRequestCreditInternal }: Props) {
  const { toast } = useToast();
  const [method, setMethod] = useState<PaymentMethod | null>(null);
  const [amount, setAmount] = useState("");
  const [tendered, setTendered] = useState("");
  const [cardKind, setCardKind] = useState<"credit" | "debit">("credit");
  const [installments, setInstallments] = useState(1);
  const [pix, setPix] = useState<PixQr | null>(null);
  const [pixBusy, setPixBusy] = useState(false);
  const [pixUnavailable, setPixUnavailable] = useState(false);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const paid = paidCents(payments);
  const remaining = remainingCents(totalCents, payments);
  const change = changeCents(payments);
  const amountCents = parseBRLToCents(amount) ?? 0;
  const plan = useMemo(
    () => installmentPlan(amountCents, settings.maxInstallments, settings.minInstallmentCents),
    [amountCents, settings.maxInstallments, settings.minInstallmentCents],
  );

  useEffect(() => () => { if (pollRef.current) clearInterval(pollRef.current); }, []);

  const openMethod = (m: PaymentMethod) => {
    if (remaining <= 0) return;
    if (m === "credit_internal") { onRequestCreditInternal(remaining); return; }
    setMethod(m); setAmount(centsToInput(remaining)); setTendered(centsToInput(remaining));
    setInstallments(1); setPix(null); setPixUnavailable(false);
  };

  const addLine = (line: PaymentDraft) => {
    onChange([...payments, line]);
    setMethod(null); setPix(null);
    if (pollRef.current) clearInterval(pollRef.current);
  };

  const confirmCashOrCard = () => {
    if (!method || amountCents <= 0 || amountCents > remaining) {
      toast({ title: "Valor inválido", description: `Informe até ${formatBRL(remaining)}.`, variant: "destructive" });
      return;
    }
    if (method === "cash") {
      const tenderedCents = parseBRLToCents(tendered) ?? amountCents;
      if (tenderedCents < amountCents) {
        toast({ title: "Valor entregue menor que o pagamento", variant: "destructive" }); return;
      }
      addLine({ id: newDraftId(), method, amountCents, tenderedCents });
    } else if (method === "card") {
      addLine({
        id: newDraftId(), method, amountCents, cardKind,
        installments: cardKind === "debit" ? 1 : installments,
      });
    }
  };

  const startPix = async () => {
    if (amountCents <= 0 || amountCents > remaining) {
      toast({ title: "Valor inválido", variant: "destructive" }); return;
    }
    setPixBusy(true);
    try {
      const qr = await cashierApi.createPixQr(amountCents);
      setPix(qr);
      if (pollRef.current) clearInterval(pollRef.current);
      pollRef.current = setInterval(async () => {
        try {
          const status = await cashierApi.pixStatus(qr.txid);
          setPix(status);
          if (status.status === "paid") {
            addLine({ id: newDraftId(), method: "pix", amountCents: status.amountCents, pixTxid: status.txid, pixStatus: "paid" });
            toast({ title: "Pix confirmado" });
          } else if (status.status !== "pending" && pollRef.current) {
            clearInterval(pollRef.current);
          }
        } catch { /* polling tolera falha transitória; QR continua válido até expirar */ }
      }, 3000);
    } catch (e) {
      // Sem PSP (501): erro visível + registro manual, nunca confirmação falsa.
      setPixUnavailable(true);
      toast({ title: "Pix QR indisponível", description: String((e as Error)?.message || e).slice(0, 200), variant: "destructive" });
    } finally { setPixBusy(false); }
  };

  const methodButton = (m: PaymentMethod, icon: React.ReactNode) => (
    <Button key={m} variant="outline" disabled={remaining <= 0} onClick={() => openMethod(m)}
      className="flex flex-col items-center justify-center h-11 gap-0.5 border-white/10 bg-zinc-900/50 text-white hover:border-primary/50 hover:bg-primary/5 rounded-xl">
      {icon}<span className="text-[8px] font-black uppercase italic">{METHOD_LABEL[m]}</span>
    </Button>
  );

  return (
    <div className="space-y-2">
      {payments.length > 0 && (
        <div className="space-y-1 pb-1 border-b border-white/5">
          <p className="text-[8px] font-black uppercase text-zinc-500 tracking-widest">Pagamentos (dividido)</p>
          {payments.map((p) => (
            <div key={p.id} className="flex justify-between items-center bg-white/5 px-2 py-1 rounded text-[9px] border border-white/5">
              <span className="text-white/70 uppercase font-black italic">
                {METHOD_LABEL[p.method]}
                {p.method === "card" && ` ${p.cardKind === "debit" ? "DÉBITO" : `CRÉDITO ${p.installments ?? 1}x`}`}
                {p.method === "pix" && p.pixStatus === "paid" && " ✓"}
                {p.creditCustomerName && ` · ${p.creditCustomerName}`}
              </span>
              <span className="flex items-center gap-2">
                <span className="text-primary font-black">{formatBRL(p.amountCents)}</span>
                <Button variant="ghost" size="icon" aria-label="Remover pagamento"
                  className="h-4 w-4 text-red-500 hover:bg-red-500/10 p-0"
                  onClick={() => onChange(payments.filter((x) => x.id !== p.id))}>
                  <Minus className="w-3 h-3" /></Button>
              </span>
            </div>
          ))}
          <div className="flex justify-between px-1 text-[9px] font-black uppercase">
            <span className="text-white/40 italic">Distribuído</span><span className="text-white">{formatBRL(paid)}</span>
          </div>
          {remaining > 0 && (
            <div className="flex justify-between px-1 text-[9px] font-black uppercase">
              <span className="text-red-500/70 italic">Falta pagar</span><span className="text-red-500">{formatBRL(remaining)}</span>
            </div>
          )}
          {remaining === 0 && totalCents > 0 && (
            <div className="flex justify-between px-1 text-[9px] font-black uppercase">
              <span className="text-emerald-400/80 italic">{payments.length > 1 ? "Pagamento misto" : "Pagamento"}</span>
              <span className="text-emerald-400 flex items-center gap-1"><CheckCircle2 className="h-3 w-3" /> Completo</span>
            </div>
          )}
          {change > 0 && (
            <div className="flex justify-between px-1 text-[10px] font-black uppercase">
              <span className="text-amber-400 italic">Troco</span><span className="text-amber-400">{formatBRL(change)}</span>
            </div>
          )}
        </div>
      )}

      <div className="grid grid-cols-4 gap-2">
        {methodButton("cash", <Banknote className="h-4 w-4" />)}
        {methodButton("card", <CreditCard className="h-4 w-4" />)}
        {methodButton("pix", <QrCode className="h-4 w-4" />)}
        {methodButton("credit_internal", <Landmark className="h-4 w-4" />)}
      </div>

      <Dialog open={method !== null} onOpenChange={(o) => { if (!o) { setMethod(null); setPix(null); if (pollRef.current) clearInterval(pollRef.current); } }}>
        <DialogContent className="bg-zinc-950 border-white/10 text-white rounded-2xl max-w-sm">
          <DialogHeader>
            <DialogTitle className="uppercase italic font-black">
              {method ? METHOD_LABEL[method] : ""} · falta {formatBRL(remaining)}
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <p className="text-[10px] uppercase tracking-widest text-zinc-500 font-black">Valor desta forma (R$)</p>
              <Input autoFocus inputMode="decimal" value={amount} disabled={!!pix}
                onChange={(e) => setAmount(e.target.value)} className={inputCls} />
              <div className="flex gap-2">
                {[remaining, Math.ceil(remaining / 2)].map((v, i) => (
                  <Button key={i} variant="outline" className="flex-1 h-9 rounded-xl border-white/10 text-[10px] font-black uppercase"
                    onClick={() => { setAmount(centsToInput(v)); setTendered(centsToInput(v)); }}>
                    {i === 0 ? "Total restante" : "Metade"} · {formatBRL(v)}
                  </Button>
                ))}
              </div>
            </div>

            {method === "cash" && (
              <div className="space-y-1.5">
                <p className="text-[10px] uppercase tracking-widest text-zinc-500 font-black">Valor entregue (troco automático)</p>
                <Input inputMode="decimal" value={tendered} onChange={(e) => setTendered(e.target.value)} className={inputCls} />
                {(parseBRLToCents(tendered) ?? 0) > amountCents && (
                  <p className="text-center text-amber-400 font-black uppercase text-xs">
                    Troco: {formatBRL((parseBRLToCents(tendered) ?? 0) - amountCents)}</p>
                )}
              </div>
            )}

            {method === "card" && (
              <div className="space-y-3">
                <div className="grid grid-cols-2 gap-2">
                  {(["credit", "debit"] as const).map((k) => (
                    <Button key={k} variant="outline" onClick={() => setCardKind(k)}
                      className={`h-11 rounded-xl font-black uppercase italic text-[11px] ${cardKind === k ? "border-primary/60 bg-primary/10 text-primary" : "border-white/10 text-zinc-400"}`}>
                      {k === "credit" ? "Crédito" : "Débito"}</Button>
                  ))}
                </div>
                {cardKind === "credit" && (
                  <div className="grid grid-cols-3 gap-2 max-h-44 overflow-y-auto custom-scrollbar">
                    {plan.map((p) => (
                      <Button key={p.installments} variant="outline" onClick={() => setInstallments(p.installments)}
                        className={`h-12 rounded-xl flex flex-col font-black ${installments === p.installments ? "border-primary/60 bg-primary/10 text-primary" : "border-white/10 text-zinc-300"}`}>
                        <span className="text-xs italic">{p.installments}x</span>
                        <span className="text-[9px]">{formatBRL(p.perInstallmentCents)}</span>
                      </Button>
                    ))}
                  </div>
                )}
                <p className="text-[9px] text-zinc-500 font-bold uppercase">
                  Passe o cartão na maquininha; aqui só registramos forma e parcelas.</p>
              </div>
            )}

            {method === "pix" && !pix && (
              <div className="space-y-2">
                <Button className="w-full h-12 bg-primary text-black font-black uppercase italic rounded-xl"
                  disabled={pixBusy} onClick={startPix}>
                  {pixBusy ? <Loader2 className="animate-spin" /> : "Gerar QR Pix"}</Button>
                {pixUnavailable && (
                  <Button variant="outline" className="w-full h-11 rounded-xl border-amber-500/40 text-amber-300 font-black uppercase text-[10px]"
                    onClick={() => addLine({ id: newDraftId(), method: "pix", amountCents })}>
                    Já conferi o recebimento — registrar Pix manual</Button>
                )}
              </div>
            )}
            {method === "pix" && pix && (
              <div className="space-y-3 text-center">
                {pix.qrImageUrl
                  ? <img src={pix.qrImageUrl} alt="QR Code Pix" className="w-52 h-52 mx-auto rounded-2xl bg-white p-2" />
                  : <QrCode className="w-24 h-24 mx-auto text-primary" />}
                <p className="font-black text-primary">{formatBRL(pix.amountCents)}</p>
                <p className="text-[10px] text-zinc-500 font-bold uppercase">
                  {pix.status === "paid" ? "Pagamento confirmado"
                    : pix.status === "pending" ? `Aguardando pagamento · expira ${new Date(pix.expiresAt).toLocaleTimeString("pt-BR")}`
                    : "QR expirado/cancelado — gere outro"}</p>
                <Button variant="outline" className="w-full h-11 rounded-xl border-white/10 font-black uppercase text-[10px]"
                  onClick={() => { void navigator.clipboard?.writeText(pix.qrCodeText); toast({ title: "Pix copia-e-cola copiado" }); }}>
                  <Copy className="h-4 w-4 mr-2" /> Copiar copia-e-cola</Button>
                {pix.status !== "pending" && pix.status !== "paid" && (
                  <Button className="w-full h-11 bg-primary text-black font-black uppercase italic rounded-xl"
                    onClick={() => setPix(null)}>Gerar novo QR</Button>
                )}
              </div>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" className="rounded-xl border-white/10" onClick={() => setMethod(null)}>Cancelar</Button>
            {method !== "pix" && (
              <Button className="h-12 bg-primary text-black font-black uppercase italic rounded-xl" onClick={confirmCashOrCard}>
                Adicionar pagamento</Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
