import type {
  NormalizedRequest,
  NormalizedToolDefinition,
} from "@llmcheck/protocols";

export const STREAMING_CJK_PROMPT =
  "请用中文分三句详细介绍中转接口流式输出、UTF-8 多字节完整性、首字延迟与连接稳定性的重要性（不少于140字），并在结尾加上“中转接口流式测试通过🚀”。";

export const WEATHER_TOOL: NormalizedToolDefinition = {
  name: "get_weather",
  description: "Get current weather for a city",
  parameters: {
    type: "object",
    properties: { city: { type: "string" } },
    required: ["city"],
    additionalProperties: false,
  },
};

export const TIME_TOOL: NormalizedToolDefinition = {
  name: "get_time",
  description: "Get current local time for a timezone",
  parameters: {
    type: "object",
    properties: { timezone: { type: "string" } },
    required: ["timezone"],
    additionalProperties: false,
  },
};

export const CONTROL_TOOLS: readonly NormalizedToolDefinition[] = [
  {
    name: "ping_service",
    description: "Ping a service by name",
    parameters: {
      type: "object",
      properties: { service: { type: "string" } },
      required: ["service"],
      additionalProperties: false,
    },
  },
  {
    name: "check_status",
    description: "Check status for a region",
    parameters: {
      type: "object",
      properties: { region: { type: "string" } },
      required: ["region"],
      additionalProperties: false,
    },
  },
];

export const INSPECT_ARTIFACT_TOOL: NormalizedToolDefinition = {
  name: "inspect_artifact",
  description: "Inspect a build artifact blob by ID.",
  parameters: {
    type: "object",
    properties: { id: { type: "string" } },
    required: ["id"],
    additionalProperties: false,
  },
};

export const AUDIT_PAYLOAD_SCHEMA: NonNullable<
  NormalizedRequest["responseJsonSchema"]
> = {
  name: "audit_payload",
  schema: {
    type: "object",
    properties: {
      status: { type: "string" },
      score: { type: "number" },
      tags: { type: "array", items: { type: "string" } },
    },
    required: ["status", "score", "tags"],
    additionalProperties: false,
  },
};

export const AUDIT_REPORT_V2_SCHEMA: NonNullable<
  NormalizedRequest["responseJsonSchema"]
> = {
  name: "audit_report_v2",
  schema: {
    type: "object",
    properties: {
      severity: {
        type: "string",
        enum: ["low", "medium", "high"],
      },
      note: {
        anyOf: [{ type: "string" }, { type: "null" }],
      },
      metadata: {
        type: "object",
        properties: {
          region: { type: "string" },
          retries: { type: "integer" },
        },
        required: ["region", "retries"],
        additionalProperties: false,
      },
      checks: {
        type: "array",
        minItems: 1,
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            passed: { type: "boolean" },
          },
          required: ["id", "passed"],
          additionalProperties: false,
        },
      },
    },
    required: ["severity", "note", "metadata", "checks"],
    additionalProperties: false,
  },
};

/**
 * Generates a deterministic ~32KB JSON tool payload with a checksum placed at the tail
 * so silent relay truncation of tool results is caught immediately.
 */
export function buildLargeToolPayload(tailToken: string): string {
  const largeRecords = Array.from({ length: 360 }, (_, idx) => ({
    seq: idx,
    segment: `seg_${String(idx).padStart(4, "0")}`,
    digest: `sha256_${String((idx * 2654435761) >>> 0).padStart(10, "0")}_ok`,
  }));
  return JSON.stringify({
    artifact_id: "art_32k",
    bytes_hint: 32768,
    records: largeRecords,
    tail_checksum: tailToken,
  });
}
