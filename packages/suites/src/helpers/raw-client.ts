import type { UsageMetrics } from "@llmcheck/spec";
import {
  executeRawProtocolRequest,
  mergeUsage,
  type NormalizedRequest,
  type NormalizedResponse,
} from "@llmcheck/protocols";
import type { SuiteExecutionContext } from "../types.ts";

export type RawRequestInput = Omit<
  NormalizedRequest,
  "protocol" | "model" | "authScheme"
> &
  Partial<Pick<NormalizedRequest, "protocol" | "model" | "authScheme">>;

export interface SendRawOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly apiKey?: string;
  readonly recordUsage?: boolean;
  readonly tracker?: UsageTracker;
}

export interface UsageTracker {
  /** Accumulates usage locally and reports it once to `ctx.recordUsage`. */
  record(usage: UsageMetrics | undefined, model?: string): void;
  /** Accumulates usage locally without calling `ctx.recordUsage`. */
  accumulate(usage: UsageMetrics | undefined): void;
  /** Sends a raw protocol request through `ctx` and tracks its usage once. */
  send(
    req: RawRequestInput,
    opts?: Omit<SendRawOptions, "tracker">,
  ): Promise<NormalizedResponse>;
  /** Returns the accumulated usage summary across all tracked requests. */
  usage(): UsageMetrics;
}

/** Non-chat endpoints receive the same per-request deadline as sendRaw. */
export function probeSignal(
  ctx: Pick<SuiteExecutionContext, "signal" | "timeoutMs">,
  timeoutMs = ctx.timeoutMs,
): AbortSignal {
  return timeoutMs === undefined
    ? ctx.signal
    : AbortSignal.any([ctx.signal, AbortSignal.timeout(timeoutMs)]);
}

/**
 * Sends a normalized raw protocol request using `ctx` defaults (`proxyBaseUrl`,
 * `apiKey`, `protocol`, `model`, `authScheme`, `signal`) and records usage once.
 */
export async function sendRaw(
  ctx: SuiteExecutionContext,
  req: RawRequestInput,
  opts?: SendRawOptions,
): Promise<NormalizedResponse> {
  const model = req.model ?? ctx.model;
  const fullReq: NormalizedRequest = {
    ...req,
    protocol: req.protocol ?? ctx.protocol,
    model,
    authScheme: req.authScheme ?? ctx.authScheme,
  };
  const resp = await executeRawProtocolRequest(
    ctx.proxyBaseUrl,
    opts?.apiKey ?? ctx.apiKey,
    fullReq,
    {
      signal: opts?.signal ?? ctx.signal,
      timeoutMs: ctx.timeoutMs ?? opts?.timeoutMs ?? 45_000,
      stallThresholdMs: ctx.rubric.thresholds.maxStallMs,
    },
  );
  if (opts?.tracker) {
    if (opts.recordUsage === false) {
      opts.tracker.accumulate(resp.usage);
    } else {
      opts.tracker.record(resp.usage, model);
    }
  } else if (opts?.recordUsage !== false) {
    ctx.recordUsage?.(model, resp.usage);
  }
  return resp;
}

/**
 * Creates a per-case usage accumulator that forwards usage to `ctx.recordUsage`
 * exactly once per request and produces a merged `UsageMetrics` summary.
 */
export function createUsageTracker(ctx: SuiteExecutionContext): UsageTracker {
  let acc: UsageMetrics = {};

  const tracker: UsageTracker = {
    record(usage, model) {
      if (!usage) return;
      acc = mergeUsage(acc, usage, ctx.protocol);
      ctx.recordUsage?.(model ?? ctx.model, usage);
    },
    accumulate(usage) {
      if (!usage) return;
      acc = mergeUsage(acc, usage, ctx.protocol);
    },
    send(req, opts) {
      return sendRaw(ctx, req, { ...opts, tracker });
    },
    usage() {
      return { ...acc };
    },
  };
  return tracker;
}
