import type { ProtocolId, UsageMetrics } from "@llmcheck/spec";
import type { RequestBodyRewriter } from "@llmcheck/wire-proxy";
import { parseJsonObject } from "../json.ts";
import { mergeUsage } from "../usage/accounting.ts";
import type { ProtocolAdapter, ProtocolAdapterId } from "./adapter.ts";
import { anthropicMessagesAdapter } from "./anthropic-messages.ts";
import { geminiGenerateAdapter } from "./gemini-generate.ts";
import { asRecord } from "./helpers.ts";
import { openAiChatAdapter } from "./openai-chat.ts";
import { openAiResponsesAdapter } from "./openai-responses.ts";

const BUILTIN_ADAPTERS: readonly ProtocolAdapter[] = [
  openAiChatAdapter,
  openAiResponsesAdapter,
  anthropicMessagesAdapter,
  geminiGenerateAdapter,
];

const ADAPTER_REGISTRY = new Map<string, ProtocolAdapter>();

for (const adapter of BUILTIN_ADAPTERS) {
  ADAPTER_REGISTRY.set(adapter.id, adapter);
}

/**
 * Registers (or replaces) a protocol adapter in the global registry.
 * Returns a disposer function that restores the previous state (useful in tests).
 */
export function registerProtocolAdapter(adapter: ProtocolAdapter): () => void {
  const prev = ADAPTER_REGISTRY.get(adapter.id);
  ADAPTER_REGISTRY.set(adapter.id, adapter);
  return () => {
    if (prev) {
      ADAPTER_REGISTRY.set(adapter.id, prev);
    } else {
      ADAPTER_REGISTRY.delete(adapter.id);
    }
  };
}

export function getProtocolAdapter(id: ProtocolAdapterId): ProtocolAdapter {
  const adapter = ADAPTER_REGISTRY.get(id);
  if (!adapter) {
    throw new Error(`Unknown protocol adapter "${id}"`);
  }
  return adapter;
}

export function listProtocolAdapters(): readonly ProtocolAdapter[] {
  return Array.from(ADAPTER_REGISTRY.values());
}

function outputLimitConflictResponse(): Response {
  return Response.json(
    {
      error: {
        code: "output_limit_conflict",
        message:
          "Output ceiling conflicts with the protocol or thinking budget",
      },
    },
    { status: 400 },
  );
}

/**
 * Creates a protocol-aware `RequestBodyRewriter` compatible with
 * `@llmcheck/wire-proxy` by delegating endpoint matching and token-cap
 * rewriting to registered `ProtocolAdapter` implementations.
 */
export function createProtocolOutputCapRewriter(
  limit: number,
): RequestBodyRewriter {
  return (
    bytes: Uint8Array<ArrayBuffer>,
    url: string,
  ): Uint8Array<ArrayBuffer> | Response => {
    if (!Number.isSafeInteger(limit) || limit < 1 || !bytes.length) {
      return bytes;
    }

    let pathname: string;
    try {
      pathname = new URL(url).pathname;
    } catch {
      return bytes;
    }

    let matchedAdapter: ProtocolAdapter | undefined;
    for (const adapter of ADAPTER_REGISTRY.values()) {
      if (adapter.capOutputTokens && adapter.matchesRequestPath?.(pathname)) {
        matchedAdapter = adapter;
        break;
      }
    }
    if (!matchedAdapter?.capOutputTokens) {
      return bytes;
    }

    try {
      const parsed: unknown = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      );
      const body = asRecord(parsed);
      if (!body) return bytes;

      const rewritten = matchedAdapter.capOutputTokens(body, limit);
      if (rewritten === "conflict") {
        return outputLimitConflictResponse();
      }
      return new TextEncoder().encode(JSON.stringify(rewritten));
    } catch {
      // Preserve invalid payloads for negative protocol tests.
      return bytes;
    }
  };
}

export interface WireUsageSource {
  readonly protocol?: ProtocolId | string;
  readonly responseBodyPreview: string;
  readonly sseFrames: readonly {
    readonly data: string;
    readonly isComment: boolean;
  }[];
}

function parseFrameUsageWithAdapters(
  body: Record<string, unknown>,
  preferredProtocol?: string,
): UsageMetrics | null {
  if (preferredProtocol) {
    const preferred = ADAPTER_REGISTRY.get(preferredProtocol);
    if (preferred) {
      const direct = preferred.parseWireUsage(body);
      if (direct) return direct;
    }
  }
  for (const adapter of ADAPTER_REGISTRY.values()) {
    if (adapter.id === preferredProtocol) continue;
    const parsed = adapter.parseWireUsage(body);
    if (parsed) return parsed;
  }
  return null;
}

/**
 * Extracts and aggregates canonical usage metrics across captured wire
 * exchanges using registered `ProtocolAdapter.parseWireUsage` hooks.
 * SSE snapshots within a single wire are cumulative (reconciled via max),
 * while distinct wire exchanges are summed via `mergeUsage`.
 */
export function extractUsageFromWires(
  wires: readonly WireUsageSource[],
): UsageMetrics {
  let total: UsageMetrics = {};
  for (const wire of wires) {
    const frames = wire.sseFrames?.length
      ? wire.sseFrames.filter((f) => !f.isComment).map((f) => f.data)
      : [wire.responseBodyPreview];
    const meter: UsageMetrics = {};
    let sawAnthropicSseUsage = false;
    for (const raw of frames) {
      const body = parseJsonObject(raw);
      if (!body) continue;
      if (body.type === "message_start" || body.type === "message_delta") {
        sawAnthropicSseUsage = true;
      }
      const parsed = parseFrameUsageWithAdapters(body, wire.protocol);
      if (!parsed) continue;
      for (const key of Object.keys(parsed) as (keyof UsageMetrics)[]) {
        const n = parsed[key];
        if (typeof n === "number" && Number.isFinite(n)) {
          meter[key] = Math.max(meter[key] ?? 0, n);
        }
      }
    }
    if (
      (wire.protocol === "anthropic-messages" || sawAnthropicSseUsage) &&
      wire.sseFrames?.length &&
      (meter.inputTokens !== undefined ||
        meter.outputTokens !== undefined ||
        meter.cacheCreationInputTokens !== undefined ||
        meter.cacheReadInputTokens !== undefined)
    ) {
      // Anthropic SSE splits input_tokens (message_start) and final output_tokens (message_delta);
      // recompute totalTokens after reconciling all frames so it matches parseAnthropicMessagesSse.
      meter.totalTokens =
        (meter.inputTokens ?? 0) +
        (meter.cacheCreationInputTokens ?? 0) +
        (meter.cacheReadInputTokens ?? 0) +
        (meter.outputTokens ?? 0);
    }
    total = mergeUsage(total, meter, wire.protocol as ProtocolId | undefined);
  }
  return total;
}
