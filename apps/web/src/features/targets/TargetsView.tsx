import React, { useState } from "react";
import type { ModelFingerprintProfile, TargetSummary } from "@llmcheck/spec";
import { useI18n } from "../../shared/i18n/index.tsx";
import { AlertBanner } from "../../shared/ui/index.ts";
import { AddTargetCard } from "./AddTargetCard.tsx";
import { CalibrateBaselineCard } from "./CalibrateBaselineCard.tsx";
import { ProfileRegistryCard } from "./ProfileRegistryCard.tsx";
import { SavedTargetsCard } from "./SavedTargetsCard.tsx";

export interface TargetsViewProps {
  targets: TargetSummary[];
  profiles: ModelFingerprintProfile[];
  onRefresh: () => void;
}

export function TargetsView({
  targets,
  profiles,
  onRefresh,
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
              "管理 AES-256-GCM 加密的中转站目标、Azure/Vertex 鉴权参数，以及官方校准 v2 模型指纹库。",
              "Manage AES-256-GCM encrypted relay targets, Azure/Vertex auth overrides, and official calibrated v2 model baselines.",
            )}
          </p>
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

      <div className="bento-2-eq">
        <div className="bento-stack">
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
    </div>
  );
}
