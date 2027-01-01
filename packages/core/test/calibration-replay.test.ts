import { expect, jest, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CalibrationJobManager } from "../src/services/calibration-job-manager.ts";

async function finishTogether(manager: CalibrationJobManager, count: number) {
  const gate = Promise.withResolvers<void>();
  const batch = Array.from({ length: count }, (_, i) => {
    const modelId = "model-" + i;
    const job = manager.startJob(
      { modelId, family: "fixture", protocol: "openai-chat" },
      async () => {
        await gate.promise;
        if (i % 3 === 1) throw new Error("fixture failure");
        return {
          modelId,
          family: "fixture",
          aliases: [],
          source: "calibrated-official",
          version: "1",
          supportsCryptoSignature: false,
          singleTokenCells: {},
          updatedAt: new Date().toISOString(),
        };
      },
    );
    if (i % 3 === 2) manager.cancelJob(job.id);
    return {
      id: job.id,
      expected: ["completed", "error", "cancelled"][i % 3]!,
    };
  });
  const last = Promise.withResolvers<void>();
  manager.subscribe(batch.at(-1)!.id, (ev) => {
    if (ev.type !== "snapshot") last.resolve();
  });
  gate.resolve();
  await last.promise;
  return batch;
}

test("a calibration burst can replay every terminal outcome across a brief disconnect without expanding disk history", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cal-replay-"));
  const manager = new CalibrationJobManager(dir);
  jest.useFakeTimers();
  try {
    const batch = await finishTogether(manager, 205);
    jest.advanceTimersByTime(16_000);
    for (const { id, expected } of batch) {
      const events: string[] = [];
      const unsubscribe = manager.subscribe(id, (ev) => {
        expect(ev.job.id).toBe(id);
        events.push(ev.type);
      });
      expect(events).toEqual(["snapshot", expected]);
      unsubscribe?.();
    }
    const persisted = new CalibrationJobManager(dir);
    expect(persisted.listJobs()).toHaveLength(40);
    await persisted.dispose();
    jest.advanceTimersByTime(15_000);
    expect(manager.subscribe(batch[0]!.id, () => {})).toBeNull();
    expect(manager.getJob(batch.at(-1)!.id)).toBeDefined();
  } finally {
    jest.useRealTimers();
    await manager.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("explicit deletions and history clearing also forget recently evicted jobs", async () => {
  const manager = new CalibrationJobManager(":memory:");
  try {
    const batch = await finishTogether(manager, 43);
    expect(manager.deleteJob(batch[0]!.id)).toBe(true);
    expect(manager.subscribe(batch[0]!.id, () => {})).toBeNull();
    manager.clearHistory();
    for (const { id } of batch) expect(manager.getJob(id)).toBeUndefined();
  } finally {
    await manager.dispose();
  }
});
