import React, { useState } from "react";
import type { RunSummary, TargetSummary } from "@llmcheck/spec";
import { useI18n } from "../../shared/i18n/index.tsx";
import { AlertBanner, Icons } from "../../shared/ui/index.ts";
import { AddTargetCard } from "./AddTargetCard.tsx";
import { SavedTargetsCard } from "./SavedTargetsCard.tsx";

export interface TargetsViewProps {
  targets: TargetSummary[];
  runs?: RunSummary[];
  onRefresh: () => void;
  onAuditTarget?: (targetName: string) => void;
  onNavigateMonitors?: () => void;
}

export function TargetsView({
  targets,
  runs = [],
  onRefresh,
  onAuditTarget,
  onNavigateMonitors,
}: TargetsViewProps) {
  const { t } = useI18n();
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(targets.length === 0);
  const [editingTarget, setEditingTarget] = useState<TargetSummary | null>(
    null,
  );

  const openAdd = () => {
    setEditingTarget(null);
    setShowForm(true);
    setError(null);
  };

  const openEdit = (target: TargetSummary) => {
    setEditingTarget(target);
    setShowForm(true);
    setError(null);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  return (
    <div className="bento-stack">
      <div className="page-header">
        <div>
          <h1 className="page-title">{t("渠道配置", "Channel Config")}</h1>
          <p className="page-subtitle">
            {t(
              "集中管理所有中转站、AI 网关与官方渠道端点（AES-256-GCM 本地加密），支持一键测活、原地编辑与查看历史体检状态。",
              "Manage relay, AI gateway, and official channel endpoints (AES-256-GCM encrypted locally) with 1-click ping, editing, and health stats.",
            )}
          </p>
        </div>
        <div className="header-actions">
          {onNavigateMonitors && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={onNavigateMonitors}
            >
              <Icons.Activity size={13} />
              <span>{t("配置定时巡检", "Monitors & SLA")}</span>
            </button>
          )}
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={openAdd}
          >
            <Icons.Plus size={14} />
            <span>{t("添加渠道", "Add Channel")}</span>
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

      {(showForm || editingTarget) && (
        <AddTargetCard
          key={
            editingTarget && `${editingTarget.id}:${editingTarget.updatedAt}`
          }
          editingTarget={editingTarget}
          onSaved={(msg) => {
            setError(null);
            setStatusMsg(msg);
            setEditingTarget(null);
            setShowForm(false);
            onRefresh();
          }}
          onCancel={
            targets.length > 0
              ? () => {
                  setEditingTarget(null);
                  setShowForm(false);
                }
              : undefined
          }
          onError={(err) => {
            setStatusMsg(null);
            setError(err);
          }}
        />
      )}

      <SavedTargetsCard
        targets={targets}
        runs={runs}
        onDeleted={onRefresh}
        onEdit={openEdit}
        onAuditTarget={onAuditTarget}
        onAddNew={openAdd}
        onError={setError}
      />
    </div>
  );
}
