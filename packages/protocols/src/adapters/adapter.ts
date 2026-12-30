import type { AuthScheme, ProtocolId, UsageMetrics } from "@llmcheck/spec";
import type { NormalizedRequest, NormalizedResponse } from "../types.ts";

export interface BuiltHttpRequest {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: Record<string, unknown>;
}

export interface RawTimings {
  readonly ttftMs?: number;
  readonly totalMs: number;
}

export interface SseFrameInput {
  readonly event?: string;
  readonly data: string;
  readonly isComment: boolean;
}

export interface SseParseInput {
  readonly statusCode: number;
  readonly frames: SseFrameInput[];
  readonly utf8Corrupted: boolean;
  readonly invalidJsonFrames: number;
  readonly hasDoneSentinel?: boolean;
  readonly abortedEarly: boolean;
  readonly rawBodyText: string;
  readonly headers: Record<string, string>;
  readonly ttftMs?: number;
  readonly totalMs: number;
}

export interface StreamFrameClassification {
  readonly hasReasoning: boolean;
  readonly hasVisible: boolean;
  readonly outputChars: number;
  /**
   * Visible-only character count when a single SSE frame carries both
   * reasoning and visible output. When omitted, callers treat visible chars
   * as `hasVisible && !hasReasoning ? outputChars : 0`.
   */
  readonly visibleChars?: number;
  /**
   * Set for terminal summary frames (such as Responses `response.output_item.done`
   * function calls) that should only count as visible output when no earlier
   * visible delta frame has been observed.
   */
  readonly onlyIfFirstVisible?: boolean;
}

export interface FramingTokenInput {
  readonly model?: string;
  readonly system?: string;
  readonly messageCount: number;
  readonly tools?: ReadonlyArray<{
    readonly name: string;
    readonly description: string;
    readonly parameters: Record<string, unknown>;
  }>;
  readonly countTextTokens?: (text: string, model?: string) => number;
}

export interface MultimodalTokenInput {
  readonly model?: string;
  readonly images?: ReadonlyArray<{
    readonly width: number;
    readonly height: number;
    readonly detail?: "low" | "high";
  }>;
  readonly pdfPages?: number;
  readonly audioDurationSec?: number;
}

export interface MultimodalTokenBreakdown {
  readonly totalTokens: number;
  readonly breakdown: {
    readonly images: number;
    readonly pdf: number;
    readonly audio: number;
  };
}

export type ProtocolAdapterId = ProtocolId | (string & {});

export interface ProtocolAdapter {
  readonly id: ProtocolAdapterId;
  readonly defaultAuthScheme: AuthScheme;
  buildRequest(
    baseUrl: string,
    apiKey: string,
    req: NormalizedRequest,
  ): BuiltHttpRequest;
  parseJson(
    statusCode: number,
    rawBodyText: string,
    headers: Record<string, string>,
    timings: RawTimings,
  ): NormalizedResponse;
  parseSse(input: SseParseInput): NormalizedResponse;
  classifyStreamFrame(
    frame: {
      readonly event?: string;
      readonly data: string;
      readonly isComment?: boolean;
    },
    parsedPayload?: Record<string, unknown>,
  ): StreamFrameClassification;
  parseWireUsage(payload: Record<string, unknown>): UsageMetrics | null;
  isCacheExclusiveUsage(usage: UsageMetrics): boolean;
  estimateFramingTokens(input: FramingTokenInput): number;
  estimateMultimodalTokens(
    input: MultimodalTokenInput,
  ): MultimodalTokenBreakdown;
  readonly matchesRequestPath?: (pathname: string) => boolean;
  readonly capOutputTokens?: (
    body: Record<string, unknown>,
    limit: number,
  ) => Record<string, unknown> | "conflict";
}
