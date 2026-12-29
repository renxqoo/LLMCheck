import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ALL_PROTOCOLS,
  type DetectorBankStatus,
  type ModelFingerprintProfile,
  type ProfileBundle,
  type ProtocolId,
  type SequenceChallengeProtocol,
  type TargetSummary,
} from "@llmcheck/spec";
import { api } from "../../api/index.ts";
import {
  formatProtocolLabel,
  formatSequenceProtocol,
  formatStatus,
  useI18n,
} from "../../shared/i18n/index.tsx";
import {
  AlertBanner,
  CopyButton,
  Icons,
  ModelDiscoveryPicker,
  StatusPill,
  TargetEndpointFields,
  type AlertVariant,
} from "../../shared/ui/index.ts";
import {
  downloadTextFile,
  formatByteSize,
} from "../../shared/utils/download.ts";
import { toErrorMessage } from "../../shared/utils/errors.ts";
import { CalibrateBaselineCard } from "../targets/CalibrateBaselineCard.tsx";
import { ProfileRegistryCard } from "../targets/ProfileRegistryCard.tsx";

interface BankAndBundlesTabProps {
  targets: TargetSummary[];
  profiles: ModelFingerprintProfile[];
  bankStatus: DetectorBankStatus | null;
  syncingBank: boolean;
  prefillEnrollModel?: string;
  onSyncBank: (customUrl?: string) => Promise<void>;
  onBankStatusChange: (status: DetectorBankStatus) => void;
  onProfilesChanged: () => void;
  onError: (message: string | null) => void;
  onStatus: (message: string | null, variant?: AlertVariant) => void;
  onNavigateTargets?: () => void;
}

