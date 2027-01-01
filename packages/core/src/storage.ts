import type { Database } from "bun:sqlite";
import { join } from "node:path";
import type {
  BaselineRecord,
  CaseResult,
  CaseTrajectoryArtifact,
  ModelFingerprintProfile,
  MonitorCreateInput,
  MonitorHeatmap,
  MonitorHeatmapRange,
  MonitorRecord,
  MonitorTick,
  RunDetail,
  RunEvent,
  RunSummary,
  TargetCreateInput,
  TargetUpdateInput,
  TargetRecord,
  TestSetCreateInput,
  TestSetRecord,
  TestSetUpdateInput,
  WireExchange,
} from "@llmcheck/spec";
import { getDefaultDataDir } from "./secrets.ts";
import type {
  AlertDeliveryInput,
  AlertDeliveryRecord,
  CreateMonitorOptions,
  CreateRunParams,
  FinalizeRunParams,
  ListRunsFilter,
  ListTestSetsFilter,
  RelayStore,
  SqliteStoreOptions,
} from "./storage/interfaces.ts";
import { SqliteBaselineRepository } from "./storage/sqlite/baseline-repo.ts";
import {
  openSqliteDatabase,
  unregisterStoreInstance,
} from "./storage/sqlite/db.ts";
import { SqliteFingerprintRepository } from "./storage/sqlite/fingerprint-repo.ts";
import { FsLogStore } from "./storage/sqlite/fs-log-store.ts";
import { SqliteMonitorRepository } from "./storage/sqlite/monitor-repo.ts";
import { SqliteRunRepository } from "./storage/sqlite/run-repo.ts";
import { SqliteTargetRepository } from "./storage/sqlite/target-repo.ts";
import { SqliteTestSetRepository } from "./storage/sqlite/test-set-repo.ts";

export {
  computeMonitorHeatmap,
  getHeatmapWindow,
  type HeatmapWindow,
  type MonitorHeatmapTickInput,
} from "./storage/heatmap.ts";
export type {
  AlertDeliveryInput,
  AlertDeliveryRecord,
  BaselineRepository,
  CreateMonitorOptions,
  CreateRunParams,
  FinalizeRunParams,
  FingerprintRepository,
  ListRunsFilter,
  ListTestSetsFilter,
  LogArtifactStore,
  MonitorRepository,
  RelayStore,
  RunRepository,
  SqliteStoreOptions,
  TargetRepository,
  TestSetRepository,
  WireLineLocation,
} from "./storage/interfaces.ts";
export {
  getSchemaVersion,
  migrateSqliteDatabase,
  SCHEMA_VERSION,
  type MigrationResult,
} from "./storage/sqlite/migrations.ts";

export class SqliteStore implements RelayStore {
  readonly dataDir: string;
  readonly dbPath: string;
  readonly wiresDir: string;
  readonly eventsDir: string;
  readonly artifactsDir: string;
  readonly instanceId: string;

  private readonly db: Database;
  private readonly logStore: FsLogStore;
  private readonly targets: SqliteTargetRepository;
  private readonly runs: SqliteRunRepository;
  private readonly monitors: SqliteMonitorRepository;
  private readonly baselines: SqliteBaselineRepository;
  private readonly fingerprints: SqliteFingerprintRepository;
  private readonly testSets: SqliteTestSetRepository;

  constructor(options: SqliteStoreOptions = {}) {
    this.dataDir = options.dataDir ?? getDefaultDataDir();
    this.dbPath =
      options.dbPath ??
      process.env.LLMCHECK_DB_PATH ??
      join(this.dataDir, "state.db");
    this.wiresDir = join(this.dataDir, "wires");
    this.eventsDir = join(this.dataDir, "events");
    this.artifactsDir = join(this.dataDir, "artifacts");

    const { db, instanceId } = openSqliteDatabase({
      dbPath: this.dbPath,
      dataDir: this.dataDir,
    });
    this.db = db;
    this.instanceId = instanceId;
    this.logStore = new FsLogStore({
      wiresDir: this.wiresDir,
      eventsDir: this.eventsDir,
      artifactsDir: this.artifactsDir,
      eagerCreateDirs: this.dbPath !== ":memory:",
    });
    this.targets = new SqliteTargetRepository(this.db, this.dataDir);
    this.runs = new SqliteRunRepository(
      this.db,
      this.instanceId,
      this.logStore,
    );
    this.monitors = new SqliteMonitorRepository(this.db, this.dataDir);
    this.baselines = new SqliteBaselineRepository(this.db);
    this.fingerprints = new SqliteFingerprintRepository(this.db);
    this.testSets = new SqliteTestSetRepository(this.db);
  }

  recoverInterruptedRuns(): number {
    return this.runs.recoverInterruptedRuns();
  }

  upsertTarget(input: TargetCreateInput): TargetRecord {
    return this.targets.upsertTarget(input);
  }

  updateTarget(id: string, patch: TargetUpdateInput): TargetRecord {
    return this.targets.updateTarget(id, patch);
  }

  getTargetByName(name: string): TargetRecord | null {
    return this.targets.getTargetByName(name);
  }

  getTargetById(id: string): TargetRecord | null {
    return this.targets.getTargetById(id);
  }

  listTargets(): TargetRecord[] {
    return this.targets.listTargets();
  }

