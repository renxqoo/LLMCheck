import { parseCsvModels } from "../../shared/utils/collections.ts";
import React from "react";
import {
  ALL_PROTOCOLS,
  isCursorDriver,
  type DriverId,
  type PresetId,
  type RubricProfileId,
  type TargetSummary,
  type TestSetSummary,
  type TraceMode,
} from "@llmcheck/spec";
import type { DriverStatusItem } from "../../api/index.ts";
import {
  formatPreset,
  formatProtocolCompact,
  formatProtocolLabel,
  formatRubricName,
  useI18n,
} from "../../shared/i18n/index.tsx";
import { localizeTemplateMeta } from "../testsets/testSetHelpers.ts";
import {
  Icons,
  ModelDiscoveryPicker,
  PillSwitch,
  TargetEndpointFields,
} from "../../shared/ui/index.ts";
import {
  PRESET_OPTIONS,
  RUBRIC_OPTIONS,
  TRACE_MODE_OPTIONS,
  isCursorChainActive,
  type WorkbenchAction,
  type WorkbenchFormState,
} from "./buildRunPayload.ts";

interface StandardPresetOption {
  id: PresetId;
  zhTitle: string;
  enTitle: string;
  zhDesc: string;
  enDesc: string;
  zhBadge: string;
  enBadge: string;
}

const STANDARD_PRESETS: readonly StandardPresetOption[] = [
  {
    id: "smoke",
    zhTitle: "极速验货",
    enTitle: "Quick Smoke",
    zhDesc: "连通性、真假流式与基础响应合规，快速筛查假活站。",
    enDesc: "Connectivity, real streaming, and basic schema check.",
    zhBadge: "~15 秒",
    enBadge: "~15s",
  },
  {
    id: "standard",
    zhTitle: "生产上线体检",
    enTitle: "Production Audit",
    zhDesc: "流式、工具调用、深度思考签名、KV 缓存与计费对账。",
    enDesc: "Streaming, tools, thinking signatures, KV cache & billing.",
    zhBadge: "推荐 · ~45 秒",
    enBadge: "Recommended",
  },
  {
    id: "forensic",
    zhTitle: "防作弊深度取证",
    enTitle: "Anti-Fraud Forensics",
    zhDesc: "7 引擎模型真伪指纹、防换模套壳与上下文截断检测。",
    enDesc: "7-engine authenticity, swap detection & truncation check.",
    zhBadge: "验真专用",
    enBadge: "Forensic",
  },
  {
    id: "full",
    zhTitle: "全维度深度评估",
    enTitle: "Full 13-Suite Audit",
    zhDesc: "覆盖能力、安全、长上下文、多步任务与稳定性全量套件。",
    enDesc: "Complete 13-suite coverage including capability & stress.",
    zhBadge: "全面",
    enBadge: "Complete",
  },
];

const QUICK_BUDGETS = [0.2, 0.5, 1, 3, 5] as const;

interface ConnectionMatrixCardProps {
  concurrencyField: React.ReactNode;
  state: WorkbenchFormState;
  targets: TargetSummary[];
  testSets?: TestSetSummary[];
  drivers: DriverStatusItem[];
  activeTestSet?: TestSetSummary | null;
  expertMode?: boolean;
  dispatch: (action: WorkbenchAction) => void;
  onSwitchExpertMode?: () => void;
  onNavigateTestSets?: () => void;
}

