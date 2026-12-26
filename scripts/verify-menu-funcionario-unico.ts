// verify-menu-funcionario-unico.ts — opção única do funcionário no menu
// (Victor, 21/12/2026 20:00): crédito/perfil/cadastro/ponto/calendário/
// salário em abas dentro de UMA opção; nada separado no menu.
import { readFileSync } from "node:fs";
const read = (p: string) => readFileSync(p, "utf8");
let fails = 0;
const check = (name: string, ok: boolean) => { console.log(`${ok ? "OK " : "FAIL"} ${name}`); if (!ok) fails++; };

const navbar = read("client/src/components/layout/Navbar.tsx");
check("menu sem Ponto/Meu Crédito separados",
  !navbar.includes('{ title: "Ponto"') && !navbar.includes(': "Meu Crédito", url'));
check("opção única Funcionários/Meu Perfil",
  navbar.includes('isMasterAccount ? "Funcionários" : "Meu Perfil"') &&
  navbar.includes('handleNavigation("/funcionarios")'));

const sidebar = read("client/src/components/app-sidebar.tsx");
check("sidebar sem Ponto solto, com a opção única",
  !sidebar.includes('url: "/ponto"') && sidebar.includes('url: "/funcionarios"'));

const app = read("client/src/App.tsx");
check("rota antiga /ponto redireciona para a aba Ponto",
  app.includes('<Route path="/ponto"><Redirect to="/funcionarios?aba=ponto" /></Route>'));

const page = read("client/src/pages/Funcionarios.tsx");
check("abas do funcionário organizadas",
  page.includes('"Resumo/Crédito"') && page.includes('"Ponto"') &&
  page.includes('"Calendário"') && page.includes('"Perfil/Dados"') &&
  page.includes('"Compras/Descontos"'));
check("abas do master organizadas",
  page.includes('"Cadastro em cadeia"') && page.includes('"Pagamento/Calendário"') &&
  page.includes('"Crédito/Compras"') && page.includes('"Perfil"'));
check("ponto dentro da opção única", page.includes("<TimeClockPanel"));
check("aviso restrito preservado",
  page.includes("Não devem ser compartilhadas com outros funcionários nem com nenhum cliente") &&
  page.includes("desligamento"));
check("edição com senha mestre preservada",
  page.includes("Editar perfil/funções") && page.includes("Senha da Conta Mestre"));
check("título Meu Perfil", page.includes('isMaster ? "Funcionários" : "Meu Perfil"'));

const clock = read("client/src/pages/TimeClock.tsx");
check("painel do ponto reutilizável por funcionário",
  clock.includes("export function TimeClockPanel") && clock.includes("fixedEmployeeId"));

check("sw v18 força troca de shell", /aura-system-pwa-v(1[89]|[2-9][0-9]+)/.test(read("client/public/sw.js")));

if (fails) { console.error(`${fails} verificação(ões) falharam`); process.exit(1); }
console.log("menu-funcionario-unico: tudo OK");
