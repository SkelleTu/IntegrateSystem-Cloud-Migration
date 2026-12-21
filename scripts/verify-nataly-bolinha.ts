// Regressão 21/12/2026 (Nataly 13:43): bolinha amarela pós-hibernação,
// toast de impressão com JSON cru/fila, card pending-review p/ subordinada,
// POST open 400 em clique duplo, NFC-e da subordinada silenciosa e ruído
// 401/404 no monitor do renderer.
import { readFileSync } from "node:fs";
import assert from "node:assert";

const routes = readFileSync("server/routes.ts", "utf8");
const backup = readFileSync("server/googleDriveBackup.ts", "utf8");
const db = readFileSync("server/db.ts", "utf8");
const cashier = readFileSync("client/src/pages/Cashier.tsx", "utf8");
const printSystem = readFileSync("client/src/lib/print-system.ts", "utf8");
const runtimeMonitor = readFileSync("client/src/lib/runtimeMonitor.ts", "utf8");

// 1) Bolinha: graça de boot só c/ checkpoint restaurado e uptime < ~7min;
//    pendência transitória NÃO pinta amarelo; exportação antecipada p/ 120s.
const statusFn = routes.slice(routes.indexOf('app.get("/api/db/status"'),
  routes.indexOf("// Inventory & Menu Search Routes"));
assert(statusFn.includes("const bootGrace = driveBackup.available"), "graça exige Drive disponível");
assert(statusFn.includes("lastRestoredDriveCheckpointAt !== null"), "graça exige checkpoint restaurado");
assert(statusFn.includes("process.uptime() < 420"), "graça limitada a ~7min de uptime");
assert(statusFn.includes('status: online ? "online" : "unstable"'), "online = fresco, graça ou saudável");
assert(statusFn.includes("checkpointAgeMs <= 30 * 60_000"), "janela saudável 30min (export ~180MB não pisca amarelo)");
assert(statusFn.includes("!driveBackup.lastErrorMessage"), "amarelo honesto com erro real de backup");
assert(statusFn.includes("durable: checkpointFresh"), "durable honesto (graça não finge checkpoint)");
const subordinate = statusFn.slice(statusFn.indexOf("if (!fullStatus)"),
  statusFn.indexOf("// SQLite/Google Drive is authoritative"));
assert(!subordinate.includes("durableCheckpointPending"),
  "pendência transitória fora do status subordinado (abertura não repinta amarelo)");
assert(backup.includes("nextBackupNotBefore = Date.now() + 120_000"), "1ª exportação em 120s");
assert(!backup.includes("300_000"), "sem espera de 300s pós-boot");

// 2) Impressão abertura: offline tipado, message extraída, sem fila, toast único.
assert(printSystem.includes("class PrintTransportOfflineError"), "erro offline tipado");
assert(printSystem.includes("parsed?.message || parsed?.error"), "message extraída do JSON");
assert(!printSystem.includes("AuraPrinter recusou o job (${res.status}): ${"),
  "sem JSON cru no erro de impressão");
assert(printSystem.includes("if (isPrintOfflineError(e)) throw e;"),
  "offline não entra na fila de retry");
assert(cashier.includes("Caixa aberto. Impressora Windows offline — abertura não impressa."),
  "toast único informativo na abertura offline");

// 3) Pending-review: só admin/owner (servidor devolve [] e cliente nem busca).
const pendingFn = routes.slice(routes.indexOf('app.get("/api/cash-register/pending-review"'),
  routes.indexOf('app.post("/api/cash-register/review"'));
assert(pendingFn.includes("if (!hasAdminRole(user) && !isMasterAccount(user)) return res.json([]);"),
  "servidor esconde pending-review da subordinada");
assert(cashier.includes('user?.role === "admin" || user?.role === "owner"'),
  "cliente só busca pending-review como admin/owner");
assert(cashier.includes("{isAdmin && pendingReviews.length > 0 && ("),
  "card pending-review só p/ admin");

// 4) POST open idempotente + 409 sem empresa + cliente não reimprime.
const openFn = routes.slice(routes.indexOf('app.post("/api/cash-register/open"'),
  routes.indexOf('app.get("/api/cash-register/pending-review"'));
assert(openFn.includes("alreadyOpen: true"), "já aberto devolve alreadyOpen");
assert(!openFn.includes('status(400).json({ message: "Register already open" })'),
  "sem 400 Register already open");
assert(openFn.includes('status(409).json({ message: "Conta sem estabelecimento vinculado." })'),
  "POST sem empresa = 409 igual GET");
assert(openFn.includes("/Já existe um caixa aberto/"), "corrida de clique duplo também idempotente");
assert(cashier.includes("if (data?.alreadyOpen)"), "cliente entra sem reimprimir");

// 5) NFC-e subordinada: cashier create + escopo empresa da venda + toast.
assert(routes.includes('if (m === "POST" && /^\\/api\\/fiscal\\/emitir\\/\\d+$/.test(p)) return "cashier";'),
  "emitir mapeado p/ módulo cashier");
const emitirFn = routes.slice(routes.indexOf('app.post("/api/fiscal/emitir/:saleId"'),
  routes.indexOf('app.post("/api/fiscal/emitir/:saleId"') + 1600);
assert(!emitirFn.includes("fiscalAdmin(req, res)"), "emitir não exige fiscalAdmin");
assert(emitirFn.includes('sqlitePermissionAllows(user.permissions || defaultSqlitePermissions(normalizeRole(user)), "cashier", "create")'),
  "emitir exige cashier create");
assert(emitirFn.includes("Number((sale as any).enterpriseId) !== Number(user.enterpriseId)"),
  "escopo = empresa da venda (fail-closed)");
assert(cashier.includes("Venda registrada, mas a NFC-e não foi emitida"),
  "falha de NFC-e vira toast visível");

// 6) Renderer: 401 pós-logout e 404 open esperado fora da telemetria de erro.
assert(runtimeMonitor.includes("isExpectedHttpNoise"), "filtro de ruído esperado");
assert(runtimeMonitor.includes('"/api/hibernation/activity"'), "401 hibernation/activity filtrado");
assert(runtimeMonitor.includes('path === "/api/cash-register/open"'), "404 open filtrado");

// 7) Abertura grava audit/movement sem duplicar esperado; Neon menu_items.
assert(openFn.includes("INSERT OR IGNORE INTO cashier_movements"), "movement de abertura gravado");
assert(openFn.includes("'abertura', ?, 0,"), "drawer_sign 0 (não duplica opening_amount)");
assert(openFn.includes('"register_opened"'), "cashier_audit register_opened");
assert(db.includes("ALTER TABLE menu_items"), "ensure colunas menu_items no Neon");
assert(db.includes("ADD COLUMN IF NOT EXISTS cest TEXT"), "coluna fiscal cest garantida");

console.log("verify-nataly-bolinha OK");

// 8) App instalado recebe versão nova ao reabrir (21/12 14:14).
const staticTs = readFileSync("server/static.ts", "utf8");
const sw = readFileSync("client/public/sw.js", "utf8");
const mainTsx = readFileSync("client/src/main.tsx", "utf8");
assert(staticTs.includes('urlPath === "/sw.js"'), "sw.js sem cache HTTP");
assert(sw.includes("aura-system-pwa-v8"), "cache PWA v8");
assert(mainTsx.includes('updateViaCache: "none"'), "SW update sem cache");
assert(mainTsx.includes("registration.update()"), "SW update na abertura");
assert(mainTsx.includes("controllerchange"), "troca de shell recarrega uma vez");
console.log("verify app-update OK");
