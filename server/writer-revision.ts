/**
 * Identidade da revisao escritora do fencing Neon (22/12/2026).
 *
 * No Render nao existe K_REVISION: revision() caia em "local" para TODA
 * instancia, o epoch nunca distinguia instancia velha de nova e o
 * fencing anti split-brain nao cercava nada entre deploys/restarts do
 * Render. A identidade passa a incluir commit + instancia da plataforma.
 * Sem imports: testavel isolada (scripts/verify-render-aura.ts).
 */
type EnvLike = Record<string, string | undefined>;

export function writerRevision(env: EnvLike, localDeviceId: string | null): string {
  if (localDeviceId) return `local-${localDeviceId}`;
  if (env.K_REVISION) return env.K_REVISION;
  if (env.AURA_REVISION) return env.AURA_REVISION;
  const renderInstance = env.RENDER_INSTANCE_ID || env.RENDER_SERVICE_ID;
  if (renderInstance) {
    return `render-${env.RENDER_GIT_COMMIT || "sem-commit"}-${renderInstance}`;
  }
  if (env.RENDER_GIT_COMMIT) return `render-${env.RENDER_GIT_COMMIT}`;
  return "local";
}
