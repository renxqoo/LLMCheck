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
  ModelDiscoveryPicker,
  parseCsvModels,
  PillSwitch,
  TargetEndpointFields,
  toggleCsvModel,
} from "../../shared/ui/index.ts";
import {
  PRESET_OPTIONS,
  RUBRIC_OPTIONS,
  TRACE_MODE_OPTIONS,
  isCursorChainActive,
  type WorkbenchAction,
  type WorkbenchFormState,
} from "./buildRunPayload.ts";

interface ConnectionMatrixCardProps {
  state: WorkbenchFormState;
  targets: TargetSummary[];
  drivers: DriverStatusItem[];
  activeTestSet?: TestSetSummary | null;
  dispatch: (action: WorkbenchAction) => void;
}

export function ConnectionMatrixCard({
  state,
  targets,
  drivers,
  activeTestSet,
  dispatch,
}: ConnectionMatrixCardProps) {
  const { locale, t } = useI18n();
  const cursorChain = isCursorChainActive(state);
  const usingTestSet = Boolean(activeTestSet);

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2 className="card-title">
            {usingTestSet
              ? t("被测连接与模型", "Target & Models")
              : t("连接与测试矩阵", "Connection & Matrix")}
          </h2>
          <p className="card-desc">
            {usingTestSet
              ? t(
                  "只需指定中转站目标与待测模型，其余探针、参数矩阵、预算与达标规则均由所选测试集自动接管。",
                  "Select the relay target and models to audit. Probes, matrices, budget, and rules are governed by the selected TestSet.",
                )
              : t(
                  "选择已保存的中转目标或填写临时端点，所有抓包报文自动脱敏密钥。",
                  "Choose a saved relay target or enter an ad-hoc endpoint with redacted wire capture.",
                )}
          </p>
        </div>
        <span className="pill">
          {usingTestSet
            ? activeTestSet!.isTemplate
              ? t("官方模板", "Template")
              : t("自定义测试集", "TestSet")
            : formatPreset(state.preset, locale).split(" (")[0]}
        </span>
      </div>

      <TargetEndpointFields
        targets={targets}
        targetName={state.targetName}
        onTargetNameChange={(targetName) =>
          dispatch({ type: "PATCH", patch: { targetName } })
        }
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
        mode="multi"
        compact
        selectedModels={parseCsvModels(state.modelsText)}
        onToggleMulti={(modelId) =>
          dispatch({
            type: "PATCH",
            patch: { modelsText: toggleCsvModel(state.modelsText, modelId) },
          })
        }
        onSelectMany={(models) =>
          dispatch({
            type: "PATCH",
            patch: { modelsText: models.join(", ") },
          })
        }
        onClearSelection={() =>
          dispatch({
            type: "PATCH",
            patch: { modelsText: "" },
          })
        }
      />

      {usingTestSet && activeTestSet ? (
        <div className="inset-tile stack-xs mt-md">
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
          <div className="text-xs muted">
            {t(
              `包含 ${activeTestSet.caseCount} 条自定义用例 · ${activeTestSet.probeCount} 个内置探针 · ${activeTestSet.ruleCount} 条判定规则（协议、驱动、并发与预算均沿用该测试集配置，上方可随时切换或编辑）。`,
              `Includes ${activeTestSet.caseCount} custom case(s), ${activeTestSet.probeCount} probe(s), and ${activeTestSet.ruleCount} rule(s). Protocols, drivers, concurrency, and budget follow this TestSet.`,
            )}
          </div>
        </div>
      ) : (
        <>
          <div className="section-label">
            <span>{t("测试协议", "Protocols")}</span>
            <PillSwitch
              checked={state.crossProtocol}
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
                title={formatProtocolLabel(p, locale)}
                className={`chip ${state.protocols.includes(p) ? "selected" : ""}`}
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
              {t("硬预算上限 (USD)", "Hard Budget Cap (USD)")}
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
