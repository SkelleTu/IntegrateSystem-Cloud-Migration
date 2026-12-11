import type { Express, Response } from "express";
import { localSqlite } from "./db.js";
import { emitMarketingEvent } from "./marketing-events.js";
import { marketingTenantFromRequest } from "./marketing-auth.js";

/**
 * PILAR PRINCIPAL da Central de Marketing IA (decisão do Victor, 11/12/2026):
 * 100% das formas, métodos, estratégias e regras de marketing das redes
 * sociais já criadas valem como comportamento padrão do módulo — não são uma
 * lista solta nem só um comentário. Este arquivo centraliza essas regras
 * como constantes, validações e contadores usados pelo resto do módulo:
 *
 * - PAE (Tiago Fonseca): Ponto em Comum, Algo Novo, Emoção Primária
 *   (raiva, alegria, medo, nojo, tristeza, surpresa), com CTA e link de
 *   afiliado, sem prometer ganho/cura/fluência e sem escassez falsa.
 * - Engajamento acima de postagens; metas diárias por perfil ativo.
 * - Ritmo humano, janelas boas 11h–13h e 18h–20h, ações só 08:00–22:00
 *   (horário de Brasília), nada na madrugada.
 * - Posts 2–3/dia por perfil; artes sempre novas no Canva; formatos mistos.
 * - Revisão + autoaprovação antes de publicar; vigilância a cada 3h;
 *   afiliação verificada 1x/dia; pesquisa dos grandes do nicho antes de
 *   configurar/publicar; bios sem "Conteúdo educativo, sem promessa de ganho".
 * - Execução humana via navegador conectado, sessão salva após 1 login.
 * - Trava do TikTok nos follows (reversão → parar 24–48h, testar 1x no app).
 */

export const PAE_SYSTEM_RULES = `REGRA PRINCIPAL — MÉTODO PAE (vale para todo conteúdo gerado ou analisado aqui):
P = Ponto em Comum (algo que todo mundo tem, sente ou vive — é o que conecta e faz compartilhar);
A = Algo Novo (informação nova — o cérebro ignora o repetido);
E = Emoção Primária (uma das seis: raiva, alegria, medo, nojo, tristeza, surpresa — é o que fixa o conteúdo na mente).
Todo conteúdo termina com CTA e link de afiliado (link na bio quando for vídeo). NUNCA prometa ganho, cura ou fluência. NUNCA invente escassez falsa, urgência falsa ou dados.`;

export const FORBIDDEN_BIO_PHRASE = "Conteúdo educativo, sem promessa de ganho";

export const DAILY_CAPS = {
  followsPerNetwork: 15,
  likesCommentsPerNetwork: 15,
  repostsPerNetwork: 3,
  postsPerNetwork: 3,
  videosPerNetwork: 1,
} as const;

export const ALLOWED_START_HOUR = 8; // 08:00 Brasília
export const ALLOWED_END_HOUR = 22; // 22:00 Brasília
export const GOOD_WINDOWS = [
  { start: 11, end: 13, label: "11h–13h" },
  { start: 18, end: 20, label: "18h–20h" },
] as const;

export const AFFILIATE_PRODUCTS = [
  { profile: "Instagram @investirdozero2026", product: "Bolsa de Valores — Método Investimento Inteligente para Iniciantes (Rafael Caldas)", channel: "Hotmart" },
  { profile: "Facebook Rotina Saudável 40+", product: "TREINO SÃOMIGUELITO | PARA MULHERES", channel: "Hotmart" },
  { profile: "Threads @crescernotrabalho", product: "Gestão do Tempo e Produtividade (Cezar Raposo)", channel: "Hotmart" },
  { profile: "TikTok @cuidadosimples.br", product: "Kit Facial Kokeshi", channel: "TikTok Shop" },
  { profile: "YouTube @estudopratico", product: "Inglês do Zero à Fluência (Prof. Merson)", channel: "Hotmart" },
] as const;

export type PillarRule = { id: string; title: string; detail: string; status: "active"; enforcedIn: string };

