// server/backup-anti-clobber.ts — guarda anti-clobber do checkpoint Drive
// (Victor, 23/12/2026 12:28).
//
// Perigo provado: o cache operacional de um aparelho local pode ser um
// SUBCONJUNTO do banco principal (ex.: tablet hidratado só do Neon, com
// cache "dirty" vencendo o restore no boot). Sem esta guarda, o scheduler
// subia esse cache pequeno POR CIMA do checkpoint canônico de ~180MB do
// Drive — a única recusa existente era bizRows=0, e subconjunto tem
// registros. Clobber do principal é perda de dados silenciosa.
//
// Regras (puras, testáveis em scripts/verify-anti-clobber.ts):
// 1) Encolhimento: export estimado < 50% do tamanho conhecido do arquivo
//    canônico no Drive nunca sobe (vale em qualquer runtime).
// 2) Linhagem local: aparelho em modo local que NÃO bootou do
//    drive-checkpoint só sobe se provar linhagem do principal — meta do
//    cache com driveCheckpointAt E tamanho comparável (>= 50% do Drive).
//    Sem metadado do Drive (tamanho desconhecido), não prova: bloqueia.
//    Isso preserva o sync legítimo de escrita offline feita sobre um
//    cache que veio do checkpoint (boot cache-dirty-offline de tamanho
//    cheio), e barra o cache-subconjunto recém-provisionado.
// 3) Bloqueio é DEFERRED honesto (não erro canônico, não sucesso): quem
//    chama registra deferred/status "Drive principal indisponível /
//    contingência" e NÃO faz claim de fencing nem upload.
export interface AntiClobberInput {
  localMode: boolean;
  bootSource: string | null;
  /** Tamanho estimado do export local (page_count*page_size), bytes. */
  localBytes: number;
  /** Tamanho conhecido do canônico no Drive, bytes; null = desconhecido. */
  driveBytes: number | null;
  /** Meta do cache: último checkpoint Drive confirmado neste aparelho. */
  cacheDriveCheckpointAt: number | null;
}

export interface AntiClobberDecision {
  allow: boolean;
  reason: string;
}

export const ANTI_CLOBBER_MIN_RATIO = 0.5;

export function antiClobberDecision(input: AntiClobberInput): AntiClobberDecision {
  const local = Number.isFinite(input.localBytes) ? input.localBytes : 0;
  const drive =
    input.driveBytes != null && Number.isFinite(input.driveBytes) && input.driveBytes > 0
      ? input.driveBytes
      : null;

  // 1) Encolhimento vs canônico conhecido.
  if (drive != null && local > 0 && local < drive * ANTI_CLOBBER_MIN_RATIO) {
    return {
      allow: false,
      reason:
        `anti-clobber: banco local (${local} bytes) é menor que 50% do ` +
        `checkpoint principal no Drive (${drive} bytes); upload recusado ` +
        `para não sobrescrever o principal com um subconjunto`,
    };
  }

  // 2) Linhagem do aparelho local.
  if (input.localMode && input.bootSource !== "drive-checkpoint") {
    const lineageProven =
      input.cacheDriveCheckpointAt != null &&
      drive != null &&
      local >= drive * ANTI_CLOBBER_MIN_RATIO;
    if (!lineageProven) {
      return {
        allow: false,
        reason:
          `anti-clobber: aparelho local bootou de "${input.bootSource || "desconhecido"}" ` +
          `(não do drive-checkpoint) sem linhagem provada do principal ` +
          `(driveCheckpointAt=${input.cacheDriveCheckpointAt ?? "ausente"}, ` +
          `local=${local} bytes, drive=${drive ?? "desconhecido"} bytes); ` +
          `checkpoint recusado, Drive principal indisponível neste aparelho (contingência)`,
      };
    }
  }

  return { allow: true, reason: "anti-clobber: linhagem/tamanho compatíveis com o principal" };
}
