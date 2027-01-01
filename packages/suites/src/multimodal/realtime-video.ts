import type { AssertionResult, ProtocolId } from "@llmcheck/spec";
import {
  callRealtimeWebSocketProbe,
  callVideoGenerationAsync,
  validateVideoBytes,
} from "@llmcheck/protocols";
import { probeSignal } from "../helpers/raw-client.ts";
import {
  deriveStatusFromAssertions,
  type SuiteCaseDefinition,
} from "../types.ts";
import { recordMediaUsage } from "./media-gen.ts";

const VIDEO_ESTIMATE_USD = 0.2;

export function buildVideoGenCase(
  protocol: ProtocolId,
  videoModel?: string,
): SuiteCaseDefinition {
  const isGeminiVideo = protocol === "gemini-generate";
  const vidModel =
    videoModel ?? (isGeminiVideo ? "veo-2.0-generate-001" : "sora-2");
  return {
    suiteId: "multimodal",
    caseId: isGeminiVideo
      ? "multimodal.gemini-generate.video_gen"
      : "multimodal.video_gen",
    title: isGeminiVideo
      ? "[gemini-generate/video] Gemini Veo async LRO -> poll -> download -> container check"
      : "[video] Async video submit -> poll -> download -> container check",
    protocol: isGeminiVideo ? "gemini-generate" : "openai-chat",
    driver: "raw",
    model: vidModel,
    estimatedTokens: 0,
    estimatedFixedUsd: VIDEO_ESTIMATE_USD,
    run: async (ctx) => {
      const before = ctx.getWireExchanges().length;
      const res = await callVideoGenerationAsync({
        baseUrl: ctx.proxyBaseUrl,
        apiKey: ctx.apiKey,
        protocol: ctx.protocol,
        authScheme: ctx.authScheme,
        model: vidModel,
        prompt: "Minimalist studio animation of a rotating metallic sphere",
        pollIntervalMs: ctx.plan.multimodal?.pollIntervalMs ?? 250,
        pollTimeoutMs: ctx.plan.multimodal?.pollTimeoutMs ?? 30_000,
        signal: probeSignal(ctx),
      });
      recordMediaUsage(ctx, before, res, VIDEO_ESTIMATE_USD);
      const check = res.bytes ? await validateVideoBytes(res.bytes) : undefined;
      const assertions: AssertionResult[] = [
        {
          id: "video_lifecycle",
          ruleId: "LC-MM-001",
          name: "Video async job completed and downloaded cleanly",
          passed: res.statusCode === 200 && Boolean(res.bytes),
          severity: "critical",
          expected: "status=completed + MP4/WebM bytes",
          actual:
            res.error ??
            `job=${res.jobId}, polls=${res.pollCount}, bytes=${res.bytes?.byteLength ?? 0}`,
          message:
            res.error ??
            `Completed in ${res.pollCount} poll(s), ${Math.round(res.latencyMs)}ms`,
        },
        {
          id: "video_container",
          ruleId: "LC-MM-001",
          name: "Video binary passes container/ffprobe validation",
          passed: Boolean(check?.valid),
          severity: "critical",
          expected: "valid MP4 (ftyp+moov) or WebM container",
          actual: check
            ? `${check.format ?? "invalid"} ${check.byteLength}B ffprobe=${check.ffprobeUsed}`
            : "no bytes",
          message: check?.valid
            ? `Valid ${check.format} container (${check.byteLength}B)`
            : `Corrupt video payload: ${check?.reason ?? "missing"}`,
        },
      ];
      return {
        status: deriveStatusFromAssertions(assertions),
        ruleId: "LC-MM-001",
        assertions,
        metrics: {
          jobId: res.jobId,
          pollCount: res.pollCount,
          videoValidation: check,
        },
      };
    },
  };
}

export function buildAudioRealtimeCase(
  protocol: ProtocolId,
  realtimeModel?: string,
): SuiteCaseDefinition {
  const isGeminiLive = protocol === "gemini-generate";
  const rtModel =
    realtimeModel ??
    (isGeminiLive ? "gemini-2.5-flash" : "gpt-4o-realtime-preview");
  return {
    suiteId: "multimodal",
    caseId: isGeminiLive
      ? "multimodal.gemini-generate.audio_realtime_ws"
      : "multimodal.audio_realtime_ws",
    title: isGeminiLive
      ? "[gemini-generate/live] Gemini Live bidirectional WebSocket session probe"
      : "[audio] Realtime bidirectional WebSocket session probe",
    protocol: isGeminiLive ? "gemini-generate" : "openai-chat",
    driver: "raw",
    model: rtModel,
    estimatedTokens: 0,
    estimatedFixedUsd: 0.005,
    run: async (ctx) => {
      const res = await callRealtimeWebSocketProbe({
        baseUrl: ctx.proxyBaseUrl,
        apiKey: ctx.apiKey,
        protocol: ctx.protocol,
        authScheme: ctx.authScheme,
        model: rtModel,
        timeoutMs: ctx.timeoutMs ?? 8000,
        signal: ctx.signal,
      });
      if (res.connected) {
        ctx.recordFixedCall?.(rtModel, 0.005);
      }
      const assertions: AssertionResult[] = [
        {
          id: "realtime_ws",
          ruleId: "LC-MM-001",
          name: "Realtime WebSocket handshake and bidirectional event exchange",
          passed:
            res.connected &&
            res.messagesReceived >= 1 &&
            !res.error &&
            !res.eventTypes.includes("error") &&
            !res.eventTypes.includes("non-json"),
          severity: "error",
          expected: "connected + >=1 server event",
          actual:
            res.error ??
            `connected=${res.connected}, events=${res.eventTypes.join(",")}`,
          message:
            res.error ??
            `Received ${res.messagesReceived} WS event(s), ttft=${Math.round(res.ttftMs ?? 0)}ms`,
        },
      ];
      return {
        status: deriveStatusFromAssertions(assertions),
        ruleId: "LC-MM-001",
        assertions,
        ttftMs: res.ttftMs,
        metrics: res,
      };
    },
  };
}
