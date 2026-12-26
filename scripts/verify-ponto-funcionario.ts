// verify-ponto-funcionario.ts — ponto freelancer ligado ao crédito (21/12/2026).
import { readFileSync } from "node:fs";
const read = (p: string) => readFileSync(p, "utf8");
let fails = 0;
const check = (name: string, ok: boolean) => { console.log(`${ok ? "OK " : "FAIL"} ${name}`); if (!ok) fails++; };

const emp = read("server/employees.ts");
check("tabelas ponto + cadastro referência", emp.includes("employee_time_punches") && emp.includes("employee_face_enrollments"));
check("tolerância default 15 configurável", emp.includes("tolerance_minutes INTEGER NOT NULL DEFAULT 15") && emp.includes("toleranceMinutes"));
check("valor hora/diária/mensal por funcionário", emp.includes("hourly_rate_cents") && emp.includes("daily_rate_cents") && emp.includes("pay_mode"));
check("salário apurado das horas/dias reais", emp.includes("timeSummary") && emp.includes("accruedCents") && emp.includes("payableMinutes"));
check("crédito sobre salário apurado (sem trabalho, sem crédito)", emp.includes("effectiveSalaryCents(emp) * Number(emp.credit_pct"));
check("consentimento obrigatório e foto apagável", emp.includes("consent !== true") && emp.includes("face_enrollment_deleted"));
check("batida exige PIN + foto + prova de vida", emp.includes("PIN_INVALID") && emp.includes("LIVENESS_REQUIRED") && emp.includes("FACE_NOT_ENROLLED"));
check("fallback exceção master com motivo auditado", emp.includes("pin_master_fallback") && emp.includes("Informe o motivo"));
check("digital WebAuthn: cadastro + chave pública no servidor", emp.includes("employee_webauthn_credentials") && emp.includes("webauthn/register/verify") && emp.includes("public_key"));
check("batida com sensor exige digital verificada", emp.includes("fingerprint_camera_pin") && emp.includes("FINGERPRINT_INVALID") && emp.includes("verifyAssertion"));
check("sem digital cadastrada não bate com sensor", emp.includes("FINGERPRINT_NOT_ENROLLED"));
check("sem sensor segue PIN+foto sem travar", emp.includes("camera_pin_no_sensor") && emp.includes("sensorAvailable"));
check("ponto só na sessão mestre", emp.includes("Ponto é batido no aparelho da Conta Mestre"));
check("funcionário vê só as próprias horas", emp.includes('"/api/employees/me/timeclock"'));
check("auditoria de cada batida", emp.includes('"employee.punch"') && emp.includes("punch_voided"));
check("nenhum template biométrico guardado", !/embedding|descriptor|face_template/i.test(emp));

const dur = read("server/durability.ts");
check("ponto+digital duráveis write-through", dur.includes('"employee_time_punches","employee_face_enrollments","employee_webauthn_credentials"'));
const page = read("client/src/pages/TimeClock.tsx");
check("página ponto câmera+PIN+consentimento", page.includes("getUserMedia") && page.includes("PIN do funcionário") && page.includes("consente guardar"));
check("prova de vida na página", page.includes("liveness") && page.includes("Pisque"));
check("página detecta sensor e cadastra digital", page.includes("isUserVerifyingPlatformAuthenticatorAvailable") && page.includes("Cadastrar digital") && page.includes("navigator.credentials.get"));
const func = read("client/src/pages/Funcionarios.tsx");
check("ficha com hora/diária/tolerância/horário", func.includes("Valor da hora") && func.includes("Tolerância do ponto") && func.includes("Horário combinado"));
const sw = read("client/public/sw.js");
check("SW bump v18", /aura-system-pwa-v(1[89]|[2-9][0-9]+)/.test(sw));

if (fails) { console.error(`${fails} falhas`); process.exit(1); }
console.log("verify-ponto-funcionario OK");
