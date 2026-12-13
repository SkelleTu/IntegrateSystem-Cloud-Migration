import { apiRequest } from "@/lib/queryClient";
import type {
  CashierDraft, DrawerMovement, DrawerMovementKind, PixQr, ShiftReport, SuspendedSale,
} from "./types";

// Contrato completo em API-CONTRACT.md. Toda escrita leva Idempotency-Key:
// clique duplo/retry de rede NÃO duplica sangria, venda suspensa nem Redução Z.
const idem = () => ({ "Idempotency-Key": crypto.randomUUID() });

async function json<T>(res: Response): Promise<T> { return res.json() as Promise<T>; }

export const cashierApi = {
  /** Abre a gaveta (pulso ESC/POS via AuraPrinter) e registra a abertura. */
  openDrawer: (reason: string) =>
    fetch("/api/cash-register/drawer/open", {
      method: "POST", credentials: "include",
      headers: { "Content-Type": "application/json", ...idem() },
      body: JSON.stringify({ reason }),
    }).then(async (res) => { if (!res.ok) throw new Error(await res.text()); return json<{ ok: true; movement: DrawerMovement }>(res); }),

  addMovement: (kind: Exclude<DrawerMovementKind, "abertura_manual">, amountCents: number, reason: string) =>
    fetch("/api/cash-register/drawer/movements", {
      method: "POST", credentials: "include",
      headers: { "Content-Type": "application/json", ...idem() },
      body: JSON.stringify({ kind, amountCents, reason }),
    }).then(async (res) => { if (!res.ok) throw new Error(await res.text()); return json<DrawerMovement>(res); }),

  listMovements: () =>
    fetch("/api/cash-register/drawer/movements", { credentials: "include" })
      .then(async (res) => { if (!res.ok) throw new Error(await res.text()); return json<DrawerMovement[]>(res); }),

  /** Leitura X: parcial do turno, NÃO fecha o caixa. */
  shiftReportX: () =>
    fetch("/api/cash-register/shift-report?kind=x", { credentials: "include" })
      .then(async (res) => { if (!res.ok) throw new Error(await res.text()); return json<ShiftReport>(res); }),

  /** Redução Z: fecha o turno e emite o relatório na mesma transação (idempotente). */
  shiftReportZ: (countedDrawerCents: number) =>
    fetch("/api/cash-register/shift-report/z", {
      method: "POST", credentials: "include",
      headers: { "Content-Type": "application/json", ...idem() },
      body: JSON.stringify({ countedDrawerCents }),
    }).then(async (res) => { if (!res.ok) throw new Error(await res.text()); return json<ShiftReport>(res); }),

  suspendSale: (label: string, draft: CashierDraft) =>
    fetch("/api/cash-register/suspended-sales", {
      method: "POST", credentials: "include",
      headers: { "Content-Type": "application/json", ...idem() },
      body: JSON.stringify({ label, draft }),
    }).then(async (res) => { if (!res.ok) throw new Error(await res.text()); return json<SuspendedSale>(res); }),

  listSuspended: () =>
    fetch("/api/cash-register/suspended-sales", { credentials: "include" })
      .then(async (res) => { if (!res.ok) throw new Error(await res.text()); return json<SuspendedSale[]>(res); }),

  /** Retomar = servidor marca como retomada (sai da lista) e devolve o rascunho íntegro. */
  resumeSuspended: (id: number) =>
    apiRequest("POST", `/api/cash-register/suspended-sales/${id}/resume`).then((r) => json<SuspendedSale>(r)),

  discardSuspended: (id: number) =>
    apiRequest("DELETE", `/api/cash-register/suspended-sales/${id}`).then((r) => json<{ ok: true }>(r)),

  /** Pix QR dinâmico do valor exato da linha; status consultado por polling curto. */
  createPixQr: (amountCents: number) =>
    fetch("/api/payments/pix/qr", {
      method: "POST", credentials: "include",
      headers: { "Content-Type": "application/json", ...idem() },
      body: JSON.stringify({ amountCents }),
    }).then(async (res) => { if (!res.ok) throw new Error(await res.text()); return json<PixQr>(res); }),

  pixStatus: (txid: string) =>
    fetch(`/api/payments/pix/${encodeURIComponent(txid)}/status`, { credentials: "include" })
      .then(async (res) => { if (!res.ok) throw new Error(await res.text()); return json<PixQr>(res); }),
};
