// client/src/lib/obd2-ble.ts — parser ELM327 + cliente Web Bluetooth (BLE)
// do Duzzy Mobility / sistema elétrico do carro (19/12/2026).
//
// O parser é puro e testável (scripts/verify-obd2-parser.ts, mock sem
// hardware). O cliente BLE só roda no aparelho do Victor, com o adaptador
// OBD2 Bluetooth (Vgate iCar Pro BLE — ainda a comprar) encaixado no carro:
// a leitura ao vivo fica no aparelho; snapshot só é salvo manualmente.
//
// Limites honestos:
// - Web Bluetooth existe no Chrome/Edge (Android/desktop). iOS/Safari NÃO
//   expõe navigator.bluetooth — lá este caminho não funciona.
// - Adaptador Bluetooth clássico (SPP, ex.: ELM327 "Bluetooth 2.0" comum)
//   NÃO aparece no Web Bluetooth; precisa ser BLE (Bluetooth 4.0+).
// - OBD2 padrão entrega motor (RPM, velocidade, temp., tensão, combustível
//   em muitos carros) e DTCs do motor (modo 03). Luzes de ABS/airbag/TPMS/
//   direção são CAN proprietário do fabricante: NÃO prometemos lê-las.

export interface ObdReading {
  rpm?: number;
  speedKmh?: number;
  coolantC?: number;
  fuelPct?: number;
  voltageV?: number;
}

/** Remove eco/prompt/ruído e devolve as linhas úteis da resposta ELM327. */
export function elmLines(raw: string): string[] {
  return String(raw ?? "")
    .replace(/\r/g, "\n")
    .split("\n")
    .map((l) => l.replace(/>/g, "").trim())
    .filter((l) =>
      l.length > 0 &&
      !/^SEARCHING/i.test(l) &&
      !/^BUS INIT/i.test(l) &&
      !/^STOPPED$/i.test(l));
}

/** Bytes hex de uma linha ("41 0C 1A F8" ou "410C1AF8"); [] se não for hex. */
export function hexBytes(line: string): number[] {
  // Cabeçalho CAN de 11 bits (ATH1: "7E8 04 41 0C ...") tem 3 dígitos hex:
  // descarta o token do cabeçalho, o resto é byte a byte.
  const tokens = String(line ?? "").trim().split(/[\s:]+/).filter(Boolean);
  if (tokens.length > 1 && tokens[0].length === 3 && /^[0-9A-Fa-f]+$/.test(tokens[0]))
    tokens.shift();
  const compact = tokens.join("").toUpperCase();
  if (!compact || compact.length % 2 !== 0 || !/^[0-9A-F]+$/.test(compact)) return [];
  const out: number[] = [];
  for (let i = 0; i < compact.length; i += 2) out.push(parseInt(compact.slice(i, i + 2), 16));
  return out;
}

const PID_DECODERS: Record<string, (a: number, b: number) => Partial<ObdReading>> = {
  "010C": (a, b) => ({ rpm: ((a * 256) + b) / 4 }),
  "010D": (a) => ({ speedKmh: a }),
  "0105": (a) => ({ coolantC: a - 40 }),
  "012F": (a) => ({ fuelPct: Math.round((a * 100) / 255) }),
  "0142": (a, b) => ({ voltageV: ((a * 256) + b) / 1000 }),
};

/**
 * Decodifica a resposta de um PID modo 01 ("41 0C 1A F8" → rpm).
 * Aceita resposta crua completa do ELM327 (com SEARCHING... e prompt >).
 * Retorna {} p/ NO DATA / erro / PID desconhecido — nunca inventa valor.
 */
export function decodePidResponse(pid: string, raw: string): Partial<ObdReading> {
  const wanted = String(pid).toUpperCase().replace(/\s/g, "");
  const decoder = PID_DECODERS[wanted];
  if (!decoder) return {};
  const modeByte = 0x40 + parseInt(wanted.slice(0, 2), 16);
  const pidByte = parseInt(wanted.slice(2, 4), 16);
  for (const line of elmLines(raw)) {
    if (/NO DATA|ERROR|UNABLE|CAN ERROR/i.test(line)) continue;
    const bytes = hexBytes(line);
    // Alguns adaptadores prefixam cabeçalho CAN (ex.: 7E8 04 41 0C ...):
    // procura o par (modeByte, pidByte) em qualquer posição.
    for (let i = 0; i + 2 < bytes.length + 1 && i + 1 < bytes.length; i++) {
      if (bytes[i] === modeByte && bytes[i + 1] === pidByte) {
        const a = bytes[i + 2] ?? 0;
        const b = bytes[i + 3] ?? 0;
        return decoder(a, b);
      }
    }
  }
  return {};
}

/** ATRV → tensão da bateria ("12.6V" / "12.6" → 12.6). null se ilegível. */
export function parseAtrv(raw: string): number | null {
  for (const line of elmLines(raw)) {
    const m = line.match(/(\d{1,2}(?:\.\d+)?)\s*V?$/i);
    if (m) {
      const v = Number(m[1]);
      if (v > 0 && v < 40) return v;
    }
  }
  return null;
}

/**
 * DTCs do modo 03 ("43 01 33 00 00" → ["P0133"]).
 * Par 00 00 = vazio. Primeiro byte: bits 7-6 sistema (P/C/B/U),
 * bits 5-4 primeiro dígito; resto é hex direto.
 */
