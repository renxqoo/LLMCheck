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

const CHUNK_LOAD_ERROR_RE =
  /Failed to fetch dynamically imported module|Importing a module script failed|Loading chunk|ChunkLoadError/i;

function isZhErrorLocale(): boolean {
  try {
    if (
      typeof document !== "undefined" &&
      document.documentElement.lang.toLowerCase().startsWith("zh")
    ) {
      return true;
    }
    if (typeof localStorage !== "undefined") {
      const saved = localStorage.getItem("llmcheck_locale");
      if (saved === "zh") return true;
      if (saved === "en") return false;
    }
    if (
      typeof navigator !== "undefined" &&
      navigator.language.toLowerCase().startsWith("zh")
    ) {
      return true;
    }
  } catch {
    // ignore environment access errors
  }
  return false;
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

    const zh = isZhErrorLocale();
    const message = toErrorMessage(error);
    const isChunkError = CHUNK_LOAD_ERROR_RE.test(message);

    return (
      <div className="error-boundary-shell">
        <section className="card error-boundary-card" role="alert">
          <h2 className="card-title">
            {this.props.fallbackTitle ??
              (isChunkError
                ? zh
                  ? "前端资源已更新，请刷新页面"
                  : "App assets updated — please reload"
                : zh
                  ? "界面渲染出现异常"
                  : "Something went wrong")}
          </h2>
          <p className="card-desc">
            {isChunkError
              ? zh
                ? "当前页面引用的旧版分包已失效（服务端已重新构建）。刷新页面即可加载最新版本，后端数据不受影响。"
                : "This tab referenced a stale JS chunk from an earlier build. Reload the page to fetch the latest bundle; your backend state is unaffected."
              : zh
                ? "当前界面遇到意外渲染错误，后端运行数据不受影响。"
                : "The interface encountered an unexpected rendering error. Your backend state is unaffected."}
          </p>
          <pre className="console-box mt-md">{message}</pre>
          <div className="btn-row">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => window.location.reload()}
            >
              {zh ? "刷新页面" : "Reload Page"}
            </button>
            {!isChunkError && (
              <button
                type="button"
                className="btn btn-secondary"
                onClick={this.handleReset}
              >
                {zh ? "重试渲染" : "Retry Render"}
              </button>
            )}
          </div>
        </section>
      </div>
    );
  }
}
