/**
 * Aura System — app Windows (Electron) com backend EMBUTIDO local.
 *
 * Correção Victor 21/12/2026 21:50: o app roda separadamente, sem Render e
 * sem Google Cloud. O processo principal sobe o backend empacotado
 * (dist/index.js) como filho via ELECTRON_RUN_AS_NODE, em 127.0.0.1 numa
 * porta livre, com AURA_LOCAL_MODE=1; o backend conecta DIRETO nos bancos
 * já existentes (credenciais vêm de <userData>/aura.env, nunca do
 * instalador) e usa <userData> só como cache operacional. A janela carrega
 * a origem local depois que /health responde; ao fechar, o backend morre
 * junto. Nenhuma URL de nuvem é carregada (AURA_APP_URL só como override
 * explícito de desenvolvimento).
 */
const { app, BrowserWindow, ipcMain, dialog, session } = require('electron');
const { spawn } = require('child_process');
const crypto = require('crypto');
const http = require('http');
const net = require('net');
const path = require('path');
const fs = require('fs');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const ELECTRON_DIR = __dirname;
const BACKEND_ENTRY = path.join(PROJECT_ROOT, 'dist', 'index.js');

// userData = cache operacional local (sqlite, uploads, runtime, logs,
// aura.env, segredo de sessão). Nada disso vai para a pasta de instalação,
// que pode ser somente leitura (Program Files). setName antes do getPath:
// sem isso o userData herdaria o "name" do package.json (rest-express) em
// vez de %APPDATA%/Aura System.
app.setName('Aura System');
const APP_TITLE = `Aura System ${app.getVersion()}`;
const USER_DATA_DIR = app.getPath('userData');
const CACHE_DIR = path.join(USER_DATA_DIR, 'cache');
const RUNTIME_DIR = path.resolve(
  process.env.AURA_RUNTIME_DIR || path.join(USER_DATA_DIR, 'runtime')
);
const RUNTIME_EVENTS_FILE = path.join(RUNTIME_DIR, 'aura-runtime.jsonl');
const BACKEND_LOG_FILE = path.join(USER_DATA_DIR, 'logs', 'backend.log');
const ENV_FILE_CANDIDATES = [
  process.env.AURA_ENV_FILE,
  path.join(USER_DATA_DIR, 'aura.env'),
  path.join(path.dirname(process.execPath), 'aura.env'),
].filter(Boolean);

const runtimeStartedAt = Date.now();
let runtimeSequence = 0;
let mainWindow = null;
let backendChild = null;
let backendPort = null;
let backendReady = false;
let quitting = false;

function ensureDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {}
}

function writeLocalRuntime(event, message, data = {}) {
  ensureDir(RUNTIME_DIR);
  runtimeSequence += 1;

  const record = {
    sequence: runtimeSequence,
    sessionId: process.env.AURA_RUNTIME_SESSION || null,
    timestamp: new Date().toISOString(),
    elapsedMs: Date.now() - runtimeStartedAt,
    process: 'electron',
    pid: process.pid,
    event,
    message,
    data,
  };

  try {
    fs.appendFileSync(
      RUNTIME_EVENTS_FILE,
      JSON.stringify(record) + require('os').EOL,
      'utf8'
    );
  } catch {}
}

function sendRuntimeEvent(event, message, data = {}) {
  writeLocalRuntime(event, message, data);

  // Encaminha para o backend LOCAL (best-effort; exige sessão, pode dar 401).
  if (!backendPort) return;
  void fetch(`http://127.0.0.1:${backendPort}/api/runtime/event`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ event, message, data }),
  }).catch(() => {
    // The local event was already persisted. Server forwarding is best-effort.
  });
}

process.on('uncaughtException', (error) => {
  sendRuntimeEvent('electron-uncaught-exception', 'Erro não tratado no processo Electron', {
    phase: 'electron',
    error: {
      name: error?.name,
      message: error?.message,
      stack: error?.stack,
    },
  });
});

process.on('unhandledRejection', (reason) => {
  sendRuntimeEvent(
    'electron-unhandled-rejection',
    'Promise rejeitada sem tratamento no processo Electron',
    {
      phase: 'electron',
      reason: reason instanceof Error
        ? { name: reason.name, message: reason.message, stack: reason.stack }
        : { value: String(reason) },
    }
  );
});

