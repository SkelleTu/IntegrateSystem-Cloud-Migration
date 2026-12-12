/**
 * Ponto de entrada do Terminal Deriv/Binance nativo da Aura System.
 *
 * Montagem em server/routes.ts:
 *   import { registerTerminalRoutes } from "./terminal/index.js";
 *   registerTerminalRoutes(app, isAuthenticated);
 *
 * Contrato de boot: NADA aqui pode derrubar o servidor. Se o Neon estiver
 * indisponível ou o motor de estratégia falhar ao iniciar, registramos um
 * aviso e seguimos — as rotas respondem 503 até o banco voltar, e as
 * tabelas são criadas preguiçosamente na primeira chamada que precisar.
 *
 * Nota p/ o coordenador: o mapeamento RBAC /api/terminal -> variable_income
 * é feito fora deste módulo; aqui só aplicamos isAuthenticated.
 */
import { ensureTerminalTables, terminalDbAvailable } from "./db.js";
import { createTerminalRouter } from "./routes.js";
import { startTerminalEngine } from "./engine.js";

export function registerTerminalRoutes(app: any, isAuthenticated: any): void {
  app.use("/api/terminal", createTerminalRouter(isAuthenticated));

  if (terminalDbAvailable()) {
    ensureTerminalTables().catch((err: unknown) => {
      console.warn(
        "[terminal] não foi possível criar as tabelas no boot; " +
          "elas serão criadas na primeira utilização.",
        err instanceof Error ? err.message : err,
      );
    });
  } else {
    console.warn(
      "[terminal] Neon indisponível no boot: rotas do terminal responderão 503 até o banco voltar.",
    );
  }

  try {
    startTerminalEngine();
  } catch (err) {
    console.warn(
      "[terminal] motor de estratégia não iniciou; rotas manuais seguem disponíveis.",
      err instanceof Error ? err.message : err,
    );
  }
}
