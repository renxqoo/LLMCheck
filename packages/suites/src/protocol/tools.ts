import type { AssertionResult, ProtocolId } from "@llmcheck/spec";
import { assistantMessage } from "@llmcheck/protocols";
import { createUsageTracker, sendRaw } from "../helpers/raw-client.ts";
import {
  deriveStatusFromAssertions,
  type SuiteCaseDefinition,
} from "../types.ts";
import {
  buildLargeToolPayload,
  INSPECT_ARTIFACT_TOOL,
  TIME_TOOL,
  WEATHER_TOOL,
} from "./fixtures.ts";

export function buildParallelToolsCase(params: {
  protocol: ProtocolId;
  model: string;
}): SuiteCaseDefinition {
  const { protocol, model } = params;
  return {
    suiteId: "protocol",
    caseId: `protocol.${protocol}.parallel_tools`,
    title: `[${protocol}] Streaming parallel tool calls & JSON integrity`,
    protocol,
    driver: "raw",
    model,
    estimatedTokens: 350,
    run: async (ctx) => {
      const resp = await sendRaw(
        ctx,
        {
          messages: [
            {
              role: "user",
              content:
                "Call BOTH get_weather(city='Tokyo') and get_time(timezone='Asia/Tokyo') right now in parallel.",
            },
          ],
          tools: [WEATHER_TOOL, TIME_TOOL],
          stream: true,
          maxTokens: ctx.plan.modelParams?.maxTokens ?? 512,
          temperature: ctx.plan.modelParams?.temperature,
        },
        { timeoutMs: ctx.timeoutMs ?? 45_000 },
      );

      const allJsonValid =
        resp.toolCalls.length > 0 && resp.toolCalls.every((tc) => tc.jsonValid);
      const assertions: AssertionResult[] = [
        {
          id: "tool_invoked",
          name: "Tool calls emitted",
          passed: resp.ok && resp.toolCalls.length >= 1,
          severity: "error",
          expected: ">=1 tool call (ideally 2 parallel)",
          actual: `${resp.toolCalls.length} tool call(s): ${resp.toolCalls.map((t) => t.name).join(", ")}`,
          message:
            resp.toolCalls.length >= 2
              ? `Emitted ${resp.toolCalls.length} parallel tool calls`
              : resp.toolCalls.length === 1
                ? "Emitted 1 tool call (sequential)"
                : "No tool calls returned",
        },
        {
          id: "tool_json_valid",
          name: "Streaming tool call arguments form valid JSON",
          passed: allJsonValid,
          severity: "critical",
          expected: "100% valid JSON arguments",
          actual: resp.toolCalls
            .map((tc) => `${tc.name}:${tc.jsonValid ? "ok" : tc.argumentsRaw}`)
            .join(" | "),
          message: allJsonValid
            ? "All tool call JSON arguments parsed cleanly"
            : "Detected corrupted or fragmented tool call JSON arguments",
        },
      ];

      return {
        status: deriveStatusFromAssertions(assertions),
        ruleId: "LC-PROTO-003",
        assertions,
        ttftMs: resp.ok ? resp.ttftMs : undefined,
        usage: resp.usage,
        waterfall: resp.waterfall,
        diagnostics: resp.diagnostic ? [resp.diagnostic] : [],
        metrics: { toolCallCount: resp.toolCalls.length },
      };
    },
  };
}

