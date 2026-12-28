import React from "react";
import { useI18n } from "../i18n/index.tsx";
import { toErrorMessage } from "../utils/errors.ts";

export function InsetTile({
  label,
  value,
  sub,
  mono = false,
}: {
  label: string;
  value: React.ReactNode;
  sub?: React.ReactNode;
  mono?: boolean;
}) {
  return (
    <div className="inset-tile">
      <div className="inset-tile-label">{label}</div>
      <div className={`inset-tile-value ${mono ? "mono" : ""}`}>{value}</div>
      {sub !== undefined && <div className="inset-tile-sub">{sub}</div>}
    </div>
  );
}

export function PillSwitch({
  checked,
  onChange,
  label,
  disabled,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      className="switch"
      onClick={() => onChange(!checked)}
    >
      <span className={`switch-track ${checked ? "on" : ""}`}>
        <span className="switch-thumb" />
      </span>
      <span>{label}</span>
    </button>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  action,
}: {
  icon: React.ReactNode;
  title: string;
  description: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="empty-state">
      <div className="empty-icon-box">{icon}</div>
      <h3 className="empty-title">{title}</h3>
      <p className="empty-desc">{description}</p>
      {action && <div className="empty-action">{action}</div>}
    </div>
  );
}

export function LoadingState({
  message,
  compact = false,
}: {
  message?: string;
  compact?: boolean;
}) {
  const { t } = useI18n();
  return (
    <div
      className={`loading-state${compact ? " loading-state-compact" : ""}`}
      role="status"
      aria-live="polite"
    >
      <span className="spinner" aria-hidden="true" />
      <span>{message ?? t("正在加载…", "Loading…")}</span>
    </div>
  );
}

interface ErrorBoundaryProps {
  children: React.ReactNode;
  fallbackTitle?: string;
}

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends React.Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  override state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  override componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error("LLMCheck UI render error:", error, info.componentStack);
  }

  private handleReset = (): void => {
    this.setState({ error: null });
  };

  override render(): React.ReactNode {
    const { error } = this.state;
    if (!error) {
      return this.props.children;
    }

    return (
      <div className="error-boundary-shell">
        <section className="card error-boundary-card" role="alert">
          <h2 className="card-title">
            {this.props.fallbackTitle ?? "Something went wrong"}
          </h2>
          <p className="card-desc">
            The interface encountered an unexpected rendering error. Your
            backend state is unaffected.
          </p>
          <pre className="console-box mt-md">{toErrorMessage(error)}</pre>
          <div className="btn-row">
            <button
              type="button"
              className="btn btn-primary"
              onClick={this.handleReset}
            >
              Retry Render
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => window.location.reload()}
            >
              Reload Page
            </button>
          </div>
        </section>
      </div>
    );
  }
}
