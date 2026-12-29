import React, { useState } from "react";
import {
  ALL_PROTOCOLS,
  type AuthScheme,
  type ProtocolId,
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
  onSaved: (message: string) => void;
  onError: (message: string | null) => void;
}

export function AddTargetCard({ onSaved, onError }: AddTargetCardProps) {
  const { locale, t } = useI18n();
  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKeyRef, setApiKeyRef] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [protocols, setProtocols] = useState<ProtocolId[]>([
    "openai-chat",
    "anthropic-messages",
  ]);
  const [defaultModel, setDefaultModel] = useState("");
  const [authScheme, setAuthScheme] = useState<AuthScheme | "">("");
  const [queryParamsText, setQueryParamsText] = useState("");
  const [notes, setNotes] = useState("");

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
      await api.addTarget({
        name,
        baseUrl,
        apiKeyRef,
        protocols,
        defaultModel: defaultModel.trim() || undefined,
        authOverrides,
        queryParams: Object.keys(queryParams).length ? queryParams : undefined,
        notes: notes.trim() || undefined,
      });
      setName("");
      setBaseUrl("");
      setApiKeyRef("");
      setDefaultModel("");
      setAuthScheme("");
      setQueryParamsText("");
      setNotes("");
      onSaved(
        t(
          "已使用 AES-256-GCM 加密保存目标配置。",
          "Target saved with AES-256-GCM encryption.",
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
            {t("新增中转目标", "Add Relay Target")}
          </h2>
          <p className="card-desc">
            {t(
              "密钥落盘时自动 AES-256-GCM 加密；如需绑定环境变量 ",
              "Keys are encrypted at rest with AES-256-GCM. Use the CLI to bind ",
            )}
            <code>env:VAR_NAME</code>
            {t(" 请通过 CLI 添加。", " references.")}
          </p>
        </div>
        <span className="pill">
          <Icons.Key size={13} />
          <span>AES-256-GCM</span>
        </span>
      </div>

      <div className="field-row">
        <label className="field">
          {t("目标名称", "Target Name")}
          <input
            type="text"
            className="mono"
            placeholder="vendor-alpha"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label className="field">
          Base URL
          <input
            type="text"
            className="mono"
            placeholder="https://api.vendor.com"
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
          />
        </label>
      </div>

      <label className="field">
        API Key
        <div className="input-password-wrap">
          <input
            type={showKey ? "text" : "password"}
            placeholder="sk-..."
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
              "高级鉴权与查询参数 (Azure / Vertex)",
              "Advanced Auth & Query Params (Azure / Vertex)",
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
              placeholder="gpt-5.4"
              value={defaultModel}
              onChange={(e) => setDefaultModel(e.target.value)}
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
          <span>{t("保存目标", "Save Target")}</span>
          <Icons.ArrowRight size={14} />
        </button>
        {(!name.trim() || !baseUrl.trim() || !apiKeyRef.trim()) && (
          <span className="form-hint-inline warn">
            {t(
              "请补全目标名称、Base URL 与 API Key",
              "Enter target name, Base URL, and API Key",
            )}
          </span>
        )}
      </div>
    </section>
  );
}
