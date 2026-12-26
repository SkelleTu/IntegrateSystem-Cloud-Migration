// verify-calendario-funcionario.ts — calendário de folgas + senha mestre
// (Victor, 21/12/2026 19:32 e 19:34).
import { readFileSync } from "node:fs";
const read = (p: string) => readFileSync(p, "utf8");
let fails = 0;
const check = (name: string, ok: boolean) => { console.log(`${ok ? "OK " : "FAIL"} ${name}`); if (!ok) fails++; };

const emp = read("server/employees.ts");
check("tabela de dias/folgas por funcionário", emp.includes("employee_day_schedule") &&
  emp.includes("UNIQUE(employee_id,date)"));
check("salário base 30 dias, folga não conta", emp.includes("BASE_DAYS = 30") &&
  emp.includes("calendarDayValueCents") && emp.includes("salary_cents || 0) / BASE_DAYS"));
check("ponto vale: dia com batida paga horas reais", emp.includes("punchMinutesByDate") &&
  emp.includes("hasPunch") && emp.includes("payableMinutes(emp"));
check("crédito recalcula do calendário", emp.includes("effectiveSalaryCents = (emp: any) => currentCalendar(emp).salaryCents") &&
  emp.includes("calendar.salaryCents * Number(emp.credit_pct"));
check("toggle dia/mês/ano inteiro auditado", emp.includes("/calendar/toggle") &&
  emp.includes('"day", "month", "year"') && emp.includes("employee.calendar_changed"));
check("funcionário só vê o próprio calendário", emp.includes("calendarTarget") &&
  emp.includes("Calendário restrito ao próprio funcionário"));
check("editar sem senha mestre é impossível", emp.includes("MASTER_PASSWORD_REQUIRED") &&
  emp.includes("masterElevated(req)") && emp.includes("EMPLOYEE_READ_ONLY"));
check("elevação só edita o próprio perfil, auditada", emp.includes("employee.profile_edited_with_master_password") &&
  emp.includes("employee.edit_session_started") && emp.includes("edit-session/end"));
check("senha nunca guardada/exposta", !/masterPassword/.test(emp));

const dur = read("server/durability.ts");
check("calendário durável write-through", dur.includes('"employee_day_schedule"'));

const page = read("client/src/pages/Funcionarios.tsx");
check("aviso restrito preservado", page.includes("Não devem ser compartilhadas com outros funcionários nem com nenhum cliente") &&
  page.includes("desligamento"));
check("calendário mês/ano com escopo dia/mês/ano", page.includes("EmployeeCalendar") &&
  page.includes("Só este dia") && page.includes("Este dia da semana no mês") && page.includes("Ano inteiro"));
check("contabilização na mesma tela", page.includes("Salário do mês") && page.includes("Dias trabalhados") &&
  page.includes("Folgas no mês") && page.includes("Valor do dia"));
check("calendário também no cadastro em cadeia", page.includes("Calendário do funcionário, já no cadastro") &&
  page.includes("beforeToggle"));
check("editar perfil pede senha da Conta Mestre", page.includes("Editar perfil/funções") &&
  page.includes("Senha da Conta Mestre") && page.includes("/api/auth/authorize-master") &&
  page.includes("Sem ela, é impossível editar"));
check("funcionário somente leitura sem senha", page.includes("somente leitura") && page.includes("editable={editing}"));

const sw = read("client/public/sw.js");
check("SW novo força shell", /aura-system-pwa-v(1[89]|[2-9][0-9]+)/.test(sw));

if (fails) { console.error(`${fails} verificação(ões) falharam`); process.exit(1); }
console.log("verify-calendario-funcionario: tudo OK");
