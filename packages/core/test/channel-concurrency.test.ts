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

test("channel checks accept positive integer limits, keeping each child run serial even for a custom playbook", () => {
  expect(ChannelCheckSchema.parse(input).concurrency).toBe(DEFAULT_CONCURRENCY);
  for (const concurrency of [
    0,
    1.1,
    -1,
    Number.MAX_SAFE_INTEGER + 1,
    "8",
    null,
  ]) {
    expect(
      ChannelCheckSchema.safeParse({ ...input, concurrency }).success,
    ).toBe(false);
  }
  for (const concurrency of [1, 8, 20, 21, 51, 500, Number.MAX_SAFE_INTEGER]) {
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

test("default capacity lets three batches run together and only evicts finished reports", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "channel-shared-"));
  const engine = new RelayAuditEngine({
    storeOptions: { dataDir, dbPath: ":memory:" },
  });
  const checks = new ChannelCheckService(engine, { maxRetainedBatches: 2 });
  const batchSizes = [23, 1, 2];
  const gates = batchSizes.map(() => Promise.withResolvers<void>());
  const started = new Set<string>();
  const relay = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { model } = (await req.json()) as { model: string };
      started.add(model);
      await gates[Number(model[0])]!.promise;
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
    const reports = await Promise.all(
      batchSizes.map((size, i) =>
        checks.start({
          ...input,
          connections: [{ baseUrl: relay.url.origin, apiKey: "fixture" }],
          models: Array.from({ length: size }, (_, j) => i + "-model-" + j),
          rounds: 1,
          concurrency: Number.MAX_SAFE_INTEGER,
        }),
      ),
    );
    // Hold all first requests until the full set is in flight, including a batch larger than 20.
    const count = batchSizes.reduce((sum, n) => sum + n, 0);
    await until(() => started.size === count);
    expect(checks.list()).toHaveLength(3);
    for (const i of [1, 2, 0]) {
      const id = reports[i]!.id;
      gates[i]!.resolve();
      await until(() => checks.report(id).status === "completed");
      expect(
        checks.report(id).samples.every((s) => s.state === "completed"),
      ).toBe(true);
    }
    expect(
      checks
        .list()
        .map((r) => r.id)
        .sort(),
    ).toEqual([reports[0]!.id, reports[2]!.id].sort());
  } finally {
    for (const gate of gates) gate.resolve();
    await checks.close();
    await engine.dispose();
    await relay.stop(true);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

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
    for (const concurrency of [1, 3, 5, 8, 20, 51, Number.MAX_SAFE_INTEGER]) {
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

    // A standalone run shares the engine with this batch. No pair may
    // be reported as a failed upstream just because the engine is busy.
    hold = Promise.withResolvers<void>();
    requests = peak = 0;
    const standalone = await engine.startRun(
      channelPlan(
        ChannelCheckSchema.parse(input),
        input.connections[0]!,
        "standalone",
      ),
    );
    await until(() => active === 1);
    const mixed = await checks.start({
      ...input,
      concurrency: capacity,
      rounds: 1,
    });
    await until(() => active === capacity);
    expect(
      checks.report(mixed.id).samples.filter((s) => s.state === "pending"),
    ).toHaveLength(1);
    hold.resolve();
    await standalone.done;
    await until(() => checks.report(mixed.id).status === "completed");
    expect(
      checks.report(mixed.id).samples.every((s) => s.state === "completed"),
    ).toBe(true);
    expect(peak).toBe(capacity);
    expect(requests).toBe(input.models.length + 1);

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
