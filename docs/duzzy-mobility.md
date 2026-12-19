# Duzzy Mobility (Aura System)

Módulo pessoal do dono (owner) para o trabalho de motorista de aplicativo:
corridas particulares (entrada) e combustível/manutenção (saída)
contabilizados por **dia, semana (segunda a domingo) e mês**, no fuso
`America/Sao_Paulo`, em centavos inteiros, com agregação no servidor.
Dentro dele, o **sistema elétrico do carro** (painel de instrumentos, 15
luzes, elétrico item a item e leitura OBD2 BLE).

- Tela: `/duzzy-mobility` · elétrico: `/duzzy-mobility/eletrico`
- API: `/api/mobility/*` (módulo RBAC `mobility`, **owner-only**: admin,
  trader e subordinada recebem 403)
- Código: `server/mobility.ts`, `shared/mobility-core.ts`,
  `client/src/pages/DuzzyMobility.tsx`, `client/src/lib/obd2-ble.ts`
- Durabilidade: tabelas `mobility_entries`, `mobility_vehicles` e
  `mobility_vehicle_snapshots` no write-through Neon (`server/durability.ts`),
  schema criado no boot antes do merge durável (`server/app.ts`), IDs de
  sequência Neon. Resposta de mutação só depois do flush; falha = 503.

## Como os lançamentos entram

1. **Chat com a Muse (IA)** — caminho principal. A Muse lança via MCP
   (`aura.execute` → `POST /api/mobility/entries`) com `source: "chat"` e
   `idempotencyKey` estável por corrida/abastecimento (repetir não duplica).
   Token MCP é escopado e o usuário do token precisa ser o owner; **nunca**
   há token no front (o front usa a sessão).
2. **Manual** — formulário rápido na tela (`source: "manual"`).
3. **Google Agenda** — a corrida agendada continua no Google Agenda (fonte do
   compromisso). O valor confirmado com o dono é lançado aqui com
   `source: "agenda"` e `externalRef` = id do evento, via chat/import
   idempotente. **Não há sincronização automática com o Google** neste módulo
   (sem credencial configurada): nenhum valor é inventado ou puxado sozinho.
4. **Import** — `source: "import"`, sempre com `idempotencyKey`.

Regra de preço do dono: bairro a bairro **R$ 15**, com exceções por cliente —
por isso o valor de cada corrida agendada é sempre confirmado com ele antes
de lançar.

Exemplo (chat/MCP):

```json
POST /api/mobility/entries
{
  "kind": "income", "category": "corrida", "amountCents": 1500,
  "clientName": "Mona Lisa", "origin": "Belvedere", "destination": "Dom Pedro",
  "source": "agenda", "externalRef": "<id do evento>",
  "idempotencyKey": "agenda-<id do evento>"
}
```

`amount` em reais (`15`, `"15,50"`) também é aceito e convertido p/ centavos.
Excluir = cancelar (soft): sai das contas, histórico permanece.

## Sistema elétrico / OBD2

- Simulação rotulada (gauges RPM/velocidade/combustível, bateria/alternador/
  temperatura/motor, 15 luzes com orientação, 10 itens elétricos
  OK/Atenção/Falha) reaproveitando a página do carro.
- Leitura real: **Vgate iCar Pro BLE** (ainda a comprar — R$ 102,60 na Shopee,
  entrega prevista 27/12–11/01) via Web Bluetooth (`navigator.bluetooth`),
  parser ELM327 em `client/src/lib/obd2-ble.ts`: PIDs `010C` (RPM), `010D`
  (velocidade), `0105` (temperatura), `012F` (combustível), `0142`/ATRV
  (tensão) e DTCs do motor (modo `03`).
- Limites honestos: Web Bluetooth só no Chrome/Edge (Android/desktop);
  **iOS/Safari não expõe**; adaptador Bluetooth clássico (SPP) não aparece —
  precisa ser BLE. Luzes de ABS/airbag/TPMS/direção são rede proprietária do
  fabricante e **não** são prometidas pelo OBD2 padrão. USB do cinzeiro é só
  carregador (5 V), não lê o carro.
- Leitura ao vivo fica no aparelho; **snapshot só é salvo manualmente**
  (`POST /api/mobility/vehicle-snapshots`, origem `obd2`/`manual`/`simulation`).

## Testes

```bash
npm run test:mobility     # agregação/bordas SP/semana seg–dom/centavos/owner-only
npm run test:obd2-parser  # parser ELM327 com mock (sem hardware)
npm run check             # tsc
```
