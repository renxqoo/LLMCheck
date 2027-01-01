import { expect, spyOn, test } from "bun:test";
import { suiteContext } from "./context.ts";
import * as protocols from "@llmcheck/protocols";
import { forAllAsync } from "@llmcheck/spec/testing";
import {
  buildNegativeSuiteCases,
  buildSdkDeepCompatCase,
  sendRaw,
} from "../src/index.ts";
import { buildBasicConnectivityCase } from "../src/protocol/connectivity.ts";
import {
  buildStreamAbortCase,
  buildStreamingCase,
} from "../src/protocol/streaming.ts";

const target = {
  protocol: "openai-chat",
  model: "fixture",
  driver: "openai-sdk",
} as const;
const ctx = suiteContext();
const rejection = protocols.buildErrorResponse({
  protocol: target.protocol,
  statusCode: 400,
  errorBody: {},
  rawBodyText: "{}",
  headers: {},
  timings: { totalMs: 1 },
});

// 8cac8b4: capture at the suite's outgoing boundaries without wall-clock races.
test("basic and every SDK deep probe inherit the case timeout", async () => {
  using execute = spyOn(
    ctx.driverRegistry.get(target.driver),
    "executePrompt",
  ).mockResolvedValue(rejection);
  await forAllAsync(
    { name: "driver timeouts", seed: 0x8cac8b4, trials: 24 },
    async (rng) => {
      const timeoutMs = rng.int(1, 180_000);
      const context = { ...ctx, driverId: target.driver, timeoutMs };
      await buildBasicConnectivityCase(target).run(context);
      await buildSdkDeepCompatCase(target).run(context);
      expect(execute.mock.calls.map(([, req]) => req)).toMatchObject([
        { stream: false, timeoutMs },
        { stream: true, timeoutMs },
        { stream: true, tools: expect.any(Array), timeoutMs },
        { stream: false, responseJsonSchema: expect.any(Object), timeoutMs },
      ]);
      execute.mockClear();
    },
  );
});

test("stream, abort and negative probes propagate the case timeout through raw transport", async () => {
  using raw = spyOn(protocols, "executeRawProtocolRequest").mockResolvedValue(
    rejection,
  );
  using malformed = spyOn(
    protocols,
    "executeRawProtocolPayload",
  ).mockResolvedValue(rejection);
  using abort = spyOn(
    protocols,
    "executeAbortableStreamProbe",
  ).mockResolvedValue({
    statusCode: 200,
    chunksReceived: 1,
    abortedCleanly: true,
    elapsedMs: 1,
  });
  const boundary = buildNegativeSuiteCases(target).find((c) =>
    c.caseId.endsWith(".boundary_and_recovery"),
  )!;
  await forAllAsync(
    { name: "raw probe timeouts", seed: 0x8cac8b5, trials: 24 },
    async (rng) => {
      const timeoutMs = rng.int(1, 180_000);
      const context = { ...ctx, timeoutMs };
      await buildStreamingCase(target).run(context);
      await buildStreamAbortCase(target).run(context);
      await boundary.run(context);
      expect(abort.mock.calls.map((args) => args[5])).toEqual([timeoutMs]);
      expect(malformed.mock.calls.map((args) => args[4]?.timeoutMs)).toEqual([
        timeoutMs,
      ]);
      expect(raw.mock.calls.map((args) => args[3]?.timeoutMs)).toEqual(
        Array(4).fill(timeoutMs),
      );
      raw.mockClear();
      malformed.mockClear();
      abort.mockClear();
    },
  );
});

test("sendRaw uses the case timeout before probe options, then the 45s default", async () => {
  using raw = spyOn(protocols, "executeRawProtocolRequest").mockResolvedValue(
    rejection,
  );
  await forAllAsync(
    { name: "raw timeout precedence", seed: 0x8cac8b6, trials: 24 },
    async (rng) => {
      const shorter = rng.int(1, 44_999);
      const longer = rng.int(45_001, 180_000);
      const req = { messages: [] };
      await sendRaw({ ...ctx, timeoutMs: shorter }, req, { timeoutMs: longer });
      await sendRaw({ ...ctx, timeoutMs: longer }, req, { timeoutMs: shorter });
      await sendRaw(ctx, req, { timeoutMs: longer });
      await sendRaw(ctx, req);
      expect(raw.mock.calls.map((args) => args[3]?.timeoutMs)).toEqual([
        shorter,
        longer,
        longer,
        45_000,
      ]);
      raw.mockClear();
    },
  );
});
