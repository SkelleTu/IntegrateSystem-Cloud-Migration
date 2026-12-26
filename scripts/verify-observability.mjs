import fs from "node:fs";

const required = [
  ["server/runtimeMonitor.ts", ["persistRuntimeEvent", "INSERT INTO runtime_events", "getAuraContext"]],
  ["server/runtime-observability.ts", ["aura-runtime-ledger", "nextSequence", "limit + 1"]],
  ["server/aura-request-context.ts", ["AsyncLocalStorage", "traceId", "requestId"]],
  ["server/supreme-operator.ts", ['req.path === "/api/runtime/status"', 'req.method === "GET"']],
  ["server/app.ts", ["runWithAuraContext", "await getRuntimeObservability", 'status: appReady ? "ok" : "starting"', "sentry:", 'verifyMcpAccessToken(token, "aura.read")', 'verifyMcpAccessToken(token, "aura.execute")', 'res.removeHeader("X-Trace-Id")', 'res.removeHeader("X-Request-Id")', 'res.removeHeader("X-Aurora-Operator-Mode")']],
  ["server/routes.ts", ['lastAction: req.isAuthenticated?.() ?']],
  ["server/storage.ts", ["sale-created", "sale-items-created", "sale-payments-created", "sale-financial-transaction", "sale-completed", "cash-register-opened", "cash-register-closed"]],
  ["shared/schema.ts", ['runtimeEvents = pgTable("runtime_events"']],
  ["server/db.ts", ["CREATE TABLE IF NOT EXISTS runtime_events"]],
];

for (const [file, needles] of required) {
  const text = fs.readFileSync(file, "utf8");
  for (const needle of needles) {
    if (!text.includes(needle)) {
      throw new Error(`Observability contract missing: ${file} -> ${needle}`);
    }
  }
}

const monitor = fs.readFileSync("server/runtimeMonitor.ts", "utf8");
if (!monitor.includes('queueRuntimeEventPersistence(record)')) {
  throw new Error("Runtime events are not durably persisted.");
}

const obs = fs.readFileSync("server/runtime-observability.ts", "utf8");
// Paginação durável: com cursor (sinceSequence>0) ascendente a partir dele;
// sem cursor, descendente p/ pegar os mais recentes e reverter p/ exibição.
if (!obs.includes(".orderBy(sinceSequence > 0 ? asc(runtimeEvents.id) : desc(runtimeEvents.id))") || !obs.includes(".limit(limit + 1)")) {
  throw new Error("Durable observability pagination contract is missing.");
}

console.log("AURA OBSERVABILITY CONTRACT: PASS");
