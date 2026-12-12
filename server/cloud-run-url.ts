/**
 * URL pública canônica da Aura System — Google Cloud Run é a ÚNICA
 * plataforma de produção (decisão do Victor em 12/12/2026: o Render foi
 * removido de vez, não é mais nem contingência).
 *
 * O secret de ambiente montado no Cloud Run ainda pode trazer valores
 * antigos apontando para hosts `*.onrender.com` (ex.:
 * AURA_MCP_RESOURCE_URL / MCP_OAUTH_ISSUER). Qualquer valor assim é
 * IGNORADO e substituído pela URL do Cloud Run, para os metadados
 * OAuth/MCP (/.well-known/*) anunciarem sempre a origem real. Valores
 * válidos de outros hosts (ex.: um domínio próprio futuro) continuam
 * tendo precedência.
 */
export const CLOUD_RUN_URL =
  "https://integratesystem-cloud-migration-2209374970.southamerica-east1.run.app";

export function isRemovedRenderHost(value: string): boolean {
  try {
    const host = new URL(value).hostname.toLowerCase();
    return host === "onrender.com" || host.endsWith(".onrender.com");
  } catch {
    return false;
  }
}

/** Resolve uma URL de env: vazia ou de host Render removido vira Cloud Run. */
export function resolveAuraUrl(value: string | undefined | null): string {
  const cleaned = String(value ?? "").trim().replace(/\/$/, "");
  if (!cleaned || isRemovedRenderHost(cleaned)) return CLOUD_RUN_URL;
  return cleaned;
}

/** Recurso MCP (base, sem /mcp) a partir do env, sem host Render. */
export function mcpResourceUrl(): string {
  return resolveAuraUrl(
    process.env.AURA_MCP_RESOURCE_URL ?? process.env.MCP_RESOURCE_URL,
  );
}

/** Issuer OAuth a partir do env, sem host Render. */
export function mcpIssuerUrl(): string {
  return resolveAuraUrl(process.env.MCP_OAUTH_ISSUER);
}
