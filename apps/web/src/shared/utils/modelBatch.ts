import { forEachConcurrent } from "@llmcheck/spec";

// A rejected request belongs to its model and does not stop the other workers.
export async function runModelBatch<T>(
  models: readonly string[],
  execute: (model: string) => Promise<T>,
  onResult: (model: string, result: PromiseSettledResult<T>) => void,
  { concurrency, signal }: { concurrency: number; signal?: AbortSignal },
): Promise<void> {
  await forEachConcurrent(
    [...new Set(models)],
    concurrency,
    async (model) => {
      let result: PromiseSettledResult<T>;
      try {
        result = { status: "fulfilled", value: await execute(model) };
      } catch (reason) {
        result = { status: "rejected", reason };
      }
      if (!signal?.aborted) onResult(model, result);
    },
    signal,
  );
}
