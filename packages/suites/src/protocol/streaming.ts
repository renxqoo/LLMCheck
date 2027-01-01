import type { AssertionResult, ProtocolId } from "@llmcheck/spec";
import { executeAbortableStreamProbe } from "@llmcheck/protocols";
import {
  describeRefusal,
  waitForWireWithTimeout,
} from "../helpers/assertions.ts";
import { sendRaw } from "../helpers/raw-client.ts";
import {
  deriveStatusFromAssertions,
  type SuiteCaseDefinition,
} from "../types.ts";
import { STREAMING_CJK_PROMPT } from "./fixtures.ts";

export function buildStreamingCase(params: {
  protocol: ProtocolId;
  model: string;
}): SuiteCaseDefinition {
  const { protocol, model } = params;
  return {
    suiteId: "protocol",
    caseId: `protocol.${protocol}.streaming`,
    title: `[${protocol}] SSE streaming lifecycle, UTF-8 & usage`,
    protocol,
    driver: "raw",
    model,
    estimatedTokens: 220,
    run: async (ctx) => {
      const resp = await sendRaw(
        ctx,
        {
          messages: [{ role: "user", content: STREAMING_CJK_PROMPT }],
          maxTokens: ctx.plan.modelParams?.maxTokens ?? 1024,
          temperature: ctx.plan.modelParams?.temperature,
          stream: true,
        },
        { timeoutMs: ctx.timeoutMs ?? 45_000 },
      );

      const sv = resp.streamValidation;
      const refusal = describeRefusal(resp);
      const wires = ctx.getWireExchanges();
      const lastWire = wires[wires.length - 1];
      const maxItl = resp.ok
        ? (lastWire?.timings.maxItlMs ?? resp.waterfall?.maxItlMs)
        : undefined;
      const maxStallAllowed = ctx.rubric.thresholds.maxStallMs;
      const clientGap = resp.waterfall?.maxItlMs;
      const visibleGap = resp.waterfall?.maxVisibleGapMs;
      const phase = resp.waterfall?.maxEventGapPhase;
      // When the largest SSE gap happened purely BEFORE the first visible output token
      // (prefill wait after control frames) or AFTER the last visible output token (tail
      // wait before [DONE]/message_stop) and visible output gaps were measured, evaluate
      // mid-stream smoothness on visibleGap instead of misclassifying control-frame waits.
      const nonMidStreamGap =
        (phase === "before_output" || phase === "after_output") &&
        visibleGap !== undefined;
      const maxGap = nonMidStreamGap
        ? visibleGap
        : Math.max(maxItl ?? 0, clientGap ?? 0, visibleGap ?? 0);
      const phaseLabel =
        phase &&
        {
          before_output: "before first output",
          during_output: "during output",
          after_output: "after last output",
          no_output: "without visible output",
        }[phase];
      const gaps = [
        `SSE event gap ${clientGap ?? maxItl ?? 0}ms${phaseLabel ? " " + phaseLabel : ""}`,
        `visible output gap ${visibleGap === undefined ? "n/a" : visibleGap + "ms"}`,
        ...(maxItl !== undefined &&
        clientGap !== undefined &&
        maxItl > clientGap
          ? [`proxy event gap ${maxItl}ms`]
          : []),
      ].join(", ");
      const fakeStream = Boolean(resp.waterfall?.fakeStreamingDetected);
      const streamReceivedFrames = Boolean(
        resp.ok && sv?.isEventStream && (resp.waterfall?.frameCount ?? 0) > 0,
      );

      const assertions: AssertionResult[] = [
        {
          id: "sse_content_type",
          ruleId: "LC-STREAM-002",
          name: "Returned text/event-stream",
          passed: Boolean(resp.ok && sv?.isEventStream),
          severity: "critical",
          expected: "HTTP 2xx with text/event-stream",
          actual: !resp.ok
            ? `HTTP ${resp.statusCode}`
            : sv?.isEventStream
              ? "text/event-stream"
              : "non-stream response",
          message: !resp.ok
            ? `Streaming request failed with HTTP ${resp.statusCode}`
            : sv?.isEventStream
              ? `Received ${sv.frameCount} SSE frames`
              : "Server ignored stream=true and returned non-SSE response",
        },
        {
          id: "sse_lifecycle",
          ruleId: "LC-STREAM-002",
          name: "Strict SSE lifecycle & terminal marker",
          passed: Boolean(
            resp.ok && sv?.stateTransitionsValid && sv?.hasEndMarker,
          ),
          severity: "error",
          expected: "valid event sequence + end sentinel",
          actual:
            sv?.stateViolations.join("; ") ||
            (resp.ok ? "valid" : `HTTP ${resp.statusCode}`),
          message:
            resp.ok && sv?.stateTransitionsValid && sv?.hasEndMarker
              ? "SSE lifecycle events and end sentinel verified"
              : `SSE violations: ${sv?.stateViolations.join("; ") || (!resp.ok ? `HTTP ${resp.statusCode}` : "missing end marker")}`,
        },
        {
          id: "stream_non_empty_text",
          ruleId: "LC-STREAM-002",
          name: "Non-empty visible assistant text streamed",
          passed: resp.ok && !refusal && resp.text.trim().length > 0,
          severity: "error",
          expected: "non-empty visible streamed text",
          actual: resp.ok
            ? (resp.refusal?.slice(0, 80) ??
              refusal ??
              (resp.text.trim().slice(0, 80) || "<empty>"))
            : `HTTP ${resp.statusCode}`,
          message:
            refusal ??
            (resp.ok && resp.text.trim().length > 0
              ? `Streamed ${resp.text.length} visible chars`
              : resp.ok && resp.thinkingText
                ? "Stream contained only reasoning tokens with zero visible output (increase max_tokens)"
                : "Stream produced zero visible text"),
        },
        {
          id: "utf8_integrity",
          ruleId: "LC-STREAM-002",
          name: "Multi-byte UTF-8 integrity across chunk splits",
          passed: Boolean(resp.ok && sv?.isEventStream && !sv.utf8Corrupted),
          severity: "error",
          expected: "valid UTF-8 bytes in the stream",
          actual: !resp.ok
            ? `HTTP ${resp.statusCode}`
            : !sv?.isEventStream
              ? "non-stream response"
              : sv.utf8Corrupted
                ? "invalid UTF-8 byte sequence"
                : "clean UTF-8",
          message:
            !resp.ok || !sv?.isEventStream
              ? "Cannot verify UTF-8 stream integrity without an HTTP 2xx SSE stream"
              : sv.utf8Corrupted
                ? "Corrupted multi-byte UTF-8 character detected across SSE frames"
                : "Chinese/emoji UTF-8 characters reassembled cleanly",
        },
        {
          id: "anti_fake_streaming",
          ruleId: "LC-STREAM-002",
          name: "Real incremental streaming (anti-buffered fake streaming)",
          passed: streamReceivedFrames && !fakeStream,
          severity: "error",
          formula: "frameCount > 0 && !fakeStreamingDetected",
          threshold: "incremental chunks",
          observedValue: !streamReceivedFrames
            ? `no stream frames (HTTP ${resp.statusCode})`
            : fakeStream
              ? `buffered (${resp.waterfall?.frameCount ?? 0} frames, ${resp.waterfall?.avgCharsPerFrame ?? 0} chars/frame)`
              : `${resp.waterfall?.frameCount ?? 0} frames`,
          expected: "true incremental SSE delivery",
          actual: !streamReceivedFrames
            ? `HTTP ${resp.statusCode} (0 frames)`
            : fakeStream
              ? "buffered fake streaming detected"
              : "incremental",
          message: !streamReceivedFrames
            ? `Cannot verify incremental streaming (HTTP ${resp.statusCode}, 0 content frames)`
            : fakeStream
              ? "Relay buffered the response and flushed it in bulk (fake streaming — check proxy_buffering / X-Accel-Buffering)"
              : `Incremental streaming verified (${resp.waterfall?.frameCount ?? 0} frames, maxITL=${maxItl ?? 0}ms)`,
        },
        {
          id: "stream_smoothness",
          ruleId: "LC-STREAM-002",
          name: `SSE and visible output gaps <= ${maxStallAllowed}ms`,
          passed: streamReceivedFrames && maxGap <= maxStallAllowed,
          severity: "warning",
          formula:
            "frameCount > 0 && max(proxyEventGapMs, clientEventGapMs, maxVisibleGapMs) <= rubric.maxStallMs",
          threshold: `<= ${maxStallAllowed}ms`,
          observedValue: streamReceivedFrames ? maxGap : "n/a",
          expected: `<= ${maxStallAllowed}ms`,
          actual: streamReceivedFrames ? gaps : "n/a",
          message: !streamReceivedFrames
            ? `No streamed frames available to measure gaps (HTTP ${resp.statusCode})`
            : `${gaps} (${maxGap <= maxStallAllowed ? "within" : "exceeds"} ${maxStallAllowed}ms budget)`,
        },
        {
          id: "stream_usage",
          ruleId: "LC-STREAM-002",
          name: "Streaming usage reporting",
          passed:
            resp.ok &&
            (resp.usage.outputTokens !== undefined ||
              resp.usage.inputTokens !== undefined),
          severity: "warning",
          expected: "usage present in final SSE chunk",
          actual: JSON.stringify(resp.usage),
          message:
            resp.usage.outputTokens !== undefined
              ? `Stream usage reported: in=${resp.usage.inputTokens}, out=${resp.usage.outputTokens}`
              : "Missing token usage in streaming response",
        },
      ];

      return {
        status: deriveStatusFromAssertions(assertions),
        ruleId: "LC-STREAM-002",
        assertions,
        ttftMs: resp.ok
          ? (resp.waterfall?.ttftMs ?? lastWire?.timings.ttftMs ?? resp.ttftMs)
          : undefined,
        maxItlMs: nonMidStreamGap ? visibleGap : maxItl,
        tps: resp.ok ? resp.waterfall?.decodeTps : undefined,
        usage: resp.usage,
        waterfall: resp.waterfall,
        diagnostics: resp.diagnostic ? [resp.diagnostic] : [],
        metrics: {
          frameCount: sv?.frameCount ?? 0,
          hasEndMarker: sv?.hasEndMarker ?? false,
          fakeStreamingDetected: fakeStream,
          textPreview: resp.text.slice(0, 80),
        },
      };
    },
  };
}