export function buildBuiltInToolsCase(params: {
  protocol: ProtocolId;
  model: string;
}): SuiteCaseDefinition {
  const { protocol, model } = params;
  return {
    suiteId: "protocol",
    caseId: `protocol.${protocol}.builtin_tools`,
    title: `[${protocol}] Native server-side built-in tool (web_search) compatibility`,
    protocol,
    driver: "raw",
    model,
    estimatedTokens: 320,
    run: async (ctx) => {
      if (ctx.plan.protocolOptions?.testBuiltInTools === false) {
        return {
          status: "skipped",
          ruleId: "LC-PROTO-007",
          assertions: [
            {
              id: "builtin_tools_enabled",
              ruleId: "LC-PROTO-007",
              name: "Built-in tools probe enabled",
              passed: true,
              severity: "info",
              message:
                "Skipped because protocolOptions.testBuiltInTools === false",
            },
          ],
        };
      }
      const resp = await sendRaw(
        ctx,
        {
          messages: [
            {
              role: "user",
              content:
                "Use web search if available and state in one short sentence what HTTP status code 200 means.",
            },
          ],
          builtInTools: [{ type: "web_search" }],
          maxTokens: 256,
          stream: false,
        },
        { timeoutMs: ctx.timeoutMs ?? 45_000 },
      );

      const noServerCrash =
        resp.statusCode < 500 &&
        !(resp.statusCode >= 200 && resp.statusCode < 300 && resp.errorBody);
      const serverToolCount = resp.serverToolUses?.length ?? 0;
      const citationCount = resp.citations?.length ?? 0;
      const observedBuiltInEvidence =
        resp.ok && (serverToolCount > 0 || citationCount > 0);

      const assertions: AssertionResult[] = [
        {
          id: "builtin_tool_no_crash",
          ruleId: "LC-PROTO-007",
          name: "Built-in web_search payload does not crash gateway (no 5xx / 200 error-wrap)",
          passed: noServerCrash,
          severity: "error",
          expected: "clean 2xx or canonical 4xx rejection",
          actual: `HTTP ${resp.statusCode}${resp.errorBody ? " (error body)" : ""}`,
          message: noServerCrash
            ? `Gateway handled built-in tool declaration without 5xx crash (HTTP ${resp.statusCode})`
            : `Built-in tool declaration triggered HTTP ${resp.statusCode} crash or 200 wrapped error`,
        },
        {
          id: "builtin_tool_supported",
          ruleId: "LC-PROTO-007",
          name: "Built-in web_search tool invoked or returned citations",
          passed: observedBuiltInEvidence,
          severity: "warning",
          expected: "HTTP 2xx with serverToolUses > 0 or citations > 0",
          actual: resp.ok
            ? `HTTP 200, text=${resp.text.length}c, serverTools=${serverToolCount}, citations=${citationCount}`
            : `HTTP ${resp.statusCode}: ${resp.rawBodyText.slice(0, 100)}`,
          message: observedBuiltInEvidence
            ? `Built-in web_search verified (serverTools=${serverToolCount}, citations=${citationCount})`
            : resp.ok
              ? "Endpoint returned HTTP 200 text without serverToolUses or citations — relay may have silently stripped web_search or model answered without searching"
              : `Built-in web_search not supported on this model/relay (HTTP ${resp.statusCode})`,
        },
      ];

      return {
        status: deriveStatusFromAssertions(assertions),
        ruleId: "LC-PROTO-007",
        assertions,
        waterfall: resp.waterfall,
        diagnostics: !noServerCrash && resp.diagnostic ? [resp.diagnostic] : [],
        usage: resp.usage,
        metrics: {
          statusCode: resp.statusCode,
          serverToolUseCount: resp.serverToolUses?.length ?? 0,
          citationCount: resp.citations?.length ?? 0,
        },
      };
    },
  };
}

