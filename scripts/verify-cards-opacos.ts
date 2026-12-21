// Victor 21/12/2026 20:25: regra base - cards opacos, mesma cor, sem poluicao.
import { readFileSync } from "fs";
let ok=0,total=0; const check=(n:string,c:boolean)=>{total++; if(c)ok++; else console.error("FAIL",n);};
const css=readFileSync("client/src/index.css","utf8");
check("token aura-card opaco", css.includes("--aura-card: #0d1521"));
check("regra base registrada", css.includes("REGRA BASE Aura System"));
check("neutros translucidos viram card", css.includes('[class~="bg-white/5"]') && css.includes('[class~="bg-black/40"]'));
check("overlay modal preservado", !css.includes('[class~="bg-black/80"]'));
check("sem backdrop nos cards", css.includes("backdrop-filter: none !important"));
const card=readFileSync("client/src/components/ui/card.tsx","utf8");
check("Card opaco mesma cor", card.includes("bg-[#0d1521]") && !card.includes("backdrop-blur"));
const btn=readFileSync("client/src/components/ui/button.tsx","utf8");
check("outline/ghost opacos", (btn.match(/bg-\[#0d1521\]/g)||[]).length>=2);
check("sw v21", readFileSync("client/public/sw.js","utf8").includes("aura-system-pwa-v21"));
check("auditoria cobre primary/zinc/ciano", css.includes('[class~="bg-primary/10"]') && css.includes('[class~="bg-zinc-900/50"]') && css.includes('[class~="bg-cyan-400/15"]'));
check("glass/panel opacos", css.includes(".glass, .glass-panel, .glass-login-card, .panel-translucent"));
check("blur removido geral", css.includes('[class*="backdrop-blur"]'));
console.log(`verify-cards-opacos ${ok}/${total} OK`); if(ok!==total) process.exit(1);