writeLocalRuntime('electron-process-start', 'Processo Electron iniciado', {
  phase: 'electron',
  progress: 5,
  userData: USER_DATA_DIR,
  packaged: app.isPackaged,
});

/**
 * Lê <userData>/aura.env (KEY=VALUE, aspas opcionais) sem registrar valores.
 * É daqui que vêm as credenciais dos bancos existentes (DATABASE_URL,
 * TURSO_*, GOOGLE_DRIVE_*, SUPABASE_* etc.) — segredo nunca vai no instalador.
 */
function loadEnvFile() {
  const envFile = ENV_FILE_CANDIDATES.find((candidate) => {
    try {
      return fs.statSync(candidate).isFile();
    } catch {
      return false;
    }
  });
  if (!envFile) {
    writeLocalRuntime('env-file-missing', 'aura.env não encontrado; backend sobe só com process.env', {
      phase: 'backend',
      candidates: ENV_FILE_CANDIDATES,
    });
    return {};
  }
  const parsed = {};
  for (const rawLine of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    parsed[match[1]] = value;
  }
  writeLocalRuntime('env-file-loaded', 'aura.env carregado para o backend local', {
    phase: 'backend',
    envFile,
    keys: Object.keys(parsed).sort(),
  });
  return parsed;
}

/**
 * SESSION_SECRET é obrigatório em produção (>= 32 chars) e não pode ser
 * fixo/conhecido: gera uma vez, persiste em userData e reutiliza, para as
 * sessões sobreviverem a reinícios do app. aura.env pode sobrescrever.
 */
function ensureSessionSecret(envFromFile) {
  if (envFromFile.SESSION_SECRET && envFromFile.SESSION_SECRET.length >= 32) {
    return envFromFile.SESSION_SECRET;
  }
  if (process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 32) {
    return process.env.SESSION_SECRET;
  }
  const secretFile = path.join(USER_DATA_DIR, 'session-secret');
  try {
    const existing = fs.readFileSync(secretFile, 'utf8').trim();
    if (existing.length >= 32) return existing;
  } catch {}
  const generated = crypto.randomBytes(48).toString('hex');
  ensureDir(USER_DATA_DIR);
  fs.writeFileSync(secretFile, generated, { encoding: 'utf8', mode: 0o600 });
  return generated;
}

/**
 * O backend resolve caminhos operacionais a partir de process.cwd()
 * (sqlite.db, attached_assets/uploads, runtime) e os estáticos de
 * cwd/dist/public. Rodando com cwd=userData, o cache fica gravável; um
 * junction/symlink userData/dist -> <app>/dist faz os estáticos apontarem
 * para o bundle empacotado sem copiar 70+ MB. AURA_STATIC_DIR também é
 * passado para o backend poder preferir o caminho explícito.
 */