export function parseDtcs(raw: string): string[] {
  const systems = ["P", "C", "B", "U"];
  const out: string[] = [];
  for (const line of elmLines(raw)) {
    if (/NO DATA|ERROR/i.test(line)) continue;
    const bytes = hexBytes(line);
    const start = bytes.indexOf(0x43);
    if (start < 0) continue;
    for (let i = start + 1; i + 1 < bytes.length; i += 2) {
      const a = bytes[i], b = bytes[i + 1];
      if (a === 0 && b === 0) continue;
      const code = systems[(a >> 6) & 0x3] +
        String((a >> 4) & 0x3) +
        (a & 0x0f).toString(16).toUpperCase() +
        b.toString(16).toUpperCase().padStart(2, "0");
      if (!out.includes(code)) out.push(code);
    }
  }
  return out;
}

export const OBD_PIDS = ["010C", "010D", "0105", "012F", "0142"] as const;

// ── Cliente BLE (só no aparelho; sem hardware aqui) ─────────────────────────
// Serviços BLE comuns de ELM327 BLE: FFF0 (Vgate iCar Pro BLE e clones),
// 18F0 e Nordic UART. A escrita/notificação é descoberta no serviço.
const BLE_SERVICES = [
  0xfff0, 0x18f0,
  "6e400001-b5a3-f393-e0a9-e50e24dcca9e",
] as const;

export function webBluetoothAvailable(): boolean {
  return typeof navigator !== "undefined" && "bluetooth" in navigator;
}

export class Obd2BleClient {
  private device: any = null;
  private writeChar: any = null;
  private notifyChar: any = null;
  private buffer = "";
  private waiter: ((raw: string) => void) | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  deviceName: string | null = null;

  get connected(): boolean {
    return Boolean(this.device?.gatt?.connected && this.writeChar);
  }

  /** Abre o seletor do navegador. Precisa de gesto do usuário (clique). */
  async connect(): Promise<string> {
    if (!webBluetoothAvailable())
      throw new Error("Este navegador não tem Web Bluetooth (iOS/Safari não expõe). Use Chrome no Android ou no computador.");
    const bluetooth = (navigator as any).bluetooth;
    this.device = await bluetooth.requestDevice({
      filters: [
        { namePrefix: "iCar" }, { namePrefix: "Vgate" },
        { namePrefix: "OBD" }, { namePrefix: "ELM" },
        { services: [0xfff0] },
      ],
      optionalServices: [...BLE_SERVICES],
    });
    this.deviceName = this.device?.name || "Adaptador OBD2 BLE";
    const server = await this.device.gatt.connect();
    let found = false;
    for (const serviceId of BLE_SERVICES) {
      try {
        const service = await server.getPrimaryService(serviceId as any);
        const chars = await service.getCharacteristics();
        for (const c of chars) {
          if (!this.writeChar && (c.properties.write || c.properties.writeWithoutResponse))
            this.writeChar = c;
          if (!this.notifyChar && (c.properties.notify || c.properties.indicate))
            this.notifyChar = c;
        }
        if (this.writeChar && this.notifyChar) { found = true; break; }
      } catch { /* tenta o próximo serviço conhecido */ }
    }
    if (!found || !this.writeChar || !this.notifyChar) {
      this.disconnect();
      throw new Error("Adaptador encontrado, mas sem serviço ELM327 BLE reconhecido (FFF0/18F0/UART). Adaptador SPP/clássico não funciona no navegador.");
    }
    await this.notifyChar.startNotifications();
    this.notifyChar.addEventListener("characteristicvaluechanged", (ev: any) => {
      const value = ev.target.value as DataView;
      this.buffer += new TextDecoder().decode(value);
      if (this.buffer.includes(">") && this.waiter) {
        const raw = this.buffer;
        this.buffer = "";
        const resolve = this.waiter;
        this.waiter = null;
        resolve(raw);
      }
    });
    // Inicialização ELM327 padrão (sem eco, sem espaços, protocolo automático).
    for (const cmd of ["ATZ", "ATE0", "ATL0", "ATS0", "ATH0", "ATSP0"]) {
      await this.command(cmd, 4000).catch(() => "");
    }
    return this.deviceName ?? "Adaptador OBD2 BLE";
  }

  disconnect() {
    try { this.device?.gatt?.disconnect(); } catch { /* já desconectado */ }
    this.writeChar = null;
    this.notifyChar = null;
    this.buffer = "";
    this.waiter = null;
  }

  /** Um comando por vez (fila), espera o prompt ">" do ELM327. */
  command(cmd: string, timeoutMs = 3000): Promise<string> {
    const run = async (): Promise<string> => {
      if (!this.connected) throw new Error("Adaptador OBD2 não conectado.");
      this.buffer = "";
      const answer = new Promise<string>((resolve) => {
        this.waiter = resolve;
        setTimeout(() => {
          if (this.waiter === resolve) {
            this.waiter = null;
            resolve(this.buffer);
            this.buffer = "";
          }
        }, timeoutMs);
      });
      const payload = new TextEncoder().encode(cmd.trim().toUpperCase() + "\r");
      if (this.writeChar.properties.writeWithoutResponse && !this.writeChar.properties.write)
        await this.writeChar.writeValueWithoutResponse(payload);
      else
        await this.writeChar.writeValue(payload);
      return answer;
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** Leitura completa: PIDs padrão + ATRV (fallback de tensão) + DTCs. */
  async readAll(): Promise<ObdReading & { dtcs: string[] }> {
    const reading: ObdReading = {};
    for (const pid of OBD_PIDS) {
      const raw = await this.command(pid).catch(() => "");
      Object.assign(reading, decodePidResponse(pid, raw));
    }
    if (reading.voltageV === undefined) {
      const v = parseAtrv(await this.command("ATRV").catch(() => ""));
      if (v !== null) reading.voltageV = v;
    }
    const dtcs = parseDtcs(await this.command("03", 5000).catch(() => ""));
    return { ...reading, dtcs };
  }
}
