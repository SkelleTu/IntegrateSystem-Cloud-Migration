// Victor 21/12/2026 20:12: nenhum botão transparente no módulo Funcionários/Meu Perfil.
import { readFileSync } from "fs";
const files = ["client/src/pages/Funcionarios.tsx", "client/src/pages/TimeClock.tsx"];
let ok = 0, total = 0;
const check = (name: string, cond: boolean) => { total++; if (cond) ok++; else console.error("FAIL", name); };
for (const f of files) {
  const s = readFileSync(f, "utf8");
  check(`${f} sem outline transparente`, !s.includes("border-white/15 text-white"));
  check(`${f} botoes com fundo colorido`, s.includes("bg-cyan-400/15 hover:bg-cyan-400/25"));
  check(`${f} sem bg-transparent`, !s.includes("bg-transparent"));
}
const func = readFileSync(files[0], "utf8");
check("calendario folga com fundo", func.includes("bg-amber-500/20"));
check("calendario trabalha com fundo", func.includes("bg-emerald-500/15"));
console.log(`verify-botoes-funcionario ${ok}/${total} OK`);
if (ok !== total) process.exit(1);
