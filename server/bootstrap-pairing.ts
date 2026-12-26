// Bootstrap automático (Victor 24/12/2026 21:55-21:56): cliente só
// instala o APK; no primeiro uso o app pede o login mestre UMA vez,
// troca as credenciais por HTTPS pela configuração dos bancos e baixa/
// aplica tudo sozinho (configuração, bancos via Drive principal e
// atualizações). Sem arquivo manual, sem segredo embutido no APK público,
// sem segredo em log. Só conta owner/admin pareia; rate-limit por IP.
import type { Express, Request, Response } from "express";
import { scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { storage } from "./storage";

const scryptAsync = promisify(scrypt);

// Somente as chaves que o aparelho novo precisa para subir o backend
// local e sincronizar. Nunca segredo de corretora, nunca SESSION_SECRET
// (o aparelho gera o seu), nunca credencial de hosting.
const CONFIG_KEYS = [
  "DATABASE_URL",
  "TURSO_DATABASE_URL",
  "TURSO_AUTH_TOKEN",
  "GOOGLE_DRIVE_CLIENT_ID",
  "GOOGLE_DRIVE_CLIENT_SECRET",
  "GOOGLE_DRIVE_REFRESH_TOKEN",
  "GOOGLE_DRIVE_BACKUP_FOLDER_ID",
] as const;

const attempts = new Map<string, { count: number; resetAt: number }>();
function rateLimited(ip: string): boolean {
  const now = Date.now();
  const entry = attempts.get(ip);
  if (!entry || entry.resetAt < now) {
    attempts.set(ip, { count: 1, resetAt: now + 10 * 60_000 });
    return false;
  }
  entry.count += 1;
  return entry.count > 8;
}

async function passwordMatches(stored: string, supplied: string): Promise<boolean> {
  const [hashHex, salt] = String(stored || "").split(".");
  if (!/^[0-9a-f]{128}$/i.test(hashHex || "") || !salt) return false;
  const derived = (await scryptAsync(supplied, salt, 64)) as Buffer;
  const expected = Buffer.from(hashHex, "hex");
  return derived.length === expected.length && timingSafeEqual(derived, expected);
}

export function registerBootstrapPairing(app: Express) {
  app.post("/api/bootstrap/pair", async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const ip = String(req.ip || req.socket?.remoteAddress || "unknown");
    if (rateLimited(ip)) {
      return res.status(429).json({ ok: false, message: "Muitas tentativas. Aguarde alguns minutos." });
    }
    const username = String((req.body as any)?.username || "").trim();
    const password = String((req.body as any)?.password || "");
    if (!username || !password) {
      return res.status(400).json({ ok: false, message: "Informe usuário e senha da conta mestre." });
    }
    try {
      const user: any = await storage.getUserByUsername(username);
      const role = String(user?.role || "").trim().toLowerCase();
      const ok = user && ["owner", "admin"].includes(role)
        ? await passwordMatches(String(user.password || ""), password)
        : false;
      if (!ok) {
        console.warn("[BOOTSTRAP] Pareamento recusado (credencial ou papel inválido).");
        return res.status(401).json({ ok: false, message: "Usuário ou senha inválidos para pareamento." });
      }
      const config: Record<string, string> = {};
      for (const key of CONFIG_KEYS) {
        const value = String(process.env[key] || "").trim();
        if (value) config[key] = value;
      }
      const missingDrive = CONFIG_KEYS.filter(
        (k) => k.startsWith("GOOGLE_DRIVE_") && !config[k],
      );
      if (missingDrive.length) {
        console.warn("[BOOTSTRAP] Configuração incompleta no servidor:", missingDrive.join(","));
        return res.status(503).json({
          ok: false,
          message: "Servidor ainda sem a configuração completa do banco principal. Tente de novo em instantes.",
        });
      }
      console.log("[BOOTSTRAP] Aparelho pareado pela conta mestre; configuração entregue por HTTPS.");
      return res.json({
        ok: true,
        config,
        // Auto-atualização: o app confere a versão mais nova no mesmo
        // link estável dos botões e baixa/aplica sozinho quando houver.
        update: {
          apkUrl: "https://drive.google.com/uc?id=12AcycyvuYz3Vjb08TaeLKmF0fHcJxPvc&export=download",
          checkUrl: "/api/bootstrap/version",
        },
        pairedAt: new Date().toISOString(),
      });
    } catch (error: any) {
      console.warn("[BOOTSTRAP] Falha no pareamento:", error?.message || String(error));
      return res.status(500).json({ ok: false, message: "Falha ao parear. Tente de novo." });
    }
  });

  // Versão vigente para auto-atualização do app (sem segredo).
  app.get("/api/bootstrap/version", (_req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    // Env do Render pode ficar velho (1.1.22/32 em 25/12): nunca anunciar
    // versão menor que a embutida neste build.
    const envCode = Number(process.env.AURA_ANDROID_VERSION_CODE || 0);
    const useEnv = Number.isFinite(envCode) && envCode >= 42;
    res.json({
      ok: true,
      android: {
        versionName: useEnv ? (process.env.AURA_ANDROID_VERSION_NAME || "1.1.32") : "1.1.32",
        versionCode: useEnv ? envCode : 42,
        apkUrl: "https://drive.google.com/uc?id=12AcycyvuYz3Vjb08TaeLKmF0fHcJxPvc&export=download",
      },
    });
  });
}
