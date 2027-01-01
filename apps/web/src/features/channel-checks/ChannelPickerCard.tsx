import React, { useMemo, useState } from "react";
import {
  ALL_PROTOCOLS,
  type ProtocolId,
  type TargetSummary,
} from "@llmcheck/spec";
import { formatProtocolLabel, useI18n } from "../../shared/i18n/index.tsx";
import { Icons, InsetTile, ModelCatalog } from "../../shared/ui/index.ts";
import { MAX_CHECK_CHANNELS, MAX_CHECK_MODELS } from "./validation.ts";

interface ChannelPickerCardProps {
  targets: TargetSummary[];
  saved: string[];
  temporary: boolean;
  url: string;
  apiKey: string;
  catalogProtocol: ProtocolId;
  catalogs: string[][];
  models: string[];
  manual: string;
  connectionCount: number;
  ready: boolean;
  discovering?: boolean;
  onToggleSaved: (target: TargetSummary) => void;
  onToggleTemporary: () => void;
  onUrlChange: (value: string) => void;
  onApiKeyChange: (value: string) => void;
  onCatalogProtocolChange: (protocol: ProtocolId) => void;
  onDiscover: () => void;
  onModelsChange: (models: string[]) => void;
  onManualChange: (value: string) => void;
}

export function ChannelPickerCard({
  targets,
  saved,
  temporary,
  url,
  apiKey,
  catalogProtocol,
  catalogs,
  models,
  manual,
  connectionCount,
  ready,
  discovering = false,
  onToggleSaved,
  onToggleTemporary,
  onUrlChange,
  onApiKeyChange,
  onCatalogProtocolChange,
  onDiscover,
  onModelsChange,
  onManualChange,
}: ChannelPickerCardProps) {
  const { locale, t } = useI18n();
  const [showKey, setShowKey] = useState(false);
  const [catalogExpanded, setCatalogExpanded] = useState(false);
  const effectiveReadyChannels =
    saved.length +
    (temporary && url.trim().length > 0 && apiKey.trim().length > 0 ? 1 : 0);

  const catalogCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const list of catalogs) {
      for (const model of new Set(list)) {
        counts.set(model, (counts.get(model) ?? 0) + 1);
      }
    }
    return counts;
  }, [catalogs]);

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2 className="card-title">{t("渠道与模型", "Channels & Models")}</h2>
          <p className="card-desc">
            {t(
              "勾选已保存目标或添加临时渠道，拉取并筛选共有模型。",
              "Pick saved targets or add a temporary channel, then discover and filter shared models.",
            )}
          </p>
        </div>
        <span className="pill">
          {t(
            `${effectiveReadyChannels} 渠道就绪 · ${models.length} 模型`,
            `${effectiveReadyChannels} ready · ${models.length} models`,
          )}
        </span>
      </div>

      <div className="channel-select-grid">
        {targets.map((target) => {
          const isSelected = saved.includes(target.name);
          return (
            <button
              type="button"
              key={target.id}
              className={`channel-select-card ${isSelected ? "selected" : ""}`}
              aria-pressed={isSelected}
              title={target.baseUrl}
              onClick={() => onToggleSaved(target)}
            >
              <span className="channel-check-box" aria-hidden="true">
                {isSelected && <Icons.Check size={11} />}
              </span>
              <div className="min-w-0 flex-1">
                <div className="fw-semibold text-sm mono truncate">
                  {target.name}
                </div>
                <div className="text-xs muted truncate">{target.baseUrl}</div>
              </div>
            </button>
          );
        })}
        <button
          type="button"
          className={`channel-select-card ${temporary ? "selected" : ""}`}
          aria-pressed={temporary}
          onClick={onToggleTemporary}
        >
          <span className="channel-check-box" aria-hidden="true">
            {temporary && <Icons.Check size={11} />}
          </span>
          <div className="min-w-0 flex-1">
            <div className="fw-semibold text-sm">
              {t("临时渠道", "Temporary Channel")}
            </div>
            <div className="text-xs muted">
              {t("仅本次临时填 Key", "Ad-hoc URL & Key")}
            </div>
          </div>
        </button>
      </div>

      {temporary && (
        <div className="field-row">
          <label className="field">
            Base URL
            <input
              type="text"
              className="mono"
              autoComplete="off"
              value={url}
              placeholder="https://api.vendor.com"
              onChange={(e) => onUrlChange(e.target.value)}
            />
          </label>
          <label className="field">
            {t("API Key（仅本次使用）", "API Key (this batch only)")}
            <div className="input-password-wrap">
              <input
                type={showKey ? "text" : "password"}
                autoComplete="off"
                placeholder="sk-..."
                value={apiKey}
                onChange={(e) => onApiKeyChange(e.target.value)}
              />
              <button
                type="button"
                className="input-password-toggle"
                aria-label={
                  showKey
                    ? t("隐藏 API Key", "Hide API key")
                    : t("显示 API Key", "Show API key")
                }
                onClick={() => setShowKey((v) => !v)}
              >
                {showKey ? <Icons.EyeOff size={14} /> : <Icons.Eye size={14} />}
              </button>
            </div>
          </label>
        </div>
      )}

      <div className="field-row items-end">
        <label className="field">
          {t("模型列表协议", "Model Discovery Protocol")}
          <select
            aria-label={t("模型列表协议", "Model Discovery Protocol")}
            value={catalogProtocol}
            onChange={(e) =>
              onCatalogProtocolChange(e.target.value as ProtocolId)
            }
          >
            {ALL_PROTOCOLS.map((p) => (
              <option key={p} value={p}>
                {formatProtocolLabel(p, locale)}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="btn btn-secondary"
          disabled={!ready || discovering}
          onClick={onDiscover}
        >
          <Icons.Refresh size={13} />
          <span>
            {discovering
              ? t("获取中…", "Fetching…")
              : catalogCounts.size > 0
                ? t("刷新模型列表", "Refresh Models")
                : t("获取模型列表", "Discover Models")}
          </span>
        </button>
      </div>

      {(catalogCounts.size > 0 || models.length > 0) && (
        <ModelCatalog
          models={[...catalogCounts.keys()]}
          expanded={catalogExpanded}
          onExpand={setCatalogExpanded}
          selectedModels={models}
          onChange={onModelsChange}
          availability={{ counts: catalogCounts, channels: connectionCount }}
        />
      )}

      <label className="field mt-md">
        {t(
          `手动补充模型 ID（最多 ${MAX_CHECK_MODELS} 个）`,
          `Manual Model IDs (up to ${MAX_CHECK_MODELS})`,
        )}
        <input
          type="text"
          className="mono"
          value={manual}
          placeholder={t(
            "多个模型用逗号或空格分隔",
            "Comma or space separated",
          )}
          onChange={(e) => onManualChange(e.target.value)}
        />
      </label>

      <div className="inset-grid" style={{ marginTop: "auto", paddingTop: 16 }}>
        <InsetTile
          label={t("已就绪渠道", "Ready Channels")}
          value={effectiveReadyChannels}
          sub={
            temporary && (!url.trim() || !apiKey.trim())
              ? t(
                  "临时渠道待填 Base URL 与 Key",
                  "Enter temporary URL & API Key",
                )
              : t(
                  `最多 ${MAX_CHECK_CHANNELS} 个渠道`,
                  `Max ${MAX_CHECK_CHANNELS} channels`,
                )
          }
        />
        <InsetTile
          label={t("已选模型", "Models")}
          value={models.length}
          sub={t("每渠道全量运行", "Run on every channel")}
        />
      </div>
    </section>
  );
}
