import React from "react";
import {
  ALL_PROTOCOLS,
  LongTaskTemplateSchema,
  type CaseSpecCatalogEntry,
  type DriverId,
  type LongTaskTemplate,
  type ProbeBlock,
} from "@llmcheck/spec";
import type { DriverStatusItem } from "../../api/index.ts";
import {
  formatProtocolLabel,
  formatSuite,
  useI18n,
} from "../../shared/i18n/index.tsx";
import { toggleItem } from "../../shared/utils/collections.ts";
import { CsvInput } from "./CsvInput.tsx";
import {
  CORE_PROBE_SUITES,
  MORE_PROBE_SUITES,
  PROBE_SUITE_META,
  createBlankProbeBlock,
  formatProbeRuleChipLabel,
  localizeProbeLabel,
  type ProbeSuiteId,
} from "./testSetHelpers.ts";

interface ProbeBlocksTabProps {
  probes: ProbeBlock[];
  catalog: CaseSpecCatalogEntry[];
  drivers: DriverStatusItem[];
  readOnly: boolean;
  onChange: (next: ProbeBlock[]) => void;
}

const LONG_TASK_TEMPLATE_ZH: Readonly<Record<string, string>> = {
  "deterministic-chain": "确定性工具链",
  "repo-bugfix": "代码库修 Bug",
  "doc-synthesis": "长文档综合提炼",
  "cursor-chain": "Cursor 游标多步链",
  "inventory-sum": "多页库存汇总",
  "parallel-tools": "并行工具调用",
  "long-output": "长文本持续输出",
  "thinking-debug": "深度思考排障",
};

