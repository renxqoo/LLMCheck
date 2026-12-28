import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ChannelConnection, ProtocolId } from "@llmcheck/spec";
import { api } from "../../api/index.ts";
import { useI18n } from "../i18n/index.tsx";
import { toErrorMessage } from "../utils/errors.ts";
import { Icons } from "./Icons.tsx";

export interface DiscoveryEndpointInput {
  targetName?: string;
  baseUrl?: string;
  apiKey?: string;
}

export function buildDiscoveryConnection(
  input: DiscoveryEndpointInput,
): ChannelConnection | null {
  const target = input.targetName?.trim();
  if (target) {
    return { targetName: target };
  }
  const url = input.baseUrl?.trim();
  const key = input.apiKey?.trim();
  if (url && key) {
    return { baseUrl: url, apiKey: key };
  }
  return null;
}

export function isAutoDiscoverableUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!/^https?:\/\/[^/\s]+/i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function parseCsvModels(modelsText: string): string[] {
  return [
    ...new Set(
      modelsText
        .split(/[,，\n]+/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
}

export function toggleCsvModel(modelsText: string, modelId: string): string {
  const current = parseCsvModels(modelsText);
  const exists = current.includes(modelId);
  const next = exists
    ? current.filter((m) => m !== modelId)
    : [...current, modelId];
  return next.join(", ");
}

export function buildDiscoveryEndpointKey(
  connection: ChannelConnection,
): string {
  if ("targetName" in connection) {
    return `target:${connection.targetName}`;
  }
  return `direct:${connection.baseUrl}|${connection.apiKey.length}:${connection.apiKey.slice(0, 4)}:${connection.apiKey.slice(-4)}`;
}

// Lightweight session cache keyed strictly by endpoint (protocol-agnostic) so
// switching protocols or tabs never triggers redundant catalog fetches.
const discoveryCache = new Map<string, string[]>();

export function clearModelDiscoveryCache(): void {
  discoveryCache.clear();
}

export interface ModelDiscoveryPickerProps {
  targetName?: string;
  baseUrl?: string;
  apiKey?: string;
  protocol: ProtocolId;
  mode: "single" | "multi";
  selectedModels: readonly string[];
  onSelectSingle?: (modelId: string) => void;
  onToggleMulti?: (modelId: string) => void;
  onSelectMany?: (models: string[]) => void;
  onClearSelection?: () => void;
  autoDiscover?: boolean;
  compact?: boolean;
}

export function ModelDiscoveryPicker({
  targetName,
  baseUrl,
  apiKey,
  protocol,
  mode,
  selectedModels,
  onSelectSingle,
  onToggleMulti,
  onSelectMany,
  onClearSelection,
  autoDiscover = true,
  compact = false,
}: ModelDiscoveryPickerProps) {
  const { t } = useI18n();
  const [models, setModels] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fetchedKey, setFetchedKey] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(true);

  const abortRef = useRef<AbortController | null>(null);
  const lastAttemptedKeyRef = useRef<string | null>(null);
  const protocolRef = useRef<ProtocolId>(protocol);
  protocolRef.current = protocol;

  const connection = useMemo(
    () => buildDiscoveryConnection({ targetName, baseUrl, apiKey }),
    [targetName, baseUrl, apiKey],
  );

  const endpointKey = useMemo(
    () => (connection ? buildDiscoveryEndpointKey(connection) : null),
    [connection],
  );

  const canAutoDiscover = useMemo(() => {
    if (!autoDiscover || !connection) return false;
    if ("targetName" in connection) return true;
    return (
      isAutoDiscoverableUrl(connection.baseUrl) &&
      connection.apiKey.trim().length >= 6
    );
  }, [autoDiscover, connection]);

  const fetchModels = useCallback(
    async (forceRefresh: boolean) => {
      if (!connection || !endpointKey) return;
      lastAttemptedKeyRef.current = endpointKey;
      if (!forceRefresh) {
        const cached = discoveryCache.get(endpointKey);
        if (cached) {
          setModels(cached);
          setFetchedKey(endpointKey);
          setError(null);
          return;
        }
      }

      abortRef.current?.abort();
      const ac = new AbortController();
      abortRef.current = ac;
      setLoading(true);
      setError(null);

      try {
        const res = await api.discover(
          connection,
          protocolRef.current,
          ac.signal,
        );
        if (ac.signal.aborted) return;
        const unique = [...new Set(res.models.filter(Boolean))];
        discoveryCache.set(endpointKey, unique);
        setModels(unique);
        setFetchedKey(endpointKey);
        setExpanded(true);
      } catch (err) {
        if (ac.signal.aborted) return;
        if (!forceRefresh) {
          setModels([]);
        }
        setFetchedKey(endpointKey);
        setError(toErrorMessage(err));
      } finally {
        if (abortRef.current === ac) {
          abortRef.current = null;
          setLoading(false);
        }
      }
    },
    [connection, endpointKey],
  );

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  // Auto-discover strictly once per unique endpoint; protocol switches and other UI toggles never re-trigger.
  useEffect(() => {
    if (!endpointKey) {
      abortRef.current?.abort();
      lastAttemptedKeyRef.current = null;
      setModels([]);
      setFetchedKey(null);
      setError(null);
      setLoading(false);
      return;
    }

    const cached = discoveryCache.get(endpointKey);
    if (cached) {
      lastAttemptedKeyRef.current = endpointKey;
      setModels(cached);
      setFetchedKey(endpointKey);
      setError(null);
      return;
    }

    if (lastAttemptedKeyRef.current === endpointKey) {
      return;
    }

    if (!canAutoDiscover) {
      setModels([]);
      setFetchedKey(null);
      setError(null);
      return;
    }

    const delayMs = targetName?.trim() ? 150 : 650;
    const timer = window.setTimeout(() => {
      void fetchModels(false);
    }, delayMs);

    return () => {
      window.clearTimeout(timer);
    };
  }, [canAutoDiscover, endpointKey, fetchModels, targetName]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return models;
    return models.filter((m) => m.toLowerCase().includes(q));
  }, [models, query]);

  const selectedSet = useMemo(() => new Set(selectedModels), [selectedModels]);

  return (
    <div className={`model-discovery-box${compact ? " compact" : ""}`}>
      <div className="model-discovery-head">
        <div className="row row-wrap gap-xs">
          <span className="model-discovery-label">
            {t("模型列表", "Model Catalog")}
          </span>
          {loading ? (
            <span className="pill">{t("自动获取中…", "Discovering…")}</span>
          ) : endpointKey && fetchedKey === endpointKey && models.length > 0 ? (
            <span className="pill mono">
              {t(`已获取 ${models.length} 个`, `${models.length} found`)}
            </span>
          ) : !connection ? (
            <span className="muted text-xs">
              {t(
                "选择已保存目标或填写 Base URL 与 API Key 后自动拉取",
                "Select a saved target or enter Base URL & API Key to auto-discover",
              )}
            </span>
          ) : null}
        </div>
        <div className="row gap-xs">
          {models.length > 0 && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setExpanded((prev) => !prev)}
            >
              {expanded ? t("收起", "Hide") : t("展开选择", "Show")}
            </button>
          )}
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={!connection || loading}
            onClick={() => void fetchModels(true)}
          >
            <Icons.Refresh size={12} />
            <span>
              {loading
                ? t("获取中…", "Fetching…")
                : models.length > 0
                  ? t("刷新列表", "Refresh")
                  : t("获取模型列表", "Discover Models")}
            </span>
          </button>
        </div>
      </div>

      {error && (
        <div className="model-discovery-error">
          <span>
            {t(
              `未能自动拉取模型列表（仍可手动输入模型 ID）：${error}`,
              `Could not fetch model list (manual input still works): ${error}`,
            )}
          </span>
        </div>
      )}

      {!error &&
        endpointKey &&
        fetchedKey === endpointKey &&
        models.length === 0 &&
        !loading && (
          <div className="muted text-xs mt-xs">
            {t(
              "上游接口返回空模型列表，请手动填写模型 ID 或切换协议后重试。",
              "Endpoint returned an empty model catalog; type a model ID manually or try another protocol.",
            )}
          </div>
        )}

      {expanded && models.length > 0 && (
        <div className="mt-sm">
          <div className="model-discovery-controls">
            <div className="input-search-wrap flex-1">
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t(
                  `搜索 ${models.length} 个可用模型…`,
                  `Filter ${models.length} available models…`,
                )}
                aria-label={t("筛选已拉取模型", "Filter discovered models")}
              />
              <span className="input-search-icon">
                <Icons.Search size={14} />
              </span>
            </div>
            {mode === "multi" && onSelectMany && (
              <button
                type="button"
                className="chip"
                disabled={filtered.length === 0}
                onClick={() => onSelectMany(filtered.slice(0, 20))}
              >
                {t(
                  `全选当前 (${Math.min(filtered.length, 20)})`,
                  `Select All (${Math.min(filtered.length, 20)})`,
                )}
              </button>
            )}
            {mode === "multi" &&
              onClearSelection &&
              selectedModels.length > 0 && (
                <button
                  type="button"
                  className="chip"
                  onClick={onClearSelection}
                >
                  {t("清空", "Clear")}
                </button>
              )}
          </div>

          <div className="model-list model-discovery-list">
            {filtered.length === 0 ? (
              <div className="muted text-xs p-sm text-center">
                {t(
                  `未找到匹配「${query.trim()}」的模型`,
                  `No models matching "${query.trim()}"`,
                )}
              </div>
            ) : mode === "single" ? (
              filtered.map((m) => {
                const active = selectedSet.has(m);
                return (
                  <button
                    key={m}
                    type="button"
                    className={`model-list-item model-list-btn${active ? " active" : ""}`}
                    aria-pressed={active}
                    onClick={() => onSelectSingle?.(m)}
                  >
                    <span>{m}</span>
                    {active && (
                      <small className="model-picked-tag">
                        {t("已选", "Selected")}
                      </small>
                    )}
                  </button>
                );
              })
            ) : (
              filtered.map((m) => {
                const checked = selectedSet.has(m);
                return (
                  <label key={m} className="model-list-item">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => onToggleMulti?.(m)}
                    />
                    <span>{m}</span>
                  </label>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
}
