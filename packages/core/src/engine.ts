import { readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DriverRegistry,
  type DriverAvailability,
  type OptionalModuleLoader,
} from "@llmcheck/drivers";
import {
  FingerprintProfileRegistry,
  type CalibrationProgressEvent,
} from "@llmcheck/fingerprint";
import {
  extractUsageFromWires,
  setDefaultTokenizersDir,
} from "@llmcheck/protocols";
import {
  ConcurrencySchema,
  LLMCheckError,
  type BaselineRecord,
  type BlindTestAnalysis,
  type BlindTestPacket,
  type BlindTestSubmit,
  type CalibrateInput,
  type CaseSpecCatalogEntry,
  type CaseTrajectoryArtifact,
  type DetectorBankStatus,
  type DetectorCheckRequest,
  type DetectorEnrollInput,
  type DetectorSyncInput,
  type LocalShellCommandInput,
  type LocalShellCommandOutput,
  type ModelFingerprintProfile,
  type MonitorCreateInput,
  type MonitorHeatmap,
  type MonitorHeatmapRange,
  type MonitorRecord,
  type MonitorTick,
  type PlannedRun,
  type ProfileBundle,
  type RunDetail,
  type RunDiffReport,
  type RunEvent,
  type RunRequest,
  type RunStatus,
  type RunSummary,
  type SequenceAnalyzeInput,
  type SequenceChallengeRequest,
  type SequenceChallengeSet,
  type SequenceDetectorAnalysis,
  type StandardRubric,
  type TargetCreateInput,
  type TargetSummary,
  type TargetUpdateInput,
  type TestSetCreateInput,
  type TestSetImportInput,
  type TestSetRecord,
  type TestSetSummary,
  type TestSetUpdateInput,
  type WireExchange,
} from "@llmcheck/spec";
import { STANDARD_RUBRICS, TEST_SPEC_CATALOG } from "@llmcheck/suites";
import { WireAuditProxy, buildRedactedCurl } from "@llmcheck/wire-proxy";
import { diffRunDetails } from "./scoring/scorecard.ts";
import type {
  CalibrationJobRecord,
  CalibrationJobStreamEvent,
} from "./services/calibration-job-manager.ts";
import { ConnectionResolver } from "./services/connection-resolver.ts";
import { DetectorService } from "./services/detector-service.ts";
import { MonitorService } from "./services/monitor-service.ts";
import { ProxySessionManager } from "./services/proxy-session.ts";
import {
  type RunHandle,
  RunOrchestrator,
} from "./services/run-orchestrator.ts";
import { TargetService } from "./services/target-service.ts";
import {
  TestSetService,
  type TestSetValidationReport,
} from "./services/test-set-service.ts";
import { SqliteStore } from "./storage.ts";
import type {
  AlertDeliveryRecord,
  CreateMonitorOptions,
  ListTestSetsFilter,
  SqliteStoreOptions,
} from "./storage/interfaces.ts";

export { extractUsageFromWires };
export type { RunHandle };

export interface EngineRuntimeInfo {
  readonly bunVersion: string;
  readonly dbPath: string;
  readonly dataDir: string;
  readonly sandboxesDir: string;
  readonly targetCount: number;
  readonly testSetCount: number;
  readonly maxConcurrentRuns?: number;
  readonly fingerprintProfileCount: number;
  readonly customSandboxEnabled: boolean;
}

export interface RelayAuditEngineOptions {
  readonly store?: SqliteStore;
  readonly storeOptions?: SqliteStoreOptions;
  readonly optionalDriverLoader?: OptionalModuleLoader;
  readonly maxConcurrentRuns?: number;
  readonly blockPrivateNetwork?: boolean;
  readonly allowEnvRefs?: boolean;
  readonly allowStoredEnvRefs?: boolean;
  readonly allowCustomSandbox?: boolean;
  readonly envPrefixAllowlist?: readonly string[];
  readonly onMonitorChange?: () => void;
}

function cleanupOrphanSandboxes(
  sandboxesDir: string,
  maxAgeMs = 3600_000,
): void {
  try {
    const now = Date.now();
    for (const entry of readdirSync(sandboxesDir)) {
      if (!entry.startsWith("llmcheck-sandbox-")) continue;
      const full = join(sandboxesDir, entry);
      try {
        if (now - statSync(full).mtimeMs > maxAgeMs) {
          rmSync(full, { recursive: true, force: true });
        }
      } catch {
        // ignore race
      }
    }
  } catch {
    // sandboxes dir may not exist yet
  }
}

