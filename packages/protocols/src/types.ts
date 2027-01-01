import type {
  AuthScheme,
  ErrorDiagnostic,
  LatencyWaterfall,
  ProtocolId,
  ThinkingEffort,
  UsageMetrics,
} from "@llmcheck/spec";

export interface NormalizedToolCall {
  id: string;
  name: string;
  argumentsRaw: string;
  argumentsParsed?: Record<string, unknown>;
  jsonValid: boolean;
  thoughtSignature?: string;
  syntheticId?: boolean;
  missingCallId?: boolean;
}

export interface NormalizedContentPart {
  type:
    | "text"
    | "image_base64"
    | "image_url"
    | "audio_base64"
    | "document_base64"
    | "video_base64"
    | "thinking"
    | "redacted_thinking";
  text?: string;
  mimeType?: string;
  data?: string;
  url?: string;
  filename?: string;
  signature?: string;
}

export interface NormalizedBuiltInTool {
  type: "web_search" | "code_execution" | "file_search";
  vectorStoreIds?: string[];
}

export interface NormalizedServerToolUse {
  type: string;
  id?: string;
  name?: string;
  status?: string;
}

export interface NormalizedCitation {
  url?: string;
  title?: string;
  citedText?: string;
}

export type AnthropicThinkingReplayBlock =
  | { type: "thinking"; thinking: string; signature: string }
  | { type: "redacted_thinking"; data: string };

export interface NormalizedMessage {
  role: "user" | "assistant" | "tool";
  content: string | NormalizedContentPart[];
  toolCalls?: NormalizedToolCall[];
  toolCallId?: string;
  toolName?: string;
  toolIsError?: boolean;
  thinkingText?: string;
  thinkingSignature?: string;
  redactedThinking?: string;
  anthropicThinkingBlocks?: AnthropicThinkingReplayBlock[];
  geminiParts?: Record<string, unknown>[];
  encryptedReasoning?: { id?: string; encryptedContent: string };
}

export interface NormalizedToolDefinition {
  strict?: boolean;
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface NormalizedRequest {
  readonly protocol: ProtocolId;
  readonly model: string;
  readonly system?: string;
  readonly systemRole?: "system" | "developer";
  readonly messages: NormalizedMessage[];
  readonly tools?: NormalizedToolDefinition[];
  readonly builtInTools?: NormalizedBuiltInTool[];
  readonly toolChoice?: "auto" | "none" | "required" | { name: string };
  readonly parallelToolCalls?: boolean;
  readonly timeoutMs?: number;
  readonly stream?: boolean;
  readonly maxTokens?: number;
  readonly maxTokensField?: "auto" | "max_tokens" | "max_completion_tokens";
  readonly temperature?: number;
  readonly topP?: number;
  readonly seed?: number;
  readonly stop?: string[];
  readonly frequencyPenalty?: number;
  readonly presencePenalty?: number;
  readonly n?: number;
  readonly serviceTier?: string;
  readonly responseJsonSchema?: {
    name: string;
    schema: Record<string, unknown>;
  };
  readonly logprobs?: boolean;
  readonly topLogprobs?: number;
  readonly thinking?: {
    enabled: boolean;
    budgetTokens?: number;
    effort?: ThinkingEffort;
    includeThoughts?: boolean;
  };
  readonly promptCache?: boolean;
  readonly promptCacheKey?: string;
  readonly store?: boolean;
  readonly previousResponseId?: string;
  /** Complete earlier turns. Opts into one SDK recovery after a missing reference. */
  readonly previousResponseHistory?: NormalizedMessage[];
  readonly authScheme?: AuthScheme;
  readonly headers?: Record<string, string>;
  readonly extraBody?: Record<string, unknown>;
}

export interface StreamValidationSummary {
  isEventStream: boolean;
  frameCount: number;
  hasEndMarker: boolean;
  stateTransitionsValid: boolean;
  stateViolations: string[];
  utf8Corrupted: boolean;
  invalidJsonFrames: number;
  toolCallJsonBroken: boolean;
  abortedEarly: boolean;
}

export interface TokenLogprobEntry {
  token: string;
  logprob: number;
  topLogprobs?: Array<{ token: string; logprob: number }>;
}

export interface NormalizedResponse {
  protocol: ProtocolId;
  statusCode: number;
  ok: boolean;
  responseId?: string;
  echoedModel?: string;
  systemFingerprint?: string;
  text: string;
  /** Explicit model refusal, kept separate from answer text. */
  refusal?: string;
  thinkingText?: string;
  thinkingSignature?: string;
  geminiParts?: Record<string, unknown>[];
  redactedThinking?: string;
  anthropicThinkingBlocks?: AnthropicThinkingReplayBlock[];
  encryptedReasoning?: { id?: string; encryptedContent: string };
  toolCalls: NormalizedToolCall[];
  serverToolUses?: NormalizedServerToolUse[];
  citations?: NormalizedCitation[];
  finishReason?:
    "stop" | "length" | "tool_calls" | "content_filter" | "unknown";
  rawFinishReason?: string;
  usage: UsageMetrics;
  logprobs?: TokenLogprobEntry[];
  streamValidation?: StreamValidationSummary;
  errorBody?: unknown;
  rawBodyText: string;
  headers: Record<string, string>;
  ttfbMs?: number;
  ttftMs?: number;
  totalMs: number;
  waterfall?: LatencyWaterfall;
  diagnostic?: ErrorDiagnostic;
  aborted: boolean;
}
