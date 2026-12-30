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

export type ModelFamilyBucket =
  "Claude" | "GPT / OpenAI" | "Gemini" | "DeepSeek" | "Qwen" | "Other";

export function classifyModelFamily(modelId: string): ModelFamilyBucket {
  const lower = modelId.toLowerCase();
  if (lower.includes("claude") || lower.includes("anthropic")) return "Claude";
  if (
    lower.includes("gpt") ||
    lower.startsWith("o1") ||
    lower.startsWith("o3") ||
    lower.startsWith("o4") ||
    lower.includes("codex")
  ) {
    return "GPT / OpenAI";
  }
  if (lower.includes("gemini") || lower.includes("gemma")) return "Gemini";
  if (lower.includes("deepseek")) return "DeepSeek";
  if (lower.includes("qwen") || lower.includes("qwq")) return "Qwen";
  return "Other";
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
  defaultExpanded?: boolean;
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
  defaultExpanded = false,
}: ModelDiscoveryPickerProps) {
  const { t } = useI18n();
  const [models, setModels] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [familyFilter, setFamilyFilter] = useState<ModelFamilyBucket | "all">(
    "all",
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fetchedKey, setFetchedKey] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(defaultExpanded);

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
        if (forceRefresh) {
          setExpanded(true);
        }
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

  const familyCounts = useMemo(() => {
    const counts = new Map<ModelFamilyBucket, number>();
    for (const m of models) {
      const f = classifyModelFamily(m);
      counts.set(f, (counts.get(f) ?? 0) + 1);
    }
    return counts;
  }, [models]);

  const availableFamilies = useMemo(() => {
    const order: ModelFamilyBucket[] = [
      "Claude",
      "GPT / OpenAI",
      "Gemini",
      "DeepSeek",
      "Qwen",
      "Other",
    ];
    return order.filter((f) => (familyCounts.get(f) ?? 0) > 0);
  }, [familyCounts]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return models.filter((m) => {
      if (familyFilter !== "all" && classifyModelFamily(m) !== familyFilter) {
        return false;
      }
      if (!q) return true;
      return m.toLowerCase().includes(q);
    });
  }, [models, query, familyFilter]);

  const selectedSet = useMemo(() => new Set(selectedModels), [selectedModels]);

  return (
    <div className={`model-discovery-box${compact ? " compact" : ""}`}>
      <div className="model-discovery-head">
        <div className="row row-wrap gap-xs flex-1">
          <span className="model-discovery-label">
            {t("在线模型目录", "Model Catalog")}
          </span>
          {loading ? (
            <span className="pill">{t("拉取中…", "Discovering…")}</span>
          ) : endpointKey && fetchedKey === endpointKey && models.length > 0 ? (
            <button
              type="button"
              className="model-picker-trigger"
              aria-expanded={expanded}
              onClick={() => setExpanded((prev) => !prev)}
            >
              <span>
                {expanded
                  ? t(`收起列表 (${models.length})`, `Hide (${models.length})`)
                  : t(
                      `从 ${models.length} 个可用模型中挑选`,
                      `Browse ${models.length} models`,
                    )}
              </span>
              <Icons.ChevronDown
                size={13}
                className={expanded ? "rotate-180" : undefined}
              />
            </button>
          ) : !connection ? (
            <span className="muted text-xs">
              {t(
                "选择目标或填入 Key 后自动拉取",
                "Auto-discovers once target or credentials are set",
              )}
            </span>
          ) : null}
        </div>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={!connection || loading}
          title={t("刷新可用模型列表", "Refresh available models")}
          onClick={() => void fetchModels(true)}
        >
          <Icons.Refresh size={12} />
          <span>
            {loading
              ? t("获取中…", "Fetching…")
              : models.length > 0
                ? t("刷新", "Refresh")
                : t("拉取模型", "Discover")}
          </span>
        </button>
      </div>

      {mode === "multi" && selectedModels.length > 0 && (
        <div className="model-selected-tags">
          {selectedModels.slice(0, 8).map((m) => (
            <span key={m} className="model-tag-chip mono">
              <span>{m}</span>
              {onToggleMulti && (
                <button
                  type="button"
                  className="model-tag-remove"
                  aria-label={t(`移除 ${m}`, `Remove ${m}`)}
                  onClick={() => onToggleMulti(m)}
                >
                  <Icons.X size={11} />
                </button>
              )}
            </span>
          ))}
          {selectedModels.length > 8 && (
            <span className="pill text-xs">
              +{selectedModels.length - 8} {t("个", "more")}
            </span>
          )}
          {onClearSelection && selectedModels.length > 1 && (
            <button
              type="button"
              className="btn-link-muted"
              onClick={onClearSelection}
            >
              {t("清空", "Clear")}
            </button>
          )}
        </div>
      )}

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
              "上游接口返回空模型列表，请直接手动输入模型 ID。",
              "Endpoint returned an empty model list; enter a model ID manually.",
            )}
          </div>
        )}

      {expanded && models.length > 0 && (
        <div className="model-discovery-drawer">
          <div className="model-discovery-controls">
            <div className="input-search-wrap flex-1">
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t(
                  `搜索 ${models.length} 个可用模型…`,
                  `Search ${models.length} available models…`,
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
                  `全选 (${Math.min(filtered.length, 20)})`,
                  `All (${Math.min(filtered.length, 20)})`,
                )}
              </button>
            )}
          </div>

          {availableFamilies.length > 1 && (
            <div className="chip-group model-family-bar">
              <button
                type="button"
                className={`chip ${familyFilter === "all" ? "selected" : ""}`}
                onClick={() => setFamilyFilter("all")}
              >
                <span>{t("全部", "All")}</span>
                <span className="chip-count">{models.length}</span>
              </button>
              {availableFamilies.map((family) => (
                <button
                  key={family}
                  type="button"
                  className={`chip ${familyFilter === family ? "selected" : ""}`}
                  onClick={() => setFamilyFilter(family)}
                >
                  <span>
                    {family === "Other" ? t("其他", "Other") : family}
                  </span>
                  <span className="chip-count">{familyCounts.get(family)}</span>
                </button>
              ))}
            </div>
          )}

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
                    onClick={() => {
                      onSelectSingle?.(m);
                      setExpanded(false);
                    }}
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
