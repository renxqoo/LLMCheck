import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
  LLMCheckError,
  type MonitorCreateInput,
  type MonitorHeatmap,
  type MonitorHeatmapRange,
  type MonitorRecord,
  type MonitorTick,
} from "@llmcheck/spec";
import { redactUrl } from "@llmcheck/wire-proxy";
import {
  aadForMonitorWebhook,
  protectApiKeyRef,
  resolveApiKeyRef,
} from "../../secrets.ts";
import {
  computeMonitorHeatmap,
  getHeatmapWindow,
  type MonitorHeatmapTickInput,
} from "../heatmap.ts";
import type {
  AlertDeliveryInput,
  AlertDeliveryRecord,
  CreateMonitorOptions,
  MonitorRepository,
} from "../interfaces.ts";
import { runInTransaction } from "./db.ts";

export class SqliteMonitorRepository implements MonitorRepository {
  constructor(
    private readonly db: Database,
    private readonly dataDir: string,
  ) {}

  createMonitor(
    input: MonitorCreateInput,
    opts?: CreateMonitorOptions,
  ): MonitorRecord {
    const webhookAad = aadForMonitorWebhook(input.name);
    for (const w of input.webhooks) {
      if (w.secretHeader?.trim().startsWith("env:")) {
        throw new LLMCheckError(
          "VALIDATION_ERROR",
          "Webhook secretHeader cannot use env:* references; pass the raw secret (stored AES-256-GCM encrypted)",
        );
      }
      if (w.secretHeader?.trim().startsWith("enc:")) {
        throw new LLMCheckError(
          "VALIDATION_ERROR",
          "Webhook secretHeader cannot supply raw enc:* ciphertext directly",
        );
      }
    }
    const protectedWebhooks = input.webhooks.map((w) => ({
      ...w,
      url: protectApiKeyRef(w.url, this.dataDir, { aad: webhookAad }).storedRef,
      ...(w.secretHeader
        ? {
            secretHeader: protectApiKeyRef(w.secretHeader, this.dataDir, {
              aad: webhookAad,
            }).storedRef,
          }
        : {}),
    }));

    return runInTransaction(this.db, () => {
      const target = this.db
        .query("SELECT id, name FROM targets WHERE name = ?")
        .get(input.targetName) as { id?: string; name?: string } | null;
      if (!target?.id || !target?.name) {
        throw new LLMCheckError(
          "TARGET_NOT_FOUND",
          `Target "${input.targetName}" does not exist`,
        );
      }

      const existing = this.db
        .query("SELECT id FROM monitors WHERE name = ?")
        .get(input.name);
      if (existing) {
        throw new LLMCheckError(
          "TARGET_CONFLICT",
          `Monitor "${input.name}" already exists`,
        );
      }

      if (opts?.uniqueActiveTuple) {
        const activeConflict = this.db
          .query(
            "SELECT id FROM monitors WHERE enabled = 1 AND target_name = ? AND model = ? AND protocol = ? LIMIT 1",
          )
          .get(target.name, input.model, input.protocol);
        if (activeConflict) {
          throw new LLMCheckError(
            "TARGET_CONFLICT",
            `Active monitor already exists for target "${target.name}", model "${input.model}", protocol "${input.protocol}"`,
          );
        }
      }

      const id = `mon_${randomUUID().slice(0, 10)}`;
      const now = new Date().toISOString();
      this.db
        .query(
          `INSERT INTO monitors (id, name, target_id, target_name, model, protocol, mode, interval_sec, concurrency, preset, test_set_id, test_set_name, enabled, webhooks_json, consecutive_failure_threshold, drift_alert_threshold, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.name,
          String(target.id),
          String(target.name),
          input.model,
          input.protocol,
          input.mode ?? "availability",
          input.intervalSec,
          input.concurrency ?? null,
          input.preset,
          input.testSetId ?? null,
          input.testSetName ?? null,
          input.enabled ? 1 : 0,
          JSON.stringify(protectedWebhooks),
          input.consecutiveFailureThreshold,
          input.driftAlertThreshold ?? 75,
          now,
        );
      return this.getMonitorById(id)!;
    });
  }

  getMonitorById(
    id: string,
    includeEncryptedWebhookSecrets = false,
  ): MonitorRecord | null {
    const row = this.db
      .query("SELECT * FROM monitors WHERE id = ?")
      .get(id) as Record<string, unknown> | null;
    return row ? this.mapMonitorRow(row, includeEncryptedWebhookSecrets) : null;
  }

  listMonitors(): MonitorRecord[] {
    const rows = this.db
      .query("SELECT * FROM monitors ORDER BY created_at DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapMonitorRow(r, false));
  }

  deleteMonitor(id: string): boolean {
    const res = this.db.query("DELETE FROM monitors WHERE id = ?").run(id);
    return res.changes > 0;
  }

  updateMonitorBaseline(
    monitorId: string,
    baselineMean: number,
    sampleCount: number,
  ): void {
    this.db
      .query(
        "UPDATE monitors SET baseline_full_blood_mean = ?, baseline_sample_count = ? WHERE id = ?",
      )
      .run(baselineMean, sampleCount, monitorId);
  }

  recordMonitorTick(tick: MonitorTick): void {
    runInTransaction(this.db, () => {
      this.db
        .query(
          `INSERT INTO monitor_ticks (id, monitor_id, run_id, available, ttft_ms, latency_ms, score, full_blood_score, fingerprint_jsd, capability_pass_rate, decode_tps, ewma_score, cusum_neg, drift_detected, error_code, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          tick.id,
          tick.monitorId,
          tick.runId ?? null,
          tick.available ? 1 : 0,
          tick.ttftMs ?? null,
          tick.latencyMs,
          tick.score ?? null,
          tick.fullBloodScore ?? null,
          tick.fingerprintJsd ?? null,
          tick.capabilityPassRate ?? null,
          tick.decodeTps ?? null,
          tick.ewmaScore ?? null,
          tick.cusumNeg ?? null,
          tick.driftDetected !== undefined
            ? tick.driftDetected
              ? 1
              : 0
            : null,
          tick.errorCode ?? null,
          tick.checkedAt,
        );
      this.db
        .query("UPDATE monitors SET last_run_at = ? WHERE id = ?")
        .run(tick.checkedAt, tick.monitorId);
    });
  }

  getRecentTicks(monitorId: string, limit = 10): MonitorTick[] {
    const rows = this.db
      .query(
        "SELECT * FROM monitor_ticks WHERE monitor_id = ? ORDER BY checked_at DESC, rowid DESC LIMIT ?",
      )
      .all(monitorId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTickRow(r));
  }

  getMonitorHeatmap(
    monitorId: string,
    range: MonitorHeatmapRange,
  ): MonitorHeatmap {
    const { sinceIso } = getHeatmapWindow(range);
    const rows = this.db
      .query(
        "SELECT available, ttft_ms, latency_ms, full_blood_score, decode_tps, drift_detected, checked_at FROM monitor_ticks WHERE monitor_id = ? AND checked_at >= ? ORDER BY checked_at ASC",
      )
      .all(monitorId, sinceIso) as Array<Record<string, unknown>>;

    const ticks: MonitorHeatmapTickInput[] = rows.map((r) => ({
      available: Number(r.available) === 1,
      ttftMs:
        r.ttft_ms !== null && r.ttft_ms !== undefined
          ? Number(r.ttft_ms)
          : undefined,
      latencyMs: Number(r.latency_ms),
      fullBloodScore:
        r.full_blood_score !== null && r.full_blood_score !== undefined
          ? Number(r.full_blood_score)
          : undefined,
      decodeTps:
        r.decode_tps !== null && r.decode_tps !== undefined
          ? Number(r.decode_tps)
          : undefined,
      driftDetected:
        r.drift_detected !== null && r.drift_detected !== undefined
          ? Number(r.drift_detected) === 1
          : undefined,
      checkedAt: String(r.checked_at),
    }));

    const monRow = this.db
      .query("SELECT drift_alert_threshold FROM monitors WHERE id = ?")
      .get(monitorId) as { drift_alert_threshold?: number } | null;
    const driftAlertThreshold = Number(monRow?.drift_alert_threshold ?? 75);

    return computeMonitorHeatmap({
      monitorId,
      range,
      ticks,
      driftAlertThreshold,
    });
  }

  recordAlertDelivery(entry: AlertDeliveryInput): void {
    this.db
      .query(
        `INSERT INTO alert_deliveries (id, monitor_id, tick_id, webhook_url, status, attempt_count, last_error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.id,
        entry.monitorId,
        entry.tickId,
        entry.webhookUrl,
        entry.status,
        entry.attemptCount,
        entry.lastError ?? null,
        new Date().toISOString(),
      );
  }

  listAlertDeliveries(monitorId: string, limit = 50): AlertDeliveryRecord[] {
    const safeLimit =
      typeof limit === "number" && Number.isFinite(limit)
        ? Math.min(200, Math.max(1, Math.floor(limit)))
        : 50;
    const rows = this.db
      .query(
        "SELECT * FROM alert_deliveries WHERE monitor_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
      )
      .all(monitorId, safeLimit) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: String(r.id),
      monitorId: String(r.monitor_id),
      tickId: String(r.tick_id),
      webhookUrl: String(r.webhook_url),
      status: r.status === "sent" ? "sent" : "failed",
      attemptCount: Number(r.attempt_count),
      lastError: r.last_error ? String(r.last_error) : undefined,
      createdAt: String(r.created_at),
    }));
  }

  private mapTickRow(r: Record<string, unknown>): MonitorTick {
    return {
      id: String(r.id),
      monitorId: String(r.monitor_id),
      runId: r.run_id ? String(r.run_id) : undefined,
      available: Number(r.available) === 1,
      ttftMs: r.ttft_ms !== null ? Number(r.ttft_ms) : undefined,
      latencyMs: Number(r.latency_ms),
      score: r.score !== null ? Number(r.score) : undefined,
      fullBloodScore:
        r.full_blood_score !== null && r.full_blood_score !== undefined
          ? Number(r.full_blood_score)
          : undefined,
      fingerprintJsd:
        r.fingerprint_jsd !== null && r.fingerprint_jsd !== undefined
          ? Number(r.fingerprint_jsd)
          : undefined,
      capabilityPassRate:
        r.capability_pass_rate !== null && r.capability_pass_rate !== undefined
          ? Number(r.capability_pass_rate)
          : undefined,
      decodeTps:
        r.decode_tps !== null && r.decode_tps !== undefined
          ? Number(r.decode_tps)
          : undefined,
      ewmaScore:
        r.ewma_score !== null && r.ewma_score !== undefined
          ? Number(r.ewma_score)
          : undefined,
      cusumNeg:
        r.cusum_neg !== null && r.cusum_neg !== undefined
          ? Number(r.cusum_neg)
          : undefined,
      driftDetected:
        r.drift_detected !== null && r.drift_detected !== undefined
          ? Number(r.drift_detected) === 1
          : undefined,
      errorCode: r.error_code ? String(r.error_code) : undefined,
      checkedAt: String(r.checked_at),
    };
  }

  private mapMonitorRow(
    row: Record<string, unknown>,
    includeEncryptedSecrets: boolean,
  ): MonitorRecord {
    const name = String(row.name);
    const webhookAad = aadForMonitorWebhook(name);
    const rawHooks = JSON.parse(
      String(row.webhooks_json ?? "[]"),
    ) as MonitorRecord["webhooks"];
    const decryptedHooks = rawHooks.map((h) => ({
      ...h,
      url: h.url.startsWith("enc:")
        ? resolveApiKeyRef(h.url, this.dataDir, {
            allowEnv: false,
            allowEnc: true,
            aad: webhookAad,
          })
        : h.url,
    }));
    const webhooks = includeEncryptedSecrets
      ? decryptedHooks
      : decryptedHooks.map((h) => ({
          ...h,
          url: redactUrl(h.url),
          ...(h.secretHeader ? { secretHeader: "***" } : {}),
        }));
    return {
      id: String(row.id),
      name,
      targetId: row.target_id ? String(row.target_id) : null,
      targetName: String(row.target_name),
      model: String(row.model),
      protocol: row.protocol as MonitorRecord["protocol"],
      mode: (row.mode === "full-blood-drift"
        ? "full-blood-drift"
        : "availability") as MonitorRecord["mode"],
      intervalSec: Number(row.interval_sec),
      ...(row.concurrency != null
        ? { concurrency: Number(row.concurrency) }
        : {}),
      preset: row.preset as MonitorRecord["preset"],
      ...(row.test_set_id ? { testSetId: String(row.test_set_id) } : {}),
      ...(row.test_set_name ? { testSetName: String(row.test_set_name) } : {}),
      enabled: Number(row.enabled) === 1,
      webhooks,
      consecutiveFailureThreshold: Number(
        row.consecutive_failure_threshold ?? 2,
      ),
      driftAlertThreshold: Number(row.drift_alert_threshold ?? 75),
      ...(row.baseline_full_blood_mean !== null &&
      row.baseline_full_blood_mean !== undefined
        ? { baselineFullBloodMean: Number(row.baseline_full_blood_mean) }
        : {}),
      ...(row.baseline_sample_count !== null &&
      row.baseline_sample_count !== undefined &&
      Number(row.baseline_sample_count) > 0
        ? { baselineSampleCount: Number(row.baseline_sample_count) }
        : {}),
      lastRunAt: row.last_run_at ? String(row.last_run_at) : undefined,
      createdAt: String(row.created_at),
    };
  }
}