export class RelayAuditEngine {
  readonly store: SqliteStore;
  readonly proxy: WireAuditProxy;
  readonly driverRegistry: DriverRegistry;
  readonly fingerprintRegistry: FingerprintProfileRegistry;
  readonly sandboxesDir: string;
  private readonly customSandboxEnabled: boolean;

  private readonly monitorChangeListeners = new Set<() => void>();
  private readonly proxySession: ProxySessionManager;
  private readonly targetService: TargetService;
  private readonly testSetService: TestSetService;
  private readonly runOrchestrator: RunOrchestrator;
  private readonly detectorService: DetectorService;
  private readonly monitorService: MonitorService;
  private disposePromise: Promise<void> | null = null;

  constructor(options: RelayAuditEngineOptions = {}) {
    const maxConcurrentRuns = ConcurrencySchema.optional().parse(
      options.maxConcurrentRuns,
    );
    this.store = options.store ?? new SqliteStore(options.storeOptions);
    setDefaultTokenizersDir(join(this.store.dataDir, "tokenizers"));
    const uid =
      typeof process.getuid === "function" ? process.getuid() : "local";
    this.sandboxesDir = join(tmpdir(), `llmcheck-sandboxes-${uid}`);
    this.store.recoverInterruptedRuns();
    cleanupOrphanSandboxes(this.sandboxesDir);

    this.proxy = new WireAuditProxy();
    this.driverRegistry = new DriverRegistry({
      optionalLoader: options.optionalDriverLoader,
    });
    this.fingerprintRegistry = new FingerprintProfileRegistry(
      this.store.listFingerprintProfiles(),
    );

    const blockPrivateNetwork = options.blockPrivateNetwork ?? false;
    const allowEnvRefs = options.allowEnvRefs ?? true;
    const allowStoredEnvRefs = options.allowStoredEnvRefs ?? true;
    if (options.onMonitorChange) {
      this.monitorChangeListeners.add(options.onMonitorChange);
    }

    const connectionResolver = new ConnectionResolver({
      store: this.store,
      allowEnvRefs,
      allowStoredEnvRefs,
      envPrefixAllowlist: options.envPrefixAllowlist,
    });

    this.proxySession = new ProxySessionManager({
      proxy: this.proxy,
      connectionResolver,
      maxConcurrentRuns,
      blockPrivateNetwork,
    });

    this.targetService = new TargetService({
      store: this.store,
      proxySession: this.proxySession,
      allowEnvRefs,
      onTargetDeleted: () => this.notifyMonitorChange(),
    });

    this.testSetService = new TestSetService(this.store);

    this.customSandboxEnabled =
      options.allowCustomSandbox ??
      process.env.LLMCHECK_ALLOW_CUSTOM_SANDBOX === "1";

    this.runOrchestrator = new RunOrchestrator({
      store: this.store,
      connectionResolver,
      proxySession: this.proxySession,
      testSetService: this.testSetService,
      driverRegistry: this.driverRegistry,
      fingerprintRegistry: this.fingerprintRegistry,
      sandboxesDir: this.sandboxesDir,
      allowEnvRefs,
      allowCustomSandbox: this.customSandboxEnabled,
    });

    this.detectorService = new DetectorService({
      store: this.store,
      fingerprintRegistry: this.fingerprintRegistry,
      proxySession: this.proxySession,
      allowEnvRefs,
    });

    this.monitorService = new MonitorService({
      store: this.store,
      testSetService: this.testSetService,
      connectionResolver,
      startRun: (input) => this.startRun(input),
      blockPrivateNetwork,
      onMonitorChange: () => this.notifyMonitorChange(),
    });
  }

  onMonitorChange(listener: () => void): () => void {
    this.monitorChangeListeners.add(listener);
    return () => this.monitorChangeListeners.delete(listener);
  }

  private notifyMonitorChange(): void {
    for (const fn of this.monitorChangeListeners) {
      try {
        fn();
      } catch {
        // isolate listener failure
      }
    }
  }

  /** Batch operations wait for shared capacity. Standalone launches fail fast. */
  whenAvailable<T>(
    signal: AbortSignal,
    launch: () => T | Promise<T>,
  ): Promise<T> {
    return this.proxySession.whenAvailable(signal, launch);
  }

