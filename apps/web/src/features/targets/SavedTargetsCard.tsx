import React, { useMemo, useState } from "react";
import type { RunSummary, TargetSummary } from "@llmcheck/spec";
import { api } from "../../api/index.ts";
import {
  formatDateTime,
  formatDurationCompact,
  formatProtocolCompact,
  useI18n,
} from "../../shared/i18n/index.tsx";
import { EmptyState, Icons, StatusPill } from "../../shared/ui/index.ts";
import { toErrorMessage } from "../../shared/utils/errors.ts";

interface PingResult {
  status: "testing" | "ok" | "err";
  latencyMs?: number;
  modelCount?: number;
  message?: string;
}

interface SavedTargetsCardProps {
  targets: TargetSummary[];
  runs?: RunSummary[];
  onDeleted: () => void;
  onEdit?: (target: TargetSummary) => void;
  onAuditTarget?: (targetName: string) => void;
  onAddNew?: () => void;
  onError: (message: string | null) => void;
}

export function SavedTargetsCard({
  targets,
  runs = [],
  onDeleted,
  onEdit,
  onAuditTarget,
  onAddNew,
  onError,
}: SavedTargetsCardProps) {
  const { locale, t } = useI18n();
  const [pings, setPings] = useState<Record<string, PingResult>>({});

  const statsByTarget = useMemo(() => {
    const map = new Map<string, { latest: RunSummary; totalRuns: number }>();
    for (const run of runs) {
      const existing = map.get(run.targetName);
      if (!existing) {
        map.set(run.targetName, { latest: run, totalRuns: 1 });
      } else {
        existing.totalRuns += 1;
      }
    }
    return map;
  }, [runs]);

  const handleDelete = async (id: string) => {
    onError(null);
    try {
      await api.deleteTarget(id);
      onDeleted();
    } catch (err) {
      onError(toErrorMessage(err));
    }
  };

  const handlePing = async (target: TargetSummary) => {
    onError(null);
    setPings((prev) => ({ ...prev, [target.id]: { status: "testing" } }));
    const started = performance.now();
    try {
      const proto = target.protocols[0] ?? "openai-chat";
      const res = await api.discover({ targetName: target.name }, proto);
      const elapsed = Math.round(performance.now() - started);
      setPings((prev) => ({
        ...prev,
        [target.id]: {
          status: "ok",
          latencyMs: elapsed,
          modelCount: res.models.length,
        },
      }));
    } catch (err) {
      setPings((prev) => ({
        ...prev,
        [target.id]: {
          status: "err",
          message: toErrorMessage(err),
        },
      }));
    }
  };

  if (targets.length === 0) {
    return (
      <section className="card">
        <EmptyState
          icon={<Icons.Server size={18} />}
          title={t("尚未配置任何渠道", "No channels configured yet")}
          description={t(
            "添加常用官方、AI 网关或中转站渠道后，可在首页快速体检、渠道 PK 验收与定时巡检中一键复用。",
            "Save official, gateway, or relay channels to reuse them across Quick Checks, Channel PK, and Monitors.",
          )}
          action={
            onAddNew ? (
              <button
                type="button"
                className="btn btn-primary"
                onClick={onAddNew}
              >
                <Icons.Plus size={14} />
                <span>{t("添加第一个渠道", "Add First Channel")}</span>
              </button>
            ) : undefined
          }
        />
      </section>
    );
  }

  return (
    <div className="relay-asset-grid">
      {targets.map((target) => {
        const stats = statsByTarget.get(target.name);
        const lastRun = stats?.latest;
        const ping = pings[target.id];
        const gradeTone = !lastRun
          ? "neutral"
          : lastRun.scorecard.grade === "A" || lastRun.scorecard.grade === "B"
            ? "ok"
            : lastRun.scorecard.grade === "F" || lastRun.caseFailed > 0
              ? "err"
              : "warn";

        return (
          <section key={target.id} className="relay-asset-card">
            <div className="row-between gap-sm">
              <div className="min-w-0">
                <div className="row row-wrap gap-xs">
                  <strong className="mono text-base-strong">
                    {target.name}
                  </strong>
                  {lastRun ? (
                    <StatusPill
                      label={`${lastRun.scorecard.grade} · ${lastRun.scorecard.overall}`}
                      tone={gradeTone}
                      mono
                    />
                  ) : (
                    <span className="pill text-xs">
                      {t("尚未体检", "Unchecked")}
                    </span>
                  )}
                </div>
                <div
                  className="muted text-xs mono truncate mt-2xs"
                  title={target.baseUrl}
                >
                  {target.baseUrl}
                </div>
              </div>
              <span className="pill mono text-xs shrink-0">
                {target.apiKeyPreview}
              </span>
            </div>

            <div className="chip-group m-0">
              {target.protocols.map((p) => (
                <span key={p} className="pill text-xs">
                  {formatProtocolCompact(p, locale)}
                </span>
              ))}
              {target.defaultModel && (
                <span className="pill mono text-xs">{target.defaultModel}</span>
              )}
              {target.pricing?.multiplier !== undefined &&
                target.pricing.multiplier !== 1 && (
                  <span className="pill mono text-xs">
                    {target.pricing.multiplier}x
                  </span>
                )}
            </div>

            {target.notes && (
              <div className="text-xs muted">{target.notes}</div>
            )}

            <div className="relay-asset-metrics">
              <div className="inset-tile">
                <div className="inset-tile-label">
                  {t("历史体检", "Audits")}
                </div>
                <div className="inset-tile-value mono">
                  {stats?.totalRuns ?? 0}
                </div>
              </div>
              <div className="inset-tile">
                <div className="inset-tile-label">
                  {t("最近通过", "Last Pass")}
                </div>
                <div className="inset-tile-value mono">
                  {lastRun ? `${lastRun.casePassed}/${lastRun.caseTotal}` : "—"}
                </div>
              </div>
              <div className="inset-tile">
                <div className="inset-tile-label">
                  {t("最近体检", "Last Run")}
                </div>
                <div className="inset-tile-value mono">
                  {lastRun
                    ? formatDateTime(lastRun.createdAt, locale).split(" ")[0]
                    : "—"}
                </div>
              </div>
            </div>

            {ping && (
              <div
                className={`diagnosis-item ${
                  ping.status === "ok"
                    ? "ok"
                    : ping.status === "err"
                      ? "err"
                      : "neutral"
                }`}
                style={{ padding: "7px 10px", fontSize: 12 }}
              >
                {ping.status === "testing" ? (
                  <span>
                    {t("正在探测连通性与可用模型…", "Pinging endpoint…")}
                  </span>
                ) : ping.status === "ok" ? (
                  <span>
                    <Icons.Check size={12} />{" "}
                    {t(
                      `连通正常 · 发现 ${ping.modelCount} 个模型 · 耗时 ${formatDurationCompact(ping.latencyMs ?? 0)}`,
                      `Connected · ${ping.modelCount} models · ${formatDurationCompact(ping.latencyMs ?? 0)}`,
                    )}
                  </span>
                ) : (
                  <span>
                    <Icons.AlertTriangle size={12} /> {ping.message}
                  </span>
                )}
              </div>
            )}

            <div className="row-between row-wrap gap-xs relay-asset-foot">
              <div className="row row-wrap gap-xs">
                {onAuditTarget && (
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => onAuditTarget(target.name)}
                  >
                    <span>{t("去体检", "Audit")}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={ping?.status === "testing"}
                  onClick={() => void handlePing(target)}
                >
                  <Icons.Zap size={12} />
                  <span>
                    {ping?.status === "testing"
                      ? t("测活中…", "Pinging…")
                      : t("一键测活", "Ping")}
                  </span>
                </button>
                {onEdit && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => onEdit(target)}
                  >
                    <Icons.Edit size={12} />
                    <span>{t("编辑", "Edit")}</span>
                  </button>
                )}
              </div>
              <button
                type="button"
                className="btn btn-danger btn-sm"
                onClick={() => void handleDelete(target.id)}
              >
                {t("删除", "Delete")}
              </button>
            </div>
          </section>
        );
      })}
    </div>
  );
}
