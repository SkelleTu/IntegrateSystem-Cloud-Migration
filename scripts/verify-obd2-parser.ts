// Verificação do parser ELM327 do Duzzy Mobility (mock, sem hardware).
// Rodar: npm run test:obd2-parser
import assert from "node:assert/strict";
import {
  decodePidResponse, parseAtrv, parseDtcs, elmLines, hexBytes,
} from "../client/src/lib/obd2-ble.ts";

// RPM 010C: (0x1A*256 + 0xF8)/4 = 1726
assert.deepEqual(decodePidResponse("010C", "41 0C 1A F8\r>"), { rpm: 1726 });
assert.deepEqual(decodePidResponse("010C", "410C1AF8>"), { rpm: 1726 });
assert.deepEqual(decodePidResponse("010C", "SEARCHING...\r41 0C 1A F8\r>"), { rpm: 1726 });
// Cabeçalho CAN prefixado (ATH1): procura o par 41 0C no meio.
assert.deepEqual(decodePidResponse("010C", "7E8 04 41 0C 1A F8\r>"), { rpm: 1726 });
// Velocidade 010D, temperatura 0105 (-40), combustível 012F, tensão 0142.
assert.deepEqual(decodePidResponse("010D", "41 0D 3C>"), { speedKmh: 60 });
assert.deepEqual(decodePidResponse("0105", "41 05 7B>"), { coolantC: 83 });
assert.deepEqual(decodePidResponse("012F", "41 2F 80>"), { fuelPct: 50 });
assert.deepEqual(decodePidResponse("0142", "41 42 37 2A>"), { voltageV: 14.122 });
// NO DATA / erro / PID errado: nunca inventa valor.
assert.deepEqual(decodePidResponse("012F", "NO DATA\r>"), {});
assert.deepEqual(decodePidResponse("010C", "CAN ERROR\r>"), {});
assert.deepEqual(decodePidResponse("010D", "41 0C 1A F8>"), {});
assert.deepEqual(decodePidResponse("0199", "41 99 00>"), {});

// ATRV
assert.equal(parseAtrv("12.6V\r>"), 12.6);
assert.equal(parseAtrv("14.1V>"), 14.1);
assert.equal(parseAtrv("NO DATA>"), null);

// DTCs modo 03
assert.deepEqual(parseDtcs("43 01 33 00 00\r>"), ["P0133"]);
assert.deepEqual(parseDtcs("43 03 01 04 20>"), ["P0301", "P0420"]);
assert.deepEqual(parseDtcs("4301330000>"), ["P0133"]);
assert.deepEqual(parseDtcs("43 00 00>"), []);
assert.deepEqual(parseDtcs("NO DATA>"), []);
// Sistema C/B/U pelos bits altos do primeiro byte.
assert.deepEqual(parseDtcs("43 41 23>"), ["C0123"]);
assert.deepEqual(parseDtcs("43 C1 00>"), ["U0100"]);

// Utilitários
assert.deepEqual(elmLines("SEARCHING...\r41 0D 3C\r>"), ["41 0D 3C"]);
assert.deepEqual(hexBytes("41 0D 3C"), [0x41, 0x0d, 0x3c]);
assert.deepEqual(hexBytes("NO DATA"), []);

console.log("verify-obd2-parser: OK (PIDs 010C/010D/0105/012F/0142, ATRV, DTC modo 03, NO DATA)");
