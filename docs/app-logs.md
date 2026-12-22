# Aura System — logs do app (correção automática)

Objetivo (Victor, 22/12/2026): erro no app instalado aparece para o Muse corrigir automaticamente.

## Como funciona
- Cliente: `client/public/aura-logs.js` captura erro JS/WebView, rejeição, console.error/warn, recurso e falha HTTP `/api/*`; fila offline até 300 eventos; sanitiza senha/token/authorization/secret/cookie/Bearer antes de gravar/enviar.
- Nativo Android: `MainActivity.java` captura crash e console do WebView, drena pela ponte `AuraNative`.
- Envio: `POST /api/app-logs` (lotes de 50) ao abrir, a cada 20s, ao voltar conexão/app e imediato em erro, com backoff. Sem backend alcançável, fica na fila e na tela de Logs do app — nada se perde.
- Servidor: `server/app.ts` valida, limita, sanitiza de novo e grava `logs/app-logs.jsonl` + evento de observabilidade.
- Leitura pelo Muse: `GET /api/app-logs?limit=&deviceId=` (admin/MCP/localhost). É daí que sai a correção.

## Regras
- Nunca enviar segredo, senha ou dado pessoal nos logs.
- Backend apontado no app precisa rodar este `server/app.ts` atualizado para os logs chegarem.
- Corrigir, gerar APK novo, ciclo instalar/abrir no tablet até parar o erro.
