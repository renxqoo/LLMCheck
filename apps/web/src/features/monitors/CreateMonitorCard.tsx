import React, { useState } from "react";
import {
  ALL_PROTOCOLS,
  type MonitorMode,
  type ProtocolId,
  type TargetSummary,
  type TestSetSummary,
} from "@llmcheck/spec";
import { api } from "../../api/index.ts";
import { formatProtocolLabel, useI18n } from "../../shared/i18n/index.tsx";
import { useConcurrency } from "../../shared/ui/ConcurrencyField.tsx";
import {
  Icons,
  isAutoDiscoverableUrl,
  ModelDiscoveryPicker,
  resolveSelectedTargetName,
  TargetEndpointFields,
} from "../../shared/ui/index.ts";
import { parseCsvModels } from "../../shared/utils/collections.ts";
import { toErrorMessage } from "../../shared/utils/errors.ts";
import {
  createMonitors,
  planMonitors,
  type MonitorTask,
} from "./monitorBatch.ts";
import { localizeTemplateMeta } from "../testsets/testSetHelpers.ts";

const TARGET_NAME_PATTERN = /^[a-zA-Z0-9._-]+$/;

export function sanitizeTargetName(raw: string): string {
  return raw
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 48);
}

export function deriveMonitorTargetName(params: {
  baseUrl: string;
  monitorName?: string;
  existingTargetNames?: readonly string[];
}): string {
  const existing = new Set(params.existingTargetNames ?? []);
  let base = "";

  try {
    const parsed = new URL(params.baseUrl.trim());
    const hostPort = parsed.port
      ? `${parsed.hostname}-${parsed.port}`
      : parsed.hostname;
    base = sanitizeTargetName(hostPort);
  } catch {
    // Fall back to sanitized monitor name or generic prefix
  }

  if (!base && params.monitorName) {
    base = sanitizeTargetName(params.monitorName);
  }
  if (!base || !TARGET_NAME_PATTERN.test(base)) {
    base = "relay-target";
  }

  if (!existing.has(base)) {
    return base;
  }

  for (let i = 2; i < 1000; i += 1) {
    const suffix = `-${i}`;
    const candidate = `${base.slice(0, 64 - suffix.length)}${suffix}`;
    if (!existing.has(candidate)) {
      return candidate;
    }
  }

  const fallbackSuffix = `-${Date.now().toString(36)}`;
  return `${base.slice(0, 64 - fallbackSuffix.length)}${fallbackSuffix}`;
}

export interface CreateMonitorCardProps {
  targets: TargetSummary[];
  testSets?: TestSetSummary[];
  existingMonitorNames?: readonly string[];
  onCreated: (message: string, partial?: boolean) => Promise<void>;
  onTargetsChanged?: () => Promise<void>;
  onNavigateTargets?: () => void;
  onError: (message: string | null) => void;
}

