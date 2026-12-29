import React, { useState } from "react";
import {
  ALL_PROTOCOLS,
  type LocalShellCommandOutput,
  type ProtocolId,
  type SequenceChallengeProtocol,
  type SequenceChallengeSet,
} from "@llmcheck/spec";
import { api } from "../../api/index.ts";
import { formatProtocolLabel, useI18n } from "../../shared/i18n/index.tsx";
import { CopyButton, Icons } from "../../shared/ui/index.ts";
import { toErrorMessage } from "../../shared/utils/errors.ts";

interface LocalCliTabProps {
  onError: (message: string | null) => void;
  onHandoffToKeyless?: (
    protocol: SequenceChallengeProtocol,
    claimedModel: string,
  ) => void;
}

export function LocalCliTab({ onError, onHandoffToKeyless }: LocalCliTabProps) {
  const { locale, t } = useI18n();
  const [seqProtocol, setSeqProtocol] =
    useState<SequenceChallengeProtocol>("adaptive128-v2");
  const [challenge, setChallenge] = useState<SequenceChallengeSet | null>(null);
  const [shellKind, setShellKind] = useState<"bash" | "powershell">("bash");
  const [cliBaseUrl, setCliBaseUrl] = useState("");
  const [cliModel, setCliModel] = useState("claude-opus-4-6");
  const [cliProtocol, setCliProtocol] = useState<ProtocolId>("openai-chat");
  const [cliEffort, setCliEffort] = useState<
    "default" | "none" | "low" | "medium" | "high"
  >("default");
  const [cliStream, setCliStream] = useState(true);
  const [cliProbeIdx, setCliProbeIdx] = useState(0);
  const [generatedCmd, setGeneratedCmd] =
    useState<LocalShellCommandOutput | null>(null);

  const handleGenerateChallenge =
    async (): Promise<SequenceChallengeSet | null> => {
      try {
        const res = await api.detectorChallenge(seqProtocol);
        setChallenge(res.challenge);
        setGeneratedCmd(null);
        return res.challenge;
      } catch (err) {
        onError(toErrorMessage(err));
        return null;
      }
    };

  const handleGenerateShellCmd = async () => {
    onError(null);
    let activeChallenge = challenge;
    if (!activeChallenge || activeChallenge.protocol !== seqProtocol) {
      activeChallenge = await handleGenerateChallenge();
      if (!activeChallenge) return;
    }
    const q =
      activeChallenge.questions[cliProbeIdx] ?? activeChallenge.questions[0]!;
    try {
      const res = await api.detectorShellCommand({
        shell: shellKind,
        protocol: cliProtocol,
        baseUrl: cliBaseUrl.trim(),
        model: cliModel.trim(),
        prompt: q.prompt,
        stream: cliStream,
        reasoningEffort: cliEffort,
      });
      setGeneratedCmd(res.command);
    } catch (err) {
      onError(toErrorMessage(err));
    }
  };

  return (
    <div className="bento-2">
      <section className="card">
        <div className="card-head">
          <div>
            <h2 className="card-title">
              {t("本机零密钥命令生成器", "Local Zero-Key Command Generator")}
            </h2>
            <p className="card-desc">
              {t(
                "生成交互式隐藏输入 API Key 的终端命令（不经过页面），运行后把输出贴回「免 Key 盲测」完成分析。",
                "Generates a local shell script with hidden API key prompt; paste its output into Keyless 2+1 to analyze.",
              )}
            </p>
          </div>
          {challenge && (
            <span className="pill mono">
              {t("探针摘要", "hash")} {challenge.challengeHash.slice(0, 12)}
            </span>
          )}
        </div>

        <div className="field-row">
          <label className="field">
            {t("序列探针协议", "Sequence Protocol")}
            <select
              value={seqProtocol}
              onChange={(e) => {
                setSeqProtocol(e.target.value as SequenceChallengeProtocol);
                setChallenge(null);
                setGeneratedCmd(null);
              }}
            >
              <option value="adaptive128-v2">
                {t("极速 128 整数（adaptive128-v2）", "adaptive128-v2")}
              </option>
              <option value="multilingual-random-v1">
                {t(
                  "多语种高精度（multilingual-random-v1）",
                  "multilingual-random-v1",
                )}
              </option>
            </select>
          </label>
          <label className="field">
            {t("终端环境", "Shell")}
            <select
              value={shellKind}
              onChange={(e) =>
                setShellKind(e.target.value as "bash" | "powershell")
              }
            >
              <option value="bash">macOS / Linux (Bash / Zsh)</option>
              <option value="powershell">Windows PowerShell</option>
            </select>
          </label>
        </div>

        <div className="field-row">
          <label className="field">
            {t("接口协议", "Protocol")}
            <select
              value={cliProtocol}
              onChange={(e) => setCliProtocol(e.target.value as ProtocolId)}
            >
              {ALL_PROTOCOLS.map((p) => (
                <option key={p} value={p}>
                  {formatProtocolLabel(p, locale)}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            {t("待测模型 ID", "Model ID")}
            <input
              type="text"
              className="mono"
              autoComplete="off"
              spellCheck={false}
              value={cliModel}
              onChange={(e) => setCliModel(e.target.value)}
              placeholder="claude-opus-4-6"
            />
          </label>
        </div>

        <div className="field-row-single">
          <label className="field">
            {t("目标 API 地址", "Target Base URL")}
            <input
              type="text"
              className="mono"
              autoComplete="off"
              spellCheck={false}
              value={cliBaseUrl}
              onChange={(e) => setCliBaseUrl(e.target.value)}
              placeholder="https://api.vendor.com"
            />
          </label>
        </div>

        <div className="field-row-3">
          <label className="field">
            {t("对应探针序号", "Probe Index")}
            <select
              value={cliProbeIdx}
              onChange={(e) => setCliProbeIdx(Number(e.target.value))}
            >
              <option value={0}>{t("探针 1", "Probe 1")}</option>
              <option value={1}>{t("探针 2", "Probe 2")}</option>
              <option value={2}>
                {t("探针 3 (补测)", "Probe 3 (Follow-up)")}
              </option>
            </select>
          </label>
          <label className="field">
            {t("推理档位", "Reasoning Effort")}
            <select
              value={cliEffort}
              onChange={(e) =>
                setCliEffort(
                  e.target.value as
                    "default" | "none" | "low" | "medium" | "high",
                )
              }
            >
              <option value="default">{t("服务默认", "Default")}</option>
              <option value="none">{t("关闭推理", "None")}</option>
              <option value="low">{t("低推理", "Low")}</option>
              <option value="medium">{t("中推理", "Medium")}</option>
              <option value="high">{t("高推理", "High")}</option>
            </select>
          </label>
          <label className="field">
            {t("响应模式", "Response Mode")}
            <select
              value={cliStream ? "sse" : "json"}
              onChange={(e) => setCliStream(e.target.value === "sse")}
            >
              <option value="sse">{t("SSE 流式输出", "SSE Stream")}</option>
              <option value="json">
                {t("非流式 JSON", "Non-stream JSON")}
              </option>
            </select>
          </label>
        </div>

        <div className="btn-row">
          <button
            type="button"
            className="btn btn-primary"
            disabled={!cliBaseUrl.trim() || !cliModel.trim()}
            onClick={() => void handleGenerateShellCmd()}
          >
            <span>{t("生成本机请求命令", "Generate Local Command")}</span>
            <Icons.ArrowRight size={14} />
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void handleGenerateChallenge()}
          >
            {t("刷新探针集", "Refresh Challenge")}
          </button>
          {(!cliBaseUrl.trim() || !cliModel.trim()) && (
            <span className="form-hint-inline warn">
              {t(
                "请先填写目标 API 地址与模型 ID",
                "Enter target Base URL and model ID first",
              )}
            </span>
          )}
        </div>
      </section>

      <section className="card">
        <div className="card-head">
          <div>
            <h2 className="card-title">
              {t("可复制终端脚本", "Copy-Paste Terminal Script")}
            </h2>
            <p className="card-desc">
              {generatedCmd
                ? locale === "zh"
                  ? "API Key 仅在本机终端隐藏读入并在请求后立即清除。运行后把完整输出贴回「免 Key 盲测」即可分析。"
                  : generatedCmd.notes
                : t(
                    "点击左侧生成命令，在本机运行后将输出贴回「免 Key 盲测」。",
                    "Generate a command on the left, run it locally, then paste output into Keyless 2+1.",
                  )}
            </p>
          </div>
          {generatedCmd && (
            <CopyButton
              text={generatedCmd.command}
              label={t("复制命令", "Copy Command")}
              copiedLabel={t("已复制！", "Copied!")}
              className="btn btn-secondary btn-sm"
              iconSize={14}
              onError={() =>
                onError(
                  t(
                    "剪贴板复制失败，请手动选中复制。",
                    "Clipboard copy failed.",
                  ),
                )
              }
            />
          )}
        </div>
        <textarea
          readOnly
          rows={15}
          spellCheck={false}
          className="mono"
          value={generatedCmd?.command ?? ""}
          placeholder={t(
            "# 点击左侧「生成本机请求命令」后将在此显示脚本…",
            "# Generated curl / PowerShell command will appear here...",
          )}
        />
        {onHandoffToKeyless && (
          <div className="btn-row">
            <button
              type="button"
              className={generatedCmd ? "btn btn-primary" : "btn btn-secondary"}
              onClick={() => onHandoffToKeyless(seqProtocol, cliModel.trim())}
            >
              <span>
                {t("去免 Key 盲测粘贴结果", "Paste Output in Keyless 2+1")}
              </span>
              <Icons.ArrowRight size={14} />
            </button>
          </div>
        )}
      </section>
    </div>
  );
}