  getRuntimeInfo(): EngineRuntimeInfo {
    return {
      bunVersion: Bun.version,
      dbPath: this.store.dbPath,
      dataDir: this.store.dataDir,
      sandboxesDir: this.sandboxesDir,
      targetCount: this.store.listTargets().length,
      testSetCount: this.store.listTestSets().length,
      maxConcurrentRuns: this.proxySession.maxConcurrentRuns,
      fingerprintProfileCount: this.fingerprintRegistry.list().length,
      customSandboxEnabled: this.customSandboxEnabled,
    };
  }

  // -------------------- CUSTOM TEST SETS --------------------

  listTestSets(
    filter?: ListTestSetsFilter & { includeTemplates?: boolean },
  ): TestSetRecord[] {
    return this.testSetService.list(filter);
  }

  listTestSetSummaries(
    filter?: ListTestSetsFilter & { includeTemplates?: boolean },
  ): TestSetSummary[] {
    return this.testSetService.listSummaries(filter);
  }

  getTestSet(idOrName: string): TestSetRecord | null {
    return this.testSetService.get(idOrName);
  }

  createTestSet(input: TestSetCreateInput): TestSetRecord {
    return this.testSetService.create(input);
  }

  updateTestSet(idOrName: string, patch: TestSetUpdateInput): TestSetRecord {
    return this.testSetService.update(idOrName, patch);
  }

  deleteTestSet(idOrName: string): boolean {
    return this.testSetService.delete(idOrName);
  }

  cloneTestSet(
    idOrName: string,
    opts?: { name?: string; title?: string },
  ): TestSetRecord {
    return this.testSetService.clone(idOrName, opts);
  }

  validateTestSet(candidate: unknown): TestSetValidationReport {
    return this.testSetService.validate(candidate);
  }

  importTestSet(input: TestSetImportInput): {
    record: TestSetRecord;
    importedCasesCount: number;
    created: boolean;
  } {
    return this.testSetService.import(input);
  }

  exportTestSet(
    idOrName: string,
    format: "yaml" | "json" = "yaml",
  ): { content: string; contentType: string; filename: string } {
    return this.testSetService.export(idOrName, format);
  }

  // -------------------- TARGETS & DRIVERS --------------------

  upsertTarget(
    input: TargetCreateInput,
    opts?: { allowEnvRefs?: boolean },
  ): TargetSummary {
    return this.targetService.upsertTarget(input, opts);
  }

  updateTarget(
    id: string,
    patch: TargetUpdateInput,
    opts?: { allowEnvRefs?: boolean },
  ): TargetSummary {
    return this.targetService.updateTarget(id, patch, opts);
  }

  listTargets(): TargetSummary[] {
    return this.targetService.listTargets();
  }

  deleteTarget(idOrName: string): boolean {
    return this.targetService.deleteTarget(idOrName);
  }

  discoverModels(
    raw: unknown,
    allowEnvRefs = false,
    signal?: AbortSignal,
  ): Promise<string[]> {
    return this.targetService.discoverModels(raw, allowEnvRefs, signal);
  }

  listDrivers(): Promise<DriverAvailability[]> {
    return this.driverRegistry.listAvailability();
  }

  // -------------------- FINGERPRINT, DETECTOR V3 & TOKENIZERS --------------------

  listFingerprintProfiles(): ModelFingerprintProfile[] {
    return this.detectorService.listFingerprintProfiles();
  }

  exportFingerprintProfiles(opts?: { customOnly?: boolean }): ProfileBundle {
    return this.detectorService.exportFingerprintProfiles(opts);
  }

  importFingerprintProfiles(
    raw: unknown,
    opts?: { allowOverwriteBuiltins?: boolean },
  ) {
    return this.detectorService.importFingerprintProfiles(raw, opts);
  }

  createBlindTestPacket(sessionId?: string): BlindTestPacket {
    return this.detectorService.createBlindTestPacket(sessionId);
  }

  analyzeBlindTest(submit: BlindTestSubmit): BlindTestAnalysis {
    return this.detectorService.analyzeBlindTest(submit);
  }

  calibrateFingerprint(
    input: CalibrateInput,
    opts?: {
      allowEnvRefs?: boolean;
      signal?: AbortSignal;
      onProgress?: (event: CalibrationProgressEvent) => void;
    },
  ): Promise<ModelFingerprintProfile> {
    return this.detectorService.calibrateFingerprint(input, opts);
  }