export function BankAndBundlesTab({
  targets,
  profiles,
  bankStatus,
  syncingBank,
  prefillEnrollModel,
  onSyncBank,
  onBankStatusChange,
  onProfilesChanged,
  onError,
  onStatus,
}: BankAndBundlesTabProps) {
  const { locale, t } = useI18n();
  const [syncManifestUrl, setSyncManifestUrl] = useState("");
  const [bankFilter, setBankFilter] = useState("");

  // Self-sufficient endpoint fields for model enrollment (decoupled from API Detect tab)
  const [enrollTargetName, setEnrollTargetName] = useState(
    targets[0]?.name ?? "",
  );
  const [enrollBaseUrl, setEnrollBaseUrl] = useState("");
  const [enrollApiKey, setEnrollApiKey] = useState("");
  const [enrollProtocol, setEnrollProtocol] =
    useState<ProtocolId>("openai-chat");
  const [enrollSeqProtocol, setEnrollSeqProtocol] =
    useState<SequenceChallengeProtocol>("adaptive128-v2");
  const [enrollModelId, setEnrollModelId] = useState("");
  const [enrollFamily, setEnrollFamily] = useState("custom");
  const [enrollSamples, setEnrollSamples] = useState(6);
  const [enrolling, setEnrolling] = useState(false);
  const [enrollError, setEnrollError] = useState<string | null>(null);

  const [bundleText, setBundleText] = useState("");
  const [bundleFeedback, setBundleFeedback] = useState<{
    variant: AlertVariant;
    text: string;
  } | null>(null);

  const enrollSectionRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (prefillEnrollModel) {
      setEnrollModelId(prefillEnrollModel);
      requestAnimationFrame(() => {
        enrollSectionRef.current?.scrollIntoView({
          behavior: "smooth",
          block: "center",
        });
      });
    }
  }, [prefillEnrollModel]);

  const filteredBankModels = useMemo(() => {
    const models = bankStatus?.models ?? [];
    const q = bankFilter.trim().toLowerCase();
    if (!q) return models;
    return models.filter(
      (m) =>
        m.modelId.toLowerCase().includes(q) ||
        m.displayName.toLowerCase().includes(q) ||
        m.familyName.toLowerCase().includes(q),
    );
  }, [bankStatus, bankFilter]);

  const handleEnrollModel = async () => {
    onError(null);
    onStatus(null);
    setEnrollError(null);
    if (!enrollModelId.trim()) {
      const msg = t("请输入要录入的模型 ID。", "Enter a model ID to enroll.");
      setEnrollError(msg);
      onError(msg);
      return;
    }
    if (!enrollTargetName && (!enrollBaseUrl.trim() || !enrollApiKey.trim())) {
      const msg = t(
        "请选择已保存的官方目标，或填写 Base URL 与 API Key。",
        "Select a saved official target or enter Base URL and API Key.",
      );
      setEnrollError(msg);
      onError(msg);
      return;
    }
    setEnrolling(true);
    try {
      const res = await api.detectorEnroll({
        targetName: enrollTargetName || undefined,
        baseUrl: !enrollTargetName ? enrollBaseUrl.trim() : undefined,
        apiKey: !enrollTargetName ? enrollApiKey.trim() : undefined,
        protocol: enrollProtocol,
        modelId: enrollModelId.trim(),
        family: enrollFamily.trim() || "custom",
        samples: enrollSamples,
        sequenceProtocol: enrollSeqProtocol,
      });
      onBankStatusChange(res.bankStatus);
      onStatus(
        t(
          `成功录入 "${enrollModelId.trim()}"：有效样本 ${res.enrolledSamples} 条（过滤 ${res.rejectedSamples} 条），本地序列库已自动重训！`,
          `Enrolled "${enrollModelId.trim()}" with ${res.enrolledSamples} valid samples (${res.rejectedSamples} rejected); local bank retrained.`,
        ),
        "ok",
      );
    } catch (err) {
      const msg = toErrorMessage(err);
      setEnrollError(msg);
      onError(msg);
    } finally {
      setEnrolling(false);
    }
  };

  const handleExportProfiles = async (customOnly: boolean) => {
    onError(null);
    onStatus(null);
    setBundleFeedback(null);
    try {
      const bundle = await api.exportFingerprints(customOnly);
      const formatted = JSON.stringify(bundle, null, 2);
      setBundleText(formatted);
      const filename = customOnly
        ? "llmcheck-fingerprints-custom-v2.json"
        : "llmcheck-fingerprints-v2.json";
      const bytes = downloadTextFile(
        formatted,
        filename,
        "application/json;charset=utf-8",
      );
      const msg = t(
        `已导出 ${bundle.profiles.length} 个 v2 指纹基线并触发下载（${filename} · ${formatByteSize(bytes)}）。`,
        `Exported ${bundle.profiles.length} v2 fingerprint profile(s) and downloaded ${filename} (${formatByteSize(bytes)}).`,
      );
      setBundleFeedback({ variant: "ok", text: msg });
      onStatus(msg, "ok");
    } catch (err) {
      const msg = toErrorMessage(err);
      setBundleFeedback({ variant: "err", text: msg });
      onError(msg);
    }
  };

  const handleImportProfiles = async () => {
    onError(null);
    onStatus(null);
    setBundleFeedback(null);
    let parsed: ProfileBundle;
    try {
      parsed = JSON.parse(bundleText) as ProfileBundle;
    } catch (err) {
      const msg = t(
        `JSON 格式无效，请检查语法：${toErrorMessage(err)}`,
        `Invalid JSON syntax: ${toErrorMessage(err)}`,
      );
      setBundleFeedback({ variant: "err", text: msg });
      onError(msg);
      return;
    }
    try {
      const res = await api.importFingerprints(parsed);
      const msg = t(
        `成功导入 ${res.imported} 个指纹基线。`,
        `Imported ${res.imported} fingerprint profile(s).`,
      );
      setBundleFeedback({ variant: "ok", text: msg });
      onStatus(msg, "ok");
      onProfilesChanged();
    } catch (err) {
      const msg = toErrorMessage(err);
      setBundleFeedback({ variant: "err", text: msg });
      onError(msg);
    }
  };

  return (
    <div className="bento-stack">
      <section className="card">
        <div className="card-head">
          <div>
            <h2 className="card-title">
              {t(
                `模型指纹参考库 (${bankStatus?.modelCount ?? 0} 个模型)`,
                `Model Fingerprint Bank (${bankStatus?.modelCount ?? 0} models)`,
              )}
            </h2>
            <p className="card-desc">
              {t(
                "一键同步上游开源 90+ 真实模型指纹库（SHA-256 校验），或从官方/可信端点采样录入新发布的私有模型。",
                "Sync the open 90+ real-model fingerprint bank (SHA-256 verified), or enroll newly released / private models.",
              )}
            </p>
          </div>
          {bankStatus && (
            <StatusPill
              label={`${formatStatus(bankStatus.source, locale)} · ${bankStatus.version}`}
              tone={bankStatus.source === "builtin-starter" ? "warn" : "ok"}
            />
          )}
        </div>

        <div className="field-row items-end mb-md">
          <label className="field">
            {t(
              "自定义镜像 / Manifest URL（留空则自动同步最新 lmfpd-data@latest）",
              "Custom Mirror / Manifest URL (leave blank for latest lmfpd-data@latest)",
            )}
            <input
              type="text"
              className="mono"
              autoComplete="off"
              spellCheck={false}
              value={syncManifestUrl}
              onChange={(e) => setSyncManifestUrl(e.target.value)}
              placeholder="https://cdn.jsdelivr.net/npm/lmfpd-data@latest/"
            />
          </label>
          <div className="btn-row mt-0">
            <button
              type="button"
              className="btn btn-primary"
              disabled={syncingBank}
              onClick={() => void onSyncBank(syncManifestUrl)}
            >
              <span>
                {syncingBank
                  ? t("下载并校验 SHA-256 中…", "Syncing & verifying…")
                  : t(
                      "同步 / 更新最新真实指纹库 (90+ 模型)",
                      "Sync / Update Latest Real Bank (90+)",
                    )}
              </span>
            </button>
          </div>
        </div>

        {bankStatus && bankStatus.models.length > 0 && (
          <div className="mb-lg">
            <div className="field-row-search">
              <input
                type="text"
                className="mono"
                autoComplete="off"
                value={bankFilter}
                onChange={(e) => setBankFilter(e.target.value)}
                placeholder={t(
                  `筛选已加载模型（共 ${bankStatus.models.length} 个，如 claude-opus-5.6 / gpt-6 / gemini-4）…`,
                  `Filter ${bankStatus.models.length} loaded models (e.g. claude-opus-5.6, gpt-6, gemini-4)…`,
                )}
              />
              <span className="pill mono">
                {filteredBankModels.length} / {bankStatus.models.length}
              </span>
            </div>
            <div className="table-wrap table-scroll-sm">
              <table className="table">
                <thead>
                  <tr>
                    <th>{t("模型 ID", "Model ID")}</th>
                    <th>{t("家族", "Family")}</th>
                    <th>{t("真实样本数", "Samples")}</th>
                    <th>{t("来源", "Source")}</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredBankModels.length === 0 ? (
                    <tr>
                      <td colSpan={4} className="table-empty-cell">
                        {t(
                          `未找到匹配「${bankFilter.trim()}」的已加载模型`,
                          `No loaded models matching "${bankFilter.trim()}"`,
                        )}
                      </td>
                    </tr>
                  ) : (
                    filteredBankModels.map((m) => (
                      <tr key={`${m.source}-${m.modelId}`}>
                        <td className="mono fw-semibold">{m.modelId}</td>
                        <td className="muted">{m.familyName}</td>
                        <td className="mono">{m.responseCount}</td>
                        <td>
                          <StatusPill
                            label={formatStatus(m.source, locale)}
                            tone={
                              m.source === "builtin-starter" ? "warn" : "ok"
                            }
                          />
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        <div ref={enrollSectionRef} className="section-label">
          <span>
            {t(
              "录入私有 / 新发布模型（官方端点采样）",
              "Enroll Private / New Model (Official Sampling)",
            )}
          </span>
        </div>

        <TargetEndpointFields
          targets={targets}
          targetName={enrollTargetName}
          onTargetNameChange={setEnrollTargetName}
          baseUrl={enrollBaseUrl}
          onBaseUrlChange={setEnrollBaseUrl}
          apiKey={enrollApiKey}
          onApiKeyChange={setEnrollApiKey}
          targetLabel={t("官方/可信采样目标", "Official / Trusted Target")}
          baseUrlLabel="Base URL"
          apiKeyLabel="API Key"
          rightSlot={
            <label className="field">
              {t("接口协议", "Protocol")}
              <select
                value={enrollProtocol}
                onChange={(e) =>
                  setEnrollProtocol(e.target.value as ProtocolId)
                }
              >
                {ALL_PROTOCOLS.map((p) => (
                  <option key={p} value={p}>
                    {formatProtocolLabel(p, locale)}
                  </option>
                ))}
              </select>
            </label>
          }
        />

        <ModelDiscoveryPicker
          targetName={enrollTargetName}
          baseUrl={enrollBaseUrl}
          apiKey={enrollApiKey}
          protocol={enrollProtocol}
          mode="single"
          compact
          selectedModels={enrollModelId.trim() ? [enrollModelId.trim()] : []}
          onSelectSingle={setEnrollModelId}
        />

        <div className="field-row-3 mt-md">
          <label className="field">
            {t("新模型 ID", "Model ID to Enroll")}
            <input
              type="text"
              className="mono"
              autoComplete="off"
              spellCheck={false}
              value={enrollModelId}
              onChange={(e) => setEnrollModelId(e.target.value)}
              placeholder="my-official-model-v1"
            />
          </label>
          <label className="field">
            {t("模型家族", "Family")}
            <input
              type="text"
              className="mono"
              autoComplete="off"
              value={enrollFamily}
              onChange={(e) => setEnrollFamily(e.target.value)}
              placeholder="anthropic-claude"
            />
          </label>
          <label className="field">
            {t("采样数 (3–40)", "Samples (3–40)")}
            <input
              type="number"
              min={3}
              max={40}
              value={enrollSamples}
              onChange={(e) => setEnrollSamples(Number(e.target.value))}
            />
          </label>
        </div>

        <div className="field-row-single">
          <label className="field">
            {t("序列采样协议", "Sequence Protocol")}
            <select
              value={enrollSeqProtocol}
              onChange={(e) =>
                setEnrollSeqProtocol(
                  e.target.value as SequenceChallengeProtocol,
                )
              }
            >
              <option value="adaptive128-v2">
                {formatSequenceProtocol("adaptive128-v2", locale)}
              </option>
              <option value="multilingual-random-v1">
                {formatSequenceProtocol("multilingual-random-v1", locale)}
              </option>
            </select>
          </label>
        </div>

        {enrollError && (
          <div className="inline-feedback">
            <AlertBanner variant="err" onDismiss={() => setEnrollError(null)}>
              {enrollError}
            </AlertBanner>
          </div>
        )}

        <div className="btn-row">
          <button
            type="button"
            className="btn btn-primary"
            disabled={enrolling}
            onClick={() => void handleEnrollModel()}
          >
            <span>
              {enrolling
                ? t("采样并重训中…", "Enrolling & Retraining…")
                : t("采样录入并重训参考库", "Enroll & Retrain Local Bank")}
            </span>
          </button>
        </div>

        {bankStatus && (
          <div className="console-box mt-md">
            {locale === "zh"
              ? "序列指纹检测算法（shared-detector-v2、Top-4 候选精排 v2、多语种 1..355 整数探针协议及 lmfpd-data / tokenizer_bank.json 参考库）改编自开源项目 Ikaleio/dubias (lmfpd, MIT 许可) 与 xqy2006/ModelTrace (MIT 许可)。官方参考库更新通过 jsDelivr / JSDMirror / lm.ikale.io 拉取并执行 SHA-256 校验。"
              : bankStatus.notice.replaceAll("`", "")}
          </div>
        )}
      </section>

      <details className="fold-panel">
        <summary>
          <span>
            {t(
              `高级实验室：7 引擎深度取证基线校准与导入导出（已加载 ${profiles.length} 份基线）`,
              `Advanced Lab: 7-Engine Deep Forensics Baseline Calibration & Bundles (${profiles.length} loaded)`,
            )}
          </span>
          <span className="fold-summary-hint">
            {t("面向研究者与高阶取证用户", "For advanced calibration")}
          </span>
        </summary>
        <div className="fold-panel-body bento-stack">
          <CalibrateBaselineCard
            targets={targets}
            onCalibrated={(msg) => {
              onError(null);
              onStatus(msg, "ok");
              onProfilesChanged();
            }}
            onError={onError}
          />
          <ProfileRegistryCard profiles={profiles} />

          <section className="card">
            <div className="card-head">
              <div>
                <h2 className="card-title">
                  {t(
                    `深度基线包导入与导出（${profiles.length} 份）`,
                    `Forensic Baseline Bundle Import / Export (${profiles.length})`,
                  )}
                </h2>
                <p className="card-desc">
                  {t(
                    "导出或导入包含单 Token 先验、Logprob 分布、分词器差分与量化基线的 JSON 基线包。",
                    "Export or import calibrated forensic profile bundles as JSON.",
                  )}
                </p>
              </div>
              <div className="row row-wrap gap-sm">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => void handleExportProfiles(false)}
                >
                  <Icons.Download size={13} />
                  <span>{t("导出全部 JSON", "Export All")}</span>
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void handleExportProfiles(true)}
                >
                  {t("仅导出自定义", "Custom Only")}
                </button>
                {bundleText.trim() && (
                  <CopyButton
                    text={bundleText}
                    label={t("复制 JSON", "Copy JSON")}
                    copiedLabel={t("已复制", "Copied")}
                    className="btn btn-secondary btn-sm"
                    iconSize={13}
                    onError={() =>
                      setBundleFeedback({
                        variant: "err",
                        text: t(
                          "剪贴板复制失败，请手动选中复制。",
                          "Clipboard copy failed.",
                        ),
                      })
                    }
                  />
                )}
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={!bundleText.trim()}
                  onClick={() => void handleImportProfiles()}
                >
                  {t("导入基线 JSON", "Import JSON")}
                </button>
              </div>
            </div>

            {bundleFeedback && (
              <div className="mb-sm">
                <AlertBanner
                  variant={bundleFeedback.variant}
                  onDismiss={() => setBundleFeedback(null)}
                >
                  {bundleFeedback.text}
                </AlertBanner>
              </div>
            )}

            <textarea
              rows={8}
              className="mono"
              value={bundleText}
              onChange={(e) => setBundleText(e.target.value)}
              placeholder='{"bundleVersion":"2.0.0","exportedAt":"...","profiles":[...]}'
            />
          </section>
        </div>
      </details>
    </div>
  );
}
