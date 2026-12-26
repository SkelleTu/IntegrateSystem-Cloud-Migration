import { useState, useMemo, useEffect, useCallback, useRef } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { MenuItem, CashRegister, Inventory, Nfce, FiscalSettings } from "@shared/schema";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { printNFCe } from "@/lib/escpos";

// Barcode parser for Urano scale labels
// Supports multiple formats:
// - Standard EAN-13: 20PPPPVVVVVC (13 digits)
// - Extended: 20PPPPXXXXXXXXXX (20 digits where PPPP = PLU code at position 2-6)
function parseScaleBarcode(barcode: string) {
  const normalized = barcode.trim();
  
  // Must start with 20 or 21 and be at least 13 characters
  if ((!normalized.startsWith("20") && !normalized.startsWith("21")) || normalized.length < 13) {
    return null;
  }
  
  try {
    // Extract PLU code (always at positions 2-6)
    const productCode = normalized.substring(2, 6);
    
    // For 13-char format: weight is at positions 6-11
    if (normalized.length === 13) {
      const weightPart = normalized.substring(6, 11);
      const checkDigit = normalized.substring(11, 12);
      const weightGrams = parseInt(weightPart, 10);
      return {
        isScaleBarcode: true,
        productCode,
        weightGrams,
        weightKg: weightGrams / 1000,
        checkDigit,
        rawBarcode: normalized
      };
    }
    
    // For 20-char format: try to extract weight from various positions
    // Format appears to be: 20 + PPPP + WEIGHT_INFO + CHECKSUM
    // Try positions 6-11 first (standard), then 5-10
    let weightGrams = 0;
    let foundWeight = false;
    
    // Try standard position (6-11)
    const potentialWeight1 = normalized.substring(6, 11);
    const weight1 = parseInt(potentialWeight1, 10);
    if (!isNaN(weight1) && weight1 > 0 && weight1 < 100000) {
      weightGrams = weight1;
      foundWeight = true;
    }
    
    // If not found, try extracting from other positions
    if (!foundWeight) {
      // Try positions 5-10
      const potentialWeight2 = normalized.substring(5, 10);
      const weight2 = parseInt(potentialWeight2, 10);
      if (!isNaN(weight2) && weight2 > 0 && weight2 < 100000) {
        weightGrams = weight2;
        foundWeight = true;
      }
    }
    
    return {
      isScaleBarcode: true,
      productCode,
      weightGrams: foundWeight ? weightGrams : 0,
      weightKg: foundWeight ? weightGrams / 1000 : 0,
      checkDigit: normalized.substring(normalized.length - 1),
      rawBarcode: normalized,
      format: normalized.length === 13 ? "ean13" : "extended"
    };
  } catch {
    return null;
  }
}

function isLikelyScaleBarcode(barcode: string): boolean {
  const normalized = barcode.trim();
  // Accept both 13-digit (EAN-13) and 20-digit formats starting with 20/21
  return (normalized.startsWith("20") || normalized.startsWith("21")) && 
         (normalized.length === 13 || normalized.length === 20);
}
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/hooks/use-auth";
import { requestMasterAuthorization } from "@/lib/masterAccess";
import { Loader2, Plus, Minus, ShoppingCart, CreditCard, ArrowLeft, Landmark, Search, Package, Printer, Image as ImageIcon, Play, RotateCw, Maximize, Flame, LayoutGrid, List } from "lucide-react";
import { motion, AnimatePresence } from "framer-motion";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { useLocation } from "wouter";
import auraLogo from "@assets/AURA_1768346008566.png";
import { Slider } from "@/components/ui/slider";
import { Label } from "@/components/ui/label";
import { usePlatformStateContext } from "@/components/cashier/PlatformStateProvider";
import { CashierOptionsMenu, type CashierOptionAction } from "@/components/cashier/CashierOptionsMenu";
import { DrawerDialog, DiscountDialog, SuspendSaleDialog, SuspendedSalesDialog, ShiftReportDialog, CashierSettingsDialog } from "@/components/cashier/CashierDialogs";
import { PaymentComposer } from "@/components/cashier/PaymentComposer";
import { SaveStatusBadge } from "@/components/cashier/PlatformStateGate";
import { cashierApi } from "@/features/cashier/cashier-api";
import { subtotalCents, discountAmountCents, newDraftId } from "@/features/cashier/money";
import type { CartLineSnapshot, CustomerDraft, DenominationCount, PaymentDraft } from "@/features/cashier/types";
import { DenominationCounter } from "@/components/cashier/DenominationCounter";
import {
  buildOpeningReceipt, denominationBreakdown, emptyDenominationCounts,
  isPrintOfflineError, printDocumentWithQueue, resolvePrinterSettings,
} from "@/lib/print-system";

// Linha do carrinho em memória (antes da serialização p/ CartLineSnapshot).
// Tipar o setCart com isto é o que dá inferência a `prev`/`i` nos callbacks
// funcionais — com `updater: any` eles viravam implicit-any (TS7006, CI).
type CartEntry = { item: MenuItem; quantity: number };
// Pagamento em memória: PaymentDraft + `amount` (centavos) espelhado p/ a UI
// legada. id/amountCents opcionais na entrada porque há append sem eles
// (setPayments normaliza: id gerado, amountCents = amount). Tipar o wrapper
// é o que dá inferência a prev/_/i/v — com `updater: any`, TS7006 no CI.
type PaymentEntry = Omit<PaymentDraft, "id" | "amountCents"> & {
  id?: string; amountCents?: number; amount: number;
};

