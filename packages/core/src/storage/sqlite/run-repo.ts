import type { Database } from "bun:sqlite";
import type {
  CaseResult,
  EconomicsMetrics,
  EvaluationReport,
  FingerprintReport,
  LatencyDistribution,
  RubricProfileId,
  RunDetail,
  RunStatus,
  RunSummary,
  StandardRubric,
  TraceMode,
  WireExchange,
} from "@llmcheck/spec";
import type {
  CreateRunParams,
  FinalizeRunParams,
  ListRunsFilter,
  LogArtifactStore,
  RunRepository,
  WireLineLocation,
} from "../interfaces.ts";
import { isPidAlive, isStoreInstanceActive } from "./db.ts";

interface WireIndexRow {
  readonly id: string;
  readonly jsonl_path: string;
  readonly byte_offset: number | null;
  readonly byte_length: number | null;
}

export class SqliteRunRepository implements RunRepository {
  constructor(
    private readonly db: Database,
    private readonly instanceId: string,
    private readonly logStore: LogArtifactStore,
  ) {}

  /**
   * Startup crash recovery: transition dangling pending/running runs whose owning
   * process (or closed in-process store instance) is no longer alive into
   * aborted_on_restart, without ever corrupting live runs in another process.
   */
  recoverInterruptedRuns(): number {
    const now = new Date().toISOString();
    const dangling = this.db
      .query(
        "SELECT id, owner_pid, owner_instance_id FROM runs WHERE status IN ('pending', 'running')",
      )
      .all() as Array<{
      id: string;
      owner_pid: number | null;
      owner_instance_id: string | null;
    }>;

    let recovered = 0;
    const updateStmt = this.db.query(
      `UPDATE runs SET status = 'aborted_on_restart', finished_at = ?, error_message = COALESCE(error_message, 'Process restarted before run completed') WHERE id = ? AND status IN ('pending', 'running')`,
    );

    for (const row of dangling) {
      const ownerPid = typeof row.owner_pid === "number" ? row.owner_pid : null;
      const ownerInst = row.owner_instance_id
        ? String(row.owner_instance_id)
        : null;
      const isLive =
        ownerPid === process.pid
          ? ownerInst !== null && isStoreInstanceActive(ownerInst)
          : ownerPid !== null && isPidAlive(ownerPid);
      if (!isLive) {
        recovered += updateStmt.run(now, row.id).changes;
      }
    }
    return recovered;
  }

