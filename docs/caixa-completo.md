# Caixa completo — árvore final integrada

Repo alvo: `SkelleTu/IntegrateSystem-Cloud-Migration` (main @ auditoria
13/12/2026). Esta pasta contém **somente** arquivos novos e arquivos
existentes modificados **completos**, nos caminhos exatos do repo — pronta
para push arquivo a arquivo. Existentes foram lidos via conector GitHub
(11 chamadas `get_file_contents`, sem clone, sem executar o repo) e conferem
com as contagens da auditoria (`routes.ts` 4.304, `storage.ts` 2.133,
`Cashier.tsx` 1.656 linhas antes dos patches).

## Arquivos (25 + este README)

Novos — backend: `server/cashier-schema.ts`, `server/cashier-sqlite.ts`,
`shared/cashier-schema.ts`, `shared/cashier-pg-schema.ts`.
Novos — frontend: `client/src/components/cashier/{CashierDialogs,
CashierOptionsMenu,PaymentComposer,PlatformStateGate,
PlatformStateProvider}.tsx`, `client/src/features/cashier/{cashier-api,
money,platform-state,types}.ts`, `client/src/hooks/use-platform-state.ts`.
Existentes modificados completos: `server/{routes,storage,db}.ts`,
`shared/{schema,pg-schema}.ts`, `client/src/App.tsx`,
`client/src/hooks/use-auth.ts`,
`client/src/pages/{Cashier,CashierClose,Financeiro,Reports}.tsx`.

## Integração front × back (divergência resolvida)

O backend entregue falava `/api/cashier/*` e o frontend
`/api/cash-register/*` + `/api/platform-state` + `/api/payments/pix/*`.
`server/cashier-sqlite.ts` ganhou o adaptador do contrato do front sobre as
mesmas tabelas/regras:

- `GET/PUT /api/platform-state` — tabela `platform_state`
  (empresa,usuário da sessão; empresa ausente = 0/null no envelope),
  `revision`/`If-Match`, 409 com envelope atual, validação version/tamanho/
  carrinho/pagamentos e rejeição de dados de cartão. Logout não apaga.
- `POST /api/cash-register/drawer/open`, `GET/POST
  /api/cash-register/drawer/movements` (sangria/suprimento com limites,
  fundo mínimo, aprovação, idempotência, lançamento financeiro
  `affects_result=0`, abertura manual auditada com sinal 0).
- `GET /api/cash-register/shift-report?kind=x` e
  `POST /api/cash-register/shift-report/z` no formato `ShiftReport` do
  front (métodos `card*` somados em `card`), Z idempotente por
  `Idempotency-Key` (`cashier_summaries.idempotency_key`), bloqueado com
  venda suspensa aberta.
- `POST/GET /api/cash-register/suspended-sales`,
  `POST .../:id/resume`, `DELETE .../:id` no formato `SuspendedSale`
  (draft íntegro, escopo usuário+empresa, idempotência).
- `POST /api/payments/pix/qr` e `GET /api/payments/pix/:txid/status` →
  **501 `PIX_PSP_NOT_CONFIGURED`** (sem PSP); o front mostra o erro e
  oferece registro manual conferido, nunca confirmação falsa.
- Venda: front manda `discount{amountCents,reason}`, `subtotalAmount`,
  `suspendedSaleId`, pagamentos com `cardKind/installments/tenderedCents/
  pixTxid/creditCustomerId`; `routes.ts` normaliza e
  `validateSaleAgainstConfig` valida desconto/CPF/métodos/taxas/estoque e
  devolve pagamentos normalizados (taxa, líquido, troco) p/ gravar.
  Colunas novas também `payments.card_kind/pix_txid/credit_customer_id`.
- Permissões: `/api/cashier` e `/api/payments/pix` → módulo `cashier`;
  `/api/financial` → `finance`; `/api/platform-state` sem módulo (auth na
  rota); `DELETE suspended-sales` conta como `edit`, não `delete`.
- Limite de desconto alinhado: front default 5% = `operatorMaxBps` 500 do
  backend. Salvar configurações como admin sincroniza desconto/motivo/
  periféricos p/ `PUT /api/cashier/settings` da empresa.

## Patches aplicados

Backend (`backend/patches/PATCHES.md` 1–6): registro das rotas + módulo;
`POST /api/sales` com desconto e validação de config; esperado do
fechamento legado e da revisão incluindo movimentações + `expectedAmount`
gravado; venda sem estoque configurável nos 3 pontos; cancelamento legado
subtraindo estorno parcial já feito; financeiro da venda/cancelamento com
`enterpriseId/cashRegisterId/sourceType/sourceId/method/affectsResult`;
colunas novas em `shared/schema.ts` e `shared/pg-schema.ts`; auditoria PG
das tabelas novas em `server/db.ts` (dois pontos); Financeiro filtrando
`affectsResult=1` no resultado. Abertura de caixa e lançamento manual
carimbam `enterpriseId` da sessão (nunca do body). Venda concluída de
suspensa marca `suspended_sales` como `completed`. Simulação
(`status=simulation`) não baixa estoque, não lança financeiro nem crédito
interno.

