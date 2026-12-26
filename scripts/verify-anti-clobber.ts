// scripts/verify-anti-clobber.ts — prova da guarda anti-clobber
// (Victor, 23/12/2026 12:28). Roda com: npx tsx scripts/verify-anti-clobber.ts
import { antiClobberDecision } from "../server/backup-anti-clobber.js";

const DRIVE = 180_224_000; // checkpoint principal real (23/12/2026 12:47 BRT)
let failures = 0;
function check(name: string, input: Parameters<typeof antiClobberDecision>[0], expectAllow: boolean) {
  const d = antiClobberDecision(input);
  const ok = d.allow === expectAllow;
  if (!ok) failures++;
  console.log(`${ok ? "OK  " : "FAIL"} ${name}: allow=${d.allow} (esperado ${expectAllow}) — ${d.reason}`);
}

// Caso do perigo: tablet cache-subconjunto dirty, Drive provisionado.
check("tablet subconjunto dirty bloqueia",
  { localMode: true, bootSource: "cache-dirty-offline", localBytes: 4_000_000, driveBytes: DRIVE, cacheDriveCheckpointAt: 1_700_000_000_000 }, false);
// Mesmo sem meta de checkpoint.
check("tablet subconjunto sem meta bloqueia",
  { localMode: true, bootSource: "cache", localBytes: 4_000_000, driveBytes: DRIVE, cacheDriveCheckpointAt: null }, false);
// Sem metadado do Drive: linhagem não provada, bloqueia aparelho local.
check("local sem tamanho do Drive bloqueia",
  { localMode: true, bootSource: "cache-dirty-offline", localBytes: DRIVE, driveBytes: null, cacheDriveCheckpointAt: 1_700_000_000_000 }, false);
// remote-merge (hidratado do Neon/Turso) nunca vira principal.
check("remote-merge bloqueia",
  { localMode: true, bootSource: "remote-merge", localBytes: DRIVE, driveBytes: DRIVE, cacheDriveCheckpointAt: null }, false);
// Boot do checkpoint: caminho principal legítimo.
check("drive-checkpoint permite",
  { localMode: true, bootSource: "drive-checkpoint", localBytes: DRIVE, driveBytes: DRIVE, cacheDriveCheckpointAt: 1_700_000_000_000 }, true);
// Escrita offline sobre cache de linhagem cheia: sync legítimo.
check("cache-dirty linhagem cheia permite",
  { localMode: true, bootSource: "cache-dirty-offline", localBytes: DRIVE + 1_000_000, driveBytes: DRIVE, cacheDriveCheckpointAt: 1_700_000_000_000 }, true);
// Encolhimento mesmo bootando do checkpoint (truncamento em sessão).
check("encolhimento <50% bloqueia mesmo drive-checkpoint",
  { localMode: true, bootSource: "drive-checkpoint", localBytes: DRIVE * 0.4, driveBytes: DRIVE, cacheDriveCheckpointAt: 1_700_000_000_000 }, false);
// Produção (Render): sem modo local, tamanho compatível permite.
check("produção tamanho cheio permite",
  { localMode: false, bootSource: null, localBytes: DRIVE, driveBytes: DRIVE, cacheDriveCheckpointAt: null }, true);
// Produção encolhida: bloqueia também.
check("produção subconjunto bloqueia",
  { localMode: false, bootSource: null, localBytes: 2_000_000, driveBytes: DRIVE, cacheDriveCheckpointAt: null }, false);
// Primeiro checkpoint da história (Drive vazio) em produção: permite.
check("primeiro checkpoint produção permite",
  { localMode: false, bootSource: null, localBytes: 50_000_000, driveBytes: null, cacheDriveCheckpointAt: null }, true);
// Crescimento normal permite.
check("crescimento permite",
  { localMode: true, bootSource: "drive-checkpoint", localBytes: DRIVE * 1.2, driveBytes: DRIVE, cacheDriveCheckpointAt: 1_700_000_000_000 }, true);

if (failures) { console.error(`\n${failures} falha(s)`); process.exit(1); }
console.log("\nanti-clobber: todos os casos OK");
