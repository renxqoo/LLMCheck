import {
  LLMCheckError,
  type RunEvent,
  type RunPlanInput,
  type RunSummary,
} from "@llmcheck/spec";
import type { RunHandle } from "./run-orchestrator.ts";

export interface RunStarter {
  startRun(
    rawInput: RunPlanInput,
    opts?: { allowEnvRefs?: boolean; explicitKeys?: ReadonlySet<string> },
  ): Promise<RunHandle>;
}

export interface StreamRunOptions {
  readonly allowEnvRefs?: boolean;
  readonly explicitKeys?: ReadonlySet<string>;
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: RunEvent, handle: RunHandle) => void;
  readonly onComplete?: (summary: RunSummary) => void;
  readonly cancelReason?: string;
}

export interface StreamRunResult {
  readonly handle: RunHandle;
  readonly summary: RunSummary;
}

/**
 * Starts a run, bridges caller `AbortSignal` cancellation, drains the live
 * event stream, awaits finalization, and invokes completion callbacks.
 */
export async function streamRunToCompletion(
  engine: RunStarter,
  input: RunPlanInput,
  opts: StreamRunOptions = {},
): Promise<StreamRunResult> {
  const cancelReason = opts.cancelReason ?? "Aborted by caller";
  if (opts.signal?.aborted) {
    throw new LLMCheckError("CANCELLED", cancelReason);
  }

  const handle = await engine.startRun(input, {
    allowEnvRefs: opts.allowEnvRefs,
    explicitKeys: opts.explicitKeys,
  });

  const onAbort = () => {
    try {
      void handle.cancel(cancelReason).catch(() => undefined);
    } catch {
      // Ignore synchronous cancel errors from abort callback
    }
  };

  if (opts.signal) {
    if (opts.signal.aborted) {
      onAbort();
    } else {
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  try {
    try {
      for await (const ev of handle.events) {
        opts.onEvent?.(ev, handle);
      }
    } catch (err) {
      try {
        await handle.cancel("Event consumer failed");
      } catch {
        // Preserve original consumer error
      }
      try {
        await handle.done;
      } catch {
        // Preserve original consumer error
      }
      throw err;
    }
    const summary = await handle.done;
    opts.onComplete?.(summary);
    return { handle, summary };
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
  }
}
