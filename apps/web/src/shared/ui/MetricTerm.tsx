import React from "react";
import { useI18n, type Locale } from "../i18n/index.tsx";
import { Icons } from "./Icons.tsx";

export type MetricTermKey =
  | "TTFB"
  | "TTFT"
  | "TTFC"
  | "ITL"
  | "TPOT"
  | "KV"
  | "TPS"
  | "PREFILL"
  | "COST"
  | "FAKE_STREAM"
  | "DRIFT";

interface TermEntry {
  zhTitle: string;
  enTitle: string;
  zhExplain: string;
  enExplain: string;
  zhBenchmark?: string;
  enBenchmark?: string;
}

const TERM_DICTIONARY: Readonly<Record<MetricTermKey, TermEntry>> = {
  TTFB: {
    zhTitle: "首字节延迟 (TTFB)",
    enTitle: "Time to First Byte (TTFB)",
    zhExplain:
      "从发出请求到服务器返回第一个 HTTP 字节的时间，主要反映网络链路与网关排队耗时。",
    enExplain:
      "Time from sending the request to receiving the first HTTP byte. Reflects network and gateway queue overhead.",
    zhBenchmark: "参考：≤ 1.5s 优秀，> 4s 偏慢",
    enBenchmark: "Guide: <= 1.5s fast, > 4s slow",
  },
  TTFT: {
    zhTitle: "首字延迟 (TTFT)",
    enTitle: "Time to First Token (TTFT)",
    zhExplain:
      "从提问到屏幕上蹦出第一个字（含思考 token）的时间，直接决定用户觉得“响应快不快”。",
    enExplain:
      "Time until the first model token arrives (including thinking). Drives perceived responsiveness.",
    zhBenchmark: "参考：≤ 3s 流畅，3–8s 一般，> 8s 明显等待",
    enBenchmark: "Guide: <= 3s responsive, 3-8s moderate, > 8s slow",
  },
  TTFC: {
    zhTitle: "首个正文词延迟 (TTFC)",
    enTitle: "Time to First Content (TTFC)",
    zhExplain: "思考模型完成内部推理后，输出第一个可见正文字符的耗时。",
    enExplain:
      "Time until the first visible answer token appears after reasoning.",
  },
  ITL: {
    zhTitle: "流式出字间隔 (ITL)",
    enTitle: "Inter-Token Latency (ITL)",
    zhExplain:
      "流式吐字时相邻两个数据帧之间的间隔。P95 或最大值越高，用户越容易感到“卡壳停顿”。",
    enExplain:
      "Gap between consecutive streamed chunks. High P95 or max values feel like stuttering pauses.",
    zhBenchmark: "参考：P95 ≤ 1.5s 丝滑，> 2.5s 明显卡顿",
    enBenchmark: "Guide: P95 <= 1.5s smooth, > 2.5s noticeable stalls",
  },
  TPOT: {
    zhTitle: "单字生成耗时 (TPOT)",
    enTitle: "Time Per Output Token (TPOT)",
    zhExplain:
      "平均每生成 1 个输出 token 耗时多少毫秒，越低表示生成越快（例如 20ms ≈ 50 tok/s）。",
    enExplain:
      "Average milliseconds per output token. Lower is faster (e.g. 20ms ~= 50 tok/s).",
  },
  KV: {
    zhTitle: "KV / Prompt 缓存命中",
    enTitle: "KV / Prompt Cache Hit",
    zhExplain:
      "重复长上下文时复用上游已计算的注意力缓存，能显著降低长对话费用并加快首字响应。",
    enExplain:
      "Reuses upstream KV cache on repeated prefixes, lowering input cost and speeding up TTFT.",
    zhBenchmark: "参考：多轮命中 > 50% 省钱效果显著",
    enBenchmark: "Guide: > 50% hit rate saves significant input cost",
  },
  TPS: {
    zhTitle: "解码输出速度 (TPS)",
    enTitle: "Decode Throughput (tok/s)",
    zhExplain:
      "剔除首字等待后，每秒稳定输出多少个 token，反映真实“打字机”速度。",
    enExplain: "Sustained tokens per second after the first token arrives.",
    zhBenchmark: "参考：≥ 30 tok/s 流畅，≤ 12 tok/s 偏慢",
    enBenchmark: "Guide: >= 30 tok/s fast, <= 12 tok/s sluggish",
  },
  PREFILL: {
    zhTitle: "预填充速度 (Prefill TPS)",
    enTitle: "Prefill Throughput",
    zhExplain: "模型消化你输入提示词的速度，输入很长时决定等待首字的时间。",
    enExplain:
      "Speed at which the model ingests input prompt tokens before generating.",
  },
  COST: {
    zhTitle: "估算费用与性价比 (TPS/$)",
    enTitle: "Estimated Cost & TPS/$",
    zhExplain:
      "按官方基准单价换算本次消耗，TPS/$ 表示每花 1 美元可换取的吞吐速度。",
    enExplain:
      "Estimated spend using catalog rates; TPS/$ indicates throughput per dollar.",
  },
  FAKE_STREAM: {
    zhTitle: "真流式 vs 假流式",
    enTitle: "Real vs Fake Streaming",
    zhExplain:
      "部分中转站会把完整回答攒完后一次性吐出（或网关开启了 nginx proxy_buffering），导致首字极慢、无打字机效果。",
    enExplain:
      "Some relays buffer the entire reply and flush it in one burst, ruining interactive streaming.",
  },
  DRIFT: {
    zhTitle: "暗中降级 / 换模监控",
    enTitle: "Silent Downgrade / Drift Watch",
    zhExplain:
      "基于 EWMA + CUSUM 统计学漂移检测，持续比对模型指纹与满血度，防止中转站后期偷偷切弱模型。",
    enExplain:
      "Uses EWMA + CUSUM drift detection to catch silent model swaps or quantization downgrades over time.",
  },
};

export function getMetricTermMeta(term: MetricTermKey, locale: Locale) {
  const entry = TERM_DICTIONARY[term];
  return {
    title: locale === "zh" ? entry.zhTitle : entry.enTitle,
    explain: locale === "zh" ? entry.zhExplain : entry.enExplain,
    benchmark: locale === "zh" ? entry.zhBenchmark : entry.enBenchmark,
  };
}

export interface MetricTermProps {
  term: MetricTermKey;
  label?: React.ReactNode;
}

export function MetricTerm({ term, label }: MetricTermProps) {
  const { locale } = useI18n();
  const meta = getMetricTermMeta(term, locale);
  return (
    <span className="metric-term">
      <span>{label ?? meta.title}</span>
      <span
        className="metric-term-trigger"
        tabIndex={0}
        role="note"
        aria-label={`${meta.title}: ${meta.explain}`}
      >
        <Icons.HelpCircle size={12} />
        <span className="metric-term-popover" role="tooltip">
          <strong>{meta.title}</strong>
          <span>{meta.explain}</span>
          {meta.benchmark && (
            <span className="metric-term-bench">{meta.benchmark}</span>
          )}
        </span>
      </span>
    </span>
  );
}

export function InfoHint({ title, text }: { title?: string; text: string }) {
  return (
    <span
      className="metric-term-trigger"
      tabIndex={0}
      role="note"
      aria-label={title ? `${title}: ${text}` : text}
    >
      <Icons.HelpCircle size={12} />
      <span className="metric-term-popover" role="tooltip">
        {title && <strong>{title}</strong>}
        <span>{text}</span>
      </span>
    </span>
  );
}
