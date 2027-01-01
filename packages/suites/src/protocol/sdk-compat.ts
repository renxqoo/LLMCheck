import type { AssertionResult, DriverId, ProtocolId } from "@llmcheck/spec";
import type { NormalizedRequest } from "@llmcheck/protocols";
import {
  describeRefusal,
  streamWireFailure,
  structuredOutputFailure,
  waitForWireWithTimeout,
} from "../helpers/assertions.ts";
import { validateJsonSchemaSubset } from "../rules/rule-evaluator.ts";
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

      async function sendStream(
        content: string,
        options: Pick<NormalizedRequest, "temperature" | "tools">,
      ) {
        const before = ctx.getWireExchanges().length;
        const response = await execDriver.executePrompt(baseCtx, {
          protocol: ctx.protocol,
          model: ctx.model,
          authScheme: ctx.authScheme,
          messages: [{ role: "user", content }],
          maxTokens: ctx.plan.modelParams?.maxTokens ?? 256,
          stream: true,
          ...options,
          ...(ctx.timeoutMs !== undefined ? { timeoutMs: ctx.timeoutMs } : {}),
        });
        tracker.record(response.usage);
        const wireFailure = response.ok
          ? streamWireFailure(
              ctx.protocol,
              await waitForWireWithTimeout(ctx, before),
            )
          : `HTTP ${response.statusCode}`;
        const failure = wireFailure ?? describeRefusal(response);
        return { response, failure, wireValid: !wireFailure };
      }

      const {
        response: streamResp,
        failure: streamFailure,
        wireValid: streamWireValid,
      } = await sendStream("请用中文简短回复并包含“中转接口流式测试通过🚀”。", {
        temperature: ctx.plan.modelParams?.temperature,
      });
      const streamOk = !streamFailure && streamResp.text.trim().length > 0;

      const {
        response: toolResp,
        failure: toolFailure,
        wireValid: toolWireValid,
      } = await sendStream("Call get_weather(city='Tokyo') right now.", {
        tools: [WEATHER_TOOL],
      });
      const toolOk =
        !toolFailure &&
        toolResp.toolCalls.length >= 1 &&
        toolResp.toolCalls.every(
          (tc) =>
            tc.name === WEATHER_TOOL.name &&
            tc.jsonValid &&
            validateJsonSchemaSubset(
              tc.argumentsParsed,
              WEATHER_TOOL.parameters,
            ).length === 0,
        );

      // Official SDK structured JSON Schema output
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
      const schemaFailure = structuredOutputFailure(
        schemaResp,
        AUDIT_PAYLOAD_SCHEMA.schema,
      );
      const schemaOk = !schemaFailure;

      const assertions: AssertionResult[] = [
        {
          id: "sdk_stream_ok",
          ruleId: "LC-PROTO-008",
          name: `${driver} streaming SSE response succeeds cleanly`,
          passed: streamOk,
          severity: "error",
          expected: "HTTP 2xx SSE stream with valid text and UTF-8",
          actual: `ok=${streamResp.ok}, status=${streamResp.statusCode}, textLen=${streamResp.text.length}, wireValid=${streamWireValid}`,
          message: streamOk
            ? `${driver} streamed ${streamResp.text.length} chars cleanly`
            : `${driver} streaming failed (${streamFailure ?? "empty text"})`,
        },
        {
          id: "sdk_stream_tools_ok",
          ruleId: "LC-PROTO-008",
          name: `${driver} streaming tool calls assemble into valid JSON`,
          passed: toolOk,
          severity: "error",
          expected:
            ">=1 get_weather call with valid arguments via official SDK stream",
          actual: `ok=${toolResp.ok}, calls=${toolResp.toolCalls.length}, wireValid=${toolWireValid}`,
          message: toolOk
            ? `${driver} received ${toolResp.toolCalls.length} valid tool call(s)`
            : `${driver} streaming tool call failed (${toolFailure ?? "missing or invalid tool call"}, calls=${toolResp.toolCalls.length})`,
        },
        {
          id: "sdk_structured_output_ok",
          ruleId: "LC-PROTO-008",
          name: `${driver} structured JSON Schema output complies with schema`,
          passed: schemaOk,
          severity: "error",
          expected: "valid JSON object matching status/score/tags schema",
          actual: schemaResp.ok
            ? (schemaResp.refusal ?? schemaFailure ?? schemaResp.text).slice(
                0,
                100,
              )
            : `HTTP ${schemaResp.statusCode}`,
          message: schemaFailure ?? `${driver} returned schema-compliant JSON`,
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
