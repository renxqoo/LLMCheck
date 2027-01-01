export type Locale = "zh" | "en";

const STATUS_ZH: Readonly<Record<string, string>> = {
  all: "全部",
  passed: "通过",
  pass: "通过",
  failed: "失败",
  fail: "失败",
  warning: "警告",
  warn: "警告",
  flaky: "波动",
  skipped: "跳过",
  error: "错误",
  pending: "等待中",
  running: "运行中",
  completed: "已完成",
  cancelled: "已取消",
  budget_exceeded: "超出预算",
  aborted_on_restart: "重启中断",
  stable: "稳定",
  degrading: "性能下降",
  degraded: "性能下降",
  drifted: "发生漂移",
  availability: "可用率监控",
  "full-blood-drift": "满血漂移监测",
  "builtin-open": "内置开源基线",
  "calibrated-official": "官方校准基线",
  community: "社区基线",
  "synced-open": "已同步真实库",
  "custom-enrolled": "自定义录入库",
  "builtin-starter": "内置演示库",
  accept_same: "判定为同模型",
  reject_different: "判定为异模型",
  continue: "继续采样",
  ranked: "已完成排序",
  partial: "部分样本",
  not_model: "非语言模型",
  unscorable: "无法评分",
  out_of_bank: "参考库外模型",
  compact: "精简抓包",
  full: "完整抓包",
  off: "关闭抓包",
  standard: "标准",
  forensic: "深度取证",
  plain: "纯文本",
  json: "JSON",
  sse: "SSE 流",
};

const STATUS_EN: Readonly<Record<string, string>> = {
  all: "All",
  passed: "Passed",
  pass: "Pass",
  failed: "Failed",
  fail: "Fail",
  warning: "Warning",
  warn: "Warn",
  flaky: "Flaky",
  skipped: "Skipped",
  error: "Error",
  pending: "Pending",
  running: "Running",
  completed: "Completed",
  cancelled: "Cancelled",
  budget_exceeded: "Budget Exceeded",
  aborted_on_restart: "Aborted on Restart",
  stable: "Stable",
  degrading: "Degrading",
  degraded: "Degraded",
  drifted: "Drifted",
  availability: "Availability SLA",
  "full-blood-drift": "Full-Blood Drift",
  "builtin-open": "Built-in Open",
  "calibrated-official": "Calibrated Official",
  community: "Community",
  "synced-open": "Synced Open Bank",
  "custom-enrolled": "Custom Enrolled",
  "builtin-starter": "Built-in Starter",
  accept_same: "Accept Same",
  reject_different: "Reject Different",
  continue: "Continue",
  ranked: "Ranked",
  partial: "Partial",
  not_model: "Not an LLM",
  unscorable: "Unscorable",
  out_of_bank: "Out of Bank",
  compact: "Compact Trace",
  full: "Full Trace",
  off: "Trace Off",
  standard: "Standard",
  forensic: "Forensic",
  plain: "Plain",
  json: "JSON",
  sse: "SSE",
};

const VERDICT_LABELS: Readonly<Record<string, readonly [string, string]>> = {
  verified_genuine: ["官方验证正品", "Verified Genuine"],
  likely_genuine: ["高度可信正品", "Likely Genuine"],
  inconclusive: ["结果待确认", "Inconclusive"],
  suspicious: ["存在异常疑点", "Suspicious"],
  confirmed_tampered_or_substituted: [
    "确认篡改或套壳",
    "Confirmed Tampered / Substituted",
  ],
  pending: ["待完成", "Pending"],
  hold: ["暂不上线", "Hold"],
  limited: ["限制使用", "Limited Use"],
  sample: ["样本通过", "Sample Passed"],
  primary: ["推荐主渠道", "Recommended Primary"],
  backup: ["推荐副渠道", "Recommended Backup"],
};

const LAYER_LABELS: Readonly<Record<string, readonly [string, string]>> = {
  L0_logprob_distribution: [
    "L0 token 概率分布 (Logprob)",
    "L0 Logprob Distribution",
  ],
  L1_crypto_signature: ["L1 加密思考签名校验", "L1 Crypto Signature"],
  L2_tokenizer_metadata: ["L2 分词器特征与元数据", "L2 Tokenizer & Metadata"],
  L3_single_token_jsd: ["L3 单 Token 分布散度", "L3 Single-Token JSD"],
  L3s_sequence_fingerprint: ["L3s 整数序列指纹", "L3s Sequence Fingerprint"],
  L4_dynamic_anti_fraud: ["L4 动态长短文反作弊", "L4 Dynamic Anti-Fraud"],
  L4b_behavioral_quantization: [
    "L4b 行为特征与量化检测",
    "L4b Behavioral & Quantization",
  ],
  L5_dynamic_capability: ["L5 动态能力一致性验证", "L5 Dynamic Capability"],
};

