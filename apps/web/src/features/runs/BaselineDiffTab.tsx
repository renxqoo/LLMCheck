import React, { useState } from "react";
import type { BaselineRecord, RunDiffReport, RunSummary } from "@llmcheck/spec";
import { api } from "../../api/index.ts";
import {
  formatDateTime,
  formatStatus,
  useI18n,
} from "../../shared/i18n/index.tsx";
import { InsetTile } from "../../shared/ui/index.ts";
import { toErrorMessage } from "../../shared/utils/errors.ts";

interface BaselineDiffTabProps {
  runId: string;
  runs: RunSummary[];
  baselines: BaselineRecord[];
  onBaselinesChanged: () => Promise<void>;
  onError: (message: string | null) => void;
}

export function BaselineDiffTab({
  runId,
  runs,
  baselines,
  onBaselinesChanged,
  onError,
}: BaselineDiffTabProps) {
  const { locale, t } = useI18n();
  const [baselineName, setBaselineName] = useState("");
  const [compareId, setCompareId] = useState("");
  const [deletingName, setDeletingName] = useState<string | null>(null);
  const [diff, setDiff] = useState<RunDiffReport | null>(null);

  const handlePinBaseline = async () => {
    if (!baselineName.trim()) return;
    onError(null);
    try {
      await api.setBaseline({
        name: baselineName.trim(),
        runId,
      });
      setBaselineName("");
      await onBaselinesChanged();
    } catch (err) {
      onError(toErrorMessage(err));
    }
  };

  const handleDeleteBaseline = async (name: string) => {
    onError(null);
    setDeletingName(name);
    try {
      await api.deleteBaseline(name);
      if (compareId === `baseline:${name}`) {
        setCompareId("");
      }
      await onBaselinesChanged();
    } catch (err) {
      onError(toErrorMessage(err));
    } finally {
      setDeletingName(null);
    }
  };

  const handleDiff = async (overrideTarget?: string) => {
    const target = overrideTarget ?? compareId;
    if (!target) return;
    if (overrideTarget) setCompareId(overrideTarget);
    onError(null);
    try {
      const res = target.startsWith("baseline:")
        ? await api.diffBaseline(target.slice("baseline:".length), runId)
        : await api.diffRuns(
            target.startsWith("run:") ? target.slice("run:".length) : target,
            runId,
          );
      setDiff(res.diff);
    } catch (err) {
      onError(toErrorMessage(err));
    }
  };

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2 className="card-title">
            {t("黄金基线与回归对比", "Golden Baselines & Regression Diff")}
          </h2>
          <p className="card-desc">
            {t(
              "将已确认正常的运行固定为命名基线，随时对比新运行是否出现得分或延迟回退。",
              "Pin known-good runs as named baselines and compare any new run for score or latency regressions.",
            )}
          </p>
        </div>
      </div>

      <div className="bento-2-eq">
        <div className="inset-tile inset-tile-lg">
          <div className="inset-tile-label mb-sm">
            {t("固定当前运行", "Pin Current Run")}
          </div>
          <div className="row gap-sm">
            <input
              type="text"
              placeholder={t(
                "基线名称（如 prod-v1）",
                "Baseline name (e.g. prod-v1)",
              )}
              value={baselineName}
              onChange={(e) => setBaselineName(e.target.value)}
            />
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void handlePinBaseline()}
              disabled={!baselineName.trim()}
            >
              {t("固定为基线", "Pin Baseline")}
            </button>
          </div>
        </div>

        <div className="inset-tile inset-tile-lg">
          <div className="inset-tile-label mb-sm">
            {t("选择对比对象", "Compare Against")}
          </div>
          <div className="row gap-sm">
            <select
              value={compareId}
              onChange={(e) => setCompareId(e.target.value)}
            >
              <option value="">
                {t("选择历史运行或基线…", "Choose run or baseline…")}
              </option>
              {baselines.map((b) => (
                <option key={`bl-${b.name}`} value={`baseline:${b.name}`}>
                  [{t("基线", "Baseline")}] {b.name} ({b.runId} ·{" "}
                  {b.overallScore})
                </option>
              ))}
              {runs
                .filter((r) => r.id !== runId)
                .map((r) => (
                  <option key={r.id} value={`run:${r.id}`}>
                    {r.id} · {r.targetName} ({r.scorecard.overall})
                  </option>
                ))}
            </select>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void handleDiff()}
              disabled={!compareId}
            >
              {t("执行对比", "Run Diff")}
            </button>
          </div>
        </div>
      </div>

      {baselines.length > 0 && (
        <div className="mt-md">
          <div className="section-label">
            <span>
              {t(
                `已固定的黄金基线 (${baselines.length})`,
                `Pinned Golden Baselines (${baselines.length})`,
              )}
            </span>
          </div>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>{t("基线名称", "Baseline")}</th>
                  <th>{t("来源运行", "Run ID")}</th>
                  <th>{t("综合分", "Score")}</th>
                  <th>{t("创建时间", "Pinned At")}</th>
                  <th className="text-right">{t("操作", "Actions")}</th>
                </tr>
              </thead>
              <tbody>
                {baselines.map((b) => (
                  <tr key={b.name}>
                    <td className="fw-semibold mono nowrap">{b.name}</td>
                    <td className="mono muted nowrap">{b.runId}</td>
                    <td className="mono nowrap">{b.overallScore} / 100</td>
                    <td className="muted text-xs nowrap">
                      {formatDateTime(b.createdAt, locale)}
                    </td>
                    <td className="text-right nowrap">
                      <div
                        className="row gap-xs"
                        style={{ justifyContent: "flex-end" }}
                      >
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => void handleDiff(`baseline:${b.name}`)}
                        >
                          {t("对比当前", "Diff")}
                        </button>
                        <button
                          type="button"
                          className="btn btn-danger btn-sm"
                          disabled={deletingName === b.name}
                          onClick={() => void handleDeleteBaseline(b.name)}
                        >
                          {deletingName === b.name
                            ? t("删除中…", "Removing…")
                            : t("删除", "Delete")}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {diff && (
        <div className="mt-lg">
          <div className="inset-grid-4 mb-md">
            <InsetTile
              label={t("总分变化", "Overall Delta")}
              value={
                diff.overallDelta >= 0
                  ? `+${diff.overallDelta}`
                  : `${diff.overallDelta}`
              }
              sub={`${diff.targetA} → ${diff.targetB}`}
            />
            <InsetTile
              label={t("稳定性 / 协议", "Stability / Protocol")}
              value={`${diff.stabilityDelta >= 0 ? "+" : ""}${diff.stabilityDelta} / ${diff.protocolDelta >= 0 ? "+" : ""}${diff.protocolDelta}`}
              sub={t("稳定性与协议分项变化", "Stability & protocol delta")}
            />
            <InsetTile
              label={t("计费 / 真伪", "Billing / Auth")}
              value={`${diff.billingDelta >= 0 ? "+" : ""}${diff.billingDelta} / ${diff.authenticityDelta >= 0 ? "+" : ""}${diff.authenticityDelta}`}
              sub={t("计费与模型真伪变化", "Billing & authenticity delta")}
            />
            <InsetTile
              label={t("回归 / 恢复", "Regress / Improve")}
              value={`${diff.regressions.length} / ${diff.improvements.length}`}
              sub={t("变差 / 修复用例数", "Degraded / recovered cases")}
            />
          </div>

          {diff.regressions.length > 0 && (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>{t("回归用例", "Regressed Case")}</th>
                    <th>{t("协议", "Protocol")}</th>
                    <th>{t("状态变化 A → B", "Status A → B")}</th>
                    <th>TTFT Δ</th>
                  </tr>
                </thead>
                <tbody>
                  {diff.regressions.map((item) => (
                    <tr key={item.key}>
                      <td className="mono">{item.caseId}</td>
                      <td className="mono muted nowrap">{item.protocol}</td>
                      <td className="mono nowrap">
                        {item.statusA
                          ? formatStatus(item.statusA, locale)
                          : "—"}{" "}
                        →{" "}
                        {item.statusB
                          ? formatStatus(item.statusB, locale)
                          : "—"}
                      </td>
                      <td className="mono nowrap">
                        {item.ttftDeltaMs !== undefined
                          ? `${item.ttftDeltaMs >= 0 ? "+" : ""}${Math.round(item.ttftDeltaMs)}ms`
                          : "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
