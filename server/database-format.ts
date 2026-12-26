// server/database-format.ts — FORMATAR/LIMPAR BANCO com segurança
// (Victor, 25/12/2026 20:09).
//
// Regras cravadas:
// 1) Só conta mestre formata: owner/admin do tenant, dono do sistema
//    (username-raiz) ou autorização temporária da Conta Mestre. Funcionário
//    subordinado recebe 403 (validado aqui E na rota/RBAC).
// 2) Checkpoint AUTOMÁTICO obrigatório antes de qualquer formatação (e de
//    qualquer restauração): se o checkpoint não confirmar, nada é apagado.
//    Checkpoints têm nome próprio (aura-checkpoint-AAAA-MM-DD-...), nunca são
//    sobrescritos pela retenção diária nem pelo backup canônico, e só são
//    apagados por escolha separada explícita (frase própria + dono do sistema).
// 3) Alcance: funcionário específico, mestre, ou tudo. Owner/admin de tenant
//    só alcança a própria empresa; tabelas globais/compartilhadas sem dono
//    só entram no alcance "tudo" (e globais só p/ o dono do sistema) — a
//    prévia mostra o que foi pulado e por quê, nada some em silêncio.
// 4) Modo detalhado: checkboxes por setor/subescopo derivados das tabelas
//    REAIS do schema (SQLite autoritativo + tabelas externas do Neon:
//    terminal e espelhos de marketing, via adaptador).
// 5) Prévia com contagens por tabela/setor, confirmação forte digitando a
//    frase, e auditoria registrada (quem/quando/escopo/contagens/checkpoint).
// 6) Formatação NUNCA apaga conta mestre (owner/admin/username-raiz),
//    estrutura (enterprises/settings), segredos/configuração fiscal e de
//    credenciais, sessões, checkpoints nem a auditoria.
// 7) Anti-ressurreição: quem chama (rotas) enfileira tombstones duráveis das
//    linhas apagadas, atualiza o checkpoint canônico e dispara a réplica;
//    este módulo devolve as chaves apagadas/restauradas p/ isso.
//
// O núcleo é desacoplado (db/storage/externo injetados) para a prova em
// banco de TESTE isolado (scripts/verify-database-format.ts) rodar o mesmo
// código da produção sem tocar no banco real.

import { createHash, randomUUID } from "node:crypto";

export interface SqliteLike {
  exec(sql: string, params?: any[]): Array<{ columns: string[]; values: any[][] }>;
  run(sql: string, params?: any[]): void;
  export(): Uint8Array;
}

export interface FormatActor {
  id: number;
  username: string;
  role: string;
  enterpriseId: number | null;
  systemMaster: boolean;
  masterAuthorized?: boolean;
}

export type FormatScope =
  | { kind: "all" }
  | { kind: "master" }
  | { kind: "employee"; userId: number };

export interface FormatSelection {
  scope: FormatScope;
  /** Setores marcados (modo simples). Vazio/ausente = todos. */
  sectors?: string[];
  /** Subescopos marcados "setor.subescopo" (modo detalhado). Tem prioridade. */
  subscopes?: string[];
}

export interface CheckpointStorage {
  /** Descreve o destino p/ UI/auditoria (sem segredo). */
  describe(): string;
  /**
   * Grava um checkpoint NOVO (nunca sobrescreve outro). `bytes` é preguiçoso:
   * o adaptador Drive exporta direto p/ arquivo temporário (streaming) e não
   * chama o getter; o adaptador local chama e grava o arquivo.
   */
  save(name: string, bytes: () => Uint8Array): Promise<{ storage: string; ref: string; sizeBytes: number; sha256: string | null }>;
  load(storage: string, ref: string): Promise<Uint8Array>;
  remove(storage: string, ref: string): Promise<void>;
}

export interface ExternalScopeContext {
  kind: "all" | "master" | "employee";
  targetUserId: number | null;
  enterpriseId: number | null;
  enterpriseUserIds: number[];
  systemMaster: boolean;
}

/** Tabelas fora do SQLite (Neon): terminal + espelhos de marketing. */
export interface ExternalTablesAdapter {
  /** false = não configurado (tabelas não existem em lugar nenhum). */
  configured(): boolean;
  previewCounts(tables: string[], ctx: ExternalScopeContext): Promise<Record<string, number>>;
  snapshot(tables: string[]): Promise<Record<string, any[]>>;
  deleteScope(tables: string[], ctx: ExternalScopeContext): Promise<Record<string, number>>;
  /** Restauração integral: apaga o externo atual e reinsere o snapshot. */
  restoreAll(snapshot: Record<string, any[]>): Promise<Record<string, number>>;
}

export interface DatabaseFormatDeps {
  db: SqliteLike;
  storage: CheckpointStorage;
  external?: ExternalTablesAdapter | null;
  /** Abre um SQLite a partir dos bytes de um checkpoint (sql.js). */
  openSqlite: (bytes: Uint8Array) => SqliteLike & { close?: () => void };
  systemOwnerUsernames: Set<string>;
  persist?: () => void;
  now?: () => number;
}