  deleteTarget(idOrName: string): boolean {
    return this.targets.deleteTarget(idOrName);
  }

  createRun(params: CreateRunParams): void {
    this.runs.createRun(params);
  }

  insertCaseResult(result: CaseResult): void {
    this.runs.insertCaseResult(result);
  }

  finalizeRun(params: FinalizeRunParams): boolean {
    return this.runs.finalizeRun(params);
  }

  listRuns(filter: ListRunsFilter = {}): RunSummary[] {
    return this.runs.listRuns(filter);
  }

  getRunDetail(runId: string): RunDetail | null {
    return this.runs.getRunDetail(runId);
  }

  saveWireExchange(exchange: WireExchange): void {
    this.runs.saveWireExchange(exchange);
  }

  getWireExchanges(runId: string, caseId?: string): WireExchange[] {
    return this.runs.getWireExchanges(runId, caseId);
  }

  getWireExchangeById(runId: string, wireId: string): WireExchange | null {
    return this.runs.getWireExchangeById(runId, wireId);
  }

  appendRunEvent(event: RunEvent): void {
    this.logStore.appendRunEvent(event);
  }

  getRunEvents(runId: string, afterSeq = 0): RunEvent[] {
    return this.logStore.getRunEvents(runId, afterSeq);
  }

  saveImage(runId: string, bytes: Uint8Array): string {
    return this.logStore.saveImage(runId, bytes);
  }

  saveCaseArtifact(artifact: CaseTrajectoryArtifact): void {
    this.logStore.saveCaseArtifact(artifact);
  }

  getCaseArtifact(
    runId: string,
    caseId: string,
  ): CaseTrajectoryArtifact | null {
    return this.logStore.getCaseArtifact(runId, caseId);
  }

  listCaseArtifacts(runId: string): CaseTrajectoryArtifact[] {
    return this.logStore.listCaseArtifacts(runId);
  }

  setBaseline(record: BaselineRecord): BaselineRecord {
    return this.baselines.setBaseline(record);
  }

  getBaseline(name: string): BaselineRecord | null {
    return this.baselines.getBaseline(name);
  }

  listBaselines(): BaselineRecord[] {
    return this.baselines.listBaselines();
  }

  deleteBaseline(name: string): boolean {
    return this.baselines.deleteBaseline(name);
  }

  createTestSet(input: TestSetCreateInput): TestSetRecord {
    return this.testSets.createTestSet(input);
  }

  updateTestSet(idOrName: string, patch: TestSetUpdateInput): TestSetRecord {
    return this.testSets.updateTestSet(idOrName, patch);
  }

  getTestSetById(id: string): TestSetRecord | null {
    return this.testSets.getTestSetById(id);
  }

  getTestSetByName(name: string): TestSetRecord | null {
    return this.testSets.getTestSetByName(name);
  }

  getTestSet(idOrName: string): TestSetRecord | null {
    return this.testSets.getTestSet(idOrName);
  }

  listTestSets(filter: ListTestSetsFilter = {}): TestSetRecord[] {
    return this.testSets.listTestSets(filter);
  }

  deleteTestSet(idOrName: string): boolean {
    return this.testSets.deleteTestSet(idOrName);
  }

  saveFingerprintProfile(profile: ModelFingerprintProfile): void {
    this.fingerprints.saveFingerprintProfile(profile);
  }

  saveFingerprintProfilesBatch(
    profiles: readonly ModelFingerprintProfile[],
  ): void {
    this.fingerprints.saveFingerprintProfilesBatch(profiles);
  }

  listFingerprintProfiles(): ModelFingerprintProfile[] {
    return this.fingerprints.listFingerprintProfiles();
  }

  createMonitor(
    input: MonitorCreateInput,
    opts?: CreateMonitorOptions,
  ): MonitorRecord {
    return this.monitors.createMonitor(input, opts);
  }

  getMonitorById(
    id: string,
    includeEncryptedWebhookSecrets = false,
  ): MonitorRecord | null {
    return this.monitors.getMonitorById(id, includeEncryptedWebhookSecrets);
  }

  listMonitors(): MonitorRecord[] {
    return this.monitors.listMonitors();
  }

  deleteMonitor(id: string): boolean {
    return this.monitors.deleteMonitor(id);
  }

  updateMonitorBaseline(
    monitorId: string,
    baselineMean: number,
    sampleCount: number,
  ): void {
    this.monitors.updateMonitorBaseline(monitorId, baselineMean, sampleCount);
  }

  recordMonitorTick(tick: MonitorTick): void {
    this.monitors.recordMonitorTick(tick);
  }

  getRecentTicks(monitorId: string, limit = 10): MonitorTick[] {
    return this.monitors.getRecentTicks(monitorId, limit);
  }

  getMonitorHeatmap(
    monitorId: string,
    range: MonitorHeatmapRange,
  ): MonitorHeatmap {
    return this.monitors.getMonitorHeatmap(monitorId, range);
  }

  recordAlertDelivery(entry: AlertDeliveryInput): void {
    this.monitors.recordAlertDelivery(entry);
  }

  listAlertDeliveries(monitorId: string, limit = 50): AlertDeliveryRecord[] {
    return this.monitors.listAlertDeliveries(monitorId, limit);
  }

  close(): void {
    unregisterStoreInstance(this.instanceId);
    this.db.close();
  }
}
