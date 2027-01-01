import { expect, test } from "bun:test";
import {
  forEachConcurrent,
  forEachConcurrentIndex,
  ConcurrencySchema,
} from "../src/index.ts";

test("arbitrary concurrency fills the available slots and drains each index once", async () => {
  for (const limit of [
    1, 2, 3, 8, 19, 20, 21, 32, 49, 50, 51, 64, 65, 127, 201,
  ]) {
    for (const size of [0, limit - 1, limit, limit + 3]) {
      const items = Array.from({ length: size }, (_, i) => i);
      const seen: number[] = [];
      let active = 0,
        peak = 0;
      await forEachConcurrent(items, limit, async (i) => {
        seen.push(i);
        peak = Math.max(peak, ++active);
        if (i % 2) await Promise.resolve();
        await Promise.resolve();
        active--;
      });
      expect(peak).toBe(Math.min(size, limit));
      expect(active).toBe(0);
      expect(seen).toEqual(items);
    }
  }
});

test("a fatal error stops dispatch and waits for every in-flight operation before surfacing the first error", async () => {
  for (const limit of [1, 2, 3, 8, 19, 20, 21, 51, 127]) {
    const release = Promise.withResolvers<void>();
    const started: number[] = [];
    const drained: number[] = [];
    const failure = new Error("fatal");
    const work = forEachConcurrent(
      Array.from({ length: limit + 2 }, (_, i) => i),
      limit,
      async (i) => {
        started.push(i);
        if (i === 0) throw failure;
        await release.promise;
        drained.push(i);
        if (i === 1) throw new Error("secondary");
      },
    );
    const observed = work.catch((error: unknown) => ({
      error,
      drained: drained.length,
    }));
    await Bun.sleep(0);
    release.resolve();
    expect(await observed).toEqual({ error: failure, drained: limit - 1 });
    expect(started).toEqual(Array.from({ length: limit }, (_, i) => i));
  }
});

test("concurrency is a positive safe integer, independent of work size", async () => {
  for (const value of [
    0,
    -2,
    0.5,
    NaN,
    Infinity,
    Number.MAX_SAFE_INTEGER + 1,
    1,
    21,
    51,
    201,
    65535,
    2 ** 32,
    Number.MAX_SAFE_INTEGER,
  ]) {
    const valid = Number.isSafeInteger(value) && value > 0;
    expect(ConcurrencySchema.safeParse(value).success).toBe(valid);
    const seen: number[] = [];
    const task = forEachConcurrent([1, 2, 3], value, async (i) => {
      seen.push(i);
    });
    if (valid) await task;
    else await expect(task).rejects.toThrow();
    expect(seen).toEqual(valid ? [1, 2, 3] : []);
  }
});

test("large stress queues launch past 256 and stop without allocating the full workload", async () => {
  for (const concurrency of [257, 1024, Number.MAX_SAFE_INTEGER]) {
    const ac = new AbortController();
    const goal = Math.min(concurrency, 1025);
    let active = 0;
    const release = Promise.withResolvers<void>();
    await forEachConcurrentIndex(
      Number.MAX_SAFE_INTEGER,
      concurrency,
      async (index) => {
        expect(index).toBe(active++);
        if (active === goal) {
          ac.abort();
          release.resolve();
        }
        await release.promise;
      },
      ac.signal,
    );
    expect(active).toBe(goal);
  }
});