export class FormatError extends Error {
  status: number;
  code: string;
  details?: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

// ─── Setores/subescopos derivados das tabelas reais ────────────────────────
// owner: como atribuir a linha a um usuário (alcance funcionário/mestre).
//  - "user_id"/"actor_user_id"/"created_by"/"target_user_id": coluna direta
//  - "via_sale": sale_id -> sales.user_id
//  - "via_employee": employee_id -> employees.user_id
//  - "via_automation": automation_id -> aura_marketing_automations.actor_user_id
//  - "self_user": a própria conta (users.id)
//  - "subordinate_accounts": linhas das contas subordinadas (controls/sessões)
//  - "shared": dado da empresa sem dono — só no alcance "tudo"
//  - "mobility": user_id ou NULL (Duzzy é do dono; NULL conta como mestre)
type OwnerKind =
  | "user_id" | "actor_user_id" | "created_by" | "target_user_id"
  | "via_sale" | "via_employee" | "via_automation"
  | "self_user" | "subordinate_accounts" | "shared" | "mobility";

interface TableSpec { table: string; owner: OwnerKind; external?: boolean }
interface SubscopeSpec { id: string; label: string; tables: TableSpec[] }
interface SectorSpec { id: string; label: string; subscopes: SubscopeSpec[] }

const t = (table: string, owner: OwnerKind): TableSpec => ({ table, owner });
const x = (table: string, owner: OwnerKind): TableSpec => ({ table, owner, external: true });

export const FORMAT_SECTORS: SectorSpec[] = [
  {
    id: "vendas_caixa", label: "Vendas e caixa",
    subscopes: [
      { id: "vendas", label: "Vendas, itens e pagamentos", tables: [
        t("sale_items", "via_sale"), t("payments", "via_sale"),
        t("sale_reversals", "user_id"), t("sales", "user_id"),
      ]},
      { id: "caixa", label: "Caixa (aberturas, movimentos, resumos, suspensas)", tables: [
        t("cashier_movements", "user_id"), t("cashier_summaries", "user_id"),
        t("suspended_sales", "user_id"), t("cashier_audit", "user_id"),
        t("cash_register", "user_id"),
      ]},
      { id: "fiscal", label: "Documentos fiscais (NFC-e/eventos; configuração preservada)", tables: [
        t("fiscal_events", "via_sale"), t("nfce", "via_sale"),
      ]},
      { id: "atendimento", label: "Fila e senhas de atendimento", tables: [
        t("tickets", "shared"), t("queue_state", "shared"),
      ]},
    ],
  },
  {
    id: "estoque", label: "Estoque e catálogo",
    subscopes: [
      { id: "catalogo", label: "Catálogo (produtos, cardápio, categorias, serviços)", tables: [
        t("products", "shared"), t("menu_items", "shared"),
        t("categories", "shared"), t("services", "shared"),
      ]},
      { id: "saldos_lotes", label: "Saldos e lotes", tables: [
        t("batches", "shared"), t("inventory", "shared"),
      ]},
      { id: "historico", label: "Histórico de movimentação e snapshots", tables: [
        t("batch_logs", "user_id"), t("inventory_logs", "user_id"),
        t("inventory_restocks", "shared"), t("stock_snapshots", "shared"),
      ]},
    ],
  },
  {
    id: "financeiro", label: "Financeiro",
    subscopes: [
      { id: "transacoes", label: "Transações (receitas/despesas)", tables: [
        t("transactions", "shared"),
      ]},
      { id: "contas", label: "Contas a pagar/receber e baixas", tables: [
        t("financial_settlements", "created_by"), t("financial_entries", "created_by"),
      ]},
    ],
  },
  {
    id: "funcionarios", label: "Funcionários, ponto e contas",
    subscopes: [
      { id: "cadastro", label: "Cadastro de funcionários (foto/digital preserva só se desmarcado)", tables: [
        t("employee_face_enrollments", "via_employee"),
        t("employee_webauthn_credentials", "via_employee"),
        t("employees", "user_id"),
      ]},
      { id: "ponto", label: "Ponto e escala de folgas", tables: [
        t("time_clock", "user_id"), t("employee_time_punches", "via_employee"),
        t("employee_day_schedule", "via_employee"),
      ]},
      { id: "folha", label: "Descontos de folha e auditoria de funcionário", tables: [
        t("employee_payroll_deductions", "via_employee"),
        t("employee_audit", "via_employee"),
      ]},
      { id: "contas", label: "Contas subordinadas (login/permissões/sessões; mestre nunca)", tables: [
        t("aura_account_controls", "subordinate_accounts"),
        t("user_sessions", "subordinate_accounts"),
        t("aura_account_audit", "target_user_id"),
        t("users", "self_user"),
      ]},
    ],
  },
  {
    id: "clientes_credito", label: "Clientes e crédito interno",
    subscopes: [
      { id: "clientes", label: "Cadastro de clientes do crédito", tables: [
        t("credit_internal_customers", "shared"),
      ]},
      { id: "credito", label: "Compras, pagamentos e autorizações de crédito", tables: [
        t("credit_internal_payments", "shared"), t("credit_internal_purchases", "shared"),
        t("credit_internal_authorizations", "shared"), t("credit_internal_audit", "shared"),
      ]},
    ],
  },
  {
    id: "marketing", label: "Marketing",
    subscopes: [
      { id: "conteudo", label: "Conteúdo, execuções de agente, memória e tarefas Muse", tables: [
        t("aura_marketing_records", "actor_user_id"),
        t("aura_marketing_agent_runs", "actor_user_id"),
        x("aura_marketing_agent_runs", "actor_user_id"),
        t("aura_marketing_agent_memory", "shared"),
        x("aura_marketing_agent_memory", "shared"),
        t("aura_marketing_muse_tasks", "actor_user_id"),
      ]},
      { id: "automacoes", label: "Automações, execuções e jobs de navegador", tables: [
        t("aura_marketing_automation_runs", "via_automation"),
        x("aura_marketing_automation_runs", "via_automation"),
        t("aura_marketing_automations", "actor_user_id"),
        x("aura_marketing_automations", "actor_user_id"),
        t("aura_marketing_browser_jobs", "actor_user_id"),
        x("aura_marketing_browser_jobs", "actor_user_id"),
        t("aura_marketing_browser_sessions", "shared"),
      ]},
      { id: "regras_estado", label: "Regras Muse, pilar e travas de plataforma", tables: [
        t("aura_marketing_muse_rule_transfers", "shared"),
        t("aura_marketing_muse_rules", "shared"),
        t("aura_marketing_pillar_state", "shared"),
        t("aura_marketing_platform_locks", "shared"),
      ]},
    ],
  },
  {
    id: "terminal", label: "Terminal (Renda Variável, no Neon)",
    subscopes: [
      { id: "operacoes", label: "Operações, posições e execuções automáticas", tables: [
        x("terminal_operations", "user_id"), x("terminal_positions", "user_id"),
        x("terminal_auto_executions", "user_id"),
      ]},
      { id: "analises", label: "Análises, logs de estratégia e conflitos de sync", tables: [
        x("terminal_strategy_analyses", "user_id"), x("terminal_strategy_logs", "user_id"),
        x("terminal_sync_conflicts", "user_id"),
      ]},
      { id: "estrategias", label: "Estratégias, metas e campos de sync (credenciais preservadas)", tables: [
        x("terminal_profit_goals", "user_id"), x("terminal_strategy_settings", "user_id"),
        x("terminal_test_strategy", "user_id"), x("terminal_copy_test_strategy", "user_id"),
        x("terminal_original_session_override", "user_id"), x("terminal_sync_mode", "user_id"),
        x("terminal_sync_fields", "user_id"),
      ]},
    ],
  },
  {
    id: "mobilidade", label: "Mobilidade (Duzzy)",
    subscopes: [
      { id: "corridas", label: "Corridas, combustível e lançamentos", tables: [
        t("mobility_entries", "mobility"),
      ]},
      { id: "veiculo", label: "Veículos e snapshots do carro", tables: [
        t("mobility_vehicle_snapshots", "mobility"), t("mobility_vehicles", "mobility"),
      ]},
    ],
  },
  {
    id: "sistema", label: "Sistema",
    subscopes: [
      { id: "logs", label: "Logs de runtime e eventos de auditoria", tables: [
        t("runtime_events", "shared"), t("audit_events", "actor_user_id"),
      ]},
      { id: "estado_usuario", label: "Estado de tela por usuário e backups legados", tables: [
        t("platform_state", "user_id"), t("data_backups", "shared"),
      ]},
    ],
  },
];

/** Nunca apagadas pela formatação, em nenhum alcance/setor. */
export const PROTECTED_TABLES = new Set([
  "enterprises", "settings", // estrutura
  "fiscal_settings", "fiscal_numbering_local", // segredo fiscal + numeração
  "cashier_terminals", "cashier_settings", // configuração do caixa
  "aura_sessions", // sessões vivas
  "aura_durable_pending", "aura_durable_state", "aura_replica_outbox",
  "cashier_mirror_outbox", "aura_hibernation", "aura_master_recovery_state",
  "aura_stock_unit_state",
  "aura_marketing_muse_users", "aura_marketing_muse_settings", // conta/config Muse
  "aura_checkpoints", "aura_format_audit", "aura_checkpoint_external",
]);

/** Tabelas externas protegidas (segredo/sessão do terminal). */
export const PROTECTED_EXTERNAL_TABLES = [
  "terminal_broker_credentials", "terminal_sync_tokens",
  "terminal_sync_pairings", "terminal_oauth_states",
];

/** Dono de cada tabela externa (p/ o adaptador Neon montar o predicado). */
export const EXTERNAL_TABLE_OWNERS: Record<string, string> = Object.fromEntries(
  FORMAT_SECTORS.flatMap((s) => s.subscopes.flatMap((sub) =>
    sub.tables.filter((tb) => tb.external).map((tb) => [tb.table, tb.owner] as const))),
);

const EXTERNAL_TABLES: string[] = [
  ...new Set(FORMAT_SECTORS.flatMap((s) => s.subscopes.flatMap((sub) =>
    sub.tables.filter((tb) => tb.external).map((tb) => tb.table)))),
];

// Ordem de exclusão: filhos antes dos pais (FKs podem estar ligadas).
const DELETE_ORDER = [
  "sale_items", "payments", "fiscal_events", "nfce", "sale_reversals",
  "cashier_movements", "cashier_summaries", "suspended_sales", "cashier_audit",
  "sales", "cash_register",
  "financial_settlements", "financial_entries", "transactions",
  "credit_internal_payments", "credit_internal_purchases",
  "credit_internal_authorizations", "credit_internal_audit", "credit_internal_customers",
  "employee_payroll_deductions", "employee_time_punches", "employee_day_schedule",
  "employee_face_enrollments", "employee_webauthn_credentials", "employee_audit",
  "time_clock", "employees",
  "batch_logs", "inventory_logs", "inventory_restocks", "stock_snapshots",
  "batches", "inventory", "products", "menu_items", "categories", "services",
  "tickets", "queue_state",
  "aura_marketing_automation_runs", "aura_marketing_automations",
  "aura_marketing_browser_jobs", "aura_marketing_browser_sessions",
  "aura_marketing_records", "aura_marketing_agent_runs", "aura_marketing_agent_memory",
  "aura_marketing_muse_tasks", "aura_marketing_muse_rule_transfers",
  "aura_marketing_muse_rules", "aura_marketing_pillar_state", "aura_marketing_platform_locks",
  "mobility_vehicle_snapshots", "mobility_entries", "mobility_vehicles",
  "runtime_events", "audit_events", "platform_state", "data_backups",
  "aura_account_controls", "user_sessions", "aura_account_audit", "users",
];

export function isMasterActor(actor: FormatActor): boolean {
  const role = String(actor.role || "").trim().toLowerCase();
  return actor.systemMaster || actor.masterAuthorized === true || role === "owner" || role === "admin";
}

export function assertCanFormat(actor: FormatActor): void {
  if (!actor || !Number.isSafeInteger(actor.id) || actor.id <= 0 || !isMasterActor(actor)) {
    throw new FormatError(403, "FORMAT_MASTER_ONLY",
      "Formatar/limpar o banco é exclusivo da conta mestre (owner/admin). Funcionário subordinado não tem acesso.");
  }
}

function dayKeySP(ms: number): string {
  const p = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date(ms)).reduce<Record<string, string>>((a, x) => {
    if (x.type !== "literal") a[x.type] = x.value;
    return a;
  }, {});
  return `${p.year}-${p.month}-${p.day}`;
}

