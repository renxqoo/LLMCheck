import { z } from "zod";

export const DEFAULT_CONCURRENCY = 3;
export const MAX_CONCURRENCY = 20;
export const ConcurrencySchema = z.number().int().min(1).max(MAX_CONCURRENCY);

/** Each worker claims its next item synchronously, then waits for it to finish. */
export async function forEachConcurrent<T>(
  items: readonly T[],
  concurrency: number,
  execute: (item: T) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  const limit = ConcurrencySchema.parse(concurrency);
  const queue = items.values();
  async function worker() {
    for (const item of queue) {
      if (signal?.aborted) return;
      await execute(item);
    }
  }
  await Promise.all(Array.from({ length: Math.min(items.length, limit) }, worker));
}
