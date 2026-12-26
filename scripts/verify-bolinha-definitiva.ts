// Correção definitiva da bolinha (21/12/2026): testes de COMPORTAMENTO da
// função de status + guardas estruturais dos demais elos (backup, cliente,
// SW, Electron, hibernação). Rodar: npx tsx scripts/verify-bolinha-definitiva.ts
import { readFileSync } from "node:fs";
import assert from "node:assert";
import {
  computeDbStatus,
  isCurrentBackupError,
  BOOT_GRACE_MS,
} from "../server/dbStatusLogic.ts";

const MIN = 60_000;
const NOW = 1_800_000_000_000;
const base = {
  now: NOW,
  driveAvailable: true,
  localConfirmedAt: null as number | null,
  driveConfirmedAt: null as number | null,
  restoredAt: null as number | null,
  schedulerStartedAt: null as number | null,
  error: null as { message: string; at: number; stage: string } | null,
};

// 1) Erro ANTES do último sucesso: aposentado, nunca amarela.
assert.equal(isCurrentBackupError({ message: "x", at: NOW - 20 * MIN, stage: "upload" }, NOW - 5 * MIN), false);
let st = computeDbStatus({ ...base, localConfirmedAt: NOW - 5 * MIN, error: { message: "velho", at: NOW - 20 * MIN, stage: "list-daily" } });
assert.equal(st.errorCurrent, false);
assert.equal(st.online, true);
assert.equal(st.checkpointFresh, true);

// 2) Erro DEPOIS do sucesso: vigente e exposto; dentro da janela saudável
//    (<=30min) a cor segue o checkpoint confirmado (retry não pisca)…
st = computeDbStatus({ ...base, localConfirmedAt: NOW - 12 * MIN, error: { message: "upload falhou", at: NOW - 2 * MIN, stage: "upload" } });
assert.equal(st.errorCurrent, true);
assert.equal(st.online, true, "checkpoint de 12min + retry em curso = verde");
//    …mas passado 30min sem confirmação, amarelo honesto.
st = computeDbStatus({ ...base, localConfirmedAt: NOW - 31 * MIN, error: { message: "upload falhou", at: NOW - 20 * MIN, stage: "upload" } });
assert.equal(st.errorCurrent, true);
assert.equal(st.online, false);
//    Sem nenhum checkpoint + erro = amarelo.
st = computeDbStatus({ ...base, error: { message: "sem drive", at: NOW - MIN, stage: "config" } });
assert.equal(st.online, false);

// 3) Diário falhando não envenena: erro do diário nem entra na função
//    canônica; sucesso canônico recente segue verde/fresco.
st = computeDbStatus({ ...base, localConfirmedAt: NOW - 3 * MIN });
assert.equal(st.online, true);
assert.equal(st.checkpointFresh, true);

// 4) Metadado Drive novo (checkpoint alheio): servidora aprende e fica
//    verde mesmo com idade local velha (split-brain).
st = computeDbStatus({ ...base, localConfirmedAt: NOW - 90 * MIN, driveConfirmedAt: NOW - 4 * MIN });
assert.equal(st.confirmedSource, "drive");
assert.equal(st.online, true);
assert.equal(st.checkpointFresh, true);
//    E sucesso alheio posterior aposenta erro local anterior.
st = computeDbStatus({
  ...base, localConfirmedAt: NOW - 90 * MIN, driveConfirmedAt: NOW - 4 * MIN,
  error: { message: "fencing", at: NOW - 30 * MIN, stage: "fencing" },
});
assert.equal(st.errorCurrent, false);
assert.equal(st.online, true);

