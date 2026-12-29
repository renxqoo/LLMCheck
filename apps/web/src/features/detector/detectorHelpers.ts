import type { RunEvent } from "@llmcheck/spec";
import { formatStatus, type Locale } from "../../shared/i18n/index.tsx";
import {
  formatWireInlineMeta,
  localizeStepSummary,
} from "../../shared/live/liveRunState.ts";
import type { AlertVariant } from "../../shared/ui/AlertBanner.tsx";

const FOLLOWUP_REASON_LABELS: Readonly<
  Record<string, readonly [string, string]>
> = {
  insufficient: ["有效样本数不足", "insufficient valid replies"],
  "narrow-margin": [
    "Top-1 与 Top-2 分差偏小",
    "narrow margin between top-1 and top-2",
  ],
  "shared-reference-disagreement": [
    "主副引擎结论存在分歧",
    "primary/supplemental ranker disagreement",
  ],
  "same-family-siblings": [
    "Top-1/Top-2 为同家族相近版本，需第 3 轮精排区分",
    "top candidates are same-family siblings requiring 3rd-round rerank",
  ],
  "substitution-verification": [
    "疑似换模，需第 3 轮精排与概率校准确认",
    "suspected substitution requires 3rd-round calibrated rerank",
  ],
  "low-confidence": ["置信度偏低", "low confidence"],
  "single-sample": ["仅有单轮样本", "single sample only"],
};

export function formatFollowupReasons(
  reasons: readonly string[],
  locale: Locale,
): string {
  return reasons
    .map((reason) => {
      const pair = FOLLOWUP_REASON_LABELS[reason];
      if (!pair) return reason;
      return locale === "zh" ? pair[0] : pair[1];
    })
    .join(locale === "zh" ? "、" : ", ");
}

export function verdictAlertVariant(verdict: string): AlertVariant {
  switch (verdict) {
    case "verified_genuine":
    case "likely_genuine":
      return "ok";
    case "confirmed_tampered_or_substituted":
      return "err";
    case "suspicious":
    case "inconclusive":
      return "warn";
    default:
      return "info";
  }
}

