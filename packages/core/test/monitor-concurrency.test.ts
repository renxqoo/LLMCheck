import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MonitorCreateInputSchema,
  TestSetDefinitionSchema,
} from "@llmcheck/spec";
import { FaultyRelayMockServer } from "@llmcheck/test-fixtures";
import { createLLMCheckRuntime, RelayAuditEngine } from "../src/index.ts";

const input = { name: "check", targetName: "relay", model: "m" };

test("monitor concurrency rejects invalid limits rather than silently discarding them", () => {
  for (const concurrency of [
    0,
    -1,
    0.5,
    1.9,
    Number.MAX_SAFE_INTEGER + 1,
    "4",
    null,
  ]) {
    expect(
      MonitorCreateInputSchema.safeParse({ ...input, concurrency }).success,
    ).toBe(false);
  }
});

test("stored monitor overrides survive restart, while automatic ticks inherit the current test set", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "llmcheck-monitor-"));
  const storeOptions = { dataDir, dbPath: join(dataDir, "state.db") };
  const mock = new FaultyRelayMockServer();
  const { baseUrl } = await mock.start();
  let engine = new RelayAuditEngine({ storeOptions });
  try {
    engine.upsertTarget({
      name: input.targetName,
      baseUrl,
      apiKeyRef: "fixture",
      protocols: ["openai-chat"],
    });
    const definition = (concurrency: number) =>
      TestSetDefinitionSchema.parse({
        defaults: { concurrency },
        cases: [{ id: "probe", prompt: "check" }],
      });
    const set = engine.createTestSet({
      name: "example",
      title: "Example",
      tags: [],
      description: "",
      definition: definition(6),
    });
    const create = (name: string, concurrency?: number, testSetName?: string) =>
      engine.createMonitor(
        MonitorCreateInputSchema.parse({
          ...input,
          name,
          concurrency,
          testSetName,
        }),
      );
    const builtin = create("builtin");
    const inherited = create("auto", undefined, set.name);
    const runtime = createLLMCheckRuntime(engine);
    const added = await runtime.invoke({
      tool: "monitor.add",
      input: {
        name: "through-tool",
        model: input.model,
        target: input.targetName,
        testSet: set.name,
        concurrency: 127,
      },
    });
    expect(added.ok).toBe(true);
    expect(
      engine.listMonitors().find((m) => m.name === "through-tool")?.concurrency,
    ).toBe(127);
    const settings = [
      1,
      2,
      3,
      8,
      19,
      20,
      21,
      50,
      51,
      100,
      257,
      65536,
      Number.MAX_SAFE_INTEGER,
    ];
    const fixed = settings.map((value, i) =>
      create("fixed-" + value, value, i % 2 ? set.name : undefined),
    );
    await engine.dispose();
    engine = new RelayAuditEngine({ storeOptions });
    const runLimit = async (id: string) => {
      const tick = await engine.runMonitorTick(id);
      expect(tick?.runId).toBeDefined();
      return engine.getRun(tick!.runId!)!.config.concurrency;
    };
    expect(await runLimit(builtin.id)).toBe(3);
    expect(await runLimit(inherited.id)).toBe(6);
    engine.updateTestSet(set.id, { definition: definition(101) });
    expect(await runLimit(inherited.id)).toBe(101);
    const limits = new Map(
      engine.listMonitors().map((m) => [m.id, m.concurrency]),
    );
    for (const [i, monitor] of fixed.entries()) {
      expect(limits.get(monitor.id)).toBe(settings[i]!);
      expect(await runLimit(monitor.id)).toBe(settings[i]!);
    }
  } finally {
    await engine.dispose();
    mock.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
