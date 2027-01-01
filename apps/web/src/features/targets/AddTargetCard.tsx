import React, { useState } from "react";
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
  const [authScheme, setAuthScheme] = useState<AuthScheme | "" | "keep">(
    isEditing ? "keep" : "",
  );
  const [priceMultiplier, setPriceMultiplier] = useState(
    editingTarget?.pricing?.multiplier !== undefined
      ? String(editingTarget.pricing.multiplier)
      : "",
  );
  const [queryParamsText, setQueryParamsText] = useState("");
  const [replaceQuery, setReplaceQuery] = useState(false);
  const [notes, setNotes] = useState(editingTarget?.notes ?? "");
  const [saving, setSaving] = useState(false);
  const moved = isEditing && baseUrl.trim() !== editingTarget!.baseUrl;
  const needsKey = !isEditing || moved;
  const sendQuery = needsKey || replaceQuery;
  const incomplete =
    !name.trim() || !baseUrl.trim() || (needsKey && !apiKeyRef.trim());

  const handleSave = async () => {
    onError(null);
    setSaving(true);
    try {
      const queryParams: Record<string, string> = Object.create(null);
      for (const item of sendQuery ? queryParamsText.split(",") : []) {
        const pair = item.trim();
        if (!pair) continue;
        const idx = pair.indexOf("=");
        const key = pair.slice(0, idx).trim();
        if (idx < 1 || !key)
          throw new Error(
            t(
              "请按名称=值的格式输入查询参数。",
              "Use name=value for each query parameter.",
            ),
          );
        queryParams[key] = pair.slice(idx + 1).trim();
      }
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
      const options = {
        protocols,
        pricing: pricing ?? (editingTarget?.pricing ? {} : undefined),
        authOverrides:
          authScheme === "keep"
            ? undefined
            : authScheme
              ? Object.fromEntries(protocols.map((p) => [p, authScheme]))
              : {},
        queryParams: sendQuery ? queryParams : undefined,
      };
      if (editingTarget) {
        await api.updateTarget(editingTarget.id, {
          ...options,
          expectedUpdatedAt: editingTarget.updatedAt,
          baseUrl: moved ? baseUrl.trim() : undefined,
          apiKeyRef: apiKeyRef.trim() || undefined,
          defaultModel: defaultModel.trim() || null,
          notes: notes.trim() || null,
        });
      } else {
        await api.addTarget({
          ...options,
          name: name.trim(),
          baseUrl: baseUrl.trim(),
          apiKeyRef: apiKeyRef.trim(),
          defaultModel: defaultModel.trim() || undefined,
          notes: notes.trim() || undefined,
        });
      }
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
    } finally {
      setSaving(false);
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
                  "留空可保留当前密钥。更换地址时需填写新密钥，原请求头和查询参数将清空。",
                  "Leave the key blank to keep it. Changing the URL requires a new key and clears stored headers and query parameters.",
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
              !needsKey
                ? t("留空保留当前密钥", "Leave blank to keep the current key")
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
              onChange={(e) =>
                setAuthScheme(e.target.value as typeof authScheme)
              }
            >
              {isEditing && (
                <option value="keep">
                  {t("保留各协议当前配置", "Keep per-protocol settings")}
                </option>
              )}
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
          <div className="field">
            {isEditing && !moved ? (
              <label>
                <input
                  type="checkbox"
                  checked={replaceQuery}
                  onChange={(e) => setReplaceQuery(e.target.checked)}
                />
                {t(
                  "替换全部查询参数（留空清除）",
                  "Replace all query parameters (blank clears all)",
                )}
              </label>
            ) : (
              t("查询参数（k=v 逗号分隔）", "Query Params (k=v, comma-sep)")
            )}
            <input
              aria-label={t("查询参数", "Query parameters")}
              disabled={!sendQuery}
              autoComplete="off"
              type="text"
              className="mono"
              placeholder={
                editingTarget && !sendQuery
                  ? Object.keys(editingTarget.queryParams).join(", ") ||
                    t("无查询参数", "No query parameters")
                  : "api-version=2024-10-21"
              }
              value={sendQuery ? queryParamsText : ""}
              onChange={(e) => setQueryParamsText(e.target.value)}
            />
          </div>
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
          disabled={saving || incomplete}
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
        {incomplete && (
          <span className="form-hint-inline warn">
            {moved
              ? t(
                  "更换地址后请填写新密钥。",
                  "Enter a new key for the changed URL.",
                )
              : t(
                  "请补全渠道名称、地址和必填密钥。",
                  "Complete all required fields.",
                )}
          </span>
        )}
      </div>
    </section>
  );
}