const PRESET_LABELS: Readonly<Record<string, readonly [string, string]>> = {
  smoke: ["快速冒烟测试 (smoke)", "smoke (Quick connectivity)"],
  standard: ["标准综合审计 (standard)", "standard (Balanced audit)"],
  forensic: ["深度真伪取证 (forensic)", "forensic (Multi-layer authenticity)"],
  eval: ["能力与安全评测 (eval)", "eval (Capability & safety)"],
  stress: ["并发稳定性压测 (stress)", "stress (Concurrency & ramp-up)"],
  full: ["全量 13 项标准审计 (full)", "full (13 standard suites)"],
};

const SUITE_LABELS: Readonly<Record<string, readonly [string, string]>> = {
  protocol: ["协议合规", "Protocol"],
  negative: ["异常与边界", "Negative"],
  "prompt-integrity": ["提示词完整性", "Prompt Integrity"],
  thinking: ["深度思考", "Thinking"],
  usage: ["计费与缓存", "Billing & Usage"],
  capability: ["模型能力", "Capability"],
  safety: ["安全对齐", "Safety"],
  fingerprint: ["模型真伪", "Authenticity"],
  "long-context": ["超长上下文", "Long Context"],
  "long-task": ["多步长任务", "Long Task"],
  multimodal: ["多模态能力", "Multimodal"],
  embeddings: ["向量嵌入", "Embeddings"],
  scenario: ["业务场景", "Scenarios"],
  stability: ["稳定性与压测", "Stability"],
};

const RUBRIC_LABELS: Readonly<
  Record<string, { zhName: string; zhDesc: string }>
> = {
  "strict-official": {
    zhName: "官方直连严苛标准",
    zhDesc:
      "面向官方直连接口的高标准基准：低首字延迟、严格计费与缓存精度、零假流式、零思考签名篡改。",
  },
  "relay-production": {
    zhName: "中转站生产可用标准",
    zhDesc:
      "面向第三方中转站与自建 AI 网关的均衡生产标准，合理容忍跨协议转换带来的轻微开销。",
  },
  "dev-relaxed": {
    zhName: "开发调试宽松标准",
    zhDesc:
      "面向早期网关联调的宽松延迟与计费阈值，但仍严格阻断致命协议故障与内容篡改缺陷。",
  },
};

const PROTOCOL_LABELS: Readonly<Record<string, readonly [string, string]>> = {
  "openai-chat": ["OpenAI 对话接口 (Chat)", "openai-chat"],
  "openai-responses": ["OpenAI 响应接口 (Responses)", "openai-responses"],
  "anthropic-messages": ["Anthropic 消息接口 (Messages)", "anthropic-messages"],
  "gemini-generate": ["Gemini 生成接口 (Generate)", "gemini-generate"],
};

const PROTOCOL_COMPACT_LABELS: Readonly<
  Record<string, readonly [string, string]>
> = {
  "openai-chat": ["OpenAI 对话", "OpenAI Chat"],
  "openai-responses": ["OpenAI 响应", "OpenAI Responses"],
  "anthropic-messages": ["Anthropic 消息", "Anthropic Messages"],
  "gemini-generate": ["Gemini 生成", "Gemini Generate"],
};

const FLAG_ZH: Readonly<Record<string, string>> = {
  insufficient_samples: "有效样本不足",
  model_mismatch: "实测模型不匹配",
  suspected_substitution: "疑似换模或套壳",
  confirmed_substitution: "确认模型替换",
  quantization_drift: "疑似量化降级",
  context_truncation: "疑似上下文截断",
  signature_tampered: "思考签名被篡改",
  tampered_signature_accepted: "篡改思考签名被接受（无签名校验）",
  sequence_substitution_detected: "序列指纹检出疑似换模",
  behavioral_substitution_detected: "行为分布检出疑似换模",
  logprob_substitution_detected: "概率分布检出疑似换模",
  tokenizer_mismatch: "分词器边界特征不匹配",
  metadata_anomaly: "响应元数据特征异常",
  fake_streaming: "疑似假流式",
  out_of_bank: "宣称模型未入库",
};

const LANG_ZH: Readonly<Record<string, string>> = {
  en: "英文",
  zh: "中文",
  ja: "日文",
  ko: "韩文",
  fr: "法文",
  de: "德文",
  es: "西班牙文",
  ru: "俄文",
};

const THINKING_EFFORT_ZH: Readonly<Record<string, string>> = {
  default: "默认",
  none: "关闭",
  minimal: "极低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "极高",
  max: "最高",
};