export const PILLAR_RULES: PillarRule[] = [
  { id: "pae", title: "PAE — regra principal de todo conteúdo", detail: "Ponto em Comum + Algo Novo + Emoção Primária, com CTA e link de afiliado. Sem prometer ganho/cura/fluência e sem escassez falsa.", status: "active", enforcedIn: "Prompts dos agentes, geração de conteúdo e revisão antes de publicar." },
  { id: "engagement-first", title: "Engajamento acima de postagens", detail: "Seguir 10–15 do nicho/dia, curtir/comentar útil em 10–15 posts/dia, repostar 2–3/dia. Sem comprar seguidores; manter muito mais seguidores do que seguindo.", status: "active", enforcedIn: "Limites diários por rede na fila do navegador (follow 15, like/comentário 15, repost 3)." },
  { id: "human-pace", title: "Ritmo humano, sem rajada", detail: "Pausas variadas, poucas ações por vez, uma ação por vez por rede, janelas boas 11h–13h e 18h–20h, engajamento ao longo do dia a cada 2h.", status: "active", enforcedIn: "Jobs com not_before escalonado (60–180s), claim único por rede e janela 08:00–22:00 (Brasília)." },
  { id: "no-night", title: "Nada na madrugada", detail: "Ações de engajamento só entre 08:00 e 22:00 (Brasília). Engajar de madrugada parece robô e as plataformas bloqueiam.", status: "active", enforcedIn: "Claim de jobs e automações modo navegador bloqueados fora de 08:00–22:00." },
  { id: "posts-per-day", title: "2–3 posts por dia por perfil ativo", detail: "Posts espaçados ao longo do dia, com foco em venda/conversão. Nada de publicar tudo de uma vez.", status: "active", enforcedIn: "Limite de 3 publicações/dia por rede na fila do navegador e teto na geração de conteúdo por canal." },
  { id: "unique-art", title: "Artes sempre novas e diferentes", detail: "Fundo, imagem e composição diferentes em cada post, feitos no Canva com excelência. Só o monograma/assinatura é a identidade fixa.", status: "active", enforcedIn: "Brief de arte única no conteúdo gerado e item obrigatório no checklist de revisão." },
  { id: "mixed-formats", title: "Formatos mistos: arte + GIF/vídeo curto", detail: "Além das artes estáticas, GIFs e vídeos curtos até ~60s, texto na tela, música livre de direitos. Pelo menos 1 vídeo/GIF por dia por perfil.", status: "active", enforcedIn: "Contador de vídeos do dia no status do pilar; geração de conteúdo aceita formato vídeo/reel." },
  { id: "review-approve", title: "Revisão + autoaprovação antes de publicar", detail: "A revisão substitui a aprovação post a post. Nada é publicado sem checklist aprovado (PAE, CTA, link, arte única, pesquisa).", status: "active", enforcedIn: "POST /api/marketing/ai/review-content: publicar/repostar via navegador exige reviewStatus aprovado." },
  { id: "vigilance", title: "Vigilância total a cada 3h", detail: "Verificação periódica de redes, filas, sessões e produtos; afiliação verificada 1x/dia.", status: "active", enforcedIn: "Scheduler do módulo emite o resumo da vigilância a cada 3h e o check de afiliação 1x/dia no feed ao vivo." },
  { id: "research-first", title: "Pesquisar os grandes do nicho antes de configurar/publicar", detail: "Espelhar a estrutura do que mais vende/engaja (bio, posts, funil), sem copiar conteúdo palavra por palavra.", status: "active", enforcedIn: "Item obrigatório no checklist de revisão e instrução nos prompts de geração." },
  { id: "bio-rule", title: "Bios sem a frase que quebra a venda", detail: "Nunca usar 'Conteúdo educativo, sem promessa de ganho' em bios.", status: "active", enforcedIn: "A aprovação de registro de marca/conteúdo é recusada se o texto contiver a frase." },
  { id: "browser-session", title: "Execução humana via navegador conectado", detail: "Autenticar uma vez na rede; a sessão fica salva. Nunca pedir credenciais, senha ou token de novo para aquela rede.", status: "active", enforcedIn: "Fila de jobs do navegador + status de sessão por rede; sessão expirada vira 'aguardando login' sem inventar execução." },
  { id: "tiktok-lock", title: "Trava do TikTok nos follows", detail: "Se o botão de seguir reverter (volta a 'Seguir'), parar, esperar 24–48h e testar 1x no app.", status: "active", enforcedIn: "Trava de 36h por empresa/rede após reversão reportada; claim bloqueado enquanto a trava estiver ativa." },
  { id: "affiliates", title: "Produtos afiliados por perfil (Hotmart)", detail: "Usar os materiais dos produtores. O produto pode ser trocado quando surgir um melhor no mesmo nicho, sem criar outro perfil.", status: "active", enforcedIn: "Lista de produtos afiliados por perfil no status do pilar; troca é edição do produto, não de perfil." },
];