export function buildStreamAbortCase(params: {
  protocol: ProtocolId;
  model: string;
}): SuiteCaseDefinition {
  const { protocol, model } = params;
  return {
    suiteId: "protocol",
    caseId: `protocol.${protocol}.stream_abort`,
    title: `[${protocol}] Mid-stream client Abort handling`,
    protocol,
    driver: "raw",
    model,
    estimatedTokens: 80,
    run: async (ctx) => {
      const wiresBefore = ctx.getWireExchanges().length;
      const res = await executeAbortableStreamProbe(
        ctx.proxyBaseUrl,
        ctx.apiKey,
        {
          protocol: ctx.protocol,
          model: ctx.model,
          authScheme: ctx.authScheme,
          messages: [
            {
              role: "user",
              content: "Count slowly from 1 to 200 with explanations.",
            },
          ],
          maxTokens: 512,
          stream: true,
        },
        1,
        ctx.signal,
        ctx.timeoutMs,
      );

      const proxyWire = await waitForWireWithTimeout(ctx, wiresBefore, 1500);
      const proxyObservedAbort = Boolean(
        proxyWire &&
        (proxyWire.sseStats?.abortedByClient ||
          proxyWire.sseStats?.abortedMidStream ||
          proxyWire.statusCode === 499 ||
          (ctx.protocol === "openai-chat" &&
            proxyWire.sseStats &&
            !proxyWire.sseStats.hasDoneSentinel)),
      );

      const assertions: AssertionResult[] = [
        {
          id: "abort_clean",
          ruleId: "LC-STREAM-005",
          name: "Client mid-stream cancel terminates cleanly",
          passed: res.abortedCleanly && res.chunksReceived >= 1,
          severity: "warning",
          expected: "received >=1 chunk and cancelled cleanly",
          actual: `status=${res.statusCode}, chunks=${res.chunksReceived}, elapsed=${Math.round(res.elapsedMs)}ms`,
          message: res.abortedCleanly
            ? `Stream aborted cleanly after ${res.chunksReceived} chunk(s) in ${Math.round(res.elapsedMs)}ms`
            : "Could not confirm clean mid-stream abort",
        },
        {
          id: "abort_proxy_teardown",
          ruleId: "LC-STREAM-005",
          name: "Proxy observed upstream stream teardown before completion",
          passed: proxyObservedAbort,
          severity: "warning",
          expected:
            "wire proxy finalized and recorded abortedByClient/abortedMidStream",
          actual: proxyWire
            ? `abortedByClient=${Boolean(proxyWire.sseStats?.abortedByClient)}, abortedMidStream=${Boolean(proxyWire.sseStats?.abortedMidStream)}, status=${proxyWire.statusCode ?? "n/a"}, chunks=${proxyWire.timings.chunkCount}`
            : "proxy wire not finalized within 1500ms (upstream may still be streaming)",
          message: proxyObservedAbort
            ? "Wire proxy confirmed upstream stream stopped after client cancellation"
            : proxyWire
              ? "Upstream stream completed without recording proxy abort teardown"
              : "Wire proxy did not finalize cancelled stream within 1500ms",
        },
      ];
      return {
        status: deriveStatusFromAssertions(assertions),
        ruleId: "LC-STREAM-005",
        assertions,
        metrics: { ...res, proxyObservedAbort },
      };
    },
  };
}
