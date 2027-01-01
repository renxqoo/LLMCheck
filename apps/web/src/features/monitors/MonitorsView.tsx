import React, { useCallback, useEffect, useRef, useState } from "react";
import { DEFAULT_CONCURRENCY } from "@llmcheck/spec";
import type {
  MonitorHeatmap,
  MonitorHeatmapRange,
  MonitorRecord,
  TargetSummary,
  TestSetSummary,
} from "@llmcheck/spec";
import { api } from "../../api/index.ts";
import { formatStatus, useI18n } from "../../shared/i18n/index.tsx";
import {
  AlertBanner,
  EmptyState,
  Icons,
  InsetTile,
  LoadingState,
  MetricTerm,
  StatusPill,
  toneForStatus,
} from "../../shared/ui/index.ts";
import { toErrorMessage } from "../../shared/utils/errors.ts";
import { CreateMonitorCard } from "./CreateMonitorCard.tsx";
import { MonitorTrend } from "./MonitorTrend.tsx";

export interface MonitorsViewProps {
  targets: TargetSummary[];
  testSets?: TestSetSummary[];
  active?: boolean;
  onTargetsChanged?: () => Promise<void>;
  onMonitorsChanged?: () => Promise<unknown>;
  onNavigateTargets?: () => void;
}

export function MonitorsView({
  targets,
  testSets = [],
  active = true,
  onTargetsChanged,
  onMonitorsChanged,
  onNavigateTargets,
}: MonitorsViewProps) {
  const { locale, t } = useI18n();
  const [monitors, setMonitors] = useState<MonitorRecord[]>([]);
  const [heatmaps, setHeatmaps] = useState<Record<string, MonitorHeatmap>>({});
  const [loading, setLoading] = useState(true);
  const [range, setRange] = useState<MonitorHeatmapRange>("24h");
  const [showCreate, setShowCreate] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const sequence = useRef({ revision: 0 });

  const reload = useCallback(async () => {
    const current = ++sequence.current.revision;
    try {
      const { monitors: list } = await api.listMonitors();
      if (current !== sequence.current.revision) return;
      setMonitors(list);

      const nextMaps: Record<string, MonitorHeatmap> = {};
      let firstError: string | null = null;
      await Promise.all(
        list.map(async (m) => {
          try {
            const res = await api.heatmap(m.id, range);
            if (current === sequence.current.revision) {
              nextMaps[m.id] = res.heatmap;
            }
          } catch (err) {
            if (firstError === null) {
              firstError = toErrorMessage(err);
            }
          }
        }),
      );
      if (current === sequence.current.revision) {
        setHeatmaps(nextMaps);
        if (firstError !== null) {
          setError(firstError);
        }
      }
    } catch (err) {
      if (current === sequence.current.revision) {
        setError(toErrorMessage(err));
      }
    } finally {
      if (current === sequence.current.revision) {
        setLoading(false);
      }
    }
  }, [range]);

  useEffect(() => {
    if (!active) return;
    const generation = sequence.current;
    void reload();
    const timer = window.setInterval(() => {
      if (!document.hidden) void reload();
    }, 30000);
    return () => {
      generation.revision++;
      window.clearInterval(timer);
    };
  }, [active, reload]);

  const handleTick = async (id: string) => {
    setError(null);
    try {
      await api.tickMonitor(id);
      await reload();
    } catch (err) {
      setError(toErrorMessage(err));
    }
  };

  const handleDelete = async (id: string) => {
    setError(null);
    setStatusMsg(null);
    try {
      await api.deleteMonitor(id);
      await Promise.all([reload(), onMonitorsChanged?.()]);
    } catch (err) {
      setError(toErrorMessage(err));
    }
  };

  const handleCreated = async (message: string, partial = false) => {
    setError(partial ? message : null);
    setStatusMsg(partial ? null : message);
    if (!partial) setShowCreate(false);
    await Promise.all([reload(), onMonitorsChanged?.()]);
  };

  return (
    <div className="bento-stack" style={{ overflowWrap: "anywhere" }}>
      <div className="page-header">
        <div>
          <h1 className="page-title">
            {t("定时巡检与 SLA", "Monitors & SLA")}
          </h1>
          <p className="page-subtitle">
            {t(
              "持续追踪渠道可用率热力图与首字延迟变化，支持开启「暗中降级/换模监控」及时告警。",
              "Continuously track channel availability, latency trends, and silent model downgrade alerts.",
            )}{" "}
            <MetricTerm term="DRIFT" label={t("原理说明", "How drift works")} />
          </p>
        </div>
        <div className="header-actions">
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => setShowCreate((v) => !v)}
          >
            {showCreate ? <Icons.X size={13} /> : <Icons.Plus size={14} />}
            <span>
              {showCreate
                ? t("收起表单", "Hide Form")
                : t("新建巡检任务", "New Monitor")}
            </span>
          </button>
        </div>
      </div>

      {error && (
        <AlertBanner variant="err" onDismiss={() => setError(null)}>
          {error}
        </AlertBanner>
      )}

      {statusMsg && (
        <AlertBanner variant="ok" onDismiss={() => setStatusMsg(null)}>
          {statusMsg}
        </AlertBanner>
      )}

      {showCreate && (
        <CreateMonitorCard
          targets={targets}
          testSets={testSets}
          existingMonitorNames={monitors.map((m) => m.name)}
          onCreated={handleCreated}
          onTargetsChanged={onTargetsChanged}
          onNavigateTargets={onNavigateTargets}
          onError={(err) => {
            if (err) setStatusMsg(null);
            setError(err);
          }}
        />
      )}

      {loading && monitors.length === 0 ? (
        <section className="card">
          <LoadingState
            message={t("正在加载巡检与热力图…", "Loading monitors & heatmaps…")}
          />
        </section>
      ) : monitors.length === 0 ? (
        <section className="card">
          <EmptyState
            icon={<Icons.Activity size={18} />}
            title={t("暂无运行中的巡检任务", "No active monitors yet")}
            description={t(
              "创建定时巡检后，系统会按周期自动监测渠道可用率、延迟波动及是否暗中替换弱模型。",
              "Create a scheduled monitor to continuously watch uptime, latency drift, and silent model swaps.",
            )}
            action={
              !showCreate ? (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => setShowCreate(true)}
                >
                  <Icons.Plus size={14} />
                  <span>{t("创建第一个巡检任务", "Create First Monitor")}</span>
                </button>
              ) : undefined
            }
          />
        </section>
      ) : (
        <div className="stack-md">
          <div className="row-between row-wrap gap-sm">
            <h2 className="card-title">
              {t(
                `运行中的巡检任务 (${monitors.length})`,
                `Active Monitors (${monitors.length})`,
              )}
            </h2>
            <div
              className="segmented"
              role="tablist"
              aria-label={t("热力图时间窗口", "Heatmap window")}
            >
              {(["24h", "7d", "30d"] as const).map((r) => (
                <button
                  key={r}
                  type="button"
                  role="tab"
                  aria-selected={range === r}
                  className={`segmented-btn ${range === r ? "active" : ""}`}
                  onClick={() => setRange(r)}
                >
                  {r}
                </button>
              ))}
            </div>
          </div>
          <div className="bento-2-eq">
            {monitors.map((m) => {
              const hm = heatmaps[m.id];
              const availText =
                hm && hm.totalChecks > 0
                  ? `${(hm.overallAvailability * 100).toFixed(2)}%`
                  : "—";
              return (
                <section key={m.id} className="card">
                  <div className="card-head">
                    <div>
                      <div className="row row-wrap gap-sm">
                        <h3 className="card-title">{m.name}</h3>
                        <StatusPill
                          label={formatStatus(m.mode ?? "availability", locale)}
                          tone={
                            hm?.driftStatus
                              ? toneForStatus(hm.driftStatus)
                              : "ok"
                          }
                        />
                      </div>
                      <p className="card-desc mono">
                        {m.targetName} · {m.model} · {m.protocol} ·{" "}
                        {m.concurrency == null && (m.testSetId || m.testSetName)
                          ? t("并发数跟随测试集", "TestSet concurrency")
                          : t(
                              `并发 ${m.concurrency ?? DEFAULT_CONCURRENCY}`,
                              `Concurrency ${m.concurrency ?? DEFAULT_CONCURRENCY}`,
                            )}
                      </p>
                    </div>
                    <div className="row gap-xs">
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => void handleTick(m.id)}
                      >
                        {t("立即探测", "Probe Now")}
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        onClick={() => void handleDelete(m.id)}
                      >
                        {t("删除", "Delete")}
                      </button>
                    </div>
                  </div>

                  {hm && (
                    <>
                      <div className="inset-grid">
                        <InsetTile
                          label={t(
                            `可用率 (${hm.range})`,
                            `Availability (${hm.range})`,
                          )}
                          value={availText}
                          sub={t(
                            `${hm.totalChecks} 次探测 · 每 ${m.intervalSec}s`,
                            `${hm.totalChecks} checks · every ${m.intervalSec}s`,
                          )}
                        />
                        <InsetTile
                          label={t("满血率", "Full-Blood Rate")}
                          value={
                            hm.overallFullBloodRate !== undefined
                              ? `${hm.overallFullBloodRate.toFixed(1)}/100`
                              : t("仅 SLA", "SLA Only")
                          }
                          sub={
                            hm.driftStatus
                              ? formatStatus(hm.driftStatus, locale)
                              : t("连通性模式", "Availability mode")
                          }
                        />
                      </div>
                      <MonitorTrend data={hm} />
                    </>
                  )}
                </section>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
