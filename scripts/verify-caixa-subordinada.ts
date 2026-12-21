// Regressão 20/12/2026 02:10: Nataly abriu o caixa (nº 12) e a tela quebrou
// com ReferenceError operatorName + 403 nas leituras do caixa.
import { readFileSync } from "node:fs";
import assert from "node:assert";

const cashier = readFileSync("client/src/pages/Cashier.tsx", "utf8");
assert(cashier.includes("operatorName={operatorName}\n      register={register}"),
  "Cashier passa operatorName p/ CashierContent");
assert(cashier.includes("operatorName, register, menuItems"),
  "CashierContent recebe operatorName (sem ReferenceError ao abrir caixa)");

const routes = readFileSync("server/routes.ts", "utf8");
// Leituras do caixa liberadas p/ quem tem permissão cashier; escrita não.
assert(routes.includes('p === "/api/fiscal/settings" || p === "/api/inventory"'),
  "GET fiscal/settings+inventory mapeados p/ cashier");
assert(routes.includes('p === "/api/products" || p === "/api/products/cashier-items")) return "cashier"'),
  "GET products/cashier-items mapeados p/ cashier");
assert(routes.includes('if (p.startsWith("/api/fiscal")) return "fiscal"'),
  "escrita fiscal segue módulo fiscal");
assert(routes.includes('p.startsWith("/api/inventory") || p.startsWith("/api/products")'),
  "escrita estoque segue módulo inventory");
// GET é sempre view (suspended-sales/pending-review não viram approve).
const actionFn = routes.slice(routes.indexOf("function actionForApiRequest"),
  routes.indexOf("function sqlitePermissionAllows"));
assert(actionFn.indexOf('method === "GET"') < actionFn.indexOf('return "approve"'),
  "GET view antes das palavras approve");
assert(!actionFn.includes("emit-fiscal|suspend|"), "suspender venda não exige approve");
assert(actionFn.includes("emit-fiscal|reactivate"), "emit-fiscal legado segue approve");
assert(!actionFn.includes("authorize|emitir|"), "emitir NFC-e não exige approve (cashier create, 21/12/2026)");
// Fiscal settings: leitura mascarada sem admin, escrita com fiscalAdmin.
const fiscalGet = routes.slice(routes.indexOf('app.get("/api/fiscal/settings"'),
  routes.indexOf('app.post("/api/fiscal/settings"'));
assert(!fiscalGet.includes("fiscalAdmin(req, res)"), "GET fiscal não exige admin");
assert(fiscalGet.includes("maskFiscalSecrets"), "GET fiscal mascarado");
assert(routes.includes('app.post("/api/fiscal/settings", isAuthenticated, async (req, res) => {\n    const user = fiscalAdmin(req, res);'),
  "POST fiscal segue admin");

console.log("verify-caixa-subordinada OK");
