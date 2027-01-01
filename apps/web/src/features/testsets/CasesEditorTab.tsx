import { countCaseMatrixVariants } from "@llmcheck/spec";
import React, { useEffect, useState } from "react";
import {
  ALL_PROTOCOLS,
  METRIC_CATALOG,
  type AiJudgeRef,
  type CaseMatrix,
  type EvaluationRule,
  type ProtocolId,
  type RuleOperator,
  type TargetSummary,
  type TestSetCase,
  type TestThinkingMode,
} from "@llmcheck/spec";
import { formatProtocolLabel, useI18n } from "../../shared/i18n/index.tsx";
import { Icons, StatusPill } from "../../shared/ui/index.ts";
import { CsvInput, RuleTargetInput } from "./CsvInput.tsx";
import {
  AI_RUBRIC_PRESETS,
  QUICK_CASE_RULE_PRESETS,
  createBlankCustomCase,
  duplicateCustomCase,
  formatMetricUnitDisplay,
  getDefaultOperatorAndTarget,
  getOperatorsForMetric,
  isValuelessOperator,
} from "./testSetHelpers.ts";

interface CasesEditorTabProps {
  cases: TestSetCase[];
  defaultJudge?: AiJudgeRef;
  defaultMatrix?: CaseMatrix;
  targets: TargetSummary[];
  customSandboxEnabled: boolean;
  readOnly: boolean;
  onChangeCases: (next: TestSetCase[]) => void;
}

const CASE_FIELDS = METRIC_CATALOG.filter(
  (m) => m.scopeLevel === "case" || m.scopeLevel === "both",
);

const DYNAMIC_VARS = [
  {
    token: "{{code}}",
    labelZh: "随机验证码",
    labelEn: "random code",
  },
  {
    token: "{{uuid}}",
    labelZh: "唯一 UUID",
    labelEn: "UUID",
  },
  {
    token: "{{randInt:1:100}}",
    labelZh: "随机数",
    labelEn: "random int",
  },
] as const;

