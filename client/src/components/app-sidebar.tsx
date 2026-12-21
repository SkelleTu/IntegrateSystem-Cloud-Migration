import { 
  Sidebar, 
  SidebarContent, 
  SidebarGroup, 
  SidebarGroupContent, 
  SidebarGroupLabel, 
  SidebarMenu, 
  SidebarMenuButton, 
  SidebarMenuItem,
  useSidebar
} from "@/components/ui/sidebar"
import { 
  Home, 
  ClipboardList, 
  BarChart3, 
  Scissors, 
  LogOut, 
  Landmark, 
  Search, 
  ShoppingCart, 
  Lock, 
  UserPlus, 
  ShieldAlert, 
  Palette,
  Building2,
  Trash2,
  Plus,
  Fingerprint,
  History,
  X,
  FileText,
  Monitor,
  ShieldCheck,
  BrainCircuit,
  Car
} from "lucide-react"
import { useLocation } from "wouter"
import { useUser } from "@/hooks/use-auth"
import { useMutation, useQuery } from "@tanstack/react-query"
import { apiRequest, queryClient } from "@/lib/queryClient"
import { useToast } from "@/hooks/use-toast"
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Button } from "@/components/ui/button"
import { useState, useEffect } from "react"
const auraLogo = "/aura-system-logo.webp?v=1";
import { MasterPasswordGuard } from "@/components/MasterPasswordGuard"

