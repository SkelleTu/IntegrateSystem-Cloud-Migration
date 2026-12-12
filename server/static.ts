import express, { type Express } from "express";
import fs from "fs";
import path from "path";

export function serveStatic(app: Express) {
  const distPath = path.resolve(process.cwd(), "dist", "public");

  // O frontend é uma SPA: rotas navegáveis sem arquivo físico precisam
  // receber o index.html para o router do cliente resolver a URL.
  if (fs.existsSync(distPath)) {
    const indexPath = path.join(distPath, "index.html");

    app.use(express.static(distPath));

    // Rotas de máquina (MCP/OAuth/discovery) nunca recebem o index.html:
    // o fallback SPA é só para navegação humana.
    const isMachinePath = (p: string) =>
      p.startsWith("/api") || p.startsWith("/.well-known") ||
      p.startsWith("/oauth") || p === "/mcp" || p.startsWith("/mcp/");
    app.use((req, res, next) => {
      if (
        req.method === "GET" &&
        !isMachinePath(req.path) &&
        !path.extname(req.path)
      ) {
        return res.sendFile(indexPath);
      }
      next();
    });

    // Fallback final para compatibilidade com navegadores/proxies que
    // encaminhem uma rota SPA de forma diferente.
    app.get("*", (req, res, next) => {
      if (!isMachinePath(req.path)) {
        return res.sendFile(indexPath);
      }
      next();
    });
  } else {
    const publicPath = path.resolve(process.cwd(), "public");
    app.use(express.static(publicPath));
  }
}
