import React from "react";
import {
  ALL_SUITES,
  isCursorDriver,
  type ContextProfile,
  type CursorDriver,
  type ThinkingEffort,
} from "@llmcheck/spec";
import { formatContextProfileLabel } from "../../shared/constants/context-depths.ts";
import {
  formatModality,
  formatProtocolLabel,
  formatSuite,
  formatThinkingEffort,
  useI18n,
} from "../../shared/i18n/index.tsx";
import {
  CONTEXT_PROFILE_OPTIONS,
  CURSOR_LONG_TASK_TEMPLATES,
  MODALITY_OPTIONS,
  STANDARD_LONG_TASK_TEMPLATES,
  THINKING_EFFORT_OPTIONS,
  isCursorChainActive,
  matchesCursorPreset,
  type StabilityStressMode,
  type WorkbenchAction,
  type WorkbenchFormState,
} from "./buildRunPayload.ts";

interface ProbeTuningCardProps {
  state: WorkbenchFormState;
  dispatch: (action: WorkbenchAction) => void;
}

export function ProbeTuningCard({ state, dispatch }: ProbeTuningCardProps) {
  const { locale, t } = useI18n();
  const cursorChain = isCursorChainActive(state);
  const activeAgents = state.selectedDrivers.filter(isCursorDriver);

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2 className="card-title">
            {t("套件与探针调优", "Suites & Probe Tuning")}
          </h2>
          <p className="card-desc">
            {t(
              "按需覆盖预设套件，调整自定义场景、长任务步数、超长上下文深度与多模态探针。",
              "Override preset suites, customize scenarios, long-task chains, context depth, and multimodal probes.",
            )}
          </p>
        </div>
        {state.customSuites.length > 0 && (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => dispatch({ type: "CLEAR_CUSTOM_SUITES" })}
          >
            {t("恢复预设默认", "Use Preset Default")}
          </button>
        )}
      </div>

      <div className="section-label mt-0">
        <span>{t("自定义套件覆盖", "Custom Suites Override")}</span>
        <span className="section-hint">
          {state.customSuites.length > 0
            ? t(
                `已选 ${state.customSuites.length} 个套件`,
                `${state.customSuites.length} selected`,
              )
            : t("留空则按预设运行", "Empty = preset suites")}
        </span>
      </div>
      <div className="chip-group">
        {ALL_SUITES.map((s) => (
          <button
            key={s}
            type="button"
            className={`chip ${state.customSuites.includes(s) ? "selected" : ""}`}
            onClick={() => dispatch({ type: "TOGGLE_SUITE", suite: s })}
          >
            {formatSuite(s, locale)}
          </button>
        ))}
      </div>

      {state.customSuites.includes("scenario") && (
        <div className="mt-md mb-md">
          <label className="field">
            {t("自定义场景配置 (JSON)", "Scenarios (JSON)")}
            <textarea
              rows={10}
              className="mono"
              spellCheck={false}
              value={state.scenarioText}
              onChange={(e) =>
                dispatch({
                  type: "PATCH",
                  patch: { scenarioText: e.target.value },
                })
              }
            />
          </label>
          <p className="muted mt-xs mb-sm">
            {t(
              "支持 raw 或兼容协议的官方核心 SDK。添加 ",
              "Use raw or official Core SDKs on compatible protocols. Add ",
            )}
            <code>{'"thinkingModes": ["default", "enabled", "disabled"]'}</code>
            {t(" 可对比不同思考模式。", " to compare each mode.")}
          </p>
          <div className="chip-group">
            <button
              type="button"
              className="chip"
              disabled={
                cursorChain && activeAgents.includes("claude-agent-sdk")
              }
              onClick={() => dispatch({ type: "APPLY_SCENARIO_OPENAI" })}
            >
              {t("选中 OpenAI 双协议 + SDK", "Select both OpenAI APIs and SDK")}
            </button>
            <button
              type="button"
              className="chip"
              onClick={() => dispatch({ type: "APPLY_SCENARIO_ALL" })}
            >
              {t("选中全部 4 协议 + raw", "Select four APIs with raw")}
            </button>
          </div>
        </div>
      )}

      <details
        className="fold-panel"
        open={
          cursorChain ||
          state.preset === "stress" ||
          state.preset === "full" ||
          state.customSuites.some((s) =>
            [
              "long-task",
              "long-context",
              "stability",
              "thinking",
              "multimodal",
              "embeddings",
            ].includes(s),
          )
        }
      >
        <summary>
          <span>{t("高级探针参数调优", "Advanced Probe Parameters")}</span>
          <span className="fold-summary-hint">
            {t(
              "按需展开：思考预算 · 长任务步数 · 压测模式 · 多模态与 Embedding",
              "Optional: Thinking · Long-Task · Stress · Multimodal & Embeddings",
            )}
          </span>
        </summary>
        <div className="fold-panel-body">
          <div className="field-row">
            <label className="field">
              {t("指纹上下文深度档位", "Fingerprint Context Profile")}
              <select
                value={state.contextProfile}
                onChange={(e) =>
                  dispatch({
                    type: "PATCH",
                    patch: { contextProfile: e.target.value as ContextProfile },
                  })
                }
              >
                {CONTEXT_PROFILE_OPTIONS.map((profile) => (
                  <option key={profile} value={profile}>
                    {formatContextProfileLabel(profile, locale)}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              {t("稳定性压测模式", "Stability Stress Mode")}
              <select
                value={state.stabilityMode}
                onChange={(e) =>
                  dispatch({
                    type: "PATCH",
                    patch: {
                      stabilityMode: e.target.value as StabilityStressMode,
                    },
                  })
                }
              >
                <option value="waves">
                  {t("并发波次 (Concurrent Waves)", "Concurrent Waves")}
                </option>
                <option value="ramp-up">
                  {t("阶梯加压拐点检测 (Ramp-Up)", "Step-Up Ramp-Up (Knee)")}
                </option>
                <option value="soak">
                  {t("持续浸泡漂移 (Soak Drift)", "Sustained Soak Drift")}
                </option>
              </select>
            </label>
          </div>

          <div className="field-row">
            <label className="field">
              {t("思考强度 (Thinking Effort)", "Thinking Effort")}
              <select
                value={state.thinkingEffort}
                onChange={(e) =>
                  dispatch({
                    type: "PATCH",
                    patch: { thinkingEffort: e.target.value as ThinkingEffort },
                  })
                }
              >
                {THINKING_EFFORT_OPTIONS.map((effort) => (
                  <option key={effort} value={effort}>
                    {formatThinkingEffort(effort, locale)}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              {t("思考 Token 预算", "Thinking Budget Tokens")}
              <input
                type="number"
                min="1024"
                step="512"
                value={state.thinkingBudget}
                onChange={(e) =>
                  dispatch({
                    type: "PATCH",
                    patch: { thinkingBudget: Number(e.target.value) },
                  })
                }
              />
            </label>
          </div>

          <div className="field-row">
            <label className="field">
              {t("长任务步数 (1–100)", "Long-Task Steps (1–100)")}
              <input
                type="number"
                min="1"
                max="100"
                value={state.steps}
                onChange={(e) =>
                  dispatch({
                    type: "PATCH",
                    patch: { steps: Number(e.target.value) },
                  })
                }
              />
            </label>
            <label className="field">
              {t(
                "上下文填充压力 (tokens)",
                "Context Pressure Padding (tokens)",
              )}
              <input
                type="number"
                min="0"
                step="2000"
                disabled={cursorChain}
                value={state.contextPressure}
                onChange={(e) =>
                  dispatch({
                    type: "PATCH",
                    patch: { contextPressure: Number(e.target.value) },
                  })
                }
              />
            </label>
          </div>

          <div className="field-row-single">
            <label className="field">
              {t(
                "Embedding 模型（向量套件生效）",
                "Embedding Model (Embeddings suite)",
              )}
              <input
                type="text"
                className="mono"
                value={state.embeddingModel}
                onChange={(e) =>
                  dispatch({
                    type: "PATCH",
                    patch: { embeddingModel: e.target.value },
                  })
                }
              />
            </label>
          </div>

          <div className="section-label">
            <span>
              {t(
                "长任务模板与 Cursor-Chain 预设",
                "Long-Task Templates & Cursor-Chain Presets",
              )}
            </span>
          </div>
          <div className="chip-group">
            {STANDARD_LONG_TASK_TEMPLATES.map((tpl) => (
              <button
                key={tpl}
                type="button"
                className={`chip mono ${state.templates.includes(tpl) ? "selected" : ""}`}
                onClick={() =>
                  dispatch({ type: "TOGGLE_STANDARD_TEMPLATE", template: tpl })
                }
              >
                {tpl}
              </button>
            ))}
          </div>

          <div className="chip-group">
            {(
              [
                {
                  key: "pi",
                  agents: ["pi-agent"] as CursorDriver[],
                  label: t(
                    "Pi 逐页游标链 · 30 步",
                    "Pi cursor-chain · 30 steps",
                  ),
                },
                {
                  key: "all-3",
                  agents: [
                    "codex-sdk",
                    "claude-agent-sdk",
                    "pi-agent",
                  ] as CursorDriver[],
                  label: t(
                    "Codex + Claude + Pi · 30 步",
                    "Codex + Claude + Pi · 30 steps",
                  ),
                },
                {
                  key: "codex-sdk",
                  agents: ["codex-sdk"] as CursorDriver[],
                  label: `codex-sdk · ${t("30 步", "30 steps")}`,
                },
                {
                  key: "claude-agent-sdk",
                  agents: ["claude-agent-sdk"] as CursorDriver[],
                  label: `claude-agent-sdk · ${t("30 步", "30 steps")}`,
                },
              ] as const
            ).map((preset) => {
              const selected = matchesCursorPreset(state, preset.agents);
              return (
                <button
                  key={preset.key}
                  type="button"
                  aria-pressed={selected}
                  className={`chip ${selected ? "selected" : ""}`}
                  onClick={() =>
                    dispatch({
                      type: "SELECT_CURSOR_CHAIN",
                      agents: [...preset.agents],
                    })
                  }
                >
                  {preset.label}
                </button>
              );
            })}
          </div>
          {cursorChain && (
            <>
              <div className="chip-group">
                {CURSOR_LONG_TASK_TEMPLATES.map((tpl) => (
                  <button
                    key={tpl}
                    type="button"
                    className={`chip mono ${state.templates.includes(tpl) ? "selected" : ""}`}
                    onClick={() =>
                      dispatch({
                        type: "TOGGLE_CURSOR_TEMPLATE",
                        template: tpl,
                      })
                    }
                  >
                    {tpl}
                  </button>
                ))}
              </div>
              <p className="muted mt-2xs mb-xs">
                {t(
                  `当前已选驱动：${activeAgents.join(" + ")} · 协议：${state.protocols.map((p) => formatProtocolLabel(p, locale)).join(" / ")}`,
                  `Active drivers: ${activeAgents.join(" + ")} · Protocols: ${state.protocols.join(", ")}`,
                )}
              </p>
            </>
          )}
          <p className="muted mt-2xs mb-md">
            {t(
              "Codex 与 Pi 走 Responses，Claude 走 Messages；最终回执核对为额外一轮。",
              "Codex and Pi run on Responses; Claude runs on Messages. The final receipt verification is an extra turn.",
            )}
          </p>

          <div className="section-label">
            <span>{t("多模态测试项", "Multimodal Modalities")}</span>
            <span className="section-hint">
              {t(
                `已启用 ${state.modalities.length}/${MODALITY_OPTIONS.length}`,
                `${state.modalities.length}/${MODALITY_OPTIONS.length} enabled`,
              )}
            </span>
          </div>
          <div className="chip-group">
            {MODALITY_OPTIONS.map((m) => (
              <button
                key={m}
                type="button"
                className={`chip ${state.modalities.includes(m) ? "selected" : ""}`}
                onClick={() =>
                  dispatch({ type: "TOGGLE_MODALITY", modality: m })
                }
              >
                {formatModality(m, locale)}
              </button>
            ))}
          </div>
        </div>
      </details>
    </section>
  );
}