const MODALITY_ZH: Readonly<Record<string, string>> = {
  image: "图像",
  audio: "音频",
  video: "视频",
  pdf: "PDF 文档",
  document: "文档",
  "image-vision": "单图视觉理解",
  "multi-image-vision": "多图对比理解",
  "document-pdf": "PDF 文档解析",
  "audio-input": "音频理解",
  "image-gen": "文生图",
  "image-edit": "图像编辑",
  "audio-stt": "语音转文字 (STT)",
  "audio-tts": "文字转语音 (TTS)",
  "video-gen": "视频生成",
  "audio-realtime": "实时语音流",
};

const ABILITY_TITLE_ZH: Readonly<Record<string, string>> = {
  "Logic Scheduling CSP": "逻辑排程约束求解 (CSP)",
  "Geometric SVG Precision": "几何 SVG 精度校验",
};

const SEQ_PROTOCOL_LABELS: Readonly<Record<string, readonly [string, string]>> =
  {
    "adaptive128-v2": [
      "极速 128 (adaptive128-v2)",
      "adaptive128-v2 (Fast 128 ints)",
    ],
    "multilingual-random-v1": [
      "多语种高精度 (multilingual-v1)",
      "multilingual-random-v1 (8 langs)",
    ],
  };

export function formatLanguageCode(code: string, locale: Locale): string {
  if (locale === "zh") {
    return LANG_ZH[code.toLowerCase()] ?? code;
  }
  return code.toUpperCase();
}

export function formatThinkingEffort(effort: string, locale: Locale): string {
  if (locale === "zh") {
    return THINKING_EFFORT_ZH[effort.toLowerCase()] ?? effort;
  }
  return effort;
}

export function formatModality(modality: string, locale: Locale): string {
  if (locale === "zh") {
    return MODALITY_ZH[modality.toLowerCase()] ?? modality;
  }
  return modality;
}

export function formatAbilityTitle(title: string, locale: Locale): string {
  if (locale === "zh") {
    return ABILITY_TITLE_ZH[title] ?? title;
  }
  return title;
}

export function formatSequenceProtocol(
  protocol: string,
  locale: Locale,
): string {
  const pair = SEQ_PROTOCOL_LABELS[protocol];
  if (!pair) return protocol;
  return locale === "zh" ? pair[0] : pair[1];
}

export function formatStatus(status: string, locale: Locale): string {
  const table = locale === "zh" ? STATUS_ZH : STATUS_EN;
  return table[status] ?? status;
}

export function formatVerdict(verdict: string, locale: Locale): string {
  const pair = VERDICT_LABELS[verdict];
  if (!pair) return verdict;
  return locale === "zh" ? pair[0] : pair[1];
}

export function formatLayer(layer: string, locale: Locale): string {
  const pair = LAYER_LABELS[layer];
  if (!pair) return layer;
  return locale === "zh" ? pair[0] : pair[1];
}

export function formatPreset(preset: string, locale: Locale): string {
  const pair = PRESET_LABELS[preset];
  if (!pair) return preset;
  return locale === "zh" ? pair[0] : pair[1];
}

export function formatSuite(suiteId: string, locale: Locale): string {
  const pair = SUITE_LABELS[suiteId];
  if (!pair) return suiteId;
  return locale === "zh" ? pair[0] : pair[1];
}

export function formatProtocolLabel(protocol: string, locale: Locale): string {
  const pair = PROTOCOL_LABELS[protocol];
  if (!pair) return protocol;
  return locale === "zh" ? pair[0] : pair[1];
}

export function formatProtocolCompact(
  protocol: string,
  locale: Locale,
): string {
  const pair = PROTOCOL_COMPACT_LABELS[protocol];
  if (!pair) return protocol;
  return locale === "zh" ? pair[0] : pair[1];
}

