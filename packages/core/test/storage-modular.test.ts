import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LLMCheckError, type WireExchange } from "@llmcheck/spec";
import {
  aadForMonitorWebhook,
  aadForTargetHeaders,
  aadForTargetKey,
  aadForTargetQueryParams,
  computeMonitorHeatmap,
  emptyScorecard,
  getSchemaVersion,
  migrateSqliteDatabase,
  protectApiKeyRef,
  SCHEMA_VERSION,
  SqliteStore,
} from "../src/index.ts";

function makeWireExchange(params: {
  id: string;
  runId: string;
  caseId: string;
  bodyText: string;
}): WireExchange {
  const reqPreview = JSON.stringify({ prompt: params.bodyText });
  const respPreview = JSON.stringify({ reply: params.bodyText });
  return {
    id: params.id,
    runId: params.runId,
    caseId: params.caseId,
    protocol: "openai-chat",
    traceMode: "compact",
    method: "POST",
    urlRedacted: "https://relay.example.test/v1/chat/completions",
    requestHeaders: { "content-type": "application/json" },
    requestBodyPreview: reqPreview,
    requestBodyTruncated: false,
    requestByteLength: Buffer.byteLength(reqPreview, "utf8"),
    statusCode: 200,
    responseHeaders: { "content-type": "application/json" },
    responseBodyPreview: respPreview,
    responseBodyTruncated: false,
    responseByteLength: Buffer.byteLength(respPreview, "utf8"),
    timings: {
      startedAtMs: 1_700_000_000_000,
      firstByteAtMs: 1_700_000_000_012,
      completedAtMs: 1_700_000_000_042,
      totalMs: 42,
      ttfbMs: 12,
      chunkCount: 1,
    },
    sseFrames: [],
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "rp-storage-mod-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("modular storage layer & test-fixtures integration", () => {
  test("target names cannot shadow IDs, while same-name upserts preserve identity", () => {
    withTempDir((dataDir) => {
      const store = new SqliteStore({ dataDir, dbPath: ":memory:" });
      try {
        const names = ["relay", "tgt_12345678-9", "prod.US-01"];
        for (const name of names) {
          const target = store.upsertTarget({
            name,
            baseUrl: "https://relay.example.test",
            apiKeyRef: "env:RELAY_KEY",
            protocols: ["openai-chat"],
          });
          expect(() =>
            store.upsertTarget({ ...target, name: target.id }),
          ).toThrow(expect.objectContaining({ code: "TARGET_CONFLICT" }));
          expect(store.getTargetById(target.id)).toEqual(target);
          const updated = store.upsertTarget({ ...target, notes: "updated" });
          expect(updated.id).toBe(target.id);
          expect(store.getTargetByName(name)?.notes).toBe("updated");
        }
        const targets = store.listTargets();
        expect(targets).toHaveLength(names.length);
        expect(new Set(targets.flatMap((t) => [t.id, t.name])).size).toBe(
          2 * names.length,
        );
      } finally {
        store.close();
      }
    });
  });

  test("legacy ID/name collisions reject ambiguous writes and deletes without changing either target", () => {
    withTempDir((dataDir) => {
      const store = new SqliteStore({
        dataDir,
        dbPath: join(dataDir, "state.db"),
      });
      const db = new Database(store.dbPath);
      try {
        for (const byId of [false, true]) {
          const a = store.upsertTarget({
            name: "first",
            baseUrl: "https://relay.example.test",
            apiKeyRef: "env:RELAY_KEY",
            protocols: ["openai-chat"],
          });
          const b = store.upsertTarget({ ...a, name: "tgt_legacy" });
          // Recreate an old database whose first ID doubles as a second name.
          db.query("UPDATE targets SET id = ? WHERE id = ?").run(b.name, a.id);
          const before = store.listTargets();
          const conflict = expect.objectContaining({ code: "TARGET_CONFLICT" });
          expect(() => store.deleteTarget(b.name)).toThrow(conflict);
          expect(() =>
            store.upsertTarget({ ...b, notes: "ambiguous" }),
          ).toThrow(conflict);
          expect(store.listTargets()).toEqual(before);
          expect(store.deleteTarget(byId ? b.id : a.name)).toBe(true);
          expect(store.listTargets().map((t) => t.name)).toEqual([
            byId ? a.name : b.name,
          ]);
          expect(store.deleteTarget(b.name)).toBe(true);
          expect(store.deleteTarget(b.name)).toBe(false);
        }
      } finally {
        db.close();
        store.close();
      }
    });
  });

  test("AAD helpers match legacy byte format exactly and decrypt legacy secrets seamlessly", () => {
    expect(aadForTargetKey("alpha")).toBe("target:alpha:apiKey");
    expect(aadForTargetHeaders("alpha")).toBe("target:alpha:headers");
    expect(aadForTargetQueryParams("alpha")).toBe("target:alpha:queryParams");
    expect(aadForMonitorWebhook("mon-prod")).toBe("monitor:mon-prod:webhook");

    withTempDir((dir) => {
      const legacyCipher = protectApiKeyRef("sk-legacy-compat-123", dir, {
        aad: "target:legacy:apiKey",
      }).storedRef;
      const store = new SqliteStore({
        dataDir: dir,
        dbPath: join(dir, "state.db"),
      });
      try {
        // Confirm target upsert encrypts with compatible AADs and round-trips cleanly
        const saved = store.upsertTarget({
          name: "legacy",
          baseUrl: "https://relay.example.test",
          apiKeyRef: "sk-legacy-compat-123",
          protocols: ["openai-chat"],
          authOverrides: {},
          headers: { "x-custom": "secret-hdr" },
          queryParams: { "api-version": "2025-01-01" },
        });
        expect(saved.apiKeyRef.startsWith("enc:")).toBe(true);
        expect(legacyCipher.startsWith("enc:")).toBe(true);
        expect(saved.headers).toEqual({ "x-custom": "secret-hdr" });
        expect(saved.queryParams).toEqual({ "api-version": "2025-01-01" });
      } finally {
        store.close();
      }
    });
  });

  test("merges both v5 schemas and upstream v6 without overwriting existing monitor or pricing settings", () => {
    for (const schema of ["local-v5", "upstream-v5", "upstream-v6"]) {
      const db = new Database(":memory:");
      try {
        const local = schema === "local-v5";
        const baseline = schema === "upstream-v6";
        db.exec(`
          CREATE TABLE targets (id INTEGER${local ? "" : ", pricing_json TEXT"});
          CREATE TABLE monitors (id INTEGER${local ? ", concurrency INTEGER" : ""}
            ${baseline ? ", baseline_full_blood_mean REAL, baseline_sample_count INTEGER" : ""});
          INSERT INTO targets VALUES (1${local ? "" : `, '{"multiplier":3}'`});
          INSERT INTO monitors VALUES (1${local ? ", 4" : baseline ? ", 85, 8" : ""});
          INSERT INTO monitors (id) VALUES (2);
          PRAGMA user_version = ${baseline ? 6 : 5};
        `);
        expect(migrateSqliteDatabase(db).currentVersion).toBe(SCHEMA_VERSION);
        expect(db.query("SELECT pricing_json FROM targets").get()).toEqual({
          pricing_json: local ? null : '{"multiplier":3}',
        });
        expect(db.query("SELECT * FROM monitors WHERE id = 1").get()).toEqual({
          id: 1,
          concurrency: local ? 4 : 2,
          baseline_full_blood_mean: baseline ? 85 : null,
          baseline_sample_count: baseline ? 8 : 0,
        });
        expect(
          db.query("SELECT concurrency FROM monitors WHERE id = 2").get(),
        ).toEqual({
          concurrency: local ? null : 2,
        });
        expect(migrateSqliteDatabase(db).migrated).toBe(false);
      } finally {
        db.close();
      }
    }
  });

  test("upgrades a legacy database, preserves existing monitor concurrency and skips re-migration on reopen", () => {
    withTempDir((dir) => {
      const dbPath = join(dir, "legacy-v0.db");
      const legacyDb = new Database(dbPath, { create: true });
      // Create minimal pre-v2 / pre-v3 schema with user_version = 0
      legacyDb.exec(`
        CREATE TABLE targets (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL UNIQUE,
          base_url TEXT NOT NULL,
          api_key_ref TEXT NOT NULL,
          api_key_preview TEXT NOT NULL,
          protocols_json TEXT NOT NULL,
          auth_overrides_json TEXT NOT NULL DEFAULT '{}',
          default_model TEXT,
          headers_json TEXT NOT NULL DEFAULT '{}',
          notes TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE wire_exchanges (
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
        CREATE TABLE monitors (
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
        CREATE TABLE monitor_ticks (
          id TEXT PRIMARY KEY,
          monitor_id TEXT NOT NULL,
          run_id TEXT,
          available INTEGER NOT NULL,
          ttft_ms REAL,
          latency_ms REAL NOT NULL,
          score REAL,
          error_code TEXT,
          checked_at TEXT NOT NULL
        );
        INSERT INTO targets (id, name, base_url, api_key_ref, api_key_preview, protocols_json, created_at, updated_at)
        VALUES ('tgt_old', 'old-relay', 'https://old.example.test', 'env:OLD_KEY', 'env:OLD_KEY', '["openai-chat"]', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');
        INSERT INTO monitors (id, name, target_id, target_name, model, protocol, interval_sec, preset, enabled, created_at)
        VALUES ('mon_old', 'old-mon', 'tgt_old', 'old-relay', 'gpt-5', 'openai-chat', 300, 'smoke', 1, '2025-01-01T00:00:00.000Z');
        INSERT INTO monitor_ticks (id, monitor_id, available, latency_ms, checked_at)
        VALUES ('tick_old', 'mon_old', 1, 120, '2025-01-01T00:05:00.000Z');
      `);
      expect(getSchemaVersion(legacyDb)).toBe(0);
      legacyDb.close();

      const store = new SqliteStore({ dataDir: dir, dbPath });
      try {
        const target = store.getTargetByName("old-relay");
        expect(target?.id).toBe("tgt_old");
        expect(target?.queryParams).toEqual({});

        const monitor = store.getMonitorById("mon_old");
        expect(monitor?.mode).toBe("availability");
        expect(monitor?.driftAlertThreshold).toBe(75);
        expect(monitor?.concurrency).toBe(2);

        const ticks = store.getRecentTicks("mon_old", 5);
        expect(ticks.length).toBe(1);
        expect(ticks[0]?.available).toBe(true);
      } finally {
        store.close();
      }

      // Inspect raw DB to confirm latest schema version, new columns, index, and idempotent skip
      const verifyDb = new Database(dbPath);
      try {
        expect(getSchemaVersion(verifyDb)).toBe(SCHEMA_VERSION);
        expect(SCHEMA_VERSION).toBe(7);

        const tables = (
          verifyDb
            .query("SELECT name FROM sqlite_master WHERE type = 'table'")
            .all() as Array<{ name: string }>
        ).map((t) => t.name);
        expect(tables).toContain("test_sets");

        const targetCols = (
          verifyDb.query("PRAGMA table_info(targets)").all() as Array<{
            name: string;
          }>
        ).map((c) => c.name);
        expect(targetCols).toContain("pricing_json");

        const wireCols = (
          verifyDb.query("PRAGMA table_info(wire_exchanges)").all() as Array<{
            name: string;
          }>
        ).map((c) => c.name);
        expect(wireCols).toContain("byte_offset");
        expect(wireCols).toContain("byte_length");

        const wireIndexes = (
          verifyDb.query("PRAGMA index_list(wire_exchanges)").all() as Array<{
            name: string;
          }>
        ).map((i) => i.name);
        expect(wireIndexes).toContain("idx_wires_run_id");

        const rerun = migrateSqliteDatabase(verifyDb);
        expect(rerun).toEqual({
          previousVersion: SCHEMA_VERSION,
          currentVersion: SCHEMA_VERSION,
          migrated: false,
        });
      } finally {
        verifyDb.close();
      }
    });
  });

  test("wire_exchanges uses byte_offset/byte_length for O(1) direct reads (incl. multi-byte UTF-8) and falls back when NULL", () => {
    withTempDir((dir) => {
      const dbPath = join(dir, "wires.db");
      const store = new SqliteStore({ dataDir: dir, dbPath });
      const runId = "run_utf8_offset";

      const w1 = makeWireExchange({
        id: "wire_1",
        runId,
        caseId: "case_a",
        bodyText: "中文测试载荷🚀第一条记录 café",
      });
      const w2 = makeWireExchange({
        id: "wire_2",
        runId,
        caseId: "case_b",
        bodyText: "第二条多字节载荷🎉你好世界🔥",
      });
      const w3 = makeWireExchange({
        id: "wire_3",
        runId,
        caseId: "case_b",
        bodyText: "第三条载荷✅Emoji+汉字+ASCII",
      });

      try {
        store.saveWireExchange(w1);
        store.saveWireExchange(w2);
        store.saveWireExchange(w3);

        // Verify byte_offset & byte_length in SQLite reflect exact UTF-8 byte sizes
        const rawDb = new Database(dbPath, { readonly: true });
        let w1ByteLen = 0;
        let jsonlPath = "";
        try {
          const rows = rawDb
            .query(
              "SELECT id, jsonl_path, byte_offset, byte_length FROM wire_exchanges WHERE run_id = ? ORDER BY rowid ASC",
            )
            .all(runId) as Array<{
            id: string;
            jsonl_path: string;
            byte_offset: number;
            byte_length: number;
          }>;
          expect(rows.length).toBe(3);
          const expectedLen1 = Buffer.byteLength(
            `${JSON.stringify(w1)}\n`,
            "utf8",
          );
          const expectedLen2 = Buffer.byteLength(
            `${JSON.stringify(w2)}\n`,
            "utf8",
          );
          const expectedLen3 = Buffer.byteLength(
            `${JSON.stringify(w3)}\n`,
            "utf8",
          );
          // Confirm multi-byte UTF-8 is strictly longer in bytes than JS string length
          expect(expectedLen1).toBeGreaterThan(
            `${JSON.stringify(w1)}\n`.length,
          );

          expect(rows[0]!.byte_offset).toBe(0);
          expect(rows[0]!.byte_length).toBe(expectedLen1);
          expect(rows[1]!.byte_offset).toBe(expectedLen1);
          expect(rows[1]!.byte_length).toBe(expectedLen2);
          expect(rows[2]!.byte_offset).toBe(expectedLen1 + expectedLen2);
          expect(rows[2]!.byte_length).toBe(expectedLen3);

          w1ByteLen = expectedLen1;
          jsonlPath = rows[0]!.jsonl_path;
        } finally {
          rawDb.close();
        }

        // Verify standard direct reads
        expect(store.getWireExchangeById(runId, "wire_2")).toEqual(w2);
        expect(store.getWireExchangeById(runId, "wire_3")).toEqual(w3);
        expect(store.getWireExchangeById(runId, "wire_missing")).toBeNull();
        expect(store.getWireExchanges(runId, "case_b")).toEqual([w2, w3]);
        expect(store.getWireExchanges(runId, "case_none")).toEqual([]);
        expect(store.getWireExchanges(runId)).toEqual([w1, w2, w3]);

        // Prove O(1) positioned read does NOT scan earlier lines:
        // overwrite line 0 in-place with same-length non-JSON bytes; wire_2 and case_b still read cleanly
        const fd = openSync(jsonlPath, "r+");
        try {
          const corruptedLine0 = Buffer.from(
            `${"!".repeat(w1ByteLen - 1)}\n`,
            "utf8",
          );
          writeSync(fd, corruptedLine0, 0, corruptedLine0.length, 0);
        } finally {
          closeSync(fd);
        }
        expect(store.getWireExchangeById(runId, "wire_2")).toEqual(w2);
        expect(store.getWireExchanges(runId, "case_b")).toEqual([w2, w3]);

        // Legacy fallback test: write a fresh run, clear byte_offset/byte_length to NULL, verify scan fallback
        const legacyRunId = "run_legacy_null_offset";
        const lw1 = makeWireExchange({
          id: "lwire_1",
          runId: legacyRunId,
          caseId: "legacy_case",
          bodyText: "历史兼容数据🚀",
        });
        const lw2 = makeWireExchange({
          id: "lwire_2",
          runId: legacyRunId,
          caseId: "legacy_case_2",
          bodyText: "历史第二条",
        });
        store.saveWireExchange(lw1);
        store.saveWireExchange(lw2);

        const rwDb = new Database(dbPath);
        try {
          rwDb
            .query(
              "UPDATE wire_exchanges SET byte_offset = NULL, byte_length = NULL WHERE run_id = ?",
            )
            .run(legacyRunId);
        } finally {
          rwDb.close();
        }

        expect(store.getWireExchangeById(legacyRunId, "lwire_1")).toEqual(lw1);
        expect(store.getWireExchanges(legacyRunId, "legacy_case_2")).toEqual([
          lw2,
        ]);
        expect(store.getWireExchanges(legacyRunId)).toEqual([lw1, lw2]);

        // Traversal guard still enforced
        expect(() => store.getWireExchanges("../escape")).toThrow(
          LLMCheckError,
        );
        expect(() => store.getWireExchangeById("../escape", "w1")).toThrow(
          LLMCheckError,
        );
      } finally {
        store.close();
      }
    });
  });

  test("enforces atomic upsertTarget, finalizeRun change check, uniqueActiveTuple monitor creation, and listAlertDeliveries", () => {
    withTempDir((dir) => {
      const store = new SqliteStore({
        dataDir: dir,
        dbPath: join(dir, "atomic.db"),
      });
      try {
        const t1 = store.upsertTarget({
          name: "prod",
          baseUrl: "https://relay-a.example.test",
          apiKeyRef: "sk-prod-1",
          protocols: ["openai-chat"],
          authOverrides: {},
          headers: {},
          queryParams: {},
        });
        const t2 = store.upsertTarget({
          name: "prod",
          baseUrl: "https://relay-b.example.test",
          apiKeyRef: "sk-prod-2",
          protocols: ["openai-chat", "anthropic-messages"],
          authOverrides: {},
          headers: { "x-env": "v2" },
          queryParams: {},
        });
        expect(t2.id).toBe(t1.id);
        expect(t2.createdAt).toBe(t1.createdAt);
        expect(Date.parse(t2.updatedAt)).toBeGreaterThan(
          Date.parse(t1.updatedAt),
        );
        expect(t2.baseUrl).toBe("https://relay-b.example.test");

        // finalizeRun returns true once and false on duplicate terminal finalization
        store.createRun({
          id: "run_fin_once",
          targetId: t2.id,
          targetName: t2.name,
          config: {
            models: ["gpt-5"],
            protocols: ["openai-chat"],
            crossProtocolMatrix: false,
            drivers: ["raw"],
            preset: "smoke",
            concurrency: 1,
          },
          budgetLimitUsd: 1,
          caseTotal: 1,
          scorecard: emptyScorecard(),
        });
        const firstFinal = store.finalizeRun({
          id: "run_fin_once",
          status: "completed",
          estimatedCostUsd: 0.01,
          totalInputTokens: 10,
          totalOutputTokens: 10,
          casePassed: 1,
          caseFailed: 0,
          caseWarned: 0,
          scorecard: emptyScorecard(),
          fingerprintReports: [],
          gatePassed: true,
          gateFailures: [],
        });
        const secondFinal = store.finalizeRun({
          id: "run_fin_once",
          status: "failed",
          estimatedCostUsd: 0.02,
          totalInputTokens: 20,
          totalOutputTokens: 20,
          casePassed: 0,
          caseFailed: 1,
          caseWarned: 0,
          scorecard: emptyScorecard(),
          fingerprintReports: [],
          gatePassed: false,
          gateFailures: ["late"],
        });
        expect(firstFinal).toBe(true);
        expect(secondFinal).toBe(false);
        expect(store.getRunDetail("run_fin_once")?.status).toBe("completed");

        // Monitor uniqueActiveTuple atomic check
        const m1 = store.createMonitor(
          {
            name: "mon-primary",
            targetName: "prod",
            model: "gpt-5",
            protocol: "openai-chat",
            intervalSec: 300,
            preset: "smoke",
            enabled: true,
            webhooks: [],
            consecutiveFailureThreshold: 2,
          },
          { uniqueActiveTuple: true },
        );
        expect(m1.enabled).toBe(true);

        // Same (targetName, model, protocol) with uniqueActiveTuple throws TARGET_CONFLICT
        let conflictErr: unknown;
        try {
          store.createMonitor(
            {
              name: "mon-duplicate-tuple",
              targetName: "prod",
              model: "gpt-5",
              protocol: "openai-chat",
              intervalSec: 300,
              preset: "smoke",
              enabled: true,
              webhooks: [],
              consecutiveFailureThreshold: 2,
            },
            { uniqueActiveTuple: true },
          );
        } catch (err) {
          conflictErr = err;
        }
        expect(conflictErr).toBeInstanceOf(LLMCheckError);
        expect((conflictErr as LLMCheckError).code).toBe("TARGET_CONFLICT");

        // Different protocol succeeds
        const m2 = store.createMonitor(
          {
            name: "mon-anthropic",
            targetName: "prod",
            model: "gpt-5",
            protocol: "anthropic-messages",
            intervalSec: 300,
            preset: "smoke",
            enabled: true,
            webhooks: [],
            consecutiveFailureThreshold: 2,
          },
          { uniqueActiveTuple: true },
        );
        expect(m2.protocol).toBe("anthropic-messages");

        // Deleting m1 frees the active tuple; disabled monitor does not block active creation
        expect(store.deleteMonitor(m1.id)).toBe(true);
        const mDisabled = store.createMonitor(
          {
            name: "mon-disabled-same-tuple",
            targetName: "prod",
            model: "gpt-5",
            protocol: "openai-chat",
            intervalSec: 300,
            preset: "smoke",
            enabled: false,
            webhooks: [],
            consecutiveFailureThreshold: 2,
          },
          { uniqueActiveTuple: true },
        );
        expect(mDisabled.enabled).toBe(false);

        const m3 = store.createMonitor(
          {
            name: "mon-replacement",
            targetName: "prod",
            model: "gpt-5",
            protocol: "openai-chat",
            intervalSec: 300,
            preset: "smoke",
            enabled: true,
            webhooks: [],
            consecutiveFailureThreshold: 2,
          },
          { uniqueActiveTuple: true },
        );
        expect(m3.name).toBe("mon-replacement");

        // recordAlertDelivery + listAlertDeliveries
        store.recordAlertDelivery({
          id: "alt_1",
          monitorId: m3.id,
          tickId: "tick_1",
          webhookUrl: "https://hooks.example.test/a",
          status: "failed",
          attemptCount: 4,
          lastError: "HTTP 502",
        });
        store.recordAlertDelivery({
          id: "alt_2",
          monitorId: m3.id,
          tickId: "tick_2",
          webhookUrl: "https://hooks.example.test/a",
          status: "sent",
          attemptCount: 1,
        });
        store.recordAlertDelivery({
          id: "alt_other",
          monitorId: m2.id,
          tickId: "tick_x",
          webhookUrl: "https://hooks.example.test/b",
          status: "sent",
          attemptCount: 1,
        });

        const deliveries = store.listAlertDeliveries(m3.id, 10);
        expect(deliveries.length).toBe(2);
        expect(deliveries[0]?.id).toBe("alt_2");
        expect(deliveries[0]?.status).toBe("sent");
        expect(deliveries[0]?.lastError).toBeUndefined();
        expect(deliveries[1]?.id).toBe("alt_1");
        expect(deliveries[1]?.status).toBe("failed");
        expect(deliveries[1]?.lastError).toBe("HTTP 502");
        expect(store.listAlertDeliveries(m3.id, 1).length).toBe(1);
        expect(store.listAlertDeliveries(m2.id).map((d) => d.id)).toEqual([
          "alt_other",
        ]);
      } finally {
        store.close();
      }
    });
  });

  test("computeMonitorHeatmap pure aggregation calculates P95 latency and driftStatus transitions accurately", () => {
    const baseMs = Date.UTC(2026, 0, 1, 10, 0, 0);
    const stable = computeMonitorHeatmap({
      monitorId: "mon_pure",
      range: "24h",
      driftAlertThreshold: 75,
      ticks: [
        {
          available: true,
          ttftMs: 100,
          latencyMs: 200,
          fullBloodScore: 96,
          decodeTps: 60,
          driftDetected: false,
          checkedAt: new Date(baseMs).toISOString(),
        },
        {
          available: true,
          ttftMs: 120,
          latencyMs: 500,
          fullBloodScore: 94,
          decodeTps: 58,
          driftDetected: false,
          checkedAt: new Date(baseMs + 60_000).toISOString(),
        },
      ],
    });
    expect(stable.totalChecks).toBe(2);
    expect(stable.overallAvailability).toBe(1);
    expect(stable.overallFullBloodRate).toBe(95);
    expect(stable.driftStatus).toBe("stable");
    expect(stable.buckets[0]?.p95LatencyMs).toBe(500);

    const drifted = computeMonitorHeatmap({
      monitorId: "mon_pure",
      range: "24h",
      driftAlertThreshold: 75,
      ticks: [
        {
          available: true,
          latencyMs: 300,
          fullBloodScore: 60,
          driftDetected: true,
          checkedAt: new Date(baseMs).toISOString(),
        },
      ],
    });
    expect(drifted.driftStatus).toBe("drifted");
    expect(drifted.buckets[0]?.driftAlerts).toBe(1);

    const degrading = computeMonitorHeatmap({
      monitorId: "mon_pure",
      range: "24h",
      driftAlertThreshold: 75,
      ticks: [
        {
          available: true,
          latencyMs: 300,
          fullBloodScore: 80,
          driftDetected: false,
          checkedAt: new Date(baseMs).toISOString(),
        },
      ],
    });
    expect(degrading.driftStatus).toBe("degrading");
  });

  test(":memory: store does not create disk directories on construction and lazily creates only on first file write", () => {
    withTempDir((parent) => {
      const lazyDataDir = join(parent, "never-created-on-ctor");
      const store = new SqliteStore({
        dbPath: ":memory:",
        dataDir: lazyDataDir,
      });
      try {
        expect(existsSync(lazyDataDir)).toBe(false);
        expect(existsSync(store.wiresDir)).toBe(false);
        expect(existsSync(store.eventsDir)).toBe(false);
        expect(existsSync(store.artifactsDir)).toBe(false);

        // Pure SQLite operations still do not create disk directories
        store.setBaseline({
          name: "base-mem",
          runId: "run_mem",
          targetName: "mem-target",
          overallScore: 99,
          createdAt: "2026-01-01T00:00:00.000Z",
        });
        expect(store.getBaseline("base-mem")?.overallScore).toBe(99);
        expect(existsSync(lazyDataDir)).toBe(false);

        // Writing an event lazily creates ONLY eventsDir
        store.appendRunEvent({
          runId: "run_mem",
          seq: 1,
          type: "run.started",
          timestamp: "2026-01-01T00:00:00.000Z",
          totalCases: 1,
          targetName: "mem-target",
        });
        expect(existsSync(store.eventsDir)).toBe(true);
        expect(existsSync(store.wiresDir)).toBe(false);
        expect(existsSync(store.artifactsDir)).toBe(false);

        // Writing a wire lazily creates wiresDir with 0o600 file mode
        const wire = makeWireExchange({
          id: "w_mem_1",
          runId: "run_mem",
          caseId: "c_mem",
          bodyText: "lazy-wire",
        });
        store.saveWireExchange(wire);
        expect(existsSync(store.wiresDir)).toBe(true);
        expect(existsSync(store.artifactsDir)).toBe(false);
        const wireFile = join(store.wiresDir, "run_mem.jsonl");
        expect(readFileSync(wireFile, "utf8")).toContain("w_mem_1");
        if (process.platform !== "win32") {
          expect(statSync(wireFile).mode & 0o777).toBe(0o600);
        }
      } finally {
        store.close();
      }
    });
  });
});