  startCalibrationJob(
    input: CalibrateInput,
    opts?: { allowEnvRefs?: boolean },
  ): CalibrationJobRecord {
    return this.detectorService.startCalibrationJob(input, opts);
  }

  listCalibrationJobs(): CalibrationJobRecord[] {
    return this.detectorService.listCalibrationJobs();
  }

  getCalibrationJob(id: string): CalibrationJobRecord | undefined {
    return this.detectorService.getCalibrationJob(id);
  }

  subscribeCalibrationJob(
    id: string,
    listener: (ev: CalibrationJobStreamEvent) => void,
  ): (() => void) | null {
    return this.detectorService.subscribeCalibrationJob(id, listener);
  }

  cancelCalibrationJob(id: string): CalibrationJobRecord | undefined {
    return this.detectorService.cancelCalibrationJob(id);
  }

  deleteCalibrationJob(id: string): boolean {
    return this.detectorService.deleteCalibrationJob(id);
  }

  clearCalibrationJobs(): number {
    return this.detectorService.clearCalibrationJobs();
  }

  getDetectorBankStatus(): DetectorBankStatus {
    return this.detectorService.getDetectorBankStatus();
  }

  listTokenizers() {
    return this.detectorService.listTokenizers();
  }

  syncTokenizers(params?: {
    slugs?: readonly string[];
    mirrorBaseUrl?: string;
    fetcher?: typeof fetch;
    signal?: AbortSignal;
  }) {
    return this.detectorService.syncTokenizers(params);
  }

  createSequenceChallenge(
    req?: SequenceChallengeRequest,
  ): Promise<SequenceChallengeSet> {
    return this.detectorService.createSequenceChallenge(req);
  }

  analyzeSequenceDetector(
    input: SequenceAnalyzeInput,
  ): SequenceDetectorAnalysis {
    return this.detectorService.analyzeSequenceDetector(input);
  }

  generateLocalShellCommand(
    input: LocalShellCommandInput,
  ): LocalShellCommandOutput {
    return this.detectorService.generateLocalShellCommand(input);
  }

  runDetectorCheck(
    params: DetectorCheckRequest,
    opts?: { allowEnvRefs?: boolean; signal?: AbortSignal },
  ): Promise<SequenceDetectorAnalysis> {
    return this.detectorService.runDetectorCheck(params, opts);
  }

  enrollDetectorModel(
    input: DetectorEnrollInput,
    opts?: { allowEnvRefs?: boolean; signal?: AbortSignal },
  ) {
    return this.detectorService.enrollDetectorModel(input, opts);
  }

  syncDetectorBank(
    input?: DetectorSyncInput,
    opts?: { fetcher?: typeof fetch; signal?: AbortSignal },
  ) {
    return this.detectorService.syncDetectorBank(input, opts);
  }

  // -------------------- PLAN, RUNS, WIRES & ARTIFACTS --------------------

  plan(rawInput: RunRequest): Promise<PlannedRun> {
    return this.runOrchestrator.plan(rawInput);
  }

  startRun(
    rawInput: RunRequest,
    opts?: { allowEnvRefs?: boolean; waitForSlot?: AbortSignal },
  ): Promise<RunHandle> {
    const launch = () => this.runOrchestrator.startRun(rawInput, opts);
    return opts?.waitForSlot
      ? this.whenAvailable(opts.waitForSlot, launch)
      : launch();
  }

  getActiveRun(runId: string): RunHandle | undefined {
    return this.runOrchestrator.getActiveRun(runId);
  }

  rerun(
    runId: string,
    failedOnly: boolean,
    allowEnvRefs = false,
  ): Promise<RunHandle> {
    return this.runOrchestrator.rerun(runId, failedOnly, allowEnvRefs);
  }

  cancelRun(runId: string, reason?: string): Promise<RunSummary> {
    return this.runOrchestrator.cancelRun(runId, reason);
  }

  listRuns(filter?: {
    targetName?: string;
    model?: string;
    status?: RunStatus;
    limit?: number;
    offset?: number;
  }): RunSummary[] {
    return this.store.listRuns(filter);
  }

  getRun(runId: string): RunDetail | null {
    return this.store.getRunDetail(runId);
  }

  getWireExchanges(runId: string, caseId?: string): WireExchange[] {
    return this.store.getWireExchanges(runId, caseId);
  }

  getWireExchangeById(runId: string, wireId: string): WireExchange | null {
    return this.store.getWireExchangeById(runId, wireId);
  }

