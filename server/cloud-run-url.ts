/**
 * URL pública canônica da Aura System (22/12/2026: produção no Render
 * Free, serviço integratesystem-cloud-migration; Cloud Run desativado
 * por custo — ingress interno, URL pública fora do ar).
 *
 * A URL atual é DERIVADA da plataforma, nunca de env antiga:
 * - Render injeta RENDER_EXTERNAL_URL em todo serviço — é a verdade.
 * - Sem ela, mas rodando no Render (RENDER/RENDER_SERVICE_ID), vale o
 *   host atual conhecido abaixo.
 * - No Cloud Run (K_SERVICE), vale a URL do Cloud Run.
 * Env de MCP/OAuth (AURA_MCP_RESOURCE_URL / MCP_OAUTH_ISSUER) apontando
 * para host de plataforma DIFERENTE da atual (ex.: o Render antigo
 * integrated-system-1c86.onrender.com, ou o run.app desativado quando
 * estamos no Render) é IGNORADA e substituída pela canônica, para os
 * metadados OAuth/MCP (/.well-known/*) anunciarem sempre a origem real
 * mesmo antes de o dashboard ser corrigido. Domínio próprio válido
 * (host que não é de plataforma) continua tendo precedência.
 */
export const CLOUD_RUN_URL =
  "https://integratesystem-cloud-migration-2209374970.southamerica-east1.run.app";
export const RENDER_URL =
  "https://integratesystem-cloud-migration.onrender.com";

type EnvLike = Record<string, string | undefined>;

function clean(value: string | undefined | null): string {
  return String(value ?? "").trim().replace(/\/+$/, "");
}

function hostOf(value: string): string {
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return "";
  }
}

export function isRenderRuntime(env: EnvLike = process.env): boolean {
  return Boolean(
    env.RENDER === "true" ||
      clean(env.RENDER_EXTERNAL_URL) ||
      clean(env.RENDER_SERVICE_ID) ||
      clean(env.RENDER_INSTANCE_ID),
  );
}

export function isRemovedRenderHost(value: string): boolean {
  const host = hostOf(value);
  return host === "onrender.com" || host.endsWith(".onrender.com");
}

function isCloudRunHost(value: string): boolean {
  const host = hostOf(value);
  return host === "run.app" || host.endsWith(".run.app");
}

/** URL pública da plataforma onde o processo está rodando agora. */
export function canonicalPublicUrl(env: EnvLike = process.env): string {
  const renderExternal = clean(env.RENDER_EXTERNAL_URL);
  if (renderExternal && hostOf(renderExternal)) return renderExternal;
  if (isRenderRuntime(env)) return RENDER_URL;
  if (clean(env.K_SERVICE)) return CLOUD_RUN_URL;
  const configured = clean(env.AURA_PUBLIC_URL) || clean(env.APP_URL);
  if (configured === RENDER_URL || configured === CLOUD_RUN_URL) {
    return configured;
  }
  if (
    configured &&
    hostOf(configured) &&
    !isRemovedRenderHost(configured) &&
    !isCloudRunHost(configured)
  ) {
    return configured;
  }
  return CLOUD_RUN_URL;
}

/**
 * Env antiga de outra plataforma/host: no Render, qualquer *.onrender.com
 * que não seja o host atual e qualquer *.run.app; no Cloud Run, qualquer
 * *.onrender.com e run.app que não seja o atual.
 */
export function isStaleAuraUrl(
  value: string,
  env: EnvLike = process.env,
): boolean {
  const cleaned = clean(value);
  if (!cleaned || !hostOf(cleaned)) return true;
  const canonical = canonicalPublicUrl(env);
  if (hostOf(cleaned) === hostOf(canonical)) return false;
  if (isRemovedRenderHost(cleaned) || isCloudRunHost(cleaned)) return true;
  return false;
}

/** Resolve uma URL de env: vazia/antiga vira a canônica da plataforma. */
export function resolveAuraUrl(
  value: string | undefined | null,
  env: EnvLike = process.env,
): string {
  const cleaned = clean(value);
  if (!cleaned || isStaleAuraUrl(cleaned, env)) return canonicalPublicUrl(env);
  return cleaned;
}

/** Recurso MCP (base, sem /mcp) a partir do env, sem host antigo. */
export function mcpResourceUrl(env: EnvLike = process.env): string {
  return resolveAuraUrl(
    env.AURA_MCP_RESOURCE_URL ?? env.MCP_RESOURCE_URL,
    env,
  );
}

/** Issuer OAuth a partir do env, sem host antigo. */
export function mcpIssuerUrl(env: EnvLike = process.env): string {
  return resolveAuraUrl(env.MCP_OAUTH_ISSUER, env);
}
