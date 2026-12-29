export type ReportLocale = "en" | "zh";

export function normalizeReportLocale(raw?: string | null): ReportLocale {
  return raw?.toLowerCase().startsWith("zh") ? "zh" : "en";
}

const STATUS_MAP_ZH: Readonly<Record<string, string>> = {
  passed: "通过",
  pass: "通过",
  failed: "失败",
  fail: "失败",
  warning: "警告",
  warn: "警告",
  flaky: "波动",
  skipped: "跳过",
  error: "错误",
  completed: "已完成",
  running: "运行中",
  pending: "等待中",
  cancelled: "已取消",
  budget_exceeded: "超出预算",
  aborted_on_restart: "重启中断",
  compact: "精简抓包",
  full: "完整抓包",
  off: "关闭抓包",
};

const VERDICT_MAP_ZH: Readonly<Record<string, string>> = {
  verified_genuine: "官方验证正品",
  likely_genuine: "高度可信正品",
  inconclusive: "结果待确认",
  suspicious: "存在异常疑点",
  confirmed_tampered_or_substituted: "确认篡改或套壳",
};

const VERDICT_MAP_EN: Readonly<Record<string, string>> = {
  verified_genuine: "Verified Genuine",
  likely_genuine: "Likely Genuine",
  inconclusive: "Inconclusive",
  suspicious: "Suspicious",
  confirmed_tampered_or_substituted: "Confirmed Tampered / Substituted",
};

const LAYER_MAP_ZH: Readonly<Record<string, string>> = {
  L0_logprob_distribution: "L0 token 概率分布",
  L1_crypto_signature: "L1 加密思考签名",
  L2_tokenizer_metadata: "L2 分词器与元数据",
  L3_single_token_jsd: "L3 单 token 分布散度",
  L3s_sequence_fingerprint: "L3s 整数序列指纹",
  L4_dynamic_anti_fraud: "L4 动态反作弊校验",
  L4b_behavioral_quantization: "L4b 行为与量化检测",
  L5_dynamic_capability: "L5 动态能力验证",
};

const RUBRIC_MAP_ZH: Readonly<Record<string, { name: string; desc: string }>> =
  {
    "strict-official": {
      name: "官方直连严苛标准",
      desc: "适用于官方直连接口的高标准基准：低首字延迟、严格计费与缓存精度、零假流式、零思考签名篡改。",
    },
    "relay-production": {
      name: "中转站生产可用标准",
      desc: "面向第三方中转站与自建 AI 网关的均衡生产标准，合理容忍跨协议转换带来的轻微开销。",
    },
    "dev-relaxed": {
      name: "开发调试宽松标准",
      desc: "面向联调与早期网关排查的宽松延迟与计费阈值，但仍阻断致命协议故障与内容篡改缺陷。",
    },
  };

export function reportStatusLabel(
  status: string,
  locale: ReportLocale,
): string {
  if (locale === "zh") {
    return STATUS_MAP_ZH[status.toLowerCase()] ?? status;
  }
  return status.toUpperCase();
}

export function reportVerdictLabel(
  verdict: string,
  locale: ReportLocale,
): string {
  if (locale === "zh") {
    return VERDICT_MAP_ZH[verdict] ?? verdict;
  }
  return VERDICT_MAP_EN[verdict] ?? verdict;
}

export function reportLayerLabel(layer: string, locale: ReportLocale): string {
  if (locale === "zh") {
    return LAYER_MAP_ZH[layer] ?? layer;
  }
  return layer;
}

export function reportRubricName(
  id: string,
  fallback: string,
  locale: ReportLocale,
): string {
  return locale === "zh" ? (RUBRIC_MAP_ZH[id]?.name ?? fallback) : fallback;
}

export function reportRubricDesc(
  id: string,
  fallback: string,
  locale: ReportLocale,
): string {
  return locale === "zh" ? (RUBRIC_MAP_ZH[id]?.desc ?? fallback) : fallback;
}

export function localizeReportText(text: string, locale: ReportLocale): string {
  if (locale !== "zh") return text;
  if (text === "Case execution completed") return "用例执行状态";
  return text
    .replace(
      /Six-engine model authenticity, logprobs, behavioral & anti-downgrade forensics/gi,
      "7 引擎模型真伪、token 概率分布、行为特征与防降级深度取证",
    )
    .replace(
      /Interrupted \(CANCELLED\): Cancelled via API/gi,
      "任务已中断（手动取消）",
    )
    .replace(
      /Interrupted \(CANCELLED\): Cancelled by user/gi,
      "任务已中断（用户取消）",
    )
    .replace(
      /Interrupted \(CANCELLED\): Run timed out after (\d+)ms/gi,
      "任务超时中断（超过 $1ms）",
    );
}
