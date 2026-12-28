import React from "react";
import {
  ALL_PROTOCOLS,
  CURSOR_PROTOCOL,
  CursorTemplateSchema,
  type ChannelCheckInput,
  type CursorDriver,
  type CursorTemplate,
  type ProtocolId,
} from "@llmcheck/spec";
import type { DriverStatusItem } from "../../api/index.ts";
import { formatProtocolLabel, useI18n } from "../../shared/i18n/index.tsx";
import { Icons, PillSwitch } from "../../shared/ui/index.ts";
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
} from "./validation.ts";

interface CheckTaskConfigCardProps {
  drivers: DriverStatusItem[];
  level: ChannelCheckInput["level"];
  levelLabels: Readonly<Record<ChannelCheckInput["level"], string>>;
  protocols: ProtocolId[];
  agents: CursorDriver[];
  tasks: ChannelCheckInput["tasks"];
  steps: number;
  rounds: number;
  maxUsd: number;
  includePromptCache: boolean;
  totalRuns: number;
  valid: boolean;
  estimate: string;
  onSelectLevel: (level: ChannelCheckInput["level"]) => void;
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

export function CheckTaskConfigCard({
  drivers,
  level,
  levelLabels,
  protocols,
  agents,
  tasks,
  steps,
  rounds,
  maxUsd,
  includePromptCache,
  totalRuns,
  valid,
  estimate,
  onSelectLevel,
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

      {!agentOnly && (
        <>
          <div className="section-label">
            <span>{t("测试协议", "Protocols")}</span>
            <PillSwitch
              checked={includePromptCache}
              onChange={onTogglePromptCache}
              label={t("附加 KV 缓存探针", "Add KV Cache Probe")}
            />
          </div>
          <div className="chip-group">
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
            <p className="muted mt-2xs mb-sm">
              {t(
                "已开启 KV 缓存（Prompt Cache）3 轮冷热命中与防假缓存加速比校验（LC-USAGE-002）。",
                "Enabled 3-turn KV/Prompt Cache hit & anti-fake speedup probe (LC-USAGE-002).",
              )}
            </p>
          )}
        </>
      )}

      <div className="section-label">
        <span>{t("多步骤 Agent 任务", "Multi-Step Agent Tasks")}</span>
        <span className="section-hint">
          Codex/Pi → Responses · Claude → Messages
        </span>
      </div>
      <div className="chip-group">
        {CursorTemplateSchema.options.map((taskId) => (
          <button
            type="button"
            className={`chip ${tasks.includes(taskId) ? "selected" : ""}`}
            key={taskId}
            aria-pressed={tasks.includes(taskId)}
            disabled={tasks.length === 1 && tasks[0] === taskId}
            onClick={() => onToggleTask(taskId)}
          >
            {taskId === "inventory-sum"
              ? t("库存汇总", "Inventory Sum")
              : t("逐页查询", "Cursor Chain")}
          </button>
        ))}
      </div>
      <div className="chip-group">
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
              <span className={`status-dot ${available ? "ok" : "neutral"}`} />
              {AGENT_NAMES[id]}
              {available ? "" : t(" · 未安装", " · Not installed")}
            </button>
          );
        })}
      </div>

      <div className="field-row-3 mt-md">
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
          {t("每次预算 USD", "Budget / Run USD")}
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
            "至少 3 轮全通过才推荐主备。",
            "At least 3 passing rounds are required for Primary/Backup recommendation.",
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
      </div>
    </section>
  );
}