export function ConnectionMatrixCard({
  concurrencyField,
  state,
  targets,
  testSets = [],
  drivers,
  activeTestSet,
  expertMode = false,
  dispatch,
  onSwitchExpertMode,
  onNavigateTestSets,
}: ConnectionMatrixCardProps) {
  const { locale, t } = useI18n();
  const cursorChain = isCursorChainActive(state);
  const hasScenario = state.customSuites.includes("scenario");
  const usingTestSet = Boolean(state.testSetName);

  const handleTargetChange = (nextTargetName: string) => {
    const found = targets.find((tg) => tg.name === nextTargetName);
    const patch: Partial<WorkbenchFormState> = { targetName: nextTargetName };
    if (!expertMode) patch.modelsText = found?.defaultModel ?? "";
    if (found && found.protocols.length > 0 && !expertMode) {
      patch.protocols = [...found.protocols];
    }
    dispatch({ type: "PATCH", patch });
  };

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2 className="card-title">
            {t("1. 选择体检对象与目标模型", "1. Target Relay & Models")}
          </h2>
          <p className="card-desc">
            {t(
              "选择已保存的中转站或临时端点，所有抓包与报告自动脱敏密钥。",
              "Pick a saved relay or ad-hoc endpoint; credentials are redacted on wire.",
            )}
          </p>
        </div>
        <span className="pill">
          {usingTestSet
            ? activeTestSet?.isTemplate
              ? t("测试模板", "Template")
              : t("自定义方案", "Playbook")
            : formatPreset(state.preset, locale).split(" (")[0]}
        </span>
      </div>

      <TargetEndpointFields
        targets={targets}
        targetName={state.targetName}
        onTargetNameChange={handleTargetChange}
        baseUrl={state.baseUrl}
        onBaseUrlChange={(baseUrl) =>
          dispatch({ type: "PATCH", patch: { baseUrl } })
        }
        apiKey={state.apiKey}
        onApiKeyChange={(apiKey) =>
          dispatch({ type: "PATCH", patch: { apiKey } })
        }
        apiKeyLabel={t("API Key（抓包自动脱敏）", "API Key (redacted on wire)")}
        rightSlot={
          <label className="field">
            {t("测试模型（逗号分隔）", "Models (comma-separated)")}
            <input
              type="text"
              className="mono"
              placeholder="gpt-5, gemini-3.6-flash"
              value={state.modelsText}
              onChange={(e) =>
                dispatch({
                  type: "PATCH",
                  patch: { modelsText: e.target.value },
                })
              }
            />
          </label>
        }
      />

      <ModelDiscoveryPicker
        targetName={state.targetName}
        baseUrl={state.baseUrl}
        apiKey={state.apiKey}
        protocol={state.protocols[0] ?? "openai-chat"}
        selectedModels={parseCsvModels(state.modelsText)}
        onChange={(models) =>
          dispatch({
            type: "PATCH",
            patch: { modelsText: models.join(", ") },
          })
        }
      />

      {concurrencyField}

      {/* Section 2: What to check */}
      <div className="workbench-step-divider">
        <h3 className="workbench-step-title">
          {t("2. 选择体检方案", "2. Choose Audit Scope")}
        </h3>
        {testSets.length > 0 && onNavigateTestSets && (
          <button
            type="button"
            className="btn-link-muted"
            onClick={onNavigateTestSets}
          >
            {t("管理自定义方案 →", "Manage playbooks →")}
          </button>
        )}
      </div>

      {(testSets.length > 0 || usingTestSet) && (
        <label className="field mb-md">
          <span className="field-hint">
            {t(
              "按自定义测试方案运行（可选，选中后将沿用方案内探针与达标红线）",
              "Optional: run a custom Test Playbook (uses its probes & pass gates)",
            )}
          </span>
          <select
            value={state.testSetName}
            onChange={(e) =>
              dispatch({
                type: "PATCH",
                patch: { testSetName: e.target.value },
              })
            }
          >
            <option value="">
              {t(
                "使用内置体检档位（下方选择）",
                "Use built-in audit preset (select below)",
              )}
            </option>
            {usingTestSet && !activeTestSet && (
              <option disabled value={state.testSetName}>
                {state.testSetName} · {t("不可用", "Unavailable")}
              </option>
            )}
            {testSets.map((ts) => {
              const displayTitle = ts.isTemplate
                ? localizeTemplateMeta(
                    ts.name,
                    ts.title,
                    ts.description,
                    locale,
                  ).title
                : ts.title;
              return (
                <option key={ts.id} value={ts.name}>
                  {ts.isTemplate
                    ? t("[模板] ", "[Template] ")
                    : `[v${ts.version}] `}
                  {displayTitle} ({ts.probeCount}P / {ts.caseCount}C /{" "}
                  {ts.ruleCount}R)
                </option>
              );
            })}
          </select>
        </label>
      )}

      {usingTestSet && !activeTestSet ? null : activeTestSet ? (
        <div className="inset-tile stack-xs">
          <div className="row-between row-wrap gap-xs">
            <div className="row row-wrap gap-xs">
              <strong>
                {activeTestSet.isTemplate
                  ? localizeTemplateMeta(
                      activeTestSet.name,
                      activeTestSet.title,
                      activeTestSet.description,
                      locale,
                    ).title
                  : activeTestSet.title}
              </strong>
              <span className="pill mono">
                {activeTestSet.isTemplate
                  ? t("模板", "TPL")
                  : `v${activeTestSet.version}`}
              </span>
              {activeTestSet.hasAiReview && (
                <span className="pill">{t("含 AI 评审", "AI Review")}</span>
              )}
            </div>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() =>
                dispatch({ type: "PATCH", patch: { testSetName: "" } })
              }
            >
              {t("切回内置档位", "Use Built-in Preset")}
            </button>
          </div>
          <div className="text-xs muted">
            {t(
              `包含 ${activeTestSet.caseCount} 条业务题 · ${activeTestSet.probeCount} 项专业探针 · ${activeTestSet.ruleCount} 条达标规则。`,
              `Includes ${activeTestSet.caseCount} custom case(s), ${activeTestSet.probeCount} probe(s), and ${activeTestSet.ruleCount} rule(s).`,
            )}
          </div>
        </div>
      ) : !expertMode ? (
        <>
          <div className="scenario-preset-grid">
            {STANDARD_PRESETS.map((item) => {
              const selected =
                state.preset === item.id && state.customSuites.length === 0;
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`scenario-preset-card ${selected ? "selected" : ""}`}
                  aria-pressed={selected}
                  onClick={() =>
                    dispatch({
                      type: "PATCH",
                      patch: { preset: item.id, customSuites: [] },
                    })
                  }
                >
                  <div className="row-between gap-xs">
                    <strong className="text-md">
                      {locale === "zh" ? item.zhTitle : item.enTitle}
                    </strong>
                    <span className="pill text-xs">
                      {locale === "zh" ? item.zhBadge : item.enBadge}
                    </span>
                  </div>
                  <span className="muted text-xs">
                    {locale === "zh" ? item.zhDesc : item.enDesc}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="section-label">
            <span>{t("测试协议", "Protocols")}</span>
            <span className="section-hint">
              {t("默认已按中转站配置勾选", "Auto-matched to relay protocols")}
            </span>
          </div>
          <div className="chip-group">
            {ALL_PROTOCOLS.map((p) => (
              <button
                key={p}
                type="button"
                disabled={cursorChain || state.crossProtocol}
                title={formatProtocolLabel(p, locale)}
                className={`chip ${state.crossProtocol || state.protocols.includes(p) ? "selected" : ""}`}
                onClick={() =>
                  dispatch({ type: "TOGGLE_PROTOCOL", protocol: p })
                }
              >
                {formatProtocolCompact(p, locale)}
              </button>
            ))}
          </div>

          <div className="section-label">
            <span>{t("预算阈值 (USD)", "Budget Threshold (USD)")}</span>
            <span className="section-hint">
              {t("达到上限自动中止，防止超支", "Stops automatically at limit")}
            </span>
          </div>
          <div className="row row-wrap gap-xs items-center">
            {QUICK_BUDGETS.map((val) => (
              <button
                key={val}
                type="button"
                className={`chip mono ${state.maxBudgetUsd === val ? "selected" : ""}`}
                onClick={() =>
                  dispatch({ type: "PATCH", patch: { maxBudgetUsd: val } })
                }
              >
                ${val}
              </button>
            ))}
            <input
              type="number"
              step="0.1"
              min="0.01"
              aria-label={t("自定义预算上限", "Custom budget cap")}
              style={{ width: 92, height: 30 }}
              value={state.maxBudgetUsd}
              onChange={(e) =>
                dispatch({
                  type: "PATCH",
                  patch: { maxBudgetUsd: Number(e.target.value) },
                })
              }
            />
          </div>

          {onSwitchExpertMode && (
            <div className="quick-check-alt inline-footer mt-md">
              <span className="text-xs">
                {t(
                  "需要指定 SDK 驱动（如 Pi / Codex Agent）、14 项独立套件或全量无截断抓包？",
                  "Need custom SDK drivers (Pi / Codex Agent), individual suites, or full trace?",
                )}
              </span>
              <button
                type="button"
                className="btn btn-secondary btn-sm shrink-0"
                onClick={onSwitchExpertMode}
              >
                <span>{t("切换到专家模式", "Switch to Expert Mode")}</span>
                <Icons.ArrowRight size={12} />
              </button>
            </div>
          )}
        </>
      ) : (
        <>
          <div className="section-label">
            <span>{t("测试协议", "Protocols")}</span>
            <PillSwitch
              checked={state.crossProtocol}
              disabled={cursorChain || hasScenario}
              onChange={(crossProtocol) =>
                dispatch({ type: "PATCH", patch: { crossProtocol } })
              }
              label={t("4 协议全交叉矩阵", "Cross-protocol all 4")}
            />
          </div>
          <div className="chip-group">
            {ALL_PROTOCOLS.map((p) => (
              <button
                key={p}
                type="button"
                disabled={cursorChain || state.crossProtocol}
                title={formatProtocolLabel(p, locale)}
                className={`chip ${state.crossProtocol || state.protocols.includes(p) ? "selected" : ""}`}
                onClick={() =>
                  dispatch({ type: "TOGGLE_PROTOCOL", protocol: p })
                }
              >
                {formatProtocolCompact(p, locale)}
              </button>
            ))}
          </div>

          <div className="section-label">
            <span>{t("执行驱动", "Execution Drivers")}</span>
            <span className="section-hint">
              {t(
                "Raw HTTP、官方核心 SDK 与 Agent SDK",
                "Raw HTTP, Core SDKs & Agent SDKs",
              )}
            </span>
          </div>
          <div className="chip-group">
            {drivers.map((d) => {
              const driverId = d.id as DriverId;
              const disabled =
                !d.available || (cursorChain && !isCursorDriver(driverId));
              return (
                <button
                  key={d.id}
                  type="button"
                  disabled={disabled}
                  title={d.available ? d.version : d.installHint}
                  className={`chip mono ${state.selectedDrivers.includes(driverId) ? "selected" : ""} ${!d.available ? "disabled" : ""}`}
                  onClick={() =>
                    dispatch({ type: "TOGGLE_DRIVER", driver: driverId })
                  }
                >
                  <span
                    className={`status-dot ${d.available ? "ok" : "neutral"}`}
                  />
                  {d.id}
                </button>
              );
            })}
          </div>

          <div className="field-row mt-md">
            <label className="field">
              {t("评测预设", "Preset")}
              <select
                value={state.preset}
                onChange={(e) =>
                  dispatch({
                    type: "PATCH",
                    patch: { preset: e.target.value as PresetId },
                  })
                }
              >
                {PRESET_OPTIONS.map((p) => (
                  <option key={p} value={p}>
                    {formatPreset(p, locale)}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              {t("预算阈值 (USD)", "Budget Threshold (USD)")}
              <input
                type="number"
                step="0.1"
                min="0.01"
                value={state.maxBudgetUsd}
                onChange={(e) =>
                  dispatch({
                    type: "PATCH",
                    patch: { maxBudgetUsd: Number(e.target.value) },
                  })
                }
              />
            </label>
          </div>

          <div className="field-row">
            <label className="field">
              {t("评分标准", "Standard Rubric Profile")}
              <select
                value={state.rubric}
                onChange={(e) =>
                  dispatch({
                    type: "PATCH",
                    patch: { rubric: e.target.value as RubricProfileId },
                  })
                }
              >
                {RUBRIC_OPTIONS.map((r) => (
                  <option key={r} value={r}>
                    {formatRubricName(r, r, locale)}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              {t("抓包存储模式", "Wire Trace Capture Mode")}
              <select
                value={state.traceMode}
                onChange={(e) =>
                  dispatch({
                    type: "PATCH",
                    patch: { traceMode: e.target.value as TraceMode },
                  })
                }
              >
                {TRACE_MODE_OPTIONS.map((mode) => (
                  <option key={mode} value={mode}>
                    {mode === "compact"
                      ? t(
                          "精简抓包（16KB / 500 帧）",
                          "compact (16KB / 500 frames)",
                        )
                      : t(
                          "完整抓包（无截断取证）",
                          "full (uncapped forensic trace)",
                        )}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="field-row-single mb-0">
            <label className="field">
              {t("波动重试次数 (0–3)", "Flake Retries (0–3)")}
              <input
                type="number"
                min="0"
                max="3"
                value={state.flakeRetries}
                onChange={(e) =>
                  dispatch({
                    type: "PATCH",
                    patch: { flakeRetries: Number(e.target.value) },
                  })
                }
              />
            </label>
          </div>
        </>
      )}
    </section>
  );
}
