import { z } from "zod";

export const ProtocolIdSchema = z.enum([
  "openai-chat",
  "openai-responses",
  "anthropic-messages",
  "gemini-generate",
]);
export type ProtocolId = z.infer<typeof ProtocolIdSchema>;

export const ALL_PROTOCOLS: readonly ProtocolId[] = [
  "openai-chat",
  "openai-responses",
  "anthropic-messages",
  "gemini-generate",
] as const;

export const DriverIdSchema = z.enum([
  "raw",
  "openai-sdk",
  "anthropic-sdk",
  "gemini-sdk",
  "pi-agent",
  "claude-agent-sdk",
  "codex-sdk",
  "codebuddy-sdk",
]);
export type DriverId = z.infer<typeof DriverIdSchema>;

export const DRIVER_SUPPORTED_PROTOCOLS: Record<
  DriverId,
  readonly ProtocolId[]
> = {
  raw: ALL_PROTOCOLS,
  "openai-sdk": ["openai-chat", "openai-responses"],
  "anthropic-sdk": ["anthropic-messages"],
  "gemini-sdk": ["gemini-generate"],
  "pi-agent": ALL_PROTOCOLS,
  "claude-agent-sdk": ["anthropic-messages"],
  "codex-sdk": ["openai-responses"],
  "codebuddy-sdk": ["openai-chat"],
};

export function isScenarioDriver(id: DriverId) {
  return (
    id === "raw" ||
    id === "openai-sdk" ||
    id === "anthropic-sdk" ||
    id === "gemini-sdk"
  );
}

export const CURSOR_PROTOCOL = {
  "codex-sdk": "openai-responses",
  "claude-agent-sdk": "anthropic-messages",
  "pi-agent": "openai-responses",
} as const satisfies Partial<Record<DriverId, ProtocolId>>;
export type CursorDriver = keyof typeof CURSOR_PROTOCOL;
export function isCursorDriver(id: DriverId): id is CursorDriver {
  return Object.hasOwn(CURSOR_PROTOCOL, id);
}

export function driverSupportsProtocol(
  driver: DriverId,
  protocol: ProtocolId,
): boolean {
  return DRIVER_SUPPORTED_PROTOCOLS[driver].includes(protocol);
}

export const HttpUrlSchema = z.url().refine(
  (value) => {
    try {
      const u = new URL(value);
      return u.protocol === "http:" || u.protocol === "https:";
    } catch {
      return false;
    }
  },
  { message: "URL must use http:// or https:// protocol" },
);

export const DriverKindSchema = z.enum(["raw", "core-sdk", "agent-sdk"]);
export type DriverKind = z.infer<typeof DriverKindSchema>;

export const SuiteIdSchema = z.enum([
  "scenario",
  "protocol",
  "negative",
  "prompt-integrity",
  "thinking",
  "usage",
  "fingerprint",
  "long-context",
  "capability",
  "safety",
  "long-task",
  "multimodal",
  "embeddings",
  "stability",
]);
export type SuiteId = z.infer<typeof SuiteIdSchema>;

export const ALL_SUITES: readonly SuiteId[] = SuiteIdSchema.options;

export const PresetIdSchema = z.enum([
  "smoke",
  "standard",
  "forensic",
  "eval",
  "stress",
  "full",
]);
export type PresetId = z.infer<typeof PresetIdSchema>;

export const ModalityIdSchema = z.enum([
  "image-vision",
  "multi-image-vision",
  "document-pdf",
  "audio-input",
  "image-gen",
  "image-edit",
  "audio-stt",
  "audio-tts",
  "video-gen",
  "audio-realtime",
]);
export type ModalityId = z.infer<typeof ModalityIdSchema>;

export const ThinkingEffortSchema = z.enum([
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
]);
export type ThinkingEffort = z.infer<typeof ThinkingEffortSchema>;

export const AuthSchemeSchema = z.enum([
  "bearer",
  "x-api-key",
  "api-key",
  "x-goog-api-key",
  "query-key",
]);
export type AuthScheme = z.infer<typeof AuthSchemeSchema>;

export const CursorTemplateSchema = z.enum(["cursor-chain", "inventory-sum"]);
export type CursorTemplate = z.infer<typeof CursorTemplateSchema>;
export function isCursorTemplate(
  value: string | undefined,
): value is CursorTemplate {
  return value === "cursor-chain" || value === "inventory-sum";
}
export const LongTaskTemplateSchema = z.enum([
  ...CursorTemplateSchema.options,
  "deterministic-chain",
  "parallel-tools",
  "long-output",
  "thinking-debug",
  "repo-bugfix",
]);
export type LongTaskTemplate = z.infer<typeof LongTaskTemplateSchema>;

export const TraceModeSchema = z.enum(["compact", "full"]);
export type TraceMode = z.infer<typeof TraceModeSchema>;

export const RubricProfileIdSchema = z.enum([
  "strict-official",
  "relay-production",
  "dev-relaxed",
]);
export type RubricProfileId = z.infer<typeof RubricProfileIdSchema>;

export const RESPONSES_MIN_OUTPUT_TOKENS = 16;

// https://platform.claude.com/docs/en/agents-and-tools/tool-use/define-tools
const NO_FORCED_TOOL_RE =
  /^claude-(?:(?:opus|sonnet)-5[.-][56]|(?:mythos|fable)-5[.-][12])(?:$|-|:)/i;
export function supportsForcedMessagesTool(
  model: string,
  thinking: boolean,
): boolean {
  return (
    !NO_FORCED_TOOL_RE.test(model.trim()) &&
    (!thinking || usesAdaptiveThinking(model))
  );
}

const ADAPTIVE_THINKING_RE =
  /^claude-(?:opus|sonnet|haiku|fable|mythos)-(?:5(?:[.-]\d)?|[6-9][.-]\d)(?:$|-|:)/i;

export function usesAdaptiveThinking(model: string): boolean {
  return ADAPTIVE_THINKING_RE.test(model.trim());
}

/**
 * Returns true for Claude models whose Anthropic Messages API deprecates/rejects
 * explicit sampling parameters (`temperature` / `top_p`), such as Claude 4.7 Opus
 * and Claude 5.x+ adaptive-thinking models.
 */
export function omitsSamplingTemperature(model: string): boolean {
  return (
    usesAdaptiveThinking(model) ||
    /^claude-opus-4[.-]7(?:$|-|:)/i.test(model.trim())
  );
}
