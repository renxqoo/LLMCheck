import { expect, spyOn, test } from "bun:test";
import * as protocols from "@llmcheck/protocols";
import {
  resolveStabilityRequestsPerWave,
  StabilityOptionsSchema,
} from "@llmcheck/spec";
import { buildStabilitySuiteCases } from "../src/stability-suite.ts";
import { suiteContext } from "./context.ts";

test("stress counts accept positive safe integers without a preset ceiling", () => {
  for (const count of [
    0,
    -1,
    0.25,
    "8",
    NaN,
    Infinity,
    Number.MAX_SAFE_INTEGER + 1,
    51,
    65,
    201,
    1024,
    Number.MAX_SAFE_INTEGER,
  ]) {
    for (const patch of [
      { concurrency: count },
      { rampConcurrencySteps: [1, count] },
      { requestsPerWave: count },
    ]) {
      expect(StabilityOptionsSchema.safeParse(patch).success).toBe(
        typeof count === "number" && Number.isSafeInteger(count) && count > 0,
      );
    }
  }
});

test("waves, soak and ramp-up dispatch the requested workload up to the chosen concurrency", async () => {
  const ctx = suiteContext();
  const success = protocols.getProtocolAdapter(ctx.protocol).parseJson(
    200,
    JSON.stringify({
      choices: [
        {
          message: { role: "assistant", content: "ok" },
          finish_reason: "stop",
        },
      ],
    }),
    {},
    { totalMs: 2 },
  );
  using raw = spyOn(protocols, "executeRawProtocolRequest");
  for (const mode of ["waves", "ramp-up", "soak"] as const) {
    for (const [concurrency, requestsPerWave] of [
      [2, 6],
      [51, 63],
      [65, 65],
      [215, 223],
      [Number.MAX_SAFE_INTEGER, 3],
    ] as const) {
      const ac = new AbortController();
      const plan = {
        ...ctx.plan,
        stability: StabilityOptionsSchema.parse({
          mode,
          concurrency,
          requestsPerWave,
          ...(mode === "ramp-up"
            ? { rampConcurrencySteps: [concurrency] }
            : {}),
          soakDurationMs: 1000,
        }),
      };
      const probe = buildStabilitySuiteCases({ ...ctx, plan })[0]!;
      expect(probe.estimatedOutputTokens).toBe(128 * requestsPerWave);
      let active = 0,
        peak = 0,
        sent = 0;
      raw.mockImplementation(async () => {
        sent++;
        peak = Math.max(peak, ++active);
        // End the timed probe at the first full wave without relying on a timer.
        if (mode === "soak" && sent === requestsPerWave) ac.abort();
        await Promise.resolve();
        active--;
        return success;
      });
      const outcome = await probe.run({ ...ctx, plan, signal: ac.signal });
      expect(peak).toBe(Math.min(concurrency, requestsPerWave));
      expect(sent).toBe(requestsPerWave);
      expect(outcome.metrics).toMatchObject({
        totalCount: requestsPerWave,
        okCount: requestsPerWave,
      });
      if (mode === "ramp-up") {
        expect(outcome.metrics?.rampSteps).toMatchObject([
          { concurrency: peak, total: requestsPerWave },
        ]);
      }
    }
  }
});

test("concurrency alone cannot multiply the default stress workload", () => {
  const ctx = suiteContext();
  for (const concurrency of [1, 3, 51, 201, Number.MAX_SAFE_INTEGER]) {
    const waves = { mode: "waves", concurrency } as const;
    expect(resolveStabilityRequestsPerWave(waves)).toBe(6);
    expect(resolveStabilityRequestsPerWave({ ...waves, mode: "soak" })).toBe(4);
    const custom = {
      mode: "ramp-up",
      rampConcurrencySteps: [concurrency],
    } as const;
    const plan = {
      ...ctx.plan,
      stability: StabilityOptionsSchema.parse(custom),
    };
    expect(
      buildStabilitySuiteCases({ ...ctx, plan })[0]?.estimatedOutputTokens,
    ).toBe(16 * 128);
  }
  const plan = {
    ...ctx.plan,
    stability: StabilityOptionsSchema.parse({ mode: "ramp-up" }),
  };
  expect(
    buildStabilitySuiteCases({ ...ctx, plan })[0]?.estimatedOutputTokens,
  ).toBe((4 + 8 + 16 + 32) * 128);
});
