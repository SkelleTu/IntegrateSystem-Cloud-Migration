# Aura — Modo Local do backend (Windows/APK, sem Render/Google Cloud)

Correção do Victor (21/12/2026): os apps rodam o backend **no próprio
aparelho**, conectados **direto aos bancos que já temos**. Não existe banco
novo dentro do aparelho como fonte — o SQLite local é só **cache
operacional**; a fonte continua sendo o banco existente.

## Como ligar

```bash
AURA_LOCAL_MODE=1 \
AURA_CACHE_PATH=/caminho/de/dados/do/app/aura-cache.db \
PORT=5010 \
node dist/index.js
```

- Escuta **só em `127.0.0.1`** (`AURA_LOCAL_HOST` aceita apenas loopback).
- Sem Cloud Run/Render: hibernação desligada, cookie de sessão sem
  `Secure` (http loopback), segredo de sessão gerado e persistido ao lado
  do cache (`.aura-session-secret`, 0600) quando `SESSION_SECRET` não vem
  no env, sem loop MCP contra a nuvem, sem `reusePort` (Windows).
- Login, caixa e Funcionários são as **rotas existentes** — nada muda na API.

## Fontes existentes (via env, nenhuma é obrigatória sozinha)

| Env | Fonte | Papel no modo local |
|---|---|---|
| `DATABASE_URL` | Neon PostgreSQL | Write-through durável (caixa/venda/usuários/funcionários…), merge no boot, sessões compartilhadas |
| `TURSO_DATABASE_URL` + `TURSO_AUTH_TOKEN` | Turso | Espelho/schema; sem cache/checkpoint, hidrata o cache no boot |
| `GOOGLE_DRIVE_CLIENT_ID` + `GOOGLE_DRIVE_REFRESH_TOKEN` + `GOOGLE_DRIVE_BACKUP_FOLDER_ID` (+ `GOOGLE_DRIVE_CLIENT_SECRET`) | Checkpoint SQLite canônico no Drive | Restore no boot + checkpoint de sync (scheduler + escrita durável + shutdown) |

Todas as configuradas são usadas juntas. Segredos só via env do app
empacotado — nunca no código, no log ou no `/health` (só booleanos).

## Boot (ordem da fonte)

1. **Checkpoint do Drive** alcançável → restaura e atualiza o cache.
2. **Cache operacional** (`AURA_CACHE_PATH`) → Drive fora do ar **nunca é
   fatal** havendo cache. Cache *dirty* (escrita offline ainda não
   checkpointada, meta em `aura-cache.db.meta.json`) **vence** o checkpoint,
   para o restore não apagar caixa/venda feitos offline.
3. **Merge Neon / hidratação Turso** sobre schema vazio (primeiro uso com
   fonte configurada, sem cache).
4. Sem fonte e sem cache: **erro explícito** — banco vazio silencioso é
   proibido. Primeiro uso vazio deliberado: `AURA_LOCAL_BOOTSTRAP_EMPTY=1`.

`GET /health` expõe `local: { mode, host, bootSource, degraded, sources,
cachePath, cacheDirty, cacheWrittenAt, driveCheckpointAt }`.

## Offline e sync

- Escrita com Neon inalcançável **não falha a operação**: fica no cache
  (dirty) com a fila durável pendente e sincroniza quando houver rede
  (retry de 30s; checkpoint do Drive pelo scheduler/escrita/shutdown).
- Checkpoint do Drive confirmado limpa o *dirty* do cache.
- Fencing do Neon: a revisão escritora é estável por aparelho
  (`local-<AURA_DEVICE_ID ou id persistido ao lado do cache>`); restart do
  mesmo app não cerca a si mesmo. Outro aparelho assumindo é o
  *last-writer* do fencing single-writer existente — uso simultâneo em dois
  aparelhos continua sendo um escritor por vez.
- Com Neon configurado mas inalcançável, o checkpoint do Drive é adiado
  (fencing não confirmado) em vez de sobrescrever o canônico às cegas.

## Prova

```bash
npm run build
node scripts/verify-local-mode.mjs   # ou: npm run test:local-mode
```

Sobe o `dist` três vezes sem hosting e sem fonte real: bootstrap → login/
Funcionários/caixa; Drive indisponível + cache → sobe do cache e abre o
caixa; restart → caixa íntegro.
