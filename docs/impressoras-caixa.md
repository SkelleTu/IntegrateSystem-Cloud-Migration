# Aura System — sistemática de impressoras e caixa

## Papéis e saídas
| Papel | Uso | Transporte |
|---|---|---|
| Térmica 58 mm (32 col) | DANFE NFC-e, abertura/fechamento, X/Z, sangria/suprimento, troca de turno | AuraPrinter RAW, WebUSB, WebBluetooth, rede TCP 9100 via AuraPrinter, navegador |
| Térmica 80 mm (48 col) | Idem, relatórios completos | Idem |
| A4/A5/Letter | DANFE NF-e, relatórios, abertura/fechamento/troca de turno | Navegador/PDF, AuraPrinter (impressora Windows jato/laser) |
| Etiqueta 40×40, 50×30, 60×40, 80×40, 100×50 mm | Produto/balança | AuraPrinter com tamanho configurado, navegador |

USB/Bluetooth físicos aparecem como impressora instalada no Windows e são
acionados pelo AuraPrinter (spooler RAW p/ ESC/POS). Rede térmica direta:
AuraPrinter envia TCP porta 9100. Gaveta: pulso ESC/POS pela impressora.

## Contagem de gaveta
Abertura e fechamento contam partições por denominação: notas
R$ 200/100/50/20/10/5/2 e moedas R$ 1/0,50/0,25/0,10/0,05/0,01.
O servidor valida a soma contra o valor de abertura/contado, persiste o
detalhe e imprime notas e moedas separadas, total, esperado, contado,
diferença, operador que abriu e operador que fechou, datas/horas e turno.
Troca de turno = fechamento Z do operador que sai + abertura do próximo,
cada um com sua contagem impressa e assinável.

## Fila AuraPrinter
`POST /api/print/jobs` (autenticado) → WebSocket `/ws/labels` autenticado por
token de dispositivo → `PRINT_JOB` → AuraPrinter responde
`PRINT_ACK`/`PRINT_ERROR` com `jobId`; a API só confirma com ACK.
`GET /api/print/status` mostra conexão e impressoras reportadas no hello.
Etiquetas antigas (`/api/labels/print`) seguem compatíveis.

## Limites honestos
Sem impressora física no ambiente de prova: ESC/POS/PDF/HTML e fila são
provados por simulação e testes; impressão física, gaveta real e NFC-e real
exigem hardware/certificado da empresa.