// 5) Graça de boot (subordinada e master usam a MESMA função): relógio
//    do scheduler, checkpoint restaurado velho, sem erro = verde sem
//    fingir durable (fresh=false).
const boot = {
  ...base,
  localConfirmedAt: NOW - 3 * 60 * MIN,
  restoredAt: NOW - 3 * 60 * MIN,
  schedulerStartedAt: NOW - 6 * MIN,
};
st = computeDbStatus(boot);
assert.equal(st.bootGrace, true);
assert.equal(st.online, true);
assert.equal(st.checkpointFresh, false, "graça não finge checkpoint fresco");
//    Erro na 1ª tentativa cancela a graça na hora.
st = computeDbStatus({ ...boot, error: { message: "1a tentativa falhou", at: NOW - MIN, stage: "upload" } });
assert.equal(st.bootGrace, false);
assert.equal(st.online, false, "erro na 1a tentativa = amarelo honesto");
//    Graça expira: passado o limite sem sucesso novo, amarelo.
st = computeDbStatus({ ...boot, schedulerStartedAt: NOW - BOOT_GRACE_MS - MIN });
assert.equal(st.bootGrace, false);
// 22/12: parado e íntegro (checkpoint confirmado, sem pendência/erro)
// segue verde mesmo velho; com escrita pendente, amarelo honesto.
assert.equal(st.idleHealthy, true);
assert.equal(st.online, true);
st = computeDbStatus({ ...boot, schedulerStartedAt: NOW - BOOT_GRACE_MS - MIN, durableCheckpointPending: true });
assert.equal(st.online, false);
//    Sem restore não há graça de BOOT, mas scheduler recém-(re)iniciado
//    sem erro = operando (graça de wake), sem fingir durable.
st = computeDbStatus({ ...base, schedulerStartedAt: NOW - MIN });
assert.equal(st.bootGrace, false);
assert.equal(st.wakeGrace, true);
assert.equal(st.online, true);
assert.equal(st.checkpointFresh, false);
//    Drive indisponível não tem graça nem verde.
st = computeDbStatus({ ...boot, driveAvailable: false });
assert.equal(st.online, false);

// 6) Operação saudável sustentada: checkpoint a cada ~8min (intervalo
//    5min + export) nunca cruza a janela de 30min => nunca pisca.
for (let ageMin = 0; ageMin <= 29; ageMin += 1) {
  st = computeDbStatus({ ...base, localConfirmedAt: NOW - ageMin * MIN });
  assert.equal(st.online, true, `idade ${ageMin}min deveria ser verde`);
}

// 7) WAKE pós-hibernação (21/12 16:59, bolinha voltou amarela): sucesso
//    anterior ao restore já existia, checkpoint envelheceu 90min entre
//    usos, scheduler reiniciou no wake há 1min, sem erro => VERDE
//    operando, durable honesto false. Erro vigente cancela.
const wake = {
  ...base,
  localConfirmedAt: NOW - 90 * MIN,
  restoredAt: NOW - 5 * 60 * MIN,
  schedulerStartedAt: NOW - MIN,
};
st = computeDbStatus(wake);
assert.equal(st.bootGrace, false, "graça de boot não valia neste caso");
assert.equal(st.wakeGrace, true);
assert.equal(st.online, true, "wake operando sem erro = verde");
assert.equal(st.checkpointFresh, false, "durable não finge checkpoint fresco");
st = computeDbStatus({ ...wake, error: { message: "upload falhou", at: NOW - 30_000, stage: "upload" } });
assert.equal(st.online, false, "erro DEPOIS do wake = amarelo honesto");
//    Erro ANTES do wake (pré-hibernação) não cancela a graça: scheduler
//    novo já está retentando (21/12 17:15 Android).
st = computeDbStatus({ ...wake, error: { message: "fencing antigo", at: NOW - 40 * MIN, stage: "fencing" } });
assert.equal(st.errorCurrent, true);
assert.equal(st.online, true, "erro pré-wake + scheduler novo operando = verde");
//    Retry em andamento depois do erro = operando, mesmo fora da graça.
st = computeDbStatus({ ...wake, schedulerStartedAt: NOW - 60 * MIN, exportInFlight: true, lastAttemptAt: NOW - 2 * MIN, error: { message: "upload falhou", at: NOW - 10 * MIN, stage: "upload" } });
assert.equal(st.online, true, "retry exportando após erro = verde");
//    Export em andamento há 20min (179MB) com checkpoint de 90min: verde.
st = computeDbStatus({ ...wake, schedulerStartedAt: NOW - 60 * MIN, exportInFlight: true, lastAttemptAt: NOW - 20 * MIN });
assert.equal(st.exporting, true);
assert.equal(st.online, true, "exportando sem erro = verde");
//    Export travado há >30min: amarelo.
st = computeDbStatus({ ...wake, schedulerStartedAt: NOW - 60 * MIN, exportInFlight: true, lastAttemptAt: NOW - 31 * MIN, durableCheckpointPending: true });
assert.equal(st.online, false, "export travado = amarelo");
//    Deferred recente (RSS/lock, retry curto): verde operando.
st = computeDbStatus({ ...wake, schedulerStartedAt: NOW - 60 * MIN, deferredAt: NOW - 2 * MIN });
assert.equal(st.online, true, "deferred recente = verde");
//    Ciclo completo sustentado: wake -> exportando -> confirmado fresco,
//    verde em todas as fases, sem piscar amarelo no meio.
for (const phase of [
  { ...wake },
  { ...wake, schedulerStartedAt: NOW - 16 * MIN, exportInFlight: true, lastAttemptAt: NOW - 14 * MIN },
  { ...base, localConfirmedAt: NOW - MIN },
]) {
  assert.equal(computeDbStatus(phase).online, true, "ciclo wake/export/confirmação sempre verde");
}