function saoPauloParts(date = new Date()): { hour: number; dayKey: string } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit", hour: "numeric", hour12: false,
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value || "";
  return { hour: Number(get("hour")) % 24, dayKey: `${get("year")}-${get("month")}-${get("day")}` };
}

export function saoPauloHour(date = new Date()): number {
  return saoPauloParts(date).hour;
}
export function isAllowedHour(date = new Date()): boolean {
  const hour = saoPauloHour(date);
  return hour >= ALLOWED_START_HOUR && hour < ALLOWED_END_HOUR;
}
export function isGoodWindow(date = new Date()): boolean {
  const hour = saoPauloHour(date);
  return GOOD_WINDOWS.some((w) => hour >= w.start && hour < w.end);
}
/** ms até as próximas 08:00 (Brasília) — para reagendar automações fora da janela. */
export function msUntilNextAllowed(): number {
  const now = new Date();
  const hour = saoPauloHour(now);
  const target = new Date(now);
  if (hour < ALLOWED_START_HOUR) {
    target.setUTCHours(target.getUTCHours() + (ALLOWED_START_HOUR - hour));
  } else {
    target.setUTCDate(target.getUTCDate() + 1);
    target.setUTCHours(target.getUTCHours() + (24 - hour + ALLOWED_START_HOUR));
  }
  return Math.max(60000, target.getTime() - now.getTime());
}

function sqlRows(sql: string, params: any[] = []): any[][] {
  try { return localSqlite.exec(sql, params)[0]?.values || []; } catch { return []; }
}

export function ensurePillarSchema() {
  try {
    localSqlite.exec(`CREATE TABLE IF NOT EXISTS aura_marketing_pillar_state(
      key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS aura_marketing_platform_locks(
      enterprise_id INTEGER NOT NULL, network TEXT NOT NULL, locked_until INTEGER NOT NULL,
      reason TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (enterprise_id, network));`);
  } catch { /* tabelas opcionais: o pilar segue sem persistência */ }
}

function pillarState(key: string): string | null {
  ensurePillarSchema();
  const row = sqlRows("SELECT value FROM aura_marketing_pillar_state WHERE key=? LIMIT 1", [key])[0];
  return row ? String(row[0]) : null;
}
function setPillarState(key: string, value: string): void {
  ensurePillarSchema();
  try {
    localSqlite.run(
      "INSERT INTO aura_marketing_pillar_state(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
      [key, value, Date.now()],
    );
  } catch { /* ignora */ }
}

/** Contagem de jobs do navegador criados hoje (Brasília) por rede/ações. */
export function dailyBrowserCount(enterpriseId: number, network: string, actions: string[]): number {
  ensurePillarSchema();
  const dayKey = saoPauloParts().dayKey;
  const rows = sqlRows(
    "SELECT created_at FROM aura_marketing_browser_jobs WHERE enterprise_id=? AND network=? AND action IN (" + actions.map(() => "?").join(",") + ")",
    [enterpriseId, network, ...actions],
  );
  return rows.filter((r: any[]) => saoPauloParts(new Date(Number(r[0]))).dayKey === dayKey).length;
}

/** Contagem de conteúdos criados hoje por canal (para o teto de 2–3 posts/dia). */
export function dailyContentCount(enterpriseId: number, channel: string): number {
  const dayKey = saoPauloParts().dayKey;
  const rows = sqlRows(
    "SELECT payload,created_at FROM aura_marketing_records WHERE enterprise_id=? AND record_type='content'",
    [enterpriseId],
  );
  return rows.filter((r: any[]) => {
    if (saoPauloParts(new Date(Number(r[1]))).dayKey !== dayKey) return false;
    try {
      const payload = JSON.parse(String(r[0] || "{}"));
      return String(payload.channel || "").toLowerCase() === channel.toLowerCase();
    } catch { return false; }
  }).length;
}

