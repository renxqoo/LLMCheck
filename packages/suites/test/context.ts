import { DriverRegistry } from "@llmcheck/drivers";
import { FingerprintProfileRegistry } from "@llmcheck/fingerprint";
import {
  RunPlanInputSchema,
  WireExchangeSchema,
  type WireExchange,
} from "@llmcheck/spec";
import { STANDARD_RUBRICS, type SuiteExecutionContext } from "../src/index.ts";

export function suiteContext(): SuiteExecutionContext {
  return {
    runId: "fixture",
    caseId: "probe",
    protocol: "openai-chat",
    model: "fixture",
    driverId: "raw",
    proxyBaseUrl: "http://127.0.0.1:1",
    apiKey: "fixture",
    plan: RunPlanInputSchema.parse({
      models: ["fixture"],
      protocols: ["openai-chat"],
    }),
    rubric: STANDARD_RUBRICS["relay-production"],
    driverRegistry: new DriverRegistry(),
    fingerprintRegistry: new FingerprintProfileRegistry(),
    signal: new AbortController().signal,
    getWireExchanges: () => [],
    waitForWire: async () => {},
  };
}

export function sampleWire(): WireExchange {
  return WireExchangeSchema.parse({
    id: "wire",
    runId: "fixture",
    caseId: "probe",
    method: "POST",
    urlRedacted: "http://localhost",
    requestHeaders: {},
    requestBodyPreview: "",
    requestByteLength: 0,
    statusCode: 200,
    timings: { startedAtMs: 0, completedAtMs: 1, totalMs: 1, chunkCount: 1 },
    createdAt: new Date(0).toISOString(),
  });
}