export default function Cashier() {
  const { toast } = useToast();
  const [, setLocation] = useLocation();
  // Rascunho persistido no servidor (platform-state): carrinho, desconto,
  // pagamentos, cliente, busca e comanda sobrevivem a logout/refresh.
  const platform = usePlatformStateContext();
  const draft = platform.state.cashier;
  const patchDraft = (patch: Partial<typeof draft>) =>
    platform.update("cashier", (d) => { d.cashier = { ...d.cashier, ...patch }; return d; });
  const cart = draft.cart.map((l) => ({
    item: { ...l, id: l.itemId, price: l.unitPriceCents } as unknown as MenuItem,
    quantity: l.quantity,
  }));
  const setCart = (updater: CartEntry[] | ((prev: CartEntry[]) => CartEntry[])) => {
    platform.update("cashier", (d) => {
      const prev: CartEntry[] = d.cashier.cart.map((l) => ({ item: { ...l, id: l.itemId, price: l.unitPriceCents } as unknown as MenuItem, quantity: l.quantity }));
      const next = typeof updater === "function" ? updater(prev) : updater;
      d.cashier = { ...d.cashier, cart: next.map((i): CartLineSnapshot => {
      // Catálogo combinado traz campos extras além de MenuItem (unit, sku, …).
      const item = i.item as MenuItem & Record<string, any>;
      return {
        itemId: item.id, name: item.name, unitPriceCents: item.price,
        quantity: i.quantity,
        unitType: (item.unitType === "kg" || item.unit === "kg") ? "kg" : "unit",
        barcode: item.barcode ?? null, sku: item.sku ?? null,
        imageUrl: item.imageUrl ?? null, rotation: item.rotation ?? 0,
        imageScale: item.imageScale ?? 100, unit: item.unit ?? null,
        codigoBalanca: item.codigoBalanca ?? null,
        priceUnit: item.priceUnit ?? null, packagePrice: item.packagePrice ?? null,
        emLiquidacao: !!item.emLiquidacao,
      };
      }) };
      return d;
    });
  };
  const payments = draft.payments.map((pay) => ({ ...pay, amount: pay.amountCents }));
  const setPayments = (updater: PaymentEntry[] | ((prev: PaymentEntry[]) => PaymentEntry[])) => {
    const next = typeof updater === "function" ? updater(payments) : updater;
    patchDraft({ payments: next.map((pay: any): PaymentDraft => {
      const { amount, ...rest } = pay;
      return { ...rest, id: rest.id || newDraftId(), amountCents: pay.amountCents ?? amount };
    }) });
  };
  const customerInfo = draft.customer;
  const setCustomerInfo = (updater: CustomerDraft | ((prev: CustomerDraft) => CustomerDraft)) =>
    patchDraft({ customer: typeof updater === "function" ? updater(customerInfo) : updater });
  const showFiscalFields = draft.showFiscalFields;
  const setShowFiscalFields = (v: boolean) => patchDraft({ showFiscalFields: v });
  const searchTicket = draft.searchTicket;
  const setSearchTicket = (v: string) => patchDraft({ searchTicket: v });
  const [openingAmount, setOpeningAmount] = useState("");
  const [openingCounts, setOpeningCounts] = useState<DenominationCount[]>(emptyDenominationCounts());
  const [paymentModalOpen, setPaymentModalOpen] = useState(false);
  const [currentMethod, setCurrentMethod] = useState<"cash" | "card" | "pix" | "credit_internal" | null>(null);
  const [creditCustomerSearch, setCreditCustomerSearch] = useState("");
  const [selectedCreditCustomer, setSelectedCreditCustomer] = useState<any>(null);
  const [customerAmount, setCustomerAmount] = useState("");
  const [confirmModalOpen, setConfirmModalOpen] = useState(false);

  const { user, isLoading: isLoadingAuth } = useAuth();
  
  const [selectedProductForAdjust, setSelectedProductForAdjust] = useState<any>(null);
  const [adjustProductModalOpen, setAdjustProductModalOpen] = useState(false);

  const updateProductAdjustmentMutation = useMutation({
    mutationFn: async ({ id, rotation, imageScale }: { id: number, rotation: number, imageScale: number }) => {
      const res = await apiRequest("PATCH", `/api/menu-items/${id}/adjust`, { rotation, imageScale });
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/menu-items-combined"] });
      toast({ title: "Ajustes do produto salvos!" });
      setAdjustProductModalOpen(false);
    }
  });

  const { data: register, isLoading: isLoadingRegister, error: registerError } = useQuery<CashRegister | null>({
    queryKey: ["/api/cash-register/open"],
    queryFn: async () => {
      const res = await fetch("/api/cash-register/open");
      if (res.status === 401 || res.status === 404) return null;
      if (!res.ok) throw new Error(`Falha ao consultar o caixa aberto (${res.status}).`);
      return res.json();
    },
    enabled: !!user,
    // Backend interno ainda restaurando (primeiro uso/cold start) responde
    // 500/503 transitório: repetir com espera em vez de tela de erro.
    retry: 12,
    retryDelay: (attempt: number) => Math.min(15000, 2000 * (attempt + 1)),
    staleTime: 30000,
  });

  const { data: fiscalSettingsData, isLoading: isLoadingFiscal, error: fiscalError } = useQuery<FiscalSettings | null>({
    queryKey: ["/api/fiscal/settings"],
    queryFn: async () => {
      try {
        const res = await fetch("/api/fiscal/settings");
        if (res.status === 401) return null;
        if (!res.ok) return null;
        return res.json();
      } catch (err) {
        console.error("Error fetching fiscal settings:", err);
        return null;
      }
    },
    enabled: !!user,
    staleTime: 3000000,
    retry: 1,
  });

  const { data: menuItems, isLoading: isLoadingMenu, error: menuError } = useQuery<(MenuItem | (Inventory & { name: string; price: number; imageUrl: string }))[]>({
    queryKey: ["/api/menu-items-combined"],
    queryFn: async () => {
      try {
        const [menuRes, inventoryRes, productBatchRes] = await Promise.all([
          fetch("/api/menu-items"),
          fetch("/api/inventory"),
          fetch("/api/products/cashier-items"),
        ]);

        if (menuRes.status === 401) return [];
        const failed = [
          !menuRes.ok && `cardápio (${menuRes.status})`,
          !inventoryRes.ok && `estoque (${inventoryRes.status})`,
          !productBatchRes.ok && `produtos/lotes (${productBatchRes.status})`,
        ].filter(Boolean) as string[];
        if (failed.length === 3) throw new Error(`Catálogo indisponível: ${failed.join(", ")}.`);
        if (failed.length > 0) {
          toast({ title: "Catálogo parcial", description: `Não foi possível carregar: ${failed.join(", ")}. Itens podem estar faltando — não é catálogo vazio.`, variant: "destructive" });
        }

        const menuData = menuRes.ok ? await menuRes.json() : [];
        const inventoryData = inventoryRes.ok ? await inventoryRes.json() : [];
        const productBatchData = productBatchRes.ok ? await productBatchRes.json() : [];

        const combined = Array.isArray(menuData) ? [...menuData] : [];

        // Adiciona itens do inventory antigo (sem duplicar por barcode)
        if (Array.isArray(inventoryData)) {
          inventoryData.forEach((invItem: any) => {
            const exists = combined.find(m =>
              (m.barcode && invItem.barcode && m.barcode === invItem.barcode) ||
              (m.id === invItem.itemId)
            );
            if (!exists) {
              combined.push({
                id: invItem.id + 10000,
                name: invItem.customName || `Produto #${invItem.id}`,
                price: invItem.salePrice || (invItem.costPrice * 1.3),
                imageUrl: invItem.imageUrl,
                barcode: invItem.barcode,
                codigoBalanca: invItem.codigoBalanca,
                isAvailable: true,
                inventoryId: invItem.id,
                unitType: invItem.unit === 'kg' ? 'kg' : 'unit',
                unit: invItem.unit
              });
            }
          });
        }

        // Adiciona produtos+lotes do novo sistema (sem duplicar por barcode ou sku)
        if (Array.isArray(productBatchData)) {
          productBatchData.forEach((pbItem: any) => {
            const exists = combined.find(m =>
              (pbItem.barcode && m.barcode && m.barcode === pbItem.barcode) ||
              (pbItem.sku && (m as any).sku && (m as any).sku === pbItem.sku)
            );
            if (!exists) combined.push(pbItem);
          });
        }

        return combined;
      } catch (err) {
        console.error("Error fetching menu items:", err);
        throw err;
      }
    },
    enabled: !!user,
    staleTime: 300000,
  });

  const searchTerm = draft.searchTerm;
  const setSearchTerm = (v: string) => patchDraft({ searchTerm: v });

  const [weightModalOpen, setWeightModalOpen] = useState(false);
  const [weightInputValue, setWeightInputValue] = useState("");
  const [activeItemForWeight, setActiveItemForWeight] = useState<any>(null);

  const filteredMenuItems = useMemo(() => {
    if (!menuItems) return [];
    
    const normalizedItems = menuItems.map(item => {
      let img = (item as any).imageUrl || (item as any).image_url;
      if (img && typeof img === 'string' && (img.includes("images.unsplash.com") || img.includes("photo-1586769852836-bc069f19e1b6"))) {
        img = null;
      }
      return { 
        ...item, 
        imageUrl: img,
        rotation: (item as any).rotation ?? 0,
        imageScale: (item as any).imageScale ?? 100
      };
    });

    if (!searchTerm) return normalizedItems;

    const term = searchTerm.toLowerCase().trim();

    // 1. Exact code match (barcode, SKU, ID, codigoProduto, codigoBalanca)
    //    If any item matches exactly by code, return ONLY those — never mix with name results.
    const exactCodeMatches = normalizedItems.filter(item =>
      (item.id && item.id.toString() === term) ||
      (item.barcode && item.barcode.toLowerCase() === term) ||
      ((item as any).sku && (item as any).sku.toLowerCase() === term) ||
      ((item as any).codigoProduto && (item as any).codigoProduto.toLowerCase() === term) ||
      ((item as any).codigoBalanca && (item as any).codigoBalanca.toLowerCase?.() === term)
    );
    if (exactCodeMatches.length > 0) return exactCodeMatches;

    // 2. Fallback: partial name search (only when no exact code matched)
    return normalizedItems.filter(item =>
      item.name && item.name.toLowerCase().includes(term)
    );
  }, [menuItems, searchTerm]);

  const handleWeightSubmit = () => {
    if (!activeItemForWeight) return;
    const weight = parseFloat(weightInputValue.replace(",", "."));
    if (isNaN(weight) || weight <= 0) {
      toast({ title: "Peso Inválido", variant: "destructive" });
      return;
    }
    setCart((prev) => {
      const existingIdx = prev.findIndex((i) => i.item.id === activeItemForWeight.id);
      if (existingIdx >= 0) {
        const newCart = [...prev];
        const newQuantity = Math.round((newCart[existingIdx].quantity + weight) * 1000) / 1000;
        newCart[existingIdx] = { ...newCart[existingIdx], quantity: newQuantity };
        return newCart;
      }
      return [...prev, { item: activeItemForWeight, quantity: weight }];
    });
    setWeightModalOpen(false);
    setWeightInputValue("");
    setActiveItemForWeight(null);
  };

  const addToCart = useCallback((item: MenuItem & { unitType?: string }, weightFromBarcode?: number) => {
    // Check if it's a weighable item
    if (item.unitType === "kg" || (item as any).unit === "kg") {
      // If weight is encoded in barcode, use it directly
      if (weightFromBarcode !== undefined && weightFromBarcode > 0) {
        setCart((prev) => {
          const existingIdx = prev.findIndex((i) => i.item.id === item.id);
          if (existingIdx >= 0) {
            const newCart = [...prev];
            const newQuantity = Math.round((newCart[existingIdx].quantity + weightFromBarcode) * 1000) / 1000;
            newCart[existingIdx] = { ...newCart[existingIdx], quantity: newQuantity };
            return newCart;
          }
          return [...prev, { item, quantity: weightFromBarcode }];
        });
        return;
      }
      // Otherwise, prompt for weight
      setActiveItemForWeight(item);
      setWeightInputValue("1.000");
      setWeightModalOpen(true);
      return;
    }

    setCart((prev) => {
      const existing = prev.find((i) => i.item.id === item.id);
      if (existing) {
        return prev.map((i) =>
          i.item.id === item.id ? { ...i, quantity: i.quantity + 1 } : i
        );
      }
      return [...prev, { item, quantity: 1 }];
    });
  }, [toast]);

  useEffect(() => {
    if (searchTerm && filteredMenuItems) {
      const term = searchTerm.toLowerCase();
      
      // Handle weighed labels from Urano POP-S scale
      if (isLikelyScaleBarcode(term)) {
        const parsed = parseScaleBarcode(term);
        
        if (parsed) {
          const item = menuItems?.find((m: any) => 
            (m.codigoBalanca === parsed.productCode) ||
            (m.codigoBalanca === parsed.productCode.padStart(4, '0')) ||
            (m.codigoBalanca === parseInt(parsed.productCode).toString())
          );

          if (item) {
            setCart((prev) => {
              const existingIdx = prev.findIndex((i) => i.item.id === item.id);
              if (existingIdx >= 0) {
                const newCart = [...prev];
                const newQuantity = Math.round((newCart[existingIdx].quantity + parsed.weightKg) * 1000) / 1000;
                newCart[existingIdx] = { ...newCart[existingIdx], quantity: newQuantity };
                return newCart;
              }
              return [...prev, { item: item as any, quantity: parsed.weightKg }];
            });
            setSearchTerm("");
            toast({ title: "Etiqueta Balança", description: `${item.name} - ${parsed.weightKg.toFixed(3)}kg` });
            return;
          }
        }
      }

      // Sem auto-add por código/SKU — o usuário vê o resultado filtrado e clica para adicionar
    }
  }, [searchTerm, filteredMenuItems, menuItems, addToCart, toast]);

  const { data: pendingReviews = [], error: pendingReviewsError } = useQuery<any[]>({
    queryKey: ["/api/cash-register/pending-review"],
    queryFn: async () => {
      const res = await fetch("/api/cash-register/pending-review");
      if (!res.ok) throw new Error(`Falha ao consultar fechamentos pendentes (${res.status}).`);
      return res.json();
    },
    // Só admin/owner: subordinada não pode agir na revisão e o card não
    // pode pipocar na abertura dela (21/12/2026).
    enabled: !!user && (user?.role === "admin" || user?.role === "owner"
      || (user as any)?.masterAccessAuthorized === true),
    staleTime: 15000,
    refetchOnWindowFocus: true,
  });

  const operatorName = String((user as any)?.name || (user as any)?.displayName
    || user?.username || (user?.id ? `Operador ${user.id}` : "Operador"));
  const openMutation = useMutation({
    mutationFn: async (input: { openingAmountCents: number; counts: DenominationCount[] }) =>
      cashierApi.openRegister({
        openingAmountCents: input.openingAmountCents,
        openingBreakdown: denominationBreakdown(input.counts),
      }),
    onSuccess: (data: any, input) => {
      queryClient.invalidateQueries({ queryKey: ["/api/cash-register/open"] });
      if (data?.alreadyOpen) {
        // Turno já estava aberto (clique duplo/retry): entra sem reimprimir.
        toast({ title: "Caixa já estava aberto", description: "Turno retomado sem nova abertura." });
        return;
      }
      toast({ title: "Caixa aberto com sucesso!" });
      // Comprovante de abertura SÓ após sucesso, com nome do operador e a
      // contagem que virou o saldo. Falha de impressão não desfaz a abertura.
      const printerSettings = resolvePrinterSettings(platform.state.settings.cashier.printer);
      if (printerSettings.autoPrintOpening) {
        void printDocumentWithQueue(buildOpeningReceipt({
          operatorName, registerId: data?.id ?? data?.registerId ?? null,
          openingAmountCents: input.openingAmountCents,
          openingBreakdown: denominationBreakdown(input.counts),
          openedAt: data?.openedAt ?? new Date(),
        }), printerSettings, { drawerKick: printerSettings.drawerKick })
          .then((result) => {
            if (result.queued) toast({ title: "Impressão de abertura na fila local",
              description: result.warnings.join(" ") });
          })
          .catch((e) => {
            // Impressora Windows offline: aviso único e informativo, sem
            // fila de retry nem JSON cru (21/12/2026).
            if (isPrintOfflineError(e)) {
              toast({ title: "Caixa aberto. Impressora Windows offline — abertura não impressa." });
              return;
            }
            toast({ title: "Caixa aberto, mas não imprimiu a abertura",
              description: String(e?.message || e).replace(/^\d+:\s*/, "").slice(0, 240),
              variant: "destructive" });
          });
      }
    },
    onError: (error: any) => {
      toast({ title: "Falha ao abrir o caixa",
        description: String(error?.message || error).replace(/^\d+:\s*/, "").slice(0, 240),
        variant: "destructive" });
    },
  });

  const saleMutation = useMutation({
    mutationFn: async (data: any) => {
      const res = await apiRequest("POST", "/api/sales", data);
      const sale = await res.json();
      if (sale?.idempotentReplay) return { sale }; // replay: não reemitir fiscal
      
      try {
        const fiscalRes = await apiRequest("POST", `/api/fiscal/emitir/${sale.id}`);
        const fiscalData = await fiscalRes.json();
        
        if (data.sale.status === "simulation") {
          toast({ 
            title: "VENDA EM MODO SIMULAÇÃO", 
            description: "A venda foi processada sem falhas de autenticação para fins de teste.",
            className: "bg-blue-600 text-white font-black border-2 border-white"
          });
        } else if (fiscalSettingsData?.simulacaoReal) {
          toast({ 
            title: "SIMULAÇÃO REAL SEFAZ (CONFIGURAÇÃO) ATIVA", 
            description: "A venda foi processada com DADOS REAIS E LEGÍTIMOS, mas em estado de SIMULAÇÃO para fins de configuração. A nota NÃO foi enviada ao SEFAZ.",
            className: "bg-primary text-black font-black border-2 border-black"
          });
        }
        
        if (fiscalData && fiscalData.success === false) {
          toast({ title: "Venda registrada, mas a NFC-e não foi emitida",
            description: String(fiscalData.message || fiscalData.xMotivo || "Verifique o fiscal e reemita.")
              .replace(/^\d+:\s*/, "").slice(0, 240),
            variant: "destructive" });
          return { sale, fiscalError: fiscalData };
        }
        return { sale, fiscal: fiscalData };
      } catch (e: any) {
        // Nunca silêncio: venda feita sem NFC-e precisa aparecer p/ quem
        // opera (21/12/2026 — subordinada emitia e o erro sumia no console).
        console.error("Erro na emissão automática:", e);
        toast({ title: "Venda registrada, mas a NFC-e não foi emitida",
          description: String(e?.message || e).replace(/^\d+:\s*/, "").slice(0, 240),
          variant: "destructive" });
        return { sale, fiscalError: e };
      }
    },
    onError: (error: any) => {
      const message = error instanceof Error ? error.message : "Não foi possível concluir a venda.";
      console.error("[POS] Falha ao finalizar venda:", error);
      toast({
        title: "Venda não concluída",
        description: message.replace(/^\d+:\s*/, "").slice(0, 240),
        variant: "destructive",
      });
    },
    onSuccess: async (data) => {
      // A venda já foi persistida de forma transacional no backend.
      // Falhas secundárias de refetch não podem transformar uma venda concluída
      // em erro de renderização no PDV.
      await Promise.allSettled([
        queryClient.invalidateQueries({ queryKey: ["/api/products/cashier-items"] }),
        queryClient.invalidateQueries({ queryKey: ["/api/products"] }),
        queryClient.invalidateQueries({ queryKey: ["/api/inventory"] }),
        queryClient.invalidateQueries({ queryKey: ["/api/sales"] }),
        queryClient.invalidateQueries({ queryKey: ["/api/transactions"] }),
        queryClient.invalidateQueries({ queryKey: ["/api/cash-register/open"] }),
        queryClient.invalidateQueries({ queryKey: ["/api/cash-registers/history"] }),
        queryClient.invalidateQueries({ queryKey: ["/api/credit-internal/cashier/customers"] }),
      ]);

      sessionStorage.removeItem("aura-sale-idempotency-key");
      patchDraft({ cart: [], payments: [], discount: null, activeSuspendedId: null,
        customer: { name: "", taxId: "", email: "" }, showFiscalFields: false });
      setPaymentModalOpen(false);
      setConfirmModalOpen(false);
      setCustomerAmount("");
      setCurrentMethod(null);
      setSelectedCreditCustomer(null);
      setCreditCustomerSearch("");
      
      toast({ 
        title: "Venda realizada com sucesso!",
        description: data.fiscal ? "NFC-e emitida e pronta para impressão." : undefined
      });

      if (data.fiscal && data.fiscal.success) {
        // Dispara impressão automaticamente
        setTimeout(async () => {
          try {
            const settingsRes = await fetch("/api/fiscal/settings");
            const settings = await settingsRes.json();
            await printNFCe(data.fiscal.nfce, data.fiscal.saleData, settings);
          } catch (e) {
            console.error("Erro na impressão automática:", e);
          }
        }, 600);

        toast({ 
          title: "NFC-e Autorizada!", 
          description: "Imprimindo DANFE NFC-e...",
          action: (
            <Button 
              size="sm" 
              className="bg-primary text-black font-bold"
              onClick={async () => {
                try {
                  const settingsRes = await fetch("/api/fiscal/settings");
                  const settings = await settingsRes.json();
                  const result = await printNFCe(data.fiscal.nfce, data.fiscal.saleData, settings);
                  toast({ 
                    title: result.method === "usb" ? "Impresso via USB!" : "Diálogo de impressão aberto",
                  });
                } catch (e: any) {
                  console.error("Erro na impressão:", e);
                  toast({ 
                    title: "Erro na impressão", 
                    description: e.message || "Verifique a conexão com a impressora.",
                    variant: "destructive"
                  });
                }
              }}
            >
              <Printer className="w-4 h-4 mr-2" /> REIMPRIMIR
            </Button>
          )
        });
      }
    },
  });

  const removeFromCart = async (itemId: number) => {
    const isMasterAccount =
      String(user?.role || "").trim().toLowerCase() === "owner" ||
      String(user?.username || "").trim().toLowerCase() === "skelletu";
    if (!isMasterAccount && user?.masterAccessAuthorized !== true) {
      const authorized = await requestMasterAuthorization();
      if (!authorized) return;
    }
    setCart((prev) => {
      const existing = prev.find(i => i.item.id === itemId);
      if (existing && (existing.item as any).unitType === "kg") {
        return prev.filter(i => i.item.id !== itemId);
      }
      return prev
        .map((i) => (i.item.id === itemId ? { ...i, quantity: i.quantity - 1 } : i))
        .filter((i) => i.quantity > 0);
    });
  };

  const loadTicketMutation = useMutation({
    mutationFn: async (number: string) => {
      const res = await fetch(`/api/tickets/${number}`);
      if (!res.ok) throw new Error("Comanda não encontrada");
      return res.json();
    },
    onSuccess: (data) => {
      if (data.items) {
        const ticketItems = data.items.map((i: string) => {
          const parsed = JSON.parse(i);
          return { item: { ...parsed, price: parsed.price }, quantity: parsed.quantity };
        });
        setCart(ticketItems);
        toast({ title: "Comanda Carregada", description: `Itens da comanda #${data.ticketNumber} adicionados ao carrinho.` });
      }
    },
    onError: () => {
      toast({ title: "Erro", description: "Comanda não encontrada ou sem itens", variant: "destructive" });
    }
  });

  const subtotal = subtotalCents(draft.cart);
  const discountCents = discountAmountCents(subtotal, draft.discount);
  const total = subtotal - discountCents;

  const [adjustModalOpen, setAdjustModalOpen] = useState(false);
  const [newOpeningAmount, setNewOpeningAmount] = useState("");
  const [reviewDialogOpen, setReviewDialogOpen] = useState(false);
  const [selectedReviewRegister, setSelectedReviewRegister] = useState<any>(null);
  const [reviewClosingAmount, setReviewClosingAmount] = useState("");
  // Hooks do menu Opções (turno fechado) ANTES de qualquer return condicional:
  // declarar depois dos returns de loading/erro mudava a contagem de hooks
  // entre renders e derrubava a tela do Caixa (React error #310).
  const [closedOption, setClosedOption] = useState<CashierOptionAction | null>(null);
  const { data: suspended = [] } = useQuery({
    queryKey: ["/api/cash-register/suspended-sales"],
    queryFn: cashierApi.listSuspended,
    enabled: true, // também com turno fechado: menu Opções verificável sem abrir turno
  });

  const reviewMutation = useMutation({
    mutationFn: async ({ id, closingAmount }: { id: number; closingAmount: number }) => {
      const res = await apiRequest("POST", "/api/cash-register/review", { id, closingAmount });
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/cash-register/pending-review"] });
      setReviewDialogOpen(false);
      setSelectedReviewRegister(null);
      setReviewClosingAmount("");
      toast({ title: "Fechamento revisado com sucesso!" });
    },
    onError: (error: any) => {
      toast({ title: "Falha na revisão", description: String(error?.message || error).replace(/^\d+:\s*/, ""), variant: "destructive" });
    },
  });

  const isAdmin = user?.role === "admin" || user?.role === "owner" || user?.masterAccessAuthorized === true;

  const adjustMutation = useMutation({
    mutationFn: async (amount: number) => {
      const res = await apiRequest("POST", "/api/cash-register/adjust", { id: register?.id, amount });
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/cash-register/open"] });
      setAdjustModalOpen(false);
      setNewOpeningAmount("");
      toast({ title: "Valor em gaveta ajustado com sucesso!" });
    },
  });

  const handleAdjustAmount = (reset: boolean = false) => {
    const amount = reset ? 0 : Number(newOpeningAmount.replace(",", ".")) * 100;
    adjustMutation.mutate(amount);
  };

  const handleFiscalToggle = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setShowFiscalFields(!showFiscalFields);
  };

  const handlePayment = (method: "cash" | "card" | "pix" | "credit_internal") => {
    if (cart.length === 0) {
      toast({ title: "Carrinho Vazio", variant: "destructive" });
      return;
    }
    
    const remaining = total - payments.reduce((sum, p) => sum + p.amount, 0);
    if (remaining <= 0) return;

    setCurrentMethod(method);
    setCustomerAmount((remaining / 100).toFixed(2));
    setPaymentModalOpen(true);
  };

  const addPayment = () => {
    if (currentMethod === "credit_internal" && !selectedCreditCustomer) {
      toast({ title: "Cliente não selecionado", description: "Selecione o cliente do Crédito Interno antes de confirmar.", variant: "destructive" });
      return;
    }
    const amount = Math.round(Number(customerAmount.replace(",", ".")) * 100);
    if (isNaN(amount) || amount <= 0) {
      toast({ title: "Valor Inválido", variant: "destructive" });
      return;
    }

    const remaining = total - payments.reduce((sum, p) => sum + p.amount, 0);
    const finalAmount = Math.min(amount, remaining);

    if (currentMethod) {
      setPayments(prev => [...prev, { method: currentMethod, amount: finalAmount }]);
      setCustomerAmount("");
      setCurrentMethod(null);
      setPaymentModalOpen(false);
    }
  };

  const removePayment = (index: number) => {
    setPayments(prev => prev.filter((_, i) => i !== index));
  };

  const finalizeSale = (isSimulation: boolean = false) => {
    const totalPaid = payments.reduce((sum, p) => sum + p.amount, 0);
    if (totalPaid < total && !isSimulation) {
      toast({ title: "Pagamento Incompleto", description: `Faltam R$ ${((total - totalPaid) / 100).toFixed(2)}`, variant: "destructive" });
      return;
    }

    saleMutation.mutate({
      sale: {
        totalAmount: total,
        subtotalAmount: subtotal,
        discount: draft.discount ? { ...draft.discount, amountCents: discountCents } : null,
        discountAmount: discountCents,
        discountReason: draft.discount?.reason || null,
        suspendedSaleId: draft.activeSuspendedId,
        customerName: customerInfo.name || null,
        customerTaxId: customerInfo.taxId || null,
        customerEmail: customerInfo.email || null,
        // Idempotência por conteúdo: retry sem editar reusa a chave; editar
        // o carrinho/pagamento gera chave nova (nunca reutiliza em outra venda).
        idempotencyKey: (() => {
          const fingerprint = JSON.stringify({
            cart: cart.map((i: any) => [i.item.id, i.quantity]),
            total, discountCents, suspended: draft.activeSuspendedId,
            payments: payments.map((p: any) => [p.method, p.amountCents ?? p.amount, p.creditCustomerId ?? null]),
            simulation: isSimulation,
          });
          try {
            const saved = JSON.parse(sessionStorage.getItem("aura-sale-idempotency-key") || "null");
            if (saved?.key && saved?.fingerprint === fingerprint) return saved.key;
          } catch {}
          const key = crypto.randomUUID();
          sessionStorage.setItem("aura-sale-idempotency-key", JSON.stringify({ key, fingerprint }));
          return key;
        })(),
        fiscalStatus: isSimulation ? "simulated" : "pending",
        status: isSimulation ? "simulation" : "completed",
        creditCustomerId: (!isSimulation && payments.some((p: any) => p.method === "credit_internal"))
          ? (payments.find((p: any) => p.method === "credit_internal")?.creditCustomerId ?? selectedCreditCustomer?.id)
          : null
      },
      items: cart.map(i => {
        const isKg = String((i.item as any).unitType || (i.item as any).unit || "").toLowerCase() === "kg";
        return { 
          itemType: 'product', 
          itemId: i.item.id, 
          // Produtos por quilo seguem em gramas no payload; produtos por unidade seguem inteiros.
          // O unitType explícito impede o backend de interpretar peso como unidade.
          quantity: isKg ? Math.round(i.quantity * 1000) : Math.round(i.quantity), 
          unitPrice: i.item.price, 
          totalPrice: Math.round(i.item.price * i.quantity),
          unitType: isKg ? "kg" : "unit",
        };
      }),
      payments: isSimulation
        ? [{ method: "cash", amount: total }]
        : payments.map((p: any) => ({
            method: p.method, amount: p.amountCents, cardKind: p.cardKind,
            installments: p.installments, brand: p.brand, authCode: p.authCode,
            tenderedCents: p.tenderedCents, pixTxid: p.pixTxid,
            creditCustomerId: p.creditCustomerId,
          })),
    });
  };

  const totalPaid = payments.reduce((sum, p) => sum + p.amount, 0);
  const remainingTotal = total - totalPaid;

  if (isLoadingAuth) {
    return (
      <div className="min-h-screen bg-black flex flex-col items-center justify-center gap-4">
        <Loader2 className="w-12 h-12 text-primary animate-spin" />
        <p className="text-white/40 text-xs font-black uppercase tracking-widest animate-pulse">Verificando Acesso...</p>
      </div>
    );
  }

  if (!user) {
    return (
      <div className="min-h-screen bg-black flex flex-col items-center justify-center gap-4">
        <Loader2 className="w-12 h-12 text-primary animate-spin" />
        <p className="text-white/40 text-xs font-black uppercase tracking-widest animate-pulse">Redirecionando...</p>
      </div>
    );
  }

  if (registerError || menuError) {
    return (
      <div className="min-h-screen bg-black flex flex-col items-center justify-center gap-4 p-6 text-center">
        <p className="text-red-300 font-black uppercase tracking-widest max-w-md">
          {String(((registerError || menuError) as Error)?.message || "Falha ao iniciar o terminal.")}
        </p>
        <p className="text-zinc-500 text-xs font-bold uppercase">Isto não significa caixa fechado nem catálogo vazio.</p>
        <Button onClick={() => window.location.reload()} variant="outline">Tentar novamente</Button>
      </div>
    );
  }

  if (isLoadingRegister || isLoadingFiscal || isLoadingMenu) {
    return (
      <div className="min-h-screen bg-black flex flex-col items-center justify-center gap-4">
        <Loader2 className="w-12 h-12 text-primary animate-spin" />
        <p className="text-white/40 text-xs font-black uppercase tracking-widest animate-pulse">Iniciando Terminal...</p>
      </div>
    );
  }

  if (!register) {
    // Abertura enquadrada na tela (Victor 21/12/2026): 100dvh sem rolagem
    // da página; só a contagem de notas/moedas rola por dentro e o botão
    // Iniciar Turno fica sempre visível. pt libera a Navbar fixa (72px) e
    // pb libera a StatusBar fixa (32px).
    return (
      <div className="cashier-opening h-[100dvh] max-h-full min-h-0 overflow-hidden bg-transparent flex px-3 pb-10 pt-[76px] sm:px-6">
        <div className="w-full max-w-2xl mx-auto flex-1 min-h-0 flex flex-col gap-3">
          {pendingReviewsError && (
            <Card className="bg-red-500/10 border-red-400/40 rounded-2xl">
              <CardContent className="p-4 text-red-300 text-xs font-black uppercase">
                {String((pendingReviewsError as Error)?.message || "Falha ao consultar fechamentos pendentes.")}
              </CardContent>
            </Card>
          )}
          {isAdmin && pendingReviews.length > 0 && (
            <Card className="bg-amber-500/10 backdrop-blur-xl border-amber-400/40 shadow-2xl rounded-2xl overflow-y-auto custom-scrollbar shrink min-h-0 max-h-[32dvh]">
              <CardContent className="p-3 sm:p-5 space-y-3">
                <div className="flex items-start gap-3">
                  <div className="w-9 h-9 rounded-full bg-amber-400/20 border border-amber-300/40 flex items-center justify-center shrink-0">
                    <span className="text-amber-300 text-lg">!</span>
                  </div>
                  <div className="flex-1">
                    <p className="text-amber-300 font-black uppercase italic text-sm">Fechamento sem revisão</p>
                    <p className="text-white/60 text-[10px] font-bold uppercase tracking-wider mt-1">
                      Existe fechamento automático realizado à meia-noite aguardando conferência administrativa.
                    </p>
                  </div>
                </div>
                {pendingReviews.map((review: any) => (
                  <div key={review.id} className="rounded-xl border border-amber-400/20 bg-black/20 p-3">
                    <div className="flex justify-between gap-3">
                      <span className="text-white font-black text-[10px] uppercase">Caixa #{review.id}</span>
                      <span className="text-amber-300 font-black text-[9px] uppercase">Pendente</span>
                    </div>
                    <div className="text-white/40 text-[9px] uppercase font-bold mt-1">
                      Fechado em {review.closedAt ? new Date(review.closedAt).toLocaleString("pt-BR") : "meia-noite"}
                    </div>
                    {(user?.role === "admin" || user?.role === "owner") && (
                      <Button
                        className="w-full mt-3 h-9 bg-amber-300 text-black font-black uppercase text-[9px] italic"
                        onClick={() => {
                          setSelectedReviewRegister(review);
                          setReviewClosingAmount("");
                          setReviewDialogOpen(true);
                        }}
                      >
                        REVISAR FECHAMENTO
                      </Button>
                    )}
                  </div>
                ))}
              </CardContent>
            </Card>
          )}

          <Card className="w-full flex-1 min-h-0 flex flex-col bg-zinc-900/80 backdrop-blur-xl border-white/10 shadow-2xl rounded-2xl overflow-hidden border-t-4 border-t-primary">
          <CardHeader className="flex flex-row items-center gap-3 sm:gap-6 p-3 sm:p-5 bg-white/5 shrink-0">
            <Button variant="ghost" size="icon" className="text-white hover:text-primary hover:bg-white/5 w-10 h-10 rounded-full shrink-0" onClick={() => setLocation("/")}><ArrowLeft className="w-7 h-7" /></Button>
            <div className="flex flex-col"><CardTitle className="text-white uppercase italic tracking-tighter text-2xl sm:text-3xl font-black leading-none">Abertura de Caixa</CardTitle></div>
            <div className="ml-auto">
              {/* Opções do Caixa acessível também com turno fechado (itens de
                  gaveta/turno desabilitados no menu): dá pra verificar e usar
                  configurações/retomar sem abrir turno nem movimentar nada. */}
              <CashierOptionsMenu registerOpen={false} cartEmpty={cart.length === 0}
                suspendedCount={suspended.length} canManageDrawer={true}
                onAction={(a) => setClosedOption(a)} />
            </div>
          </CardHeader>
          <CardContent className="p-3 sm:p-5 flex-1 min-h-0 flex flex-col gap-3">
            <div className="space-y-1.5 shrink-0">
              <label className="text-white/40 text-xs uppercase font-black tracking-widest pl-1">Saldo Inicial (R$)</label>
              <Input
                type="text"
                inputMode="decimal"
                value={openingAmount}
                onChange={(e) => {
                  setOpeningAmount(e.target.value);
                  setOpeningCounts(emptyDenominationCounts()); // manual ≠ contagem
                }}
                className="bg-black border-white/10 text-white h-11 text-xl font-black italic rounded-xl focus:border-primary/50"
              />
              <p className="text-white/40 text-[10px] font-bold uppercase tracking-wider">
                Conte notas e moedas: o total da contagem vira o saldo inicial.
              </p>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar pr-1">
              <DenominationCounter title="Contagem de abertura" value={openingCounts}
                disabled={openMutation.isPending}
                onChange={(counts, totalCents) => {
                  setOpeningCounts(counts);
                  setOpeningAmount((totalCents / 100).toFixed(2).replace(".", ","));
                }} />
            </div>
            <Button 
              type="button"
              className="shrink-0 w-full bg-[#00e5ff] text-white font-black uppercase italic h-12 text-lg rounded-xl shadow-[0_0_20px_rgba(0,229,255,0.25)] active:scale-95 transition-transform"
              disabled={openMutation.isPending} 
              onPointerDown={(e) => {
                e.preventDefault();
                const amount = Number(openingAmount.replace(",", "."));
                openMutation.mutate({
                  openingAmountCents: Math.round((amount || 0) * 100),
                  counts: openingCounts,
                });
              }}
            >
              {openMutation.isPending ? <Loader2 className="animate-spin" /> : "Iniciar Turno"}
            </Button>
          </CardContent>
          </Card>
        </div>

        <CashierSettingsDialog open={closedOption === "settings"} onOpenChange={(o) => !o && setClosedOption(null)}
          settings={platform.state.settings.cashier}
          onSave={async (s: any) => { platform.update("settings", (d: any) => { d.settings.cashier = s; return d; }); }} />
        <Dialog open={reviewDialogOpen} onOpenChange={setReviewDialogOpen}>
          <DialogContent className="bg-zinc-950 border-amber-400/30 text-white max-w-sm max-h-[92dvh] overflow-y-auto custom-scrollbar rounded-2xl">
            <DialogHeader>
              <DialogTitle className="text-amber-300 uppercase italic font-black">Revisar Fechamento</DialogTitle>
            </DialogHeader>
            <div className="space-y-4">
              <div className="rounded-xl border border-white/10 bg-white/5 p-4 text-[10px] uppercase font-black">
                <div className="flex justify-between"><span className="text-white/40">Caixa</span><span>#{selectedReviewRegister?.id}</span></div>
                <div className="flex justify-between mt-2"><span className="text-white/40">Fechamento automático</span><span className="text-amber-300">Meia-noite</span></div>
                <p className="text-white/40 font-bold mt-3 normal-case">Informe o valor físico encontrado na gaveta para concluir a conferência.</p>
              </div>
              <Input
                autoFocus
                inputMode="decimal"
                value={reviewClosingAmount}
                onChange={(e) => setReviewClosingAmount(e.target.value)}
                placeholder="VALOR FÍSICO (R$)"
                className="h-14 bg-black border-white/10 text-white text-2xl font-black text-center rounded-xl"
              />
              <Button
                className="w-full h-12 bg-amber-300 text-black font-black uppercase italic"
                disabled={reviewMutation.isPending}
                onClick={() => {
                  const amount = Number(reviewClosingAmount.replace(",", "."));
                  if (!Number.isFinite(amount) || amount < 0) {
                    toast({ title: "Valor inválido", variant: "destructive" });
                    return;
                  }
                  reviewMutation.mutate({ id: selectedReviewRegister?.id, closingAmount: amount });
                }}
              >
                {reviewMutation.isPending ? <Loader2 className="animate-spin" /> : "CONFIRMAR REVISÃO"}
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      </div>
    );
  }

  return (
    <CashierContent
      operatorName={operatorName}
      register={register}
      menuItems={menuItems}
      cart={cart}
      setCart={setCart}
      addToCart={addToCart}
      removeFromCart={removeFromCart}
      total={total}
      searchTerm={searchTerm}
      setSearchTerm={setSearchTerm}
      filteredMenuItems={filteredMenuItems}
      searchTicket={searchTicket}
      setSearchTicket={setSearchTicket}
      loadTicketMutation={loadTicketMutation}
      payments={payments}
      setPayments={setPayments}
      currentMethod={currentMethod}
      setCurrentMethod={setCurrentMethod}
      customerAmount={customerAmount}
      setCustomerAmount={setCustomerAmount}
      paymentModalOpen={paymentModalOpen}
      setPaymentModalOpen={setPaymentModalOpen}
      customerInfo={customerInfo}
      setCustomerInfo={setCustomerInfo}
      showFiscalFields={showFiscalFields}
      setShowFiscalFields={setShowFiscalFields}
      finalizeSale={finalizeSale}
      saleMutation={saleMutation}
      remainingTotal={remainingTotal}
      setSelectedProductForAdjust={setSelectedProductForAdjust}
      setAdjustProductModalOpen={setAdjustProductModalOpen}
      updateProductAdjustmentMutation={updateProductAdjustmentMutation}
      selectedProductForAdjust={selectedProductForAdjust}
      adjustProductModalOpen={adjustProductModalOpen}
      weightModalOpen={weightModalOpen}
      setWeightModalOpen={setWeightModalOpen}
      weightInputValue={weightInputValue}
      setWeightInputValue={setWeightInputValue}
      activeItemForWeight={activeItemForWeight}
      handleWeightSubmit={handleWeightSubmit}
      creditCustomerSearch={creditCustomerSearch}
      setCreditCustomerSearch={setCreditCustomerSearch}
      selectedCreditCustomer={selectedCreditCustomer}
      setSelectedCreditCustomer={setSelectedCreditCustomer}
      platform={platform}
      draft={draft}
      patchDraft={patchDraft}
      subtotal={subtotal}
      discountCents={discountCents}
      isAdmin={isAdmin}
    />
  );
}