// 8) DRIVE PRINCIPAL (Victor 23/12 11:33): Neon é contingência em todos
//    os dispositivos; sync Neon sem Drive = amarelo honesto, nunca verde.
const localBase = { ...base, driveAvailable: false };
st = computeDbStatus({ ...localBase, localNeonSync: { configured: true, lastSyncAt: NOW - 20_000, pending: 0 } });
assert.equal(st.localSyncHealthy, true, "contingência Neon saudável");
assert.equal(st.contingencyOnly, true);
assert.equal(st.online, false, "sem Drive principal nunca é verde perfeito");
st = computeDbStatus({ ...localBase, localNeonSync: { configured: true, lastSyncAt: NOW - 20_000, pending: 2 } });
assert.equal(st.online, false, "escrita pendente local = amarelo honesto");
st = computeDbStatus({ ...localBase, localNeonSync: { configured: true, lastSyncAt: NOW - 10 * MIN, pending: 0 } });
assert.equal(st.online, false, "sync Neon velha (sem rede) = amarelo honesto");
st = computeDbStatus({ ...localBase, localNeonSync: { configured: false, lastSyncAt: NOW, pending: 0 } });
assert.equal(st.online, false, "Neon não configurado = amarelo honesto");
st = computeDbStatus({ ...localBase });
assert.equal(st.online, false, "sem Drive e sem sync local = amarelo (nuvem inalterada)");

console.log("verify-bolinha-definitiva comportamento OK");

// --- Guardas estruturais dos outros elos ---
const backup = readFileSync("server/googleDriveBackup.ts", "utf8");
const routes = readFileSync("server/routes.ts", "utf8");
const hibernation = readFileSync("server/hibernation.ts", "utf8");
const statusBar = readFileSync("client/src/components/layout/StatusBar.tsx", "utf8");
const sw = readFileSync("client/public/sw.js", "utf8");
const mainTsx = readFileSync("client/src/main.tsx", "utf8");
const electron = readFileSync("electron/main.cjs", "utf8");

// Erro com timestamp/estágio; listagem/diário separados; sucesso pós-MD5.
assert(backup.includes("recordError(stage, error)"), "erro canônico com estágio");
assert(backup.includes('stage: "list-daily"'), "erro de listagem separado");
assert(backup.includes('stage: "daily-archive"'), "erro de diário separado");
assert(backup.indexOf("verifyUploadedSqlite(uploaded.id") < backup.indexOf("lastSuccessfulBackupAt = Date.now()"),
  "sucesso canônico logo após MD5");
