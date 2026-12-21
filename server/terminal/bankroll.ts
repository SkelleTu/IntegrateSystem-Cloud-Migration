/**
 * Fonte ÚNICA da banca atual do usuário (correção 13/12/2026).
 *
 * Settings/metas (routes) e estado de risco do motor (engine) precisam
 * enxergar exatamente a mesma banca. Antes, routes lia o saldo da conta
 * Deriv selecionada via REST (derivListAccounts) e o engine lia via WS
 * autenticado (derivBalance/OTP): quando o WS falhava, a tela mostrava
 * capital/metas corretos mas RISCO E SESSÃO ficava "aguardando banca".
 * Agora os dois usam currentBankroll() daqui: saldo ao vivo da conta
 * Deriv selecionada (REST, payload atualizado) ou USDT livre da Binance,
 * isolado por user_id. Sem corretora/saldo => null (aguardando banca,
 * nada inventado).
 */
import { getCredential, saveCredential } from "./db.js";
import { derivAuthOf, derivListAccounts } from "./deriv.js";
import { binanceAccount } from "./binance.js";
import { selectDerivBankroll, type BankrollInfo } from "./autoConfig.js";
import type {
  BinanceCredentialPayload,
  DerivCredentialPayload,
} from "./types.js";

export type { BankrollInfo };

async function derivBankroll(
  userId: number,
): Promise<{ connected: boolean; info: BankrollInfo | null }> {
  const deriv = await getCredential<DerivCredentialPayload>(userId, "deriv");
  if (!deriv) return { connected: false, info: null };
  const auth = derivAuthOf(deriv.payload);
  if (auth.needsReconnect) {
    // Login OAuth vencido: banca desconhecida (aguardando banca) e o
    // /status mostra needsReconnect — nunca dimensionar por saldo velho.
    return { connected: true, info: null };
  }
  try {
    const accounts = await derivListAccounts(auth.token, auth.appId);
    const info = selectDerivBankroll(accounts, deriv.selectedAccountId);
    const selected =
      accounts.find((a) => a.id === deriv.selectedAccountId) ?? accounts[0];
    if (selected) {
      await saveCredential(
        userId,
        "deriv",
        { ...deriv.payload, accounts },
        selected.id,
      );
    }
    // Conta selecionada zerada = aguardando banca (null), sem cair para
    // outra conta/corretora: a banca é a da conta selecionada.
    return { connected: true, info };
  } catch {
    // Cai para o saldo guardado na conexão, sem inventar.
    return {
      connected: true,
      info: selectDerivBankroll(
        deriv.payload.accounts ?? [],
        deriv.selectedAccountId,
      ),
    };
  }
}

async function binanceBankroll(userId: number): Promise<BankrollInfo | null> {
  const binance = await getCredential<BinanceCredentialPayload>(userId, "binance");
  if (!binance) return null;
  try {
    const account = await binanceAccount(
      binance.payload.apiKey,
      binance.payload.apiSecret,
      binance.payload.testnet,
    );
    const usdt = account.balances.find((b) => b.asset === "USDT");
    if (usdt && usdt.free > 0) {
      return { balance: usdt.free, broker: "binance", accountId: "spot", currency: "USDT" };
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Banca atual do usuário. `prefer` segue a corretora de execução do ativo
 * (SOL só Binance); no estado de risco/settings a ordem padrão é Deriv.
 */
export async function currentBankroll(
  userId: number,
  prefer: "deriv" | "binance" = "deriv",
): Promise<BankrollInfo | null> {
  if (prefer === "binance") {
    // SOL só executa na Binance: banca dela primeiro, Deriv como reserva.
    return (await binanceBankroll(userId)) ?? (await derivBankroll(userId)).info;
  }
  const deriv = await derivBankroll(userId);
  if (deriv.connected) return deriv.info;
  return binanceBankroll(userId);
}

// Cache curto p/ o estado de risco (poll de 15s na tela) não martelar a
// corretora. Banca positiva vale 60s; "aguardando banca" (null) vale só
// 5s e é invalidado ao conectar/trocar conta/desconectar, para nunca
// prender a tela em aguardando banca com corretora conectada e saldo.
const bankrollCache = new Map<string, { at: number; info: BankrollInfo | null }>();

export async function cachedCurrentBankroll(
  userId: number,
): Promise<BankrollInfo | null> {
  const key = String(userId);
  const hit = bankrollCache.get(key);
  const ttl = hit?.info ? 60_000 : 5_000;
  if (hit && Date.now() - hit.at < ttl) return hit.info;
  const info = await currentBankroll(userId);
  bankrollCache.set(key, { at: Date.now(), info });
  return info;
}

export function invalidateBankroll(userId: number): void {
  bankrollCache.delete(String(userId));
}
