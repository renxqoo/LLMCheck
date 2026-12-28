import type {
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
  readonly driverRegistry: DriverRegistry;
  readonly fingerprintRegistry: FingerprintProfileRegistry;
  readonly signal: AbortSignal;
  readonly onStep?: (step: AgentStepRecord) => void;
  readonly recordUsage?: (model: string, usage: UsageMetrics) => void;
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
  readonly caseId: string;
  readonly title: string;
  readonly protocol: ProtocolId;
  readonly driver: DriverId;
  readonly model: string;
  readonly estimatedTokens: number;
  readonly totalSteps?: number;
  readonly estimatedOutputTokens?: number;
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
