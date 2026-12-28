import React, { useMemo, useState } from "react";
import type { ModelFingerprintProfile } from "@llmcheck/spec";
import { formatStatus, useI18n } from "../../shared/i18n/index.tsx";
import { Icons, StatusPill } from "../../shared/ui/index.ts";

export function ProfileRegistryCard({
  profiles,
}: {
  profiles: ModelFingerprintProfile[];
}) {
  const { locale, t } = useI18n();
  const [profileQuery, setProfileQuery] = useState("");

  const filteredProfiles = useMemo(() => {
    const q = profileQuery.trim().toLowerCase();
    if (!q) return profiles;
    return profiles.filter(
      (p) =>
        p.modelId.toLowerCase().includes(q) ||
        p.family.toLowerCase().includes(q) ||
        p.source.toLowerCase().includes(q),
    );
  }, [profiles, profileQuery]);

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2 className="card-title">
            {t(
              `指纹基线注册表 (${filteredProfiles.length})`,
              `Fingerprint Baseline Registry (${filteredProfiles.length})`,
            )}
          </h2>
          <p className="card-desc">
            {t(
              "内置开源先验与用户自行校准的官方 v2 模型基线。",
              "Built-in open priors plus calibrated official v2 profiles.",
            )}
          </p>
        </div>
        <div className="input-search-wrap search-compact">
          <input
            type="search"
            placeholder={t("筛选模型…", "Filter models…")}
            value={profileQuery}
            onChange={(e) => setProfileQuery(e.target.value)}
          />
          <span className="input-search-icon">
            <Icons.Search size={14} />
          </span>
        </div>
      </div>

      <div className="table-wrap table-scroll">
        <table className="table">
          <thead>
            <tr>
              <th>{t("模型", "Model")}</th>
              <th>{t("来源", "Source")}</th>
              <th>{t("v2 特征信号", "v2 Capabilities")}</th>
            </tr>
          </thead>
          <tbody>
            {filteredProfiles.map((p) => (
              <tr key={p.modelId}>
                <td className="nowrap">
                  <div className="mono fw-semibold">{p.modelId}</div>
                  <div className="muted">{p.family}</div>
                </td>
                <td>
                  <StatusPill
                    label={formatStatus(p.source, locale)}
                    tone={p.source === "calibrated-official" ? "ok" : "neutral"}
                  />
                </td>
                <td className="mono muted nowrap">
                  {[
                    p.logprobPriors ? "LP" : null,
                    p.tokenizerDeltaVector ? "12D" : null,
                    p.behavioralFeatures ? "BHV" : null,
                    p.quantizationBaseline ? "QNT" : null,
                    p.supportsCryptoSignature ? "SIG" : null,
                  ]
                    .filter(Boolean)
                    .join(" · ") || "single-tok"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
