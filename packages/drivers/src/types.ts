import type {
  AuthScheme,
  CaseTrajectoryArtifact,
  DriverAvailability,
  DriverId,
  DriverKind,
  ImageGenerationOptions,
  LongTaskTemplate,
  ProtocolId,
  ThinkingEffort,
  UsageMetrics,
} from "@llmcheck/spec";
import type {
  NormalizedRequest,
  NormalizedResponse,
} from "@llmcheck/protocols";

export type { DriverAvailability };

export interface AgentStepRecord {
  readonly stepIndex: number;
  readonly action: string;
  readonly toolCallsCount: number;
  readonly toolCallsJsonValid?: boolean;
  readonly thinkingSignaturePreserved?: boolean;
  readonly durationMs: number;
  readonly usage: UsageMetrics;
  readonly ok: boolean;
  readonly summary: string;
  readonly error?: string;
}

export interface LongTaskSpec {
  readonly template: LongTaskTemplate;
  readonly steps: number;
  readonly contextPressureTokens: number;
  readonly maxTokens?: number;
  readonly thinkingEnabled: boolean;
  readonly thinkingEffort: ThinkingEffort;
  readonly thinkingBudgetTokens: number;
  readonly stepTimeoutMs: number;
}

export interface LongTaskResult {
  readonly completed: boolean;
  readonly stepsExecuted: number;
  readonly targetSteps: number;
  readonly steps: AgentStepRecord[];
  readonly objectivePassed: boolean;
  readonly objectiveSummary: string;
  readonly totalUsage: UsageMetrics;
  readonly totalDurationMs: number;
  readonly artifact?: CaseTrajectoryArtifact;
  readonly error?: string;
}

export interface DriverExecutionContext {
  readonly runId: string;
  readonly caseId: string;
  readonly protocol: ProtocolId;
  readonly proxyBaseUrl: string;
  readonly apiKey: string;
  readonly authScheme?: AuthScheme;
  readonly model: string;
  readonly sandboxesDir?: string;
  readonly stallThresholdMs?: number;
  readonly signal: AbortSignal;
  readonly onStep?: (step: AgentStepRecord) => void;
}

export type ImagePrompt = Pick<
  ImageGenerationOptions,
  "size" | "quality" | "timeoutMs"
> & { prompt: string };

export interface ExecutionDriver {
  readonly id: DriverId;
  readonly kind: DriverKind;
  readonly supportedProtocols: readonly ProtocolId[];
  checkAvailability(): Promise<DriverAvailability>;
  executePrompt(
    ctx: DriverExecutionContext,
    req: NormalizedRequest,
  ): Promise<NormalizedResponse>;
  generateImage?(
    ctx: DriverExecutionContext,
    params: ImagePrompt,
  ): Promise<{
    statusCode: number;
    bytes?: Uint8Array;
    usage?: UsageMetrics;
    returnedModel?: string;
    quality?: string;
    error?: string;
  }>;
  executeLongTask?(
    ctx: DriverExecutionContext,
    task: LongTaskSpec,
  ): Promise<LongTaskResult>;
}
