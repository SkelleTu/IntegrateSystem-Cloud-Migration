import { useState } from "react";
import { useLogin } from "@/hooks/use-auth";
import { useLocation } from "wouter";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ArrowLeft, ShieldCheck, Loader2, Eye, EyeOff } from "lucide-react";
import { InstallAppButtons } from "@/components/InstallApp";
import { motion, AnimatePresence } from "framer-motion";

import luxuryBg from "@assets/stock_images/professional_busines_cc21c314.jpg";

export default function Login() {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const login = useLogin();
  const [, setLocation] = useLocation();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    try {
      await login.mutateAsync({ username, password });
      // Honra o redirect que o App.tsx anexa ao mandar p/ login e, sem ele,
      // cai em /app — onde o PlatformStateProvider restaura a última tela.
      const redirect = new URLSearchParams(window.location.search).get("redirect") || "";
      const safe = /^\/[A-Za-z0-9/_-]*$/.test(redirect) && !redirect.startsWith("/login") ? redirect : "/app";
      setLocation(safe);
    } catch (err: any) {
      // Só 401 é credencial inválida; boot/indisponibilidade tem texto próprio.
      if (err?.status === 401) {
        // Aparelho recem-instalado sem bancos: a mesma conta ativa e
        // reconecta Drive/Neon/Supabase (instalacao nao pede senha).
        try {
          const act = await fetch("/api/local/activate", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username, password }), credentials: "include" });
          const data = await act.json().catch(() => ({}));
          if (act.ok && data.ok) { setError(data.message || "Conta ativada. Feche e abra a Aura."); return; }
        } catch {}
        setError("Credenciais inválidas. Tente novamente.");
      } else if (err?.status === 403 || err?.status === 429) {
        setError(err.message || "Acesso não liberado. Tente novamente.");
      } else {
        setError("Não foi possível entrar agora. Confira a conexão e tente de novo.");
      }
    }
  };

  return (
    <div className="h-[100dvh] min-h-[100dvh] w-full box-border flex items-center justify-center bg-transparent px-4 py-6 sm:px-6 sm:py-8 lg:px-12 max-[800px]:py-3 relative overflow-x-hidden overflow-y-auto font-body">
      {/* Background Image with Overlay */}
      <div 
        className="absolute inset-0 z-0 bg-cover bg-center bg-no-repeat opacity-20 blur-[4px] scale-105"
        style={{ backgroundImage: `url(${luxuryBg})`, backgroundSize: 'cover' }}
      />
      <div className="absolute inset-0 z-0 bg-gradient-to-b from-black/30 via-transparent to-black/40" />

      {/* Dynamic Background Highlights */}
      <div className="absolute top-[-10%] left-[-10%] w-[40%] h-[40%] bg-primary/10 rounded-full blur-[120px] pointer-events-none" />
      <div className="absolute bottom-[-10%] right-[-10%] w-[40%] h-[40%] bg-primary/10 rounded-full blur-[120px] pointer-events-none" />
      
      <motion.div
        initial={{ opacity: 0, scale: 0.9 }}
        animate={{ opacity: 1, scale: 1 }}
        transition={{ duration: 0.5, ease: "easeOut" }}
        className="w-full max-w-md sm:max-w-lg z-10"
      >
        {/* Advanced Glassmorphism Modal */}
        <div className="relative group">
          {/* Animated Glow Border */}
          <div className="absolute -inset-[1px] bg-gradient-to-r from-primary/50 via-primary/5 to-primary/50 rounded-[2.5rem] md:rounded-[4rem] blur-sm opacity-20 group-hover:opacity-40 transition duration-1000 group-hover:duration-200" />
          
            <div className="relative glass-login-card bg-white/20 p-5 sm:p-8 md:p-10 lg:p-12 max-[800px]:p-6 rounded-[2rem] sm:rounded-[2.5rem] md:rounded-[3rem] border-white/20 shadow-none overflow-hidden text-white">
              {/* Inner Sheen */}
              <div className="absolute inset-0 bg-gradient-to-br from-white/[0.05] via-transparent to-transparent pointer-events-none" />
              
              {/* Subtle Top Glow Line */}
              <div className="absolute top-0 left-0 w-full h-[1px] bg-gradient-to-r from-transparent via-primary/30 to-transparent" />
              
              {/* Botão Voltar */}
              <button
                onClick={() => setLocation("/")}
                className="absolute top-6 left-6 z-10 group flex items-center gap-2 px-4 py-2 rounded-xl border border-white/15 bg-white/5 backdrop-blur-md hover:bg-primary/10 hover:border-primary/40 transition-all duration-300"
                style={{ boxShadow: "0 0 0 1px rgba(255,255,255,0.03), 0 4px 12px rgba(0,0,0,0.3)" }}
              >
                <ArrowLeft
                  className="w-3 h-3 group-hover:-translate-x-0.5 transition-transform duration-300"
                  style={{ color: "rgba(0,229,255,0.7)", filter: "drop-shadow(0 0 4px rgba(0,229,255,0.4))" }}
                />
                <span
                  className="text-[9px] font-black uppercase tracking-[0.2em] transition-colors duration-300"
                  style={{ color: "rgba(255,255,255,0.45)" }}
                  onMouseEnter={e => (e.currentTarget.style.color = "rgba(255,255,255,0.9)")}
                  onMouseLeave={e => (e.currentTarget.style.color = "rgba(255,255,255,0.45)")}
                >
                  Voltar
                </span>
              </button>

              <div className="flex flex-col items-center mb-7 sm:mb-9 max-[800px]:mb-5 text-center relative z-10">
                <motion.div 
                  initial={{ rotate: -10, scale: 0.8 }}
                  animate={{ rotate: 12, scale: 1 }}
                  transition={{ duration: 0.8, ease: "backOut" }}
                  className="w-16 h-16 sm:w-20 sm:h-20 md:w-24 md:h-24 rounded-3xl bg-primary/10 flex items-center justify-center mb-4 sm:mb-6 border border-primary/20 shadow-[0_0_30px_rgba(16,185,129,0.1)]"
                >
                  <ShieldCheck className="w-10 h-10 md:w-12 md:h-12 text-primary" />
                </motion.div>
                <h1 className="text-3xl sm:text-4xl md:text-5xl lg:text-6xl font-black text-white tracking-tighter uppercase leading-none mb-3 drop-shadow-2xl">
                  OWNER<span className="text-primary drop-shadow-[0_0_15px_rgba(16,185,129,0.5)]">ACCESS</span>
                </h1>
                <div className="flex items-center gap-3">
                  <div className="h-[1px] w-4 bg-primary/30" />
                  <p className="text-[10px] md:text-xs font-bold uppercase tracking-[0.5em] text-white/40">Terminal v2.0</p>
                  <div className="h-[1px] w-4 bg-primary/30" />
                </div>
              </div>

              <form onSubmit={handleSubmit} className="space-y-5 sm:space-y-7 max-[800px]:space-y-4 relative z-10">
                <div className="space-y-2 sm:space-y-3">
                  <Label htmlFor="username" className="text-[10px] uppercase font-black tracking-widest text-white pl-2">Identificação</Label>
                  <div className="relative group/input">
                    <Input 
                      id="username"
                      type="text" 
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                      className="bg-white/10 border-white/20 focus:border-primary/50 h-12 sm:h-14 md:h-16 rounded-2xl text-white font-bold placeholder:text-white/60 px-6 transition-all focus:ring-4 focus:ring-primary/5 focus:ring-offset-0"
                      placeholder="USUÁRIO"
                      required
                    />
                  </div>
                </div>
                
                <div className="space-y-3">
                  <Label htmlFor="password" className="text-[10px] uppercase font-black tracking-widest text-white pl-2">Chave de Acesso</Label>
                  <div className="relative group/input">
                    <Input 
                      id="password"
                      type={showPassword ? "text" : "password"}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      className="bg-white/10 border-white/20 focus:border-primary/50 h-14 md:h-16 rounded-2xl text-white font-bold tracking-[0.5em] placeholder:tracking-normal placeholder:text-white/60 px-6 pr-14 transition-all focus:ring-4 focus:ring-primary/5 focus:ring-offset-0"
                      placeholder="••••••••"
                      required
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword(v => !v)}
                      className="absolute right-4 top-1/2 -translate-y-1/2 text-white/30 hover:text-primary transition-colors duration-200"
                      tabIndex={-1}
                      aria-label={showPassword ? "Ocultar senha" : "Mostrar senha"}
                    >
                      {showPassword
                        ? <EyeOff className="h-5 w-5" />
                        : <Eye    className="h-5 w-5" />}
                    </button>
                  </div>
                </div>

                <AnimatePresence mode="wait">
                  {error && (
                    <motion.div 
                      initial={{ opacity: 0, y: -10 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0, y: -10 }}
                      className="text-red-400 text-[10px] font-bold uppercase tracking-widest text-center bg-red-500/10 py-4 rounded-xl border border-red-500/20 backdrop-blur-md"
                    >
                      {error}
                    </motion.div>
                  )}
                </AnimatePresence>

                <Button 
                  type="submit" 
                  disabled={login.isPending}
                  className="w-full h-13 sm:h-14 md:h-16 bg-primary hover:bg-primary/90 text-white transition-all duration-300 font-black text-lg md:text-xl rounded-2xl md:rounded-3xl shadow-[0_0_40px_-5px_rgba(16,185,129,0.3)] hover:shadow-[0_0_60px_-5px_rgba(16,185,129,0.5)] group overflow-hidden relative"
                >
                  <div className="absolute inset-0 bg-gradient-to-r from-transparent via-white/30 to-transparent translate-x-[-100%] group-hover:translate-x-[100%] transition-transform duration-700" />
                  {login.isPending ? <Loader2 className="h-8 w-8 animate-spin" /> : (
                    <span className="flex items-center justify-center gap-3">
                      AUTENTICAR
                    </span>
                  )}
                </Button>
                
                <div className="flex flex-col items-center gap-3 mt-5 sm:mt-7">
                  <div className="h-[1px] w-16 bg-gradient-to-r from-transparent via-white/10 to-transparent" />
                  <div className="flex items-center gap-2">
                    <div className="w-1.5 h-1.5 rounded-full bg-primary animate-pulse" />
                    <p className="text-[8px] md:text-[10px] font-bold text-white/75 uppercase tracking-[0.4em]">
                      Conexão Segura Ativa
                    </p>
                  </div>
                </div>
              </form>
              {/* Downloads antes de entrar (Victor, 24/12/2026) */}
              <div className="relative z-10 mt-6">
                <InstallAppButtons compact />
              </div>
            </div>
        </div>
      </motion.div>
    </div>
  );
}