function CashierContent({
  operatorName, register, menuItems, cart, setCart, addToCart, removeFromCart, total,
  searchTerm, setSearchTerm, filteredMenuItems, searchTicket, setSearchTicket, 
  loadTicketMutation, payments, setPayments, currentMethod, setCurrentMethod, 
  customerAmount, setCustomerAmount, paymentModalOpen, setPaymentModalOpen, 
  customerInfo, setCustomerInfo, showFiscalFields, setShowFiscalFields, 
  finalizeSale, saleMutation, remainingTotal,
  setSelectedProductForAdjust, setAdjustProductModalOpen,
  updateProductAdjustmentMutation, selectedProductForAdjust, adjustProductModalOpen,
  weightModalOpen, setWeightModalOpen, weightInputValue, setWeightInputValue,
  activeItemForWeight, handleWeightSubmit,
  creditCustomerSearch, setCreditCustomerSearch, selectedCreditCustomer, setSelectedCreditCustomer,
  platform, draft, patchDraft, subtotal, discountCents, isAdmin
}: any) {
  const [, setLocation] = useLocation();
  const { toast } = useToast();
  // Derivado localmente para que o resumo de pagamentos seja independente
  // do escopo do componente pai. Isso evita ReferenceError ao adicionar o
  // primeiro pagamento e mantém a composição exibida no próprio Caixa.
  const totalPaid = (payments || []).reduce((sum: number, p: any) => sum + Number(p?.amount || 0), 0);
  const [option, setOption] = useState<CashierOptionAction | null>(null);
  const { data: suspended = [] } = useQuery({
    queryKey: ["/api/cash-register/suspended-sales"],
    queryFn: cashierApi.listSuspended,
    enabled: !!register,
  });

  // Scanner detection: scanners type characters very fast (< 50ms between each char)
  const lastKeystrokeTimeRef = useRef<number>(0);
  const scanTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const filteredMenuItemsRef = useRef<any[]>(filteredMenuItems || []);
  useEffect(() => { filteredMenuItemsRef.current = filteredMenuItems || []; }, [filteredMenuItems]);

  const handleSearchChange = (newValue: string) => {
    const now = Date.now();
    const gap = now - lastKeystrokeTimeRef.current;
    lastKeystrokeTimeRef.current = now;
    setSearchTerm(newValue);

    if (scanTimerRef.current) clearTimeout(scanTimerRef.current);

    // Fast input = scanner (gap < 50ms). After a brief pause, auto-add if exact match.
    const isFast = gap < 50 && newValue.trim().length >= 3;
    if (isFast) {
      scanTimerRef.current = setTimeout(() => {
        const term = newValue.toLowerCase().trim();
        if (isLikelyScaleBarcode(term)) return; // already handled by parent useEffect
        const items = filteredMenuItemsRef.current;
        if (items.length === 1) {
          const item = items[0];
          const isExactCode =
            (item.barcode?.toLowerCase() === term) ||
            (item.sku?.toLowerCase() === term) ||
            (item.codigoProduto?.toLowerCase() === term) ||
            (item.codigoBalanca?.toLowerCase?.() === term);
          if (isExactCode) {
            addToCart(item as any);
            setSearchTerm("");
          }
        }
      }, 120);
    }
  };

  const removePayment = (index: number) => {
    setPayments((prev: any[]) => prev.filter((_: any, i: number) => i !== index));
  };

  const { data: creditCustomers = [], isLoading: isLoadingCreditCustomers } = useQuery<any[]>({
    queryKey: ["/api/credit-internal/cashier/customers", creditCustomerSearch],
    queryFn: async () => {
      const res = await fetch("/api/credit-internal/cashier/customers?q=" + encodeURIComponent(creditCustomerSearch));
      if (!res.ok) throw new Error("Não foi possível consultar os clientes de Crédito Interno.");
      return res.json();
    },
    enabled: paymentModalOpen && currentMethod === "credit_internal",
    staleTime: 10000,
  });

  const { data: fiscalSettingsData, isLoading: isLoadingFiscal } = useQuery<FiscalSettings>({
    queryKey: ["/api/fiscal/settings"],
    staleTime: 300000,
    refetchOnWindowFocus: false,
  });

  const [simulacaoReal, setSimulacaoReal] = useState(false);
  const settings = platform.state.settings.cashier;
  const viewMode = settings.viewMode;
  const setViewMode = (updater: "cards" | "list" | ((prev: "cards" | "list") => "cards" | "list")) => {
    const next = typeof updater === "function" ? updater(viewMode) : updater;
    platform.update("settings", (d: any) => { d.settings.cashier = { ...d.settings.cashier, viewMode: next }; return d; });
  };

  useEffect(() => {
    if (fiscalSettingsData) {
      setSimulacaoReal(!!fiscalSettingsData.simulacaoReal);
    }
  }, [fiscalSettingsData?.simulacaoReal]);

  const toggleSimulacaoMutation = useMutation({
    mutationFn: async (val: boolean) => {
      // Busca as configurações atuais para garantir que não estamos sobrescrevendo com dados incompletos
      const currentRes = await fetch("/api/fiscal/settings");
      const currentSettings = await currentRes.json();
      
      const updatedSettings = { 
        ...currentSettings, 
        simulacaoReal: val,
        enterpriseId: fiscalSettingsData?.enterpriseId || currentSettings.enterpriseId 
      };
      
      const res = await apiRequest("POST", "/api/fiscal/settings", updatedSettings);
      return res.json();
    },
    onSuccess: (data) => {
      queryClient.setQueryData(["/api/fiscal/settings"], data);
      queryClient.invalidateQueries({ queryKey: ["/api/fiscal/settings"] });
      toast({ title: `Simulação Real ${data.simulacaoReal ? 'ATIVADA' : 'DESATIVADA'}` });
    }
  });

  const handleFiscalToggle = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setShowFiscalFields(!showFiscalFields);
  };

  const handlePayment = (method: "cash" | "card" | "pix" | "credit_internal") => {
    if (cart.length === 0) {
      toast({ title: "Carrinho Vazio", variant: "destructive" });
      return;
    }
    
    const remaining = total - payments.reduce((sum: number, p: any) => sum + p.amount, 0);
    if (remaining <= 0) return;

    setCurrentMethod(method);
    setCustomerAmount((remaining / 100).toFixed(2));
    setPaymentModalOpen(true);
  };

  const addPayment = () => {
    if (currentMethod === "credit_internal" && !selectedCreditCustomer) {
      toast({ title: "Cliente não selecionado", description: "Selecione o cliente do Crédito Interno antes de confirmar.", variant: "destructive" });
      return;
    }
    const amount = Math.round(Number(customerAmount.replace(",", ".")) * 100);
    if (isNaN(amount) || amount <= 0) {
      toast({ title: "Valor Inválido", variant: "destructive" });
      return;
    }

    const remaining = total - payments.reduce((sum: number, p: any) => sum + p.amount, 0);
    const finalAmount = Math.min(amount, remaining);

    if (currentMethod) {
      setPayments((prev: any[]) => [...prev, {
        id: newDraftId(), method: currentMethod, amount: finalAmount, amountCents: finalAmount,
        creditCustomerId: currentMethod === "credit_internal" ? selectedCreditCustomer?.id : undefined,
        creditCustomerName: currentMethod === "credit_internal" ? selectedCreditCustomer?.full_name : undefined,
      }]);
      setCustomerAmount("");
      setCurrentMethod(null);
      setPaymentModalOpen(false);
    }
  };

  const saveCashierSettings = async (cashierSettings: any) => {
    platform.update("settings", (d: any) => { d.settings.cashier = cashierSettings; return d; });
    if (!isAdmin) return; // preferências do operador ficam no estado dele
    try {
      const currentRes = await fetch("/api/cashier/settings", { credentials: "include" });
      if (!currentRes.ok) throw new Error(`config do servidor (${currentRes.status})`);
      const current = await currentRes.json();
      const config = { ...current.config,
        discount: { ...current.config.discount, operatorMaxBps: Math.round(cashierSettings.maxDiscountPercent * 100) },
        requireMovementReason: cashierSettings.requireDrawerReason,
        peripherals: { ...current.config.peripherals,
          drawer: { ...current.config.peripherals.drawer, kickOnCashSale: cashierSettings.openDrawerOnCashSale },
          printer: { ...current.config.peripherals.printer, autoPrintReceipt: cashierSettings.printReceiptOnSale } } };
      const res = await apiRequest("PUT", "/api/cashier/settings", { config });
      if (!res.ok) throw new Error("servidor recusou a configuração");
    } catch (e: any) {
      toast({ title: "Configuração salva só neste usuário",
        description: `Não foi possível sincronizar com a empresa: ${String(e?.message || e).slice(0, 160)}`,
        variant: "destructive" });
    }
  };

  return (
    <div className="cashier-shell fixed inset-0 h-[100dvh] bg-black flex flex-col overflow-hidden">
      <div className="cashier-layout flex flex-col lg:flex-row flex-1 min-h-0 overflow-hidden relative" style={{ paddingTop: "72px", paddingBottom: "32px" }}>
        {/* Area Principal de Produtos */}
        <div className="cashier-products flex-1 flex flex-col min-h-0 min-w-0 overflow-hidden p-2 sm:p-3 lg:p-4">
          <div className="cashier-toolbar w-full flex items-center justify-between mb-2 shrink-0 gap-2">
            <Button 
              variant="outline" 
              size="sm"
              onClick={() => finalizeSale(true)}
              className="bg-blue-500/10 border-blue-500/20 text-blue-400 font-black uppercase italic tracking-widest text-[10px] h-9 px-3 sm:px-6 hover:bg-blue-500 hover:text-white transition-all shadow-[0_0_15px_rgba(59,130,246,0.1)]"
            >
              <Play className="w-4 h-4 mr-2" /> Venda Simulação (Teste)
            </Button>

            {/* Toggle cards / lista */}
            <button
              onClick={() => setViewMode(v => v === "cards" ? "list" : "cards")}
              title={viewMode === "cards" ? "Alternar para lista" : "Alternar para cards"}
              className="flex items-center gap-2 px-3 h-10 rounded-xl border border-white/10 bg-white/5 hover:bg-white/10 hover:border-primary/40 transition-all text-white/60 hover:text-primary"
            >
              {viewMode === "cards"
                ? <><List className="h-4 w-4" /><span className="text-[10px] font-black uppercase tracking-widest hidden sm:block">Lista</span></>
                : <><LayoutGrid className="h-4 w-4" /><span className="text-[10px] font-black uppercase tracking-widest hidden sm:block">Cards</span></>
              }
            </button>
          </div>
          
          <div className="cashier-products-scroll flex-1 min-h-0 overflow-y-auto pr-1 custom-scrollbar">
            {viewMode === "cards" ? (
              /* ── MODO CARDS ── */
              <div className="grid grid-cols-3 md:grid-cols-4 xl:grid-cols-4 2xl:grid-cols-5 3xl:grid-cols-6 gap-2 lg:gap-3 pb-2">
                {filteredMenuItems?.map((item: any) => (
                  <motion.div 
                    key={item.id} 
                    whileHover={{ y: -5 }} 
                    whileTap={{ scale: 0.95 }} 
                    onClick={() => addToCart(item as any)} 
                    className="cursor-pointer h-full group"
                  >
                    <Card className="h-full border-white/5 bg-zinc-900/40 overflow-hidden hover:border-primary/50 transition-all flex flex-col relative">
                      <Button 
                        variant="ghost" 
                        size="icon" 
                        className="absolute top-2 right-2 z-10 h-8 w-8 rounded-full bg-black/40 backdrop-blur-md border border-white/10 text-white hover:text-primary hover:bg-black/60 opacity-0 group-hover:opacity-100 transition-opacity"
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedProductForAdjust(item);
                          setAdjustProductModalOpen(true);
                        }}
                      >
                        <RotateCw className="h-4 w-4" />
                      </Button>

                      <div className="aspect-[4/3] lg:aspect-square w-full flex items-center justify-center p-0 bg-transparent relative overflow-hidden shrink-0">
                        {item.imageUrl ? (
                          <img 
                            src={item.imageUrl} 
                            alt={item.name} 
                            style={{ transform: `rotate(${item.rotation || 0}deg) scale(${(item.imageScale || 100) / 100})` }}
                            className="w-full h-full object-contain transition-all duration-500 drop-shadow-[0_10px_20px_rgba(0,0,0,0.4)]"
                          />
                        ) : (
                          <div className="w-full h-full flex items-center justify-center bg-white/5">
                            <Package className="h-10 w-10 text-white/5" />
                          </div>
                        )}
                      </div>
                      
                      <div className="p-2 lg:p-3 bg-gradient-to-t from-black/90 via-black/60 to-transparent flex flex-col justify-end flex-1 min-h-[54px] lg:min-h-[70px]">
                        <h3 className="text-white font-black text-[10px] md:text-xs uppercase italic line-clamp-2 leading-tight mb-1 group-hover:text-primary transition-colors">
                          {item.name}
                        </h3>
                        {(item as any).emLiquidacao && (
                          <span className="inline-flex items-center gap-0.5 text-[9px] font-black uppercase tracking-wide text-orange-500 mb-1">
                            <Flame className="h-2.5 w-2.5" />Em Liquidação
                          </span>
                        )}
                        <div className="flex items-center justify-between">
                          <span className="text-white/40 text-[8px] font-bold uppercase tracking-wider italic">
                            {(item as any).priceUnit === "package" ? "por embalagem" : ((item as any).unitType === "kg" ? "por Kg" : "por unidade")}
                          </span>
                          <p className="text-primary font-black text-sm md:text-base italic tracking-tighter">
                            {((item as any).priceUnit === "package" && (item as any).packagePrice !== undefined) ? `R$ ${((item as any).packagePrice / 100).toFixed(2)}` : `R$ ${(item.price / 100).toFixed(2)}`}
                          </p>
                        </div>
                      </div>
                    </Card>
                  </motion.div>
                ))}
              </div>
            ) : (
              /* ── MODO LISTA ── */
              <div className="flex flex-col gap-1 pb-2">
                {filteredMenuItems?.map((item: any) => (
                  <motion.div
                    key={item.id}
                    whileTap={{ scale: 0.98 }}
                    onClick={() => addToCart(item as any)}
                    className="cursor-pointer group flex items-center gap-3 px-4 py-3 rounded-xl border border-white/5 bg-zinc-900/40 hover:border-primary/40 hover:bg-primary/5 transition-all"
                  >
                    {/* Nome + badges */}
                    <div className="flex-1 min-w-0">
                      <p className="text-white font-black text-xs uppercase italic tracking-tight truncate group-hover:text-primary transition-colors">
                        {item.name}
                      </p>
                      <div className="flex items-center gap-2 mt-0.5">
                        <span className="text-white/30 text-[9px] font-bold uppercase">
                          {(item as any).priceUnit === "package" ? "por embalagem" : ((item as any).unitType === "kg" ? "por Kg" : "Unidade")}
                        </span>
                        {(item as any).emLiquidacao && (
                          <span className="inline-flex items-center gap-0.5 text-[9px] font-black uppercase text-orange-500">
                            <Flame className="h-2.5 w-2.5" />Liquidação
                          </span>
                        )}
                        {(item as any).sku && (
                          <span className="text-[9px] font-mono font-bold text-white/20">#{(item as any).sku}</span>
                        )}
                      </div>
                    </div>

                    {/* Preço + botão ajuste */}
                    <div className="flex items-center gap-2 shrink-0">
                      <p className="text-primary font-black text-sm italic tracking-tighter">
                        R$ {(item.price / 100).toFixed(2)}
                      </p>
                      <button
                        className="h-7 w-7 rounded-lg border border-white/10 bg-white/5 hover:bg-white/10 flex items-center justify-center text-white/40 hover:text-primary transition-all opacity-0 group-hover:opacity-100"
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedProductForAdjust(item);
                          setAdjustProductModalOpen(true);
                        }}
                      >
                        <RotateCw className="h-3 w-3" />
                      </button>
                    </div>
                  </motion.div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Sidebar Direita / Carrinho */}
        <div className="cashier-sidebar w-full lg:w-[400px] lg:shrink-0 border-t lg:border-t-0 lg:border-l border-white/10 bg-zinc-950/30 backdrop-blur-xl flex flex-col min-h-0 relative z-40">
          <div className="flex-1 flex flex-col min-h-0">
            <div className="cashier-search p-2.5 lg:p-4 border-b border-white/5 bg-white/5 shrink-0">
              <div className="grid grid-cols-[1fr_118px] gap-2 lg:flex lg:flex-col lg:gap-3">
                <div className="relative">
                  <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-white/20" />
                  <Input 
                    placeholder="BIPAR CÓDIGO OU BUSCAR..." 
                    value={searchTerm}
                    onChange={(e) => handleSearchChange(e.target.value)}
                    className="pl-10 h-10 lg:h-12 bg-black border-white/10 text-xs font-black italic rounded-xl focus:border-primary/50 text-white" 
                    autoFocus
                  />
                </div>
                <div className="relative">
                  <Input 
                    placeholder="COMANDA #" 
                    value={searchTicket}
                    onChange={(e) => setSearchTicket(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && loadTicketMutation.mutate(searchTicket)}
                    className="h-10 lg:h-12 bg-black border-white/10 text-xs font-black italic rounded-xl focus:border-primary/50 pr-10 text-white" 
                  />
                  <Button 
                    variant="ghost" 
                    size="icon" 
                    className="absolute right-1 top-1/2 -translate-y-1/2 h-10 w-10 text-primary hover:bg-primary/10"
                    onClick={() => loadTicketMutation.mutate(searchTicket)}
                    disabled={loadTicketMutation.isPending}
                  >
                    {loadTicketMutation.isPending ? <Loader2 className="w-5 h-5 animate-spin" /> : <Plus className="w-5 h-5" />}
                  </Button>
                </div>
              </div>
            </div>

                    <div className="cashier-cart-list flex-1 min-h-0 overflow-y-auto p-2.5 lg:p-4 space-y-2 lg:space-y-3 custom-scrollbar">
                      <div className="flex items-center gap-2 mb-2 flex-wrap">
                        <ShoppingCart className="w-4 h-4 text-primary" />
                        <h3 className="text-white font-black uppercase italic text-xs tracking-tighter">Itens no <span className="text-primary">Carrinho</span></h3>
                        <SaveStatusBadge status={platform.status} />
                        <div className="ml-auto">
                          <CashierOptionsMenu registerOpen={!!register} cartEmpty={cart.length === 0}
                            suspendedCount={suspended.length} canManageDrawer={true}
                            onAction={(a) => a === "close-register" ? setLocation("/caixa/fechar") : setOption(a)} />
                        </div>
                      </div>

                      {cart.length === 0 ? (
                        <div className="h-16 lg:h-40 flex flex-col items-center justify-center text-white/10 gap-1">
                          <ShoppingCart className="w-12 h-12 opacity-5" />
                          <p className="font-black uppercase text-[10px] tracking-widest">Carrinho Vazio</p>
                        </div>
                      ) : (
                        <div className="space-y-3">
                          {cart.map((i: any, index: number) => (
                            <div key={index} className="flex items-center justify-between gap-3 bg-white/5 p-3 rounded-xl border border-white/5 group hover:border-primary/30 transition-all">
                              <div className="flex items-center gap-3 flex-1 min-w-0">
                                <div className="w-10 h-10 rounded-lg bg-black/40 border border-white/5 flex items-center justify-center overflow-hidden shrink-0">
                                  {i.item.imageUrl ? (
                                    <img 
                                      src={i.item.imageUrl} 
                                      alt={i.item.name}
                                      style={{ 
                                        transform: `rotate(${i.item.rotation || 0}deg) scale(${(i.item.imageScale || 100) / 100})` 
                                      }}
                                      className="w-full h-full object-contain"
                                    />
                                  ) : (
                                    <Package className="w-5 h-5 text-white/10" />
                                  )}
                                </div>
                                <div className="flex-1 min-w-0">
                                  <h4 className="text-white text-[10px] font-black uppercase truncate leading-tight">{i.item.name}</h4>
                                  <div className="flex items-center gap-2">
                                    <p className="text-primary text-[10px] font-bold">R$ {((i.item.price * i.quantity) / 100).toFixed(2)}</p>
                                    <span className="text-white/20 text-[8px] font-bold uppercase italic">
                                      {((i.item as any).unitType === "kg" || (i.item as any).unit === "kg")
                                        ? `${i.quantity.toFixed(3)}kg x R$ ${(i.item.price / 100).toFixed(2)}`
                                        : `${i.quantity}un x R$ ${(i.item.price / 100).toFixed(2)}`
                                      }
                                    </span>
                                  </div>
                                </div>
                              </div>
                              <div className="flex items-center gap-2 bg-black/60 p-1 rounded-lg border border-white/10 shrink-0">
                                {((i.item as any).unitType === "kg" || (i.item as any).unit === "kg") ? (
                                  <Button 
                                    size="icon" 
                                    variant="ghost" 
                                    className="h-7 w-7 text-white/40 hover:text-primary hover:bg-primary/10 rounded-lg"
                                    onClick={() => {
                                      const weightStr = prompt(`Ajustar peso para ${i.item.name} (kg):`, i.quantity.toString());
                                      if (weightStr === null) return;
                                      const weight = parseFloat(weightStr.replace(",", "."));
                                      if (isNaN(weight) || weight <= 0) {
                                        toast({ title: "Peso Inválido", variant: "destructive" });
                                        return;
                                      }
                                      setCart((prev: any[]) => prev.map((item, idx) => 
                                        idx === index ? { ...item, quantity: weight } : item
                                      ));
                                    }}
                                  >
                                    <Maximize className="w-3.5 h-3.5" />
                                  </Button>
                                ) : (
                                  <>
                                    <Button size="icon" variant="ghost" className="h-7 w-7 text-white/60 hover:text-white" onClick={() => removeFromCart(i.item.id)}>
                                      <Minus className="w-3 h-3" />
                                    </Button>
                                    <span className="text-white font-black text-xs italic w-14 text-center">
                                      {i.quantity}
                                    </span>
                                    <Button size="icon" variant="ghost" className="h-7 w-7 text-primary hover:bg-primary/10" onClick={() => addToCart(i.item)}>
                                      <Plus className="w-3 h-3" />
                                    </Button>
                                  </>
                                )}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>

            <div className="cashier-footer p-2.5 lg:p-3 bg-zinc-900/95 backdrop-blur-xl border-t border-white/10 space-y-1.5 shrink-0">
              <PaymentComposer totalCents={total} payments={draft.payments} settings={settings}
                onChange={(next) => patchDraft({ payments: next })}
                onRequestCreditInternal={(amountCents) => {
                  if (cart.length === 0) { toast({ title: "Carrinho Vazio", variant: "destructive" }); return; }
                  setCurrentMethod("credit_internal");
                  setCustomerAmount((amountCents / 100).toFixed(2));
                  setPaymentModalOpen(true);
                }} />

              <AnimatePresence>
                {showFiscalFields && (
                  <motion.div 
                    initial={{ opacity: 0, height: 0, marginBottom: 0 }} 
                    animate={{ opacity: 1, height: "auto", marginBottom: 4 }}
                    exit={{ opacity: 0, height: 0, marginBottom: 0 }}
                    className="space-y-1 overflow-hidden"
                  >
                    <p className="text-[8px] font-black uppercase text-primary tracking-widest leading-none">Identificação NFC-e</p>
                    <Input 
                      placeholder="CPF/CNPJ" 
                      value={customerInfo.taxId} 
                      onChange={e => setCustomerInfo((prev: any) => ({ ...prev, taxId: e.target.value }))}
                      className="h-7 bg-black border-white/10 text-[9px] font-black italic rounded text-white"
                    />
                    <Input 
                      placeholder="NOME COMPLETO" 
                      value={customerInfo.name} 
                      onChange={e => setCustomerInfo((prev: any) => ({ ...prev, name: e.target.value }))}
                      className="h-7 bg-black border-white/10 text-[9px] font-black italic rounded text-white"
                    />
                  </motion.div>
                )}
              </AnimatePresence>

              {discountCents > 0 && (
                <div className="space-y-0.5 text-[10px] font-black uppercase">
                  <div className="flex justify-between"><span className="text-zinc-500">Subtotal</span><span className="text-white">R$ {(subtotal / 100).toFixed(2)}</span></div>
                  <div className="flex justify-between"><span className="text-zinc-500">Desconto{draft.discount?.reason ? ` (${draft.discount.reason})` : ""}</span><span className="text-amber-400">- R$ {(discountCents / 100).toFixed(2)}</span></div>
                </div>
              )}
              <div className="flex items-end justify-between">
                <span className="text-white/40 font-black uppercase text-[8px] tracking-[0.2em] pb-0.5">Total Geral</span>
                <span className="text-primary text-2xl font-black italic tracking-tighter drop-shadow-[0_0_10px_rgba(0,229,255,0.3)] leading-none">
                  R$ {(total / 100).toFixed(2)}
                </span>
              </div>

              <div className="grid grid-cols-2 lg:grid-cols-1 gap-2">
              <Button
                variant="outline"
                className={`w-full flex items-center justify-center h-11 lg:h-10 border-white/10 transition-all gap-2 rounded-xl ${showFiscalFields ? 'bg-primary/20 text-primary border-primary/50' : 'bg-zinc-900/50 text-white hover:border-primary/50 hover:bg-primary/5'}`}
                onClick={handleFiscalToggle}
              >
                <Landmark className="w-4 h-4" />
                <span className="text-[9px] font-black uppercase tracking-wider truncate">NFC-e (CPF/CNPJ)</span>
              </Button>

              <Button 
                className="w-full h-11 lg:h-12 bg-primary text-black font-black uppercase italic text-sm rounded-lg shadow-[0_0_20px_rgba(0,229,255,0.2)] hover:scale-[1.01] active:scale-95 transition-all" 
                onClick={() => finalizeSale(false)} 
                disabled={saleMutation.isPending || cart.length === 0}
              >
                {saleMutation.isPending ? <Loader2 className="animate-spin w-5 h-5" /> : "FINALIZAR VENDA"}
              </Button>
              </div>
            </div>
          </div>
        </div>
      </div>

      <DrawerDialog kind={option === "open-drawer" ? "abertura_manual" : option === "sangria" ? "sangria" : option === "suprimento" ? "suprimento" : null}
        open={["open-drawer", "sangria", "suprimento"].includes(option ?? "")}
        onOpenChange={(o) => !o && setOption(null)} requireReason={settings.requireDrawerReason}
        operatorName={operatorName} printerSettings={settings.printer} />
      <DiscountDialog open={option === "discount"} onOpenChange={(o) => !o && setOption(null)}
        subtotalCents={subtotal} current={draft.discount} settings={settings} isAdmin={isAdmin}
        onApply={(discount) => patchDraft({ discount })} />
      <SuspendSaleDialog open={option === "suspend"} onOpenChange={(o) => !o && setOption(null)}
        onSuspend={async (label) => {
          await cashierApi.suspendSale(label, { ...draft, registerId: register?.id ?? null });
          sessionStorage.removeItem("aura-sale-idempotency-key");
      patchDraft({ cart: [], payments: [], discount: null, activeSuspendedId: null,
            customer: { name: "", taxId: "", email: "" } });
          queryClient.invalidateQueries({ queryKey: ["/api/cash-register/suspended-sales"] });
        }} />
      <SuspendedSalesDialog open={option === "resume"} onOpenChange={(o) => !o && setOption(null)}
        resumeDisabledReason={cart.length > 0 ? "Suspenda ou esvazie a venda atual antes de retomar outra." : null}
        onResume={(sale) => patchDraft({ ...sale.draft, activeSuspendedId: sale.id })} />
      <ShiftReportDialog mode={option === "leitura-x" ? "x" : option === "reducao-z" ? "z" : option === "shift-report" ? "report" : null}
        open={["leitura-x", "reducao-z", "shift-report"].includes(option ?? "")}
        onOpenChange={(o) => !o && setOption(null)}
        onClosed={() => queryClient.invalidateQueries({ queryKey: ["/api/cash-register/open"] })}
        operatorName={operatorName} printerSettings={settings.printer} />
      <CashierSettingsDialog open={option === "settings"} onOpenChange={(o) => !o && setOption(null)}
        settings={settings} onSave={saveCashierSettings} />

      {/* Weight Input Modal */}
      <Dialog open={weightModalOpen} onOpenChange={setWeightModalOpen}>
        <DialogContent className="bg-zinc-900 border-white/10 text-white max-w-sm rounded-2xl">
          <DialogHeader>
            <DialogTitle className="text-xl font-black italic uppercase tracking-tighter text-primary flex items-center gap-2">
              ⚖️ {activeItemForWeight?.name}
            </DialogTitle>
            <p className="text-white/30 text-[10px] font-black uppercase tracking-widest">
              R$ {activeItemForWeight ? (activeItemForWeight.price / 100).toFixed(2).replace(".", ",") : "0,00"} / kg
            </p>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <Label className="text-xs font-black uppercase tracking-widest text-white/40">Peso em kg</Label>
              <Input
                autoFocus
                value={weightInputValue}
                onChange={(e) => setWeightInputValue(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && handleWeightSubmit()}
                className="bg-black border-white/10 h-16 text-4xl font-black text-center text-primary tracking-widest rounded-xl"
                placeholder="0.000"
              />
            </div>

            {/* Preview do total em tempo real */}
            {(() => {
              const w = parseFloat(weightInputValue.replace(",", "."));
              const pricePerKg = activeItemForWeight?.price || 0;
              const total = !isNaN(w) && w > 0 ? w * pricePerKg : 0;
              return (
                <div className={`rounded-xl border px-4 py-3 flex items-center justify-between transition-all ${total > 0 ? "bg-primary/10 border-primary/30" : "bg-white/5 border-white/10"}`}>
                  <div className="text-[10px] font-black uppercase tracking-widest text-white/40">
                    {!isNaN(w) && w > 0 ? `${w.toFixed(3)} kg × R$ ${(pricePerKg / 100).toFixed(2).replace(".", ",")} =` : "Total"}
                  </div>
                  <div className={`text-2xl font-black italic ${total > 0 ? "text-primary" : "text-white/20"}`}>
                    R$ {(total / 100).toFixed(2).replace(".", ",")}
                  </div>
                </div>
              );
            })()}

            <Button 
              className="w-full h-14 bg-primary text-black font-black uppercase italic text-lg rounded-xl shadow-[0_0_20px_rgba(0,229,255,0.3)] disabled:opacity-40"
              onClick={handleWeightSubmit}
              disabled={(() => { const w = parseFloat(weightInputValue.replace(",", ".")); return isNaN(w) || w <= 0; })()}
            >
              Confirmar Peso
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={paymentModalOpen} onOpenChange={setPaymentModalOpen}>
        <DialogContent className="bg-zinc-950 border-white/10 text-white sm:max-w-md p-10 rounded-3xl shadow-2xl z-[999]">
          <DialogHeader>
            <DialogTitle className="text-white uppercase italic tracking-tighter text-3xl font-black">
              PAGAMENTO: <span className="text-primary">{currentMethod === "credit_internal" ? "CRÉDITO INTERNO" : currentMethod?.toUpperCase()}</span>
            </DialogTitle>
          </DialogHeader>
          {currentMethod === "credit_internal" && (
            <div className="space-y-3">
              <Input
                placeholder="BUSCAR CLIENTE POR NOME, CPF OU TELEFONE..."
                value={creditCustomerSearch}
                onChange={e => setCreditCustomerSearch(e.target.value)}
                className="bg-black border-white/10 text-white h-11 text-xs font-black rounded-xl"
                autoFocus
              />
              <div className="max-h-48 overflow-y-auto space-y-2">
                {isLoadingCreditCustomers ? (
                  <div className="text-center text-white/30 text-xs font-black py-5">CONSULTANDO CLIENTES...</div>
                ) : creditCustomers.length === 0 ? (
                  <div className="text-center text-white/30 text-xs font-black py-5">NENHUM CLIENTE ENCONTRADO</div>
                ) : creditCustomers.map((customer: any) => (
                  <button
                    key={customer.id}
                    type="button"
                    onClick={() => setSelectedCreditCustomer(customer)}
                    className={`w-full text-left p-3 rounded-xl border transition-all ${selectedCreditCustomer?.id === customer.id ? "border-purple-400 bg-purple-500/10" : "border-white/10 bg-white/5 hover:border-purple-400/40"}`}
                  >
                    <div className="flex justify-between gap-3">
                      <span className="text-white font-black uppercase text-xs">{customer.full_name}</span>
                      <span className={`text-[9px] font-black uppercase ${customer.status === "blocked" ? "text-red-500" : customer.status === "attention" ? "text-yellow-400" : "text-green-400"}`}>{customer.status}</span>
                    </div>
                    <div className="text-white/40 text-[9px] mt-1">CPF {customer.cpf} • Disponível R$ {Number(customer.available || 0).toFixed(2)}</div>
                  </button>
                ))}
              </div>
              {selectedCreditCustomer && (
                <div className="rounded-xl border border-purple-400/30 bg-purple-500/10 p-3 text-xs">
                  <div className="flex justify-between"><span className="text-white/40 uppercase font-black">Cliente</span><span className="text-white font-black">{selectedCreditCustomer.full_name}</span></div>
                  <div className="flex justify-between mt-1"><span className="text-white/40 uppercase font-black">Limite disponível</span><span className="text-purple-300 font-black">R$ {Number(selectedCreditCustomer.available || 0).toFixed(2)}</span></div>
                </div>
              )}
            </div>
          )}
          <div className="space-y-8 pt-6">
            <div className="flex justify-between items-center bg-red-500/10 p-4 rounded-2xl border border-red-500/20">
              <span className="text-zinc-500 uppercase font-black text-xs tracking-widest">Total Restante</span>
              <span className="text-4xl font-black italic text-red-500">R$ {(remainingTotal / 100).toFixed(2)}</span>
            </div>
            <div className="space-y-4">
              <label className="text-zinc-500 text-[10px] uppercase font-black tracking-widest pl-2">
                {currentMethod === "cash" ? "Valor Recebido em Dinheiro" : "Valor a Pagar"}
              </label>
              <Input 
                type="text" 
                value={customerAmount} 
                onChange={(e) => setCustomerAmount(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') addPayment(); }}
                className="bg-black border-white/10 text-white text-5xl h-24 font-black italic rounded-3xl text-center focus:border-primary/50 shadow-inner" 
                autoFocus 
              />
            </div>
            {currentMethod === "credit_internal" && selectedCreditCustomer && (
              <div className="rounded-xl border border-purple-400/20 bg-purple-500/5 px-4 py-3 text-[10px] font-black uppercase text-purple-300">
                Compra vinculada a {selectedCreditCustomer.full_name}
              </div>
            )}
            {currentMethod === "cash" && (() => {
              const received = Math.round(Number(customerAmount.replace(",", ".")) * 100);
              const diff = received - remainingTotal;
              if (isNaN(received) || received <= 0) return null;
              if (diff > 0) return (
                <div className="flex justify-between items-center bg-green-500/10 p-4 rounded-2xl border border-green-500/30">
                  <span className="text-green-400 uppercase font-black text-xs tracking-widest">💰 TROCO</span>
                  <span className="text-3xl font-black italic text-green-400">R$ {(diff / 100).toFixed(2)}</span>
                </div>
              );
              if (diff < 0) return (
                <div className="flex justify-between items-center bg-yellow-500/10 p-4 rounded-2xl border border-yellow-500/30">
                  <span className="text-yellow-400 uppercase font-black text-xs tracking-widest">⚠️ FALTA</span>
                  <span className="text-3xl font-black italic text-yellow-400">R$ {(Math.abs(diff) / 100).toFixed(2)}</span>
                </div>
              );
              return (
                <div className="flex justify-between items-center bg-green-500/10 p-4 rounded-2xl border border-green-500/30">
                  <span className="text-green-400 uppercase font-black text-xs tracking-widest">✅ VALOR EXATO</span>
                  <span className="text-3xl font-black italic text-green-400">Sem troco</span>
                </div>
              );
            })()}
            <Button 
              className="w-full h-20 bg-primary text-black font-black uppercase italic text-2xl rounded-2xl hover:scale-[1.02] active:scale-95 transition-all shadow-lg" 
              onClick={addPayment}
            >
              CONFIRMAR VALOR
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <ProductAdjustModal 
        isOpen={adjustProductModalOpen} 
        onClose={() => setAdjustProductModalOpen(false)} 
        product={selectedProductForAdjust}
        onSave={(data: any) => updateProductAdjustmentMutation.mutate({ id: selectedProductForAdjust.id, ...data })}
        isPending={updateProductAdjustmentMutation.isPending}
      />
    </div>
  );
}

function ProductAdjustModal({ isOpen, onClose, product, onSave, isPending }: any) {
  const [rotation, setRotation] = useState(product?.rotation || 0);
  const [scale, setScale] = useState(product?.imageScale || 100);

  useEffect(() => {
    if (product) {
      setRotation(product.rotation || 0);
      setScale(product.imageScale || 100);
    }
  }, [product, isOpen]);

  if (!product) return null;

  return (
    <Dialog open={isOpen} onOpenChange={onClose}>
      <DialogContent className="bg-zinc-950 border-white/10 text-white sm:max-w-md p-6 rounded-3xl shadow-2xl z-[1000] max-h-[90vh] overflow-y-auto">
        <DialogHeader className="pb-2">
          <DialogTitle className="text-white uppercase italic tracking-tighter text-2xl font-black">
            AJUSTAR: <span className="text-primary">{product.name}</span>
          </DialogTitle>
        </DialogHeader>
        
        <div className="space-y-6 pt-2">
          <div className="aspect-square w-full max-w-[280px] mx-auto bg-white/5 rounded-2xl flex items-center justify-center overflow-hidden border border-white/5">
            {product.imageUrl ? (
              <img 
                src={product.imageUrl} 
                alt={product.name} 
                style={{ transform: `rotate(${rotation}deg) scale(${scale / 100})` }}
                className="w-40 h-40 object-contain transition-transform duration-200"
              />
            ) : (
              <Package className="h-12 w-12 text-white/10" />
            )}
          </div>

          <div className="space-y-5">
            <div className="space-y-2">
              <div className="flex justify-between items-center">
                <Label className="text-white/40 text-[10px] font-black uppercase tracking-widest flex items-center gap-2">
                  <RotateCw className="w-3 h-3" /> Rotação: {rotation}°
                </Label>
                <Button variant="ghost" size="sm" className="h-6 text-[8px] font-black uppercase text-primary hover:bg-white/5" onClick={() => setRotation(0)}>RESET</Button>
              </div>
              <Slider 
                value={[rotation]} 
                min={0} 
                max={360} 
                step={1} 
                onValueChange={([val]) => setRotation(val)}
                className="py-2"
              />
            </div>

            <div className="space-y-2">
              <div className="flex justify-between items-center">
                <Label className="text-white/40 text-[10px] font-black uppercase tracking-widest flex items-center gap-2">
                  <Maximize className="w-3 h-3" /> Escala: {scale}%
                </Label>
                <Button variant="ghost" size="sm" className="h-6 text-[8px] font-black uppercase text-primary hover:bg-white/5" onClick={() => setScale(100)}>RESET</Button>
              </div>
              <Slider 
                value={[scale]} 
                min={50} 
                max={200} 
                step={1} 
                onValueChange={([val]) => setScale(val)}
                className="py-2"
              />
            </div>
          </div>

          <Button 
            className="w-full h-12 bg-primary text-black font-black uppercase italic text-base rounded-xl hover:scale-[1.01] active:scale-95 transition-all shadow-lg mt-2" 
            onClick={() => onSave({ rotation, imageScale: scale })}
            disabled={isPending}
          >
            {isPending ? <Loader2 className="animate-spin w-5 h-5" /> : "SALVAR ALTERAÇÕES"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
