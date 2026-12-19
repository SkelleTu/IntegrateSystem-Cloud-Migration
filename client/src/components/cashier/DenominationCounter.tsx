import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Minus, Plus, RotateCcw } from "lucide-react";
import type { DenominationCount } from "@/features/cashier/types";
import {
  BRL_COINS, BRL_NOTES, denominationPieceCount, denominationSubtotalCents,
  denominationTotalCents, formatBRL, normalizeDenominationCounts,
  withDenominationQuantity,
} from "@/lib/print-system";

/**
 * Contagem física da gaveta em partições (notas R$ 200→2, moedas R$ 1→0,01).
 * Controlado: o pai guarda `value` e recebe (counts, totalCents) a cada
 * mudança — o total vira o saldo/contado sem digitação manual divergente.
 */
export function DenominationCounter({ value, onChange, disabled, title, expectedCents, compact }: {
  value: DenominationCount[];
  onChange: (counts: DenominationCount[], totalCents: number) => void;
  disabled?: boolean;
  title?: string;
  expectedCents?: number | null;
  compact?: boolean;
}) {
  const counts = normalizeDenominationCounts(value);
  const total = denominationTotalCents(counts);
  const pieces = denominationPieceCount(counts);
  const byCents = new Map(counts.map((r) => [r.denominationCents, r]));

  const setQty = (denominationCents: number, quantity: number) => {
    const next = withDenominationQuantity(counts, denominationCents, quantity);
    onChange(next, denominationTotalCents(next));
  };
  const clear = () => {
    const next = normalizeDenominationCounts(null);
    onChange(next, 0);
  };

  const partition = (label: string, denoms: typeof BRL_NOTES, kind: "note" | "coin") => (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between">
        <span className="text-[10px] font-black uppercase tracking-widest text-zinc-500">{label}</span>
        <span className="text-[10px] font-black uppercase text-zinc-400">
          {formatBRL(denominationSubtotalCents(counts, kind))}
        </span>
      </div>
      <div className={`grid ${compact ? "grid-cols-1" : "grid-cols-1 sm:grid-cols-2"} gap-1.5`}>
        {denoms.map((d) => {
          const row = byCents.get(d.denominationCents)!;
          return (
            <div key={d.denominationCents}
              className="flex items-center gap-2 rounded-xl border border-white/10 bg-white/5 px-2.5 py-1.5">
              <span className="w-16 shrink-0 text-[11px] font-black uppercase text-zinc-300">{d.label}</span>
              <Button type="button" size="icon" variant="ghost" disabled={disabled || row.quantity === 0}
                aria-label={`Diminuir ${d.label}`} className="h-8 w-8 shrink-0 text-zinc-400"
                onClick={() => setQty(d.denominationCents, row.quantity - 1)}>
                <Minus className="h-3.5 w-3.5" />
              </Button>
              <Input inputMode="numeric" pattern="[0-9]*" aria-label={`Quantidade de ${d.label}`}
                disabled={disabled} value={row.quantity === 0 ? "" : String(row.quantity)}
                placeholder="0"
                onChange={(e) => setQty(d.denominationCents,
                  Number(e.target.value.replace(/\D/g, "")) || 0)}
                className="h-9 w-14 shrink-0 bg-black border-white/10 text-center text-sm font-black text-white rounded-lg" />
              <Button type="button" size="icon" variant="ghost" disabled={disabled}
                aria-label={`Aumentar ${d.label}`} className="h-8 w-8 shrink-0 text-zinc-400"
                onClick={() => setQty(d.denominationCents, row.quantity + 1)}>
                <Plus className="h-3.5 w-3.5" />
              </Button>
              <span className={`ml-auto text-[11px] font-black ${row.totalCents ? "text-primary" : "text-zinc-600"}`}>
                {formatBRL(row.totalCents)}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );

  const diff = expectedCents != null ? total - expectedCents : null;
  return (
    <div className="space-y-3 rounded-2xl border border-white/10 bg-black/30 p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[10px] font-black uppercase tracking-widest text-zinc-400">
          {title ?? "Contagem da gaveta"}
        </span>
        <Button type="button" size="sm" variant="ghost" disabled={disabled || pieces === 0}
          onClick={clear} className="h-7 px-2 text-[10px] font-black uppercase text-zinc-500">
          <RotateCcw className="h-3 w-3 mr-1" /> Limpar
        </Button>
      </div>
      {partition("Notas", BRL_NOTES, "note")}
      {partition("Moedas", BRL_COINS, "coin")}
      <div className="flex flex-wrap items-end justify-between gap-2 border-t border-white/10 pt-2.5">
        <div>
          <p className="text-[10px] font-black uppercase tracking-widest text-zinc-500">
            Total contado · {pieces} {pieces === 1 ? "peça" : "peças"}
          </p>
          <p className="text-2xl font-black italic tracking-tighter text-primary">{formatBRL(total)}</p>
        </div>
        {diff != null && (
          <p className={`text-[11px] font-black uppercase ${diff === 0 ? "text-emerald-400" : "text-red-400"}`}>
            {diff === 0 ? "Confere com o esperado"
              : `${diff > 0 ? "Sobra" : "Falta"} ${formatBRL(Math.abs(diff))}`}
          </p>
        )}
      </div>
    </div>
  );
}
