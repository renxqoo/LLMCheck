import { z } from "zod";

export const DEFAULT_CONCURRENCY = 3;
export const ConcurrencySchema = z.number().int().positive();

export function forEachConcurrent<T>(
  items: readonly T[],
  concurrency: number,
  execute: (item: T) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  return forEachConcurrentIndex(
    items.length,
    concurrency,
    (index) => execute(items[index]!),
    signal,
  );
}

/** A worker claims its index synchronously and waits before claiming another.
 * Generate indices on demand, even for a stress test with a large request count.
 */
export async function forEachConcurrentIndex(
  count: number,
  concurrency: number,
  execute: (index: number) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  ConcurrencySchema.parse(concurrency);
  if (!Number.isSafeInteger(count) || count < 0)
    throw new RangeError("Invalid task count");
  let next = 0;
  let failed: { reason: unknown } | undefined;
  const canStart = () => next < count && !signal?.aborted && !failed;
  async function worker() {
    while (canStart()) {
      try {
        await execute(next++);
      } catch (reason) {
        // An uncaught error stops dispatch. Drain all in-flight work before returning.
        failed ??= { reason };
      }
    }
  }
  const workers: Promise<void>[] = [];
  while (workers.length < concurrency && canStart()) {
    workers.push(worker());
    // Let cancellation and network completions run during a very large launch.
    if (
      workers.length % 256 === 0 &&
      workers.length < concurrency &&
      canStart()
    )
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  await Promise.all(workers);
  if (failed) throw failed.reason;
}
