import React from "react";
import { useI18n } from "../i18n/index.tsx";
import { Icons } from "./Icons.tsx";

export type AlertVariant = "err" | "warn" | "ok" | "info";

export interface AlertBannerProps {
  variant?: AlertVariant;
  children: React.ReactNode;
  action?: React.ReactNode;
  onDismiss?: () => void;
  dismissLabel?: string;
  className?: string;
}

export function AlertBanner({
  variant = "err",
  children,
  action,
  onDismiss,
  dismissLabel,
  className,
}: AlertBannerProps) {
  const { t } = useI18n();
  const role = variant === "err" ? "alert" : "status";
  const label = dismissLabel ?? t("关闭提示", "Dismiss notice");

  return (
    <div
      className={`alert-banner alert-${variant}${className ? ` ${className}` : ""}`}
      role={role}
    >
      <div className="alert-banner-body">{children}</div>
      {(action || onDismiss) && (
        <div className="row gap-xs shrink-0">
          {action}
          {onDismiss && (
            <button
              type="button"
              className="icon-btn"
              aria-label={label}
              onClick={onDismiss}
            >
              <Icons.X size={14} />
            </button>
          )}
        </div>
      )}
    </div>
  );
}