export function ProbeBlocksTab({
  probes,
  catalog,
  drivers,
  readOnly,
  onChange,
}: ProbeBlocksTabProps) {
  const { locale, t } = useI18n();

  const activeSuiteCounts = probes.reduce<Record<string, number>>((acc, p) => {
    acc[p.suite] = (acc[p.suite] ?? 0) + 1;
    return acc;
  }, {});

  const addProbe = (suite: ProbeSuiteId) => {
    const next = createBlankProbeBlock(
      suite,
      probes.map((p) => p.id),
    );
    onChange([...probes, next]);
  };

  const updateProbe = (index: number, patch: Partial<ProbeBlock>) => {
    onChange(probes.map((p, i) => (i === index ? { ...p, ...patch } : p)));
  };

  const removeProbe = (index: number) => {
    onChange(probes.filter((_, i) => i !== index));
  };

  const toggleRule = (index: number, ruleId: string) => {
    const cur = probes[index]!.includeRules ?? [];
    const next = cur.includes(ruleId)
      ? cur.filter((r) => r !== ruleId)
      : [...cur, ruleId];
    updateProbe(index, { includeRules: next.length > 0 ? next : undefined });
  };

  const renderProbeCatalogCard = (suite: ProbeSuiteId) => {
    const meta = PROBE_SUITE_META[suite];
    const addedCount = activeSuiteCounts[suite] ?? 0;
    return (
      <button
        key={suite}
        type="button"
        disabled={readOnly}
        className={`ts-probe-option ${addedCount > 0 ? "added" : ""}`}
        onClick={() => addProbe(suite)}
      >
        <div className="row-between gap-xs">
          <strong className="text-md">{formatSuite(suite, locale)}</strong>
          <span className="pill text-xs">
            {addedCount > 0
              ? t(`已添加 ×${addedCount} · 再加`, `Added ×${addedCount}`)
              : t("+ 添加", "+ Add")}
          </span>
        </div>
        <div className="muted text-xs" style={{ lineHeight: 1.45 }}>
          {locale === "zh" ? meta.summaryZh : meta.summaryEn}
        </div>
        <div className="text-xs text-subtle">
          {locale === "zh" ? meta.focusZh : meta.focusEn}
        </div>
      </button>
    );
  };

  return (
    <div className="stack-md">
      {/* Active Probes First so users immediately see what is turned on */}
      {probes.length > 0 && (
        <div className="stack-sm">
          <div className="section-label mt-0 mb-0">
            <span>
              {t(
                `已启用的专业探针（${probes.length} 项）`,
                `Active Built-in Probes (${probes.length})`,
              )}
            </span>
            <span className="section-hint">
              {t(
                "默认执行该项全部检测，也可按需精细勾选子探针",
                "Runs full suite by default, or filter sub-probes below",
              )}
            </span>
          </div>

          {probes.map((probe, idx) => {
            const suiteMeta = PROBE_SUITE_META[probe.suite as ProbeSuiteId];
            const suiteRules = catalog.filter((c) => c.suiteId === probe.suite);
            const selectedRules = probe.includeRules ?? [];
            const ltOpts = probe.options?.longTask;
            const lcOpts = probe.options?.longContext;
            const stabOpts = probe.options?.stability;
            const fpOpts = probe.options?.fingerprint;
            const hasOverrides = Boolean(
              (probe.protocols && probe.protocols.length > 0) ||
              (probe.drivers && probe.drivers.length > 0),
            );
            const overrideSummaryParts: string[] = [];
            if (probe.protocols?.length) {
              overrideSummaryParts.push(
                t(
                  `${probe.protocols.length} 协议`,
                  `${probe.protocols.length} protocol(s)`,
                ),
              );
            }
            if (probe.drivers?.length) {
              overrideSummaryParts.push(
                t(
                  `${probe.drivers.length} 驱动`,
                  `${probe.drivers.length} driver(s)`,
                ),
              );
            }

            const displayTitle = localizeProbeLabel(
              probe.label,
              formatSuite(probe.suite, locale),
              locale,
            );

            return (
              <div
                key={`${probe.id}-${idx}`}
                className="card card-compact stack-sm"
                style={{ opacity: probe.enabled === false ? 0.65 : 1 }}
              >
                <div className="row-between row-wrap gap-sm">
                  <div className="stack-xs" style={{ flex: 1, minWidth: 220 }}>
                    <div className="row row-wrap gap-sm">
                      <span className="pill">
                        {formatSuite(probe.suite, locale)}
                      </span>
                      <strong>{displayTitle}</strong>
                    </div>
                    {suiteMeta && (
                      <div className="muted text-xs">
                        {locale === "zh"
                          ? suiteMeta.summaryZh
                          : suiteMeta.summaryEn}
                      </div>
                    )}
                  </div>

                  <div className="row gap-sm">
                    <label className="row gap-xs text-sm nowrap">
                      <input
                        type="checkbox"
                        disabled={readOnly}
                        checked={probe.enabled !== false}
                        onChange={(e) =>
                          updateProbe(idx, { enabled: e.target.checked })
                        }
                      />
                      <span>{t("启用", "Enabled")}</span>
                    </label>
                    <label className="row gap-xs text-sm nowrap">
                      <input
                        type="checkbox"
                        disabled={readOnly}
                        checked={Boolean(probe.required)}
                        onChange={(e) =>
                          updateProbe(idx, { required: e.target.checked })
                        }
                      />
                      <span>{t("必过项", "Required")}</span>
                    </label>
                    {!readOnly && (
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        onClick={() => removeProbe(idx)}
                      >
                        {t("移除", "Remove")}
                      </button>
                    )}
                  </div>
                </div>

                {/* Clean Sub-Probe Scope Summary + Collapsible Fine Filter */}
                {suiteRules.length > 1 && (
                  <div className="inset-tile stack-xs">
                    <div className="row-between row-wrap gap-xs">
                      <span className="text-xs fw-medium">
                        {selectedRules.length === 0
                          ? t(
                              `检测范围：全部 ${suiteRules.length} 项子探针`,
                              `Scope: All ${suiteRules.length} sub-probes`,
                            )
                          : t(
                              `检测范围：已精选 ${selectedRules.length} / ${suiteRules.length} 项子探针`,
                              `Scope: ${selectedRules.length} of ${suiteRules.length} sub-probes selected`,
                            )}
                      </span>
                      {selectedRules.length > 0 && !readOnly && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          style={{ height: 24, padding: "0 8px", fontSize: 11 }}
                          onClick={() =>
                            updateProbe(idx, { includeRules: undefined })
                          }
                        >
                          {t("恢复全套", "Reset to All")}
                        </button>
                      )}
                    </div>

                    {selectedRules.length > 0 && (
                      <div className="chip-group m-0">
                        {selectedRules.map((ruleId) => {
                          const found = suiteRules.find(
                            (r) => r.ruleId === ruleId,
                          );
                          return (
                            <span key={ruleId} className="pill text-xs">
                              <span>
                                {formatProbeRuleChipLabel(
                                  ruleId,
                                  found?.title ?? ruleId,
                                  locale,
                                )}
                              </span>
                              <span className="mono muted">{ruleId}</span>
                            </span>
                          );
                        })}
                      </div>
                    )}

                    <details>
                      <summary
                        className="muted text-xs"
                        style={{ cursor: "pointer", userSelect: "none" }}
                      >
                        {t(
                          `精细筛选子探针（点击展开全部 ${suiteRules.length} 项）`,
                          `Choose specific sub-probes (${suiteRules.length} available)`,
                        )}
                      </summary>
                      <div className="chip-group mt-xs mb-0">
                        {suiteRules.map((rule) => {
                          const active = selectedRules.includes(rule.ruleId);
                          return (
                            <button
                              key={rule.ruleId}
                              type="button"
                              disabled={readOnly}
                              title={`${rule.ruleId} — ${rule.title}`}
                              className={`chip ${active ? "selected" : ""}`}
                              onClick={() => toggleRule(idx, rule.ruleId)}
                            >
                              <span>
                                {formatProbeRuleChipLabel(
                                  rule.ruleId,
                                  rule.title,
                                  locale,
                                )}
                              </span>
                              <span
                                className="mono"
                                style={{ opacity: 0.72, fontSize: 11 }}
                              >
                                {rule.ruleId}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </details>
                  </div>
                )}

                {/* Suite-Specific Key Parameters (Plain Localized Labels) */}
                {probe.suite === "long-task" && (
                  <div className="inset-tile stack-sm">
                    <div className="field-row-3 mb-0">
                      <label className="field">
                        {t("连续执行步数 (1–100)", "Steps (1–100)")}
                        <input
                          type="number"
                          min={1}
                          max={100}
                          disabled={readOnly}
                          value={ltOpts?.steps ?? 10}
                          onChange={(e) =>
                            updateProbe(idx, {
                              options: {
                                ...probe.options,
                                longTask: {
                                  ...ltOpts,
                                  steps: Math.max(
                                    1,
                                    Math.min(100, Number(e.target.value) || 1),
                                  ),
                                },
                              },
                            })
                          }
                        />
                      </label>
                      <label className="field">
                        {t(
                          "上下文填充压力（Tokens）",
                          "Context Pressure (tokens)",
                        )}
                        <input
                          type="number"
                          min={0}
                          step={2000}
                          disabled={readOnly}
                          value={ltOpts?.contextPressureTokens ?? 0}
                          onChange={(e) =>
                            updateProbe(idx, {
                              options: {
                                ...probe.options,
                                longTask: {
                                  ...ltOpts,
                                  contextPressureTokens: Math.max(
                                    0,
                                    Number(e.target.value) || 0,
                                  ),
                                },
                              },
                            })
                          }
                        />
                      </label>
                      <label className="field">
                        {t("单步超时（毫秒）", "Step Timeout (ms)")}
                        <input
                          type="number"
                          min={5000}
                          step={5000}
                          disabled={readOnly}
                          value={ltOpts?.stepTimeoutMs ?? 45000}
                          onChange={(e) =>
                            updateProbe(idx, {
                              options: {
                                ...probe.options,
                                longTask: {
                                  ...ltOpts,
                                  stepTimeoutMs: Math.max(
                                    5000,
                                    Number(e.target.value) || 45000,
                                  ),
                                },
                              },
                            })
                          }
                        />
                      </label>
                    </div>
                    <div>
                      <div className="muted text-xs mb-xs">
                        {t("长任务场景模板", "Long-Task Templates")}
                      </div>
                      <div className="chip-group mb-0">
                        {LongTaskTemplateSchema.options.map((tpl) => {
                          const active = (
                            ltOpts?.templates ?? ["deterministic-chain"]
                          ).includes(tpl);
                          return (
                            <button
                              key={tpl}
                              type="button"
                              disabled={readOnly}
                              className={`chip ${active ? "selected" : ""}`}
                              onClick={() => {
                                const nextTpls = toggleItem(
                                  [
                                    ...(ltOpts?.templates ?? [
                                      "deterministic-chain",
                                    ]),
                                  ],
                                  tpl,
                                  { min: 1 },
                                ) as LongTaskTemplate[];
                                updateProbe(idx, {
                                  options: {
                                    ...probe.options,
                                    longTask: {
                                      ...ltOpts,
                                      templates: nextTpls,
                                    },
                                  },
                                });
                              }}
                            >
                              {locale === "zh" && LONG_TASK_TEMPLATE_ZH[tpl]
                                ? `${LONG_TASK_TEMPLATE_ZH[tpl]} (${tpl})`
                                : tpl}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                )}

                {probe.suite === "long-context" && (
                  <div className="inset-tile field-row mb-0">
                    <label className="field">
                      {t(
                        "测试深度点（逗号分隔 Tokens）",
                        "Context Depths (CSV tokens)",
                      )}
                      <CsvInput
                        className="mono"
                        disabled={readOnly}
                        value={(lcOpts?.depths ?? [4000, 16000, 64000]).join(
                          ", ",
                        )}
                        onCommit={(raw) => {
                          const depths = raw
                            .split(",")
                            .map((s) => Number(s.trim()))
                            .filter((n) => Number.isInteger(n) && n >= 256);
                          updateProbe(idx, {
                            options: {
                              ...probe.options,
                              longContext: {
                                ...lcOpts,
                                depths: depths.length > 0 ? depths : undefined,
                              },
                            },
                          });
                        }}
                      />
                    </label>
                    <label className="field">
                      {t("深度档位", "Context Profile")}
                      <select
                        disabled={readOnly}
                        value={lcOpts?.profile ?? "standard"}
                        onChange={(e) =>
                          updateProbe(idx, {
                            options: {
                              ...probe.options,
                              longContext: {
                                ...lcOpts,
                                profile: e.target.value as
                                  "standard" | "extended" | "ultra" | "extreme",
                              },
                            },
                          })
                        }
                      >
                        <option value="standard">
                          {t("标准档 (2K–16K)", "standard")}
                        </option>
                        <option value="extended">
                          {t("扩展档 (最高 64K)", "extended")}
                        </option>
                        <option value="ultra">
                          {t("超长档 (最高 128K)", "ultra")}
                        </option>
                        <option value="extreme">
                          {t("极限档 (256K+)", "extreme")}
                        </option>
                      </select>
                    </label>
                  </div>
                )}

                {probe.suite === "stability" && (
                  <div className="inset-tile field-row-3 mb-0">
                    <label className="field">
                      {t("压测模式", "Stress Mode")}
                      <select
                        disabled={readOnly}
                        value={stabOpts?.mode ?? "waves"}
                        onChange={(e) =>
                          updateProbe(idx, {
                            options: {
                              ...probe.options,
                              stability: {
                                ...stabOpts,
                                mode: e.target.value as
                                  "waves" | "ramp-up" | "soak",
                              },
                            },
                          })
                        }
                      >
                        <option value="waves">
                          {t("多波次脉冲 (waves)", "waves")}
                        </option>
                        <option value="ramp-up">
                          {t("阶梯加压 (ramp-up)", "ramp-up")}
                        </option>
                        <option value="soak">
                          {t("持续浸泡 (soak)", "soak")}
                        </option>
                      </select>
                    </label>
                    <label className="field">
                      {t("并发请求数", "Concurrency")}
                      <input
                        type="number"
                        min={1}
                        max={50}
                        disabled={readOnly}
                        value={stabOpts?.concurrency ?? 4}
                        onChange={(e) =>
                          updateProbe(idx, {
                            options: {
                              ...probe.options,
                              stability: {
                                ...stabOpts,
                                concurrency: Math.max(
                                  1,
                                  Number(e.target.value) || 4,
                                ),
                              },
                            },
                          })
                        }
                      />
                    </label>
                    <label className="field">
                      {t("波次数", "Waves")}
                      <input
                        type="number"
                        min={1}
                        max={10}
                        disabled={readOnly}
                        value={stabOpts?.waves ?? 1}
                        onChange={(e) =>
                          updateProbe(idx, {
                            options: {
                              ...probe.options,
                              stability: {
                                ...stabOpts,
                                waves: Math.max(1, Number(e.target.value) || 1),
                              },
                            },
                          })
                        }
                      />
                    </label>
                  </div>
                )}

                {probe.suite === "fingerprint" && (
                  <div className="inset-tile field-row mb-0">
                    <label className="field">
                      {t("取证深度", "Forensic Depth")}
                      <select
                        disabled={readOnly}
                        value={fpOpts?.depth ?? "standard"}
                        onChange={(e) =>
                          updateProbe(idx, {
                            options: {
                              ...probe.options,
                              fingerprint: {
                                ...fpOpts,
                                depth: e.target.value as
                                  "quick" | "standard" | "forensic",
                              },
                            },
                          })
                        }
                      >
                        <option value="quick">
                          {t("快速筛查 (quick)", "quick")}
                        </option>
                        <option value="standard">
                          {t("标准取证 (standard)", "standard")}
                        </option>
                        <option value="forensic">
                          {t("深度取证 (forensic)", "forensic")}
                        </option>
                      </select>
                    </label>
                    <label className="field">
                      {t("每格采样数", "Samples / Cell")}
                      <input
                        type="number"
                        min={2}
                        max={40}
                        disabled={readOnly}
                        value={fpOpts?.samplesPerCell ?? 6}
                        onChange={(e) =>
                          updateProbe(idx, {
                            options: {
                              ...probe.options,
                              fingerprint: {
                                ...fpOpts,
                                samplesPerCell: Math.max(
                                  2,
                                  Number(e.target.value) || 6,
                                ),
                              },
                            },
                          })
                        }
                      />
                    </label>
                  </div>
                )}

                {/* Progressive Disclosure: Expert Overrides */}
                <details open={hasOverrides}>
                  <summary
                    className="muted text-xs"
                    style={{ cursor: "pointer", userSelect: "none" }}
                  >
                    {t(
                      `高级配置（自定义名称 · 权重 ${probe.weight}${overrideSummaryParts.length > 0 ? ` · 已单独覆写 ${overrideSummaryParts.join(" / ")}` : " · 可单独覆写协议与驱动"}）`,
                      `Advanced (Label · weight ${probe.weight}${overrideSummaryParts.length > 0 ? ` · overrides: ${overrideSummaryParts.join(" / ")}` : " · protocol/driver overrides"})`,
                    )}
                  </summary>
                  <div className="stack-sm mt-xs">
                    <div className="field-row-3 mb-0">
                      <label className="field">
                        {t("显示名称", "Display Label")}
                        <input
                          type="text"
                          disabled={readOnly}
                          value={probe.label ?? ""}
                          placeholder={formatSuite(probe.suite, locale)}
                          onChange={(e) =>
                            updateProbe(idx, {
                              label: e.target.value || undefined,
                            })
                          }
                        />
                      </label>
                      <label className="field">
                        {t("探针块 ID", "Block ID")}
                        <input
                          type="text"
                          className="mono"
                          disabled={readOnly}
                          value={probe.id}
                          onChange={(e) =>
                            updateProbe(idx, { id: e.target.value })
                          }
                        />
                      </label>
                      <label className="field">
                        {t("权重 (0–1000)", "Weight")}
                        <input
                          type="number"
                          min={0}
                          max={1000}
                          disabled={readOnly}
                          value={probe.weight}
                          onChange={(e) =>
                            updateProbe(idx, {
                              weight: Math.max(0, Number(e.target.value) || 0),
                            })
                          }
                        />
                      </label>
                    </div>
                    <div className="field-row mb-0">
                      <div>
                        <div className="muted text-xs mb-xs">
                          {t(
                            "单独指定协议（留空沿用测试集默认）",
                            "Protocol Override (optional)",
                          )}
                        </div>
                        <div className="chip-group mb-0">
                          {ALL_PROTOCOLS.map((p) => {
                            const active = probe.protocols?.includes(p);
                            return (
                              <button
                                key={p}
                                type="button"
                                disabled={readOnly}
                                className={`chip ${active ? "selected" : ""}`}
                                onClick={() => {
                                  const cur = probe.protocols ?? [];
                                  const next = cur.includes(p)
                                    ? cur.filter((x) => x !== p)
                                    : [...cur, p];
                                  updateProbe(idx, {
                                    protocols:
                                      next.length > 0 ? next : undefined,
                                  });
                                }}
                              >
                                {formatProtocolLabel(p, locale)}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                      <div>
                        <div className="muted text-xs mb-xs">
                          {t(
                            "单独指定驱动（留空沿用测试集默认）",
                            "Driver Override (optional)",
                          )}
                        </div>
                        <div className="chip-group mb-0">
                          {drivers.map((d) => {
                            const active = probe.drivers?.includes(d.id);
                            return (
                              <button
                                key={d.id}
                                type="button"
                                disabled={readOnly || !d.available}
                                className={`chip mono ${active ? "selected" : ""}`}
                                onClick={() => {
                                  const cur = probe.drivers ?? [];
                                  const next = cur.includes(d.id)
                                    ? cur.filter((x) => x !== d.id)
                                    : [...cur, d.id as DriverId];
                                  updateProbe(idx, {
                                    drivers: next.length > 0 ? next : undefined,
                                  });
                                }}
                              >
                                {d.id}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    </div>
                  </div>
                </details>
              </div>
            );
          })}
        </div>
      )}

      {/* Visual Probe Catalog */}
      <div className="inset-tile stack-sm">
        <div className="row-between row-wrap gap-xs">
          <div>
            <strong className="text-sm">
              {t("添加官方专业探针", "Add Built-in Probes")}
            </strong>
            <div className="muted text-xs">
              {t(
                "无需自己写题，点击即可把中转站真实性、缓存、流式、多步长任务等专业检测加入本测试集。",
                "One-click built-in probes for cache honesty, streaming integrity, multi-step agents, and model authenticity.",
              )}
            </div>
          </div>
        </div>

        <div className="ts-probe-catalog-grid">
          {CORE_PROBE_SUITES.map(renderProbeCatalogCard)}
        </div>

        <details>
          <summary
            className="muted text-xs"
            style={{ cursor: "pointer", userSelect: "none" }}
          >
            {t(
              `展开更多进阶专项探针（${MORE_PROBE_SUITES.length} 项：超长上下文、并发压测、安全、多模态等）`,
              `More specialized probes (${MORE_PROBE_SUITES.length}: long-context, stability, safety, multimodal…)`,
            )}
          </summary>
          <div className="ts-probe-catalog-grid mt-xs">
            {MORE_PROBE_SUITES.map(renderProbeCatalogCard)}
          </div>
        </details>
      </div>
    </div>
  );
}