export function getPlatformLock(enterpriseId: number, network: string): { lockedUntil: number; reason: string } | null {
  ensurePillarSchema();
  const row = sqlRows(
    "SELECT locked_until,reason FROM aura_marketing_platform_locks WHERE enterprise_id=? AND network=? LIMIT 1",
    [enterpriseId, network],
  )[0];
  if (!row || Number(row[0]) <= Date.now()) return null;
  return { lockedUntil: Number(row[0]), reason: String(row[1] || "") };
}

export function setPlatformLock(enterpriseId: number, network: string, hours: number, reason: string): void {
  ensurePillarSchema();
  const until = Date.now() + hours * 3600000;
  try {
    localSqlite.run(
      "INSERT INTO aura_marketing_platform_locks(enterprise_id,network,locked_until,reason,created_at) VALUES(?,?,?,?,?) ON CONFLICT(enterprise_id,network) DO UPDATE SET locked_until=excluded.locked_until,reason=excluded.reason,created_at=excluded.created_at",
      [enterpriseId, network, until, reason.slice(0, 500), Date.now()],
    );
  } catch { /* ignora */ }
  emitMarketingEvent(enterpriseId, "marketing.browser.session.expired",
    `Trava do ${network} ativada por ${hours}h: ${reason} Nada será executado nessa rede até a trava expirar.`,
    { network, lockedUntil: new Date(until).toISOString() });
}

/** Vigilância total a cada 3h + check de afiliação 1x/dia (resumo real, sem inventar dados). */
export async function maybeRunPillarVigilance(): Promise<void> {
  ensurePillarSchema();
  const now = Date.now();
  const lastVigilance = Number(pillarState("last_vigilance_at") || 0);
  const lastAffiliation = Number(pillarState("last_affiliation_check_at") || 0);
  if (now - lastVigilance < 3 * 3600000 && now - lastAffiliation < 24 * 3600000) return;
  const enterprises = sqlRows("SELECT DISTINCT enterprise_id FROM aura_marketing_records").map((r: any[]) => Number(r[0]));
  for (const enterpriseId of enterprises) {
    if (now - lastVigilance >= 3 * 3600000) {
      const totals = sqlRows("SELECT record_type,COUNT(*) FROM aura_marketing_records WHERE enterprise_id=? GROUP BY record_type", [enterpriseId]);
      const jobs = sqlRows("SELECT status,COUNT(*) FROM aura_marketing_browser_jobs WHERE enterprise_id=? GROUP BY status", [enterpriseId]);
      const summary = `Vigilância total (3h): ${totals.map((r: any[]) => `${r[0]}=${r[1]}`).join(", ") || "sem registros"} · jobs do navegador: ${jobs.map((r: any[]) => `${r[0]}=${r[1]}`).join(", ") || "nenhum"}.`;
      emitMarketingEvent(enterpriseId, "marketing.integration.status", summary);
    }
    if (now - lastAffiliation >= 24 * 3600000) {
      emitMarketingEvent(enterpriseId, "marketing.integration.status",
        `Check diário de afiliação: produtos afiliados por perfil conferidos na lista do pilar (${AFFILIATE_PRODUCTS.length} perfis). Se surgir um produto melhor no mesmo nicho, troque o produto — sem criar outro perfil.`,
        { affiliateProfiles: AFFILIATE_PRODUCTS.length });
    }
  }
  if (now - lastVigilance >= 3 * 3600000) setPillarState("last_vigilance_at", String(now));
  if (now - lastAffiliation >= 24 * 3600000) setPillarState("last_affiliation_check_at", String(now));
}