export function CreateMonitorCard({
  targets,
  testSets = [],
  existingMonitorNames = [],
  onCreated,
  onTargetsChanged,
  onNavigateTargets,
  onError,
}: CreateMonitorCardProps) {
  const { locale, t } = useI18n();
  const [name, setName] = useState("");
  const [targetName, setTargetName] = useState(targets[0]?.name ?? "");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [modelsText, setModelsText] = useState("");
  const [pending, setPending] = useState<MonitorTask[] | null>(null);
  const [protocol, setProtocol] = useState<ProtocolId>("openai-chat");
  const [mode, setMode] = useState<MonitorMode>("availability");
  const [testSetName, setTestSetName] = useState("");
  const [driftAlertThreshold, setDriftAlertThreshold] = useState(75);
  const [intervalSec, setIntervalSec] = useState(300);
  const [submitting, setSubmitting] = useState(false);

  const models = parseCsvModels(modelsText);
  function updateModels(value: string) {
    setModelsText(value);
    setPending(null);
  }

  const effectiveTargetName = resolveSelectedTargetName(targetName, targets);
  const testSet = testSets.find((ts) => ts.name === testSetName);
  const {
    concurrency,
    field,
    override,
    valid: concurrencyValid,
  } = useConcurrency({
    scope: "cases",
    disabled: submitting,
    defaultValue: testSet?.defaultConcurrency,
  });
  const hasEndpoint =
    Boolean(effectiveTargetName) ||
    (Boolean(baseUrl.trim()) && Boolean(apiKey.trim()));
  const canSubmit = Boolean(name.trim()) && models.length > 0 && hasEndpoint;

  const handleCreate = async () => {
    onError(null);
    const trimmedName = name.trim();
    const trimmedUrl = baseUrl.trim();
    const trimmedKey = apiKey.trim();

    if (!trimmedName) {
      onError(t("请填写巡检名称。", "Monitor name is required."));
      return;
    }
    if (trimmedName.length > 64) {
      onError(
        t(
          "巡检名称长度不能超过 64 个字符。",
          "Monitor name must be 64 characters or fewer.",
        ),
      );
      return;
    }
    const tasks = pending ?? planMonitors(trimmedName, models);
    const taken = new Set(existingMonitorNames);
    const conflict = tasks.find((task) => taken.has(task.name));
    if (conflict) {
      onError(
        t(
          `巡检名称「${conflict.name}」已存在，请更换名称。`,
          `Monitor "${conflict.name}" already exists. Choose a different name.`,
        ),
      );
      return;
    }
    if (!models.length) {
      onError(t("请填写或选择模型 ID。", "Model ID is required."));
      return;
    }
    if (
      !Number.isInteger(intervalSec) ||
      intervalSec < 15 ||
      intervalSec > 86_400
    ) {
      onError(
        t(
          "巡检间隔需为 15 至 86400 之间的整数秒。",
          "Interval must be an integer between 15 and 86400 seconds.",
        ),
      );
      return;
    }
    if (
      !Number.isFinite(driftAlertThreshold) ||
      driftAlertThreshold < 0 ||
      driftAlertThreshold > 100
    ) {
      onError(
        t(
          "漂移告警阈值需在 0 至 100 之间。",
          "Drift alert threshold must be between 0 and 100.",
        ),
      );
      return;
    }
    if (!effectiveTargetName) {
      if (!trimmedUrl || !trimmedKey) {
        onError(
          t(
            "请选择已保存目标，或填写 Base URL 与 API Key。",
            "Select a saved target or enter Base URL and API Key.",
          ),
        );
        return;
      }
      if (!isAutoDiscoverableUrl(trimmedUrl)) {
        onError(
          t(
            "Base URL 需为有效的 http:// 或 https:// 地址。",
            "Base URL must be a valid http:// or https:// URL.",
          ),
        );
        return;
      }
    }

    setSubmitting(true);
    try {
      let resolvedTargetName = effectiveTargetName;
      let autoSavedTargetName: string | null = null;

      if (!resolvedTargetName) {
        const nextTargetName = deriveMonitorTargetName({
          baseUrl: trimmedUrl,
          monitorName: trimmedName,
          existingTargetNames: targets.map((item) => item.name),
        });
        const { target: saved } = await api.addTarget({
          name: nextTargetName,
          baseUrl: trimmedUrl,
          apiKeyRef: trimmedKey,
          protocols: [protocol],
          defaultModel: models.length === 1 ? models[0] : undefined,
        });
        resolvedTargetName = saved.name;
        autoSavedTargetName = saved.name;
        setBaseUrl("");
        setApiKey("");
        await onTargetsChanged?.();
        setTargetName(saved.name);
      }

      const failed = await createMonitors(
        tasks,
        {
          targetName: resolvedTargetName,
          protocol,
          mode,
          intervalSec,
          preset: "smoke",
          testSetName: testSet?.name,
          concurrency: override,
          enabled: true,
          webhooks: [],
          consecutiveFailureThreshold: 2,
          driftAlertThreshold,
        },
        api.addMonitor,
        concurrency,
      );
      const savedTarget = autoSavedTargetName
        ? t(
            `已保存渠道「${autoSavedTargetName}」。`,
            `Saved target "${autoSavedTargetName}". `,
          )
        : "";
      if (failed.length) {
        const first = failed[0]!;
        const count = tasks.length - failed.length;
        const detail = `${first.model} · ${first.error}`;
        const message =
          savedTarget +
          (tasks.length === 1
            ? detail
            : t(
                `成功创建 ${count} 项巡检，${failed.length} 项失败。表单保留了失败的模型，可以重试。${detail}`,
                `Created ${count} monitors. ${failed.length} failed and remain selected for retry. ${detail}`,
              ));
        setPending(failed);
        setModelsText(failed.map((task) => task.model).join(", "));
        if (failed.length === 1) setName(first.name);
        if (count > 0) await onCreated(message, true);
        else onError(message);
        return;
      }
      const successMsg =
        tasks.length === 1
          ? t(
              `已创建巡检任务「${trimmedName}」。`,
              `Created monitor "${trimmedName}".`,
            )
          : t(
              `已为 ${tasks.length} 个模型分别创建巡检任务。`,
              `Created ${tasks.length} model monitors.`,
            );
      setName("");
      setPending(null);
      await onCreated(savedTarget + successMsg);
    } catch (err) {
      onError(toErrorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <fieldset className="card m-0" disabled={submitting}>
      <div className="card-head">
        <div>
          <h2 className="card-title">
            {t("创建 SLA 或满血漂移巡检", "Create SLA or Full-Blood Monitor")}
          </h2>
          <p className="card-desc">
            {t(
              "按设定周期自动探测渠道连通性，或监控中转站是否暗中切换/降级模型。",
              "Schedule periodic availability probes or longitudinal model authenticity drift checks.",
            )}
          </p>
        </div>
        {onNavigateTargets && (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={onNavigateTargets}
          >
            <Icons.Server size={13} />
            <span>{t("管理目标渠道", "Manage Targets")}</span>
          </button>
        )}
      </div>

      <TargetEndpointFields
        targets={targets}
        targetName={targetName}
        onTargetNameChange={setTargetName}
        baseUrl={baseUrl}
        onBaseUrlChange={setBaseUrl}
        apiKey={apiKey}
        onApiKeyChange={setApiKey}
        targetLabel={t("目标渠道", "Target Channel")}
        directOptionLabel={t(
          "直接填写 Base URL（自动加密保存）",
          "Direct Base URL (auto-save)",
        )}
        apiKeyLabel={t(
          "API Key（AES-256-GCM 加密保存）",
          "API Key (AES-256-GCM encrypted)",
        )}
        rightSlot={
          <label className="field">
            {models.length > 1
              ? t("巡检名称前缀", "Monitor Name Prefix")
              : t("巡检名称", "Monitor Name")}
            <input
              type="text"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setPending(null);
              }}
              placeholder="prod-opus-sla"
            />
          </label>
        }
      />

      {!effectiveTargetName && (
        <p className="field-hint mt-0 mb-md">
          {t(
            "定时巡检需持久化凭证：点击创建时将自动把上述 Base URL 与 API Key 加密保存为目标渠道，后续可在全站复用。",
            "Scheduled monitors need persisted credentials: creating this monitor automatically saves the Base URL and API Key as an AES-256-GCM encrypted target for reuse.",
          )}
        </p>
      )}

      <div className="field-row-3">
        <label className="field">
          {t("模型 ID（可多选）", "Model IDs (multi-select)")}
          <input
            type="text"
            className="mono"
            placeholder={t("多个模型用逗号分隔", "Comma-separated models")}
            value={modelsText}
            onChange={(e) => updateModels(e.target.value)}
          />
        </label>
        <label className="field">
          {t("协议", "Protocol")}
          <select
            value={protocol}
            onChange={(e) => setProtocol(e.target.value as ProtocolId)}
          >
            {ALL_PROTOCOLS.map((p) => (
              <option key={p} value={p}>
                {formatProtocolLabel(p, locale)}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          {t("监控模式", "Monitor Mode")}
          <select
            value={mode}
            onChange={(e) => setMode(e.target.value as MonitorMode)}
          >
            <option value="availability">
              {t("可用率 SLA 巡检", "Availability SLA")}
            </option>
            <option value="full-blood-drift">
              {t(
                "满血漂移监测 (EWMA + CUSUM)",
                "Full-Blood Drift (EWMA + CUSUM)",
              )}
            </option>
          </select>
        </label>
      </div>

      <div
        className={
          mode === "full-blood-drift" && testSets.length > 0
            ? "field-row-3"
            : mode === "full-blood-drift" || testSets.length > 0
              ? "field-row"
              : "field-row-single"
        }
      >
        {testSets.length > 0 && (
          <label className="field">
            {t("绑定自定义测试集（可选）", "Custom TestSet (optional)")}
            <select
              value={testSet?.name ?? ""}
              onChange={(e) => setTestSetName(e.target.value)}
            >
              <option value="">
                {t("默认内置探针 (smoke / 满血)", "Default built-in probe")}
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
                  <option key={ts.id} value={ts.name}>
                    {ts.isTemplate
                      ? t("[模板] ", "[Template] ")
                      : `[v${ts.version}] `}
                    {displayTitle} ({ts.name})
                  </option>
                );
              })}
            </select>
          </label>
        )}
        <label className="field">
          {t("间隔（秒）", "Interval (sec)")}
          <input
            type="number"
            min="15"
            max="86400"
            value={intervalSec}
            onChange={(e) => setIntervalSec(Number(e.target.value))}
          />
        </label>
        {mode === "full-blood-drift" && (
          <label className="field">
            {t("漂移告警阈值（0–100 分）", "Drift Alert Score (0–100)")}
            <input
              type="number"
              min="0"
              max="100"
              value={driftAlertThreshold}
              onChange={(e) => setDriftAlertThreshold(Number(e.target.value))}
            />
          </label>
        )}
      </div>

      <ModelDiscoveryPicker
        targetName={effectiveTargetName}
        baseUrl={!effectiveTargetName ? baseUrl : ""}
        apiKey={!effectiveTargetName ? apiKey : ""}
        protocol={protocol}
        disabled={submitting}
        selectedModels={models}
        onChange={(selected) => updateModels(selected.join(", "))}
      />

      {field}
      <p className="field-hint mb-md">
        {models.length > 1 &&
          t(
            `按模型创建 ${models.length} 项独立巡检，最多同时创建 ${Math.min(models.length, concurrency)} 项。`,
            `Create ${models.length} independent monitors, up to ${Math.min(models.length, concurrency)} at once. `,
          )}
        {t(
          `每项巡检每 ${intervalSec} 秒执行一次，最多并行 ${concurrency} 个用例。`,
          `Each monitor runs every ${intervalSec} seconds with up to ${concurrency} concurrent cases.`,
        )}
      </p>

      <div className="btn-row">
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => void handleCreate()}
          disabled={submitting || !concurrencyValid || !canSubmit}
        >
          <span>
            {submitting
              ? t("创建中…", "Creating…")
              : models.length > 1
                ? t(
                    `创建 ${models.length} 项巡检`,
                    `Create ${models.length} Monitors`,
                  )
                : t("创建巡检任务", "Create Monitor")}
          </span>
          {!submitting && <Icons.ArrowRight size={14} />}
        </button>
        {!canSubmit && (
          <span className="form-hint-inline warn">
            {!name.trim()
              ? t("请先填写巡检名称", "Enter a monitor name")
              : !hasEndpoint
                ? t(
                    "请选择已保存目标，或补全 Base URL 与 API Key",
                    "Select a target or enter Base URL & API Key",
                  )
                : t("请填写待监控的模型 ID", "Enter a model ID")}
          </span>
        )}
      </div>
    </fieldset>
  );
}
