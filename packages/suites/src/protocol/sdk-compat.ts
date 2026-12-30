import type { AssertionResult, DriverId, ProtocolId } from "@llmcheck/spec";
import { parseJsonObject } from "@llmcheck/protocols";
import { waitForWireWithTimeout } from "../helpers/assertions.ts";
import { stripMarkdownFence } from "../helpers/json-extract.ts";
import { createUsageTracker } from "../helpers/raw-client.ts";
import {
  deriveStatusFromAssertions,
  type SuiteCaseDefinition,
} from "../types.ts";
import { AUDIT_PAYLOAD_SCHEMA, WEATHER_TOOL } from "./fixtures.ts";

/**
 * Deep official Core SDK compatibility case (streaming SSE, streaming tool call,
 * and structured JSON Schema) for openai-sdk, anthropic-sdk, and gemini-sdk.
 */
export function buildSdkDeepCompatCase(params: {
  protocol: ProtocolId;
  driver: DriverId;
  model: string;
}): SuiteCaseDefinition {
  const { protocol, driver, model } = params;
  return {
    suiteId: "protocol",
    caseId: `protocol.${protocol}.${driver}.sdk_deep`,
    title: `[${protocol}/${driver}] Official SDK deep compatibility (stream + tools + schema)`,
    protocol,
    driver,
    model,
    estimatedTokens: 500,
    run: async (ctx) => {
      const execDriver = ctx.driverRegistry.get(ctx.driverId);
      const tracker = createUsageTracker(ctx);
      const baseCtx = {
        runId: ctx.runId,
        caseId: ctx.caseId,
        protocol: ctx.protocol,
        proxyBaseUrl: ctx.proxyBaseUrl,
        apiKey: ctx.apiKey,
        authScheme: ctx.authScheme,
        model: ctx.model,
        signal: ctx.signal,
      };

      // 1. Official SDK streaming text + wire SSE validation
      const wiresBeforeStream = ctx.getWireExchanges().length;
      const streamResp = await execDriver.executePrompt(baseCtx, {
        protocol: ctx.protocol,
        model: ctx.model,
        authScheme: ctx.authScheme,
        messages: [
          {
            role: "user",
            content: "请用中文简短回复并包含“中转接口流式测试通过🚀”。",
          },
        ],
        maxTokens: ctx.plan.modelParams?.maxTokens ?? 256,
        temperature: ctx.plan.modelParams?.temperature,
        stream: true,
        ...(ctx.timeoutMs !== undefined ? { timeoutMs: ctx.timeoutMs } : {}),
      });
      const streamWire = streamResp.ok
        ? await waitForWireWithTimeout(ctx, wiresBeforeStream, 1500)
        : ctx.getWireExchanges().slice(wiresBeforeStream).at(-1);
      tracker.record(streamResp.usage);
      const streamWireValid = Boolean(
        streamWire &&
        streamWire.sseStats?.isEventStream &&
        streamWire.sseStats.utf8ReplacementCount === 0 &&
        streamWire.sseStats.invalidJsonFrames === 0 &&
        (ctx.protocol !== "openai-chat" || streamWire.sseStats.hasDoneSentinel),
      );

      // 2. Official SDK streaming tool call
      const toolResp = await execDriver.executePrompt(baseCtx, {
        protocol: ctx.protocol,
        model: ctx.model,
        authScheme: ctx.authScheme,
        messages: [
          {
            role: "user",
            content: "Call get_weather(city='Tokyo') right now.",
          },
        ],
        tools: [WEATHER_TOOL],
        maxTokens: ctx.plan.modelParams?.maxTokens ?? 256,
        stream: true,
        ...(ctx.timeoutMs !== undefined ? { timeoutMs: ctx.timeoutMs } : {}),
      });
      tracker.record(toolResp.usage);
      const toolOk =
        toolResp.ok &&
        toolResp.toolCalls.length >= 1 &&
        toolResp.toolCalls.every((tc) => tc.jsonValid);

      // 3. Official SDK structured JSON Schema output
      const schemaResp = await execDriver.executePrompt(baseCtx, {
        protocol: ctx.protocol,
        model: ctx.model,
        authScheme: ctx.authScheme,
        messages: [
          {
            role: "user",
            content:
              'Return a JSON object with {"status":"ok","score":99,"tags":["relay","probe"]}.',
          },
        ],
        responseJsonSchema: AUDIT_PAYLOAD_SCHEMA,
        maxTokens: ctx.plan.modelParams?.maxTokens ?? 256,
        stream: false,
        ...(ctx.timeoutMs !== undefined ? { timeoutMs: ctx.timeoutMs } : {}),
      });
      tracker.record(schemaResp.usage);
      const parsed = parseJsonObject(stripMarkdownFence(schemaResp.text));
      const schemaOk = Boolean(
        schemaResp.ok &&
        parsed &&
        typeof parsed.status === "string" &&
        typeof parsed.score === "number" &&
        Array.isArray(parsed.tags),
      );

      const assertions: AssertionResult[] = [
        {
          id: "sdk_stream_ok",
          ruleId: "LC-PROTO-008",
          name: `${driver} streaming SSE response succeeds cleanly`,
          passed:
            streamResp.ok &&
            streamResp.text.trim().length > 0 &&
            streamWireValid,
          severity: "error",
          expected: "HTTP 2xx SSE stream with valid text and UTF-8",
          actual: `ok=${streamResp.ok}, status=${streamResp.statusCode}, textLen=${streamResp.text.length}, wireValid=${streamWireValid}`,
          message:
            streamResp.ok &&
            streamResp.text.trim().length > 0 &&
            streamWireValid
              ? `${driver} streamed ${streamResp.text.length} chars cleanly`
              : `${driver} streaming failed (HTTP ${streamResp.statusCode})`,
        },
        {
          id: "sdk_stream_tools_ok",
          ruleId: "LC-PROTO-008",
          name: `${driver} streaming tool calls assemble into valid JSON`,
          passed: toolOk,
          severity: "error",
          expected: ">=1 valid tool call via official SDK stream",
          actual: `ok=${toolResp.ok}, calls=${toolResp.toolCalls.length}`,
          message: toolOk
            ? `${driver} received ${toolResp.toolCalls.length} valid tool call(s)`
            : `${driver} streaming tool call failed (HTTP ${toolResp.statusCode}, calls=${toolResp.toolCalls.length})`,
        },
        {
          id: "sdk_structured_output_ok",
          ruleId: "LC-PROTO-008",
          name: `${driver} structured JSON Schema output complies with schema`,
          passed: schemaOk,
          severity: "error",
          expected: "valid JSON object matching status/score/tags schema",
          actual: schemaResp.ok
            ? schemaResp.text.slice(0, 100)
            : `HTTP ${schemaResp.statusCode}`,
          message: schemaOk
            ? `${driver} returned schema-compliant JSON`
            : `${driver} structured output failed (HTTP ${schemaResp.statusCode})`,
        },
      ];

      return {
        status: deriveStatusFromAssertions(assertions),
        ruleId: "LC-PROTO-008",
        assertions,
        ttftMs: streamResp.ok ? streamResp.ttftMs : undefined,
        usage: tracker.usage(),
        metrics: {
          driver,
          streamTextLen: streamResp.text.length,
          toolCallCount: toolResp.toolCalls.length,
          schemaOk,
        },
      };
    },
  };
}
