import React, { useEffect, useRef, useState } from "react";
import type { TargetSummary } from "@llmcheck/spec";
import { useI18n } from "../i18n/index.tsx";
import { Icons } from "./Icons.tsx";

export interface TargetEndpointFieldsProps {
  targets: TargetSummary[];
  targetName: string;
  onTargetNameChange: (next: string) => void;
  baseUrl: string;
  onBaseUrlChange: (next: string) => void;
  apiKey: string;
  onApiKeyChange: (next: string) => void;
  rightSlot?: React.ReactNode;
  rowClassName?: string;
  directSlot?: React.ReactNode;
  targetLabel?: string;
  directOptionLabel?: string;
  baseUrlLabel?: string;
  apiKeyLabel?: string;
  baseUrlPlaceholder?: string;
  apiKeyPlaceholder?: string;
  autoSelectFirst?: boolean;
}

export function resolveSelectedTargetName(
  targetName: string,
  targets: readonly TargetSummary[],
): string {
  if (!targetName) return "";
  return targets.some((t) => t.name === targetName) ? targetName : "";
}

export function shouldAutoSelectFirstTarget(params: {
  autoSelectFirst: boolean;
  userChoseDirect: boolean;
  targetName: string;
  baseUrl: string;
  apiKey: string;
  targetCount: number;
}): boolean {
  return (
    params.autoSelectFirst &&
    !params.userChoseDirect &&
    !params.targetName &&
    !params.baseUrl &&
    !params.apiKey &&
    params.targetCount > 0
  );
}

export function TargetEndpointFields({
  targets,
  targetName,
  onTargetNameChange,
  baseUrl,
  onBaseUrlChange,
  apiKey,
  onApiKeyChange,
  rightSlot,
  rowClassName = "field-row",
  directSlot,
  targetLabel,
  directOptionLabel,
  baseUrlLabel,
  apiKeyLabel,
  baseUrlPlaceholder = "https://api.vendor.com",
  apiKeyPlaceholder = "sk-...",
  autoSelectFirst = true,
}: TargetEndpointFieldsProps) {
  const { t } = useI18n();
  const [showKey, setShowKey] = useState(false);
  const userChoseDirectRef = useRef(false);

  const effectiveTargetName = resolveSelectedTargetName(targetName, targets);

  useEffect(() => {
    if (effectiveTargetName) {
      userChoseDirectRef.current = false;
      return;
    }
    if (targetName && !effectiveTargetName) {
      userChoseDirectRef.current = true;
      onTargetNameChange("");
      return;
    }
    if (
      shouldAutoSelectFirstTarget({
        autoSelectFirst,
        userChoseDirect: userChoseDirectRef.current,
        targetName,
        baseUrl,
        apiKey,
        targetCount: targets.length,
      })
    ) {
      onTargetNameChange(targets[0]!.name);
    }
  }, [
    autoSelectFirst,
    targets,
    targetName,
    effectiveTargetName,
    baseUrl,
    apiKey,
    onTargetNameChange,
  ]);

  const targetSelect = (
    <label className="field">
      {targetLabel ?? t("已保存目标", "Saved Target")}
      <select
        value={effectiveTargetName}
        onChange={(e) => {
          const next = e.target.value;
          userChoseDirectRef.current = next === "";
          onTargetNameChange(next);
          setShowKey(false);
          if (next) {
            onApiKeyChange("");
          }
        }}
      >
        <option value="">
          {directOptionLabel ?? t("直接填写 Base URL", "Direct Base URL")}
        </option>
        {targets.map((target) => (
          <option key={target.id} value={target.name}>
            {target.name} ({target.baseUrl})
          </option>
        ))}
      </select>
    </label>
  );

  return (
    <>
      {rightSlot ? (
        <div className={rowClassName}>
          {targetSelect}
          {rightSlot}
        </div>
      ) : (
        <div className="mb-md">{targetSelect}</div>
      )}

      {!effectiveTargetName && (
        <div className={directSlot ? "field-row-3 mt-md" : "field-row"}>
          {directSlot}
          <label className="field">
            {baseUrlLabel ?? t("中转站 Base URL", "Relay Base URL")}
            <input
              type="text"
              className="mono"
              autoComplete="off"
              spellCheck={false}
              placeholder={baseUrlPlaceholder}
              value={baseUrl}
              onChange={(e) => onBaseUrlChange(e.target.value)}
            />
          </label>
          <label className="field">
            {apiKeyLabel ?? t("API Key（抓包自动脱敏）", "API Key (redacted)")}
            <div className="input-password-wrap">
              <input
                type={showKey ? "text" : "password"}
                className="mono"
                autoComplete="new-password"
                spellCheck={false}
                placeholder={apiKeyPlaceholder}
                value={apiKey}
                onChange={(e) => onApiKeyChange(e.target.value)}
              />
              <button
                type="button"
                className="input-password-toggle"
                aria-label={
                  showKey
                    ? t("隐藏 API Key", "Hide API Key")
                    : t("显示 API Key", "Show API Key")
                }
                aria-pressed={showKey}
                onClick={() => setShowKey((prev) => !prev)}
              >
                {showKey ? <Icons.EyeOff size={14} /> : <Icons.Eye size={14} />}
              </button>
            </div>
          </label>
        </div>
      )}
    </>
  );
}