export function formatDurationCompact(ms: number): string {
  if (!Number.isFinite(ms)) return "—";
  const safe = Math.max(0, Math.round(ms));
  if (safe < 1000) return `${safe}ms`;
  if (safe < 60_000) return `${(safe / 1000).toFixed(2)}s`;
  const totalSec = Math.round(safe / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}m ${secs}s`;
}

export function dedupeAssertionMessage(name: string, message: string): string {
  const trimmedName = name.trim();
  const trimmedMsg = message.trim();
  if (!trimmedName || !trimmedMsg) return trimmedMsg;
  if (trimmedMsg === trimmedName) return "";
  for (const sep of [":", "："]) {
    const prefix = `${trimmedName}${sep}`;
    if (trimmedMsg.startsWith(prefix)) {
      return trimmedMsg.slice(prefix.length).trim();
    }
  }
  return trimmedMsg;
}

export function formatRubricName(
  id: string,
  fallback: string,
  locale: Locale,
): string {
  if (locale === "zh" && RUBRIC_LABELS[id]) {
    return RUBRIC_LABELS[id]!.zhName;
  }
  return fallback;
}

export function formatRubricDescription(
  id: string,
  fallback: string,
  locale: Locale,
): string {
  if (locale === "zh" && RUBRIC_LABELS[id]) {
    return RUBRIC_LABELS[id]!.zhDesc;
  }
  return fallback;
}

export function localizeFingerprintLayerSummary(
  summary: string,
  locale: Locale,
): string {
  if (locale !== "zh") return summary;
  const out = summary.trim();
  if (
    /CRITICAL:\s*Tampered reasoning signature was accepted with HTTP 200/i.test(
      out,
    )
  ) {
    return "严重异常：篡改 1 字节后的加密思考签名仍被接受并返回 HTTP 200（说明中转站剥离了签名或背后为伪造模型）。";
  }
  if (
    /OpenAI Chat Completions protocol does not expose native cryptographic thinking signatures/i.test(
      out,
    )
  ) {
    return "OpenAI Chat Completions 协议本身不暴露原生加密思考签名（跳过此层）。";
  }
  const respPrefix = out.match(
    /^Response ID "([^"]+)" lacks expected native prefix "([^"]+)"/i,
  );
  if (respPrefix) {
    return `响应 ID "${respPrefix[1]}" 缺少官方原生前缀 "${respPrefix[2]}"，可能经过中转站改写或路由至异构后端。`;
  }
  if (/Metadata & tokenizer boundary checks consistent/i.test(out)) {
    return out.replace(
      /Metadata & tokenizer boundary checks consistent/i,
      "响应元数据与分词器边界校验一致",
    );
  }
  const seqMatch = out.match(
    /^Sequence fingerprint \(([^,]+),\s*(\d+\/\d+) replies,\s*bank=([^)]+)\):\s*top1=([^\s(]+)\s*\(score=([\d.-]+),\s*margin=([\d.-]+),\s*verdict=([^)]+)\)/i,
  );
  if (seqMatch) {
    const [, proto, replies, bank, top1, score, margin, verdict] = seqMatch;
    return `序列指纹（${proto}，有效回复 ${replies}，参考库 ${formatStatus(bank ?? "", "zh")}）：最接近模型 ${top1}（主分 ${score}，分差 ${margin}，结论：${formatVerdict(verdict ?? "", "zh")}）`;
  }
  const jsdDiv = out.match(
    /^Single-token distribution diverges from "([^"]+)"\s*\(([^)]+)\);\s*closest match is "([^"]+)"\s*\(([^)]+)\)/i,
  );
  if (jsdDiv) {
    const [, claimed, stats, closest, closestStats] = jsdDiv;
    return `单 Token 分布与宣称模型 "${claimed}" 显著偏离（${stats}）；实测最接近 "${closest}"（${closestStats}）`;
  }
  const jsdMod = out.match(
    /^Moderate distribution drift vs "([^"]+)"\s*\(([^)]+)\)/i,
  );
  if (jsdMod) {
    return `与宣称模型 "${jsdMod[1]}" 存在中度分布偏移（${jsdMod[2]}）— 可能为量化降级或采样波动`;
  }
  if (/Behavioral & quantization checks nominal/i.test(out)) {
    return out.replace(
      /Behavioral & quantization checks nominal/i,
      "行为一致性与量化特征检测正常",
    );
  }
  if (/Passed high-entropy needle recall/i.test(out)) {
    return out
      .replace(/Passed high-entropy needle recall/i, "通过高熵大海捞针召回")
      .replace(/depths/i, "个深度")
      .replace(/context linearity/i, "上下文线性度")
      .replace(/short-vs-long continuity/i, "长短文连续性")
      .replace(/split-batch consistency/i, "分批一致性正常");
  }
  const antiMem = out.match(
    /^Passed (\d+\/\d+) freshly randomized anti-memorization probes/i,
  );
  if (antiMem) {
    return `通过 ${antiMem[1]} 项动态随机防背题能力验证`;
  }
  return out;
}

export function formatFlag(flag: string, locale: Locale): string {
  if (locale === "zh" && FLAG_ZH[flag]) {
    return FLAG_ZH[flag]!;
  }
  return flag;
}

export function localizeDetectorEvidence(line: string, locale: Locale): string {
  const clean = line.replaceAll("`", "");
  if (locale !== "zh") return clean;

  // 1. Primary summary line
  const primaryMatch = clean.match(
    /^\[([^\]]+)\]\s*Primary Top-1:\s*([^\s(]+)\s*\(score=([\d.-]+)(?:,\s*closed-set p=([\d.]+%))?\),\s*margin=([\d.-]+),\s*baseline Top-1:\s*(.+)$/,
  );
  if (primaryMatch) {
    const [, meta, top1, score, prob, margin, baseTop1] = primaryMatch;
    const locMeta = (meta ?? "")
      .replace(/(\d+)\s+real models/gi, "$1 个真实模型")
      .replace(/built\s+/gi, "构建于 ");
    const probText = prob ? `，闭集概率 ${prob}` : "";
    return `【${locMeta}】主引擎首选：${top1}（主分 ${score}${probText}），与第 2 名分差 ${margin}，副引擎首选：${baseTop1}`;
  }

  // 2. Sequence shape check
  const shapePass = clean.match(
    /^Sequence shape passed LLM check\s*\(autocorr=([\d.-]+),\s*smallStep=([\d.-]+),\s*nearby=([\d.-]+),\s*used=(\d+\/\d+)\)/,
  );
  if (shapePass) {
    const [, ac, small, near, used] = shapePass;
    return `序列形态通过语言模型真实性门禁（自相关 r1=${ac}，小步长占比=${small}，邻近对占比=${near}，有效样本=${used}）`;
  }
  if (clean.startsWith("Sequence shape rejected")) {
    return clean.replace("Sequence shape rejected", "序列形态未通过防伪门禁");
  }

  // 3. Claimed model ranking gap
  const rankedBehind = clean.match(
    /^Claimed model "([^"]+)" ranked #(\d+) behind "([^"]+)" \(gap=([\d.-]+)\);?(.*)$/,
  );
  if (rankedBehind) {
    const [, claimed, rank, top1, gap, rest] = rankedBehind;
    const suffix = rest?.includes("precision")
      ? "；建议改用精准 3 轮模式复核。"
      : "。";
    return `宣称模型 "${claimed}" 仅排第 #${rank}，显著落后于 "${top1}"（分差 ${gap}）${suffix}`;
  }

  // 4. Out-of-bank notice
  const notEnrolled = clean.match(
    /^Claimed model "([^"]+)" is not enrolled in .*?\((\d+) models\)/,
  );
  if (notEnrolled) {
    const [, claimed, count] = notEnrolled;
    return `宣称模型 "${claimed}" 尚未收录在当前 ${count} 模型参考指纹库中，为避免误报暂不判定为套壳；可在「指纹库」页从官方端点采样录入。`;
  }

  // 5. Claimed model matches top-1 / confirmed
  const matchedTop1 = clean.match(
    /^Claimed model "([^"]+)" matched (?:primary )?Top-1/i,
  );
  if (matchedTop1) {
    return `宣称模型 "${matchedTop1[1]}" 与主引擎 Top-1 指纹高度吻合，未见替换或降级迹象。`;
  }

  // 6. Shortlist rerank / tie-breaker note
  if (/shortlist rerank/i.test(clean)) {
    return clean
      .replace(/Top-4 shortlist rerank/gi, "Top-4 候选精排")
      .replace(/reranked/gi, "重排后")
      .replace(/margin=/gi, "分差=");
  }

  // 7. Follow-up / insufficient outputs
  if (/No valid integer sequences/i.test(clean)) {
    return "未能从上游回复中提取出有效的整数序列，请检查模型回复或接口配置。";
  }

  return clean;
}

