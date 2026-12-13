import { build as esbuild } from "esbuild";
import { build as viteBuild } from "vite";
import { rm, readFile } from "fs/promises";

async function buildAll() {
  console.log("[BUILD 10%] Limpando build anterior...");
  await rm("dist", { recursive: true, force: true });

  console.log("[BUILD 20%] Iniciando build do cliente...");
  await viteBuild();

  console.log("[BUILD 60%] Cliente concluido. Iniciando build do servidor...");
  const pkg = JSON.parse(await readFile("package.json", "utf-8"));
  const allDeps = [
    ...Object.keys(pkg.dependencies || {}),
    ...Object.keys(pkg.devDependencies || {}),
  ];

  // Keep all npm packages external to avoid bundling CommonJS dependencies
  // into the ESM server bundle. Node built-ins are also left as native imports.
  const externals = allDeps;

  await esbuild({
    entryPoints: ["server/index.ts"],
    platform: "node",
    bundle: true,
    // Code-splitting OBRIGATÓRIO (13/12/2026, produção 503): sem splitting o
    // esbuild embute o import dinâmico de ./app no mesmo arquivo e o grafo com
    // top-level await de server/db.ts (restauração do checkpoint do Drive)
    // pode segurar a avaliação do entry antes do listen do bootstrap —
    // container "não escutou PORT=8080" sem log da aplicação. Com splitting,
    // dist/index.js sobe e escuta de imediato; app/db viram chunks lazy.
    splitting: true,
    format: "esm",
    outdir: "dist",
    entryNames: "[name]",
    chunkNames: "chunks/[name]-[hash]",
    define: {
      "process.env.NODE_ENV": '"production"',
    },
    minify: true,
    external: externals,
    logLevel: "error",
  });

  console.log("[BUILD 100%] Build do cliente e servidor concluido.");
}

buildAll().catch((err) => {
  console.error("[BUILD ERRO] Falha durante o build:");
  console.error(err);
  process.exit(1);
});
