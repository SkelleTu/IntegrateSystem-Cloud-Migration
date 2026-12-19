// Permissões por papel das contas ramificadas (painel master).
// Módulo puro, sem imports: usado pelo SQLite autoritativo
// (account-branches-sqlite), pelas rotas Neon (routes.ts) e pelo teste
// scripts/verify-trader-account.ts, para nunca divergirem.

export const ACCOUNT_MODULES = [
  "dashboard", "cashier", "finance", "reports", "inventory", "fiscal",
  "labels", "monitoring", "timeclock", "master", "account_branches",
  "settings", "marketing", "variable_income", "mobility",
] as const;

export const ACCOUNT_ACTIONS = [
  "view", "create", "edit", "delete", "approve", "administer",
] as const;

export type AccountPermissions = Record<string, Record<string, boolean>>;

const grant = (view = false, create = false, edit = false, del = false, approve = false, administer = false) =>
  ({ view, create, edit, delete: del, approve, administer });

export function emptyPermissions(): AccountPermissions {
  return Object.fromEntries(ACCOUNT_MODULES.map((m) => [m, grant()]));
}

export function defaultPermissionsForRole(role: string): AccountPermissions {
  const permissions = emptyPermissions();
  const normalized = String(role || "").trim().toLowerCase();
  if (normalized === "owner") {
    // Owner do tenant: tudo na PRÓPRIA empresa, exceto master/ramificação.
    for (const m of ACCOUNT_MODULES.filter((x) => x !== "master" && x !== "account_branches"))
      permissions[m] = grant(true, true, true, true, true, true);
  } else if (normalized === "admin") {
    // Duzzy Mobility é pessoal do dono: admin NÃO recebe (guard owner-only
    // em server/mobility.ts barra de qualquer forma; aqui nem concede).
    for (const m of ACCOUNT_MODULES.filter((x) => x !== "master" && x !== "account_branches" && x !== "mobility"))
      permissions[m] = grant(true, true, true, true, true, false);
  } else if (normalized === "trader") {
    // Trader (ex.: sócio): só Renda Variável. Dashboard apenas para entrar;
    // nenhum outro módulo (caixa, financeiro, estoque, master etc.).
    permissions.dashboard = grant(true);
    permissions.variable_income = grant(true, true, true, true, true, false);
  } else {
    // Subordinada (barber/staff).
    permissions.dashboard = grant(true);
    permissions.cashier = grant(true, true, true);
    permissions.timeclock = grant(true, true);
  }
  return permissions;
}

// Trader loga com e-mail + senha de verdade (>= 8). Demais contas do painel
// mantêm o PIN de exatamente 4 dígitos já usado pela equipe.
export function isValidPasswordForRole(role: string, password: string): boolean {
  const value = String(password ?? "");
  if (String(role || "").trim().toLowerCase() === "trader")
    return value.length >= 8 && value.length <= 128;
  return /^\d{4}$/.test(value);
}

export function passwordRuleMessage(role: string): string {
  return String(role || "").trim().toLowerCase() === "trader"
    ? "A senha do trader deve ter pelo menos 8 caracteres."
    : "A senha deve conter exatamente 4 dígitos.";
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type BranchAccountPlan =
  | { ok: true; role: string; enterpriseId: number; email: string | null; permissions: AccountPermissions }
  | { ok: false; status: number; message: string };

// Decide a criação de conta no painel master. A empresa é SEMPRE herdada da
// conta master autenticada (nunca vem do navegador): é isso que faz a conta
// aparecer na lista do painel, que filtra por enterprise_id do master.
export function planBranchAccountCreation(input: {
  accountType?: unknown;
  masterEnterpriseId?: unknown;
  username?: unknown;
  email?: unknown;
  password?: unknown;
}): BranchAccountPlan {
  const accountType = String(input.accountType ?? "staff").trim().toLowerCase();
  if (!["staff", "master", "trader"].includes(accountType))
    return { ok: false, status: 400, message: "Tipo de conta inválido. Use subordinada, master ou trader." };

  const enterpriseId = Number(input.masterEnterpriseId || 0);
  if (!Number.isSafeInteger(enterpriseId) || enterpriseId <= 0)
    return { ok: false, status: 409, message: "A conta master precisa estar vinculada a um estabelecimento para criar contas." };

  const username = String(input.username ?? "").trim();
  if (username.length < 3 || username.length > 32)
    return { ok: false, status: 400, message: "Usuário deve ter entre 3 e 32 caracteres." };

  const role = accountType === "master" ? "owner" : accountType === "trader" ? "trader" : "barber";
  const email = String(input.email ?? "").trim().toLowerCase() || null;
  if (role === "trader" && (!email || !EMAIL_RE.test(email)))
    return { ok: false, status: 400, message: "Trader precisa de um e-mail válido: é com ele que ele faz login." };
  if (email && !EMAIL_RE.test(email))
    return { ok: false, status: 400, message: "E-mail inválido." };

  if (!isValidPasswordForRole(role, String(input.password ?? "")))
    return { ok: false, status: 400, message: passwordRuleMessage(role) };

  return { ok: true, role, enterpriseId, email, permissions: defaultPermissionsForRole(role) };
}

export function hasAnyPermission(permissions: unknown): boolean {
  if (!permissions || typeof permissions !== "object") return false;
  return Object.values(permissions as Record<string, any>).some(
    (g) => g && typeof g === "object" && Object.values(g).some((v) => v === true || v === "full" || v === "view"),
  );
}
