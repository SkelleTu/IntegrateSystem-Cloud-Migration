// Estado da plataforma — SERVIDOR é a fonte da verdade.
// Nada aqui vai para localStorage/sessionStorage: logout, troca de aparelho ou
// limpeza do navegador não perdem nada, e outro usuário nunca herda o estado.
// Chave no servidor: (enterpriseId, userId) derivados da SESSÃO — o cliente
// nunca envia ids de usuário/empresa (evita leitura cruzada entre empresas).
import { DEFAULT_CASHIER_SETTINGS, EMPTY_CASHIER_DRAFT } from "./types";
import type { CashierDraft, CashierSettings } from "./types";

export const PLATFORM_STATE_VERSION = 1 as const;

/** Filtros genéricos por tela: { "/inventory": { q: "arroz", categoryId: 3 }, ... } */
export type ScreenFilters = Record<string, Record<string, string | number | boolean | null>>;

export interface PlatformState {
  version: typeof PLATFORM_STATE_VERSION;
  /** tela atual p/ restaurar após login (só rotas internas permitidas) */
  screen: { route: string; cashierTab: "venda" | "suspensas" | "relatorios" };
  filters: ScreenFilters;
  cashier: CashierDraft;
  settings: { cashier: CashierSettings };
  /** carimbo por seção p/ merge em conflito 409 (seção mais nova vence) */
  sectionUpdatedAt: Record<"screen" | "filters" | "cashier" | "settings", string>;
}

export interface PlatformStateEnvelope {
  state: PlatformState;
  revision: number;        // incrementa a cada PUT aceito; cliente manda If-Match
  updatedAt: string;
  enterpriseId: number | null;
  userId: number;
}

const nowIso = () => new Date().toISOString();

export function defaultPlatformState(): PlatformState {
  const t = nowIso();
  return {
    version: PLATFORM_STATE_VERSION,
    screen: { route: "/app", cashierTab: "venda" },
    filters: {},
    cashier: structuredClone(EMPTY_CASHIER_DRAFT),
    settings: { cashier: { ...DEFAULT_CASHIER_SETTINGS } },
    sectionUpdatedAt: { screen: t, filters: t, cashier: t, settings: t },
  };
}

const RESTORABLE_ROUTES = [
  "/app", "/caixa", "/caixa/fechar", "/financeiro", "/relatorios", "/inventory",
  "/barber", "/barber-queue", "/ponto", "/menu", "/fiscal", "/marketing",
  "/database", "/backup", "/admin/labels", "/admin/monitoring",
  "/admin/credito-interno", "/admin/account-branches",
];
export const isRestorableRoute = (route: unknown): route is string =>
  typeof route === "string" && RESTORABLE_ROUTES.includes(route.split("?")[0]);

const num = (v: unknown, fallback: number) =>
  typeof v === "number" && Number.isFinite(v) ? v : fallback;
const str = (v: unknown, fallback = "") => (typeof v === "string" ? v.slice(0, 500) : fallback);
const bool = (v: unknown, fallback: boolean) => (typeof v === "boolean" ? v : fallback);

/**
 * Sanitiza/migra o que veio do servidor. Estado antigo/corrompido NUNCA derruba
 * a tela nem apaga o rascunho válido: campo inválido volta ao default, o resto fica.
 */
