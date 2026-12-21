# Lei — hibernar é desativar de verdade (Victor, 21/12/2026)

- Hibernar a Aura = **desativar de verdade**: Cloud Run em **escala zero**
  (`min-instances=0`), **CPU só durante solicitação** (`--cpu-throttling`)
  e pausa reversível (ingress interno) enquanto o Google estiver suspenso.
- **Nunca** instância mínima quente paga. Teto de custo quase zero;
  limite de gastos reativado quando o Google voltar.
- Nada irreversível: projeto, dados (SQLite/Drive, Neon), imagens e
  segredos permanecem intactos. Muse interno é a fonte de verdade;
  segredo de corretora nunca viaja entre interno e público.
- Contingência pública enquanto o Google estiver suspenso: **Render**
  (serviços suspensos reativados), provando URL pública e dados íntegros
  em logout/login antes de declarar pronto.
- Reativar o Cloud Run (quando o Google voltar), mantendo escala zero:
  `gcloud run services update integratesystem-cloud-migration --region southamerica-east1 --ingress=all --min-instances=0 --cpu-throttling`
- Workflow executor: `.github/workflows/cloud-run-escala-zero.yml`.