function prepareWorkingDirectory() {
  ensureDir(USER_DATA_DIR);
  ensureDir(CACHE_DIR);
  ensureDir(path.join(USER_DATA_DIR, 'logs'));
  const linkPath = path.join(USER_DATA_DIR, 'dist');
  const targetPath = path.join(PROJECT_ROOT, 'dist');
  try {
    const stat = fs.lstatSync(linkPath);
    if (stat.isSymbolicLink()) {
      const currentTarget = path.resolve(USER_DATA_DIR, fs.readlinkSync(linkPath));
      if (currentTarget === targetPath) return USER_DATA_DIR;
      fs.unlinkSync(linkPath); // app mudou de lugar (update/reinstalação)
    } else {
      // Diretório real do usuário: nunca apagar. Degrada para cwd do app.
      writeLocalRuntime('dist-link-blocked', 'userData/dist é diretório real; cwd cai para a pasta do app', {
        phase: 'backend',
        linkPath,
      });
      return PROJECT_ROOT;
    }
  } catch {
    // Não existe ainda: cria abaixo.
  }
  try {
    fs.symlinkSync(targetPath, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    return USER_DATA_DIR;
  } catch (error) {
    writeLocalRuntime('dist-link-failed', 'Falha ao criar junction dist; cwd cai para a pasta do app', {
      phase: 'backend',
      error: { name: error?.name, message: error?.message },
    });
    return PROJECT_ROOT;
  }
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function appendBackendLog(chunk) {
  try {
    ensureDir(path.dirname(BACKEND_LOG_FILE));
    fs.appendFileSync(BACKEND_LOG_FILE, chunk);
  } catch {}
}

function spawnBackend(port) {
  const envFromFile = loadEnvFile();
  const cwd = prepareWorkingDirectory();
  const env = {
    ...process.env,
    ...envFromFile,
    // O próprio executável do Electron vira o Node do backend embutido.
    ELECTRON_RUN_AS_NODE: '1',
    AURA_LOCAL_MODE: '1',
    NODE_ENV: 'production',
    HOST: '127.0.0.1',
    PORT: String(port),
    APP_URL: `http://127.0.0.1:${port}`,
    FRONTEND_URL: `http://127.0.0.1:${port}`,
    AURA_DATA_DIR: USER_DATA_DIR,
    AURA_CACHE_DIR: CACHE_DIR,
    // Contrato do backend local (server/local-mode.ts): cache operacional
    // SQLite em userData, loopback sempre.
    AURA_CACHE_PATH: path.join(CACHE_DIR, 'aura-local-cache.db'),
    AURA_LOCAL_HOST: '127.0.0.1',
    AURA_RUNTIME_DIR: RUNTIME_DIR,
    AURA_STATIC_DIR: path.join(PROJECT_ROOT, 'dist', 'public'),
    AURA_PRIVATE_UPLOAD_DIR: path.join(USER_DATA_DIR, 'private_registration_uploads'),
    AURA_GOOGLE_DRIVE_BACKUP_DIR: path.join(USER_DATA_DIR, 'backups'),
    SESSION_SECRET: ensureSessionSecret(envFromFile),
    // Heap com folga para restore de checkpoint + sql.js WASM (mesmo teto
    // do scripts/start.mjs), sem estourar máquina modesta.
    NODE_OPTIONS: `--max-old-space-size=${process.env.AURA_NODE_HEAP_MB || '1024'}`,
  };
  // Nunca herdar marcadores de nuvem de um ambiente contaminado.
  delete env.K_SERVICE;
  delete env.K_REVISION;
  delete env.VERCEL;
  delete env.VERCEL_ENV;

  writeLocalRuntime('backend-spawn', 'Subindo backend embutido local', {
    phase: 'backend',
    progress: 10,
    entry: BACKEND_ENTRY,
    cwd,
    port,
    host: '127.0.0.1',
  });

  const child = spawn(process.execPath, [BACKEND_ENTRY], {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  backendChild = child;
  backendPort = port;
  backendReady = false;

  child.stdout.on('data', appendBackendLog);
  child.stderr.on('data', appendBackendLog);
  child.on('error', (error) => {
    sendRuntimeEvent('backend-spawn-error', 'Falha ao spawnar o backend local', {
      phase: 'backend',
      error: { name: error?.name, message: error?.message, stack: error?.stack },
    });
  });
  child.on('exit', (code, signal) => {
    const wasReady = backendReady;
    if (backendChild === child) backendChild = null;
    backendReady = false;
    sendRuntimeEvent('backend-exit', 'Backend local encerrou', {
      phase: 'backend',
      code,
      signal,
      wasReady,
      quitting,
    });
    if (!quitting && wasReady && mainWindow) {
      dialog.showErrorBox(
        'Aura System',
        'O serviço local da Aura parou inesperadamente.\n' +
          `Detalhes em ${BACKEND_LOG_FILE}\n\nFeche e abra o aplicativo novamente.`
      );
    }
  });
  return child;
}

function fetchHealth(port) {
  return new Promise((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port, path: '/health', timeout: 2000 },
      (res) => {
        let body = '';
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          try {
            resolve({ statusCode: res.statusCode, payload: JSON.parse(body) });
          } catch {
            resolve({ statusCode: res.statusCode, payload: null });
          }
        });
      }
    );
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

/**
 * Espera o /health do backend local. Liveness (200) chega assim que a porta
 * abre; prontidão real é ready/serverReady no corpo (restore do cache pode
 * levar minutos). Carrega a UI quando pronto; se só houver liveness após o
 * teto, carrega mesmo assim — o bootstrap já serve a SPA e a API responde
 * 503 "iniciando" até ficar pronta. Se o filho morrer antes de qualquer
 * health, tenta outra porta (corrida da porta livre) até 3 vezes.
 */
async function startBackendAndWait() {
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const port = await findFreePort();
    const child = spawnBackend(port);
    const deadline = Date.now() + 180_000;
    const livenessDeadline = Date.now() + 30_000;
    let sawHealth = false;

    while (Date.now() < deadline) {
      if (child.exitCode !== null) break; // morreu: tenta outra porta
      const health = await fetchHealth(port);
      if (health && health.statusCode === 200) {
        sawHealth = true;
        const payload = health.payload || {};
        if (payload.ready === true || payload.serverReady === true || payload.status === 'ok') {
          backendReady = true;
          sendRuntimeEvent('backend-ready', 'Backend local pronto (/health ready)', {
            phase: 'backend',
            progress: 90,
            port,
            attempt,
          });
          return port;
        }
        if (Date.now() > livenessDeadline && payload.restoreError) {
          // Restore falhou de forma explícita: não segurar a UI por 3 min.
          sendRuntimeEvent('backend-health-degraded', '/health responde com restoreError; carregando UI mesmo assim', {
            phase: 'backend',
            port,
            restoreError: String(payload.restoreError).slice(0, 500),
          });
          return port;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }

    if (sawHealth && child.exitCode === null) {
      // Porta aberta mas API ainda inicializando após o teto: SPA do
      // bootstrap já responde; o cliente tenta de novo sozinho. Filho
      // morto NUNCA retorna porta (loadURL cairia em ERR_CONNECTION_REFUSED).
      sendRuntimeEvent('backend-health-timeout', '/health vivo sem ready no teto; carregando UI local mesmo assim', {
        phase: 'backend',
        port,
      });
      return port;
    }
    sendRuntimeEvent('backend-attempt-failed', 'Backend não respondeu /health; nova tentativa em outra porta', {
      phase: 'backend',
      port,
      attempt,
      exitCode: child.exitCode,
    });
    if (child.exitCode === null) child.kill();
    if (backendChild === child) backendChild = null;
  }
  throw new Error(
    'O serviço local da Aura não iniciou.\n' +
      `Verifique ${BACKEND_LOG_FILE} e o arquivo de configuração ${path.join(USER_DATA_DIR, 'aura.env')}.`
  );
}

function stopBackend() {
  const child = backendChild;
  backendChild = null;
  backendReady = false;
  if (!child || child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const forceTimer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      resolve();
    }, 3000);
    child.once('exit', () => {
      clearTimeout(forceTimer);
      resolve();
    });
    try {
      child.kill('SIGTERM');
    } catch {
      clearTimeout(forceTimer);
      resolve();
    }
  });
}

const LOADING_PAGE =
  'data:text/html;charset=utf-8,' +
  encodeURIComponent(
    '<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">' +
      '<title>Aura System</title><style>' +
      'body{margin:0;height:100vh;display:flex;flex-direction:column;gap:16px;' +
      'align-items:center;justify-content:center;background:#0b0f1a;color:#e8ecf8;' +
      'font-family:Segoe UI,system-ui,sans-serif}' +
      '.ring{width:44px;height:44px;border-radius:50%;border:4px solid #26304d;' +
      'border-top-color:#38e1c6;animation:spin 0.9s linear infinite}' +
      '@keyframes spin{to{transform:rotate(360deg)}}' +
      'p{margin:0;font-size:15px;opacity:.85}</style></head><body>' +
      '<div class="ring"></div><p>Iniciando a Aura System neste computador…</p>' +
      '</body></html>'
  );

function createWindow() {
  writeLocalRuntime('window-create-start', 'Criando janela principal', {
    phase: 'electron',
    progress: 20,
  });

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    title: APP_TITLE,
    icon: path.join(PROJECT_ROOT, 'ico.ico'),
    frame: true,
    titleBarStyle: 'default',
    trafficLightPosition: { x: 12, y: 12 },
    webPreferences: {
      preload: path.join(ELECTRON_DIR, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.webContents.on('did-start-loading', () => {
    sendRuntimeEvent('electron-load-start', 'Electron iniciou o carregamento da interface', {
      phase: 'electron',
      progress: 95,
    });
  });

  mainWindow.webContents.on('did-finish-load', () => {
    sendRuntimeEvent('electron-load-finished', 'Interface carregada no Electron', {
      phase: 'electron',
      progress: 100,
      url: mainWindow?.webContents.getURL() || null,
    });
  });

  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL) => {
    sendRuntimeEvent('electron-load-failed', 'Falha ao carregar a interface', {
      phase: 'electron',
      progress: 100,
      errorCode,
      errorDescription,
      validatedURL,
    });
  });

  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    sendRuntimeEvent('renderer-process-gone', 'Processo renderer terminou inesperadamente', {
      phase: 'electron',
      details,
    });
  });

  mainWindow.webContents.on('unresponsive', () => {
    sendRuntimeEvent('window-unresponsive', 'Janela Electron ficou sem responder', {
      phase: 'electron',
    });
  });

  mainWindow.webContents.on('responsive', () => {
    sendRuntimeEvent('window-responsive', 'Janela Electron voltou a responder', {
      phase: 'electron',
    });
  });

  mainWindow.webContents.on('console-message', (_event, level, message, line, sourceId) => {
    sendRuntimeEvent('renderer-console', message, {
      phase: 'renderer-console',
      level,
      line,
      sourceId,
    });
  });

  mainWindow.on('closed', () => {
    sendRuntimeEvent('window-closed', 'Janela principal fechada', {
      phase: 'shutdown',
      progress: 100,
    });
    mainWindow = null;
  });

  return mainWindow;
}