assert(backup.indexOf("lastSuccessfulBackupAt = Date.now()") < backup.indexOf("saveDailyArchive(uploaded.id"),
  "sucesso canônico antes do diário");
assert(backup.includes("listingError = null; // sucesso da listagem limpa o erro DELA"), "sucesso da listagem limpa erro dela");
assert(backup.includes('lastDeferred = { reason: "maintenance-lock"'), "lock = deferred");
assert(backup.includes("Export adiado: "), "adiamento = deferred, nao erro");
// Metadado Drive cache/single-flight.
assert(backup.includes("refreshDriveCheckpointMetadata"), "metadado Drive");
assert(backup.includes("DRIVE_METADATA_CACHE_MS = 45_000"), "cache metadado 45s");
assert(backup.includes("driveMetadataInFlight"), "single-flight metadado");
// Scheduler: tick pula hibernando; wake reinicia.
assert(backup.includes("schedulerWasPaused = true; return; } // tick pula hibernando"), "tick pula hibernando");
assert(backup.includes("schedulerWasPaused = false;"), "volta do uso reseta relógio da graça");
assert(hibernation.includes("backupShouldPause"), "app instalado em uso libera checkpoint sem acordar web");
assert(hibernation.includes("noteInstalledAppActivity();"), "uso do app registrado");
assert(hibernation.includes("startGoogleDriveBackupScheduler();"), "wake reinicia scheduler");
assert(hibernation.includes("stopGoogleDriveBackupScheduler();"), "hibernar para scheduler");
assert(hibernation.includes("waitForBackupExportIdle(180_000)"), "não hiberna com export ativo");
// Status: HTTP 200, metadado quando velho/erro, build do servidor.
const statusFn = routes.slice(routes.indexOf('app.get("/api/db/status"'), routes.indexOf("// Inventory & Menu Search Routes"));
assert(statusFn.includes("computeDbStatus({"), "status usa lógica pura");
assert(statusFn.includes("refreshDriveCheckpointMetadata()"), "status consulta metadado Drive");
assert(!statusFn.includes("res.status(503)"), "sem 503 por checkpoint velho");
assert(statusFn.includes("serverBuild"), "build do servidor no status");
// Cliente: foco/visível, sem congelar, build visível.
assert(statusBar.includes("refetchOnWindowFocus: true"), "poll no foco");
assert(statusBar.includes("visibilitychange"), "poll ao voltar visível");
assert(statusBar.includes("SEM CONEXÃO"), "erro de refetch mostra SEM CONEXÃO");
assert(statusBar.includes("__AURA_BUILD__"), "build visível na StatusBar");
assert(!statusBar.includes('hidden sm:inline text-[8px] text-zinc-600'), "versão visível também no celular");
assert(statusBar.includes('!== "online" ? 10000'), "repoll 10s até verde");
// SW v9 + registro imediato guard em memória.
assert(/aura-system-pwa-v([9]|[1-9][0-9]+)/.test(sw), "SW v9+");
assert(sw.includes("response.ok"), "SW só cacheia ok");
assert(sw.includes('cache: "no-store"'), "navegação no-store");
assert(sw.includes("HASHED_ASSET"), "sem-hash fora do cache-first");
assert(!mainTsx.includes('addEventListener("load"'), "registro SW sem esperar load");
assert(!mainTsx.includes("sessionStorage.getItem"), "guard SW em memória");
// Electron cold start.
assert(electron.includes("clearCache()"), "Electron clearCache cold start");
assert(electron.includes("'serviceworkers', 'cachestorage'"), "Electron limpa SW/cache preservando login");
assert(electron.includes("Cache-Control: no-cache"), "Electron loadURL no-cache");
assert(electron.includes("APP_TITLE"), "Electron título com versão");

console.log("verify-bolinha-definitiva estrutura OK");
