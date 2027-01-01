import React from "react";
import {
  ALL_PROTOCOLS,
  CURSOR_PROTOCOL,
  CursorTemplateSchema,
  type ChannelCheckInput,
  type CursorDriver,
  type CursorTemplate,
  type ProtocolId,
  type TestSetSummary,
} from "@llmcheck/spec";
import type { DriverStatusItem } from "../../api/index.ts";
import { formatProtocolLabel, useI18n } from "../../shared/i18n/index.tsx";
import { Icons, PillSwitch } from "../../shared/ui/index.ts";
import { localizeTemplateMeta } from "../testsets/testSetHelpers.ts";
import {
  AGENT_LIST,
  AGENT_NAMES,
  LEVEL_KEYS,
  MAX_CHECK_ROUNDS,
  MAX_CHECK_RUNS,
  MAX_CHECK_STEPS,
  MAX_CHECK_USD,
  MIN_CHECK_ROUNDS,
  MIN_CHECK_STEPS,
  MIN_CHECK_USD,
  type ChannelCheckValidationIssue,
} from "./validation.ts";

interface CheckTaskConfigCardProps {
  drivers: DriverStatusItem[];
  testSets?: TestSetSummary[];
  selectedTestSet: TestSetSummary | null;
  staleTestSet: boolean;
  level: ChannelCheckInput["level"];
  levelLabels: Readonly<Record<ChannelCheckInput["level"], string>>;
  protocols: ProtocolId[];
  agents: CursorDriver[];
  tasks: ChannelCheckInput["tasks"];
  steps: number;
  rounds: number;
  concurrencyField: React.ReactNode;
  maxUsd: number;
  includePromptCache: boolean;
  totalRuns: number;
  valid: boolean;
  issues?: readonly ChannelCheckValidationIssue[];
  estimate: string;
  onSelectLevel: (level: ChannelCheckInput["level"]) => void;
  onSelectTestSet: (set: TestSetSummary | null) => void;
  onToggleProtocol: (protocol: ProtocolId) => void;
  onToggleTask: (task: CursorTemplate) => void;
  onToggleAgent: (agent: CursorDriver) => void;
  onTogglePromptCache: (next: boolean) => void;
  onStepsChange: (steps: number) => void;
  onRoundsChange: (rounds: number) => void;
  onMaxUsdChange: (maxUsd: number) => void;
  onPreviewPlan: () => void;
  onStartCheck: () => void;
}

function revisionKey(set: TestSetSummary) {
  return `${set.id}:${set.version}`;
}