async function boot() {
  const win = createWindow();
  // Cold start sem shell velho (regra bolinha 21/12/2026): limpa cache HTTP
  // e service worker/cache storage da origem anterior; cookies e
  // localStorage ficam (login preservado). O backend local serve o build
  // atual, então a interface nunca abre de uma versão cacheada.
  try {
    await session.defaultSession.clearCache();
    await session.defaultSession.clearStorageData({
      storages: ['serviceworkers', 'cachestorage'],
    });
  } catch (err) {
    writeLocalRuntime('electron-cache-clear-failed', 'Limpeza de cache/SW no cold start falhou; seguindo com no-cache', {
      phase: 'electron',
      error: String(err?.message || err),
    });
  }
  await win.loadURL(LOADING_PAGE).catch(() => {});

  // Override explícito só para desenvolvimento; o padrão é o backend local.
  if (process.env.AURA_APP_URL) {
    writeLocalRuntime('app-url-override', 'AURA_APP_URL definido; carregando override em vez do backend local', {
      phase: 'electron',
      url: process.env.AURA_APP_URL,
    });
    await win.loadURL(process.env.AURA_APP_URL, { extraHeaders: 'Cache-Control: no-cache\n' });
    return;
  }

  if (!fs.existsSync(BACKEND_ENTRY)) {
    throw new Error(
      `Backend embutido não encontrado em ${BACKEND_ENTRY}. ` +
        'Rode o build (npm run build) antes de empacotar o app Windows.'
    );
  }

  const port = await startBackendAndWait();
  const localUrl = `http://127.0.0.1:${port}/`;
  sendRuntimeEvent('electron-load-local', 'Carregando interface do backend local', {
    phase: 'electron',
    progress: 95,
    url: localUrl,
  });
  await win.loadURL(localUrl, { extraHeaders: 'Cache-Control: no-cache\n' });
}

