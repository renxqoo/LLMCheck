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
import { toggleItem, toggleModelGroup } from "../utils/collections.ts";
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

const MODEL_FAMILY_IDS: Record<ModelFamilyBucket, string> = {
  Claude: "anthropic-claude",
  "GPT / OpenAI": "openai-gpt",
  Gemini: "google-gemini",
  DeepSeek: "deepseek",
  Qwen: "alibaba-qwen",
  Other: "custom",
};
export function defaultModelFamily(model: string) {
  return MODEL_FAMILY_IDS[classifyModelFamily(model)];
}

interface ModelSelection {
  selectedModels: readonly string[];
  onChange: (models: string[]) => void;
  disabled?: boolean;
}

export interface ModelDiscoveryPickerProps
  extends DiscoveryEndpointInput, ModelSelection {
  protocol: ProtocolId;
}

export function ModelDiscoveryPicker({
  targetName,
  baseUrl,
  apiKey,
  protocol,
  ...selection
}: ModelDiscoveryPickerProps) {
  const { t } = useI18n();
  const [models, setModels] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fetched, setFetched] = useState(false);
  const [expanded, setExpanded] = useState(false);

  const abortRef = useRef<AbortController | null>(null);
  const connection = useMemo(
    () => buildDiscoveryConnection({ targetName, baseUrl, apiKey }),
    [targetName, baseUrl, apiKey],
  );

  const fetchModels = useCallback(
    async (forceRefresh: boolean) => {
      if (!connection) return;
      abortRef.current?.abort();
      const ac = new AbortController();
      abortRef.current = ac;
      setLoading(true);
      setError(null);

      try {
        const res = await api.discover(connection, protocol, ac.signal);
        if (ac.signal.aborted) return;
        const unique = [
          ...new Set(res.models.map((m) => m.trim()).filter(Boolean)),
        ];
        setModels(unique);
        setFetched(true);
        if (forceRefresh) {
          setExpanded(true);
        }
      } catch (err) {
        if (ac.signal.aborted) return;
        if (!forceRefresh) {
          setModels([]);
        }
        setFetched(true);
        setError(toErrorMessage(err));
      } finally {
        if (abortRef.current === ac) {
          abortRef.current = null;
          setLoading(false);
        }
      }
    },
    [connection, protocol],
  );

  useEffect(() => {
    setModels([]);
    setFetched(false);
    setLoading(false);
    setExpanded(false);
    setError(null);
    // Direct credentials may still be in the middle of an edit.
    const timer =
      connection && "targetName" in connection
        ? window.setTimeout(() => {
            if (!abortRef.current) void fetchModels(false);
          }, 150)
        : undefined;
    return () => {
      window.clearTimeout(timer);
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [connection, fetchModels]);

  return (
    <ModelCatalog
      {...selection}
      models={models}
      expanded={expanded}
      onExpand={setExpanded}
      loading={loading}
      placeholder={
        !connection
          ? t(
              "选择已保存渠道或填写临时渠道信息。",
              "Choose a saved channel or enter connection details.",
            )
          : undefined
      }
      actions={
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={selection.disabled || !connection || loading}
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
      }
      feedback={
        <>
          {error && (
            <div className="model-discovery-error">
              <span>
                {t(
                  `未能拉取模型列表（仍可手动输入模型 ID）：${error}`,
                  `Could not fetch model list (manual input still works): ${error}`,
                )}
              </span>
            </div>
          )}

          {!error && fetched && models.length === 0 && !loading && (
            <div className="muted text-xs mt-xs">
              {t(
                "上游接口返回空模型列表，请直接手动输入模型 ID。",
                "Endpoint returned an empty model list; enter a model ID manually.",
              )}
            </div>
          )}
        </>
      }
    />
  );
}

interface ModelCatalogProps extends ModelSelection {
  models: readonly string[];
  expanded: boolean;
  onExpand: (value: boolean) => void;
  loading?: boolean;
  placeholder?: string;
  actions?: React.ReactNode;
  feedback?: React.ReactNode;
  availability?: { counts: ReadonlyMap<string, number>; channels: number };
}

export function ModelCatalog({
  models,
  selectedModels,
  onChange,
  expanded,
  onExpand,
  disabled = false,
  loading,
  placeholder,
  actions,
  feedback,
  availability,
}: ModelCatalogProps) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [familyFilter, setFamilyFilter] = useState<ModelFamilyBucket | "all">(
    "all",
  );
  const [showAll, setShowAll] = useState(false);
  useEffect(() => {
    if (!models.length) {
      setQuery("");
      setFamilyFilter("all");
    }
  }, [models.length]);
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

  const activeFamily =
    familyFilter !== "all" && familyCounts.has(familyFilter)
      ? familyFilter
      : "all";
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return models.filter((m) => {
      if (activeFamily !== "all" && classifyModelFamily(m) !== activeFamily) {
        return false;
      }
      if (!q) return true;
      return m.toLowerCase().includes(q);
    });
  }, [models, query, activeFamily]);

  const selectedSet = useMemo(() => new Set(selectedModels), [selectedModels]);

  const allSelected =
    filtered.length > 0 && filtered.every((model) => selectedSet.has(model));
  const shared = availability
    ? filtered.filter(
        (m) => availability.counts.get(m) === availability.channels,
      )
    : [];
  const toggle = (model: string) => onChange(toggleItem(selectedModels, model));

  return (
    <div className="model-discovery-box">
      <div className="model-discovery-head">
        <div className="row row-wrap gap-xs flex-1">
          <span className="model-discovery-label">
            {t("在线模型目录", "Model Catalog")}
          </span>
          {loading ? (
            <span className="pill">{t("拉取中…", "Discovering…")}</span>
          ) : models.length ? (
            <button
              type="button"
              className="model-picker-trigger"
              aria-expanded={expanded}
              onClick={() => onExpand(!expanded)}
            >
              <span>
                {expanded
                  ? t(`收起列表 (${models.length})`, `Hide (${models.length})`)
                  : t(
                      `从 ${models.length} 个模型中多选`,
                      `Select from ${models.length} models`,
                    )}
              </span>
              <Icons.ChevronDown
                size={13}
                className={expanded ? "rotate-180" : undefined}
              />
            </button>
          ) : (
            placeholder && <span className="muted text-xs">{placeholder}</span>
          )}
        </div>
        {actions}
      </div>
      {selectedModels.length > 0 && (
        <>
          <div className="row-between gap-xs mt-xs">
            <span className="text-xs muted" aria-live="polite">
              {t(
                `已选 ${selectedModels.length} 个模型`,
                `${selectedModels.length} selected`,
              )}
            </span>
            <button
              type="button"
              className="btn-link-muted"
              disabled={disabled}
              onClick={() => onChange([])}
            >
              {t("清空", "Clear")}
            </button>
          </div>
          <div className="model-selected-tags">
            {(showAll ? selectedModels : selectedModels.slice(0, 8)).map(
              (m) => (
                <span key={m} className="model-tag-chip mono">
                  <span title={m}>{m}</span>
                  <button
                    type="button"
                    className="model-tag-remove"
                    aria-label={t(`移除 ${m}`, `Remove ${m}`)}
                    disabled={disabled}
                    onClick={() => toggle(m)}
                  >
                    <Icons.X size={11} />
                  </button>
                </span>
              ),
            )}
            {selectedModels.length > 8 && (
              <button
                type="button"
                className="btn-link-muted"
                aria-expanded={showAll}
                onClick={() => setShowAll(!showAll)}
              >
                {showAll
                  ? t("收起", "Show less")
                  : t(
                      `另有 ${selectedModels.length - 8} 个`,
                      `+${selectedModels.length - 8} more`,
                    )}
              </button>
            )}
          </div>
        </>
      )}
      {feedback}
      {expanded && models.length > 0 && (
        <div className="model-discovery-drawer">
          <div className="model-discovery-controls">
            <div className="input-search-wrap flex-1">
              <input
                type="search"
                value={query}
                onKeyDown={(e) => {
                  if (e.key === "Enter") e.preventDefault();
                }}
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
            <button
              type="button"
              className="chip"
              disabled={disabled || !filtered.length}
              onClick={() =>
                onChange(toggleModelGroup(selectedModels, filtered))
              }
            >
              {allSelected
                ? t(
                    `取消全选 (${filtered.length})`,
                    `Deselect all (${filtered.length})`,
                  )
                : t(
                    `全选 (${filtered.length})`,
                    `Select all (${filtered.length})`,
                  )}
            </button>
            {availability && availability.channels > 1 && (
              <button
                type="button"
                className="chip"
                disabled={disabled || !shared.length}
                onClick={() => onChange(shared)}
              >
                {t(
                  `只选共有 (${shared.length})`,
                  `Shared only (${shared.length})`,
                )}
              </button>
            )}
          </div>

          {availableFamilies.length > 1 && (
            <div className="chip-group model-family-bar">
              <button
                type="button"
                className={`chip ${activeFamily === "all" ? "selected" : ""}`}
                onClick={() => setFamilyFilter("all")}
              >
                <span>{t("全部", "All")}</span>
                <span className="chip-count">{models.length}</span>
              </button>
              {availableFamilies.map((family) => (
                <button
                  key={family}
                  type="button"
                  className={`chip ${activeFamily === family ? "selected" : ""}`}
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
            ) : (
              filtered.map((m) => {
                const checked = selectedSet.has(m);
                return (
                  <label key={m} className="model-list-item">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={disabled}
                      onChange={() => toggle(m)}
                    />
                    <span>{m}</span>
                    {availability && (
                      <small>
                        {availability.counts.get(m)}/{availability.channels}
                      </small>
                    )}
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
