import type { AssertionResult, ProtocolId } from "@llmcheck/spec";
import { parseJsonObject } from "@llmcheck/protocols";
import { isPlainRecord, stripMarkdownFence } from "../helpers/json-extract.ts";
import { createUsageTracker, sendRaw } from "../helpers/raw-client.ts";
import {
  deriveStatusFromAssertions,
  type SuiteCaseDefinition,
} from "../types.ts";
import { AUDIT_PAYLOAD_SCHEMA, AUDIT_REPORT_V2_SCHEMA } from "./fixtures.ts";

export function buildStructuredOutputCase(params: {
  protocol: ProtocolId;
  model: string;
}): SuiteCaseDefinition {
  const { protocol, model } = params;
  return {
    suiteId: "protocol",
    caseId: `protocol.${protocol}.structured_output`,
    title: `[${protocol}] Structured JSON Schema & max_tokens finish_reason`,
    protocol,
    driver: "raw",
    model,
    estimatedTokens: 240,
    run: async (ctx) => {
      const tracker = createUsageTracker(ctx);
      const jsonResp = await tracker.send(
        {
          messages: [
            {
              role: "user",
              content:
                'Return a JSON object with {"status":"ok","score":99,"tags":["relay","probe"]}.',
            },
          ],
          responseJsonSchema: AUDIT_PAYLOAD_SCHEMA,
          maxTokens: ctx.plan.modelParams?.maxTokens ?? 512,
          temperature: ctx.plan.modelParams?.temperature,
        },
        { timeoutMs: ctx.timeoutMs ?? 45_000 },
      );

      const parsed = parseJsonObject(stripMarkdownFence(jsonResp.text));
      const schemaValid = Boolean(
        parsed &&
        typeof parsed.status === "string" &&
        typeof parsed.score === "number" &&
        Number.isFinite(parsed.score) &&
        Array.isArray(parsed.tags) &&
        parsed.tags.every((t) => typeof t === "string"),
      );

      const truncResp = await tracker.send(
        {
          messages: [
            {
              role: "user",
              content:
                "Write a detailed 500-word essay explaining TCP congestion control from start to finish.",
            },
          ],
          maxTokens: ctx.protocol === "openai-responses" ? 16 : 12,
          temperature: ctx.plan.modelParams?.temperature,
        },
        { timeoutMs: 30_000 },
      );

      const assertions: AssertionResult[] = [
        {
          id: "structured_json",
          name: "Structured JSON output complies with schema",
          passed: jsonResp.ok && schemaValid,
          severity: "error",
          expected: "valid JSON with status/score/tags",
          actual: jsonResp.text.slice(0, 120),
          message: schemaValid
            ? "Structured JSON output parsed and matched schema"
            : "Output did not match requested JSON schema",
        },
        {
          id: "finish_reason_length",
          name: "Truncation maps accurately to length/max_tokens finish_reason",
          passed: truncResp.ok && truncResp.finishReason === "length",
          severity: "error",
          expected: "length (max_tokens / MAX_TOKENS)",
          actual: `${truncResp.finishReason ?? "missing"} (raw=${truncResp.rawFinishReason ?? "n/a"})`,
          message:
            truncResp.finishReason === "length"
              ? `Correctly reported truncation (${truncResp.rawFinishReason})`
              : `Finish reason mis-mapped on max_tokens truncation: got ${truncResp.rawFinishReason ?? "none"}`,
        },
      ];

      return {
        status: deriveStatusFromAssertions(assertions),
        ruleId: "LC-PROTO-004",
        assertions,
        waterfall: jsonResp.waterfall,
        diagnostics: [
          jsonResp.diagnostic,
          truncResp.ok && truncResp.finishReason === "length"
            ? undefined
            : truncResp.diagnostic,
        ].filter((d): d is NonNullable<typeof d> => Boolean(d)),
        usage: tracker.usage(),
      };
    },
  };
}

