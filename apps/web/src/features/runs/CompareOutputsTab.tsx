import React, { useMemo, useState } from "react";
import type { CaseResult } from "@llmcheck/spec";
import {
  formatDurationCompact,
  formatProtocolCompact,
  formatStatus,
  useI18n,
} from "../../shared/i18n/index.tsx";
import { StatusPill, toneForStatus } from "../../shared/ui/index.ts";
import { cleanCaseTitle } from "./CasesDiagnosticsTab.tsx";

interface CompareOutputsTabProps {
  cases: CaseResult[];
}

export function CompareOutputsTab({ cases }: CompareOutputsTabProps) {
  const { locale, t } = useI18n();
  const [showBuiltInProbes, setShowBuiltInProbes] = useState(false);

  const grouped = useMemo(() => {
    const map = new Map<
      string,
      {
        title: string;
        prompt?: string;
        items: CaseResult[];
        hasTextOutput: boolean;
      }
    >();
    for (const c of cases) {
      const baseId =
        typeof c.metrics.caseBaseId === "string"
          ? c.metrics.caseBaseId
          : c.caseId.replace(/@[^@]+$/, "");
      const title =
        typeof c.metrics.caseTitle === "string"
          ? c.metrics.caseTitle
          : cleanCaseTitle(c.title, locale, c.model, c.protocol);
      const prompt =
        typeof c.metrics.promptPreview === "string"
          ? c.metrics.promptPreview
          : undefined;
      const hasText =
        (typeof c.metrics.outputPreview === "string" &&
          c.metrics.outputPreview.trim().length > 0) ||
        (typeof c.metrics.thinkingPreview === "string" &&
          c.metrics.thinkingPreview.trim().length > 0);
      const existing = map.get(baseId);
      if (existing) {
        existing.items.push(c);
        if (hasText) existing.hasTextOutput = true;
      } else {
        map.set(baseId, { title, prompt, items: [c], hasTextOutput: hasText });
      }
    }
    return Array.from(map.entries()).sort(([, a], [, b]) => {
      if (a.hasTextOutput !== b.hasTextOutput) {
        return a.hasTextOutput ? -1 : 1;
      }
      const aMulti = a.items.length > 1 ? 1 : 0;
      const bMulti = b.items.length > 1 ? 1 : 0;
      if (aMulti !== bMulti) return bMulti - aMulti;
      return b.items.length - a.items.length;
    });
  }, [cases, locale]);

  const textGroups = useMemo(
    () => grouped.filter(([, g]) => g.hasTextOutput || g.items.length > 1),
    [grouped],
  );
  const probeOnlyCases = useMemo(
    () =>
      grouped
        .filter(([, g]) => !g.hasTextOutput && g.items.length === 1)
        .map(([, g]) => g.items[0]!),
    [grouped],
  );

  if (grouped.length === 0) {
    return (
      <section className="card">
        <div className="muted text-sm">
          {t("暂无可对比的输出记录。", "No case outputs to compare.")}
        </div>
      </section>
    );
  }

  return (
    <div className="bento-stack">
      {textGroups.length === 0 && (
        <section className="card card-compact">
          <div className="row-between row-wrap gap-sm">
            <div>
              <h2 className="card-title">
                {t("内置协议探针汇总", "Built-in Probe Summary")}
              </h2>
              <p className="card-desc">
                {t(
                  "本次运行均为内置自动化探针（无多参数业务文本对比）。下方以紧凑表格展示各探针的协议、延迟与吞吐对比；在「测试方案库」添加自定义业务题后，此处会自动并排展示模型回答全文。",
                  "This run contains built-in automated probes without multi-variant text prompts. Add custom scenario prompts in Test Playbooks to compare full replies side-by-side here.",
                )}
              </p>
            </div>
            <span className="pill mono">
              {probeOnlyCases.length} {t("项", "probes")}
            </span>
          </div>
        </section>
      )}

      {textGroups.map(([baseId, group]) => (
        <section key={baseId} className="card bento-stack">
          <div>
            <div className="row row-wrap gap-sm">
              <strong className="text-base-strong">{group.title}</strong>
              {group.title !== baseId && (
                <span className="pill mono">{baseId}</span>
              )}
              <span className="muted text-xs">
                {group.items.length > 1
                  ? t(
                      `${group.items.length} 组参数/模型对比`,
                      `${group.items.length} variants`,
                    )
                  : t("文本输出详情", "Output preview")}
              </span>
            </div>
            {group.prompt && (
              <div
                className="muted text-xs mt-xs"
                style={{ whiteSpace: "pre-wrap" }}
              >
                {group.prompt}
              </div>
            )}
          </div>

          <div
            style={{
              display: "grid",
              gridTemplateColumns:
                "repeat(auto-fit, minmax(min(300px, 100%), 1fr))",
              gap: 12,
              overflowWrap: "anywhere",
            }}
          >
            {group.items.map((c) => {
              const outputPreview =
                typeof c.metrics.outputPreview === "string"
                  ? c.metrics.outputPreview
                  : "";
              const thinkingPreview =
                typeof c.metrics.thinkingPreview === "string"
                  ? c.metrics.thinkingPreview
                  : "";
              const matrixVariant = c.metrics.matrixVariant as
                Record<string, unknown> | undefined;
              const aiReview = c.metrics.aiReview as
                | {
                    score?: number;
                    passed?: boolean;
                    reason?: string;
                    judgeModel?: string;
                  }
                | undefined;
              const sandboxCheck = c.metrics.sandboxCheck as
                | { passed?: boolean; exitCode?: number; output?: string }
                | undefined;

              return (
                <div key={c.id} className="inset-tile stack-xs">
                  <div className="row-between gap-xs">
                    <strong className="mono text-xs">{c.model}</strong>
                    <StatusPill
                      label={formatStatus(c.status, locale)}
                      tone={toneForStatus(c.status)}
                    />
                  </div>
                  <div className="muted text-xs mono">
                    {formatProtocolCompact(c.protocol, locale)} · {c.driver}
                    {matrixVariant
                      ? ` · ${Object.entries(matrixVariant)
                          .map(([k, v]) => `${k}=${String(v)}`)
                          .join(" ")}`
                      : ""}
                  </div>
                  <div className="row row-wrap gap-xs text-xs mono">
                    <span>{formatDurationCompact(c.durationMs)}</span>
                    {c.ttftMs !== undefined && (
                      <span>TTFT {formatDurationCompact(c.ttftMs)}</span>
                    )}
                    {c.tps !== undefined && <span>{c.tps} tok/s</span>}
                    {c.usage?.outputTokens !== undefined && (
                      <span>{c.usage.outputTokens} tok</span>
                    )}
                  </div>

                  {aiReview && aiReview.score !== undefined && (
                    <div
                      className="pill mono"
                      style={{ alignSelf: "flex-start" }}
                    >
                      AI ({aiReview.judgeModel}): {aiReview.score}/100
                    </div>
                  )}
                  {aiReview?.reason && (
                    <div className="muted text-xs">{aiReview.reason}</div>
                  )}

                  {sandboxCheck && (
                    <div className="text-xs mono">
                      Sandbox:{" "}
                      {sandboxCheck.passed
                        ? "PASS"
                        : `FAIL (exit ${sandboxCheck.exitCode})`}
                    </div>
                  )}

                  {outputPreview ? (
                    <pre
                      className="mono text-xs"
                      style={{
                        whiteSpace: "pre-wrap",
                        wordBreak: "break-word",
                        maxHeight: 240,
                        overflow: "auto",
                        margin: 0,
                        padding: 10,
                        background: "var(--surface)",
                        borderRadius: 8,
                        border: "1px solid var(--border)",
                      }}
                    >
                      {outputPreview}
                    </pre>
                  ) : (
                    <div className="muted text-xs">
                      {t(
                        "（内置探针或无文本输出）",
                        "(Built-in probe or empty text)",
                      )}
                    </div>
                  )}

                  {thinkingPreview && (
                    <details>
                      <summary
                        className="muted text-xs"
                        style={{ cursor: "pointer" }}
                      >
                        {t("查看思考过程", "Show thinking trace")}
                      </summary>
                      <pre
                        className="mono text-xs mt-2xs"
                        style={{
                          whiteSpace: "pre-wrap",
                          maxHeight: 160,
                          overflow: "auto",
                          margin: 0,
                        }}
                      >
                        {thinkingPreview}
                      </pre>
                    </details>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      ))}

      {/* Compact table for built-in probes without text output (replaces 4000px of empty cards!) */}
      {probeOnlyCases.length > 0 && (
        <section className="card">
          <div className="card-head card-head-compact">
            <div>
              <h3 className="card-title">
                {t(
                  `内置探针指标一览 (${probeOnlyCases.length})`,
                  `Built-in Probes Matrix (${probeOnlyCases.length})`,
                )}
              </h3>
            </div>
            {textGroups.length > 0 && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setShowBuiltInProbes((v) => !v)}
              >
                {showBuiltInProbes
                  ? t("收起探针表", "Hide Probes")
                  : t("展开探针表", "Show Probes")}
              </button>
            )}
          </div>
          {(textGroups.length === 0 || showBuiltInProbes) && (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>{t("探针项", "Probe")}</th>
                    <th className="nowrap">
                      {t("模型 / 协议", "Model / Protocol")}
                    </th>
                    <th className="nowrap">{t("总耗时", "Total")}</th>
                    <th className="nowrap">TTFT</th>
                    <th className="nowrap">TPS</th>
                    <th className="nowrap">{t("输出 Token", "Output Tok")}</th>
                    <th className="nowrap">{t("状态", "Status")}</th>
                  </tr>
                </thead>
                <tbody>
                  {probeOnlyCases.map((c) => (
                    <tr key={c.id}>
                      <td>
                        <div className="fw-medium text-sm">
                          {cleanCaseTitle(c.title, locale, c.model, c.protocol)}
                        </div>
                        <div className="muted text-xs mono">{c.caseId}</div>
                      </td>
                      <td className="mono text-xs nowrap">
                        <div>{c.model}</div>
                        <div className="muted">
                          {formatProtocolCompact(c.protocol, locale)} ·{" "}
                          {c.driver}
                        </div>
                      </td>
                      <td className="mono nowrap">
                        {formatDurationCompact(c.durationMs)}
                      </td>
                      <td className="mono nowrap">
                        {c.ttftMs !== undefined
                          ? formatDurationCompact(c.ttftMs)
                          : "—"}
                      </td>
                      <td className="mono nowrap">
                        {c.tps !== undefined ? `${c.tps} tok/s` : "—"}
                      </td>
                      <td className="mono nowrap">
                        {c.usage?.outputTokens !== undefined
                          ? c.usage.outputTokens.toLocaleString()
                          : "—"}
                      </td>
                      <td className="nowrap">
                        <StatusPill
                          label={formatStatus(c.status, locale)}
                          tone={toneForStatus(c.status)}
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
