import React, { useEffect, useState } from "react";
import {
  ALL_PROTOCOLS,
  type AuthScheme,
  type ProtocolId,
  type TargetSummary,
} from "@llmcheck/spec";
import { api } from "../../api/index.ts";
import {
  formatProtocolCompact,
  formatProtocolLabel,
  useI18n,
} from "../../shared/i18n/index.tsx";
import { Icons } from "../../shared/ui/index.ts";
import { toggleItem } from "../../shared/utils/collections.ts";
import { toErrorMessage } from "../../shared/utils/errors.ts";

interface AddTargetCardProps {
  editingTarget?: TargetSummary | null;
  onSaved: (message: string) => void;
  onCancel?: () => void;
  onError: (message: string | null) => void;
}

export function AddTargetCard({
  editingTarget = null,
  onSaved,
  onCancel,
  onError,
}: AddTargetCardProps) {
  const { locale, t } = useI18n();
  const isEditing = Boolean(editingTarget);
  const [name, setName] = useState(editingTarget?.name ?? "");
  const [baseUrl, setBaseUrl] = useState(editingTarget?.baseUrl ?? "");
  const [apiKeyRef, setApiKeyRef] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [protocols, setProtocols] = useState<ProtocolId[]>(
    editingTarget?.protocols.length
      ? [...editingTarget.protocols]
      : ["openai-chat", "anthropic-messages"],
  );
  const [defaultModel, setDefaultModel] = useState(
    editingTarget?.defaultModel ?? "",
  );
  const [authScheme, setAuthScheme] = useState<AuthScheme | "">(
    editingTarget?.authOverrides
      ? (Object.values(editingTarget.authOverrides)[0] ?? "")
      : "",
  );
  const [queryParamsText, setQueryParamsText] = useState(
    editingTarget?.queryParams
      ? Object.entries(editingTarget.queryParams)
          .map(([k, v]) => `${k}=${v}`)
          .join(", ")
      : "",
  );
  const [priceMultiplier, setPriceMultiplier] = useState(
    editingTarget?.pricing?.multiplier !== undefined
      ? String(editingTarget.pricing.multiplier)
      : "",
  );
  const [notes, setNotes] = useState(editingTarget?.notes ?? "");

  useEffect(() => {
    if (!editingTarget) {
      setName("");
      setBaseUrl("");
      setApiKeyRef("");
      setProtocols(["openai-chat", "anthropic-messages"]);
      setDefaultModel("");
      setAuthScheme("");
      setQueryParamsText("");
      setPriceMultiplier("");
      setNotes("");
      return;
    }
    setName(editingTarget.name);
    setBaseUrl(editingTarget.baseUrl);
    setApiKeyRef("");
    setProtocols(
      editingTarget.protocols.length
        ? [...editingTarget.protocols]
        : ["openai-chat"],
    );
    setDefaultModel(editingTarget.defaultModel ?? "");
    setAuthScheme(
      editingTarget.authOverrides
        ? (Object.values(editingTarget.authOverrides)[0] ?? "")
        : "",
    );
    setQueryParamsText(
      editingTarget.queryParams
        ? Object.entries(editingTarget.queryParams)
            .map(([k, v]) => `${k}=${v}`)
            .join(", ")
        : "",
    );
    setPriceMultiplier(
      editingTarget.pricing?.multiplier !== undefined
        ? String(editingTarget.pricing.multiplier)
        : "",
    );
    setNotes(editingTarget.notes ?? "");
  }, [editingTarget]);

  const handleSave = async () => {
    onError(null);
    try {
      const queryParams: Record<string, string> = {};
      for (const pair of queryParamsText
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)) {
        const idx = pair.indexOf("=");
        if (idx > 0) {
          queryParams[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
        }
      }
      const authOverrides =
        authScheme !== ""
          ? Object.fromEntries(protocols.map((p) => [p, authScheme]))
          : undefined;
      let parsedMultiplier: number | undefined;
      if (priceMultiplier.trim()) {
        const num = Number(priceMultiplier.trim());
        if (!Number.isFinite(num) || num <= 0 || num > 1000) {
          onError(
            t(
              "定价倍率必须为 (0, 1000] 之间的正数。",
              "Price multiplier must be a positive number up to 1000.",
            ),
          );
          return;
        }
        parsedMultiplier = num;
      }
      const pricing =
        parsedMultiplier !== undefined
          ? {
              ...(editingTarget?.pricing?.models
                ? { models: editingTarget.pricing.models }
                : {}),
              multiplier: parsedMultiplier,
            }
          : editingTarget?.pricing?.models
            ? { models: editingTarget.pricing.models }
            : undefined;
      await api.addTarget({
        name,
        baseUrl,
        apiKeyRef,
        protocols,
        defaultModel: defaultModel.trim() || undefined,
        authOverrides,
        queryParams: Object.keys(queryParams).length ? queryParams : undefined,
        pricing,
        notes: notes.trim() || undefined,
      });
      setName("");
      setBaseUrl("");
      setApiKeyRef("");
      setDefaultModel("");
      setAuthScheme("");
      setQueryParamsText("");
      setPriceMultiplier("");
      setNotes("");
      onSaved(
        isEditing
          ? t(
              `已更新渠道「${name}」（AES-256-GCM 加密保存）。`,
              `Updated channel "${name}" with AES-256-GCM encryption.`,
            )
          : t(
              "已使用 AES-256-GCM 加密保存渠道配置。",
              "Channel saved with AES-256-GCM encryption.",
            ),
      );
    } catch (err) {
      onError(toErrorMessage(err));
    }
  };

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2 className="card-title">
            {isEditing
              ? t(
                  `编辑渠道：${editingTarget!.name}`,
                  `Edit Channel: ${editingTarget!.name}`,
                )
              : t("添加新渠道", "Add Channel")}
          </h2>
          <p className="card-desc">
            {isEditing
              ? t(
                  "修改配置并重新输入 API Key 后即可原地更新（密钥落盘时自动 AES-256-GCM 加密）。",
                  "Update settings and re-enter the API Key to save in place (encrypted with AES-256-GCM).",
                )
              : t(
                  "密钥落盘时自动 AES-256-GCM 加密；如需绑定环境变量 ",
                  "Keys are encrypted at rest with AES-256-GCM. Use CLI to bind ",
                )}
            {!isEditing && (
              <>
                <code>env:VAR_NAME</code>
                {t(" 可通过 CLI 添加。", " references.")}
              </>
            )}
          </p>
        </div>
        <div className="row gap-xs">
          <span className="pill">
            <Icons.Key size={13} />
            <span>AES-256-GCM</span>
          </span>
          {onCancel && (
            <button
              type="button"
              className="icon-btn"
              aria-label={t("关闭", "Close")}
              onClick={onCancel}
            >
              <Icons.X size={15} />
            </button>
          )}
        </div>
      </div>

      <div className="field-row">
        <label className="field">
          {t("渠道名称", "Channel Name")}
          <input
            type="text"
            className="mono"
            autoComplete="off"
            placeholder="vendor-alpha"
            value={name}
            disabled={isEditing}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label className="field">
          Base URL
          <input
            type="text"
            className="mono"
            autoComplete="off"
            placeholder="https://api.vendor.com"
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
          />
        </label>
      </div>

      <label className="field">
        <span>
          API Key{" "}
          {isEditing && (
            <span className="field-hint">
              ({t("当前密钥", "Current")}: {editingTarget!.apiKeyPreview})
            </span>
          )}
        </span>
        <div className="input-password-wrap">
          <input
            type={showKey ? "text" : "password"}
            autoComplete="new-password"
            placeholder={
              isEditing
                ? t(
                    "重新输入 API Key 以确认更新…",
                    "Re-enter API Key to update…",
                  )
                : "sk-..."
            }
            value={apiKeyRef}
            onChange={(e) => setApiKeyRef(e.target.value)}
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

      <div className="section-label">
        <span>{t("支持的协议", "Supported Protocols")}</span>
      </div>
      <div className="chip-group">
        {ALL_PROTOCOLS.map((p) => (
          <button
            key={p}
            type="button"
            title={formatProtocolLabel(p, locale)}
            className={`chip ${protocols.includes(p) ? "selected" : ""}`}
            onClick={() =>
              setProtocols((prev) => toggleItem(prev, p, { min: 1 }))
            }
          >
            {formatProtocolCompact(p, locale)}
          </button>
        ))}
      </div>

      <details className="fold">
        <summary>
          <span>
            {t(
              "高级鉴权、默认模型与备注 (Azure / Vertex)",
              "Advanced Auth, Default Model & Notes (Azure / Vertex)",
            )}
          </span>
          <span className="muted">{t("可选", "Optional")}</span>
        </summary>
        <div className="field-row">
          <label className="field">
            {t("鉴权头覆写", "Auth Header Override")}
            <select
              value={authScheme}
              onChange={(e) => setAuthScheme(e.target.value as AuthScheme | "")}
            >
              <option value="">{t("按协议默认", "Protocol Default")}</option>
              <option value="bearer">Authorization: Bearer</option>
              <option value="x-api-key">x-api-key</option>
              <option value="api-key">api-key (Azure OpenAI)</option>
              <option value="x-goog-api-key">x-goog-api-key</option>
              <option value="query-key">
                {t("?key=... 查询参数", "?key=... query param")}
              </option>
            </select>
          </label>
          <label className="field">
            {t("查询参数（k=v 逗号分隔）", "Query Params (k=v, comma-sep)")}
            <input
              type="text"
              className="mono"
              placeholder="api-version=2024-10-21"
              value={queryParamsText}
              onChange={(e) => setQueryParamsText(e.target.value)}
            />
          </label>
        </div>
        <div className="field-row mb-0">
          <label className="field">
            {t("默认模型", "Default Model")}
            <input
              type="text"
              className="mono"
              placeholder="claude-opus-4-6"
              value={defaultModel}
              onChange={(e) => setDefaultModel(e.target.value)}
            />
          </label>
          <label className="field">
            {t("定价倍率（相对官价）", "Price Multiplier")}
            <input
              type="number"
              min="0.01"
              max="1000"
              step="0.05"
              className="mono"
              placeholder="1.0"
              value={priceMultiplier}
              onChange={(e) => setPriceMultiplier(e.target.value)}
            />
          </label>
          <label className="field">
            {t("备注", "Notes")}
            <input
              type="text"
              placeholder={t("生产主力渠道", "Production relay tier")}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
            />
          </label>
        </div>
      </details>

      <div className="btn-row">
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => void handleSave()}
          disabled={!name.trim() || !baseUrl.trim() || !apiKeyRef.trim()}
        >
          <span>
            {isEditing
              ? t("保存修改", "Update Channel")
              : t("保存渠道", "Save Channel")}
          </span>
          <Icons.ArrowRight size={14} />
        </button>
        {onCancel && (
          <button
            type="button"
            className="btn btn-secondary"
            onClick={onCancel}
          >
            {t("取消", "Cancel")}
          </button>
        )}
        {(!name.trim() || !baseUrl.trim() || !apiKeyRef.trim()) && (
          <span className="form-hint-inline warn">
            {t(
              "请补全名称、Base URL 与 API Key",
              "Enter name, Base URL, and API Key",
            )}
          </span>
        )}
      </div>
    </section>
  );
}
