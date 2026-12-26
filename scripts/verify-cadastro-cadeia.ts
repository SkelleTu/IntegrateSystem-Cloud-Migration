// verify-cadastro-cadeia.ts — cadastro de funcionário em cadeia (21/12/2026 19:09).
import { readFileSync } from "node:fs";
const read = (p: string) => readFileSync(p, "utf8");
let fails = 0;
const check = (name: string, ok: boolean) => { console.log(`${ok ? "OK " : "FAIL"} ${name}`); if (!ok) fails++; };

const emp = read("server/employees.ts");
check("etapas da cadeia na ordem", emp.includes("personal: Boolean") && emp.includes("linkCredit: Boolean") &&
  emp.includes('"personal", "payment", "photo", "pin", "fingerprint", "linkCredit"'));
check("rascunho salvo se interromper (sem PIN/foto)", emp.includes("onboarding_draft") &&
  emp.includes("delete d.pin") && emp.includes("onboarding_step"));
check("digital sem leitor pulada com registro", emp.includes("skip-fingerprint") &&
  emp.includes("fingerprint_skipped_at") && emp.includes("employee.fingerprint_skipped_no_sensor"));
check("vínculo conta subordinada validado", emp.includes("/api/employees/:id/link") &&
  emp.includes("já está vinculada a outro funcionário") && emp.includes("linkable-users"));
check("conclusão só com tudo registradinho", emp.includes("onboarding/complete") &&
  emp.includes("ONBOARDING_INCOMPLETE") && emp.includes("registration_completed_at"));
check("funcionário somente leitura (perfil e compra)", (emp.match(/EMPLOYEE_READ_ONLY/g) || []).length >= 2 &&
  emp.includes("Perfil somente leitura"));
check("existente continua das faltantes sem duplicar", emp.includes("nextStep") && emp.includes("ensureLinkedEmployees"));
check("nenhum template biométrico guardado", !/embedding|descriptor|face_template/i.test(emp));

const page = read("client/src/pages/Funcionarios.tsx");
check("botão cadastrar abre wizard em cadeia", page.includes("Cadastrar funcionário") &&
  page.includes("RegistrationWizard") && page.includes("Cadastro em cadeia"));
check("wizard 7 etapas com progresso e voltar", page.includes("STEP_NAMES") &&
  page.includes("Etapa {step} de 7") && page.includes("Voltar") && page.includes("Salvar e avançar"));
check("etapas: dados, pagamento, foto, PIN, digital, vínculo, resumo",
  ["Dados pessoais", "Pagamento e valor", "Foto de referência", "PIN", "Digital", "Vínculo e crédito", "Resumo"]
    .every((s) => page.includes(s)));
check("rascunho salvo ao fechar", page.includes("Fechar (rascunho salvo)") && page.includes("/onboarding"));
check("sem leitor pula automaticamente com registro", page.includes("skip-fingerprint") &&
  page.includes("etapa pulada automaticamente") || page.includes("Etapa da digital pulada"));
check("resumo final para o master conferir", page.includes("Confira tudo antes de concluir") &&
  page.includes("Concluir cadastro"));
check("incompleto continua das faltantes", page.includes("Continuar cadastro em cadeia") &&
  page.includes("cadastro ${e.onboarding.done}/${e.onboarding.total}"));
check("funcionário só vê, sem mexer", page.includes("Meus dados (somente leitura)") &&
  !page.includes("Lançar compra no meu crédito") && !page.includes("/api/employees/me/purchases"));
check("master ficha completa editável", page.includes("Ficha completa do funcionário"));

const sw = read("client/public/sw.js");
check("SW bump v18", /aura-system-pwa-v(1[89]|[2-9][0-9]+)/.test(sw));

if (fails) { console.error(`${fails} falhas`); process.exit(1); }
console.log("verify-cadastro-cadeia OK");