function stampSP(ms: number): string {
  const p = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(ms)).reduce<Record<string, string>>((a, x) => {
    if (x.type !== "literal") a[x.type] = x.value;
    return a;
  }, {});
  return `${p.year}-${p.month}-${p.day}-${p.hour}${p.minute}${p.second}`;
}

const q = (ident: string) => '"' + ident.replace(/"/g, '""') + '"';

export interface TablePreview {
  table: string;
  external: boolean;
  count: number;
  skipped: boolean;
  reason: string | null;
}
export interface SubscopePreview {
  id: string; label: string; selected: boolean; total: number; tables: TablePreview[];
}
export interface SectorPreview {
  id: string; label: string; selected: boolean; total: number; subscopes: SubscopePreview[];
}
export interface FormatPreview {
  scope: FormatScope;
  targetUser: { id: number; username: string; role: string } | null;
  sectors: SectorPreview[];
  totalToDelete: number;
  confirmationPhrase: string;
  protectedTables: string[];
  unmappedTables: Array<{ table: string; count: number }>;
  externalConfigured: boolean;
  checkpointStorage: string;
}

export interface CheckpointInfo {
  id: string; day: string; kind: string; label: string | null;
  actorId: number | null; actorUsername: string | null; enterpriseId: number | null;
  scope: unknown; counts: unknown; storage: string; ref: string;
  sizeBytes: number; sha256: string | null; status: string;
  createdAt: number; deletedAt: number | null;
}

interface PlannedTable {
  spec: TableSpec;
  sectorId: string;
  subscopeId: string;
  where: string | null; // null = pulada
  params: any[];
  reason: string | null;
  count: number;
}

export class DatabaseFormatter {
  private deps: DatabaseFormatDeps;
  constructor(deps: DatabaseFormatDeps) { this.deps = deps; }
  private get db() { return this.deps.db; }
  private now() { return this.deps.now ? this.deps.now() : Date.now(); }

  ensureSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS aura_checkpoints (
        id TEXT PRIMARY KEY, day TEXT NOT NULL, kind TEXT NOT NULL,
        label TEXT, actor_id INTEGER, actor_username TEXT, enterprise_id INTEGER,
        scope_json TEXT, counts_json TEXT, storage TEXT NOT NULL, ref TEXT NOT NULL DEFAULT '',
        size_bytes INTEGER NOT NULL DEFAULT 0, sha256 TEXT,
        status TEXT NOT NULL DEFAULT 'creating', created_at INTEGER NOT NULL,
        deleted_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_aura_checkpoints_day ON aura_checkpoints(day, created_at);
      CREATE TABLE IF NOT EXISTS aura_checkpoint_external (
        checkpoint_id TEXT NOT NULL, table_name TEXT NOT NULL,
        rows_json TEXT NOT NULL, row_count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (checkpoint_id, table_name)
      );
      CREATE TABLE IF NOT EXISTS aura_format_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT, action TEXT NOT NULL,
        actor_id INTEGER, actor_username TEXT, scope_json TEXT,
        selection_json TEXT, counts_json TEXT, checkpoint_id TEXT,
        details_json TEXT, created_at INTEGER NOT NULL
      );
    `);
  }

  private rows(sql: string, params: any[] = []): any[][] {
    return this.db.exec(sql, params)[0]?.values || [];
  }
  private scalar(sql: string, params: any[] = []): number {
    return Number(this.rows(sql, params)[0]?.[0] || 0);
  }
  private tableExists(table: string): boolean {
    return this.scalar(
      "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?", [table]) > 0;
  }
  private columns(table: string): Set<string> {
    return new Set(this.rows(`PRAGMA table_info(${q(table)})`).map((r) => String(r[1])));
  }
  private allTables(): string[] {
    return this.rows(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    ).map((r) => String(r[0]));
  }

  private userById(id: number): any | null {
    if (!this.tableExists("users")) return null;
    const cols = this.columns("users");
    const ent = cols.has("enterprise_id") ? "enterprise_id" : "NULL";
    const r = this.rows(
      `SELECT id, username, role, ${ent} FROM users WHERE id=? LIMIT 1`, [id])[0];
    return r ? { id: Number(r[0]), username: String(r[1]), role: String(r[2]), enterpriseId: r[3] == null ? null : Number(r[3]) } : null;
  }

  private isProtectedUser(user: { username: string; role: string }): boolean {
    const role = String(user.role || "").trim().toLowerCase();
    return role === "owner" || role === "admin" ||
      this.deps.systemOwnerUsernames.has(String(user.username || "").trim().toLowerCase());
  }

  /** Funcionários que podem ser alvo do alcance "funcionário específico". */
  listEmployees(actor: FormatActor) {
    assertCanFormat(actor);
    if (!this.tableExists("users")) return [];
    const hasEmployees = this.tableExists("employees");
    const join = hasEmployees
      ? "LEFT JOIN employees e ON e.user_id = u.id" : "";
    const name = hasEmployees ? "e.full_name" : "NULL";
    const where: string[] = ["LOWER(COALESCE(u.role,'')) NOT IN ('owner','admin')"];
    const params: any[] = [];
    if (!actor.systemMaster) {
      where.push("u.enterprise_id = ?");
      params.push(actor.enterpriseId);
    }
    const out = this.rows(
      `SELECT u.id, u.username, u.role, u.enterprise_id, ${name}
       FROM users u ${join} WHERE ${where.join(" AND ")} ORDER BY u.username`, params,
    ).map((r) => ({
      id: Number(r[0]), username: String(r[1]), role: String(r[2]),
      enterpriseId: r[3] == null ? null : Number(r[3]),
      fullName: r[4] == null ? null : String(r[4]),
    })).filter((u) => !this.deps.systemOwnerUsernames.has(u.username.trim().toLowerCase()));
    return out;
  }

  private resolveScope(actor: FormatActor, scope: FormatScope) {
    assertCanFormat(actor);
    if (!scope || !["all", "master", "employee"].includes(scope.kind)) {
      throw new FormatError(400, "FORMAT_SCOPE_INVALID", "Alcance inválido. Use funcionário específico, mestre ou tudo.");
    }
    if (!actor.systemMaster && (!actor.enterpriseId || actor.enterpriseId <= 0)) {
      throw new FormatError(409, "FORMAT_NO_ENTERPRISE",
        "A conta mestre precisa estar vinculada a um estabelecimento para formatar.");
    }
    let target: any | null = null;
    if (scope.kind === "employee") {
      target = this.userById(Number(scope.userId));
      if (!target) throw new FormatError(404, "FORMAT_EMPLOYEE_NOT_FOUND", "Funcionário não encontrado.");
      if (this.isProtectedUser(target)) {
        throw new FormatError(400, "FORMAT_TARGET_IS_MASTER",
          "O alvo é uma conta mestre. Use o alcance \"mestre\" — conta mestre nunca é apagada.");
      }
      if (!actor.systemMaster && target.enterpriseId !== actor.enterpriseId) {
        throw new FormatError(403, "FORMAT_OTHER_ENTERPRISE",
          "Funcionário de outra empresa: fora do alcance desta conta mestre.");
      }
    } else if (scope.kind === "master") {
      target = this.userById(actor.id) || {
        id: actor.id, username: actor.username, role: actor.role, enterpriseId: actor.enterpriseId,
      };
    }
    const enterpriseUserIds = actor.systemMaster || !this.tableExists("users")
      ? []
      : this.rows("SELECT id FROM users WHERE enterprise_id=?", [actor.enterpriseId])
          .map((r) => Number(r[0]));
    return { target, enterpriseUserIds };
  }

  confirmationPhrase(scope: FormatScope): string {
    if (scope.kind === "all") return "FORMATAR TUDO";
    if (scope.kind === "master") return "FORMATAR MESTRE";
    return `FORMATAR FUNCIONARIO ${scope.userId}`;
  }

  private selectedSubscopes(selection: FormatSelection): Set<string> {
    const all = FORMAT_SECTORS.flatMap((s) => s.subscopes.map((sub) => `${s.id}.${sub.id}`));
    if (selection.subscopes && selection.subscopes.length) {
      const wanted = new Set(selection.subscopes);
      const unknown = [...wanted].filter((k) => !all.includes(k));
      if (unknown.length) {
        throw new FormatError(400, "FORMAT_SUBSCOPE_INVALID",
          `Subescopo(s) desconhecido(s): ${unknown.join(", ")}`);
      }
      return wanted;
    }
    if (selection.sectors && selection.sectors.length) {
      const wanted = new Set(selection.sectors);
      const unknown = [...wanted].filter((k) => !FORMAT_SECTORS.some((s) => s.id === k));
      if (unknown.length) {
        throw new FormatError(400, "FORMAT_SECTOR_INVALID",
          `Setor(es) desconhecido(s): ${unknown.join(", ")}`);
      }
      return new Set(all.filter((k) => wanted.has(k.split(".")[0])));
    }
    return new Set(all);
  }

  /**
   * Predicado de exclusão de uma tabela SQLite p/ o alcance. Retorna
   * {where, params} ou {where:null, reason} quando a tabela é pulada.
   */
  private planTable(
    spec: TableSpec, actor: FormatActor, scope: FormatScope, target: any | null,
  ): { where: string | null; params: any[]; reason: string | null } {
    const table = spec.table;
    if (PROTECTED_TABLES.has(table)) {
      return { where: null, params: [], reason: "tabela protegida (estrutura/segredo/checkpoint)" };
    }
    if (!this.tableExists(table)) {
      return { where: null, params: [], reason: "tabela não existe neste banco" };
    }
    const cols = this.columns(table);
    const hasEnt = cols.has("enterprise_id");
    const subordinateWhere = () => {
      // Linhas das contas subordinadas (nunca mestre), dentro do alcance.
      const masterNames = [...this.deps.systemOwnerUsernames];
      const nameClause = masterNames.length
        ? ` AND LOWER(TRIM(username)) NOT IN (${masterNames.map(() => "?").join(",")})` : "";
      if (scope.kind === "employee") return { where: "id = ?", params: [target.id] };
      if (scope.kind === "master") return null; // conta mestre nunca é apagada
      if (actor.systemMaster) {
        return {
          where: `LOWER(COALESCE(role,'')) NOT IN ('owner','admin')${nameClause}`,
          params: masterNames,
        };
      }
      return {
        where: `enterprise_id = ? AND LOWER(COALESCE(role,'')) NOT IN ('owner','admin')${nameClause}`,
        params: [actor.enterpriseId, ...masterNames],
      };
    };

    if (table === "users") {
      const sub = subordinateWhere();
      if (!sub) return { where: null, params: [], reason: "conta mestre nunca é apagada" };
      return { where: sub.where, params: sub.params, reason: null };
    }
    if (spec.owner === "subordinate_accounts") {
      const sub = subordinateWhere();
      if (!sub) return { where: null, params: [], reason: "conta mestre nunca é apagada" };
      if (scope.kind === "employee") return { where: "user_id = ?", params: [target.id], reason: null };
      return {
        where: `user_id IN (SELECT id FROM users WHERE ${sub.where})`,
        params: sub.params, reason: null,
      };
    }

    if (scope.kind === "all") {
      if (actor.systemMaster) return { where: "1=1", params: [], reason: null };
      // Owner/admin de tenant: só a própria empresa.
      if (hasEnt) {
        // Legado sem enterprise_id mas com dono da empresa entra junto.
        const ownerCol = ["user_id", "actor_user_id", "created_by", "target_user_id"]
          .find((c) => cols.has(c));
        if (ownerCol && spec.owner !== "shared") {
          return {
            where: `(enterprise_id = ? OR (enterprise_id IS NULL AND ${q(ownerCol)} IN (SELECT id FROM users WHERE enterprise_id = ?)))`,
            params: [actor.enterpriseId, actor.enterpriseId], reason: null,
          };
        }
        return { where: "enterprise_id = ?", params: [actor.enterpriseId], reason: null };
      }
      const ownerCol = ["user_id", "actor_user_id", "created_by", "target_user_id"]
        .find((c) => cols.has(c));
      if (ownerCol) {
        return {
          where: `${q(ownerCol)} IN (SELECT id FROM users WHERE enterprise_id = ?)`,
          params: [actor.enterpriseId], reason: null,
        };
      }
      if (spec.owner === "via_employee" && this.tableExists("employees")) {
        return {
          where: "employee_id IN (SELECT id FROM employees WHERE enterprise_id = ?)",
          params: [actor.enterpriseId], reason: null,
        };
      }
      if (spec.owner === "via_sale" && this.tableExists("sales")) {
        return {
          where: "sale_id IN (SELECT id FROM sales WHERE enterprise_id = ?)",
          params: [actor.enterpriseId], reason: null,
        };
      }
      return { where: null, params: [], reason: "tabela global sem empresa — só o dono do sistema formata" };
    }

    // Alcance funcionário/mestre: só linhas atribuíveis ao alvo.
    const targetId = Number(target.id);
    switch (spec.owner) {
      case "shared":
        return { where: null, params: [], reason: "dado compartilhado da empresa, sem dono — só no alcance \"tudo\"" };
      case "user_id":
      case "actor_user_id":
      case "created_by":
      case "target_user_id": {
        const col = spec.owner;
        if (!cols.has(col)) return { where: null, params: [], reason: `sem coluna ${col} neste banco` };
        // employees.user_id pode ser NULL p/ cadastro sem login: no alcance
        // mestre, cadastro sem usuário da empresa do mestre é dele.
        if (table === "employees" && scope.kind === "master" && hasEnt) {
          return {
            where: "(user_id = ? OR (user_id IS NULL AND enterprise_id = ?))",
            params: [targetId, actor.enterpriseId ?? target.enterpriseId], reason: null,
          };
        }
        return { where: `${q(col)} = ?`, params: [targetId], reason: null };
      }
      case "mobility": {
        if (!cols.has("user_id")) return { where: null, params: [], reason: "sem coluna user_id neste banco" };
        if (scope.kind === "master") {
          return hasEnt
            ? { where: "(user_id = ? OR (user_id IS NULL AND enterprise_id = ?))",
                params: [targetId, actor.enterpriseId ?? target.enterpriseId], reason: null }
            : { where: "(user_id = ? OR user_id IS NULL)", params: [targetId], reason: null };
        }
        return { where: "user_id = ?", params: [targetId], reason: null };
      }
      case "via_sale": {
        if (!cols.has("sale_id") || !this.tableExists("sales")) {
          return { where: null, params: [], reason: "sem vínculo com venda neste banco" };
        }
        return {
          where: "sale_id IN (SELECT id FROM sales WHERE user_id = ?)",
          params: [targetId], reason: null,
        };
      }
      case "via_employee": {
        if (!cols.has("employee_id") || !this.tableExists("employees")) {
          return { where: null, params: [], reason: "sem vínculo com funcionário neste banco" };
        }
        return {
          where: "employee_id IN (SELECT id FROM employees WHERE user_id = ?)",
          params: [targetId], reason: null,
        };
      }
      case "via_automation": {
        if (!cols.has("automation_id") || !this.tableExists("aura_marketing_automations")) {
          return { where: null, params: [], reason: "sem vínculo com automação neste banco" };
        }
        return {
          where: "automation_id IN (SELECT id FROM aura_marketing_automations WHERE actor_user_id = ?)",
          params: [targetId], reason: null,
        };
      }
      default:
        return { where: null, params: [], reason: "sem dono atribuível" };
    }
  }

  private async plan(
    actor: FormatActor, selection: FormatSelection,
  ): Promise<{ planned: PlannedTable[]; preview: FormatPreview; target: any | null; enterpriseUserIds: number[] }> {
    this.ensureSchema();
    const { target, enterpriseUserIds } = this.resolveScope(actor, selection.scope);
    const selected = this.selectedSubscopes(selection);
    const externalConfigured = Boolean(this.deps.external?.configured());
    const ctx: ExternalScopeContext = {
      kind: selection.scope.kind,
      targetUserId: target ? Number(target.id) : null,
      enterpriseId: actor.systemMaster ? null : actor.enterpriseId,
      enterpriseUserIds,
      systemMaster: actor.systemMaster,
    };
    // Contagens externas (Neon) dos subescopos selecionados.
    const externalTablesSelected = [...new Set(FORMAT_SECTORS.flatMap((s) =>
      s.subscopes.filter((sub) => selected.has(`${s.id}.${sub.id}`))
        .flatMap((sub) => sub.tables.filter((tb) => tb.external).map((tb) => tb.table))))];
    let externalCounts: Record<string, number> = {};
    if (externalTablesSelected.length && externalConfigured) {
      externalCounts = await this.deps.external!.previewCounts(externalTablesSelected, ctx);
    }

    const planned: PlannedTable[] = [];
    const sectors: SectorPreview[] = FORMAT_SECTORS.map((sector) => {
      const subscopes: SubscopePreview[] = sector.subscopes.map((sub) => {
        const isSelected = selected.has(`${sector.id}.${sub.id}`);
        const tables: TablePreview[] = sub.tables.map((spec) => {
          if (!isSelected) {
            return { table: spec.table, external: Boolean(spec.external), count: 0, skipped: true, reason: "setor/subescopo desmarcado" };
          }
          if (spec.external) {
            if (!externalConfigured) {
              planned.push({ spec, sectorId: sector.id, subscopeId: sub.id, where: null, params: [], reason: "Neon não configurado — tabela externa não existe", count: 0 });
              return { table: spec.table, external: true, count: 0, skipped: true, reason: "Neon não configurado — tabela externa não existe" };
            }
            // Marketing externo compartilhado no alcance funcionário/mestre:
            // o adaptador aplica o mesmo critério (shared só no "tudo").
            const sharedSkip = spec.owner === "shared" && selection.scope.kind !== "all";
            const count = sharedSkip ? 0 : Number(externalCounts[spec.table] || 0);
            planned.push({
              spec, sectorId: sector.id, subscopeId: sub.id,
              where: sharedSkip ? null : "external", params: [],
              reason: sharedSkip ? "dado compartilhado da empresa, sem dono — só no alcance \"tudo\"" : null,
              count,
            });
            return {
              table: spec.table, external: true, count, skipped: sharedSkip,
              reason: sharedSkip ? "dado compartilhado da empresa, sem dono — só no alcance \"tudo\"" : null,
            };
          }
          const p = this.planTable(spec, actor, selection.scope, target);
          const count = p.where
            ? this.scalar(`SELECT COUNT(*) FROM ${q(spec.table)} WHERE ${p.where}`, p.params)
            : 0;
          planned.push({ spec, sectorId: sector.id, subscopeId: sub.id, where: p.where, params: p.params, reason: p.reason, count });
          return { table: spec.table, external: false, count, skipped: !p.where, reason: p.reason };
        });
        return {
          id: sub.id, label: sub.label, selected: isSelected,
          total: tables.reduce((a, x) => a + x.count, 0), tables,
        };
      });
      return {
        id: sector.id, label: sector.label,
        selected: subscopes.some((s) => s.selected),
        total: subscopes.reduce((a, x) => a + x.total, 0), subscopes,
      };
    });

    const mapped = new Set(FORMAT_SECTORS.flatMap((s) => s.subscopes.flatMap((sub) =>
      sub.tables.filter((tb) => !tb.external).map((tb) => tb.table))));
    const unmappedTables = this.allTables()
      .filter((name) => !mapped.has(name) && !PROTECTED_TABLES.has(name))
      .map((name) => ({ table: name, count: this.scalar(`SELECT COUNT(*) FROM ${q(name)}`) }));
    const protectedTables = this.allTables().filter((name) => PROTECTED_TABLES.has(name));

    const preview: FormatPreview = {
      scope: selection.scope,
      targetUser: target ? { id: Number(target.id), username: String(target.username), role: String(target.role) } : null,
      sectors,
      totalToDelete: sectors.reduce((a, x) => a + x.total, 0),
      confirmationPhrase: this.confirmationPhrase(selection.scope),
      protectedTables,
      unmappedTables,
      externalConfigured,
      checkpointStorage: this.deps.storage.describe(),
    };
    return { planned, preview, target, enterpriseUserIds };
  }

  async preview(actor: FormatActor, selection: FormatSelection): Promise<FormatPreview> {
    return (await this.plan(actor, selection)).preview;
  }

  private audit(action: string, actor: FormatActor, scope: unknown, selection: unknown,
    counts: unknown, checkpointId: string | null, details: unknown = {}) {
    this.db.run(
      `INSERT INTO aura_format_audit(action,actor_id,actor_username,scope_json,selection_json,counts_json,checkpoint_id,details_json,created_at)
       VALUES(?,?,?,?,?,?,?,?,?)`,
      [action, actor.id, actor.username, JSON.stringify(scope ?? null),
       JSON.stringify(selection ?? null), JSON.stringify(counts ?? null),
       checkpointId, JSON.stringify(details ?? {}), this.now()],
    );
  }

  listAudit(actor: FormatActor, limit = 50) {
    assertCanFormat(actor);
    this.ensureSchema();
    const where = actor.systemMaster ? "" : "WHERE actor_id = ?";
    const params = actor.systemMaster ? [limit] : [actor.id, limit];
    return this.rows(
      `SELECT id,action,actor_id,actor_username,scope_json,selection_json,counts_json,checkpoint_id,details_json,created_at
       FROM aura_format_audit ${where} ORDER BY id DESC LIMIT ?`, params,
    ).map((r) => ({
      id: Number(r[0]), action: String(r[1]), actorId: r[2] == null ? null : Number(r[2]),
      actorUsername: r[3] == null ? null : String(r[3]),
      scope: JSON.parse(String(r[4] || "null")), selection: JSON.parse(String(r[5] || "null")),
      counts: JSON.parse(String(r[6] || "null")), checkpointId: r[7] == null ? null : String(r[7]),
      details: JSON.parse(String(r[8] || "{}")), createdAt: Number(r[9]),
    }));
  }

  private checkpointFromRow(r: any[]): CheckpointInfo {
    return {
      id: String(r[0]), day: String(r[1]), kind: String(r[2]),
      label: r[3] == null ? null : String(r[3]),
      actorId: r[4] == null ? null : Number(r[4]),
      actorUsername: r[5] == null ? null : String(r[5]),
      enterpriseId: r[6] == null ? null : Number(r[6]),
      scope: JSON.parse(String(r[7] || "null")), counts: JSON.parse(String(r[8] || "null")),
      storage: String(r[9]), ref: String(r[10]), sizeBytes: Number(r[11]),
      sha256: r[12] == null ? null : String(r[12]), status: String(r[13]),
      createdAt: Number(r[14]), deletedAt: r[15] == null ? null : Number(r[15]),
    };
  }
  private checkpointSelect = `SELECT id,day,kind,label,actor_id,actor_username,enterprise_id,scope_json,counts_json,storage,ref,size_bytes,sha256,status,created_at,deleted_at FROM aura_checkpoints`;

  /** Checkpoints agrupados por dia (mais recente primeiro). */
  listCheckpoints(actor: FormatActor): Array<{ day: string; checkpoints: CheckpointInfo[] }> {
    assertCanFormat(actor);
    this.ensureSchema();
    const where = actor.systemMaster ? "" : "WHERE enterprise_id = ?";
    const params = actor.systemMaster ? [] : [actor.enterpriseId];
    const all = this.rows(
      `${this.checkpointSelect} ${where} ORDER BY created_at DESC`, params,
    ).map((r) => this.checkpointFromRow(r));
    const byDay = new Map<string, CheckpointInfo[]>();
    for (const cp of all) {
      if (!byDay.has(cp.day)) byDay.set(cp.day, []);
      byDay.get(cp.day)!.push(cp);
    }
    return [...byDay.entries()].map(([day, checkpoints]) => ({ day, checkpoints }));
  }

  private getCheckpoint(id: string): CheckpointInfo | null {
    const r = this.rows(`${this.checkpointSelect} WHERE id=? LIMIT 1`, [id])[0];
    return r ? this.checkpointFromRow(r) : null;
  }

  /**
   * Cria checkpoint nomeado do estado ATUAL (SQLite inteiro + snapshot das
   * tabelas externas embutido). Nunca sobrescreve outro checkpoint.
   */
  async createCheckpoint(
    actor: FormatActor,
    opts: { kind: "manual" | "auto-pre-format" | "auto-pre-restore"; label?: string; scope?: unknown; counts?: unknown },
  ): Promise<CheckpointInfo> {
    assertCanFormat(actor);
    this.ensureSchema();
    const now = this.now();
    const id = randomUUID();
    const day = dayKeySP(now);
    const name = `aura-checkpoint-${stampSP(now)}-${id.slice(0, 8)}.db`;
    // Snapshot externo ANTES de gravar o arquivo: vai embutido no checkpoint.
    let externalSnapshot: Record<string, any[]> = {};
    if (this.deps.external?.configured()) {
      externalSnapshot = await this.deps.external.snapshot(EXTERNAL_TABLES);
    }
    this.db.exec("BEGIN TRANSACTION");
    try {
      this.db.run(
        `INSERT INTO aura_checkpoints(id,day,kind,label,actor_id,actor_username,enterprise_id,scope_json,counts_json,storage,ref,status,created_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,'creating',?)`,
        [id, day, opts.kind, opts.label || null, actor.id, actor.username,
         actor.systemMaster ? (actor.enterpriseId ?? null) : actor.enterpriseId,
         JSON.stringify(opts.scope ?? null), JSON.stringify(opts.counts ?? null),
         "pending", name, now],
      );
      for (const [table, rows] of Object.entries(externalSnapshot)) {
        this.db.run(
          "INSERT OR REPLACE INTO aura_checkpoint_external(checkpoint_id,table_name,rows_json,row_count) VALUES(?,?,?,?)",
          [id, table, JSON.stringify(rows), rows.length],
        );
      }
      // Marcador: checkpoint conhece o externo mesmo se vier vazio.
      this.db.run(
        "INSERT OR IGNORE INTO aura_checkpoint_external(checkpoint_id,table_name,rows_json,row_count) VALUES(?, '__external_marker__', '[]', 0)",
        [id],
      );
      this.db.exec("COMMIT");
    } catch (e) {
      try { this.db.exec("ROLLBACK"); } catch {}
      throw e;
    }
    let saved: { storage: string; ref: string; sizeBytes: number; sha256: string | null };
    try {
      saved = await this.deps.storage.save(name, () => this.db.export());
      if (!saved.ref || saved.sizeBytes <= 0) throw new Error("storage não confirmou o checkpoint");
    } catch (e: any) {
      this.db.run("UPDATE aura_checkpoints SET status='failed' WHERE id=?", [id]);
      this.deps.persist?.();
      throw new FormatError(503, "CHECKPOINT_FAILED",
        `Checkpoint não foi criado (${e?.message || e}). Nada foi apagado.`);
    }
    this.db.run(
      "UPDATE aura_checkpoints SET storage=?, ref=?, size_bytes=?, sha256=?, status='ready' WHERE id=?",
      [saved.storage, saved.ref, saved.sizeBytes, saved.sha256, id],
    );
    // Payload externo já está dentro do arquivo do checkpoint: não duplicar
    // no banco vivo (cada checkpoint incharia o SQLite e a réplica).
    this.db.run("DELETE FROM aura_checkpoint_external WHERE checkpoint_id=?", [id]);
    this.audit("checkpoint_create", actor, opts.scope ?? null, null, opts.counts ?? null, id,
      { kind: opts.kind, label: opts.label || null, storage: saved.storage, sizeBytes: saved.sizeBytes });
    this.deps.persist?.();
    return this.getCheckpoint(id)!;
  }

  /**
   * Formata/limpa o escopo selecionado. Checkpoint automático obrigatório
   * antes; frase de confirmação exata; contagens da prévia conferidas.
   * Devolve chaves apagadas das tabelas duráveis p/ tombstone anti-ressurreição.
   */
  async format(
    actor: FormatActor,
    selection: FormatSelection,
    confirmation: string,
    expectedTotal?: number,
    durableTables: Set<string> = new Set(),
  ): Promise<{
    checkpoint: CheckpointInfo;
    deleted: Record<string, number>;
    totalDeleted: number;
    deletedDurableKeys: Record<string, Array<string | number>>;
    preview: FormatPreview;
  }> {
    assertCanFormat(actor);
    const { planned, preview, target, enterpriseUserIds } = await this.plan(actor, selection);
    const phrase = preview.confirmationPhrase;
    if (String(confirmation || "").trim().toUpperCase() !== phrase) {
      throw new FormatError(400, "FORMAT_CONFIRMATION_MISMATCH",
        `Confirmação incorreta. Digite exatamente: ${phrase}`);
    }
    if (expectedTotal !== undefined && Number(expectedTotal) !== preview.totalToDelete) {
      throw new FormatError(409, "FORMAT_PREVIEW_STALE",
        `Os dados mudaram desde a prévia (${expectedTotal} -> ${preview.totalToDelete} registros). Gere uma nova prévia antes de formatar.`);
    }
    if (preview.totalToDelete === 0) {
      throw new FormatError(400, "FORMAT_NOTHING_TO_DELETE",
        "Nada a apagar neste alcance/setores (contagem zero na prévia).");
    }
    const countsByTable: Record<string, number> = {};
    for (const p of planned) {
      if (p.where) countsByTable[`${p.spec.external ? "neon:" : ""}${p.spec.table}`] = p.count;
    }
    // 1) Checkpoint automático OBRIGATÓRIO antes de apagar qualquer coisa.
    const checkpoint = await this.createCheckpoint(actor, {
      kind: "auto-pre-format",
      label: `Antes de formatar (${selection.scope.kind})`,
      scope: selection.scope,
      counts: countsByTable,
    });

    const ctx: ExternalScopeContext = {
      kind: selection.scope.kind,
      targetUserId: target ? Number(target.id) : null,
      enterpriseId: actor.systemMaster ? null : actor.enterpriseId,
      enterpriseUserIds,
      systemMaster: actor.systemMaster,
    };
    // Recheck pós-checkpoint: escrita nova durante o upload do checkpoint
    // não está nele — se as contagens mudaram, aborta (checkpoint fica
    // guardado) em vez de apagar dado fora do checkpoint.
    const recheck = await this.plan(actor, selection);
    if (recheck.preview.totalToDelete !== preview.totalToDelete) {
      throw new FormatError(409, "FORMAT_PREVIEW_STALE",
        `Os dados mudaram durante o checkpoint (${preview.totalToDelete} -> ${recheck.preview.totalToDelete} registros). Nada foi apagado; o checkpoint ${checkpoint.id} ficou guardado. Gere uma nova prévia.`,
        { checkpointId: checkpoint.id });
    }
    const deleted: Record<string, number> = {};
    // SQLite primeiro e síncrono: nenhuma escrita HTTP intercala no meio da
    // transação (sql.js é single-thread). Filhos antes dos pais.
    const sqlitePlanned = planned
      .filter((p) => !p.spec.external && p.where)
      .sort((a, b) => DELETE_ORDER.indexOf(a.spec.table) - DELETE_ORDER.indexOf(b.spec.table));
    const deletedDurableKeys: Record<string, Array<string | number>> = {};
    this.db.exec("BEGIN TRANSACTION");
    try {
      for (const p of sqlitePlanned) {
        const table = p.spec.table;
        if (durableTables.has(table)) {
          const cols = this.columns(table);
          const keyExpr = table === "platform_state"
            ? "enterprise_id || ':' || user_id"
            : table === "aura_account_controls" ? "user_id" : "id";
          if (table === "platform_state" || cols.has("id") || table === "aura_account_controls") {
            const keys = this.rows(
              `SELECT ${keyExpr} FROM ${q(table)} WHERE ${p.where}`, p.params,
            ).map((r) => (table === "platform_state" ? String(r[0]) : Number(r[0])));
            if (keys.length) deletedDurableKeys[table] = keys;
          }
        }
        const before = this.scalar(`SELECT COUNT(*) FROM ${q(table)} WHERE ${p.where}`, p.params);
        this.db.run(`DELETE FROM ${q(table)} WHERE ${p.where}`, p.params);
        deleted[table] = before;
      }
      this.audit("format", actor, selection.scope, selection, deleted, checkpoint.id,
        { confirmationPhrase: phrase, phase: "sqlite" });
      this.db.exec("COMMIT");
    } catch (e) {
      try { this.db.exec("ROLLBACK"); } catch {}
      throw e;
    }
    this.deps.persist?.();
    // Externo (Neon) depois, transacional no adaptador. Se falhar, o SQLite
    // já formatou e o checkpoint guarda tudo: erro parcial explícito, nunca
    // sucesso fingido — repetir a formatação limpa o externo restante.
    const externalTables = [...new Set(planned
      .filter((p) => p.spec.external && p.where)
      .map((p) => p.spec.table))];
    if (externalTables.length) {
      try {
        if (!this.deps.external?.configured()) {
          throw new Error("Neon não configurado para as tabelas externas selecionadas.");
        }
        const extDeleted = await this.deps.external.deleteScope(externalTables, ctx);
        for (const [table, n] of Object.entries(extDeleted)) deleted[`neon:${table}`] = n;
        this.audit("format_external", actor, selection.scope, selection, extDeleted, checkpoint.id, {});
        this.deps.persist?.();
      } catch (e: any) {
        throw new FormatError(502, "FORMAT_EXTERNAL_PARTIAL",
          `SQLite formatado e checkpoint ${checkpoint.id} guardado, mas as tabelas externas (Neon/terminal) não foram limpas: ${e?.message || e}. Repita a formatação dos setores externos para concluir.`,
          { checkpointId: checkpoint.id, deleted, deletedDurableKeys });
      }
    }
    this.deps.persist?.();
    return {
      checkpoint,
      deleted,
      totalDeleted: Object.values(deleted).reduce((a, b) => a + b, 0),
      deletedDurableKeys,
      preview,
    };
  }

  /**
   * Restaura um checkpoint (só dono do sistema: é o banco inteiro).
   * Checkpoint de segurança do estado atual é obrigatório antes.
   * Preserva: conta mestre atual, estrutura/configuração/segredos atuais,
   * sessões, checkpoints e auditoria (união). Dados voltam do checkpoint.
   */
  async restoreCheckpoint(
    actor: FormatActor,
    checkpointId: string,
    confirmation: string,
    durableTables: Set<string> = new Set(),
  ): Promise<{
    checkpoint: CheckpointInfo;
    safetyCheckpoint: CheckpointInfo;
    restoredTables: Record<string, number>;
    externalRestored: Record<string, number> | null;
    durableKeysAfter: Record<string, Array<string | number>>;
    durableKeysRemoved: Record<string, Array<string | number>>;
  }> {
    assertCanFormat(actor);
    if (!actor.systemMaster && actor.masterAuthorized !== true) {
      throw new FormatError(403, "RESTORE_SYSTEM_MASTER_ONLY",
        "Restaurar checkpoint é o banco inteiro: exclusivo do dono do sistema (conta mestre raiz).");
    }
    this.ensureSchema();
    const checkpoint = this.getCheckpoint(checkpointId);
    if (!checkpoint || checkpoint.status !== "ready" || checkpoint.deletedAt) {
      throw new FormatError(404, "CHECKPOINT_NOT_FOUND", "Checkpoint não encontrado ou não está pronto.");
    }
    const phrase = `RESTAURAR ${checkpoint.day}`;
    if (String(confirmation || "").trim().toUpperCase() !== phrase) {
      throw new FormatError(400, "RESTORE_CONFIRMATION_MISMATCH",
        `Confirmação incorreta. Digite exatamente: ${phrase}`);
    }
    const bytes = await this.deps.storage.load(checkpoint.storage, checkpoint.ref);
    if (!bytes || bytes.byteLength < 100 ||
        Buffer.from(bytes.subarray(0, 16)).toString("binary") !== "SQLite format 3\0") {
      throw new FormatError(422, "CHECKPOINT_INVALID", "Arquivo do checkpoint não é um SQLite válido.");
    }
    if (checkpoint.sha256) {
      const hash = createHash("sha256").update(bytes).digest("hex");
      if (hash !== checkpoint.sha256) {
        throw new FormatError(422, "CHECKPOINT_HASH_MISMATCH",
          "Hash do checkpoint não confere com o registrado. Restauração recusada.");
      }
    }
    const source = this.deps.openSqlite(bytes);
    try {
      const sourceTables = (source.exec(
        "SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
      )[0]?.values || []).map((r) => ({ name: String(r[0]), sql: r[1] == null ? null : String(r[1]) }));
      if (sourceTables.length < 5 || !sourceTables.some((x) => x.name === "users")) {
        throw new FormatError(422, "CHECKPOINT_INVALID", "Checkpoint sem estrutura esperada (users ausente).");
      }
      // Checkpoint de segurança do estado atual, obrigatório.
      const safetyCheckpoint = await this.createCheckpoint(actor, {
        kind: "auto-pre-restore",
        label: `Antes de restaurar ${checkpoint.day}`,
        scope: { restoreCheckpointId: checkpoint.id },
      });

      const preserveCurrent = new Set([
        ...PROTECTED_TABLES,
        "aura_sessions",
      ]);
      const mergeUnion = new Set(["aura_checkpoints", "aura_format_audit", "aura_checkpoint_external"]);
      // Chaves duráveis antes (p/ tombstone do que a restauração remover).
      const durableKeysBefore: Record<string, Array<string | number>> = {};
      for (const table of durableTables) {
        if (!this.tableExists(table)) continue;
        const keyExpr = table === "platform_state"
          ? "enterprise_id || ':' || user_id"
          : table === "aura_account_controls" ? "user_id" : "id";
        try {
          durableKeysBefore[table] = this.rows(`SELECT ${keyExpr} FROM ${q(table)}`)
            .map((r) => (table === "platform_state" ? String(r[0]) : Number(r[0])));
        } catch { /* tabela sem id: fora do tombstone */ }
      }
      // Conta mestre atual: linhas preservadas mesmo que o checkpoint divirja.
      const currentMasters = this.tableExists("users")
        ? this.rows("SELECT * FROM users").map((r) => r)
        : [];
      const currentUserCols = this.tableExists("users")
        ? (this.db.exec("SELECT * FROM users LIMIT 0")[0]?.columns || []) : [];
      const masterRows = currentMasters.filter((r) => {
        const row: Record<string, any> = {};
        currentUserCols.forEach((c, i) => { row[c] = r[i]; });
        return this.isProtectedUser({ username: String(row.username || ""), role: String(row.role || "") });
      });

      const restoredTables: Record<string, number> = {};
      this.db.exec("BEGIN TRANSACTION");
      try {
        for (const { name, sql } of sourceTables) {
          if (preserveCurrent.has(name) && !mergeUnion.has(name)) continue;
          if (!this.tableExists(name) && sql) {
            // Estrutura que só existe no checkpoint: recria igual.
            try { this.db.exec(sql.replace(/^CREATE TABLE/i, "CREATE TABLE IF NOT EXISTS")); } catch {}
          }
          if (!this.tableExists(name)) continue;
          const srcResult = source.exec(`SELECT * FROM ${q(name)}`)[0];
          const srcCols: string[] = srcResult?.columns || [];
          const dstCols = this.columns(name);
          const cols = srcCols.filter((c) => dstCols.has(c));
          if (!cols.length) continue;
          const values = srcResult?.values || [];
          if (mergeUnion.has(name)) {
            // União: o que já existe aqui vence (checkpoint/auditoria novos
            // nunca somem numa restauração).
            const placeholders = cols.map(() => "?").join(",");
            let inserted = 0;
            for (const row of values) {
              const params = cols.map((c) => row[srcCols.indexOf(c)]);
              const before = this.scalar(`SELECT COUNT(*) FROM ${q(name)}`);
              try {
                this.db.run(`INSERT OR IGNORE INTO ${q(name)}(${cols.map(q).join(",")}) VALUES(${placeholders})`, params);
              } catch { continue; }
              if (this.scalar(`SELECT COUNT(*) FROM ${q(name)}`) > before) inserted++;
            }
            restoredTables[name] = inserted;
            continue;
          }
          this.db.run(`DELETE FROM ${q(name)}`);
          const placeholders = cols.map(() => "?").join(",");
          let inserted = 0;
          for (const row of values) {
            const params = cols.map((c) => row[srcCols.indexOf(c)]);
            if (name === "users") {
              const username = String(params[cols.indexOf("username")] || "");
              const id = Number(params[cols.indexOf("id")]);
              const clashesMaster = masterRows.some((mr) => {
                const m: Record<string, any> = {};
                currentUserCols.forEach((c, i) => { m[c] = mr[i]; });
                return Number(m.id) === id ||
                  String(m.username || "").trim().toLowerCase() === username.trim().toLowerCase();
              });
              if (clashesMaster) continue; // mestre atual entra depois, intacto
            }
            this.db.run(`INSERT INTO ${q(name)}(${cols.map(q).join(",")}) VALUES(${placeholders})`, params);
            inserted++;
          }
          if (name === "users") {
            for (const mr of masterRows) {
              const params = cols.map((c) => mr[currentUserCols.indexOf(c)]);
              this.db.run(
                `INSERT OR REPLACE INTO users(${cols.map(q).join(",")}) VALUES(${cols.map(() => "?").join(",")})`,
                params);
            }
          }
          restoredTables[name] = inserted;
        }
        this.audit("restore", actor, { checkpointId: checkpoint.id, day: checkpoint.day },
          null, restoredTables, checkpoint.id,
          { safetyCheckpointId: safetyCheckpoint.id });
        this.db.exec("COMMIT");
      } catch (e) {
        try { this.db.exec("ROLLBACK"); } catch {}
        throw e;
      }

      // Externo: só se o checkpoint conhece o externo (marcador presente).
      let externalRestored: Record<string, number> | null = null;
      const marker = source.exec(
        "SELECT COUNT(*) FROM aura_checkpoint_external WHERE checkpoint_id=? AND table_name='__external_marker__'",
        [checkpoint.id],
      )[0]?.values?.[0]?.[0];
      if (Number(marker || 0) > 0 && this.deps.external?.configured()) {
        const payloadRows = source.exec(
          "SELECT table_name, rows_json FROM aura_checkpoint_external WHERE checkpoint_id=? AND table_name <> '__external_marker__'",
          [checkpoint.id],
        )[0]?.values || [];
        const snapshot: Record<string, any[]> = {};
        for (const table of EXTERNAL_TABLES) snapshot[table] = [];
        for (const r of payloadRows) {
          try { snapshot[String(r[0])] = JSON.parse(String(r[1] || "[]")); } catch { snapshot[String(r[0])] = []; }
        }
        externalRestored = await this.deps.external.restoreAll(snapshot);
      }

      const durableKeysAfter: Record<string, Array<string | number>> = {};
      const durableKeysRemoved: Record<string, Array<string | number>> = {};
      for (const table of durableTables) {
        if (!this.tableExists(table)) continue;
        const keyExpr = table === "platform_state"
          ? "enterprise_id || ':' || user_id"
          : table === "aura_account_controls" ? "user_id" : "id";
        try {
          const after = this.rows(`SELECT ${keyExpr} FROM ${q(table)}`)
            .map((r) => (table === "platform_state" ? String(r[0]) : Number(r[0])));
          durableKeysAfter[table] = after;
          const afterSet = new Set(after.map(String));
          const removed = (durableKeysBefore[table] || []).filter((k) => !afterSet.has(String(k)));
          if (removed.length) durableKeysRemoved[table] = removed;
        } catch { /* idem */ }
      }
      this.deps.persist?.();
      return {
        checkpoint, safetyCheckpoint, restoredTables, externalRestored,
        durableKeysAfter, durableKeysRemoved,
      };
    } finally {
      try { source.close?.(); } catch {}
    }
  }

  /**
   * Apagar checkpoint: escolha separada explícita, frase própria, só dono
   * do sistema. Nunca acontece dentro de formatação/restauração/retenção.
   */
  async deleteCheckpoint(actor: FormatActor, checkpointId: string, confirmation: string) {
    assertCanFormat(actor);
    if (!actor.systemMaster && actor.masterAuthorized !== true) {
      throw new FormatError(403, "CHECKPOINT_DELETE_SYSTEM_MASTER_ONLY",
        "Apagar checkpoint é exclusivo do dono do sistema (conta mestre raiz).");
    }
    this.ensureSchema();
    const checkpoint = this.getCheckpoint(checkpointId);
    if (!checkpoint || checkpoint.deletedAt) {
      throw new FormatError(404, "CHECKPOINT_NOT_FOUND", "Checkpoint não encontrado.");
    }
    if (String(confirmation || "").trim().toUpperCase() !== "APAGAR CHECKPOINT") {
      throw new FormatError(400, "CHECKPOINT_DELETE_CONFIRMATION_MISMATCH",
        "Confirmação incorreta. Digite exatamente: APAGAR CHECKPOINT");
    }
    await this.deps.storage.remove(checkpoint.storage, checkpoint.ref);
    this.db.run(
      "UPDATE aura_checkpoints SET status='deleted', deleted_at=? WHERE id=?",
      [this.now(), checkpoint.id]);
    this.db.run("DELETE FROM aura_checkpoint_external WHERE checkpoint_id=?", [checkpoint.id]);
    this.audit("checkpoint_delete", actor, { checkpointId: checkpoint.id, day: checkpoint.day },
      null, null, checkpoint.id, { storage: checkpoint.storage });
    this.deps.persist?.();
    return { deleted: true, checkpointId: checkpoint.id, day: checkpoint.day };
  }
}