export function CheckTaskConfigCard({
  drivers,
  testSets = [],
  selectedTestSet,
  staleTestSet,
  level,
  levelLabels,
  protocols,
  agents,
  tasks,
  steps,
  rounds,
  concurrencyField,
  maxUsd,
  includePromptCache,
  totalRuns,
  valid,
  issues = [],
  estimate,
  onSelectLevel,
  onSelectTestSet,
  onToggleProtocol,
  onToggleTask,
  onToggleAgent,
  onTogglePromptCache,
  onStepsChange,
  onRoundsChange,
  onMaxUsdChange,
  onPreviewPlan,
  onStartCheck,
}: CheckTaskConfigCardProps) {
  const { locale, t } = useI18n();
  const agentOnly = level === "agent";
  const usingCustomTestSet = Boolean(selectedTestSet);
  const selection = selectedTestSet ? revisionKey(selectedTestSet) : "";

  const levelDesc: Record<ChannelCheckInput["level"], string> = {
    quick: t(
      "每种协议校验一次非流式回答。",
      "Verifies one non-streaming completion per protocol.",
    ),
    standard: t(
      "检查流式和非流式回答，再核验工具返回的随机取件码。",
      "Checks streaming + non-streaming responses and verifies tool-call pickup codes.",
    ),
    thorough: t(
      "在默认、开启和关闭思考三种模式下，分别校验文本、流式和工具调用。",
      "Verifies text, streaming, and tool calls across default, enabled, and disabled thinking modes.",
    ),
    agent: t(
      "只运行下面选中的 SDK。每一步必须使用上一步工具返回的游标。",
      "Runs only the selected Agent SDKs below. Each step must chain the previous cursor.",
    ),
  };

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2 className="card-title">{t("验收任务", "Verification Tasks")}</h2>
          <p className="card-desc">
            {t(
              "设定验收深度、协议矩阵与可选的多步骤 Agent SDK 工具链任务。",
              "Configure check depth, protocol matrix, and optional multi-step Agent SDK chain tasks.",
            )}
          </p>
        </div>
      </div>

      {(testSets.length > 0 || staleTestSet) && (
        <label className="field mb-md">
          <span>
            {t(
              "使用自定义测试集作为渠道验收标准（可选）",
              "Use Custom TestSet as Acceptance Standard (optional)",
            )}
          </span>
          <select
            value={selection}
            onChange={(e) => {
              const key = e.target.value;
              if (!key) return onSelectTestSet(null);
              const next = testSets.find((ts) => revisionKey(ts) === key);
              if (next) onSelectTestSet(next);
            }}
          >
            {staleTestSet && selectedTestSet && (
              <option value={selection} disabled>
                {t(
                  `${selectedTestSet.name} 已变更或删除，请重新选择`,
                  `${selectedTestSet.name} changed or was removed. Reselect a test set.`,
                )}
              </option>
            )}
            <option value="">
              {t(
                "按内置验收档位运行（默认）",
                "Use Built-in Acceptance Levels (Default)",
              )}
            </option>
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
                <option key={ts.id} value={revisionKey(ts)}>
                  {ts.isTemplate
                    ? t("[模板] ", "[Template] ")
                    : `[v${ts.version}] `}
                  {displayTitle} ({ts.name} · {ts.probeCount}P/{ts.caseCount}C/
                  {ts.ruleCount}R)
                </option>
              );
            })}
          </select>
        </label>
      )}

      {selectedTestSet && !staleTestSet && (
        <div className="inset-tile stack-xs mb-md">
          <div className="row-between row-wrap gap-xs">
            <strong>{selectedTestSet.title}</strong>
            <span className="pill mono">
              {selectedTestSet.isTemplate
                ? t("模板", "TPL")
                : `v${selectedTestSet.version}`}
            </span>
          </div>
          <div className="text-xs muted">
            {t(
              `将按该测试集执行（${selectedTestSet.caseCount} 用例 · ${selectedTestSet.probeCount} 探针 · ${selectedTestSet.ruleCount} 规则），按下方轮数重复横向对比各渠道；下方单轮预算仅作本次批次上限覆写。`,
              `Runs this TestSet (${selectedTestSet.caseCount} cases · ${selectedTestSet.probeCount} probes · ${selectedTestSet.ruleCount} rules) across rounds. Per-run budget below overrides the cap for this batch.`,
            )}
          </div>
        </div>
      )}

      {!usingCustomTestSet && (
        <>
          <div className="chip-group">
            {LEVEL_KEYS.map((k) => (
              <button
                type="button"
                className={`chip ${level === k ? "selected" : ""}`}
                key={k}
                aria-pressed={level === k}
                onClick={() => onSelectLevel(k)}
              >
                {levelLabels[k]}
              </button>
            ))}
          </div>
          <p className="muted mt-xxs mb-md">{levelDesc[level]}</p>
        </>
      )}

      {!usingCustomTestSet && !agentOnly && (
        <div className="check-section-divider">
          <div className="section-label mt-0">
            <span>{t("测试协议", "Protocols")}</span>
            <PillSwitch
              checked={includePromptCache}
              onChange={onTogglePromptCache}
              label={t("附加 KV 缓存探针", "Add KV Cache Probe")}
            />
          </div>
          <div className="chip-group mb-0">
            {ALL_PROTOCOLS.map((p) => (
              <button
                key={p}
                type="button"
                aria-pressed={protocols.includes(p)}
                className={`chip ${protocols.includes(p) ? "selected" : ""}`}
                onClick={() => onToggleProtocol(p)}
              >
                {formatProtocolLabel(p, locale)}
              </button>
            ))}
          </div>
          {includePromptCache && (
            <p className="muted mt-xs mb-0">
              {t(
                "已开启 KV 缓存（Prompt Cache）3 轮冷热命中与防假缓存加速比校验（LC-USAGE-002）。",
                "Enabled 3-turn KV/Prompt Cache hit & anti-fake speedup probe (LC-USAGE-002).",
              )}
            </p>
          )}
        </div>
      )}

      {!usingCustomTestSet && (
        <div className="check-section-divider">
          <div className="section-label mt-0">
            <span>{t("多步骤 Agent 任务", "Multi-Step Agent Tasks")}</span>
            <span className="section-hint">
              {agents.length === 0
                ? t(
                    "选择下方任一 Agent SDK 后启用",
                    "Select an Agent SDK below to enable",
                  )
                : "Codex/Pi → Responses · Claude → Messages"}
            </span>
          </div>
          <div className="chip-group">
            {CursorTemplateSchema.options.map((taskId) => {
              const noAgent = agents.length === 0;
              return (
                <button
                  type="button"
                  className={`chip ${!noAgent && tasks.includes(taskId) ? "selected" : ""}`}
                  key={taskId}
                  aria-pressed={!noAgent && tasks.includes(taskId)}
                  disabled={
                    noAgent || (tasks.length === 1 && tasks[0] === taskId)
                  }
                  onClick={() => onToggleTask(taskId)}
                >
                  {taskId === "inventory-sum"
                    ? t("库存汇总", "Inventory Sum")
                    : t("逐页查询", "Cursor Chain")}
                </button>
              );
            })}
          </div>
          <div className="chip-group mb-0">
            {AGENT_LIST.map((id) => {
              const available = drivers.some((a) => a.id === id && a.available);
              return (
                <button
                  key={id}
                  type="button"
                  title={CURSOR_PROTOCOL[id]}
                  disabled={!available}
                  aria-pressed={agents.includes(id)}
                  className={`chip ${agents.includes(id) ? "selected" : ""}`}
                  onClick={() => onToggleAgent(id)}
                >
                  <span
                    className={`status-dot ${available ? "ok" : "neutral"}`}
                  />
                  {AGENT_NAMES[id]}
                  {available ? "" : t(" · 未安装", " · Not installed")}
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div
        className={
          usingCustomTestSet
            ? "field-row check-section-divider"
            : "field-row-3 check-section-divider"
        }
      >
        {!usingCustomTestSet && (
          <label className="field">
            {t("工具步数", "Tool Steps")}
            <input
              type="number"
              min={MIN_CHECK_STEPS}
              max={MAX_CHECK_STEPS}
              disabled={!agents.length}
              value={steps}
              onChange={(e) => onStepsChange(+e.target.value)}
            />
          </label>
        )}
        <label className="field">
          {t("重复轮数", "Rounds")}
          <input
            type="number"
            min={MIN_CHECK_ROUNDS}
            max={MAX_CHECK_ROUNDS}
            value={rounds}
            onChange={(e) => onRoundsChange(+e.target.value)}
          />
        </label>
        <label className="field">
          {usingCustomTestSet
            ? t("单轮预算上限 USD（覆写）", "Per-Run Budget Cap USD")
            : t("每次预算 USD", "Budget / Run USD")}
          <input
            type="number"
            min={MIN_CHECK_USD}
            max={MAX_CHECK_USD}
            step={0.1}
            value={maxUsd}
            onChange={(e) => onMaxUsdChange(+e.target.value)}
          />
        </label>
      </div>

      {concurrencyField}
      <div className="inset-tile mt-sm">
        <div className="inset-tile-label">
          {t("批次预估", "Batch Estimate")}
        </div>
        <div className="inset-tile-value inset-tile-value-sm">
          {estimate ||
            t(
              `${totalRuns} 次运行 · 预算合计 $${(totalRuns * maxUsd).toFixed(2)}`,
              `${totalRuns} runs · Total budget cap $${(totalRuns * maxUsd).toFixed(2)}`,
            )}
        </div>
        <div className="inset-tile-sub">
          {t(
            "每轮可并行检测多个渠道与模型组合。全部完成后再进行下一轮，至少 3 轮全通过才推荐主备。",
            "Channel and model pairs run in parallel within each round. Each round finishes before the next begins. Primary and backup recommendations require at least 3 passing rounds.",
          )}
          {totalRuns > MAX_CHECK_RUNS
            ? t(
                ` 请减少选择，每批最多 ${MAX_CHECK_RUNS} 次运行。`,
                ` Reduce selection: max ${MAX_CHECK_RUNS} runs per batch.`,
              )
            : ""}
        </div>
      </div>

      <div className="btn-row">
        <button
          type="button"
          className="btn"
          disabled={!valid}
          onClick={onPreviewPlan}
        >
          {t("预览计划", "Preview Plan")}
        </button>
        <button
          type="button"
          className="btn btn-primary"
          disabled={!valid}
          onClick={onStartCheck}
        >
          <span>{t("开始验收", "Start Check")}</span>
          <Icons.ArrowRight size={14} />
        </button>
        {!valid && issues.length > 0 && (
          <span className="form-hint-inline warn">
            {issues[0] === "no_channel"
              ? t("请先选择至少 1 个渠道", "Select at least 1 channel")
              : issues[0] === "incomplete_temporary_channel"
                ? t(
                    "请补全临时渠道的 Base URL 与 API Key",
                    "Enter Base URL & API Key for the temporary channel",
                  )
                : issues[0] === "no_model"
                  ? t(
                      "请拉取勾选或手动填写至少 1 个模型 ID",
                      "Discover or enter at least 1 model ID",
                    )
                  : issues[0] === "no_protocol"
                    ? t("请选择至少 1 个测试协议", "Select at least 1 protocol")
                    : issues[0] === "no_agent"
                      ? t(
                          "请选择至少 1 个可用的 Agent SDK",
                          "Select at least 1 available Agent SDK",
                        )
                      : issues[0] === "exceeds_max_runs"
                        ? t(
                            `单批最多 ${MAX_CHECK_RUNS} 次运行，请减少渠道/模型/轮数`,
                            `Max ${MAX_CHECK_RUNS} runs per batch`,
                          )
                        : t(
                            "请检查步数、轮数或预算参数范围",
                            "Check steps, rounds, or budget bounds",
                          )}
          </span>
        )}
      </div>
    </section>
  );
}
