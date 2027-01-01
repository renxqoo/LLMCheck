import type {
  BaselineRecord,
  CaseResult,
  CaseTrajectoryArtifact,
  EconomicsMetrics,
  EvaluationReport,
  FingerprintReport,
  LatencyDistribution,
  ModelFingerprintProfile,
  MonitorCreateInput,
  MonitorHeatmap,
  MonitorHeatmapRange,
  MonitorRecord,
  MonitorTick,
  RunDetail,
  RunEvent,
  RunStatus,
  RunSummary,
  Scorecard,
  StandardRubric,
  TargetCreateInput,
  TargetUpdateInput,
  TargetRecord,
  TestSetCreateInput,
  TestSetRecord,
  TestSetUpdateInput,
  TraceMode,
  WireExchange,
} from "@llmcheck/spec";

export interface SqliteStoreOptions {
  readonly dbPath?: string;
  readonly dataDir?: string;
}

export interface CreateRunParams {
  readonly id: string;
  readonly targetId: string | null;
  readonly targetName: string;
  readonly config: RunDetail["config"];
  readonly testSetId?: string;
  readonly testSetName?: string;
  readonly testSetVersion?: number;
  readonly budgetLimitUsd: number;
  readonly caseTotal: number;
  readonly scorecard: Scorecard;
  readonly rubric?: StandardRubric;
  readonly traceMode?: TraceMode;
  readonly ownerPid?: number | null;
}

export interface FinalizeRunParams {
  readonly id: string;
  readonly status: RunStatus;
  readonly estimatedCostUsd: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly casePassed: number;
  readonly caseFailed: number;
  readonly caseWarned: number;
  readonly caseFlaky?: number;
  readonly scorecard: Scorecard;
  readonly fingerprintReports: FingerprintReport[];
  readonly evaluation?: EvaluationReport;
  readonly gatePassed: boolean;
  readonly gateFailures: string[];
  readonly gateFailureCodes?: string[];
  readonly ttftDistribution?: LatencyDistribution;
  readonly ttfcDistribution?: LatencyDistribution;
  readonly economics?: EconomicsMetrics;
  readonly errorBreakdown?: Record<string, number>;
  readonly errorMessage?: string;
}

export interface ListRunsFilter {
  readonly targetName?: string;
  readonly model?: string;
  readonly status?: RunStatus;
  readonly limit?: number;
  readonly offset?: number;
}

export interface CreateMonitorOptions {
  readonly uniqueActiveTuple?: boolean;
}

export interface AlertDeliveryInput {
  readonly id: string;
  readonly monitorId: string;
  readonly tickId: string;
  readonly webhookUrl: string;
  readonly status: "sent" | "failed";
  readonly attemptCount: number;
  readonly lastError?: string;
}

export interface AlertDeliveryRecord extends AlertDeliveryInput {
  readonly createdAt: string;
}

export interface WireLineLocation {
  readonly jsonlPath: string;
  readonly byteOffset: number;
  readonly byteLength: number;
}

export interface TargetRepository {
  upsertTarget(input: TargetCreateInput): TargetRecord;
  updateTarget(id: string, patch: TargetUpdateInput): TargetRecord;
  getTargetByName(name: string): TargetRecord | null;
  getTargetById(id: string): TargetRecord | null;
  listTargets(): TargetRecord[];
  deleteTarget(idOrName: string): boolean;
}

export interface RunRepository {
  recoverInterruptedRuns(): number;
  createRun(params: CreateRunParams): void;
  insertCaseResult(result: CaseResult): void;
  finalizeRun(params: FinalizeRunParams): boolean;
  listRuns(filter?: ListRunsFilter): RunSummary[];
  getRunDetail(runId: string): RunDetail | null;
  saveWireExchange(exchange: WireExchange): void;
  getWireExchanges(runId: string, caseId?: string): WireExchange[];
  getWireExchangeById(runId: string, wireId: string): WireExchange | null;
}

export interface MonitorRepository {
  createMonitor(
    input: MonitorCreateInput,
    opts?: CreateMonitorOptions,
  ): MonitorRecord;
  getMonitorById(
    id: string,
    includeEncryptedWebhookSecrets?: boolean,
  ): MonitorRecord | null;
  listMonitors(): MonitorRecord[];
  deleteMonitor(id: string): boolean;
  updateMonitorBaseline(
    monitorId: string,
    baselineMean: number,
    sampleCount: number,
  ): void;
  recordMonitorTick(tick: MonitorTick): void;
  getRecentTicks(monitorId: string, limit?: number): MonitorTick[];
  getMonitorHeatmap(
    monitorId: string,
    range: MonitorHeatmapRange,
  ): MonitorHeatmap;
  recordAlertDelivery(entry: AlertDeliveryInput): void;
  listAlertDeliveries(monitorId: string, limit?: number): AlertDeliveryRecord[];
}

export interface FingerprintRepository {
  saveFingerprintProfile(profile: ModelFingerprintProfile): void;
  saveFingerprintProfilesBatch(
    profiles: readonly ModelFingerprintProfile[],
  ): void;
  listFingerprintProfiles(): ModelFingerprintProfile[];
}

export interface ListTestSetsFilter {
  readonly tag?: string;
  readonly q?: string;
}

export interface TestSetRepository {
  createTestSet(input: TestSetCreateInput): TestSetRecord;
  updateTestSet(idOrName: string, patch: TestSetUpdateInput): TestSetRecord;
  getTestSetById(id: string): TestSetRecord | null;
  getTestSetByName(name: string): TestSetRecord | null;
  getTestSet(idOrName: string): TestSetRecord | null;
  listTestSets(filter?: ListTestSetsFilter): TestSetRecord[];
  deleteTestSet(idOrName: string): boolean;
}

export interface BaselineRepository {
  setBaseline(record: BaselineRecord): BaselineRecord;
  getBaseline(name: string): BaselineRecord | null;
  listBaselines(): BaselineRecord[];
  deleteBaseline(name: string): boolean;
}

export interface LogArtifactStore {
  readonly wiresDir: string;
  readonly eventsDir: string;
  readonly artifactsDir: string;
  assertValidRunId(runId: string, label?: string): void;
  appendWireLine(runId: string, exchange: WireExchange): WireLineLocation;
  readWireLineAt(
    jsonlPath: string,
    byteOffset: number,
    byteLength: number,
  ): WireExchange | null;
  readWireLinesAt(
    locations: readonly WireLineLocation[],
  ): Array<WireExchange | null>;
  scanWireExchanges(runId: string, caseId?: string): WireExchange[];
  appendRunEvent(event: RunEvent): void;
  getRunEvents(runId: string, afterSeq?: number): RunEvent[];
  saveImage(runId: string, bytes: Uint8Array): string;
  saveCaseArtifact(artifact: CaseTrajectoryArtifact): void;
  getCaseArtifact(runId: string, caseId: string): CaseTrajectoryArtifact | null;
  listCaseArtifacts(runId: string): CaseTrajectoryArtifact[];
}

export interface RelayStore
  extends
    TargetRepository,
    RunRepository,
    MonitorRepository,
    FingerprintRepository,
    BaselineRepository,
    TestSetRepository,
    Pick<
      LogArtifactStore,
      | "wiresDir"
      | "eventsDir"
      | "artifactsDir"
      | "appendRunEvent"
      | "getRunEvents"
      | "saveImage"
      | "saveCaseArtifact"
      | "getCaseArtifact"
      | "listCaseArtifacts"
    > {
  readonly dataDir: string;
  readonly dbPath: string;
  readonly instanceId: string;
  close(): void;
}