export function buildToolErrorAndLargePayloadCase(params: {
  protocol: ProtocolId;
  model: string;
}): SuiteCaseDefinition {
  const { protocol, model } = params;
  return {
    suiteId: "protocol",
    caseId: `protocol.${protocol}.tool_error_and_large_payload`,
    title: `[${protocol}] Large 32KB tool payload integrity & tool is_error recovery turn`,
    protocol,
    driver: "raw",
    model,
    estimatedTokens: 9000,
    estimatedOutputTokens: 320,
    run: async (ctx) => {
      const tracker = createUsageTracker(ctx);
      const inspectTools = [INSPECT_ARTIFACT_TOOL];
      const userPrompt =
        "Call inspect_artifact(id='art_32k') and return the exact tail_checksum field from the returned JSON.";
      const t1 = await tracker.send(
        {
          messages: [{ role: "user", content: userPrompt }],
          tools: inspectTools,
          toolChoice: "required",
          maxTokens: 256,
          temperature: ctx.plan.modelParams?.temperature,
        },
        { timeoutMs: ctx.timeoutMs ?? 45_000 },
      );

      const tc1 = t1.toolCalls[0];
      const callId1 = tc1?.id ?? "call_art_32k";
      const assistantTurn = tc1
        ? assistantMessage(t1)
        : {
            role: "assistant" as const,
            content: "",
            toolCalls: [
              {
                id: callId1,
                name: "inspect_artifact",
                argumentsRaw: JSON.stringify({ id: "art_32k" }),
                argumentsParsed: { id: "art_32k" },
                jsonValid: true,
              },
            ],
          };

      const tailToken = "CHUNK_TAIL_7F3A";
      const largePayload = buildLargeToolPayload(tailToken);

      const t2Large = await tracker.send(
        {
          messages: [
            { role: "user", content: userPrompt },
            assistantTurn,
            {
              role: "tool",
              toolCallId: callId1,
              toolName: "inspect_artifact",
              content: largePayload,
            },
          ],
          tools: inspectTools,
          toolChoice: "none",
          maxTokens: 256,
          temperature: ctx.plan.modelParams?.temperature,
        },
        { timeoutMs: 60_000 },
      );
      const largeTailPreserved = t2Large.ok && t2Large.text.includes(tailToken);

      const fallbackToken = "RECOVER_91B";
      const t2Err = await tracker.send(
        {
          messages: [
            {
              role: "user",
              content:
                "Call inspect_artifact(id='art_32k'). If the tool returns an error with a fallback_code, report that exact fallback_code.",
            },
            assistantTurn,
            {
              role: "tool",
              toolCallId: callId1,
              toolName: "inspect_artifact",
              toolIsError: true,
              content: JSON.stringify({
                error: "E_UPSTREAM_TIMEOUT",
                retryable: true,
                fallback_code: fallbackToken,
              }),
            },
          ],
          tools: inspectTools,
          toolChoice: "none",
          maxTokens: 256,
          temperature: ctx.plan.modelParams?.temperature,
        },
        { timeoutMs: ctx.timeoutMs ?? 45_000 },
      );
      const errorRecoveryOk = t2Err.ok && t2Err.text.includes(fallbackToken);

      const assertions: AssertionResult[] = [
        {
          id: "large_tool_payload_preserved",
          ruleId: "LC-PROTO-010",
          name: `Large ${Math.round(largePayload.length / 1024)}KB role='tool' payload preserved without silent tail truncation`,
          passed: largeTailPreserved,
          severity: "error",
          expected: `HTTP 2xx referencing tail_checksum ${tailToken}`,
          actual: t2Large.ok
            ? t2Large.text.slice(0, 100)
            : `HTTP ${t2Large.statusCode}`,
          message: largeTailPreserved
            ? `Preserved full ${largePayload.length}-byte tool payload through relay`
            : `Large tool payload tail checksum ${tailToken} missing (HTTP ${t2Large.statusCode}) — relay may truncate tool outputs`,
        },
        {
          id: "tool_is_error_recovery",
          ruleId: "LC-PROTO-010",
          name: "Tool error result (is_error=true) passed cleanly for model recovery",
          passed: errorRecoveryOk,
          severity: "error",
          expected: `HTTP 2xx acknowledging fallback_code ${fallbackToken}`,
          actual: t2Err.ok
            ? t2Err.text.slice(0, 100)
            : `HTTP ${t2Err.statusCode}`,
          message: errorRecoveryOk
            ? "Tool error block forwarded cleanly and recovered by model"
            : `Tool error recovery failed (HTTP ${t2Err.statusCode})`,
        },
      ];

      return {
        status: deriveStatusFromAssertions(assertions),
        ruleId: "LC-PROTO-010",
        assertions,
        usage: tracker.usage(),
        metrics: {
          largePayloadBytes: largePayload.length,
          largeTailPreserved,
          errorRecoveryOk,
        },
      };
    },
  };
}
