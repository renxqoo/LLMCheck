import React, { useState } from "react";
import {
  ALL_PROTOCOLS,
  type ProtocolId,
  type TargetSummary,
} from "@llmcheck/spec";
import { api } from "../../api/index.ts";
import { formatProtocolLabel, useI18n } from "../../shared/i18n/index.tsx";
import {
  Icons,
  ModelDiscoveryPicker,
  PillSwitch,
  resolveSelectedTargetName,
  TargetEndpointFields,
} from "../../shared/ui/index.ts";
import { toErrorMessage } from "../../shared/utils/errors.ts";

interface CalibrateBaselineCardProps {
  targets: TargetSummary[];
  onCalibrated: (message: string) => void;
  onError: (message: string | null) => void;
}

export function CalibrateBaselineCard({
  targets,
  onCalibrated,
  onError,
}: CalibrateBaselineCardProps) {
  const { locale, t } = useI18n();
  const [calTarget, setCalTarget] = useState(targets[0]?.name ?? "");
  const [calBaseUrl, setCalBaseUrl] = useState("");
  const [calApiKey, setCalApiKey] = useState("");
  const [calProtocol, setCalProtocol] = useState<ProtocolId>("openai-chat");
  const [calModel, setCalModel] = useState("");
  const [calFamily, setCalFamily] = useState("claude");
  const [calSamples, setCalSamples] = useState(8);
  const [calLogprobs, setCalLogprobs] = useState(true);
  const [calBehavioral, setCalBehavioral] = useState(true);
  const [calQuant, setCalQuant] = useState(true);
  const [calibrating, setCalibrating] = useState(false);

  const effectiveTargetName = resolveSelectedTargetName(calTarget, targets);
  const hasEndpoint =
    Boolean(effectiveTargetName) ||
    (Boolean(calBaseUrl.trim()) && Boolean(calApiKey.trim()));

  const handleCalibrate = async () => {
    onError(null);
    if (!hasEndpoint || !calModel.trim()) {
      onError(
        t(
          "请选择已保存的官方目标或填写 Base URL 与 API Key，并填写模型 ID。",
          "Select a saved target or enter Base URL & API Key, plus a model ID to calibrate.",
        ),
      );
      return;
    }
    setCalibrating(true);
    try {
      const res = await api.calibrateFingerprint({
        targetName: effectiveTargetName || undefined,
        baseUrl: !effectiveTargetName ? calBaseUrl.trim() : undefined,
        apiKey: !effectiveTargetName ? calApiKey.trim() : undefined,
        protocol: calProtocol,
        modelId: calModel.trim(),
        family: calFamily.trim() || "custom",
        samplesPerCell: calSamples,
        includeLogprobs: calLogprobs,
        includeBehavioral: calBehavioral,
        includeQuantization: calQuant,
      });
      setCalModel("");
      onCalibrated(
        t(
          `已完成 ${res.profile.modelId} 的官方 v2 指纹基线校准。`,
          `Calibrated official v2 profile for ${res.profile.modelId}.`,
        ),
      );
    } catch (err) {
      onError(toErrorMessage(err));
    } finally {
      setCalibrating(false);
    }
  };

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2 className="card-title">
            {t("官方 v2 指纹基线校准", "Calibrate Official v2 Baseline")}
          </h2>
          <p className="card-desc">
            {t(
              "直接对接官方 API 采集 Logprob 先验、12 维分词器向量与行为量化基线，大幅提升真伪判别准确率。",
              "Capture ground-truth logprob priors, 12D tokenizer deltas, and behavioral baselines directly from an official endpoint.",
            )}
          </p>
        </div>
      </div>

      <TargetEndpointFields
        targets={targets}
        targetName={calTarget}
        onTargetNameChange={setCalTarget}
        baseUrl={calBaseUrl}
        onBaseUrlChange={setCalBaseUrl}
        apiKey={calApiKey}
        onApiKeyChange={setCalApiKey}
        targetLabel={t("官方目标", "Official Target")}
        baseUrlLabel={t("官方 Base URL", "Official Base URL")}
        apiKeyLabel="API Key"
        rightSlot={
          <label className="field">
            {t("协议", "Protocol")}
            <select
              value={calProtocol}
              onChange={(e) => setCalProtocol(e.target.value as ProtocolId)}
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
        targetName={effectiveTargetName}
        baseUrl={!effectiveTargetName ? calBaseUrl : ""}
        apiKey={!effectiveTargetName ? calApiKey : ""}
        protocol={calProtocol}
        mode="single"
        compact
        selectedModels={calModel.trim() ? [calModel.trim()] : []}
        onSelectSingle={setCalModel}
      />

      <div className="field-row-3 mt-md">
        <label className="field">
          {t("模型 ID", "Model ID")}
          <input
            type="text"
            className="mono"
            placeholder="claude-opus-4-6"
            value={calModel}
            onChange={(e) => setCalModel(e.target.value)}
          />
        </label>
        <label className="field">
          {t("模型家族", "Family")}
          <input
            type="text"
            className="mono"
            placeholder="claude"
            value={calFamily}
            onChange={(e) => setCalFamily(e.target.value)}
          />
        </label>
        <label className="field">
          {t("每探针采样数", "Samples / Cell")}
          <input
            type="number"
            min={3}
            max={50}
            value={calSamples}
            onChange={(e) => setCalSamples(Number(e.target.value))}
          />
        </label>
      </div>

      <div className="row row-wrap gap-lg mt-xs">
        <PillSwitch
          checked={calLogprobs}
          onChange={setCalLogprobs}
          label={t("Logprob 先验", "Logprob Priors")}
        />
        <PillSwitch
          checked={calBehavioral}
          onChange={setCalBehavioral}
          label={t("行为特征向量", "Behavioral Vector")}
        />
        <PillSwitch
          checked={calQuant}
          onChange={setCalQuant}
          label={t("量化一致性基线", "Quantization Baseline")}
        />
      </div>

      <div className="btn-row">
        <button
          type="button"
          className="btn btn-primary"
          disabled={calibrating || !hasEndpoint || !calModel.trim()}
          onClick={() => void handleCalibrate()}
        >
          <span>
            {calibrating
              ? t("正在校准…", "Calibrating…")
              : t("开始官方校准", "Calibrate Official Profile")}
          </span>
          {!calibrating && <Icons.ArrowRight size={14} />}
        </button>
      </div>
    </section>
  );
}
