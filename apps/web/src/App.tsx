import { isRunActive } from "@llmcheck/spec";
import React, { Suspense, lazy, useCallback, useEffect, useState } from "react";
import type { PresetId } from "@llmcheck/spec";
import { version as WEB_VERSION } from "../package.json";
import { api } from "./api/index.ts";
import type { HomeQuickLaunchOptions } from "./features/home/HomeView.tsx";
import { useWorkspaceData } from "./hooks/index.ts";
import {ConcurrencyProvider} from "./shared/ui/ConcurrencyField.tsx";
import { useI18n } from "./shared/i18n/index.tsx";
import {
  AlertBanner,
  EmptyState,
  Icons,
  LoadingState,
  StatusPill,
} from "./shared/ui/index.ts";
import {
  formatHashRoute,
  parseHashRoute,
  type TabId,
} from "./shared/utils/router.ts";

const HomeView = lazy(() =>
  import("./features/home/HomeView.tsx").then((m) => ({
    default: m.HomeView,
  })),
);
const ChannelChecksView = lazy(() =>
  import("./features/channel-checks/ChannelChecksView.tsx").then((m) => ({
    default: m.ChannelChecksView,
  })),
);
const DetectorView = lazy(() =>
  import("./features/detector/DetectorView.tsx").then((m) => ({
    default: m.DetectorView,
  })),
);
const MonitorsView = lazy(() =>
  import("./features/monitors/MonitorsView.tsx").then((m) => ({
    default: m.MonitorsView,
  })),
);
const RunDetailView = lazy(() =>
  import("./features/runs/RunDetailView.tsx").then((m) => ({
    default: m.RunDetailView,
  })),
);
const StandardsView = lazy(() =>
  import("./features/standards/StandardsView.tsx").then((m) => ({
    default: m.StandardsView,
  })),
);
const TargetsView = lazy(() =>
  import("./features/targets/TargetsView.tsx").then((m) => ({
    default: m.TargetsView,
  })),
);
const WorkbenchView = lazy(() =>
  import("./features/workbench/WorkbenchView.tsx").then((m) => ({
    default: m.WorkbenchView,
  })),
);
const TestSetsView = lazy(() =>
  import("./features/testsets/TestSetsView.tsx").then((m) => ({
    default: m.TestSetsView,
  })),
);

interface NavItem {
  id: TabId;
  label: string;
  icon: React.ReactNode;
  badge?: number;
}

interface NavGroup {
  label: string;
  items: NavItem[];
}

function LanguageToggle() {
  const { locale, setLocale } = useI18n();
  return (
    <div
      className="segmented segmented-sm"
      role="group"
      aria-label={locale === "zh" ? "切换语言" : "Switch language"}
    >
      <button
        type="button"
        className={`segmented-btn ${locale === "zh" ? "active" : ""}`}
        aria-pressed={locale === "zh"}
        onClick={() => setLocale("zh")}
      >
        中
      </button>
      <button
        type="button"
        className={`segmented-btn ${locale === "en" ? "active" : ""}`}
        aria-pressed={locale === "en"}
        onClick={() => setLocale("en")}
      >
        EN
      </button>
    </div>
  );
}

function LazyTabPanel({
  active,
  loadingMessage,
  children,
}: {
  active: boolean;
  loadingMessage: string;
  children: React.ReactNode;
}) {
  return (
    <div className="tab-panel" hidden={!active}>
      <Suspense
        fallback={
          <section className="card">
            <LoadingState message={loadingMessage} />
          </section>
        }
      >
        {children}
      </Suspense>
    </div>
  );
}

function readInitialRoute() {
  if (typeof window === "undefined") {
    return { tab: "home" as TabId, runId: null };
  }
  return parseHashRoute(window.location.hash);
}

