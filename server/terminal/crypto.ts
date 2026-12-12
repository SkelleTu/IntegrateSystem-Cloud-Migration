/**
 * Criptografia de credenciais do terminal (PAT Deriv, API key/secret Binance).
 *
 * AES-256-GCM com IV aleatório de 12 bytes por registro e tag de autenticação
 * de 16 bytes. Formato persistido: `v1:<iv b64>:<tag b64>:<cipher b64>`.
 * O prefixo de versão permite rotacionar o esquema no futuro sem ambiguidade.
 *
 * Chave mestra: variável de ambiente TERMINAL_MASTER_KEY, aceita como
 * base64 de 32 bytes ou hex de 64 caracteres. Sem chave válida o módulo
 * falha de forma explícita — nunca gravamos credencial em texto puro e
 * nunca usamos chave derivada de algo previsível.
 *
 * Regra dura: nenhum valor de segredo (chave, plaintext, ciphertext) é
 * logado aqui ou nas mensagens de erro.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { ensureTerminalEnv } from "./env";

const VERSION = "v1";
const IV_BYTES = 12;
const KEY_BYTES = 32;

function loadMasterKey(): Buffer {
  ensureTerminalEnv();
  const raw = process.env.TERMINAL_MASTER_KEY?.trim();
  if (!raw) {
    throw new Error(
      "TERMINAL_MASTER_KEY não configurada: defina uma chave de 32 bytes " +
        "(base64 ou hex de 64 caracteres) para guardar credenciais do terminal.",
    );
  }
  // Hex de 64 chars tem prioridade: um hex válido também é base64 válido,
  // então testamos o formato mais específico primeiro.
  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    return Buffer.from(raw, "hex");
  }
  let decoded: Buffer;
  try {
    decoded = Buffer.from(raw, "base64");
  } catch {
    decoded = Buffer.alloc(0);
  }
  if (decoded.length === KEY_BYTES) {
    return decoded;
  }
  throw new Error(
    "TERMINAL_MASTER_KEY inválida: esperado base64 de 32 bytes ou hex de 64 caracteres.",
  );
}

/** True se a chave mestra está presente e no formato esperado. Não loga nada. */
export function isMasterKeyConfigured(): boolean {
  try {
    loadMasterKey();
    return true;
  } catch {
    return false;
  }
}

/** Criptografa um segredo (string) e devolve `v1:iv:tag:cipher` em base64. */
export function encryptSecret(plain: string): string {
  const key = loadMasterKey();
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(plain, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return [
    VERSION,
    iv.toString("base64"),
    tag.toString("base64"),
    ciphertext.toString("base64"),
  ].join(":");
}

/**
 * Descriptografa um payload gerado por encryptSecret.
 * Lança erro claro (sem vazar conteúdo) se o formato for desconhecido,
 * a chave estiver errada ou o registro tiver sido adulterado (GCM detecta).
 */
export function decryptSecret(payload: string): string {
  const parts = typeof payload === "string" ? payload.split(":") : [];
  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw new Error("Credencial armazenada em formato desconhecido.");
  }
  const key = loadMasterKey();
  const iv = Buffer.from(parts[1], "base64");
  const tag = Buffer.from(parts[2], "base64");
  const ciphertext = Buffer.from(parts[3], "base64");
  if (iv.length !== IV_BYTES || tag.length === 0) {
    throw new Error("Credencial armazenada corrompida.");
  }
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    // Não propagamos o erro interno: ele não ajuda o usuário e qualquer
    // detalhe a mais aqui só aumenta a superfície de vazamento.
    throw new Error(
      "Não foi possível descriptografar a credencial (chave mestra incorreta ou registro adulterado).",
    );
  }
}
