import React, { useState } from "react";
import type { ModelFingerprintProfile, TargetSummary } from "@llmcheck/spec";
import { useI18n } from "../../shared/i18n/index.tsx";
import { AlertBanner, Icons } from "../../shared/ui/index.ts";
import { AddTargetCard } from "./AddTargetCard.tsx";
import { CalibrateBaselineCard } from "./CalibrateBaselineCard.tsx";
import { ProfileRegistryCard } from "./ProfileRegistryCard.tsx";
import { SavedTargetsCard } from "./SavedTargetsCard.tsx";

export interface TargetsViewProps {
  targets: TargetSummary[];
  profiles: ModelFingerprintProfile[];
  onRefresh: () => void;
  onNavigateDetector?: () => void;
}

export function TargetsView({
  targets,
  profiles,
  onRefresh,
  onNavigateDetector,
}: TargetsViewProps) {
  const { t } = useI18n();
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  return (
    <div className="bento-stack">
      <div className="page-header">
        <div>
          <h1 className="page-title">
            {t("目标与指纹基线", "Targets & Fingerprint Profiles")}
          </h1>
          <p className="page-subtitle">
            {t(
              "管理 AES-256-GCM 加密的中转站目标与鉴权参数，并维护 7 引擎深度取证所用的官方 v2 模型指纹基线。",
              "Manage AES-256-GCM encrypted relay targets and maintain official v2 baselines used by 7-engine deep forensics.",
            )}
          </p>
        </div>
        {onNavigateDetector && (
          <div className="header-actions">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={onNavigateDetector}
            >
              <span>
                {t("前往 v3 快速序列指纹库", "Open v3 Sequence Bank")}
              </span>
              <Icons.ArrowRight size={13} />
            </button>
          </div>
        )}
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

      {/* Top row: Target Management */}
      <div className="bento-2">
        <AddTargetCard
          onSaved={(msg) => {
            setError(null);
            setStatusMsg(msg);
            onRefresh();
          }}
          onError={(err) => {
            setStatusMsg(null);
            setError(err);
          }}
        />
        <SavedTargetsCard
          targets={targets}
          onDeleted={onRefresh}
          onError={setError}
        />
      </div>

      {/* Bottom section: Full-width v2 Calibration & Baseline Registry */}
      <div className="bento-stack">
        <CalibrateBaselineCard
          targets={targets}
          onCalibrated={(msg) => {
            setError(null);
            setStatusMsg(msg);
            onRefresh();
          }}
          onError={(err) => {
            setStatusMsg(null);
            setError(err);
          }}
        />
        <ProfileRegistryCard profiles={profiles} />
      </div>
    </div>
  );
}
