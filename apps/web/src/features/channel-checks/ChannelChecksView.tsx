import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  forEachConcurrent,
  type ChannelCheckInput,
  type ChannelConnection,
  type CursorDriver,
  type ProtocolId,
  type TargetSummary,
  type TestSetSummary,
} from "@llmcheck/spec";
import { api, type DriverStatusItem } from "../../api/index.ts";
import {
  formatDateTime,
  formatStatus,
  useI18n,
} from "../../shared/i18n/index.tsx";
import { AlertBanner, Icons } from "../../shared/ui/index.ts";
import { useConcurrency } from "../../shared/ui/ConcurrencyField.tsx";
import { toggleItem } from "../../shared/utils/collections.ts";
import { downloadTextFile } from "../../shared/utils/download.ts";
import { toErrorMessage } from "../../shared/utils/errors.ts";
import { isRunConflict } from "../../shared/utils/runConnection.ts";
import { ChannelPickerCard } from "./ChannelPickerCard.tsx";
import { ChannelResults } from "./ChannelResults.tsx";
import { CheckTaskConfigCard } from "./CheckTaskConfigCard.tsx";
import { useChannelCheckPolling } from "./useChannelCheckPolling.ts";
import {
  AGENT_LIST,
  buildChannelConnections,
  parseManualModels,
  validateChannelCheck,
} from "./validation.ts";

export async function discoverChannelModels(
  connections: readonly ChannelConnection[],
  protocol: ProtocolId,
  concurrency: number,
  signal: AbortSignal,
) {
  const lists: PromiseSettledResult<{ models: string[] }>[] = [];
  await forEachConcurrent(
    [...connections.entries()],
    concurrency,
    async ([index, connection]) => {
      try {
        const value = await api.discover(connection, protocol, signal);
        lists[index] = { status: "fulfilled", value };
      } catch (reason) {
        lists[index] = { status: "rejected", reason };
      }
    },
    signal,
  );
  return lists;
}

export interface ChannelChecksViewProps {
  targets: TargetSummary[];
  testSets?: TestSetSummary[];
  drivers: DriverStatusItem[];
  onRefreshConfiguration: () => Promise<void>;
  onOpen: (id: string) => void;
  onMonitor: () => void;
}

