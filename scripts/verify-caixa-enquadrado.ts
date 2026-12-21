// Caixa enquadrado na tela (Victor 21/12/2026): interface inteira em
// 100dvh sem rolagem da página em celular/tablet/desktop; só listas
// internas rolam (produtos, carrinho, contagem da abertura).
import { readFileSync } from "node:fs";

const cashier = readFileSync("client/src/pages/Cashier.tsx", "utf8");
const css = readFileSync("client/src/index.css", "utf8");
const composer = readFileSync("client/src/components/cashier/PaymentComposer.tsx", "utf8");
let fails = 0;
const ok = (cond: boolean, label: string) => {
  console.log(`${cond ? "OK " : "FAIL"} ${label}`);
  if (!cond) fails++;
};

// Estrutura: nada de rolagem da página no caixa nem na abertura
ok(cashier.includes('cashier-shell fixed inset-0 h-[100dvh]'), "shell 100dvh fixo");
ok(cashier.includes('paddingTop: "72px", paddingBottom: "32px"'), "layout libera Navbar 72 + StatusBar 32");
ok(!css.includes(".cashier-shell {\n    position: fixed;\n    inset: 0;\n    overflow-y: auto"), "CSS retrato sem overflow-y auto no shell");
ok(css.includes("flex: 1 1 40%") && css.includes("flex: 1 1 60%"), "retrato produtos 40% / carrinho 60%");
ok(css.includes("orientation: landscape") && css.includes("flex: 0 0 340px"), "paisagem lado a lado 340px");
ok(cashier.includes("cashier-products-scroll flex-1 min-h-0 overflow-y-auto"), "produtos rolam por dentro");
ok(cashier.includes("cashier-cart-list flex-1 min-h-0 overflow-y-auto"), "carrinho rola por dentro");
ok(cashier.includes("grid grid-cols-[1fr_118px]"), "busca+comanda lado a lado no retrato");
ok(cashier.includes("grid grid-cols-2 lg:grid-cols-1 gap-2"), "NFC-e + Finalizar lado a lado no retrato");
ok(composer.includes("h-11 gap-0.5"), "botões de pagamento compactos");
ok(cashier.includes("cashier-opening h-[100dvh]") && cashier.includes("overflow-hidden bg-transparent flex px-3 pb-10 pt-[76px]"), "abertura 100dvh sem rolagem");
ok(cashier.includes("flex-1 min-h-0 overflow-y-auto custom-scrollbar pr-1"), "contagem da abertura rola por dentro");
ok(!cashier.includes("pb-32 lg:pb-8") && !cashier.includes("pb-[50px]"), "sem respiros gigantes antigos");

// Modelo aritmético de enquadramento (alturas fixas reais das classes):
// chrome = Navbar 72 + StatusBar 32. Retrato: produtos 40%, carrinho 60%.
// Fixo do carrinho: busca (40+20 padding) + rodapé (pagamento 44 + total 24
// + ações 44 + gaps 18 + padding 20 = 150) = 210; lista do carrinho fica
// com o resto (>= 60px p/ cabeçalho + 1 item parcial visível).
// Fixo dos produtos: toolbar 36+8 + padding 16 = 60; grade fica com o resto.
const viewports: Array<[string, number, number, "portrait" | "landscape" | "desktop"]> = [
  ["celular 360x640", 360, 640, "portrait"],
  ["celular 412x915", 412, 915, "portrait"],
  ["tablet 768x1024", 768, 1024, "portrait"],
  ["celular deitado 915x412", 915, 412, "landscape"],
  ["desktop 1366x768", 1366, 768, "desktop"],
  ["desktop 1920x1080", 1920, 1080, "desktop"],
];
for (const [name, w, h, mode] of viewports) {
  const usable = h - 72 - 32;
  let cartList: number, grid: number;
  if (mode === "portrait") {
    grid = usable * 0.4 - 60;
    cartList = usable * 0.6 - 210;
  } else {
    // lado a lado: altura inteira p/ os dois painéis; busca empilhada no
    // desktop (108) e lado a lado na paisagem (60)
    grid = usable - 60;
    cartList = usable - (mode === "desktop" ? 108 : 60) - 150;
  }
  ok(grid >= 90 && cartList >= 60, `${name}: grade ${Math.round(grid)}px, lista carrinho ${Math.round(cartList)}px, total/total-acoes visiveis`);
  void w;
}
// Abertura 360x640: chrome 76+40, cabecalho ~64, saldo ~86, botao 48,
// gaps 36 => contagem fica com o resto (>200px, rola por dentro)
const openingCount = 640 - 76 - 40 - 64 - 86 - 48 - 36;
ok(openingCount >= 200, `abertura 360x640: contagem ${openingCount}px visivel rolando por dentro`);

if (fails) { console.error(`${fails} falhas`); process.exit(1); }
console.log("verify-caixa-enquadrado OK");
