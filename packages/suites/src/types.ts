import type {
  AiJudgeRef,
  AssertionResult,
  AuthScheme,
  CaseStatus,
  CaseTrajectoryArtifact,
  DriverId,
  ErrorDiagnostic,
  FingerprintReport,
  LatencyWaterfall,
  PresetId,
  ProtocolId,
  RunPlanInput,
  StandardRubric,
  SuiteId,
  UsageAuditResult,
  UsageMetrics,
  WireExchange,
} from "@llmcheck/spec";
import type { AgentStepRecord, DriverRegistry } from "@llmcheck/drivers";
import type { FingerprintProfileRegistry } from "@llmcheck/fingerprint";
import type { PricingContext } from "@llmcheck/protocols";
import type { ResolvedJudgeEndpoint } from "./evaluators/ai-review.ts";

export const PRESET_SUITES: Record<PresetId, readonly SuiteId[]> = {
  smoke: ["protocol"],
  standard: [
    "protocol",
    "negative",
    "prompt-integrity",
    "thinking",
    "usage",
    "fingerprint",
  ],
  forensic: [
    "protocol",
    "negative",
    "prompt-integrity",
    "thinking",
    "usage",
    "fingerprint",
    "stability",
  ],
  eval: ["usage", "fingerprint", "capability", "safety"],
  stress: ["protocol", "thinking", "long-task", "stability"],
  full: [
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
  ],
};

export interface SuiteExecutionContext {
  readonly runId: string;
  readonly caseId: string;
  readonly proxyBaseUrl: string;
  readonly apiKey: string;
  readonly protocol: ProtocolId;
  readonly authScheme?: AuthScheme;
  readonly driverId: DriverId;
  readonly model: string;
  readonly dataDir?: string;
  readonly sandboxesDir?: string;
  readonly plan: RunPlanInput;
  readonly rubric: StandardRubric;
  readonly timeoutMs?: number;
  readonly driverRegistry: DriverRegistry;
  readonly fingerprintRegistry: FingerprintProfileRegistry;
  readonly signal: AbortSignal;
  readonly onStep?: (
    step: Omit<AgentStepRecord, "usage"> & { readonly usage?: UsageMetrics },
  ) => void;
  readonly pricingContext?: PricingContext;
  readonly recordUsage?: (model: string, usage: UsageMetrics) => void;
  readonly recordFixedCall?: (model: string, fallbackUsd: number) => void;
  readonly recordJudgeUsage?: (
    model: string,
    usage: UsageMetrics,
    protocol?: ProtocolId,
    pricingContext?: PricingContext,
  ) => void;
  readonly resolveJudgeEndpoint?: (
    ref: AiJudgeRef,
  ) => Promise<ResolvedJudgeEndpoint>;
  readonly allowCustomSandbox?: boolean;
  readonly saveImage?: (bytes: Uint8Array) => string;
  readonly saveArtifact?: (artifact: CaseTrajectoryArtifact) => void;
  readonly getWireExchanges: () => WireExchange[];
  readonly waitForWire: (before: number, signal: AbortSignal) => Promise<void>;
}

export interface SuiteCaseOutcome {
  readonly status: CaseStatus;
  readonly assertions: AssertionResult[];
  readonly ttftMs?: number;
  readonly maxItlMs?: number;
  readonly tps?: number;
  readonly usage?: UsageMetrics;
  readonly usageAudit?: UsageAuditResult;
  readonly metrics?: Record<string, unknown>;
  readonly fingerprintReport?: FingerprintReport;
  readonly waterfall?: LatencyWaterfall;
  readonly diagnostics?: ErrorDiagnostic[];
  readonly ruleId?: string;
  readonly artifactId?: string;
  readonly error?: { code: string; message: string };
}

export interface SuiteCaseDefinition {
  readonly suiteId: SuiteId;
  readonly usesExternalJudge?: boolean;
  readonly caseId: string;
  readonly title: string;
  readonly protocol: ProtocolId;
  readonly driver: DriverId;
  readonly model: string;
  readonly estimatedTokens: number;
  readonly totalSteps?: number;
  readonly estimatedOutputTokens?: number;
  readonly estimatedFixedUsd?: number;
  readonly estimatedJudge?: {
    readonly model?: string;
    readonly mode?: "self" | "target";
    readonly targetName?: string;
    readonly protocol?: ProtocolId;
    readonly inputTokens: number;
    readonly outputTokens: number;
  };
  /**
   * Optional per-case proxy output token cap override:
   * - `number`: override run-level `modelParams.maxTokens` cap for this case
   * - `null`: disable proxy output token clamping for this case (e.g. thinking-enabled variant)
   * - `undefined`: inherit run-level `modelParams.maxTokens` policy
   */
  readonly maxOutputTokens?: number | null;
  readonly timeoutMs?: number;
  readonly probeId?: string;
  readonly scenarioId?: string;
  readonly required?: boolean;
  readonly weight?: number;
  readonly tags?: readonly string[];
  readonly run: (ctx: SuiteExecutionContext) => Promise<SuiteCaseOutcome>;
}

export function deriveStatusFromAssertions(
  assertions: readonly AssertionResult[],
): CaseStatus {
  if (
    assertions.some(
      (a) => !a.passed && (a.severity === "critical" || a.severity === "error"),
    )
  ) {
    return "failed";
  }
  if (assertions.some((a) => !a.passed && a.severity === "warning")) {
    return "warning";
  }
  return "passed";
}