export function formatForensicEvent(ev: RunEvent, locale: Locale): string {
  const zh = locale === "zh";
  switch (ev.type) {
    case "run.started":
      return zh
        ? `▶ 任务已启动：共 ${ev.totalCases} 项取证用例（目标：${ev.targetName}）`
        : `▶ Run started: ${ev.totalCases} forensic case(s) (target: ${ev.targetName})`;
    case "case.started":
      return zh
        ? `• [${ev.protocol}] 启动 ${ev.caseId}（模型：${ev.model}）`
        : `• [${ev.protocol}] Starting ${ev.caseId} (model: ${ev.model})`;
    case "wire.captured": {
      const meta = formatWireInlineMeta(ev, locale);
      return zh ? `  ↳ 请求完成：${meta}` : `  ↳ Wire: ${meta}`;
    }
    case "budget.updated":
      return zh
        ? `  $ 累计估算：$${ev.estimatedCostUsd.toFixed(4)} / $${ev.budgetLimitUsd.toFixed(2)}（${ev.totalTokens} token）`
        : `  $ Budget: $${ev.estimatedCostUsd.toFixed(4)} / $${ev.budgetLimitUsd.toFixed(2)} (${ev.totalTokens} tokens)`;
    case "step.completed":
      return zh
        ? `  ↳ 步骤 ${ev.stepIndex + 1}/${ev.totalSteps}：${localizeStepSummary(ev.summary, locale)}`
        : `  ↳ Step ${ev.stepIndex + 1}/${ev.totalSteps}: ${localizeStepSummary(ev.summary, locale)}`;
    case "case.finished":
      return `[${formatStatus(ev.result.status, locale)}] ${ev.result.caseId} (${Math.round(ev.result.durationMs)}ms)`;
    case "run.completed": {
      const statusText =
        ev.summary.status === "cancelled"
          ? zh
            ? "已取消"
            : "Cancelled"
          : zh
            ? "已完成"
            : "Completed";
      return zh
        ? `■ ${statusText} — 真伪评分 ${ev.summary.scorecard.modelAuthenticity.score}/100 · 估算费用 $${ev.summary.estimatedCostUsd.toFixed(4)}`
        : `■ ${statusText} — Authenticity ${ev.summary.scorecard.modelAuthenticity.score}/100 · Est. $${ev.summary.estimatedCostUsd.toFixed(4)}`;
    }
  }
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val !== null && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function extractCompactSseFrame(
  obj: Record<string, unknown>,
): Record<string, unknown> | null {
  const model = typeof obj.model === "string" ? obj.model : undefined;
  const usage = asRecord(obj.usage);

  // OpenAI Chat Completions chunk
  const choices = Array.isArray(obj.choices) ? obj.choices : null;
  if (choices && choices.length > 0) {
    const first = asRecord(choices[0]);
    const delta = asRecord(first?.delta);
    const content = typeof delta?.content === "string" ? delta.content : "";
    if (content.length > 0 || usage) {
      const compact: Record<string, unknown> = {};
      if (model) compact.model = model;
      if (content.length > 0) {
        compact.choices = [{ index: 0, delta: { content } }];
      }
      if (usage) compact.usage = usage;
      return compact;
    }
    return null;
  }

  // OpenAI Responses API delta / completed
  if (
    obj.type === "response.output_text.delta" &&
    typeof obj.delta === "string" &&
    obj.delta.length > 0
  ) {
    return { type: obj.type, delta: obj.delta };
  }
  if (obj.type === "response.completed" || obj.type === "response.done") {
    const response = asRecord(obj.response);
    if (response) {
      const compactResp: Record<string, unknown> = {};
      if (typeof response.model === "string")
        compactResp.model = response.model;
      if (asRecord(response.usage)) compactResp.usage = response.usage;
      return { type: obj.type, response: compactResp };
    }
  }

  // Anthropic Messages stream
  if (obj.type === "content_block_delta") {
    const delta = asRecord(obj.delta);
    if (
      delta?.type === "text_delta" &&
      typeof delta.text === "string" &&
      delta.text.length > 0
    ) {
      return {
        type: obj.type,
        delta: { type: "text_delta", text: delta.text },
      };
    }
    return null;
  }
  if (obj.type === "message_start" || obj.type === "message_delta") {
    const compact: Record<string, unknown> = { type: obj.type };
    const message = asRecord(obj.message);
    if (message) {
      const m: Record<string, unknown> = {};
      if (typeof message.model === "string") m.model = message.model;
      if (asRecord(message.usage)) m.usage = message.usage;
      compact.message = m;
    }
    if (usage) compact.usage = usage;
    return compact;
  }

  // Gemini SSE candidates
  if (Array.isArray(obj.candidates) || asRecord(obj.usageMetadata)) {
    return obj;
  }

  // Fallback: keep frames with text/output/usage
  if (
    usage ||
    typeof obj.text === "string" ||
    typeof obj.output_text === "string"
  ) {
    return obj;
  }
  return null;
}

/**
 * Compacts bulky raw SSE streams (e.g. reasoning models emitting hundreds of KB
 * of `reasoning_content` frames) before POSTing to `/api/detector/analyze`, while
 * preserving SSE framing (`data:` lines), text deltas, `model`, and `usage`.
 */
export function compactPastedSequenceOutput(rawInput: string): string {
  const trimmed = rawInput.trim();
  if (trimmed.length < 40_000) {
    return trimmed;
  }

  const lines = trimmed.split(/\r?\n/);
  const dataLines = lines
    .map((l) => l.trim())
    .filter((l) => l.startsWith("data:"));
  if (dataLines.length < 2) {
    return trimmed;
  }

  const kept: string[] = [];
  let echoedModel: string | undefined;
  let parsedAny = false;

  for (const line of dataLines) {
    const payload = line.slice(5).trim();
    if (!payload) continue;
    if (payload === "[DONE]") {
      kept.push("data: [DONE]");
      continue;
    }
    try {
      const obj = asRecord(JSON.parse(payload));
      if (!obj) continue;
      parsedAny = true;
      if (!echoedModel && typeof obj.model === "string") {
        echoedModel = obj.model;
      }
      const compact = extractCompactSseFrame(obj);
      if (compact) {
        kept.push(`data: ${JSON.stringify(compact)}`);
      }
    } catch {
      // ignore non-JSON SSE comments or partial frames
    }
  }

  if (!parsedAny || kept.length === 0) {
    return trimmed;
  }

  // Ensure at least 2 `data:` lines so backend still detects format="sse"
  if (kept.length === 1) {
    kept.push(
      echoedModel
        ? `data: ${JSON.stringify({ model: echoedModel })}`
        : "data: [DONE]",
    );
  }

  const compacted = kept.join("\n");
  return compacted.length < trimmed.length ? compacted : trimmed;
}

/**
 * Produces short, non-colliding labels for bar charts so sibling models like
 * `deepseek-v4.1-flash-1214`, `deepseek-v4.1-flash-1017`, and `deepseek-v4.1-flash`
 * stay visually distinct instead of all truncating to `deepseek-v4.1-`.
 */
export function buildUniqueCandidateLabels(
  modelIds: readonly string[],
  maxLength = 12,
): string[] {
  const baseShort = (id: string): string => {
    const stripped = id.replace(/^(claude|anthropic)-/, "");
    return stripped.length <= maxLength
      ? stripped
      : `${stripped.slice(0, maxLength - 1)}…`;
  };

  const initial = modelIds.map(baseShort);
  const counts = new Map<string, number>();
  for (const label of initial) {
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }

  return modelIds.map((id, idx) => {
    const label = initial[idx]!;
    if ((counts.get(label) ?? 0) <= 1) {
      return label;
    }
    const stripped = id.replace(/^(claude|anthropic)-/, "");
    if (stripped.length <= maxLength) {
      return stripped;
    }
    // Preserve distinguishing tail within narrow bar column width (e.g. `…flash-1214`)
    const tailLen = Math.max(6, maxLength - 1);
    return `…${stripped.slice(-tailLen)}`;
  });
}
