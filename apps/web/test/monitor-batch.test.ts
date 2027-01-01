import { expect, test } from "bun:test";
import { MonitorCreateInputSchema } from "@llmcheck/spec";
import { parseCsvModels } from "../src/shared/utils/collections.ts";
import {
  planMonitors,
  createMonitors,
} from "../src/features/monitors/monitorBatch.ts";

const settings = {
  targetName: "east",
  mode: "full-blood-drift" as const,
  protocol: "gemini-generate" as const,
  driftAlertThreshold: 67,
  intervalSec: 120,
  concurrency: 6,
  preset: "smoke" as const,
  testSetName: "reference",
  enabled: true,
  webhooks: [],
  consecutiveFailureThreshold: 2,
};

test("single selection preserves its exact name and each batch name fits the monitor contract", () => {
  for (const name of ["prod", "巡检".repeat(32), "🔍".repeat(32)]) {
    expect(planMonitors(name, ["model"])).toEqual([{ name, model: "model" }]);
    for (const prefix of [
      "",
      "a".repeat(64),
      "相同".repeat(64),
      "🦊".repeat(36),
    ]) {
      const models = Array.from(
        { length: 25 },
        (_, i) => prefix + "gemini-" + i,
      );
      const tasks = planMonitors(name, models);
      expect(tasks.map((task) => task.model)).toEqual(models);
      expect(new Set(tasks.map((task) => task.name)).size).toBe(models.length);
      for (const task of tasks) {
        expect(
          MonitorCreateInputSchema.safeParse({ ...settings, ...task }).success,
        ).toBe(true);
        expect(task.name).toContain(name.slice(0, 2));
        expect(task.name).toBe(
          new TextDecoder().decode(new TextEncoder().encode(task.name)),
        );
      }
    }
  }
});

test("one monitor per model, retrying only failed models with the same names and settings", async () => {
  const models = parseCsvModels("a,b，c,a,b");
  for (let mask = 0; mask < 8; mask++) {
    const tasks = planMonitors("Production", models);
    const attempts: string[] = [];
    const accepted: string[] = [];
    const failed = await createMonitors(
      tasks,
      settings,
      async (input) => {
        attempts.push(input.model);
        if (mask & (1 << models.indexOf(input.model)))
          throw new Error("Unavailable " + input.model);
        accepted.push(input.model);
      },
      settings.concurrency,
    );
    expect(attempts.sort()).toEqual(models);
    expect(failed.map((row) => row.model)).toEqual(
      models.filter((_, i) => mask & (1 << i)),
    );
    const retried = await createMonitors(
      failed,
      settings,
      async (input) => {
        const entry = tasks.find((task) => task.model === input.model)!;
        expect(input).toEqual({ ...settings, ...entry });
        accepted.push(input.model);
      },
      settings.concurrency,
    );
    expect(retried).toEqual([]);
    expect(accepted.sort()).toEqual(models);
  }
});

test("monitor creation uses the requested batch width even when individual monitors inherit their plan", async () => {
  const models = Array.from({ length: 8 }, (_, i) => "model-" + i);
  const tasks = planMonitors("batch", models);
  for (const concurrency of [
    1,
    2,
    5,
    8,
    20,
    21,
    101,
    Number.MAX_SAFE_INTEGER,
  ]) {
    for (const override of [undefined, concurrency]) {
      let active = 0,
        peak = 0;
      const received: (number | undefined)[] = [];
      const failed = await createMonitors(
        tasks,
        { ...settings, concurrency: override },
        async (input) => {
          received.push(input.concurrency);
          peak = Math.max(peak, ++active);
          await Promise.resolve();
          active--;
        },
        concurrency,
      );
      expect(peak).toBe(Math.min(models.length, concurrency));
      expect(received).toEqual(models.map(() => override));
      expect(failed).toEqual([]);
    }
  }
});