export function sanitizePlatformState(input: unknown): PlatformState {
  const base = defaultPlatformState();
  if (!input || typeof input !== "object") return base;
  const raw = input as Record<string, any>;
  // Migrações futuras entram aqui (raw.version < PLATFORM_STATE_VERSION).
  const screen = raw.screen ?? {};
  const cashier = raw.cashier ?? {};
  const settings = raw.settings?.cashier ?? {};
  const cart = Array.isArray(cashier.cart) ? cashier.cart : [];
  const payments = Array.isArray(cashier.payments) ? cashier.payments : [];

  return {
    version: PLATFORM_STATE_VERSION,
    screen: {
      route: isRestorableRoute(screen.route) ? screen.route : "/app",
      cashierTab: ["venda", "suspensas", "relatorios"].includes(screen.cashierTab)
        ? screen.cashierTab : "venda",
    },
    filters: raw.filters && typeof raw.filters === "object" && !Array.isArray(raw.filters)
      ? raw.filters : {},
    cashier: {
      registerId: typeof cashier.registerId === "number" ? cashier.registerId : null,
      cart: cart.filter((l: any) => l && typeof l.itemId === "number" && num(l.quantity, 0) > 0)
        .slice(0, 500)
        .map((l: any) => ({
          itemId: l.itemId, name: str(l.name, "Item"),
          unitPriceCents: Math.max(0, Math.round(num(l.unitPriceCents, 0))),
          quantity: num(l.quantity, 1),
          unitType: l.unitType === "kg" ? "kg" : "unit",
          barcode: l.barcode ?? null, sku: l.sku ?? null, imageUrl: l.imageUrl ?? null,
          rotation: num(l.rotation, 0), imageScale: num(l.imageScale, 100),
          unit: l.unit ?? null, codigoBalanca: l.codigoBalanca ?? null,
          priceUnit: l.priceUnit ?? null, packagePrice: l.packagePrice ?? null,
          emLiquidacao: !!l.emLiquidacao,
        })),
      discount: cashier.discount && ["percent", "fixed"].includes(cashier.discount.kind)
        ? { kind: cashier.discount.kind, value: Math.max(0, num(cashier.discount.value, 0)),
            reason: str(cashier.discount.reason) }
        : null,
      payments: payments.filter((p: any) => p && num(p.amountCents, 0) > 0).slice(0, 20)
        .map((p: any) => ({ ...p, amountCents: Math.round(p.amountCents) })),
      customer: {
        name: str(cashier.customer?.name), taxId: str(cashier.customer?.taxId),
        email: str(cashier.customer?.email),
      },
      showFiscalFields: bool(cashier.showFiscalFields, false),
      searchTerm: str(cashier.searchTerm), searchTicket: str(cashier.searchTicket),
      categoryId: typeof cashier.categoryId === "number" ? cashier.categoryId : null,
      activeSuspendedId: typeof cashier.activeSuspendedId === "number"
        ? cashier.activeSuspendedId : null,
    },
    settings: { cashier: {
      viewMode: settings.viewMode === "list" ? "list" : "cards",
      maxDiscountPercent: Math.min(100, Math.max(0, num(settings.maxDiscountPercent, 5))),
      requireDiscountReason: bool(settings.requireDiscountReason, true),
      requireDrawerReason: bool(settings.requireDrawerReason, true),
      maxInstallments: Math.min(12, Math.max(1, Math.round(num(settings.maxInstallments, 12)))),
      minInstallmentCents: Math.max(0, Math.round(num(settings.minInstallmentCents, 500))),
      printReceiptOnSale: bool(settings.printReceiptOnSale, true),
      openDrawerOnCashSale: bool(settings.openDrawerOnCashSale, true),
      closeToleranceCents: Math.max(0, Math.round(num(settings.closeToleranceCents, 300))),
      confirmBeforeClearCart: bool(settings.confirmBeforeClearCart, true),
    } },
    sectionUpdatedAt: { ...base.sectionUpdatedAt, ...(raw.sectionUpdatedAt ?? {}) },
  };
}

type Section = keyof PlatformState["sectionUpdatedAt"];

/** Merge de conflito (409): por seção, vence o carimbo mais novo. Sem perda silenciosa. */
export function mergePlatformStates(local: PlatformState, server: PlatformState): PlatformState {
  const merged = structuredClone(server);
  (Object.keys(local.sectionUpdatedAt) as Section[]).forEach((section) => {
    if (local.sectionUpdatedAt[section] > server.sectionUpdatedAt[section]) {
      (merged as any)[section] = structuredClone((local as any)[section]);
      merged.sectionUpdatedAt[section] = local.sectionUpdatedAt[section];
    }
  });
  return merged;
}

export function touchSection(state: PlatformState, section: Section): PlatformState {
  return { ...state, sectionUpdatedAt: { ...state.sectionUpdatedAt, [section]: nowIso() } };
}
