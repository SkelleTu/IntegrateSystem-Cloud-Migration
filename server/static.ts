import express, { type Express, type Request, type Response, type NextFunction } from "express";
import fs from "fs";
import path from "path";
import { gzipSync } from "node:zlib";

// Correção 12/12/2026 (landing/login lentos): os assets iam sem compressão e
// com Cache-Control max-age=0 — toda abertura revalidava ~460 KB de JS/CSS
// numa instância possivelmente ainda inicializando. Agora: gzip com cache em
// memória para texto (JS/CSS/HTML/JSON/SVG), /assets/* imutável por 1 ano
// (nome com hash do Vite) e index.html sempre revalidado.
const COMPRESSIBLE = new Set([".js", ".css", ".html", ".json", ".svg", ".txt", ".xml", ".map"]);
const CONTENT_TYPES: Record<string, string> = {
  ".js": "application/javascript; charset=UTF-8",
  ".css": "text/css; charset=UTF-8",
  ".html": "text/html; charset=UTF-8",
  ".json": "application/json; charset=UTF-8",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=UTF-8",
  ".xml": "application/xml; charset=UTF-8",
  ".map": "application/json; charset=UTF-8",
};

type GzipEntry = { mtimeMs: number; size: number; body: Buffer };
const gzipCache = new Map<string, GzipEntry>();

function cacheControlFor(urlPath: string): string {
  if (urlPath.startsWith("/assets/")) return "public, max-age=31536000, immutable";
  // sw.js/manifest nunca em cache HTTP: app instalado (Android/Windows)
  // precisa enxergar a versão nova na abertura, não até 24h depois.
  if (urlPath === "/sw.js" || urlPath === "/manifest.json") return "no-cache";
  if (urlPath.endsWith(".html") || urlPath === "/") return "no-cache";
  return "public, max-age=86400";
}

function gzipStatic(distPath: string) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== "GET" && req.method !== "HEAD") return next();
    if (req.headers.range) return next();
    const acceptEncoding = String(req.headers["accept-encoding"] || "");
    if (!/\bgzip\b/.test(acceptEncoding)) return next();
    const ext = path.extname(req.path).toLowerCase();
    if (!COMPRESSIBLE.has(ext)) return next();

    const filePath = path.join(distPath, req.path);
    if (!filePath.startsWith(distPath)) return next();
    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
      if (!stat.isFile()) return next();
    } catch {
      return next();
    }

    let entry = gzipCache.get(filePath);
    if (!entry || entry.mtimeMs !== stat.mtimeMs || entry.size !== stat.size) {
      entry = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        body: gzipSync(fs.readFileSync(filePath), { level: 6 }),
      };
      gzipCache.set(filePath, entry);
    }

    res.setHeader("Content-Type", CONTENT_TYPES[ext] || "application/octet-stream");
    res.setHeader("Content-Encoding", "gzip");
    res.setHeader("Vary", "Accept-Encoding");
    res.setHeader("Cache-Control", cacheControlFor(req.path));
    res.setHeader("ETag", `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}-gzip"`);
    res.setHeader("Content-Length", String(entry.body.length));
    if (req.method === "HEAD") return res.end();
    return res.end(entry.body);
  };
}

export function serveStatic(app: Express) {
  const distPath = path.resolve(process.cwd(), "dist", "public");

  // O frontend é uma SPA: rotas navegáveis sem arquivo físico precisam
  // receber o index.html para o router do cliente resolver a URL.
  if (fs.existsSync(distPath)) {
    const indexPath = path.join(distPath, "index.html");

    app.use(gzipStatic(distPath));
    app.use(
      express.static(distPath, {
        setHeaders: (res, filePath) => {
          const urlPath = "/" + path.relative(distPath, filePath).split(path.sep).join("/");
          res.setHeader("Cache-Control", cacheControlFor(urlPath));
        },
      }),
    );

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
        res.setHeader("Cache-Control", "no-cache");
        return res.sendFile(indexPath);
      }
      next();
    });

    // Fallback final para compatibilidade com navegadores/proxies que
    // encaminhem uma rota SPA de forma diferente.
    app.get("*", (req, res, next) => {
      if (!isMachinePath(req.path)) {
        res.setHeader("Cache-Control", "no-cache");
        return res.sendFile(indexPath);
      }
      next();
    });
  } else {
    const publicPath = path.resolve(process.cwd(), "public");
    app.use(express.static(publicPath));
  }
}