export function CasesEditorTab({
  cases,
  defaultJudge,
  defaultMatrix,
  targets,
  customSandboxEnabled,
  readOnly,
  onChangeCases,
}: CasesEditorTabProps) {
  const { locale, t } = useI18n();
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [systemOpenIds, setSystemOpenIds] = useState<Record<string, boolean>>(
    {},
  );
  const [matrixOpenIds, setMatrixOpenIds] = useState<Record<string, boolean>>(
    {},
  );

  const safeIdx = Math.min(selectedIdx, Math.max(0, cases.length - 1));
  const active = cases[safeIdx];

  useEffect(() => {
    if (selectedIdx > Math.max(0, cases.length - 1)) {
      setSelectedIdx(Math.max(0, cases.length - 1));
    }
  }, [cases.length, selectedIdx]);

  const updateCase = (index: number, patch: Partial<TestSetCase>) => {
    onChangeCases(cases.map((c, i) => (i === index ? { ...c, ...patch } : c)));
  };

  const addCase = () => {
    const next = createBlankCustomCase(cases.map((c) => c.id));
    onChangeCases([...cases, next]);
    setSelectedIdx(cases.length);
  };

  const duplicateActiveCase = () => {
    if (!active) return;
    const copy = duplicateCustomCase(
      active,
      cases.map((c) => c.id),
    );
    const next = [...cases];
    next.splice(safeIdx + 1, 0, copy);
    onChangeCases(next);
    setSelectedIdx(safeIdx + 1);
  };

  const removeCase = (index: number) => {
    const next = cases.filter((_, i) => i !== index);
    onChangeCases(next);
    setSelectedIdx(Math.max(0, Math.min(index, next.length - 1)));
  };

  const buildNextRule = (
    existing: readonly EvaluationRule[],
    preset?: Partial<EvaluationRule>,
  ): EvaluationRule => {
    const existingIds = new Set(existing.map((r) => r.id));
    let n = existing.length + 1;
    let id = `r${n}`;
    while (existingIds.has(id)) {
      n += 1;
      id = `r${n}`;
    }
    const op = preset?.op ?? "contains";
    return {
      id,
      ...(preset?.label ? { label: preset.label } : {}),
      field: preset?.field ?? "output.text",
      op,
      ...(preset?.jsonPath ? { jsonPath: preset.jsonPath } : {}),
      ...(isValuelessOperator(op)
        ? {}
        : { target: preset?.target !== undefined ? preset.target : "" }),
      caseSensitive: true,
      severity: preset?.severity ?? "hard_fail",
      missingPolicy: preset?.missingPolicy ?? "fail",
      weight: 1,
    };
  };

  const addRule = (caseIndex: number, preset?: Partial<EvaluationRule>) => {
    const cur = cases[caseIndex]!;
    const rule = buildNextRule(cur.rules, preset);
    updateCase(caseIndex, { rules: [...cur.rules, rule] });
  };

  const updateRule = (
    caseIndex: number,
    ruleIdx: number,
    patch: Partial<EvaluationRule>,
  ) => {
    const cur = cases[caseIndex]!;
    let syncedPassScore: number | undefined;
    const nextRules = cur.rules.map((r, i) => {
      if (i !== ruleIdx) return r;
      const merged = { ...r, ...patch };
      if (isValuelessOperator(merged.op)) {
        delete merged.target;
      }
      if (
        merged.field === "ai.score" &&
        typeof merged.target === "number" &&
        Number.isFinite(merged.target) &&
        merged.target >= 0 &&
        merged.target <= 100
      ) {
        syncedPassScore = merged.target;
      }
      return merged;
    });
    updateCase(caseIndex, {
      rules: nextRules,
      ...(syncedPassScore !== undefined && cur.aiReview
        ? { aiReview: { ...cur.aiReview, passScore: syncedPassScore } }
        : {}),
    });
  };

  const handleRuleFieldChange = (
    caseIndex: number,
    ruleIdx: number,
    nextField: string,
  ) => {
    const curRule = cases[caseIndex]!.rules[ruleIdx]!;
    const nextMeta = CASE_FIELDS.find((f) => f.key === nextField);
    const validOps = getOperatorsForMetric(nextMeta);
    const keepOp = validOps.some((o) => o.value === curRule.op);
    if (keepOp) {
      updateRule(caseIndex, ruleIdx, { field: nextField });
      return;
    }
    const defaults = getDefaultOperatorAndTarget(nextMeta);
    updateRule(caseIndex, ruleIdx, {
      field: nextField,
      op: defaults.op,
      target: defaults.target,
      jsonPath: defaults.jsonPath,
    });
  };

  const removeRule = (caseIndex: number, ruleIdx: number) => {
    const cur = cases[caseIndex]!;
    updateCase(caseIndex, {
      rules: cur.rules.filter((_, i) => i !== ruleIdx),
    });
  };

  const variantCount = active
    ? countCaseMatrixVariants(active, defaultMatrix)
    : 0;
  const matrixOversized = variantCount > 24;
  const hasMatrixConfig = Boolean(
    active &&
    (variantCount > 1 ||
      Boolean(active.matrix?.temperatures?.length) ||
      Boolean(active.matrix?.maxTokens?.length) ||
      (
        active.matrix?.streams ??
        defaultMatrix?.streams ??
        active.streams
      ).includes(true) ||
      (
        active.matrix?.thinkingModes ??
        defaultMatrix?.thinkingModes ??
        active.thinkingModes
      ).some((m) => m !== "default")),
  );
  const showSystem = Boolean(
    active && (active.system?.trim() || systemOpenIds[active.id]),
  );
  const showMatrix = Boolean(
    active && (hasMatrixConfig || matrixOpenIds[active.id]),
  );

  const toggleAiReview = (enabled: boolean) => {
    if (!active) return;
    if (enabled) {
      const hasAiRule = active.rules.some((r) => r.field === "ai.score");
      const nextRules = hasAiRule
        ? active.rules
        : [
            ...active.rules,
            buildNextRule(active.rules, {
              field: "ai.score",
              op: ">=",
              target: 80,
              severity: "hard_fail",
            }),
          ];
      updateCase(safeIdx, {
        aiReview: {
          enabled: true,
          judge: defaultJudge
            ? undefined
            : { mode: "self", temperature: 0, maxTokens: 512 },
          rubric:
            locale === "zh"
              ? AI_RUBRIC_PRESETS[0]!.rubricZh
              : AI_RUBRIC_PRESETS[0]!.rubricEn,
          scale: "0-100",
          passScore: 80,
          includePrompt: true,
          onError: "warn",
          timeoutMs: 45_000,
        },
        rules: nextRules,
      });
    } else {
      updateCase(safeIdx, { aiReview: undefined });
    }
  };

  const toggleSandboxCheck = (enabled: boolean) => {
    if (!active) return;
    if (enabled) {
      updateCase(safeIdx, {
        sandboxCheck: {
          enabled: true,
          language: "typescript",
          extractMode: "code_block",
          testSource: "assertEqual(add(1, 2), 3);",
          timeoutMs: 5000,
        },
      });
    } else {
      updateCase(safeIdx, { sandboxCheck: undefined });
    }
  };

  return (
    <div className="stack-md">
      {/* Top Case Switcher Bar */}
      <div className="row-between row-wrap gap-sm">
        <div className="chip-group m-0">
          {cases.map((c, idx) => {
            const v = countCaseMatrixVariants(c, defaultMatrix);
            const missingPrompt =
              !c.prompt?.trim() && (!c.messages || c.messages.length === 0);
            return (
              <button
                key={`${c.id}-${idx}`}
                type="button"
                className={`chip ${idx === safeIdx ? "selected" : ""}`}
                onClick={() => setSelectedIdx(idx)}
              >
                {missingPrompt && (
                  <span
                    className="status-dot warn"
                    title={t("尚未填写提示词", "Prompt empty")}
                  />
                )}
                <span>{c.title || c.id}</span>
                {v > 1 && <span className="mono text-xs">×{v}</span>}
                {c.aiReview?.enabled && <span className="text-xs">· AI</span>}
                {c.required && (
                  <span
                    className="text-xs"
                    title={t("必过项", "Required case")}
                  >
                    ★
                  </span>
                )}
              </button>
            );
          })}
        </div>
        {!readOnly && (
          <div className="row gap-xs">
            {active && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={duplicateActiveCase}
              >
                <Icons.Copy size={13} />
                <span>{t("复制本题", "Duplicate")}</span>
              </button>
            )}
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={addCase}
            >
              <Icons.Plus size={13} />
              <span>{t("添加测试题", "Add Case")}</span>
            </button>
          </div>
        )}
      </div>

      {!active ? (
        <div className="inset-tile stack-sm" style={{ padding: "24px 20px" }}>
          <div className="fw-semibold">
            {t("当前未添加自定义业务测试题", "No Custom Cases Yet")}
          </div>
          <div className="muted text-sm">
            {t(
              "如果你只想用官方专业探针检测中转站缓存、流式或真伪，这里可以保持为空；也可以随时添加真实业务提示词、展开参数对比或开启 AI 裁判打分。",
              "Leave empty if you only want built-in probes. Or add real prompts to test quality, compare parameter matrices, or run AI review.",
            )}
          </div>
          {!readOnly && (
            <div>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={addCase}
              >
                <Icons.Plus size={13} />
                <span>{t("添加第 1 道业务测试题", "Add First Case")}</span>
              </button>
            </div>
          )}
        </div>
      ) : (
        <div className="card card-compact stack-md">
          {/* Case Title + Required + Delete */}
          <div className="row-between row-wrap gap-sm">
            <label className="field" style={{ flex: 1, minWidth: 220 }}>
              {t("题目名称", "Case Title")}
              <input
                type="text"
                disabled={readOnly}
                value={active.title ?? ""}
                placeholder={t(
                  "例如：严格 JSON 输出 / 客服回复质量 / 代码重构能力",
                  "e.g. Strict JSON Output / Customer Tone / Code Refactor",
                )}
                onChange={(e) =>
                  updateCase(safeIdx, { title: e.target.value || undefined })
                }
              />
            </label>
            <div className="row gap-sm" style={{ alignSelf: "flex-end" }}>
              <label
                className="row gap-xs text-sm nowrap"
                title={t(
                  "勾选后，只要本题不通过，整个测试集直接判为不达标",
                  "If checked, failing this case fails the entire TestSet",
                )}
              >
                <input
                  type="checkbox"
                  disabled={readOnly}
                  checked={Boolean(active.required)}
                  onChange={(e) =>
                    updateCase(safeIdx, { required: e.target.checked })
                  }
                />
                <span>{t("设为必过项", "Required")}</span>
              </label>
              {!readOnly && (
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  onClick={() => removeCase(safeIdx)}
                >
                  {t("删除本题", "Delete")}
                </button>
              )}
            </div>
          </div>

          {/* Primary User Prompt */}
          <div className="stack-xs">
            <label className="field">
              <div className="row-between row-wrap gap-xs">
                <span>
                  {t("发给模型的提示词 (Prompt)", "Prompt Sent to Model")}
                </span>
                {!active.prompt?.trim() &&
                  (!active.messages || active.messages.length === 0) && (
                    <span
                      className="text-xs fw-medium"
                      style={{ color: "var(--warn-ink)" }}
                    >
                      {t("必填：请输入测试内容", "Required: enter a prompt")}
                    </span>
                  )}
              </div>
              <textarea
                rows={4}
                disabled={readOnly}
                value={active.prompt ?? ""}
                placeholder={t(
                  "输入你想让模型回答的问题，例如：请将以下订单信息整理为包含 status、items 和 total 的严格 JSON…",
                  "Write the prompt to evaluate, e.g. Extract order fields into strict JSON with status, items, and total...",
                )}
                onChange={(e) =>
                  updateCase(safeIdx, { prompt: e.target.value || undefined })
                }
              />
            </label>
            {!readOnly && (
              <div className="row row-wrap gap-xs items-center">
                <span className="muted text-xs">
                  {t("插入防缓存动态变量：", "Insert dynamic variable:")}
                </span>
                {DYNAMIC_VARS.map((v) => (
                  <button
                    key={v.token}
                    type="button"
                    className="chip"
                    style={{ height: 24, padding: "0 9px", fontSize: 11.5 }}
                    title={t(
                      "每次执行自动替换成新值，避免上游命中固定缓存影响真实测试",
                      "Replaced with a fresh value on every run to avoid stale cache hits",
                    )}
                    onClick={() => {
                      const prev = active.prompt ?? "";
                      const sep =
                        prev && !prev.endsWith(" ") && !prev.endsWith("\n")
                          ? " "
                          : "";
                      updateCase(safeIdx, {
                        prompt: `${prev}${sep}${v.token}`,
                      });
                    }}
                  >
                    <span className="mono">{v.token}</span>
                    <span>{locale === "zh" ? v.labelZh : v.labelEn}</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Optional Capabilities Strip (Progressive Disclosure) */}
          <div className="stack-xs">
            <div className="muted text-xs">
              {t(
                "按需开启增强能力（默认保持简洁，点选即可展开配置）：",
                "Optional capabilities (toggle on only what you need):",
              )}
            </div>
            <div className="ts-capability-strip">
              <button
                type="button"
                disabled={readOnly}
                className={`ts-cap-toggle ${showSystem ? "active" : ""}`}
                onClick={() => {
                  if (showSystem && active.system?.trim()) {
                    setSystemOpenIds((prev) => ({
                      ...prev,
                      [active.id]: false,
                    }));
                    updateCase(safeIdx, { system: undefined });
                  } else {
                    setSystemOpenIds((prev) => ({
                      ...prev,
                      [active.id]: !showSystem,
                    }));
                  }
                }}
              >
                <span>
                  {showSystem ? "✓ " : "+ "}
                  {t("系统指令 (System)", "System Prompt")}
                </span>
              </button>

              <button
                type="button"
                disabled={readOnly}
                className={`ts-cap-toggle ${showMatrix ? "active" : ""}`}
                onClick={() => {
                  if (showMatrix && !hasMatrixConfig) {
                    setMatrixOpenIds((prev) => ({
                      ...prev,
                      [active.id]: false,
                    }));
                  } else if (showMatrix && hasMatrixConfig) {
                    setMatrixOpenIds((prev) => ({
                      ...prev,
                      [active.id]: false,
                    }));
                    updateCase(safeIdx, {
                      streams: [false],
                      thinkingModes: ["default"],
                      matrix: undefined,
                    });
                  } else {
                    setMatrixOpenIds((prev) => ({
                      ...prev,
                      [active.id]: true,
                    }));
                  }
                }}
              >
                <Icons.Columns size={13} />
                <span>
                  {t("参数对比矩阵", "Parameter Matrix")}
                  {variantCount > 1 ? ` (×${variantCount})` : ""}
                </span>
              </button>

              <button
                type="button"
                disabled={readOnly}
                className={`ts-cap-toggle ${active.aiReview?.enabled ? "active" : ""}`}
                onClick={() => toggleAiReview(!active.aiReview?.enabled)}
              >
                <Icons.Sparkles size={13} />
                <span>{t("AI 裁判打分", "AI Review")}</span>
              </button>

              {(customSandboxEnabled || active.sandboxCheck?.enabled) && (
                <button
                  type="button"
                  disabled={readOnly}
                  className={`ts-cap-toggle ${active.sandboxCheck?.enabled ? "active" : ""}`}
                  onClick={() =>
                    toggleSandboxCheck(!active.sandboxCheck?.enabled)
                  }
                >
                  <Icons.Terminal size={13} />
                  <span>{t("代码沙盒校验", "Code Sandbox")}</span>
                </button>
              )}
            </div>
          </div>

          {/* Expanded: System Prompt */}
          {showSystem && (
            <div className="inset-tile stack-xs">
              <div className="row-between">
                <strong className="text-sm">
                  {t("系统角色指令 (System Prompt)", "System Prompt")}
                </strong>
                {!readOnly && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
                      setSystemOpenIds((prev) => ({
                        ...prev,
                        [active.id]: false,
                      }));
                      updateCase(safeIdx, { system: undefined });
                    }}
                  >
                    {t("收起并清空", "Clear")}
                  </button>
                )}
              </div>
              <textarea
                rows={2}
                disabled={readOnly}
                value={active.system ?? ""}
                placeholder={t(
                  "例如：你是一名严谨的后端架构师，只输出有效 JSON，不附带额外解释。",
                  "e.g. You are a strict backend engineer. Return valid JSON only.",
                )}
                onChange={(e) =>
                  updateCase(safeIdx, { system: e.target.value || undefined })
                }
              />
            </div>
          )}

          {/* Expanded: Parameter Matrix */}
          {showMatrix && (
            <div className="inset-tile stack-sm">
              <div className="row-between row-wrap gap-xs">
                <div>
                  <strong className="text-sm">
                    {t("参数对比矩阵", "Parameter Matrix")}
                  </strong>
                  <span className="muted text-xs" style={{ marginLeft: 8 }}>
                    {t(
                      "多选参数会自动组合执行，方便在报告中并排对比效果与速度",
                      "Select multiple values to expand and compare side-by-side",
                    )}
                  </span>
                </div>
                <StatusPill
                  label={
                    matrixOversized
                      ? t(
                          `超限：${variantCount} / 24 组`,
                          `Limit exceeded: ${variantCount}/24`,
                        )
                      : variantCount > 1
                        ? t(
                            `将展开 ${variantCount} 组对比`,
                            `${variantCount} variants`,
                          )
                        : t("当前 1 组（再多选一项即展开对比）", "1 variant")
                  }
                  tone={
                    matrixOversized
                      ? "err"
                      : variantCount > 1
                        ? "ok"
                        : "neutral"
                  }
                  mono
                />
              </div>

              {!readOnly && (
                <div className="chip-group m-0">
                  <span
                    className="muted text-xs"
                    style={{ alignSelf: "center" }}
                  >
                    {t("常用对比：", "Quick presets:")}
                  </span>
                  <button
                    type="button"
                    className="chip"
                    style={{ height: 26 }}
                    onClick={() =>
                      updateCase(safeIdx, {
                        matrix: {
                          ...active.matrix,
                          temperatures: [0, 0.7],
                        },
                      })
                    }
                  >
                    {t("温度 0 vs 0.7", "Temp 0 vs 0.7")}
                  </button>
                  <button
                    type="button"
                    className="chip"
                    style={{ height: 26 }}
                    onClick={() =>
                      updateCase(safeIdx, {
                        streams: [false, true],
                        matrix: {
                          ...active.matrix,
                          streams: [false, true],
                        },
                      })
                    }
                  >
                    {t("非流式 vs 流式", "JSON vs Stream")}
                  </button>
                  <button
                    type="button"
                    className="chip"
                    style={{ height: 26 }}
                    onClick={() =>
                      updateCase(safeIdx, {
                        thinkingModes: ["disabled", "enabled"],
                        matrix: {
                          ...active.matrix,
                          thinkingModes: ["disabled", "enabled"],
                        },
                      })
                    }
                  >
                    {t("关闭思考 vs 开启思考", "Thinking Off vs On")}
                  </button>
                </div>
              )}

              <div className="field-row mb-0">
                <div>
                  <div className="muted text-xs mb-xs">
                    {t("传输模式 (Stream)", "Streaming")}
                  </div>
                  <div className="chip-group mb-0">
                    {[false, true].map((s) => {
                      const curStreams =
                        active.matrix?.streams ??
                        defaultMatrix?.streams ??
                        active.streams;
                      const on = curStreams.includes(s);
                      return (
                        <button
                          key={String(s)}
                          type="button"
                          disabled={readOnly}
                          className={`chip ${on ? "selected" : ""}`}
                          onClick={() => {
                            const next = on
                              ? curStreams.filter((x) => x !== s)
                              : [...curStreams, s];
                            if (next.length === 0) return;
                            updateCase(safeIdx, {
                              streams: next,
                              matrix:
                                active.matrix || defaultMatrix
                                  ? { ...(active.matrix ?? {}), streams: next }
                                  : undefined,
                            });
                          }}
                        >
                          {s
                            ? t("流式输出 (SSE)", "Stream (SSE)")
                            : t("非流式 (JSON)", "Non-Stream")}
                        </button>
                      );
                    })}
                  </div>
                </div>
                <div>
                  <div className="muted text-xs mb-xs">
                    {t("深度思考 (Thinking)", "Thinking Mode")}
                  </div>
                  <div className="chip-group mb-0">
                    {(
                      ["default", "enabled", "disabled"] as TestThinkingMode[]
                    ).map((tm) => {
                      const curModes =
                        active.matrix?.thinkingModes ??
                        defaultMatrix?.thinkingModes ??
                        active.thinkingModes;
                      const on = curModes.includes(tm);
                      const tmLabel =
                        tm === "default"
                          ? t("跟随默认", "Default")
                          : tm === "enabled"
                            ? t("开启思考", "Enabled")
                            : t("关闭思考", "Disabled");
                      return (
                        <button
                          key={tm}
                          type="button"
                          disabled={readOnly}
                          className={`chip ${on ? "selected" : ""}`}
                          onClick={() => {
                            const next = on
                              ? curModes.filter((x) => x !== tm)
                              : [...curModes, tm];
                            if (next.length === 0) return;
                            updateCase(safeIdx, {
                              thinkingModes: next,
                              matrix:
                                active.matrix || defaultMatrix
                                  ? {
                                      ...(active.matrix ?? {}),
                                      thinkingModes: next,
                                    }
                                  : undefined,
                            });
                          }}
                        >
                          {tmLabel}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>

              <div className="field-row mb-0">
                <label className="field">
                  {t(
                    "温度 Temperature（多个用逗号分隔）",
                    "Temperatures (comma-separated)",
                  )}
                  <CsvInput
                    className="mono"
                    disabled={readOnly}
                    value={(active.matrix?.temperatures ?? []).join(", ")}
                    placeholder="0, 0.7"
                    onCommit={(raw) => {
                      const nums = Array.from(
                        new Set(
                          raw
                            .split(",")
                            .map((s) => s.trim())
                            .filter(Boolean)
                            .map(Number)
                            .filter(
                              (n) => Number.isFinite(n) && n >= 0 && n <= 2,
                            ),
                        ),
                      );
                      updateCase(safeIdx, {
                        matrix: {
                          ...active.matrix,
                          temperatures: nums.length > 0 ? nums : undefined,
                        },
                      });
                    }}
                  />
                </label>
                <label className="field">
                  {t(
                    "最大输出 Max Tokens（多个用逗号分隔）",
                    "Max Tokens (comma-separated)",
                  )}
                  <CsvInput
                    className="mono"
                    disabled={readOnly}
                    value={(active.matrix?.maxTokens ?? []).join(", ")}
                    placeholder="512, 2048"
                    onCommit={(raw) => {
                      const nums = Array.from(
                        new Set(
                          raw
                            .split(",")
                            .map((s) => s.trim())
                            .filter(Boolean)
                            .map(Number)
                            .filter((n) => Number.isInteger(n) && n > 0),
                        ),
                      );
                      updateCase(safeIdx, {
                        matrix: {
                          ...active.matrix,
                          maxTokens: nums.length > 0 ? nums : undefined,
                        },
                      });
                    }}
                  />
                </label>
              </div>
            </div>
          )}

          {/* Legacy expectedText bridge (only shown if imported/loaded with expectedText) */}
          {active.expectedText && (
            <div className="inset-tile row-between row-wrap gap-sm">
              <div className="text-sm">
                <span className="muted">
                  {t("已导入精确期望回复：", "Imported exact expected text: ")}
                </span>
                <code className="mono">{active.expectedText}</code>
              </div>
              {!readOnly && (
                <div className="row gap-xs">
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => {
                      const expected = active.expectedText!;
                      const rule = buildNextRule(active.rules, {
                        field: "output.text",
                        op: "==",
                        target: expected,
                        severity: "hard_fail",
                      });
                      updateCase(safeIdx, {
                        expectedText: undefined,
                        rules: [...active.rules, rule],
                      });
                    }}
                  >
                    {t("转为下方条件", "Convert to Rule")}
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    onClick={() =>
                      updateCase(safeIdx, { expectedText: undefined })
                    }
                  >
                    {t("移除", "Clear")}
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Expanded: AI Review */}
          {active.aiReview?.enabled && (
            <div className="inset-tile stack-sm">
              <div className="row-between row-wrap gap-xs">
                <div>
                  <strong className="text-sm">
                    {t("AI 裁判打分配置", "AI Review Configuration")}
                  </strong>
                  <span className="muted text-xs" style={{ marginLeft: 8 }}>
                    {t(
                      "裁判会按 0–100 分评估模型回复并给出理由；达标线由下方「AI 评审得分」规则控制",
                      "Judge grades output 0–100 with critique; pass threshold is set in Case Rules below",
                    )}
                  </span>
                </div>
                {!readOnly && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => toggleAiReview(false)}
                  >
                    {t("关闭 AI 裁判", "Disable")}
                  </button>
                )}
              </div>

              {!readOnly && (
                <div className="chip-group m-0">
                  <span
                    className="muted text-xs"
                    style={{ alignSelf: "center" }}
                  >
                    {t("评分维度模板：", "Rubric presets:")}
                  </span>
                  {AI_RUBRIC_PRESETS.map((preset) => (
                    <button
                      key={preset.labelEn}
                      type="button"
                      className="chip"
                      style={{ height: 26 }}
                      onClick={() =>
                        updateCase(safeIdx, {
                          aiReview: {
                            ...active.aiReview!,
                            rubric:
                              locale === "zh"
                                ? preset.rubricZh
                                : preset.rubricEn,
                          },
                        })
                      }
                    >
                      {locale === "zh" ? preset.labelZh : preset.labelEn}
                    </button>
                  ))}
                </div>
              )}

              <label className="field">
                {t("给裁判的评分标准 (Rubric)", "Grading Rubric")}
                <textarea
                  rows={2}
                  disabled={readOnly}
                  value={active.aiReview.rubric}
                  placeholder={t(
                    "写明如何打分，例如：事实准确 50 分、格式严格 30 分、简洁无废话 20 分。",
                    "Describe grading criteria on a 0–100 scale...",
                  )}
                  onChange={(e) =>
                    updateCase(safeIdx, {
                      aiReview: {
                        ...active.aiReview!,
                        rubric: e.target.value,
                      },
                    })
                  }
                />
              </label>

              <div className="field-row-3 mb-0">
                <label className="field">
                  {t("裁判模型来源", "Judge Source")}
                  <select
                    disabled={readOnly}
                    value={
                      active.aiReview.judge
                        ? (active.aiReview.judge.mode ??
                            (active.aiReview.judge.targetName
                              ? "target"
                              : "self")) === "self"
                          ? "__self__"
                          : (active.aiReview.judge.targetName ?? "")
                        : "__inherit__"
                    }
                    onChange={(e) => {
                      const v = e.target.value;
                      const nextJudge: AiJudgeRef | undefined =
                        v === "__inherit__"
                          ? undefined
                          : v === "__self__"
                            ? { mode: "self", temperature: 0, maxTokens: 512 }
                            : {
                                mode: "target",
                                targetName: v,
                                model:
                                  targets.find((tItem) => tItem.name === v)
                                    ?.defaultModel ??
                                  active.aiReview?.judge?.model ??
                                  "gpt-5",
                                protocol: active.aiReview?.judge?.protocol,
                                temperature: 0,
                                maxTokens: 512,
                              };
                      updateCase(safeIdx, {
                        aiReview: { ...active.aiReview!, judge: nextJudge },
                      });
                    }}
                  >
                    <option value="__inherit__">
                      {t("跟随测试集默认裁判", "Inherit TestSet default judge")}
                    </option>
                    <option value="__self__">
                      {t(
                        "被测目标自评（无需额外配置）",
                        "Self (audited target)",
                      )}
                    </option>
                    {targets.map((tg) => (
                      <option key={tg.id} value={tg.name}>
                        {t("独立裁判：", "Judge target: ")}
                        {tg.name}
                      </option>
                    ))}
                  </select>
                </label>

                {active.aiReview.judge && (
                  <>
                    <label className="field">
                      {t("裁判模型名（留空同被测模型）", "Judge Model")}
                      <input
                        type="text"
                        className="mono"
                        disabled={readOnly}
                        value={active.aiReview.judge.model ?? ""}
                        placeholder="claude-sonnet-4-6"
                        onChange={(e) => {
                          if (!active.aiReview?.judge) return;
                          updateCase(safeIdx, {
                            aiReview: {
                              ...active.aiReview,
                              judge: {
                                ...active.aiReview.judge,
                                model: e.target.value.trim() || undefined,
                              },
                            },
                          });
                        }}
                      />
                    </label>
                    <label className="field">
                      {t("裁判协议", "Judge Protocol")}
                      <select
                        disabled={readOnly}
                        value={active.aiReview.judge.protocol ?? ""}
                        onChange={(e) => {
                          if (!active.aiReview?.judge) return;
                          updateCase(safeIdx, {
                            aiReview: {
                              ...active.aiReview,
                              judge: {
                                ...active.aiReview.judge,
                                protocol: (e.target.value || undefined) as
                                  ProtocolId | undefined,
                              },
                            },
                          });
                        }}
                      >
                        <option value="">{t("自动匹配", "Auto")}</option>
                        {ALL_PROTOCOLS.map((p) => (
                          <option key={p} value={p}>
                            {formatProtocolLabel(p, locale)}
                          </option>
                        ))}
                      </select>
                    </label>
                  </>
                )}
              </div>
            </div>
          )}

          {/* Expanded: Sandbox Check */}
          {active.sandboxCheck?.enabled && (
            <div className="inset-tile stack-xs">
              <div className="row-between row-wrap gap-sm">
                <strong className="text-sm">
                  {t(
                    "代码沙盒校验脚本（自动提取代码块并在隔离环境执行）",
                    "Code Sandbox Assertion (isolated bun test)",
                  )}
                </strong>
                <div className="row gap-xs">
                  {!customSandboxEnabled && (
                    <StatusPill
                      label={t(
                        "服务端需开启 LLMCHECK_ALLOW_CUSTOM_SANDBOX=1",
                        "Requires LLMCHECK_ALLOW_CUSTOM_SANDBOX=1",
                      )}
                      tone="warn"
                    />
                  )}
                  {!readOnly && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => toggleSandboxCheck(false)}
                    >
                      {t("关闭沙盒校验", "Disable")}
                    </button>
                  )}
                </div>
              </div>
              <label className="field">
                <span className="field-hint">
                  {t(
                    "支持 assert / assertEqual / expect，安全隔离禁止 import、process、fetch。",
                    "Supports assert / assertEqual / expect; blocks import, process, fetch.",
                  )}
                </span>
                <textarea
                  rows={4}
                  className="mono"
                  disabled={readOnly}
                  value={active.sandboxCheck.testSource}
                  onChange={(e) =>
                    updateCase(safeIdx, {
                      sandboxCheck: {
                        ...active.sandboxCheck!,
                        testSource: e.target.value,
                      },
                    })
                  }
                />
              </label>
            </div>
          )}

          {/* Case Assertions (Type-Aware, Plain-Language) */}
          <div className="inset-tile stack-sm">
            <div className="row-between row-wrap gap-sm">
              <div>
                <strong className="text-sm">
                  {t(
                    `本题通过条件（${active.rules.length} 条）`,
                    `Case Pass Conditions (${active.rules.length})`,
                  )}
                </strong>
                <span className="muted text-xs" style={{ marginLeft: 8 }}>
                  {t(
                    "留空则只收集回复供人工或并排对比；添加条件后自动判定通过/失败",
                    "Leave empty for compare-only mode; add rules to auto-grade pass/fail",
                  )}
                </span>
              </div>
              {!readOnly && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => addRule(safeIdx)}
                >
                  + {t("自定义条件", "Custom Rule")}
                </button>
              )}
            </div>

            {!readOnly && (
              <div className="chip-group m-0">
                {QUICK_CASE_RULE_PRESETS.map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    className="chip"
                    onClick={() => addRule(safeIdx, preset.rule)}
                  >
                    + {locale === "zh" ? preset.labelZh : preset.label}
                  </button>
                ))}
              </div>
            )}

            {active.rules.length > 0 && (
              <div className="stack-xs">
                {active.rules.map((rule, rIdx) => {
                  const fieldMeta = CASE_FIELDS.find(
                    (f) => f.key === rule.field,
                  );
                  const validOps = getOperatorsForMetric(fieldMeta, rule.op);
                  const noTarget = isValuelessOperator(rule.op);
                  const hasJsonPath = rule.op.startsWith("json_path_");
                  const isBoolField = fieldMeta?.valueType === "boolean";
                  const unitLabel = fieldMeta
                    ? formatMetricUnitDisplay(fieldMeta.unit, locale)
                    : "";

                  return (
                    <div
                      key={`${rule.id}-${rIdx}`}
                      className={`case-rule-row mb-0${hasJsonPath ? " has-json-path" : ""}${noTarget ? " no-target" : ""}`}
                    >
                      <select
                        aria-label={t("检查对象", "Metric field")}
                        disabled={readOnly}
                        value={rule.field}
                        onChange={(e) =>
                          handleRuleFieldChange(safeIdx, rIdx, e.target.value)
                        }
                      >
                        {CASE_FIELDS.map((f) => (
                          <option key={f.key} value={f.key}>
                            {locale === "zh" ? f.labelZh : f.label}
                          </option>
                        ))}
                      </select>

                      <select
                        aria-label={t("判断条件", "Operator")}
                        disabled={readOnly}
                        value={rule.op}
                        onChange={(e) =>
                          updateRule(safeIdx, rIdx, {
                            op: e.target.value as RuleOperator,
                          })
                        }
                      >
                        {validOps.map((op) => (
                          <option key={op.value} value={op.value}>
                            {locale === "zh" ? op.labelZh : op.label}
                          </option>
                        ))}
                      </select>

                      {hasJsonPath && (
                        <input
                          type="text"
                          className="mono"
                          aria-label="JSONPath"
                          disabled={readOnly}
                          placeholder="$.status"
                          value={rule.jsonPath ?? ""}
                          onChange={(e) =>
                            updateRule(safeIdx, rIdx, {
                              jsonPath: e.target.value,
                            })
                          }
                        />
                      )}

                      {!noTarget &&
                        (isBoolField ? (
                          <select
                            aria-label={t("目标布尔值", "Expected boolean")}
                            disabled={readOnly}
                            value={String(Boolean(rule.target))}
                            onChange={(e) =>
                              updateRule(safeIdx, rIdx, {
                                target: e.target.value === "true",
                              })
                            }
                          >
                            <option value="true">
                              {t("是 (true)", "true")}
                            </option>
                            <option value="false">
                              {t("否 (false)", "false")}
                            </option>
                          </select>
                        ) : (
                          <div className="ts-input-unit-wrap">
                            <RuleTargetInput
                              className="mono"
                              ariaLabel={t("目标值", "Target value")}
                              disabled={readOnly}
                              placeholder={
                                rule.op === "between"
                                  ? t("如 60, 100", "e.g. 60, 100")
                                  : t("目标值", "Target value")
                              }
                              syncKey={`${active.id}:${rule.id}:${rIdx}`}
                              op={rule.op}
                              value={rule.target}
                              onCommit={(target) =>
                                updateRule(safeIdx, rIdx, { target })
                              }
                            />
                            {unitLabel && (
                              <span className="ts-input-unit-badge">
                                {unitLabel}
                              </span>
                            )}
                          </div>
                        ))}

                      <select
                        aria-label={t("规则级别", "Rule severity")}
                        disabled={readOnly}
                        value={rule.severity}
                        onChange={(e) =>
                          updateRule(safeIdx, rIdx, {
                            severity: e.target
                              .value as EvaluationRule["severity"],
                          })
                        }
                      >
                        <option value="hard_fail">
                          {t("必须满足", "Hard Fail")}
                        </option>
                        <option value="warn">{t("提醒告警", "Warn")}</option>
                        <option value="info">{t("仅记录", "Info")}</option>
                      </select>

                      {!readOnly && (
                        <button
                          type="button"
                          className="btn btn-danger btn-sm"
                          aria-label={t("删除此条件", "Remove rule")}
                          onClick={() => removeRule(safeIdx, rIdx)}
                        >
                          ×
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Progressive Disclosure: Case Advanced Metadata */}
          <details>
            <summary
              className="muted text-xs"
              style={{ cursor: "pointer", userSelect: "none" }}
            >
              {t(
                `高级题目属性（ID: ${active.id} · 超时 ${Math.round((active.timeoutMs ?? 60000) / 1000)} 秒${active.tags.length ? ` · 标签 ${active.tags.join(", ")}` : ""}）`,
                `Advanced Case Options (ID: ${active.id} · Timeout ${Math.round((active.timeoutMs ?? 60000) / 1000)}s)`,
              )}
            </summary>
            <div className="stack-sm mt-xs">
              <div className="field-row-3 mb-0">
                <label className="field">
                  {t("题目 ID", "Case ID")}
                  <input
                    type="text"
                    className="mono"
                    disabled={readOnly}
                    value={active.id}
                    onChange={(e) =>
                      updateCase(safeIdx, { id: e.target.value })
                    }
                  />
                </label>
                <label className="field">
                  {t("标签（逗号分隔）", "Tags (CSV)")}
                  <CsvInput
                    disabled={readOnly}
                    value={active.tags.join(", ")}
                    placeholder="core, json"
                    onCommit={(raw) =>
                      updateCase(safeIdx, {
                        tags: raw
                          .split(",")
                          .map((s) => s.trim())
                          .filter(Boolean),
                      })
                    }
                  />
                </label>
                <label className="field">
                  {t("单题超时（毫秒）", "Case Timeout (ms)")}
                  <input
                    type="number"
                    min={1000}
                    step={5000}
                    disabled={readOnly}
                    value={active.timeoutMs ?? 60000}
                    onChange={(e) =>
                      updateCase(safeIdx, {
                        timeoutMs: Math.max(
                          1000,
                          Number(e.target.value) || 60000,
                        ),
                      })
                    }
                  />
                </label>
              </div>
              {!customSandboxEnabled && !active.sandboxCheck?.enabled && (
                <div className="muted text-xs">
                  {t(
                    "提示：如需让服务端自动提取模型输出代码并在沙盒中运行断言，请启动服务端时设置环境变量 LLMCHECK_ALLOW_CUSTOM_SANDBOX=1。",
                    "Tip: Start the server with LLMCHECK_ALLOW_CUSTOM_SANDBOX=1 to enable isolated code sandbox assertions.",
                  )}
                </div>
              )}
            </div>
          </details>
        </div>
      )}
    </div>
  );
}