  createRun(params: CreateRunParams): void {
    const now = new Date().toISOString();
    const ownerPid =
      params.ownerPid !== undefined ? params.ownerPid : process.pid;
    this.db
      .query(
        `INSERT INTO runs (id, target_id, target_name, preset, config_json, test_set_id, test_set_name, test_set_version, status, owner_pid, owner_instance_id, budget_limit_usd, case_total, scorecard_json, rubric_id, rubric_version, trace_mode, rubric_json, started_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        params.id,
        params.targetId,
        params.targetName,
        params.config.preset,
        JSON.stringify(params.config),
        params.testSetId ?? null,
        params.testSetName ?? null,
        params.testSetVersion ?? null,
        ownerPid,
        this.instanceId,
        params.budgetLimitUsd,
        params.caseTotal,
        JSON.stringify(params.scorecard),
        params.rubric?.id ?? "relay-production",
        params.rubric?.version ?? "1.0.0",
        params.traceMode ?? "compact",
        params.rubric ? JSON.stringify(params.rubric) : null,
        now,
        now,
      );
  }

  insertCaseResult(result: CaseResult): void {
    this.db
      .query(
        `INSERT INTO run_cases (id, run_id, seq, suite_id, case_id, title, protocol, driver, model, status, severity, attempts, rule_id, duration_ms, ttft_ms, max_itl_ms, tps, waterfall_json, usage_json, usage_audit_json, assertions_json, diagnostics_json, metrics_json, wire_ids_json, artifact_id, repro_curl, error_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        result.id,
        result.runId,
        result.seq,
        result.suiteId,
        result.caseId,
        result.title,
        result.protocol,
        result.driver,
        result.model,
        result.status,
        result.severity,
        result.attempts ?? 1,
        result.ruleId ?? null,
        result.durationMs,
        result.ttftMs ?? null,
        result.maxItlMs ?? null,
        result.tps ?? null,
        result.waterfall ? JSON.stringify(result.waterfall) : null,
        result.usage ? JSON.stringify(result.usage) : null,
        result.usageAudit ? JSON.stringify(result.usageAudit) : null,
        JSON.stringify(result.assertions),
        JSON.stringify(result.diagnostics ?? []),
        JSON.stringify(result.metrics),
        JSON.stringify(result.wireIds),
        result.artifactId ?? null,
        result.reproCurl ?? null,
        result.error ? JSON.stringify(result.error) : null,
        result.createdAt,
      );
  }

  finalizeRun(params: FinalizeRunParams): boolean {
    const finishedAt = new Date().toISOString();
    const summaryMetrics = {
      ttftDistribution: params.ttftDistribution,
      ttfcDistribution: params.ttfcDistribution,
      economics: params.economics,
      errorBreakdown: params.errorBreakdown ?? {},
      ...(params.gateFailureCodes !== undefined
        ? { gateFailureCodes: params.gateFailureCodes }
        : {}),
    };
    // Enforce Run terminal-state immutability in SQL
    const res = this.db
      .query(
        `UPDATE runs SET status = ?, estimated_cost_usd = ?, total_input_tokens = ?, total_output_tokens = ?, case_passed = ?, case_failed = ?, case_warned = ?, case_flaky = ?, scorecard_json = ?, fingerprint_reports_json = ?, evaluation_json = ?, gate_passed = ?, gate_failures_json = ?, summary_metrics_json = ?, error_message = ?, finished_at = ? WHERE id = ? AND status IN ('pending', 'running')`,
      )
      .run(
        params.status,
        params.estimatedCostUsd,
        params.totalInputTokens,
        params.totalOutputTokens,
        params.casePassed,
        params.caseFailed,
        params.caseWarned,
        params.caseFlaky ?? 0,
        JSON.stringify(params.scorecard),
        JSON.stringify(params.fingerprintReports),
        params.evaluation ? JSON.stringify(params.evaluation) : null,
        params.gatePassed ? 1 : 0,
        JSON.stringify(params.gateFailures),
        JSON.stringify(summaryMetrics),
        params.errorMessage ?? null,
        finishedAt,
        params.id,
      );
    return res.changes > 0;
  }

  listRuns(filter: ListRunsFilter = {}): RunSummary[] {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (filter.targetName) {
      clauses.push("target_name = ?");
      args.push(filter.targetName);
    }
    if (filter.model) {
      clauses.push(
        "EXISTS (SELECT 1 FROM json_each(coalesce(json_extract(config_json, '$.rerunScope.models'), json_extract(config_json, '$.models'))) WHERE value = ?)",
      );
      args.push(filter.model);
    }
    if (filter.status) {
      clauses.push("status = ?");
      args.push(filter.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const safeLimit =
      typeof filter.limit === "number" && Number.isFinite(filter.limit)
        ? Math.floor(filter.limit)
        : 50;
    const limit = Math.min(200, Math.max(1, safeLimit));
    const safeOffset =
      typeof filter.offset === "number" && Number.isFinite(filter.offset)
        ? Math.max(0, Math.floor(filter.offset))
        : 0;
    args.push(limit, safeOffset);

    const rows = this.db
      .query(
        `SELECT * FROM runs ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
      )
      .all(...args) as Array<Record<string, unknown>>;
    return rows.map((r) => this.parseRunSummaryRow(r).summary);
  }

  getRunDetail(runId: string): RunDetail | null {
    const row = this.db
      .query("SELECT * FROM runs WHERE id = ?")
      .get(runId) as Record<string, unknown> | null;
    if (!row) return null;
    const { summary, config } = this.parseRunSummaryRow(row);
    const fingerprintReports = JSON.parse(
      String(row.fingerprint_reports_json ?? "[]"),
    ) as FingerprintReport[];

    const caseRows = this.db
      .query("SELECT * FROM run_cases WHERE run_id = ? ORDER BY seq ASC")
      .all(runId) as Array<Record<string, unknown>>;

    const cases: CaseResult[] = caseRows.map((c) => this.mapCaseRow(c));

    const rubricApplied = row.rubric_json
      ? (JSON.parse(String(row.rubric_json)) as StandardRubric)
      : undefined;

    return {
      ...summary,
      config,
      rubricApplied,
      cases,
      fingerprintReports,
    };
  }

  saveWireExchange(exchange: WireExchange): void {
    const loc = this.logStore.appendWireLine(exchange.runId, exchange);
    this.db
      .query(
        `INSERT OR REPLACE INTO wire_exchanges (
          id, run_id, case_id, protocol, method, url_redacted, status_code,
          timings_json, sse_stats_json, jsonl_path, byte_size, byte_offset,
          byte_length, error_text, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        exchange.id,
        exchange.runId,
        exchange.caseId,
        exchange.protocol ?? null,
        exchange.method,
        exchange.urlRedacted,
        exchange.statusCode ?? null,
        JSON.stringify(exchange.timings),
        exchange.sseStats ? JSON.stringify(exchange.sseStats) : null,
        loc.jsonlPath,
        loc.byteLength,
        loc.byteOffset,
        loc.byteLength,
        exchange.error ?? null,
        exchange.createdAt,
      );
  }

  getWireExchanges(runId: string, caseId?: string): WireExchange[] {
    this.logStore.assertValidRunId(runId, "Wire");

    const rows = (
      caseId
        ? this.db
            .query(
              "SELECT id, jsonl_path, byte_offset, byte_length FROM wire_exchanges WHERE run_id = ? AND case_id = ? ORDER BY rowid ASC",
            )
            .all(runId, caseId)
        : this.db
            .query(
              "SELECT id, jsonl_path, byte_offset, byte_length FROM wire_exchanges WHERE run_id = ? ORDER BY rowid ASC",
            )
            .all(runId)
    ) as WireIndexRow[];

    if (rows.length === 0) {
      if (caseId && this.hasIndexedWiresForRun(runId)) {
        return [];
      }
      return this.logStore.scanWireExchanges(runId, caseId);
    }

    const locations: WireLineLocation[] = [];
    for (const row of rows) {
      if (
        typeof row.byte_offset !== "number" ||
        typeof row.byte_length !== "number"
      ) {
        return this.logStore.scanWireExchanges(runId, caseId);
      }
      locations.push({
        jsonlPath: String(row.jsonl_path),
        byteOffset: row.byte_offset,
        byteLength: row.byte_length,
      });
    }

    const loaded = this.logStore.readWireLinesAt(locations);
    const out: WireExchange[] = [];
    for (let i = 0; i < loaded.length; i++) {
      const wire = loaded[i];
      if (!wire || wire.id !== rows[i]!.id) {
        return this.logStore.scanWireExchanges(runId, caseId);
      }
      out.push(wire);
    }
    return out;
  }

  getWireExchangeById(runId: string, wireId: string): WireExchange | null {
    this.logStore.assertValidRunId(runId, "Wire");

    const row = this.db
      .query(
        "SELECT id, jsonl_path, byte_offset, byte_length FROM wire_exchanges WHERE id = ? AND run_id = ?",
      )
      .get(wireId, runId) as WireIndexRow | null;

    if (row) {
      if (
        typeof row.byte_offset === "number" &&
        typeof row.byte_length === "number"
      ) {
        const direct = this.logStore.readWireLineAt(
          String(row.jsonl_path),
          row.byte_offset,
          row.byte_length,
        );
        if (direct && direct.id === wireId) {
          return direct;
        }
      }
      return (
        this.logStore.scanWireExchanges(runId).find((w) => w.id === wireId) ??
        null
      );
    }

    if (this.hasIndexedWiresForRun(runId)) {
      return null;
    }
    return (
      this.logStore.scanWireExchanges(runId).find((w) => w.id === wireId) ??
      null
    );
  }

  private hasIndexedWiresForRun(runId: string): boolean {
    const exists = this.db
      .query("SELECT 1 FROM wire_exchanges WHERE run_id = ? LIMIT 1")
      .get(runId);
    return exists !== null;
  }

  private parseRunSummaryRow(row: Record<string, unknown>): {
    summary: RunSummary;
    config: RunDetail["config"];
  } {
    const config = JSON.parse(String(row.config_json)) as RunDetail["config"];
    const extra = row.summary_metrics_json
      ? (JSON.parse(String(row.summary_metrics_json)) as {
          ttftDistribution?: LatencyDistribution;
          ttfcDistribution?: LatencyDistribution;
          economics?: EconomicsMetrics;
          errorBreakdown?: Record<string, number>;
          gateFailureCodes?: string[];
        })
      : {};
    const scope = config.rerunScope ?? config;
    const summary: RunSummary = {
      id: String(row.id),
      targetId: row.target_id ? String(row.target_id) : null,
      targetName: String(row.target_name),
      preset: row.preset as RunSummary["preset"],
      ...(row.test_set_id ? { testSetId: String(row.test_set_id) } : {}),
      ...(row.test_set_name ? { testSetName: String(row.test_set_name) } : {}),
      ...(row.test_set_version !== null && row.test_set_version !== undefined
        ? { testSetVersion: Number(row.test_set_version) }
        : {}),
      ...(row.evaluation_json
        ? {
            evaluation: JSON.parse(
              String(row.evaluation_json),
            ) as EvaluationReport,
          }
        : {}),
      models: scope.models ?? [],
      protocols: scope.protocols ?? ["openai-chat"],
      suites: scope.suites ?? [],
      status: row.status as RunStatus,
      budgetLimitUsd: Number(row.budget_limit_usd),
      estimatedCostUsd: Number(row.estimated_cost_usd),
      totalInputTokens: Number(row.total_input_tokens),
      totalOutputTokens: Number(row.total_output_tokens),
      caseTotal: Number(row.case_total),
      casePassed: Number(row.case_passed),
      caseFailed: Number(row.case_failed),
      caseWarned: Number(row.case_warned),
      caseFlaky: Number(row.case_flaky ?? 0),
      rubricId: (row.rubric_id
        ? String(row.rubric_id)
        : "relay-production") as RubricProfileId,
      rubricVersion: row.rubric_version ? String(row.rubric_version) : "1.0.0",
      traceMode: (row.trace_mode
        ? String(row.trace_mode)
        : "compact") as TraceMode,
      scorecard: JSON.parse(String(row.scorecard_json)),
      gatePassed: Number(row.gate_passed) === 1,
      gateFailures: JSON.parse(String(row.gate_failures_json ?? "[]")),
      ...(extra.gateFailureCodes !== undefined
        ? { gateFailureCodes: extra.gateFailureCodes }
        : {}),
      ttftDistribution: extra.ttftDistribution,
      ttfcDistribution: extra.ttfcDistribution,
      economics: extra.economics,
      errorBreakdown: extra.errorBreakdown ?? {},
      errorMessage: row.error_message ? String(row.error_message) : undefined,
      startedAt: String(row.started_at),
      finishedAt: row.finished_at ? String(row.finished_at) : undefined,
      createdAt: String(row.created_at),
    };
    return { summary, config };
  }

  private mapCaseRow(c: Record<string, unknown>): CaseResult {
    return {
      id: String(c.id),
      runId: String(c.run_id),
      seq: Number(c.seq),
      suiteId: c.suite_id as CaseResult["suiteId"],
      caseId: String(c.case_id),
      title: String(c.title),
      protocol: c.protocol as CaseResult["protocol"],
      driver: c.driver as CaseResult["driver"],
      model: String(c.model),
      status: c.status as CaseResult["status"],
      severity: c.severity as CaseResult["severity"],
      attempts:
        c.attempts !== null && c.attempts !== undefined
          ? Number(c.attempts)
          : 1,
      ruleId: c.rule_id ? String(c.rule_id) : undefined,
      durationMs: Number(c.duration_ms),
      ttftMs: c.ttft_ms !== null ? Number(c.ttft_ms) : undefined,
      maxItlMs: c.max_itl_ms !== null ? Number(c.max_itl_ms) : undefined,
      tps: c.tps !== null ? Number(c.tps) : undefined,
      waterfall: c.waterfall_json
        ? JSON.parse(String(c.waterfall_json))
        : undefined,
      usage: c.usage_json ? JSON.parse(String(c.usage_json)) : undefined,
      usageAudit: c.usage_audit_json
        ? JSON.parse(String(c.usage_audit_json))
        : undefined,
      assertions: JSON.parse(String(c.assertions_json)),
      diagnostics: c.diagnostics_json
        ? JSON.parse(String(c.diagnostics_json))
        : [],
      metrics: JSON.parse(String(c.metrics_json)),
      wireIds: JSON.parse(String(c.wire_ids_json)),
      artifactId: c.artifact_id ? String(c.artifact_id) : undefined,
      reproCurl: c.repro_curl ? String(c.repro_curl) : undefined,
      error: c.error_json ? JSON.parse(String(c.error_json)) : undefined,
      createdAt: String(c.created_at),
    };
  }
}