if (process.platform === 'win32') app.setAppUserModelId('com.aurasystem.app');

// Uma instância só: dois backends no mesmo cache userData corromperiam o
// estado operacional. A segunda abertura só foca a janela existente.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  writeLocalRuntime('second-instance-blocked', 'Segunda instância bloqueada; focando a existente', {
    phase: 'electron',
  });
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    sendRuntimeEvent('electron-ready', 'Electron ficou pronto', {
      phase: 'electron',
      progress: 15,
    });

    try {
      await boot();
    } catch (error) {
      sendRuntimeEvent('electron-boot-error', 'Falha ao iniciar a Aura local', {
        phase: 'electron',
        error: {
          name: error?.name,
          message: error?.message,
          stack: error?.stack,
        },
      });
      dialog.showErrorBox('Aura System', error?.message || String(error));
      quitting = true;
      await stopBackend();
      app.quit();
      return;
    }

    app.on('activate', () => {
      sendRuntimeEvent('electron-activate', 'Electron recebeu evento activate', {
        phase: 'electron',
      });

      if (BrowserWindow.getAllWindows().length === 0) {
        boot().catch((error) => {
          dialog.showErrorBox('Aura System', error?.message || String(error));
        });
      }
    });
  }).catch((error) => {
    sendRuntimeEvent('electron-ready-error', 'Falha no app.whenReady()', {
      phase: 'electron',
      error: {
        name: error?.name,
        message: error?.message,
        stack: error?.stack,
      },
    });
  });
}

