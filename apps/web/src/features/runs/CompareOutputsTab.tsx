import React, { useMemo } from "react";
import type { CaseResult } from "@llmcheck/spec";
import { formatStatus, useI18n } from "../../shared/i18n/index.tsx";
import { StatusPill, toneForStatus } from "../../shared/ui/index.ts";

interface CompareOutputsTabProps {
  cases: CaseResult[];
}

export function CompareOutputsTab({ cases }: CompareOutputsTabProps) {
  const { locale, t } = useI18n();

  const grouped = useMemo(() => {
    const map = new Map<
      string,
      { title: string; prompt?: string; items: CaseResult[] }
    >();
    for (const c of cases) {
      const baseId =
        typeof c.metrics.caseBaseId === "string"
          ? c.metrics.caseBaseId
          : c.caseId.replace(/@[^@]+$/, "");
      const title =
        typeof c.metrics.caseTitle === "string" ? c.metrics.caseTitle : baseId;
      const prompt =
        typeof c.metrics.promptPreview === "string"
          ? c.metrics.promptPreview
          : undefined;
      const existing = map.get(baseId);
      if (existing) {
        existing.items.push(c);
      } else {
        map.set(baseId, { title, prompt, items: [c] });
      }
    }
    // Surface multi-variant side-by-side comparison groups ahead of single-run built-in probes
    return Array.from(map.entries()).sort(([, a], [, b]) => {
      const aMulti = a.items.length > 1 ? 1 : 0;
      const bMulti = b.items.length > 1 ? 1 : 0;
      if (aMulti !== bMulti) return bMulti - aMulti;
      return b.items.length - a.items.length;
    });
  }, [cases]);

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
      {grouped.map(([baseId, group]) => (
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
                  : t("单次探针结果", "Single probe")}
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
                    {c.protocol} · {c.driver}
                    {matrixVariant
                      ? ` · ${Object.entries(matrixVariant)
                          .map(([k, v]) => `${k}=${String(v)}`)
                          .join(" ")}`
                      : ""}
                  </div>
                  <div className="row row-wrap gap-xs text-xs mono">
                    <span>{Math.round(c.durationMs)}ms</span>
                    {c.ttftMs !== undefined && (
                      <span>TTFT {Math.round(c.ttftMs)}ms</span>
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
                        padding: 8,
                        background: "var(--surface)",
                        borderRadius: 6,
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
    </div>
  );
}
