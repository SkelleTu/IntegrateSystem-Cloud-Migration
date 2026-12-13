import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel,
  DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  ArrowDownToLine, ArrowUpFromLine, BadgePercent, BarChart3, FileText,
  Lock, PauseCircle, PlayCircle, Settings2, Wallet,
} from "lucide-react";

export type CashierOptionAction =
  | "open-drawer" | "sangria" | "suprimento" | "leitura-x" | "reducao-z"
  | "settings" | "suspend" | "resume" | "discount" | "shift-report" | "close-register";

interface Props {
  registerOpen: boolean;
  cartEmpty: boolean;
  suspendedCount: number;
  canManageDrawer: boolean;   // admin/owner ou permissão do servidor
  onAction: (action: CashierOptionAction) => void;
}

/**
 * Botão "Opções do Caixa" (mantém o aria-label que
 * client/src/cash-register-options-position.css já espera) com TODAS as
 * opções do caixa num menu só, agrupadas: gaveta / venda / turno.
 */
export function CashierOptionsMenu({ registerOpen, cartEmpty, suspendedCount, canManageDrawer, onAction }: Props) {
  const item = "gap-2 text-[11px] font-black uppercase italic cursor-pointer";
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button aria-label="Opções do Caixa" variant="outline"
          className="h-10 rounded-xl border-white/10 bg-zinc-900/60 text-white font-black uppercase italic text-[10px] gap-2 hover:border-primary/50">
          <Settings2 className="h-4 w-4 text-primary" /> Opções do Caixa
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end"
        className="w-64 bg-zinc-950 border-white/10 text-white rounded-2xl p-2">
        <DropdownMenuLabel className="text-[9px] uppercase tracking-widest text-zinc-500">Gaveta</DropdownMenuLabel>
        <DropdownMenuItem className={item} disabled={!registerOpen} onClick={() => onAction("open-drawer")}>
          <Wallet className="h-4 w-4 text-primary" /> Abrir gaveta
        </DropdownMenuItem>
        <DropdownMenuItem className={item} disabled={!registerOpen || !canManageDrawer} onClick={() => onAction("sangria")}>
          <ArrowUpFromLine className="h-4 w-4 text-red-400" /> Sangria (retirada)
        </DropdownMenuItem>
        <DropdownMenuItem className={item} disabled={!registerOpen || !canManageDrawer} onClick={() => onAction("suprimento")}>
          <ArrowDownToLine className="h-4 w-4 text-emerald-400" /> Suprimento (entrada)
        </DropdownMenuItem>

        <DropdownMenuSeparator className="bg-white/10" />
        <DropdownMenuLabel className="text-[9px] uppercase tracking-widest text-zinc-500">Venda atual</DropdownMenuLabel>
        <DropdownMenuItem className={item} disabled={cartEmpty} onClick={() => onAction("discount")}>
          <BadgePercent className="h-4 w-4 text-amber-400" /> Desconto
        </DropdownMenuItem>
        <DropdownMenuItem className={item} disabled={cartEmpty} onClick={() => onAction("suspend")}>
          <PauseCircle className="h-4 w-4 text-sky-400" /> Suspender venda
        </DropdownMenuItem>
        <DropdownMenuItem className={item} onClick={() => onAction("resume")}>
          <PlayCircle className="h-4 w-4 text-sky-400" /> Retomar venda
          {suspendedCount > 0 && (
            <span className="ml-auto rounded-full bg-primary/20 text-primary px-2 py-0.5 text-[9px]">{suspendedCount}</span>
          )}
        </DropdownMenuItem>

        <DropdownMenuSeparator className="bg-white/10" />
        <DropdownMenuLabel className="text-[9px] uppercase tracking-widest text-zinc-500">Turno</DropdownMenuLabel>
        <DropdownMenuItem className={item} disabled={!registerOpen} onClick={() => onAction("leitura-x")}>
          <FileText className="h-4 w-4 text-zinc-300" /> Leitura X (parcial)
        </DropdownMenuItem>
        <DropdownMenuItem className={item} disabled={!registerOpen} onClick={() => onAction("shift-report")}>
          <BarChart3 className="h-4 w-4 text-zinc-300" /> Relatório do turno
        </DropdownMenuItem>
        <DropdownMenuItem className={item} disabled={!registerOpen} onClick={() => onAction("reducao-z")}>
          <Lock className="h-4 w-4 text-red-400" /> Redução Z (fechar turno)
        </DropdownMenuItem>
        <DropdownMenuItem className={item} disabled={!registerOpen} onClick={() => onAction("close-register")}>
          <Lock className="h-4 w-4 text-zinc-400" /> Fechar caixa (contagem)
        </DropdownMenuItem>

        <DropdownMenuSeparator className="bg-white/10" />
        <DropdownMenuItem className={item} onClick={() => onAction("settings")}>
          <Settings2 className="h-4 w-4 text-zinc-300" /> Configurações do caixa
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