  getWireCurl(runId: string, wireId: string): string {
    const wire = this.store.getWireExchangeById(runId, wireId);
    if (!wire) {
      throw new LLMCheckError(
        "RUN_NOT_FOUND",
        `Wire "${wireId}" not found for run "${runId}"`,
      );
    }
    return wire.reproCurl ?? buildRedactedCurl(wire);
  }

  getRunEvents(runId: string, afterSeq = 0): RunEvent[] {
    return this.store.getRunEvents(runId, afterSeq);
  }

  getCaseArtifact(
    runId: string,
    caseId: string,
  ): CaseTrajectoryArtifact | null {
    return this.store.getCaseArtifact(runId, caseId);
  }

  listCaseArtifacts(runId: string): CaseTrajectoryArtifact[] {
    return this.store.listCaseArtifacts(runId);
  }

  // -------------------- STANDARDS & BASELINES --------------------

  getTestCatalog(): readonly CaseSpecCatalogEntry[] {
    return TEST_SPEC_CATALOG;
  }

  listRubrics(): StandardRubric[] {
    return Object.values(STANDARD_RUBRICS);
  }

  setBaseline(params: {
    name: string;
    runId: string;
    notes?: string;
  }): BaselineRecord {
    const detail = this.store.getRunDetail(params.runId);
    if (!detail) {
      throw new LLMCheckError(
        "RUN_NOT_FOUND",
        `Run "${params.runId}" not found`,
      );
    }
    return this.store.setBaseline({
      name: params.name,
      runId: detail.id,
      targetName: detail.targetName,
      overallScore: detail.scorecard.overall,
      notes: params.notes,
      createdAt: new Date().toISOString(),
    });
  }

  getBaseline(name: string): BaselineRecord | null {
    return this.store.getBaseline(name);
  }

  listBaselines(): BaselineRecord[] {
    return this.store.listBaselines();
  }

  deleteBaseline(name: string): boolean {
    return this.store.deleteBaseline(name);
  }

  diffWithBaseline(baselineName: string, runId: string): RunDiffReport {
    const baseline = this.store.getBaseline(baselineName);
    if (!baseline) {
      throw new LLMCheckError(
        "TARGET_NOT_FOUND",
        `Baseline "${baselineName}" not found`,
      );
    }
    return this.diffRuns(baseline.runId, runId);
  }

  diffRuns(runIdA: string, runIdB: string): RunDiffReport {
    const a = this.store.getRunDetail(runIdA);
    if (!a) {
      throw new LLMCheckError("RUN_NOT_FOUND", `Run "${runIdA}" not found`);
    }
    const b = this.store.getRunDetail(runIdB);
    if (!b) {
      throw new LLMCheckError("RUN_NOT_FOUND", `Run "${runIdB}" not found`);
    }
    return diffRunDetails(a, b);
  }

  // -------------------- MONITORS (SINGLEFLIGHT) --------------------

  createMonitor(
    input: MonitorCreateInput,
    opts?: CreateMonitorOptions,
  ): MonitorRecord {
    return this.monitorService.createMonitor(input, opts);
  }

  listMonitors(): MonitorRecord[] {
    return this.monitorService.listMonitors();
  }

  deleteMonitor(id: string): boolean {
    return this.monitorService.deleteMonitor(id);
  }

  listAlertDeliveries(monitorId: string, limit = 50): AlertDeliveryRecord[] {
    return this.monitorService.listAlertDeliveries(monitorId, limit);
  }

  getMonitorHeatmap(
    monitorId: string,
    range: MonitorHeatmapRange = "24h",
  ): MonitorHeatmap {
    return this.monitorService.getMonitorHeatmap(monitorId, range);
  }

  runMonitorTick(
    monitorId: string,
    fetcher?: typeof fetch,
  ): Promise<MonitorTick | null> {
    return this.monitorService.runMonitorTick(monitorId, fetcher);
  }

  // -------------------- LIFECYCLE --------------------

  async dispose(): Promise<void> {
    if (!this.disposePromise) {
      this.disposePromise = (async () => {
        this.monitorService.beginShutdown();
        await this.detectorService.dispose();
        await this.runOrchestrator.cancelAllActive("Engine shutting down");
        await this.monitorService.waitForActiveTicks();
        await this.monitorService.drainAlerts();
        await this.proxySession.stop();
        this.store.close();
      })();
    }
    await this.disposePromise;
  }
}