export function AppSidebar({ side = "right" }: { side?: "left" | "right" }) {
  const [, setLocation] = useLocation();
  const { data: user } = useUser();
  const { toast } = useToast();
  const { setOpen } = useSidebar();
  const [guardOpen, setGuardOpen] = useState(false);
  const [pendingUrl, setPendingUrl] = useState<string | null>(null);
  const [registerOpen, setRegisterOpen] = useState(false);
  const [adminPanelOpen, setAdminPanelOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [enterprisesOpen, setEnterprisesOpen] = useState(false);
  const [timeClockOpen, setTimeClockOpen] = useState(false);
  const [fingerprintScanning, setFingerprintScanning] = useState<{
    open: boolean;
    onScan: () => void;
    title: string;
    description: string;
  }>({
    open: false,
    onScan: () => {},
    title: "",
    description: ""
  });
  const [newBarber, setNewBarber] = useState({ username: "", password: "" });
  const [newEnterprise, setNewEnterprise] = useState({ name: "", slug: "" });

  const { data: appSettings } = useQuery<any>({
    queryKey: ["/api/settings"]
  });

  const [localSettings, setLocalSettings] = useState<any>({
    siteName: "",
    logoUrl: "",
    primaryColor: "#00FF66",
    backgroundColor: "#0a0a0b"
  });

  useEffect(() => {
    if (appSettings) {
      setLocalSettings(appSettings);
      document.documentElement.style.setProperty('--primary', appSettings.primaryColor);
      document.documentElement.style.setProperty('--radius', appSettings.borderRadius);
      if (appSettings.backgroundColor) {
        document.body.style.backgroundColor = appSettings.backgroundColor;
      }
      if (appSettings.bgImageUrl) {
        document.body.style.backgroundImage = `url(${appSettings.bgImageUrl})`;
        document.body.style.backgroundSize = 'cover';
        document.body.style.backgroundAttachment = 'fixed';
      } else {
        document.body.style.backgroundImage = 'none';
      }
    }
  }, [appSettings]);

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>, field: string) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const formData = new FormData();
    formData.append("file", file);

    try {
      const res = await fetch("/api/admin/upload", {
        method: "POST",
        body: formData,
      });
      const data = await res.json();
      if (data.url) {
        setLocalSettings((prev: any) => ({ ...prev, [field]: data.url }));
        toast({ title: "Upload concluído" });
      }
    } catch (err) {
      toast({ title: "Erro no upload", variant: "destructive" });
    }
  };

  const { data: enterprisesList, refetch: refetchEnterprises } = useQuery<any[]>({
    queryKey: ["/api/admin/enterprises"],
    enabled: enterprisesOpen && user?.username === "SkelleTu"
  });

  const createEnterpriseMutation = useMutation({
    mutationFn: async (data: typeof newEnterprise) => {
      const res = await apiRequest("POST", "/api/admin/enterprises", data);
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Sucesso", description: "Empresa criada com sucesso!" });
      setNewEnterprise({ name: "", slug: "" });
      refetchEnterprises();
    }
  });

  const updateEnterpriseStatusMutation = useMutation({
    mutationFn: async ({ id, status }: { id: number; status: string }) => {
      const res = await apiRequest("PUT", `/api/admin/enterprises/${id}/status`, { status });
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Sucesso", description: "Status da instituição atualizado!" });
      refetchEnterprises();
    }
  });

  const deleteEnterpriseMutation = useMutation({
    mutationFn: async (id: number) => {
      await apiRequest("DELETE", `/api/admin/enterprises/${id}`);
    },
    onSuccess: () => {
      toast({ title: "Sucesso", description: "Empresa removida com sucesso!" });
      refetchEnterprises();
    }
  });

  const updateSettingsMutation = useMutation({
    mutationFn: async (data: any) => {
      const res = await apiRequest("POST", "/api/settings", data);
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/settings"] });
      toast({ title: "Sucesso", description: "Configurações artísticas atualizadas!" });
      setSettingsOpen(false);
    }
  });

  const { data: usersList, refetch: refetchUsers } = useQuery<any[]>({
    queryKey: ["/api/admin/users"],
    enabled: adminPanelOpen && user?.username === "SkelleTu"
  });

  const registerBarberMutation = useMutation({
    mutationFn: async (data: typeof newBarber) => {
      const res = await apiRequest("POST", "/api/admin/register-barber", data);
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Sucesso", description: "Funcionário cadastrado com sucesso!" });
      setRegisterOpen(false);
      setNewBarber({ username: "", password: "" });
    },
    onError: (error: any) => {
      toast({ title: "Erro", description: error.message, variant: "destructive" });
    }
  });

  const deleteUserMutation = useMutation({
    mutationFn: async (id: number) => {
      await apiRequest("DELETE", `/api/admin/users/${id}`);
    },
    onSuccess: () => {
      toast({ title: "Sucesso", description: "Usuário removido com sucesso!" });
      refetchUsers();
    }
  });

  const logoutMutation = useMutation({
    mutationFn: async () => {
      await apiRequest("POST", "/api/auth/logout");
    },
    onSuccess: () => {
      queryClient.setQueryData(["/api/user"], null);
      queryClient.clear();
      setLocation("/login");
    },
    onError: (error: any) => {
      toast({
        title: "Falha ao sair",
        description: error?.message || "Não foi possível encerrar a sessão. Tente novamente.",
        variant: "destructive",
      });
    },
  });

  const { data: timeClockStatus, refetch: refetchStatus } = useQuery<any>({
    queryKey: ["/api/time-clock/status"],
    enabled: !!user
  });

  const { data: timeClockHistory, refetch: refetchHistory } = useQuery<any[]>({
    queryKey: ["/api/time-clock/history"],
    enabled: !!user // Changed to always refetch when logged in
  });

  const registerFingerprintMutation = useMutation({
    mutationFn: async () => {
      try {
        toast({ title: "Iniciando...", description: "Por favor, siga as instruções do seu navegador para ler sua digital." });
        
        const challenge = window.crypto.getRandomValues(new Uint8Array(32));
        const credential = await navigator.credentials.create({
          publicKey: {
            challenge,
            rp: { name: "Aura" },
            user: {
              id: window.crypto.getRandomValues(new Uint8Array(16)),
              name: user?.username || "user",
              displayName: user?.username || "User"
            },
            pubKeyCredParams: [{ alg: -7, type: "public-key" }],
            authenticatorSelection: {
              authenticatorAttachment: "platform",
              userVerification: "required"
            },
            timeout: 60000
          }
        });
        
        if (!credential) throw new Error("Falha ao acessar sensor biométrico.");
        
        // Usamos o ID real do sensor WebAuthn
        const fpId = (credential as any).id;
        
        const res = await apiRequest("POST", "/api/auth/register-fingerprint", { fingerprintId: fpId });
        return res.json();
      } catch (err: any) {
        console.error("Erro no cadastro biométrico:", err);
        if (err.name === "NotAllowedError") {
          throw new Error("Operação cancelada ou sensor não encontrado. Certifique-se de que seu dispositivo suporta biometria e que o site tem permissão.");
        }
        throw new Error("Erro ao ler digital real. Tente novamente.");
      }
    },
    onSuccess: () => {
      toast({ title: "Sucesso", description: "Sua digital foi cadastrada com sucesso no banco de dados!" });
      queryClient.invalidateQueries({ queryKey: ["/api/user"] });
    },
    onError: (error: any) => toast({ title: "Falha", description: error.message, variant: "destructive" })
  });

  const registerClockMutation = useMutation({
    mutationFn: async (type: string) => {
      if (!user?.fingerprintId) throw new Error("Cadastre sua digital primeiro!");
      
      try {
        const challenge = window.crypto.getRandomValues(new Uint8Array(32));
        
        // Converte o ID salvo de volta para Buffer para o WebAuthn validar
        const savedId = Uint8Array.from(atob(user.fingerprintId.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));

        const assertion = await navigator.credentials.get({
          publicKey: {
            challenge,
            allowCredentials: [{
              id: savedId,
              type: "public-key"
            }],
            userVerification: "required",
            timeout: 60000
          }
        });

        if (!assertion) throw new Error("Verificação falhou.");
        
        const res = await apiRequest("POST", "/api/time-clock/register", { 
          type, 
          fingerprintId: user.fingerprintId 
        });
        return res.json();
      } catch (err: any) {
        console.error("Erro na validação biométrica:", err);
        throw new Error("Digital não reconhecida ou operação cancelada.");
      }
    },
    onSuccess: (data) => {
      const labels: Record<string, string> = {
        in: "Expediente Iniciado",
        break_start: "Intervalo Iniciado",
        break_end: "Expediente Retomado",
        out: "Expediente Finalizado"
      };
      toast({ title: labels[data.type] || "Ponto Registrado", description: "Ponto batido com sucesso!" });
      
      // Manually update the query cache for immediate UI feedback
      queryClient.setQueryData(["/api/time-clock/status"], { latest: data });
      
      refetchStatus();
      refetchHistory();
    },
    onError: (error: any) => toast({ title: "Erro", description: error.message, variant: "destructive" })
  });

  const getNextAction = () => {
    if (!timeClockStatus?.latest) return { type: "in", label: "Iniciar Expediente" };
    const lastType = timeClockStatus.latest.type;
    
    // Se o último ponto foi "in", o próximo é "break_start" (Intervalo)
    if (lastType === "in") return { type: "break_start", label: "Intervalo" };
    
    // Se o último ponto foi "break_start", o próximo é "break_end" (Retomar Expediente)
    if (lastType === "break_start") return { type: "break_end", label: "Retomar Expediente" };
    
    // Se o último ponto foi "break_end", o próximo é "out" (Término de Expediente)
    if (lastType === "break_end") return { type: "out", label: "Término de Expediente" };
    
    // Se o último ponto foi "out", o ciclo reinicia com "in" (Iniciar Expediente)
    return { type: "in", label: "Iniciar Expediente" };
  };

  const currentAction = getNextAction();

  const navItems = [
    { title: "Dashboard", url: "/app", icon: Home },
    { title: "Funcionários", url: "/funcionarios", icon: Fingerprint },
    { title: "Caixa", url: "/caixa", icon: ClipboardList },
    { title: "Financeiro", url: "/financeiro", icon: Landmark, adminOnly: true },
    { title: "Fiscal / Impressão", url: "/fiscal", icon: FileText, adminOnly: true },
    { title: "AURA WINDOWS", url: "/aura-windows", icon: Monitor, adminOnly: true },
    { title: "Relatórios", url: "/relatorios", icon: BarChart3 },
    { title: "Central de Marketing IA", url: "/marketing", icon: BrainCircuit, adminOnly: true },
    { title: "Estoque", url: "/inventory", icon: Search, adminOnly: true },
    { title: "Tablet Cliente", url: "/cart", icon: ShoppingCart },
    { title: "Sistema de Etiquetas", url: "/admin/labels", icon: FileText, ownerOnly: true },
    { title: "Duzzy Mobility", url: "/duzzy-mobility", icon: Car, ownerOnly: true },
  ]

  if (!user) return null;

  const handleNav = (url: string, adminOnly?: boolean, ownerOnly?: boolean) => {
    if (!user) return;
    const isMasterAccount = user?.role === "owner" ||
      String(user?.username || "").trim().toLowerCase() === "skelletu";
    const routeModules: Record<string, string> = {
      "/app": "dashboard", "/caixa": "cashier",
      "/financeiro": "finance", "/fiscal": "fiscal", "/aura-windows": "settings",
      "/relatorios": "reports", "/inventory": "inventory", "/admin/labels": "labels",
      "/marketing": "marketing", "/duzzy-mobility": "mobility",
    };
    const module = routeModules[url];
    const grants = user?.permissions as Record<string, Record<string, boolean>> | undefined;
    const hasConfiguredScopes = Boolean(grants && Object.keys(grants).length);
    const grant = module ? grants?.[module] || {} : {};
    const hasView = grant.view === true || grant.create === true || grant.edit === true ||
      grant.delete === true || grant.approve === true || grant.administer === true;
    const legacyAllowed = ownerOnly ? isMasterAccount
      : adminOnly ? ["admin", "owner"].includes(String(user?.role || "").toLowerCase())
      : ["admin", "owner", "barber"].includes(String(user?.role || "").toLowerCase());
    const allowed = isMasterAccount || url === "/funcionarios" || (hasConfiguredScopes ? (module ? hasView : url === "/cart") : legacyAllowed);

    if (allowed) {
      setLocation(url);
      setOpen(false);
      return;
    }
    // Preserve the existing temporary master-elevation flow for denied operations.
    setPendingUrl(url);
    setGuardOpen(true);
  };

  const handleAuthorizedNav = () => {
    if (pendingUrl) {
      setLocation(pendingUrl);
      setPendingUrl(null);
      setOpen(false);
    }
  };

  return (
    <Sidebar 
      data-tour="sidebar-area"
      side={side} 
      collapsible="icon" 
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      className={user?.username === "SkelleTu" ? "bg-floating-icons z-[100]" : "bg-zinc-950 z-[100]"}
    >
      <div className="md:hidden flex items-center justify-between p-4 border-b border-white/5 bg-black/50">
        <div className="flex items-center justify-center">
          <img src={auraLogo} alt="Aura Logo" className="h-10 w-auto object-contain" />
        </div>
        <Button variant="ghost" size="icon" onClick={() => setOpen(false)}>
          <X className="w-6 h-6 text-white" />
        </Button>
      </div>
      <SidebarContent className="bg-transparent backdrop-blur-xl text-white">
        <SidebarGroup>
          <SidebarGroupLabel className="text-zinc-500 uppercase font-black italic tracking-widest text-[10px]">Menu Principal</SidebarGroupLabel>
          <SidebarGroupContent>
            <SidebarMenu>
              {navItems.map((item) => {

                return (
                  <SidebarMenuItem key={item.title}>
                    <SidebarMenuButton 
                      onClick={() => handleNav(item.url, item.adminOnly, item.ownerOnly)}
                      className={`transition-colors py-6 relative group hover:bg-primary/10 hover:text-primary`}
                    >
                      <item.icon className="w-5 h-5" />
                      <span className="font-bold uppercase italic tracking-tighter">{item.title}</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                );
              })}

              {(user.role === "admin" || user.role === "owner") && (
                <SidebarMenuItem>
                  <SidebarMenuButton 
                    onClick={() => setRegisterOpen(true)}
                    className="hover:bg-primary/10 hover:text-primary transition-colors py-6"
                  >
                    <UserPlus className="w-5 h-5" />
                    <span className="font-bold uppercase italic tracking-tighter">Cadastrar Funcionário</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              )}

              {user.role === "owner" && (
                <>
                  <SidebarMenuItem>
                    <SidebarMenuButton 
                      onClick={() => setSettingsOpen(true)}
                      className="hover:bg-purple-500/10 hover:text-purple-500 transition-colors py-6"
                    >
                      <Palette className="w-5 h-5" />
                      <span className="font-bold uppercase italic tracking-tighter">Estética do App</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                  <SidebarMenuItem>
                    <SidebarMenuButton 
                      onClick={() => setAdminPanelOpen(true)}
                      className="hover:bg-yellow-500/10 hover:text-yellow-500 transition-colors py-6"
                    >
                      <ShieldAlert className="w-5 h-5" />
                      <span className="font-bold uppercase italic tracking-tighter">Gestão de Contas</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                  <SidebarMenuItem>
                    <SidebarMenuButton 
                      onClick={() => setEnterprisesOpen(true)}
                      className="hover:bg-blue-500/10 hover:text-blue-500 transition-colors py-6 relative"
                    >
                      <Building2 className="w-5 h-5" />
                      <span className="font-bold uppercase italic tracking-tighter">Gerenciar Instituições</span>
                      {enterprisesList && enterprisesList.filter(e => e.status === 'pending').length > 0 && (
                        <span className="absolute right-2 top-2 bg-primary text-black text-[10px] font-black px-1.5 py-0.5 rounded-full animate-pulse">
                          {enterprisesList.filter(e => e.status === 'pending').length}
                        </span>
                      )}
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                  <SidebarMenuItem>
                    <SidebarMenuButton 
                      onClick={() => setLocation("/admin/monitoring")}
                      className="hover:bg-green-500/10 hover:text-green-500 transition-colors py-6"
                    >
                      <BarChart3 className="w-5 h-5" />
                      <span className="font-bold uppercase italic tracking-tighter">Monitoramento Global</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                  <SidebarMenuItem>
                    <SidebarMenuButton
                      onClick={() => { setLocation("/backup"); setOpen(false); }}
                      className="hover:bg-primary/10 hover:text-primary transition-colors py-6"
                    >
                      <ShieldCheck className="w-5 h-5" />
                      <span className="font-bold uppercase italic tracking-tighter">Backup & Dados</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                </>
              )}

              <SidebarMenuItem>
                <SidebarMenuButton 
                  onClick={() => logoutMutation.mutate()}
                  disabled={logoutMutation.isPending}
                  className="hover:bg-red-500/10 hover:text-red-500 transition-colors py-6 mt-4"
                >
                  <LogOut className="w-5 h-5" />
                  <span className="font-bold uppercase italic tracking-tighter">Sair</span>
                </SidebarMenuButton>
              </SidebarMenuItem>
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>

      <MasterPasswordGuard 
        open={guardOpen}
        onOpenChange={setGuardOpen}
        onSuccess={handleAuthorizedNav}
      />

      <Dialog open={registerOpen} onOpenChange={setRegisterOpen}>
        <DialogContent className="bg-zinc-950 border-white/10 text-white">
          <DialogHeader>
            <DialogTitle className="text-xl font-black italic uppercase tracking-tighter">Cadastrar Novo Funcionário</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 py-4">
            <div className="space-y-2">
              <Label>Nome de Usuário</Label>
              <Input 
                value={newBarber.username}
                onChange={(e) => setNewBarber({ ...newBarber, username: e.target.value })}
                className="bg-black border-zinc-800 focus:border-primary"
              />
            </div>
            <div className="space-y-2">
              <Label>Senha Temporária</Label>
              <Input 
                type="password"
                value={newBarber.password}
                onChange={(e) => setNewBarber({ ...newBarber, password: e.target.value })}
                className="bg-black border-zinc-800 focus:border-primary"
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setRegisterOpen(false)}>Cancelar</Button>
            <Button 
              className="bg-primary text-black font-bold hover:bg-primary/80"
              onClick={() => registerBarberMutation.mutate(newBarber)}
              disabled={registerBarberMutation.isPending}
            >
              Confirmar Cadastro
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={adminPanelOpen} onOpenChange={setAdminPanelOpen}>
        <DialogContent className="bg-zinc-950 border-white/10 text-white max-w-md">
          <DialogHeader>
            <DialogTitle className="text-xl font-black italic uppercase tracking-tighter">Gestão de Contas</DialogTitle>
          </DialogHeader>
          <div className="max-h-[300px] overflow-y-auto space-y-2 py-4">
            {usersList?.map(u => (
              <div key={u.id} className="flex items-center justify-between p-3 bg-zinc-900/50 border border-zinc-800 rounded-xl">
                <div>
                  <p className="font-bold text-sm">{u.username}</p>
                  <p className="text-[10px] uppercase text-zinc-500">{({ barber: "Funcionário", admin: "Administradora", owner: "Master", trader: "Trader" } as Record<string,string>)[String(u.role||"").toLowerCase()] || u.role}</p>
                </div>
                {u.id !== user.id && (
                  <Button 
                    variant="ghost" 
                    size="icon" 
                    className="text-zinc-500 hover:text-red-500"
                    onClick={() => {
                      if(confirm(`Deletar conta de ${u.username}?`)) deleteUserMutation.mutate(u.id);
                    }}
                  >
                    <Trash2 className="w-4 h-4" />
                  </Button>
                )}
              </div>
            ))}
          </div>
          <DialogFooter>
            <Button variant="ghost" className="w-full" onClick={() => setAdminPanelOpen(false)}>Fechar</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={settingsOpen} onOpenChange={setSettingsOpen}>
        <DialogContent className="bg-zinc-950 border-white/10 text-white max-w-lg">
          <DialogHeader>
            <DialogTitle className="text-xl font-black italic uppercase tracking-tighter">Personalização Artística</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 py-4 max-h-[70vh] overflow-y-auto pr-2">
            <div className="space-y-2">
              <Label>Nome do Estabelecimento</Label>
              <Input 
                value={localSettings.siteName}
                onChange={(e) => setLocalSettings({ ...localSettings, siteName: e.target.value })}
                className="bg-black border-zinc-800 focus:border-primary"
              />
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label>Logo (Upload)</Label>
                <Input 
                  type="file" 
                  accept="image/*"
                  onChange={(e) => handleFileUpload(e, "logoUrl")}
                  className="bg-black border-zinc-800 cursor-pointer"
                />
              </div>
              <div className="space-y-2">
                <Label>Background (Upload)</Label>
                <Input 
                  type="file" 
                  accept="image/*"
                  onChange={(e) => handleFileUpload(e, "bgImageUrl")}
                  className="bg-black border-zinc-800 cursor-pointer"
                />
              </div>
            </div>

            <div className="space-y-2">
              <Label>Estilo das Bordas</Label>
              <div className="grid grid-cols-2 gap-2">
                <Button 
                  variant={localSettings.borderRadius === "0px" ? "default" : "outline"}
                  onClick={() => setLocalSettings({ ...localSettings, borderRadius: "0px" })}
                  className="text-xs uppercase font-black"
                >
                  Quadradas
                </Button>
                <Button 
                  variant={localSettings.borderRadius === "1rem" ? "default" : "outline"}
                  onClick={() => setLocalSettings({ ...localSettings, borderRadius: "1rem" })}
                  className="text-xs uppercase font-black"
                >
                  Arredondadas
                </Button>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label>Cor Primária</Label>
                <div className="flex gap-2">
                  <Input 
                    type="color"
                    value={localSettings.primaryColor}
                    onChange={(e) => setLocalSettings({ ...localSettings, primaryColor: e.target.value })}
                    className="w-10 h-10 p-1 bg-black border-zinc-800"
                  />
                  <Input 
                    value={localSettings.primaryColor}
                    onChange={(e) => setLocalSettings({ ...localSettings, primaryColor: e.target.value })}
                    className="bg-black border-zinc-800 text-xs"
                  />
                </div>
              </div>
              <div className="space-y-2">
                <Label>Fundo</Label>
                <div className="flex gap-2">
                  <Input 
                    type="color"
                    value={localSettings.backgroundColor}
                    onChange={(e) => setLocalSettings({ ...localSettings, backgroundColor: e.target.value })}
                    className="w-10 h-10 p-1 bg-black border-zinc-800"
                  />
                  <Input 
                    value={localSettings.backgroundColor}
                    onChange={(e) => setLocalSettings({ ...localSettings, backgroundColor: e.target.value })}
                    className="bg-black border-zinc-800 text-xs"
                  />
                </div>
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setSettingsOpen(false)}>Cancelar</Button>
            <Button 
              className="bg-primary text-black font-bold hover:bg-primary/80"
              onClick={() => updateSettingsMutation.mutate(localSettings)}
              disabled={updateSettingsMutation.isPending}
            >
              Salvar Alterações
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={enterprisesOpen} onOpenChange={setEnterprisesOpen}>
        <DialogContent className="bg-zinc-950 border-white/10 text-white max-w-md">
          <DialogHeader>
            <DialogTitle className="text-xl font-black italic uppercase tracking-tighter">Gestão de Empresas</DialogTitle>
          </DialogHeader>
          
          <div className="space-y-4 py-4">
            <div className="flex gap-2">
              <div className="flex-1 space-y-2">
                <Input 
                  placeholder="Nome da Empresa"
                  value={newEnterprise.name}
                  onChange={(e) => setNewEnterprise({ ...newEnterprise, name: e.target.value, slug: e.target.value.toLowerCase().replace(/ /g, "-") })}
                  className="bg-black border-zinc-800 focus:border-primary text-xs"
                />
              </div>
              <Button 
                size="icon"
                className="bg-primary text-black hover:bg-primary/80"
                onClick={() => createEnterpriseMutation.mutate(newEnterprise)}
                disabled={createEnterpriseMutation.isPending || !newEnterprise.name}
              >
                <Plus className="w-4 h-4" />
              </Button>
            </div>

            <div className="max-h-[60vh] overflow-y-auto space-y-4 py-4">
              {enterprisesList?.map(ent => (
                <div key={ent.id} className="p-4 bg-zinc-900/50 border border-zinc-800 rounded-xl space-y-3">
                  <div className="flex items-center justify-between">
                    <div>
                      <p className="font-bold text-lg">{ent.name}</p>
                      <p className="text-xs text-zinc-500 uppercase tracking-widest">{ent.taxId || "Sem Documento"}</p>
                    </div>
                    <div className={`px-2 py-1 rounded text-[10px] font-black uppercase ${
                      ent.status === 'active' ? 'bg-green-500/20 text-green-500' : 
                      ent.status === 'pending' ? 'bg-yellow-500/20 text-yellow-500 animate-pulse' : 
                      'bg-red-500/20 text-red-500'
                    }`}>
                      {ent.status}
                    </div>
                  </div>

                  <div className="grid grid-cols-3 gap-2">
                    {ent.rgFrontUrl ? (
                      <a href={ent.rgFrontUrl} target="_blank" rel="noreferrer" className="block p-2 bg-black border border-zinc-800 rounded-lg text-center hover:border-primary transition-colors group">
                        <p className="text-[9px] uppercase font-bold text-zinc-500 group-hover:text-primary">RG Frente</p>
                      </a>
                    ) : (
                      <div className="p-2 bg-black/20 border border-dashed border-zinc-800 rounded-lg text-center opacity-40">
                        <p className="text-[9px] uppercase font-bold text-zinc-500">Sem RG (F)</p>
                      </div>
                    )}

                    {ent.rgBackUrl ? (
                      <a href={ent.rgBackUrl} target="_blank" rel="noreferrer" className="block p-2 bg-black border border-zinc-800 rounded-lg text-center hover:border-primary transition-colors group">
                        <p className="text-[9px] uppercase font-bold text-zinc-500 group-hover:text-primary">RG Verso</p>
                      </a>
                    ) : (
                      <div className="p-2 bg-black/20 border border-dashed border-zinc-800 rounded-lg text-center opacity-40">
                        <p className="text-[9px] uppercase font-bold text-zinc-500">Sem RG (V)</p>
                      </div>
                    )}

                    {ent.addressProofUrl ? (
                      <a href={ent.addressProofUrl} target="_blank" rel="noreferrer" className="block p-2 bg-black border border-zinc-800 rounded-lg text-center hover:border-primary transition-colors group">
                        <p className="text-[9px] uppercase font-bold text-zinc-500 group-hover:text-primary">Comprovante</p>
                      </a>
                    ) : (
                      <div className="p-2 bg-black/20 border border-dashed border-zinc-800 rounded-lg text-center opacity-40">
                        <p className="text-[9px] uppercase font-bold text-zinc-500">Sem Endereço</p>
                      </div>
                    )}
                  </div>

                  <div className="flex gap-2 pt-2">
                    <Button 
                      className="flex-1 bg-green-500 text-black font-bold h-8 text-xs hover:bg-green-400"
                      onClick={() => {
                        if(confirm(`Ativar instituição ${ent.name}?`)) {
                          updateEnterpriseStatusMutation.mutate({ id: ent.id, status: 'active' });
                        }
                      }}
                      disabled={ent.status === 'active' || updateEnterpriseStatusMutation.isPending}
                    >
                      {ent.status === 'active' ? 'Ativado' : 'Ativar'}
                    </Button>
                    <Button 
                      variant="ghost"
                      className="h-8 w-8 p-0 text-zinc-500 hover:text-red-500"
                      onClick={() => {
                        if(confirm(`Remover permanentemente ${ent.name}? Isso removerá todas as configurações dela.`)) deleteEnterpriseMutation.mutate(ent.id);
                      }}
                    >
                      <Trash2 className="w-4 h-4" />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          </div>
          <DialogFooter>
            <Button variant="ghost" className="w-full" onClick={() => setEnterprisesOpen(false)}>Fechar</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={fingerprintScanning.open} onOpenChange={(o) => setFingerprintScanning(prev => ({ ...prev, open: o }))}>
        <DialogContent className="bg-zinc-950 border-white/10 text-white max-w-sm">
          <DialogHeader>
            <DialogTitle className="text-xl font-black italic uppercase tracking-tighter flex items-center gap-2">
              <Fingerprint className="text-primary animate-pulse" /> {fingerprintScanning.title}
            </DialogTitle>
          </DialogHeader>
          <div className="py-10 flex flex-col items-center justify-center space-y-6 text-center">
            <div className="relative">
              <div className="w-24 h-24 rounded-full border-4 border-primary/20 flex items-center justify-center">
                <Fingerprint className="w-12 h-12 text-primary" />
              </div>
              <div className="absolute inset-0 w-24 h-24 rounded-full border-4 border-primary border-t-transparent animate-spin" />
            </div>
            <p className="text-sm font-bold text-zinc-400 max-w-[200px]">
              {fingerprintScanning.description}
            </p>
            <Button 
              className="bg-primary text-black font-black uppercase italic w-full"
              onClick={() => fingerprintScanning.onScan()}
            >
              Simular Toque no Sensor
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </Sidebar>
  )
}
