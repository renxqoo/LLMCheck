import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelCheckSchema, DEFAULT_CONCURRENCY } from "@llmcheck/spec";
import {
  channelPlan,
  ChannelCheckService,
  RelayAuditEngine,
} from "../src/index.ts";

const input = {
  connections: [{ targetName: "east" }],
  models: Array.from({ length: 8 }, (_, i) => "model-" + i),
  protocols: ["openai-chat"],
  level: "quick",
  agents: [],
  steps: 1,
  rounds: 2,
  maxUsd: 0.25,
};

test("channel checks use the shared bounds, keeping each child run serial even for a custom playbook", () => {
  expect(ChannelCheckSchema.parse(input).concurrency).toBe(DEFAULT_CONCURRENCY);
  for (const concurrency of [0, 1.1, -1, 21, "8", null]) {
    expect(
      ChannelCheckSchema.safeParse({ ...input, concurrency }).success,
    ).toBe(false);
  }
  for (let concurrency = 1; concurrency <= 20; concurrency++) {
    for (const testSetName of [undefined, "custom"]) {
      const check = ChannelCheckSchema.parse({
        ...input,
        testSetName,
        concurrency,
      });
      const plan = channelPlan(check, check.connections[0]!, check.models[0]!);
      expect(check.concurrency).toBe(concurrency);
      expect(plan.concurrency).toBe(1);
      expect(plan.budget?.maxUsd).toBe(input.maxUsd);
    }
  }
});

async function until(done: () => boolean) {
  const deadline = Date.now() + 2000;
  while (!done() && Date.now() < deadline) await Bun.sleep(3);
  expect(done()).toBe(true);
}

test("channel pairs fill the chosen number of slots, wait between rounds and share capacity across batches", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "channel-slots-"));
  const capacity = 8;
  const engine = new RelayAuditEngine({
    storeOptions: { dataDir, dbPath: ":memory:" },
    maxConcurrentRuns: capacity,
  });
  const checks = new ChannelCheckService(engine);
  let hold = Promise.withResolvers<void>();
  let requests = 0;
  let active = 0;
  let peak = 0;
  let holdOnlyFirst = false;
  const relay = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch() {
      requests++;
      peak = Math.max(++active, peak);
      if (!holdOnlyFirst || requests === 1) await hold.promise;
      active--;
      return Response.json({
        id: "fixture",
        choices: [
          {
            message: { role: "assistant", content: "66" },
            finish_reason: "stop",
          },
        ],
      });
    },
  });
  try {
    for (const name of ["east", "west"]) {
      engine.upsertTarget({
        name,
        baseUrl: relay.url.origin,
        apiKeyRef: "fixture",
        protocols: ["openai-chat"],
      });
    }
    for (const concurrency of [1, 3, 5, 8, 20]) {
      const connections =
        concurrency === 5
          ? [{ targetName: "east" }, { targetName: "west" }]
          : input.connections;
      const body = { ...input, connections, concurrency };
      const pairs = connections.length * input.models.length;
      const limit = Math.min(concurrency, pairs, capacity);
      requests = peak = 0;
      hold = Promise.withResolvers<void>();
      const plan = await checks.plan(body);
      expect(plan).toEqual({
        runs: pairs * 2,
        cases: pairs * 2,
        budget: pairs * 2 * input.maxUsd,
      });
      const { id } = await checks.start(body);
      await until(() => active === limit);
      expect(
        checks.report(id).samples.filter((s) => s.state === "running"),
      ).toHaveLength(limit);
      hold.resolve();
      await until(() => checks.report(id).status === "completed");
      const { samples } = checks.report(id);
      expect(samples.every((s) => s.state === "completed")).toBe(true);
      expect(new Set(samples.map((s) => s.runId)).size).toBe(pairs * 2);
      expect(requests).toBe(pairs * 2);
      expect(peak).toBe(limit);
    }

    // A slow first model must not block idle workers within its round. It
    // must prevent another round from overlapping this one.
    requests = 0;
    holdOnlyFirst = true;
    hold = Promise.withResolvers<void>();
    const first = await checks.start({ ...input, concurrency: 2 });
    await until(
      () =>
        checks.report(first.id).samples.filter((s) => s.state === "completed")
          .length === 7,
    );
    expect(requests).toBe(8);
    expect(
      checks
        .report(first.id)
        .samples.filter((s) => s.round === 2)
        .every((s) => s.state === "pending"),
    ).toBe(true);
    hold.resolve();
    await until(() => checks.report(first.id).status === "completed");

    // No slot is free for the second batch. It can still be cancelled
    // immediately, without turning local saturation into upstream failures.
    holdOnlyFirst = false;
    hold = Promise.withResolvers<void>();
    const full = await checks.start({ ...input, concurrency: capacity });
    await until(() => active === capacity);
    const queued = await checks.start({ ...input, concurrency: capacity });
    expect(queued.samples.every((s) => s.state === "pending")).toBe(true);
    const cancelled = await checks.cancel(queued.id);
    expect(cancelled.samples.every((s) => s.state === "cancelled")).toBe(true);
    expect(active).toBe(capacity);
    hold.resolve();
    await until(() => checks.report(full.id).status === "completed");
  } finally {
    hold.resolve();
    await checks.close();
    await engine.dispose();
    await relay.stop(true);
    rmSync(dataDir, { recursive: true, force: true });
  }
});
