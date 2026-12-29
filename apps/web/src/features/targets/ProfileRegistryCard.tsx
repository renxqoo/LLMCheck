import React, { useMemo, useState } from "react";
import type { ModelFingerprintProfile } from "@llmcheck/spec";
import {
  formatDateTime,
  formatStatus,
  useI18n,
} from "../../shared/i18n/index.tsx";
import { Icons, StatusPill } from "../../shared/ui/index.ts";
import { downloadTextFile } from "../../shared/utils/download.ts";
import { extractProfileSignals } from "./calibrationHistory.ts";

export function ProfileRegistryCard({
  profiles,
}: {
  profiles: ModelFingerprintProfile[];
}) {
  const { locale, t } = useI18n();
  const [profileQuery, setProfileQuery] = useState("");
  const [expandedModelId, setExpandedModelId] = useState<string | null>(null);

  const sortedProfiles = useMemo(() => {
    const q = profileQuery.trim().toLowerCase();
    const list = q
      ? profiles.filter(
          (p) =>
            p.modelId.toLowerCase().includes(q) ||
            p.family.toLowerCase().includes(q) ||
            p.source.toLowerCase().includes(q),
        )
      : profiles;
    // Surface user-calibrated / community profiles first (newest updatedAt on top)
    // so newly calibrated baselines are immediately visible instead of buried at the bottom.
    return [...list].sort((a, b) => {
      const aCustom = a.source !== "builtin-open" ? 1 : 0;
      const bCustom = b.source !== "builtin-open" ? 1 : 0;
      if (aCustom !== bCustom) return bCustom - aCustom;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
  }, [profiles, profileQuery]);

  const customCount = useMemo(
    () => profiles.filter((p) => p.source !== "builtin-open").length,
    [profiles],
  );

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2 className="card-title">
            {t(
              `指纹基线注册表 (${sortedProfiles.length})`,
              `Fingerprint Baseline Registry (${sortedProfiles.length})`,
            )}
          </h2>
          <p className="card-desc">
            {t(
              `已校准自定义基线 ${customCount} 条（置顶展示）· 点击任意行可展开查看详细 v2 信号与导出 JSON。`,
              `${customCount} user-calibrated profile(s) pinned to top · click any row to inspect v2 signals or export JSON.`,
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
              <th>{t("v2 特征信号", "v2 Signals")}</th>
              <th>{t("更新时间", "Updated")}</th>
            </tr>
          </thead>
          <tbody>
            {sortedProfiles.map((p) => {
              const expanded = expandedModelId === p.modelId;
              const signals = extractProfileSignals(p);
              const cellNames = Object.keys(p.singleTokenCells ?? {});
              const lpCount = p.logprobPriors
                ? Object.keys(p.logprobPriors).length
                : 0;
              const bhvCount = p.behavioralFeatures
                ? Object.keys(p.behavioralFeatures).length
                : 0;
              return (
                <React.Fragment key={p.modelId}>
                  <tr
                    className={`cal-profile-row${expanded ? " expanded" : ""}`}
                    onClick={() =>
                      setExpandedModelId(expanded ? null : p.modelId)
                    }
                    style={{ cursor: "pointer" }}
                  >
                    <td className="nowrap">
                      <div className="mono fw-semibold">{p.modelId}</div>
                      <div className="muted text-xs">{p.family}</div>
                    </td>
                    <td className="nowrap">
                      <StatusPill
                        label={formatStatus(p.source, locale)}
                        tone={
                          p.source === "calibrated-official"
                            ? "ok"
                            : p.source === "community"
                              ? "warn"
                              : "neutral"
                        }
                      />
                    </td>
                    <td className="mono muted nowrap">
                      {signals.join(" · ") || "single-tok"}
                    </td>
                    <td className="mono muted text-xs nowrap">
                      {formatDateTime(p.updatedAt, locale)}
                    </td>
                  </tr>
                  {expanded && (
                    <tr className="cal-profile-detail-row">
                      <td colSpan={4}>
                        <div className="cal-profile-inspector">
                          <div className="row-between row-wrap gap-sm">
                            <div className="row row-wrap gap-xs text-xs">
                              <span className="pill mono">
                                schema v{p.schemaVersion ?? 2}
                              </span>
                              {p.expectedIdPrefix && (
                                <span className="pill mono">
                                  ID prefix: {p.expectedIdPrefix}
                                </span>
                              )}
                              <span className="pill">
                                {p.supportsCryptoSignature
                                  ? t(
                                      "支持加密思维签名",
                                      "Crypto Signature: Yes",
                                    )
                                  : t("无加密思维签名", "Crypto Signature: No")}
                              </span>
                            </div>
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={(e) => {
                                e.stopPropagation();
                                downloadTextFile(
                                  JSON.stringify(p, null, 2),
                                  `fingerprint-${p.modelId}.json`,
                                  "application/json;charset=utf-8",
                                );
                              }}
                            >
                              <Icons.Download size={12} />
                              <span>{t("导出 JSON", "Export JSON")}</span>
                            </button>
                          </div>

                          <div className="cal-inspector-grid text-xs">
                            <div>
                              <span className="muted">
                                {t(
                                  "单 token 分布探针：",
                                  "Single-Token Cells: ",
                                )}
                              </span>
                              <span className="mono">
                                {cellNames.length > 0
                                  ? `${cellNames.length} (${cellNames.slice(0, 4).join(", ")}${cellNames.length > 4 ? "…" : ""})`
                                  : t("无", "None")}
                              </span>
                            </div>
                            <div>
                              <span className="muted">
                                {t("Logprob 先验：", "Logprob Priors: ")}
                              </span>
                              <span className="mono">
                                {lpCount > 0
                                  ? t(`${lpCount} 组`, `${lpCount} prompts`)
                                  : t("未采集", "Unavailable")}
                              </span>
                            </div>
                            <div>
                              <span className="muted">
                                {t("行为风格特征：", "Behavioral Features: ")}
                              </span>
                              <span className="mono">
                                {bhvCount > 0
                                  ? t(`${bhvCount} 维`, `${bhvCount} dims`)
                                  : t("未采集", "Unavailable")}
                              </span>
                            </div>
                            <div>
                              <span className="muted">
                                {t(
                                  "量化稳定性基线：",
                                  "Quantization Baseline: ",
                                )}
                              </span>
                              <span className="mono">
                                {p.quantizationBaseline
                                  ? `${t("一致率", "det")} ${Math.round(p.quantizationBaseline.determinismRate * 100)}%${
                                      p.quantizationBaseline.canaryPassRate !==
                                      undefined
                                        ? ` · ${t("金丝雀", "canary")} ${Math.round(p.quantizationBaseline.canaryPassRate * 100)}%`
                                        : ""
                                    }`
                                  : t("未采集", "Unavailable")}
                              </span>
                            </div>
                          </div>

                          {p.tokenizerDeltaVector && (
                            <div className="text-xs">
                              <span className="muted">
                                {t(
                                  "12 维分词器增量向量：",
                                  "12D Tokenizer Delta: ",
                                )}
                              </span>
                              <span className="mono">
                                [{p.tokenizerDeltaVector.join(", ")}]
                              </span>
                            </div>
                          )}
                        </div>
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
