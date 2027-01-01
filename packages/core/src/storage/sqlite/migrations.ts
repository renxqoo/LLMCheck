import type { Database } from "bun:sqlite";

export const SCHEMA_VERSION = 7;

export interface MigrationResult {
  readonly previousVersion: number;
  readonly currentVersion: number;
  readonly migrated: boolean;
}

export function getSchemaVersion(db: Database): number {
  const row = db.query("PRAGMA user_version").get() as {
    user_version?: number;
  } | null;
  return typeof row?.user_version === "number" ? row.user_version : 0;
}

function getColumnNames(db: Database, table: string): Set<string> {
  const rows = db.query(`PRAGMA table_info(${table})`).all() as Array<{
    name?: string;
  }>;
  const cols = new Set<string>();
  for (const row of rows) {
    if (typeof row.name === "string") cols.add(row.name);
  }
  return cols;
}

function ensureColumns(
  db: Database,
  table: string,
  definitions: ReadonlyArray<readonly [col: string, ddl: string]>,
): void {
  const existing = getColumnNames(db, table);
  for (const [col, ddl] of definitions) {
    if (!existing.has(col)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl};`);
      existing.add(col);
    }
  }
}

function applyV1BaseSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS targets (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      base_url TEXT NOT NULL,
      api_key_ref TEXT NOT NULL,
      api_key_preview TEXT NOT NULL,
      protocols_json TEXT NOT NULL,
      auth_overrides_json TEXT NOT NULL DEFAULT '{}',
      default_model TEXT,
      headers_json TEXT NOT NULL DEFAULT '{}',
      query_params_json TEXT NOT NULL DEFAULT '{}',
      pricing_json TEXT,
      notes TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY,
      target_id TEXT,
      target_name TEXT NOT NULL,
      preset TEXT NOT NULL,
      config_json TEXT NOT NULL,
      status TEXT NOT NULL,
      owner_pid INTEGER,
      owner_instance_id TEXT,
      budget_limit_usd REAL NOT NULL,
      estimated_cost_usd REAL NOT NULL DEFAULT 0,
      total_input_tokens INTEGER NOT NULL DEFAULT 0,
      total_output_tokens INTEGER NOT NULL DEFAULT 0,
      case_total INTEGER NOT NULL DEFAULT 0,
      case_passed INTEGER NOT NULL DEFAULT 0,
      case_failed INTEGER NOT NULL DEFAULT 0,
      case_warned INTEGER NOT NULL DEFAULT 0,
      case_flaky INTEGER NOT NULL DEFAULT 0,
      rubric_id TEXT NOT NULL DEFAULT 'relay-production',
      rubric_version TEXT NOT NULL DEFAULT '1.0.0',
      trace_mode TEXT NOT NULL DEFAULT 'compact',
      rubric_json TEXT,
      summary_metrics_json TEXT,
      scorecard_json TEXT NOT NULL,
      fingerprint_reports_json TEXT NOT NULL DEFAULT '[]',
      gate_passed INTEGER NOT NULL DEFAULT 1,
      gate_failures_json TEXT NOT NULL DEFAULT '[]',
      error_message TEXT,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_runs_created_at ON runs(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_runs_target_created ON runs(target_name, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);

    CREATE TABLE IF NOT EXISTS run_cases (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      suite_id TEXT NOT NULL,
      case_id TEXT NOT NULL,
      title TEXT NOT NULL,
      protocol TEXT NOT NULL,
      driver TEXT NOT NULL,
      model TEXT NOT NULL,
      status TEXT NOT NULL,
      severity TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 1,
      rule_id TEXT,
      duration_ms REAL NOT NULL,
      ttft_ms REAL,
      max_itl_ms REAL,
      tps REAL,
      waterfall_json TEXT,
      usage_json TEXT,
      usage_audit_json TEXT,
      assertions_json TEXT NOT NULL,
      diagnostics_json TEXT,
      metrics_json TEXT NOT NULL,
      wire_ids_json TEXT NOT NULL,
      artifact_id TEXT,
      repro_curl TEXT,
      error_json TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_cases_run_seq ON run_cases(run_id, seq);

    CREATE TRIGGER IF NOT EXISTS trg_run_cases_immutable_run
    BEFORE INSERT ON run_cases
    BEGIN
      SELECT CASE
        WHEN (SELECT status FROM runs WHERE id = NEW.run_id) NOT IN ('pending', 'running')
        THEN RAISE(ABORT, 'Cannot insert case into terminal run')
      END;
    END;

    CREATE TABLE IF NOT EXISTS wire_exchanges (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      case_id TEXT NOT NULL,
      protocol TEXT,
      method TEXT NOT NULL,
      url_redacted TEXT NOT NULL,
      status_code INTEGER,
      timings_json TEXT NOT NULL,
      sse_stats_json TEXT,
      jsonl_path TEXT NOT NULL,
      byte_size INTEGER NOT NULL,
      error_text TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_wires_run_case ON wire_exchanges(run_id, case_id);

    CREATE TABLE IF NOT EXISTS fingerprint_profiles (
      model_id TEXT PRIMARY KEY,
      family TEXT NOT NULL,
      source TEXT NOT NULL,
      version TEXT NOT NULL,
      profile_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS monitors (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      target_id TEXT,
      target_name TEXT NOT NULL,
      model TEXT NOT NULL,
      protocol TEXT NOT NULL,
      interval_sec INTEGER NOT NULL,
      preset TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      webhooks_json TEXT NOT NULL DEFAULT '[]',
      consecutive_failure_threshold INTEGER NOT NULL DEFAULT 2,
      last_run_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS monitor_ticks (
      id TEXT PRIMARY KEY,
      monitor_id TEXT NOT NULL,
      run_id TEXT,
      available INTEGER NOT NULL,
      ttft_ms REAL,
      latency_ms REAL NOT NULL,
      score REAL,
      error_code TEXT,
      checked_at TEXT NOT NULL,
      FOREIGN KEY (monitor_id) REFERENCES monitors(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_ticks_monitor_checked ON monitor_ticks(monitor_id, checked_at DESC);

    CREATE TABLE IF NOT EXISTS alert_deliveries (
      id TEXT PRIMARY KEY,
      monitor_id TEXT NOT NULL,
      tick_id TEXT NOT NULL,
      webhook_url TEXT NOT NULL,
      status TEXT NOT NULL,
      attempt_count INTEGER NOT NULL,
      last_error TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_alert_deliveries_monitor_created ON alert_deliveries(monitor_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS baselines (
      name TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      target_name TEXT NOT NULL,
      overall_score REAL NOT NULL,
      notes TEXT,
      created_at TEXT NOT NULL
    );
  `);
}