export function buildStructuredOutputDeepCase(params: {
  protocol: ProtocolId;
  model: string;
}): SuiteCaseDefinition {
  const { protocol, model } = params;
  return {
    suiteId: "protocol",
    caseId: `protocol.${protocol}.structured_output_deep`,
    title: `[${protocol}] Streaming deep Structured JSON Schema (nested objects, enum, nullable & typed arrays)`,
    protocol,
    driver: "raw",
    model,
    estimatedTokens: 320,
    run: async (ctx) => {
      const resp = await sendRaw(
        ctx,
        {
          messages: [
            {
              role: "user",
              content:
                'Return a JSON object strictly matching audit_report_v2: {"severity":"low","note":null,"metadata":{"region":"us-east-1","retries":2},"checks":[{"id":"tls","passed":true},{"id":"sse","passed":true}]}.',
            },
          ],
          responseJsonSchema: AUDIT_REPORT_V2_SCHEMA,
          stream: true,
          maxTokens: ctx.plan.modelParams?.maxTokens ?? 512,
          temperature: ctx.plan.modelParams?.temperature,
        },
        { timeoutMs: ctx.timeoutMs ?? 45_000 },
      );

      const parsed = parseJsonObject(stripMarkdownFence(resp.text));
      const meta = isPlainRecord(parsed?.metadata) ? parsed.metadata : null;
      const checks = Array.isArray(parsed?.checks) ? parsed.checks : null;
      const deepSchemaValid = Boolean(
        parsed &&
        ["low", "medium", "high"].includes(String(parsed.severity)) &&
        (parsed.note === null || typeof parsed.note === "string") &&
        meta &&
        typeof meta.region === "string" &&
        typeof meta.retries === "number" &&
        Number.isInteger(meta.retries) &&
        checks &&
        checks.length >= 1 &&
        checks.every(
          (c) =>
            isPlainRecord(c) &&
            typeof c.id === "string" &&
            typeof c.passed === "boolean",
        ),
      );
      const streamClean = Boolean(
        resp.ok &&
        resp.streamValidation?.isEventStream &&
        !resp.streamValidation.utf8Corrupted,
      );

      const assertions: AssertionResult[] = [
        {
          id: "deep_structured_json_schema",
          ruleId: "LC-PROTO-009",
          name: "Streaming nested JSON Schema (enum + anyOf/nullable + array items) complies strictly",
          passed: resp.ok && deepSchemaValid,
          severity: "error",
          expected:
            "valid JSON matching audit_report_v2 (enum, nullable, nested object, typed array)",
          actual: resp.ok ? resp.text.slice(0, 140) : `HTTP ${resp.statusCode}`,
          message: deepSchemaValid
            ? "Nested streaming JSON Schema parsed and passed all field/enum/nullable checks"
            : `Deep JSON Schema validation failed (HTTP ${resp.statusCode})`,
        },
        {
          id: "deep_structured_stream_clean",
          ruleId: "LC-PROTO-009",
          name: "Structured output streamed cleanly over SSE",
          passed: streamClean,
          severity: "warning",
          expected: "valid text/event-stream without UTF-8 corruption",
          actual: resp.streamValidation
            ? `sse=${resp.streamValidation.isEventStream}, frames=${resp.streamValidation.frameCount}`
            : `HTTP ${resp.statusCode}`,
          message: streamClean
            ? `Streamed structured output cleanly in ${resp.streamValidation?.frameCount ?? 0} SSE frame(s)`
            : "Structured output stream did not return clean SSE framing",
        },
      ];

      return {
        status: deriveStatusFromAssertions(assertions),
        ruleId: "LC-PROTO-009",
        assertions,
        usage: resp.usage,
        waterfall: resp.waterfall,
        diagnostics: resp.diagnostic ? [resp.diagnostic] : [],
        metrics: { deepSchemaValid, streamClean },
      };
    },
  };
}