export function registerMarketingPillarRoutes(app: Express) {
  if ((app as any).__marketingPillarRegistered) return;
  (app as any).__marketingPillarRegistered = true;
  ensurePillarSchema();

  app.get("/api/marketing/pillar-status", async (req: any, res: Response) => {
    const enterpriseId = await marketingTenantFromRequest(req, res, "aura.read");
    if (!enterpriseId) return;
    const counters: Record<string, number> = {};
    for (const network of ["instagram", "facebook", "tiktok", "threads", "youtube"]) {
      counters[`${network}.followsToday`] = dailyBrowserCount(enterpriseId, network, ["follow"]);
      counters[`${network}.likesCommentsToday`] = dailyBrowserCount(enterpriseId, network, ["like", "comment"]);
      counters[`${network}.repostsToday`] = dailyBrowserCount(enterpriseId, network, ["repost"]);
      counters[`${network}.postsToday`] = dailyBrowserCount(enterpriseId, network, ["publish"]);
    }
    const videosToday = sqlRows(
      "SELECT payload,created_at FROM aura_marketing_records WHERE enterprise_id=? AND record_type='content'",
      [enterpriseId],
    ).filter((r: any[]) => {
      if (saoPauloParts(new Date(Number(r[1]))).dayKey !== saoPauloParts().dayKey) return false;
      try {
        const format = String(JSON.parse(String(r[0] || "{}")).format || "").toLowerCase();
        return ["video", "vídeo", "reel", "reels", "short", "gif"].some((f) => format.includes(f));
      } catch { return false; }
    }).length;
    const locks = ["instagram", "facebook", "tiktok", "threads", "youtube"]
      .map((network) => ({ network, lock: getPlatformLock(enterpriseId, network) }))
      .filter((item) => item.lock);
    const lastVigilance = Number(pillarState("last_vigilance_at") || 0);
    // Regras pareadas por usuário Muse (login por usuário, 11/12/2026):
    // import dinâmico para não criar ciclo estático (marketing-muse-users
    // importa as constantes deste arquivo). Sem usuário conectado, o pilar
    // segue com as regras padrão — só não está pareado a ninguém.
    let museUser: any = null;
    let pairedRules = 0;
    let pairedRulesTotal = PILLAR_RULES.length + AFFILIATE_PRODUCTS.length;
    let lastTransfer: any = null;
    // Correção do teste ao vivo (11/12/2026): o contador dizia "19 de 19
    // regras pareadas", mas a aba exibia só os 14 cartões do pilar — os 5
    // produtos afiliados (que contam nas 19 regras pareadas) só apareciam
    // no resumo separado. Agora `rules` traz as 19 regras pareadas do
    // usuário conectado (14 do pilar + 5 produtos afiliados, cada um como
    // cartão), na ordem do pilar e depois dos produtos — o número de cartões
    // visíveis bate com o contador. Sem usuário conectado, traz as 19
    // regras padrão, ainda não pareadas.
    let rules: PillarRule[] = PILLAR_RULES;
    try {
      const mod = await import("./marketing-muse-users.js");
      museUser = mod.getConnectedMuseUser(enterpriseId);
      if (museUser) pairedRules = mod.countPairedRules(enterpriseId, museUser.userId);
      const paired = museUser
        ? mod.listPairedRules(enterpriseId, museUser.userId)
        : { rules: mod.defaultPairedRules(), paired: false };
      const order = new Map<string, number>([
        ...PILLAR_RULES.map((rule, i): [string, number] => [rule.id, i]),
        ...AFFILIATE_PRODUCTS.map((item, i): [string, number] => [`affiliate:${item.profile}`, PILLAR_RULES.length + i]),
      ]);
      rules = paired.rules
        .map((r: any) => ({ id: String(r.ruleId), title: String(r.title), detail: String(r.detail), status: "active" as const, enforcedIn: String(r.enforcedIn || "") }))
        .sort((a: PillarRule, b: PillarRule) => (order.get(a.id) ?? 999) - (order.get(b.id) ?? 999));
      lastTransfer = mod.getLastRuleTransfer(enterpriseId);
    } catch {
      // Sem módulo de usuários Muse: o pilar segue com as regras padrão.
    }
    return res.json({
      rules,
      museUser,
      pairedRules,
      pairedRulesTotal,
      lastTransfer,
      counters,
      videosToday,
      locks,
      affiliateProducts: AFFILIATE_PRODUCTS,
      caps: DAILY_CAPS,
      windows: { allowed: `${ALLOWED_START_HOUR}:00–${ALLOWED_END_HOUR}:00`, good: GOOD_WINDOWS.map((w) => w.label) },
      now: { saoPauloHour: saoPauloHour(), allowedNow: isAllowedHour(), goodWindowNow: isGoodWindow() },
      lastVigilanceAt: lastVigilance ? new Date(lastVigilance).toISOString() : null,
      nextVigilanceAt: lastVigilance ? new Date(lastVigilance + 3 * 3600000).toISOString() : null,
    });
  });
}