export function ChannelChecksView({
  targets,
  testSets = [],
  drivers,
  onRefreshConfiguration,
  onOpen,
  onMonitor,
}: ChannelChecksViewProps) {
  const { locale, t } = useI18n();
  const [saved, setSaved] = useState<TargetSummary[]>([]);
  const [temporary, setTemporary] = useState(!targets.length);
  const userTouchedChannelsRef = useRef(false);
  const [url, setUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [catalogProtocol, setCatalogProtocol] =
    useState<ProtocolId>("openai-chat");
  const [catalogs, setCatalogs] = useState<string[][]>([]);
  const [manual, setManual] = useState("");
  const [models, setModels] = useState<string[]>([]);
  const [level, setLevel] = useState<ChannelCheckInput["level"]>("quick");
  const [testSet, setTestSet] = useState<TestSetSummary | null>(null);
  const [protocols, setProtocols] = useState<ProtocolId[]>(["openai-chat"]);
  const [agents, setAgents] = useState<CursorDriver[]>([]);
  const [tasks, setTasks] = useState<ChannelCheckInput["tasks"]>([
    "cursor-chain",
  ]);
  const [steps, setSteps] = useState(30);
  const [rounds, setRounds] = useState(1);
  const [maxUsd, setMaxUsd] = useState(1);
  const [includePromptCache, setIncludePromptCache] = useState(false);
  const [busy, setBusy] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [error, setError] = useState("");
  const discoverAbortRef = useRef<AbortController | null>(null);
  const [estimateState, setEstimateState] = useState<{
    signature: string;
    text: string;
  } | null>(null);

  // Auto-select first saved target once targets load asynchronously so users don't hit an empty disabled CTA
  useEffect(() => {
    if (
      !userTouchedChannelsRef.current &&
      !url.trim() &&
      !apiKey.trim() &&
      targets.length > 0
    ) {
      if (temporary) {
        setTemporary(false);
      }
      if (saved.length === 0 && targets[0]) {
        setSaved([targets[0]]);
      }
    }
  }, [targets, url, apiKey, temporary, saved.length]);

  const { report, recent, setReport, setRecent, active } =
    useChannelCheckPolling(setError);
  const {
    concurrency,
    field,
    valid: concurrencyValid,
  } = useConcurrency({
    scope: "operations",
    disabled: busy || active,
  });
  useEffect(() => {
    if (
      report &&
      !active &&
      report.samples.some((s) => s.reasonCode === "RUN_CONFLICT")
    )
      void onRefreshConfiguration();
  }, [report, active, onRefreshConfiguration]);

  const levelLabels: Readonly<Record<ChannelCheckInput["level"], string>> = {
    quick: t("快速连通", "Quick Connectivity"),
    standard: t("标准工具调用", "Standard Tools"),
    thorough: t("完整兼容", "Full Compatibility"),
    agent: t("仅多步骤任务", "Agent Multi-Step Only"),
  };

  const validation = useMemo(
    () =>
      validateChannelCheck({
        saved,
        targets,
        testSets,
        temporary,
        url,
        key: apiKey,
        models,
        manual,
        level,
        protocols,
        agents,
        tasks,
        steps,
        rounds,
        concurrency,
        maxUsd,
        includePromptCache,
        testSet,
      }),
    [
      saved,
      targets,
      testSets,
      temporary,
      url,
      apiKey,
      models,
      manual,
      level,
      protocols,
      agents,
      tasks,
      steps,
      rounds,
      concurrency,
      maxUsd,
      includePromptCache,
      testSet,
    ],
  );
  const { staleChannels, staleTestSet } = validation;
  const selectedNames = saved
    .map((s) => s.name)
    .filter((name) => !staleChannels.includes(name));

  // Auto-invalidated estimate derived from current payload signature
  const payloadSignature = useMemo(
    () => JSON.stringify(validation.payload),
    [validation.payload],
  );
  const activeEstimate =
    staleChannels.length || staleTestSet
      ? t("重新选择后可预估", "Reselect to preview the batch")
      : validation.valid && estimateState?.signature === payloadSignature
        ? estimateState.text
        : "";

  function clearCatalog() {
    discoverAbortRef.current?.abort();
    setCatalogs([]);
    setModels([]);
  }

  async function runAction(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (err) {
      if (isRunConflict(err)) {
        setEstimateState(null);
        await onRefreshConfiguration();
        setError(
          t(
            "渠道或测试集已变更，本次验收未启动。请核对后重新选择。",
            "A channel or test set changed. No check started. Review and reselect it.",
          ),
        );
      } else setError(toErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const discoveryConnections = useMemo(
    () => buildChannelConnections(saved, temporary, url, apiKey),
    [saved, temporary, url, apiKey],
  );
  // A preference change alone should not trigger another automatic discovery.
  const discoveryLimit = useRef(concurrency);
  discoveryLimit.current = concurrency;
  const runDiscovery = useCallback(
    async (
      connections: readonly ChannelConnection[],
      protocol: ProtocolId,
      silentError: boolean,
    ) => {
      discoverAbortRef.current?.abort();
      const ac = new AbortController();
      discoverAbortRef.current = ac;
      setDiscovering(true);
      if (!silentError) {
        setError("");
      }
      try {
        const lists = await discoverChannelModels(
          connections,
          protocol,
          discoveryLimit.current,
          ac.signal,
        );
        if (ac.signal.aborted) return;
        if (
          lists.some(
            (item) => item.status === "rejected" && isRunConflict(item.reason),
          )
        ) {
          await onRefreshConfiguration();
          return;
        }
        const errors: string[] = [];
        const nextCatalogs = lists.map((r, i) => {
          if (r.status === "fulfilled") return r.value.models;
          errors.push(
            `${saved[i]?.name ?? t("临时渠道", "Temporary")} · ${toErrorMessage(r.reason)}`,
          );
          return [];
        });
        setCatalogs(nextCatalogs);
        const available = new Set(nextCatalogs.flat());
        if (available.size > 0) {
          setModels((prev) => prev.filter((m) => available.has(m)));
        }
        if (errors.length > 0 && !silentError) {
          setError(errors.join(" / "));
        }
      } finally {
        if (discoverAbortRef.current === ac) {
          discoverAbortRef.current = null;
          setDiscovering(false);
        }
      }
    },
    [saved, t, onRefreshConfiguration],
  );

  function handleDiscover() {
    void runDiscovery(discoveryConnections, catalogProtocol, false);
  }

  useEffect(() => {
    return () => {
      discoverAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!validation.ready || temporary || active || !concurrencyValid) return;
    const timer = window.setTimeout(() => {
      if (!discoverAbortRef.current)
        void runDiscovery(discoveryConnections, catalogProtocol, true);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [
    validation.ready,
    concurrencyValid,
    active,
    temporary,
    discoveryConnections,
    runDiscovery,
    catalogProtocol,
  ]);

  function handlePreviewPlan() {
    const signature = payloadSignature;
    void runAction(async () => {
      const data = await api.checkPlan(validation.payload);
      setEstimateState({
        signature,
        text: t(
          `${data.cases} 个用例 · ${data.runs} 次运行 · 预算合计 $${data.budget.toFixed(2)}`,
          `${data.cases} cases · ${data.runs} runs · Budget cap $${data.budget.toFixed(2)}`,
        ),
      });
    });
  }

  function handleLaunch() {
    void runAction(async () => {
      const result = await api.checkStart(validation.payload);
      setReport(result);
      setRecent((prev) =>
        [result, ...prev.filter((r) => r.id !== result.id)].slice(0, 32),
      );
      setApiKey("");
      setEstimateState(null);
      if (temporary) clearCatalog();
    });
  }

  function handleExportCheckReport(format: "json" | "md") {
    if (!report) return;
    if (format === "json") {
      downloadTextFile(
        JSON.stringify(report, null, 2),
        `llmcheck-channel-check-${report.id}.json`,
        "application/json;charset=utf-8",
      );
      return;
    }
    const zh = locale === "zh";
    const lines = [
      zh
        ? `# LLMCheck 渠道验收报告 — ${report.id}`
        : `# LLMCheck Channel Check — ${report.id}`,
      "",
      `- **${zh ? "创建时间" : "Created"}**: ${formatDateTime(report.createdAt, locale)}`,
      `- **${zh ? "验收级别" : "Level"}**: ${report.testSetName ? `${report.testSetName} (${zh ? "自定义测试集" : "Custom TestSet"})` : levelLabels[report.level]}`,
      `- **${zh ? "状态" : "Status"}**: ${formatStatus(report.status, locale)}`,
      "",
      zh
        ? "| 渠道 | 模型 | 轮次 | 状态 | 首字延迟 (ms) | 吞吐 (TPS) | KV 缓存命中 |"
        : "| Channel | Model | Round | State | TTFT (ms) | TPS | KV Cache |",
      "| --- | --- | --- | --- | --- | --- | --- |",
      ...report.samples.map(
        (s) =>
          `| ${s.channel} | ${s.model} | ${s.round} | ${formatStatus(s.state, locale)} | ${s.ttftMs ?? "—"} | ${s.tps ?? "—"} | ${s.cacheHitRatePct !== undefined ? `${s.cacheHitRatePct.toFixed(1)}% (${s.cacheReadTokens ?? 0})` : "—"} |`,
      ),
    ];
    downloadTextFile(
      `${lines.join("\n")}\n`,
      `llmcheck-channel-check-${report.id}.md`,
      "text/markdown;charset=utf-8",
    );
  }

  return (
    <div className="bento-stack">
      <div className="page-header">
        <div>
          <h1 className="page-title">{t("渠道验收", "Channel Checks")}</h1>
          <p className="page-subtitle">
            {t(
              "同一模型、同一任务，按轮次横向比较各渠道稳定性与速度。验收建议不会更改线上路由。",
              "Compare channels side-by-side on identical models and tasks across rounds. Recommendations never alter live routing.",
            )}
          </p>
        </div>
        <div className="header-actions">
          <button className="btn" type="button" onClick={onMonitor}>
            <span>{t("巡检与 SLA", "Monitors & SLA")}</span>
            <Icons.ArrowRight size={14} />
          </button>
        </div>
      </div>

      <fieldset className="fieldset-clean" disabled={busy || active}>
        {staleChannels.length > 0 && (
          <AlertBanner
            variant="warn"
            action={
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  userTouchedChannelsRef.current = true;
                  setSaved(
                    saved.filter(
                      (target) => !staleChannels.includes(target.name),
                    ),
                  );
                  clearCatalog();
                  setError("");
                }}
              >
                {t("移除失效选择", "Remove stale selections")}
              </button>
            }
          >
            {t(
              "以下渠道已变更或删除，请重新选择。",
              "These channels changed or were removed. Please reselect them.",
            )}{" "}
            {staleChannels.join(", ")}
          </AlertBanner>
        )}
        <div className="bento-2-eq">
          <ChannelPickerCard
            targets={targets}
            saved={selectedNames}
            temporary={temporary}
            url={url}
            apiKey={apiKey}
            catalogProtocol={catalogProtocol}
            catalogs={catalogs}
            models={validation.selectedModels}
            manual={manual}
            connectionCount={validation.connections.length}
            ready={validation.ready && concurrencyValid}
            discovering={discovering}
            onToggleSaved={(target) => {
              userTouchedChannelsRef.current = true;
              const remaining = saved.filter((s) => s.name !== target.name);
              setSaved(
                selectedNames.includes(target.name)
                  ? remaining
                  : [...remaining, target],
              );
              clearCatalog();
              setError("");
            }}
            onToggleTemporary={() => {
              userTouchedChannelsRef.current = true;
              setTemporary((prev) => !prev);
              clearCatalog();
            }}
            onUrlChange={(value) => {
              userTouchedChannelsRef.current = true;
              setUrl(value);
              clearCatalog();
            }}
            onApiKeyChange={(value) => {
              userTouchedChannelsRef.current = true;
              setApiKey(value);
              clearCatalog();
            }}
            onCatalogProtocolChange={(nextProtocol) => {
              clearCatalog();
              setCatalogProtocol(nextProtocol);
            }}
            onDiscover={handleDiscover}
            onModelsChange={(next) => {
              const manualIds = new Set(parseManualModels(manual));
              setManual(next.filter((id) => manualIds.has(id)).join(", "));
              setModels(next.filter((id) => !manualIds.has(id)));
            }}
            onManualChange={setManual}
          />

          <CheckTaskConfigCard
            drivers={drivers}
            testSets={testSets}
            selectedTestSet={testSet}
            staleTestSet={staleTestSet}
            level={level}
            levelLabels={levelLabels}
            protocols={protocols}
            agents={agents}
            tasks={tasks}
            steps={steps}
            rounds={rounds}
            concurrencyField={field}
            maxUsd={maxUsd}
            includePromptCache={includePromptCache}
            totalRuns={validation.totalRuns}
            valid={validation.valid && concurrencyValid}
            issues={validation.issues}
            estimate={activeEstimate}
            onSelectTestSet={(next) => {
              setTestSet(next);
              setError("");
            }}
            onSelectLevel={(nextLevel) => {
              setLevel(nextLevel);
              if (nextLevel === "agent" && agents.length === 0) {
                setAgents(
                  AGENT_LIST.filter((d) =>
                    drivers.some((a) => a.id === d && a.available),
                  ),
                );
              }
            }}
            onToggleProtocol={(p) =>
              setProtocols((prev) => toggleItem(prev, p))
            }
            onToggleTask={(taskId) =>
              setTasks((prev) => toggleItem(prev, taskId, { min: 1 }))
            }
            onToggleAgent={(agentId) =>
              setAgents((prev) => toggleItem(prev, agentId))
            }
            onTogglePromptCache={setIncludePromptCache}
            onStepsChange={setSteps}
            onRoundsChange={setRounds}
            onMaxUsdChange={setMaxUsd}
            onPreviewPlan={handlePreviewPlan}
            onStartCheck={handleLaunch}
          />
        </div>
      </fieldset>

      {error && (
        <AlertBanner variant="err" onDismiss={() => setError("")}>
          {error}
        </AlertBanner>
      )}

      {report && (
        <section className="card">
          <div className="card-head">
            <div>
              <h2 className="card-title">
                {t("渠道对比", "Channel Comparison")}
              </h2>
              <p className="card-desc">
                {t(
                  "横向统计通过率、首字延迟、吞吐速度与推荐等级。",
                  "Pass rates, TTFT, throughput, estimated cost, and channel verdict side-by-side.",
                )}
              </p>
            </div>
            <div className="row row-wrap gap-sm">
              <select
                aria-label={t("近期验收", "Recent checks")}
                className="select-inline"
                value={report.id}
                disabled={busy}
                onChange={(e) => {
                  const id = e.target.value;
                  void runAction(async () => setReport(await api.checkGet(id)));
                }}
              >
                {recent.map((c) => (
                  <option key={c.id} value={c.id}>
                    {formatDateTime(c.createdAt, locale)} ·{" "}
                    {c.testSetName ?? levelLabels[c.level]}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => handleExportCheckReport("md")}
              >
                <Icons.Download size={12} />
                <span>MD</span>
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => handleExportCheckReport("json")}
              >
                <Icons.Download size={12} />
                <span>JSON</span>
              </button>
              {active && (
                <button
                  type="button"
                  className="btn btn-danger"
                  disabled={busy}
                  onClick={() =>
                    void runAction(async () =>
                      setReport(await api.checkCancel(report.id)),
                    )
                  }
                >
                  {t("停止本批", "Stop Batch")}
                </button>
              )}
            </div>
          </div>
          <ChannelResults
            key={report.id}
            report={report}
            targets={targets}
            onOpen={onOpen}
            onMonitor={onMonitor}
          />
        </section>
      )}
    </div>
  );
}