Frontend (`frontend/INTEGRATION-PATCH.md` 1–4): `PlatformStateProvider` no
`App.tsx`; flush antes do logout + `queryClient.clear()`; PDV com
carrinho/desconto/pagamentos/cliente/busca/comanda no estado do servidor,
menu Opções do Caixa, diálogos (gaveta/desconto/suspender/retomar/X/Z/
configurações), `PaymentComposer` (dividido, troco, Pix, parcelas; crédito
interno continua no modal existente), `viewMode` persistido, badge
"Salvo"; filtros de Financeiro/Relatórios persistidos por tela. Troca de
usuário no mesmo aparelho zera e re-hidrata o estado (não herda o anterior).
Retomar suspensa com carrinho aberto é bloqueado na UI antes de consumir a
suspensa no servidor. `isAdmin` do PDV deixou de ser sempre `true`.

## Correções P0 (dados zerados)

1. **Filtro `businessType` removido** — Financeiro não manda mais
   `businessType="outro"` (select e campo do formulário removidos),
   `GET /api/transactions` ignora o parâmetro e `storage.getTransactions`
   não filtra mais por ele. Período padrão Financeiro/Relatórios: últimos
   30 dias, com preset "Hoje".
2. **Fim dos relatórios** — histórico de caixas pede
   `end=YYYY-MM-DDT23:59:59.999-03:00` (antes meia-noite UTC excluía os
   caixas de hoje); rota valida datas e pagina (`limit` padrão 50, máx.
   200, `offset`).
3. **`createProduct` grava onde lê** — ramo Neon espelha no SQLite com o
   mesmo id e compensa (delete no Neon) se o espelho falhar.
4. **Erro visível, nunca zero** — COGS/auditoria sem Neon → `503
   NEON_UNAVAILABLE`; Financeiro/Relatórios/CashierClose/PDV tratam
   `!res.ok` com mensagem (403 = sem permissão) e banner; `listMovements`/
   `listSuspended` não engolem mais erro como `[]`; catálogo parcial do
   PDV avisa quais fontes falharam; fechamento usa o resumo único do
   servidor (Leitura X) em vez de baixar o histórico inteiro.

## Verificação feita (sem executar o repo)

Parse TS/TSX de todos os 25 arquivos OK (transpile com diagnósticos).
DDL SQLite novo executado em SQLite descartável, duas vezes (idempotente),
com `platform_state`, índices de idempotência e delta de gaveta conferidos
(abertura manual sinal 0; sangria −2000 + suprimento +1000 = −1000).
Endpoints chamados pelo front conferidos um a um contra as rotas do
backend. **Não** foi rodado `tsc`/build do repo (sem clone, por instrução)
— rodar o check/build no push; imports de `@/components/ui/*` assumem os
componentes já existentes no repo (button, dialog, dropdown-menu, input,
label, switch).

## Lacunas que ficam

- Pix QR dinâmico sem PSP: 501 + registro manual; confirmação automática
  exige integrar o PSP da empresa.
- Abertura física da gaveta: backend registra e devolve `drawerKick`, mas
  quem aciona ESC/POS/AuraPrinter é o cliente — não ligado nesta árvore.
- `platform_state` tem DDL PG, mas sem sincronização SQLite→PG (SQLite é a
  autoridade; vale o checkpoint existente).
- Escopo por empresa (P1) parcial: tabelas novas e carimbos em
  caixa/venda/transação prontos, mas leituras legadas
  (vendas/transações/histórico/produtos) ainda são globais — em operação
  multi-empresa, filtrar por `enterprise_id` é o próximo passo. Backfills
  de dados antigos (produtos só no Neon, `business_type` legado) não foram
  executados; usar as consultas de verificação do `checklist.md` §7.
- COGS continua lendo Neon (agora com 503 visível); recalcular do SQLite
  fica para depois. Histórico de caixas ainda enriquece vendas/itens/
  pagamentos por caixa (N+1), agora limitado a 50 por página.
- Fiscal inalterado além do já existente: emissão continua admin/owner,
  sem cancelamento SEFAZ/contingência/fila de retransmissão.
- UI de terminais e da config completa da empresa é só via API
  (`/api/cashier/terminals`, `/api/cashier/settings`); o diálogo do PDV
  cobre as preferências do operador + sincronização parcial do admin.
- Z pelo adaptador confere só dinheiro (`countedBreakdown.cash`);
  conferência por método completa está em
  `POST /api/cashier/registers/:id/close`.