app.on('before-quit', (event) => {
  sendRuntimeEvent('electron-before-quit', 'Electron iniciando encerramento', {
    phase: 'shutdown',
    progress: 100,
  });
  if (backendChild && backendChild.exitCode === null && !quitting) {
    // Mata o backend junto e só então sai (teto de 3s no stopBackend).
    event.preventDefault();
    quitting = true;
    void stopBackend().then(() => app.quit());
  } else {
    quitting = true;
  }
});

app.on('window-all-closed', () => {
  sendRuntimeEvent('window-all-closed', 'Todas as janelas Electron foram fechadas', {
    phase: 'shutdown',
    progress: 100,
  });

  if (process.platform !== 'darwin') app.quit();
});

ipcMain.on('runtime-renderer-event', (_event, payload) => {
  if (!payload || typeof payload !== 'object') return;

  sendRuntimeEvent(
    typeof payload.event === 'string' ? payload.event : 'renderer-event',
    typeof payload.message === 'string' ? payload.message : 'Evento do renderer',
    payload.data && typeof payload.data === 'object'
      ? payload.data
      : {}
  );
});

ipcMain.on('close-app', () => {
  sendRuntimeEvent('ipc-close-app', 'Interface solicitou fechamento do aplicativo', {
    phase: 'shutdown',
  });
  app.quit();
});

ipcMain.on('minimize-app', () => {
  sendRuntimeEvent('ipc-minimize-app', 'Interface solicitou minimizar janela', {
    phase: 'electron',
  });
  if (mainWindow) mainWindow.minimize();
});

ipcMain.on('toggle-maximize', () => {
  sendRuntimeEvent('ipc-toggle-maximize', 'Interface solicitou alternância de maximização', {
    phase: 'electron',
  });

  if (mainWindow) {
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  }
});

ipcMain.handle('aura-save-text-file', async (_event, payload) => {
  sendRuntimeEvent('ipc-save-text-file', 'Solicitação para salvar arquivo de texto', {
    phase: 'electron',
    defaultFileName: payload?.defaultFileName || 'aura-database.sql',
  });

  if (!mainWindow) return { saved: false };
  if (!payload || typeof payload.content !== 'string') {
    throw new Error('Invalid content');
  }

  const result = await dialog.showSaveDialog(mainWindow, {
    title: 'Save SQL Database',
    defaultPath: payload.defaultFileName || 'aura-database.sql',
    filters: [
      { name: 'SQL Database', extensions: ['sql'] },
      { name: 'All Files', extensions: ['*'] },
    ],
  });

  if (result.canceled || !result.filePath) {
    sendRuntimeEvent('save-text-file-cancelled', 'Usuário cancelou o salvamento', {
      phase: 'electron',
    });
    return { saved: false };
  }

  fs.writeFileSync(result.filePath, payload.content, 'utf8');

  sendRuntimeEvent('save-text-file-success', 'Arquivo salvo com sucesso', {
    phase: 'electron',
    saved: true,
  });

  return { saved: true, path: result.filePath };
});