export function App() {
  const { t } = useI18n();
  const {
    health,
    drivers,
    targets,
    testSets,
    runs,
    profiles,
    loading,
    error: globalError,
    hasToken,
    authLocked,
    setError: setGlobalError,
    applyToken,
    refreshHealth,
    refreshAll,
    refreshRuns,
    refreshProfiles,
    refreshTargets,
    refreshTestSets,
  } = useWorkspaceData();
  const refreshConfiguration = useCallback(async () => {
    await Promise.all([refreshTargets(), refreshTestSets()]);
  }, [refreshTargets, refreshTestSets]);

  const initialRoute = readInitialRoute();
  const [tab, setTab] = useState<TabId>(initialRoute.tab);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(
    initialRoute.runId,
  );
  const [workbenchTestSet, setWorkbenchTestSet] = useState<{
    name: string;
    seq: number;
  } | null>(null);
  const [workbenchPrefill, setWorkbenchPrefill] = useState<{
    targetName?: string;
    preset?: PresetId;
    seq: number;
  } | null>(null);
  const [detectorModeReq, setDetectorModeReq] = useState<{
    mode: "api" | "sequence" | "bundles";
    seq: number;
  } | null>(null);
  const [visitedTabs, setVisitedTabs] = useState<Set<TabId>>(
    () => new Set([initialRoute.tab]),
  );
  const [tokenDraft, setTokenDraft] = useState(() => api.getToken());
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  const syncHash = useCallback((nextTab: TabId, nextRunId: string | null) => {
    if (typeof window === "undefined") return;
    const targetHash = formatHashRoute({
      tab: nextTab,
      runId: nextTab === "runs" ? nextRunId : null,
    });
    if (window.location.hash !== targetHash) {
      window.location.hash = targetHash;
    }
  }, []);

  useEffect(() => {
    const onHashChange = () => {
      const next = parseHashRoute(window.location.hash);
      setTab(next.tab);
      if (next.tab === "runs") {
        setSelectedRunId(next.runId);
      }
      setVisitedTabs((prev) =>
        prev.has(next.tab) ? prev : new Set([...prev, next.tab]),
      );
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  const navigateTab = useCallback(
    (nextTab: TabId, nextRunId?: string | null) => {
      const resolvedRunId =
        nextTab === "runs"
          ? nextRunId !== undefined
            ? nextRunId
            : selectedRunId
          : selectedRunId;
      if (nextTab === "runs" && nextRunId !== undefined) {
        setSelectedRunId(nextRunId);
      }
      setTab(nextTab);
      setVisitedTabs((prev) =>
        prev.has(nextTab) ? prev : new Set([...prev, nextTab]),
      );
      syncHash(nextTab, resolvedRunId);
      setMobileNavOpen(false);
    },
    [selectedRunId, syncHash],
  );

  const handleHomeNavigate = useCallback(
    (nextTab: TabId, options?: HomeQuickLaunchOptions) => {
      if (nextTab === "workbench" && (options?.targetName || options?.preset)) {
        setWorkbenchPrefill((prev) => ({
          targetName: options.targetName,
          preset: options.preset,
          seq: (prev?.seq ?? 0) + 1,
        }));
      }
      if (nextTab === "detector" && options?.detectorMode) {
        setDetectorModeReq((prev) => ({
          mode: options.detectorMode!,
          seq: (prev?.seq ?? 0) + 1,
        }));
      }
      navigateTab(nextTab);
    },
    [navigateTab],
  );

  const selectTab = useCallback(
    (next: TabId) => {
      if (next === "runs" || next === "home") {
        void refreshRuns();
      }
      navigateTab(next);
    },
    [navigateTab, refreshRuns],
  );

  const openRunDetail = useCallback(
    (id: string) => {
      void refreshRuns();
      navigateTab("runs", id);
    },
    [navigateTab, refreshRuns],
  );

  const handleSelectRun = useCallback(
    (id: string) => {
      setSelectedRunId(id);
      syncHash("runs", id);
    },
    [syncHash],
  );

  const handleTokenSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    void applyToken(tokenDraft);
  };

  const runningRuns = runs.filter((r) => isRunActive(r.status));
  const availableDriverCount = drivers.filter((d) => d.available).length;

  const navGroups: NavGroup[] = [
    {
      label: t("开始检测", "Detect & Audit"),
      items: [
        {
          id: "home",
          label: t("首页 · 快速体检", "Home & Quick Check"),
          icon: <Icons.Home size={16} />,
        },
        {
          id: "detector",
          label: t("模型验真", "Model Authenticity"),
          icon: <Icons.Fingerprint size={16} />,
        },
        {
          id: "workbench",
          label: t("综合体检", "Audit Workbench"),
          icon: <Icons.Sliders size={16} />,
        },
        {
          id: "checks",
          label: t("渠道 PK 验收", "Channel PK"),
          icon: <Icons.Scale size={16} />,
        },
      ],
    },
    {
      label: t("报告与守护", "Reports & Channels"),
      items: [
        {
          id: "runs",
          label: t("体检报告", "Reports & Forensics"),
          icon: <Icons.FileSearch size={16} />,
          badge: runs.length,
        },
        {
          id: "targets",
          label: t("渠道配置", "Channels"),
          icon: <Icons.Server size={16} />,
          badge: targets.length,
        },
        {
          id: "monitors",
          label: t("定时巡检", "Monitors & SLA"),
          icon: <Icons.Activity size={16} />,
          badge: health?.monitors,
        },
      ],
    },
    {
      label: t("方案库", "Playbooks"),
      items: [
        {
          id: "testsets",
          label: t("测试方案库", "Test Playbooks"),
          icon: <Icons.Layers size={16} />,
          badge: testSets.filter((ts) => !ts.isTemplate).length,
        },
      ],
    },
  ];

  const showFloatingRunCapsule =
    runningRuns.length > 0 &&
    tab !== "workbench" &&
    !(tab === "runs" && selectedRunId === runningRuns[0]!.id);

  return (
    <div>
      <header className="mobile-topbar">
        <div className="brand-identity">
          <span className="brand-mark">
            <Icons.Logo size={16} />
          </span>
          <div className="brand-name">LLMCheck</div>
        </div>
        <div className="row gap-sm">
          <LanguageToggle />
          <StatusPill
            label={health ? t("在线", "Online") : t("连接中", "Connecting")}
            tone={health ? "ok" : "warn"}
          />
          <button
            type="button"
            className="icon-btn"
            aria-label={t("展开导航", "Toggle navigation")}
            onClick={() => setMobileNavOpen((v) => !v)}
          >
            {mobileNavOpen ? <Icons.X size={16} /> : <Icons.Menu size={16} />}
          </button>
        </div>
      </header>

      <div className="app-layout">
        <aside
          className={`sidebar ${mobileNavOpen ? "mobile-open" : ""}`}
          aria-label={t("主导航", "Primary navigation")}
        >
          <div className="sidebar-rail">
            <div className="brand-card">
              <button
                type="button"
                className="brand-identity"
                style={{
                  border: "none",
                  background: "transparent",
                  padding: 0,
                  cursor: "pointer",
                  textAlign: "left",
                }}
                onClick={() => selectTab("home")}
              >
                <span className="brand-mark">
                  <Icons.Logo size={17} />
                </span>
                <div>
                  <div className="brand-name">LLMCheck</div>
                  <div className="brand-ver">
                    v{health?.version ?? WEB_VERSION}
                  </div>
                </div>
              </button>
              <button
                type="button"
                className="icon-btn"
                title={t("刷新数据", "Refresh workspace")}
                aria-label={t("刷新数据", "Refresh workspace")}
                onClick={() => void refreshAll()}
              >
                <Icons.Refresh size={14} />
              </button>
            </div>

            {navGroups.map((group) => (
              <nav
                key={group.label}
                className="nav-card"
                aria-label={group.label}
              >
                <div className="nav-group-label">{group.label}</div>
                {group.items.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={`nav-item ${tab === item.id ? "active" : ""}`}
                    aria-current={tab === item.id ? "page" : undefined}
                    onClick={() => selectTab(item.id)}
                  >
                    <span className="nav-item-left">
                      {item.icon}
                      <span>{item.label}</span>
                    </span>
                    {item.badge !== undefined && item.badge > 0 && (
                      <span className="nav-count">{item.badge}</span>
                    )}
                  </button>
                ))}
              </nav>
            ))}

            <div className="nav-card sidebar-system">
              {runningRuns.length > 0 && (
                <button
                  type="button"
                  className="nav-item"
                  style={{
                    background: "var(--warn-bg)",
                    border: "1px solid var(--warn-border)",
                    color: "var(--warn-ink)",
                    marginBottom: 4,
                  }}
                  onClick={() => openRunDetail(runningRuns[0]!.id)}
                >
                  <span className="nav-item-left">
                    <span className="live-pulse-dot" aria-hidden="true" />
                    <span>
                      {t(
                        `${runningRuns.length} 项体检运行中`,
                        `${runningRuns.length} run active`,
                      )}
                    </span>
                  </span>
                  <Icons.ArrowRight size={13} />
                </button>
              )}

              <button
                type="button"
                className={`nav-item ${tab === "standards" ? "active" : ""}`}
                aria-current={tab === "standards" ? "page" : undefined}
                onClick={() => selectTab("standards")}
              >
                <span className="nav-item-left">
                  <Icons.BookOpen size={15} />
                  <span>{t("评测规范与指标", "Standards & Metrics")}</span>
                </span>
              </button>

              <div
                className="sidebar-footer-row"
                style={{ padding: "8px 4px 0" }}
              >
                <span
                  className="row gap-xs"
                  title={
                    health
                      ? t(
                          `Bun ${health.bunVersion} · 驱动 ${availableDriverCount}/${drivers.length} · 深度指纹基线 ${profiles.length}`,
                          `Bun ${health.bunVersion} · Drivers ${availableDriverCount}/${drivers.length} · Baselines ${profiles.length}`,
                        )
                      : t("正在连接本地服务…", "Connecting to local server…")
                  }
                >
                  <span
                    className={`status-dot ${health ? "ok" : "warn"}`}
                    aria-hidden="true"
                  />
                  <span className="mono text-xs">
                    {health
                      ? `Bun ${health.bunVersion}`
                      : t("连接中", "Connecting")}
                  </span>
                </span>
                <LanguageToggle />
              </div>

              {health?.authRequired && (
                <form className="token-form" onSubmit={handleTokenSubmit}>
                  <label className="field">
                    <span className="field-hint">
                      {t("API 访问令牌", "API Bearer Token")}
                    </span>
                    <div className="token-form-row">
                      <input
                        type="password"
                        placeholder={t("输入 Bearer Token…", "Enter token…")}
                        value={tokenDraft}
                        onChange={(e) => setTokenDraft(e.target.value)}
                      />
                      <button
                        type="submit"
                        className="btn btn-primary btn-sm shrink-0"
                      >
                        {t("应用", "Apply")}
                      </button>
                    </div>
                  </label>
                  {hasToken && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => {
                        setTokenDraft("");
                        void applyToken("");
                      }}
                    >
                      {t("清除令牌", "Clear Token")}
                    </button>
                  )}
                </form>
              )}
            </div>
          </div>
        </aside>

        <main className="workspace">
          {globalError && (
            <AlertBanner variant="err" onDismiss={() => setGlobalError(null)}>
              {globalError}
            </AlertBanner>
          )}

          {authLocked ? (
            <section className="card">
              <EmptyState
                icon={<Icons.Key size={18} />}
                title={t("需要 API 访问令牌", "API Bearer Token Required")}
                description={t(
                  "当前服务端已开启 Bearer Token 鉴权。请在左侧栏输入令牌并点击应用，或按回车键解锁工作区。",
                  "Bearer token authentication is enabled on this server. Enter your token in the sidebar and click Apply (or press Enter) to unlock the workspace.",
                )}
              />
            </section>
          ) : loading && !health ? (
            <section className="card">
              <LoadingState
                message={t("正在连接工作区…", "Connecting to workspace…")}
              />
            </section>
          ) : (
            <ConcurrencyProvider capacity={health?.maxConcurrentRuns}>
              {visitedTabs.has("home") && (
                <LazyTabPanel
                  active={tab === "home"}
                  loadingMessage={t("正在加载首页…", "Loading home…")}
                >
                  <HomeView
                    targets={targets}
                    onRefreshTargets={refreshTargets}
                    runs={runs}
                    monitorsCount={health?.monitors ?? 0}
                    onNavigateTab={handleHomeNavigate}
                    onOpenRun={openRunDetail}
                    onQuickRunStarted={openRunDetail}
                  />
                </LazyTabPanel>
              )}

              {visitedTabs.has("checks") && (
                <LazyTabPanel
                  active={tab === "checks"}
                  loadingMessage={t("正在加载视图…", "Loading view…")}
                >
                  <ChannelChecksView
                    targets={targets}
                    testSets={testSets}
                    drivers={drivers}
                    onRefreshConfiguration={refreshConfiguration}
                    onOpen={openRunDetail}
                    onMonitor={() => {
                      void refreshHealth();
                      navigateTab("monitors");
                    }}
                  />
                </LazyTabPanel>
              )}

              {visitedTabs.has("testsets") && (
                <LazyTabPanel
                  active={tab === "testsets"}
                  loadingMessage={t(
                    "正在加载测试方案编辑器…",
                    "Loading Test Playbooks…",
                  )}
                >
                  <TestSetsView
                    testSets={testSets}
                    targets={targets}
                    drivers={drivers}
                    customSandboxEnabled={Boolean(health?.customSandboxEnabled)}
                    onChanged={async () => {
                      await Promise.all([refreshTestSets(), refreshHealth()]);
                    }}
                    onRunInWorkbench={(tsName) => {
                      setWorkbenchTestSet((prev) => ({
                        name: tsName,
                        seq: (prev?.seq ?? 0) + 1,
                      }));
                      navigateTab("workbench");
                    }}
                  />
                </LazyTabPanel>
              )}

              {visitedTabs.has("workbench") && (
                <LazyTabPanel
                  active={tab === "workbench"}
                  loadingMessage={t("正在加载视图…", "Loading view…")}
                >
                  <WorkbenchView
                    targets={targets}
                    testSets={testSets}
                    runs={runs}
                    active={tab === "workbench"}
                    initialTestSetName={workbenchTestSet}
                    initialPrefill={workbenchPrefill}
                    drivers={drivers}
                    onRefreshConfiguration={refreshConfiguration}
                    onRunsChanged={refreshRuns}
                    onOpenReport={openRunDetail}
                    onNavigateTestSets={() => navigateTab("testsets")}
                  />
                </LazyTabPanel>
              )}

              {visitedTabs.has("detector") && (
                <LazyTabPanel
                  active={tab === "detector"}
                  loadingMessage={t("正在加载视图…", "Loading view…")}
                >
                  <DetectorView
                    targets={targets}
                    onRefreshTargets={refreshTargets}
                    profiles={profiles}
                    runs={runs}
                    active={tab === "detector"}
                    requestedMode={detectorModeReq}
                    onRunStarted={() => void refreshRuns()}
                    onRunsChanged={() => void refreshRuns()}
                    onProfilesChanged={() => void refreshProfiles()}
                    onOpenRun={openRunDetail}
                    onNavigateTargets={() => navigateTab("targets")}
                  />
                </LazyTabPanel>
              )}

              {visitedTabs.has("runs") && (
                <LazyTabPanel
                  active={tab === "runs"}
                  loadingMessage={t("正在加载视图…", "Loading view…")}
                >
                  <RunDetailView
                    targets={targets}
                    runs={runs}
                    selectedRunId={selectedRunId}
                    onSelectRun={handleSelectRun}
                    onRefreshRuns={() => void refreshRuns()}
                    onNavigateWorkbench={() => navigateTab("workbench")}
                    onNavigateStandards={() => navigateTab("standards")}
                  />
                </LazyTabPanel>
              )}

              {visitedTabs.has("standards") && (
                <LazyTabPanel
                  active={tab === "standards"}
                  loadingMessage={t("正在加载视图…", "Loading view…")}
                >
                  <StandardsView />
                </LazyTabPanel>
              )}

              {visitedTabs.has("monitors") && (
                <LazyTabPanel
                  active={tab === "monitors"}
                  loadingMessage={t("正在加载视图…", "Loading view…")}
                >
                  <MonitorsView
                    targets={targets}
                    testSets={testSets}
                    active={tab === "monitors"}
                    onTargetsChanged={refreshTargets}
                    onMonitorsChanged={refreshHealth}
                    onNavigateTargets={() => navigateTab("targets")}
                  />
                </LazyTabPanel>
              )}

              {visitedTabs.has("targets") && (
                <LazyTabPanel
                  active={tab === "targets"}
                  loadingMessage={t("正在加载视图…", "Loading view…")}
                >
                  <TargetsView
                    targets={targets}
                    runs={runs}
                    onRefresh={() =>
                      void Promise.all([refreshTargets(), refreshProfiles()])
                    }
                    onAuditTarget={(targetName) =>
                      handleHomeNavigate("workbench", { targetName })
                    }
                    onNavigateMonitors={() => navigateTab("monitors")}
                  />
                </LazyTabPanel>
              )}
            </ConcurrencyProvider>
          )}
        </main>
      </div>

      {showFloatingRunCapsule && (
        <button
          type="button"
          className="bg-run-capsule"
          onClick={() => openRunDetail(runningRuns[0]!.id)}
        >
          <span className="live-pulse-dot" aria-hidden="true" />
          <span>
            {t(
              `后台体检中：${runningRuns[0]!.targetName}（点击查看实时进度）`,
              `Running in background: ${runningRuns[0]!.targetName} (Inspect)`,
            )}
          </span>
          <Icons.ArrowRight size={14} />
        </button>
      )}
    </div>
  );
}