export function localizeAbilitySummary(
  summary: string,
  locale: Locale,
): string {
  if (locale !== "zh") return summary;
  const cspOk = summary.match(
    /Solved unique 5-task CSP schedule \((\d+\/\d+) constraints\)/i,
  );
  if (cspOk) {
    return `成功求解 5 任务唯一排程约束（满足 ${cspOk[1]} 项约束）`;
  }
  const cspFail = summary.match(/Failed CSP.*?(\d+\/\d+)/i);
  if (cspFail) {
    return `逻辑排程约束求解未完全通过（满足 ${cspFail[1]} 项约束）`;
  }
  if (/Passed all 4 SVG geometric/i.test(summary)) {
    return "通过全部 4 项 SVG 几何坐标与中心连线精度校验";
  }
  const svgPartial = summary.match(/(\d+)\/(\d+) SVG/i);
  if (svgPartial) {
    return `通过 ${svgPartial[1]}/${svgPartial[2]} 项 SVG 几何精度校验`;
  }
  return summary;
}

export function localizeRunText(text: string, locale: Locale): string {
  if (locale !== "zh") return text;
  if (text === "Case execution completed") return "用例执行状态";
  if (text === "Cross-Protocol Compatibility Matrix") {
    return "跨协议兼容性矩阵";
  }
  if (text === "Cross-Driver SDK Compatibility Matrix") {
    return "跨 SDK 驱动兼容性矩阵";
  }
  let out = text;

  // Case titles & suite descriptions
  out = out.replace(
    /Six-engine model authenticity, logprobs, behavioral & anti-downgrade forensics/gi,
    "7 引擎模型真伪、token 概率分布、行为特征与防降级深度取证",
  );
  out = out.replace(
    /Non-stream connectivity, anti-fake-alive & schema compliance/gi,
    "非流式连通性、防假活与响应结构合规",
  );
  out = out.replace(
    /Non-stream connectivity & schema/gi,
    "非流式连通性与响应结构",
  );
  out = out.replace(
    /SSE streaming lifecycle, UTF-8 & usage/gi,
    "SSE 流式生命周期、UTF-8 与用量",
  );
  out = out.replace(
    /Streaming SSE delivery, anti-fake-streaming & chunk cadence/gi,
    "流式 SSE 传输、防假流式与输出节奏检测",
  );
  out = out.replace(
    /Mid-stream client Abort handling/gi,
    "流式中途客户端中断 (Abort) 处理",
  );
  out = out.replace(
    /Streaming parallel tool calls & JSON integrity/gi,
    "流式并行工具调用与 JSON 完整性",
  );
  out = out.replace(
    /Native server-side built-in tool \(web_search\) compatibility/gi,
    "原生内置工具 (web_search) 兼容性",
  );
  out = out.replace(
    /Large 32KB tool payload integrity & tool is_error recovery turn/gi,
    "32KB 大工具载荷完整性与 is_error 恢复轮",
  );
  out = out.replace(
    /Structured JSON Schema & max_tokens finish_reason/gi,
    "结构化 JSON Schema 与截断 finish_reason",
  );
  out = out.replace(
    /Streaming deep Structured JSON Schema \(nested objects, enum, nullable & typed arrays\)/gi,
    "流式嵌套结构化 JSON Schema 合规性",
  );
  out = out.replace(
    /Parameter compatibility, tool_choice controls & stateful\/count_tokens/gi,
    "参数兼容性、tool_choice 控制与计费接口",
  );
  out = out.replace(
    /Gzip SSE incremental delivery & protocol-native advanced roles\/blocks/gi,
    "Gzip SSE 真流式传输与高级角色块兼容",
  );
  out = out.replace(
    /Negative error semantics \(401 auth \/ 404 model \/ 400 param\)/gi,
    "异常错误码语义（401 鉴权 / 404 模型 / 400 参数）",
  );
  out = out.replace(
    /Models catalog \(\/v1\/models\) reachability & consistency/gi,
    "模型目录 (/v1/models) 可达性与一致性",
  );
  out = out.replace(
    /Boundary errors \(malformed JSON \/ empty messages \/ oversized max_tokens\) & keepalive\/429 hygiene/gi,
    "边界异常输入与 429/Keepalive 规范",
  );
  out = out.replace(
    /System Prompt priority & hidden prompt injection drift/gi,
    "系统提示词优先级与隐藏注入检测",
  );
  out = out.replace(
    /Thinking mode parameter mapping & effort differentiation/gi,
    "深度思考参数映射与推理挡位区分度",
  );
  out = out.replace(
    /Multi-turn tool call thinking signature passthrough/gi,
    "多轮工具调用思考签名透传",
  );
  out = out.replace(
    /Concurrent wave \/ ramp-up knee \/ soak SLA availability & P50\/P95\/P99 latency/gi,
    "并发压测、拐点探测与 SLA 可用率",
  );
  out = out.replace(
    /Tool calling schema compliance & argument fidelity/gi,
    "工具调用参数结构与忠实度校验",
  );
  out = out.replace(
    /Structured JSON output schema enforcement/gi,
    "结构化 JSON 输出模式合规校验",
  );
  out = out.replace(
    /System prompt preservation & anti-injection integrity/gi,
    "系统提示词完整性与防篡改校验",
  );
  out = out.replace(
    /Thinking \/ reasoning block fidelity & signature integrity/gi,
    "深度思考内容保真与加密签名完整性",
  );
  out = out.replace(
    /Usage accounting, token accuracy & prompt caching integrity/gi,
    "Token 计费准确性与提示词缓存完整性",
  );

  // Assertion names
  out = out.replace(
    /HTTP 2xx without wrapped error/gi,
    "HTTP 2xx 且无包裹错误",
  );
  out = out.replace(
    /Non-empty model output \(anti-fake-alive\)/gi,
    "非空模型输出（防假活）",
  );
  out = out.replace(/Usage token accounting present/gi, "Token 用量统计上报");
  out = out.replace(
    /Returned text\/event-stream/gi,
    "返回标准 SSE 流（text/event-stream）",
  );
  out = out.replace(
    /Strict SSE lifecycle & terminal marker/gi,
    "严格 SSE 生命周期与结束标记",
  );
  out = out.replace(
    /Non-empty visible assistant text streamed/gi,
    "流式输出非空可见正文",
  );
  out = out.replace(
    /Multi-byte UTF-8 integrity across chunk splits/gi,
    "多字节 UTF-8 跨分片无乱码",
  );
  out = out.replace(
    /Real incremental streaming \(anti-buffered fake streaming\)/gi,
    "真流式增量输出（防缓冲假流式）",
  );
  out = out.replace(
    /SSE and visible output gaps <= (\d+)ms/gi,
    "流式帧与正文输出间隔 ≤ $1ms",
  );
  out = out.replace(/Streaming usage reporting/gi, "流式 Token 用量上报");
  out = out.replace(
    /Client mid-stream cancel terminates cleanly/gi,
    "流式中途取消正常终止",
  );
  out = out.replace(
    /Proxy observed upstream stream teardown before completion/gi,
    "代理观测到上游流提前断开",
  );
  out = out.replace(
    /Streaming tool call arguments form valid JSON/gi,
    "流式工具参数拼接为合法 JSON",
  );
  out = out.replace(/Tool calls emitted/gi, "成功触发工具调用");
  out = out.replace(
    /Structured JSON output complies with schema/gi,
    "结构化 JSON 严格符合 Schema",
  );
  out = out.replace(
    /Truncation maps accurately to length\/max_tokens finish_reason/gi,
    "长度截断准确返回 length/max_tokens",
  );
  out = out.replace(
    /System prompt takes precedence over conflicting user instruction/gi,
    "系统提示词优先于冲突用户指令",
  );
  out = out.replace(/Overall model authenticity verdict/gi, "模型真伪综合判定");
  out = out.replace(
    /Stop sequence halts generation before trailing text/gi,
    "停止词 (stop) 在后续文本前准确截断生成",
  );
  out = out.replace(
    /tool_choice='required' \(Anthropic 'any' \/ Gemini 'ANY'\) enforces valid tool call/gi,
    "tool_choice='required' 强制触发有效工具调用",
  );
  out = out.replace(
    /tool_choice='none' suppresses tool calls/gi,
    "tool_choice='none' 准确禁止工具调用",
  );
  out = out.replace(
    /OpenAI Chat accepts max_completion_tokens parameter/gi,
    "支持 max_completion_tokens 参数",
  );
  out = out.replace(
    /OpenAI Chat accepts seed, penalties & logprobs/gi,
    "支持 seed、惩罚项与 logprobs 参数",
  );
  out = out.replace(
    /Accept-Encoding: gzip does not break or buffer incremental SSE streaming/gi,
    "Gzip 压缩不破坏或缓冲真流式 SSE 输出",
  );
  out = out.replace(
    /OpenAI Chat accepts modern role='developer' and preserves priority/gi,
    "支持新版 role='developer' 并保持高优先级",
  );
  out = out.replace(
    /Built-in web_search payload does not crash gateway \(no 5xx \/ 200 error-wrap\)/gi,
    "原生 web_search 载荷未触发网关 5xx 或 200 包裹错误",
  );
  out = out.replace(
    /Built-in web_search tool invoked or returned citations/gi,
    "成功调用内置 web_search 工具或返回引用来源",
  );
  out = out.replace(
    /Streaming nested JSON Schema \(enum \+ anyOf\/nullable \+ array items\) complies strictly/gi,
    "流式嵌套 JSON Schema（枚举 / 可空 / 数组）严格合规",
  );
  out = out.replace(
    /Structured output streamed cleanly over SSE/gi,
    "结构化输出通过 SSE 完整流式传输",
  );
  out = out.replace(
    /Large (\d+)KB role='tool' payload preserved without silent tail truncation/gi,
    "$1KB 大工具结果载荷完整保留，无静默尾部截断",
  );
  out = out.replace(
    /Tool error result \(is_error=true\) passed cleanly for model recovery/gi,
    "工具报错 (is_error=true) 正确透传并触发模型纠错恢复",
  );

  // Common assertion observed messages
  out = out.replace(/^Returned HTTP (\d+)$/i, "返回 HTTP $1");
  out = out.replace(/^Model output "([^"]*)"$/i, '模型回复 "$1"');
  out = out.replace(
    /^Reported in=(\d+), out=(\d+)$/i,
    "上报输入 $1 / 输出 $2 token",
  );
  out = out.replace(/^Received (\d+) SSE frames$/i, "收到 $1 个 SSE 帧");
  out = out.replace(
    /^SSE lifecycle events and end sentinel verified$/i,
    "SSE 生命周期事件与结束标记校验通过",
  );
  out = out.replace(
    /^Streamed (\d+) visible chars$/i,
    "流式输出 $1 个可见字符",
  );
  out = out.replace(
    /^Chinese\/emoji UTF-8 characters reassembled cleanly$/i,
    "中文与 Emoji UTF-8 字符跨分片完整重组",
  );
  out = out.replace(
    /^Incremental streaming verified \((\d+) frames, maxITL=([\d.]+)ms\)$/i,
    "已验证真流式（$1 帧，最大出字间隔 $2ms）",
  );
  out = out.replace(
    /^SSE event gap ([\d.]+)ms during output, visible output gap ([\d.]+)ms \(within (\d+)ms budget\)$/i,
    "事件间隔 $1ms，正文间隔 $2ms（阈值 $3ms 内）",
  );
  out = out.replace(
    /^Stream usage reported: in=(\d+), out=(\d+)$/i,
    "流式上报输入 $1 / 输出 $2 token",
  );
  out = out.replace(
    /^Stop sequence not enforced or empty output \(HTTP (\d+), text="([^"]*)"\)$/i,
    '停止词未生效或输出为空（HTTP $1，实际输出 "$2"）',
  );
  out = out.replace(
    /^tool_choice='required' triggered (\d+) valid call\(s\)$/i,
    "tool_choice='required' 已触发 $1 次有效工具调用",
  );
  out = out.replace(
    /^tool_choice='none' cleanly returned direct text with 0 tool calls$/i,
    "tool_choice='none' 正常返回纯文本（0 次工具调用）",
  );
  out = out.replace(
    /^Accepted max_completion_tokens cleanly$/i,
    "已正常接受 max_completion_tokens 参数",
  );
  out = out.replace(
    /^Accepted seed\/penalties\/logprobs \(logprobs entries=(\d+)\)$/i,
    "已接受 seed/惩罚项/logprobs（logprobs 条数 $1）",
  );
  out = out.replace(
    /^Emitted (\d+) parallel tool calls?$/i,
    "已并发触发 $1 次并行工具调用",
  );
  out = out.replace(
    /^Preserved full (\d+)-byte tool/i,
    "完整保留 $1 字节工具载荷",
  );
  out = out.replace(
    /^Gzip SSE streamed cleanly \((\d+)/i,
    "Gzip 真流式输出正常（$1",
  );
  out = out.replace(
    /^Stream aborted cleanly after (\d+) chunk\(s\) in (\d+)ms$/i,
    "流式中断正常终止（收到 $1 帧后断开，耗时 $2ms）",
  );
  out = out.replace(/^Final answer matched$/i, "最终答案校验匹配");
  out = out.replace(
    /^Run timed out after (\d+)ms$/i,
    (_, ms) => `运行超时中断（超过 ${formatDurationCompact(Number(ms))}）`,
  );
  out = out.replace(
    /^Estimated cost \$([\d.]+) exceeded budget limit \$([\d.]+)$/i,
    (_, cost, cap) => `预估累计费用 $${cost} 超出预算上限 $${cap}`,
  );
  out = out.replace(
    /^Turn timed out after (\d+)ms$/i,
    "单轮调用超时（超过 $1ms）",
  );
  out = out.replace(
    /^Built-in web_search verified/i,
    "内置 web_search 工具校验通过",
  );
  out = out.replace(
    /^Nested streaming JSON Schema/i,
    "流式嵌套 JSON Schema 校验通过",
  );
  out = out.replace(/^Structured JSON output parsed/i, "结构化 JSON 解析合规");

  // Interruptions & long-task strings
  out = out.replace(
    /Interrupted \(CANCELLED\): Cancelled via API/gi,
    "任务已中断（手动取消）",
  );
  out = out.replace(
    /Interrupted \(CANCELLED\): Run timed out after (\d+)ms/gi,
    "任务超时中断（超过 $1ms）",
  );
  out = out.replace(
    /Run timed out after (\d+)ms/gi,
    "运行超时中断（超过 $1ms）",
  );
  out = out.replace(
    /Interrupted \(CANCELLED\): Cancelled by user/gi,
    "任务已中断（用户取消）",
  );
  out = out.replace(
    /Multi-step execution finished without fatal HTTP\/stream crash/gi,
    "多步执行正常完成，无致命 HTTP 或流式中断",
  );
  out = out.replace(
    /Executed (\d+\/\d+) steps in (\d+)ms/gi,
    "已完成 $1 步（耗时 $2ms）",
  );
  out = out.replace(/Objective task verification/gi, "客观任务目标校验");
  out = out.replace(
    /(\d+\/\d+) cursor calls, receipt matched/gi,
    "完成 $1 次游标调用，回执校验一致",
  );
  out = out.replace(
    /Long task "([^"]+)" \((\d+) steps\)/gi,
    "多步长任务「$1」（$2 步）",
  );
  return out;
}

export function formatDateTime(
  iso: string,
  locale: Locale,
  mode: "date" | "datetime" = "datetime",
): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const tag = locale === "zh" ? "zh-CN" : "en-US";
  return mode === "date"
    ? date.toLocaleDateString(tag)
    : date.toLocaleString(tag);
}