function applyV2LegacyIncrementalColumns(db: Database): void {
  ensureColumns(db, "targets", [
    ["query_params_json", "TEXT NOT NULL DEFAULT '{}'"],
  ]);
  ensureColumns(db, "monitors", [
    ["mode", "TEXT NOT NULL DEFAULT 'availability'"],
    ["drift_alert_threshold", "REAL NOT NULL DEFAULT 75"],
  ]);
  ensureColumns(db, "monitor_ticks", [
    ["full_blood_score", "REAL"],
    ["fingerprint_jsd", "REAL"],
    ["capability_pass_rate", "REAL"],
    ["decode_tps", "REAL"],
    ["ewma_score", "REAL"],
    ["cusum_neg", "REAL"],
    ["drift_detected", "INTEGER"],
  ]);
}

function applyV3WireOffsetIndex(db: Database): void {
  ensureColumns(db, "wire_exchanges", [
    ["byte_offset", "INTEGER"],
    ["byte_length", "INTEGER"],
  ]);
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_wires_run_id ON wire_exchanges(run_id);",
  );
}

function applyV4TestSetsSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS test_sets (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      tags_json TEXT NOT NULL DEFAULT '[]',
      version INTEGER NOT NULL DEFAULT 1,
      definition_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_test_sets_updated_at ON test_sets(updated_at DESC);
  `);
  ensureColumns(db, "runs", [
    ["test_set_id", "TEXT"],
    ["test_set_name", "TEXT"],
    ["test_set_version", "INTEGER"],
    ["evaluation_json", "TEXT"],
  ]);
  ensureColumns(db, "monitors", [
    ["test_set_id", "TEXT"],
    ["test_set_name", "TEXT"],
  ]);
}

function applyV5TargetPricing(db: Database): void {
  ensureColumns(db, "targets", [["pricing_json", "TEXT"]]);
}

function applyV6MonitorAnchorBaseline(db: Database): void {
  ensureColumns(db, "monitors", [
    ["baseline_full_blood_mean", "REAL"],
    ["baseline_sample_count", "INTEGER NOT NULL DEFAULT 0"],
  ]);
}

function applyV7MonitorConcurrency(db: Database): void {
  if (getColumnNames(db, "monitors").has("concurrency")) return;
  db.exec("ALTER TABLE monitors ADD COLUMN concurrency INTEGER");
  // Preserve the execution limit of schedules created before this setting existed.
  db.exec("UPDATE monitors SET concurrency = 2 WHERE concurrency IS NULL");
}

/**
 * Versioned idempotent SQLite schema migration driven by PRAGMA user_version.
 * Existing databases upgrade cleanly to SCHEMA_VERSION = 7;
 * subsequent startups at user_version >= 7 skip all DDL & PRAGMA table_info scans.
 */
export function migrateSqliteDatabase(db: Database): MigrationResult {
  const previousVersion = getSchemaVersion(db);
  if (previousVersion >= SCHEMA_VERSION) {
    return {
      previousVersion,
      currentVersion: previousVersion,
      migrated: false,
    };
  }

  const runMigrations = db.transaction(() => {
    const version = getSchemaVersion(db);
    if (version >= SCHEMA_VERSION) return version;

    if (version < 1) {
      applyV1BaseSchema(db);
    }
    if (version < 2) {
      applyV2LegacyIncrementalColumns(db);
    }
    if (version < 3) {
      applyV3WireOffsetIndex(db);
    }
    if (version < 4) {
      applyV4TestSetsSchema(db);
    }
    // Local v5 added concurrency, while upstream v5 added pricing.
    // Repair either schema before marking the combined migration complete.
    if (version < 6) {
      applyV5TargetPricing(db);
      applyV6MonitorAnchorBaseline(db);
    }

    applyV7MonitorConcurrency(db);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
    return SCHEMA_VERSION;
  });

  const currentVersion = runMigrations.immediate();
  return {
    previousVersion,
    currentVersion,
    migrated: currentVersion !== previousVersion,
  };
}
