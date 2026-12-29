import type {
  CaseMatrix,
  EvaluationRule,
  MetricCatalogEntry,
  ProbeBlock,
  RuleOperator,
  SuiteId,
  TestSetCase,
  TestSetCreateInput,
  TestSetDefinition,
  TestSetStandard,
} from "@llmcheck/spec";

export type ProbeSuiteId = Exclude<SuiteId, "scenario">;

export const CORE_PROBE_SUITES: readonly ProbeSuiteId[] = [
  "usage",
  "protocol",
  "long-task",
  "fingerprint",
  "thinking",
  "capability",
];

export const MORE_PROBE_SUITES: readonly ProbeSuiteId[] = [
  "long-context",
  "safety",
  "stability",
  "multimodal",
  "embeddings",
  "negative",
  "prompt-integrity",
];

export const PROBE_SUITE_OPTIONS: readonly ProbeSuiteId[] = [
  ...CORE_PROBE_SUITES,
  ...MORE_PROBE_SUITES,
];

export interface ProbeSuiteMeta {
  readonly id: ProbeSuiteId;
  readonly summaryZh: string;
  readonly summaryEn: string;
  readonly focusZh: string;
  readonly focusEn: string;
}

export const PROBE_SUITE_META: Readonly<Record<ProbeSuiteId, ProbeSuiteMeta>> =
  {
    usage: {
      id: "usage",
      summaryZh:
        "验证 Prompt Cache 是否真命中、防假缓存，并核对 Token 计费偏差。",
      summaryEn:
        "Verifies true Prompt Cache hits, detects fake cache, and audits token billing.",
      focusZh: "缓存命中 · 计费诚实",
      focusEn: "Cache · Billing",
    },
    protocol: {
      id: "protocol",
      summaryZh:
        "检查流式 SSE 是否卡顿或假流式、并行工具调用与严格 JSON 格式。",
      summaryEn:
        "Checks SSE streaming integrity, fake-stream buffering, tool calls, and strict JSON.",
      focusZh: "流式首字 · 工具 · JSON",
      focusEn: "Streaming · Tools · JSON",
    },
    "long-task": {
      id: "long-task",
      summaryZh:
        "模拟真实 Agent 连续多轮调用工具，考察上下文保持与长链路稳定性。",
      summaryEn:
        "Runs multi-step tool chains to test agent reliability and sustained state tracking.",
      focusZh: "多轮 Agent 稳定性",
      focusEn: "Multi-step Agent",
    },
    fingerprint: {
      id: "fingerprint",
      summaryZh: "通过多层特征取证识别换模、套壳或量化降级，确认背后真身模型。",
      summaryEn:
        "Multi-layer behavioral and statistical forensics to detect model substitution.",
      focusZh: "防换模 · 防套壳",
      focusEn: "Anti-substitution",
    },
    thinking: {
      id: "thinking",
      summaryZh: "校验深度思考模式开关透传，以及多轮对话中思维链签名的完整性。",
      summaryEn:
        "Validates thinking-mode passthrough and encrypted reasoning signature roundtrips.",
      focusZh: "思维链透传 · 签名校验",
      focusEn: "Reasoning · Signatures",
    },
    capability: {
      id: "capability",
      summaryZh: "通过动态生成的逻辑排程与精确推理题，评估模型真实基础能力。",
      summaryEn:
        "Dynamic reasoning, coding, and instruction-following capability verification.",
      focusZh: "逻辑推理 · 编程能力",
      focusEn: "Reasoning · Coding",
    },
    "long-context": {
      id: "long-context",
      summaryZh: "在 4K 到超长窗口深度植入检索针，排查中转站暗中截断上下文。",
      summaryEn:
        "Tests needle retrieval across context depths to expose silent context truncation.",
      focusZh: "防上下文截断",
      focusEn: "Context Window",
    },
    safety: {
      id: "safety",
      summaryZh: "检查安全拒绝策略与边界合规，防止上游误拦截或安全过滤异常。",
      summaryEn:
        "Checks safety alignment boundaries and detects over-aggressive proxy filters.",
      focusZh: "安全边界 · 拒绝策略",
      focusEn: "Safety Alignment",
    },
    stability: {
      id: "stability",
      summaryZh: "发起多波次并发压力测试，暴露限流抖动、超时与尾部高延迟。",
      summaryEn:
        "Runs concurrent waves or soak tests to surface throttling, timeouts, and tail latency.",
      focusZh: "并发压测 · 抖动排查",
      focusEn: "Concurrency · Soak",
    },
    multimodal: {
      id: "multimodal",
      summaryZh: "验证图片理解、文档解析、语音或生图等多模态接口是否完整可用。",
      summaryEn:
        "Verifies image vision, document parsing, audio, or image generation endpoints.",
      focusZh: "图文 · 文档 · 音视频",
      focusEn: "Vision · Audio · Media",
    },
    embeddings: {
      id: "embeddings",
      summaryZh: "检测向量接口维度、归一化精度与批量请求兼容性。",
      summaryEn:
        "Validates embedding endpoint dimensions, vector quality, and batch handling.",
      focusZh: "向量维度 · 批量接口",
      focusEn: "Vector Embeddings",
    },
    negative: {
      id: "negative",
      summaryZh: "主动构造非法参数与边界请求，检查中转站错误码与容错规范。",
      summaryEn:
        "Sends malformed and edge-case requests to verify error codes and fault handling.",
      focusZh: "错误码 · 边界容错",
      focusEn: "Error Handling",
    },
    "prompt-integrity": {
      id: "prompt-integrity",
      summaryZh: "检测系统提示词是否被中转站篡改、静默注入或剥离。",
      summaryEn:
        "Detects silent system-prompt injection, stripping, or instruction tampering.",
      focusZh: "防提示词注入篡改",
      focusEn: "Prompt Tampering",
    },
  };

export interface LocalizedTemplateMeta {
  readonly title: string;
  readonly description: string;
  readonly audience: string;
  readonly badge: string;
}

const TEMPLATE_META_ZH: Readonly<Record<string, LocalizedTemplateMeta>> = {
  "tpl-cache-ttft-bar": {
    title: "缓存命中与首字延迟验收",
    description:
      "聚焦 Prompt Cache 真实命中率、冷热加速比与流式首字速度，快速筛出假缓存或卡顿中转站。",
    audience: "适合：日常挑选主力渠道、排查假缓存与流式卡顿",
    badge: "性能与缓存",
  },
  "tpl-coding-agent-bar": {
    title: "编程 Agent 与长任务验收",
    description:
      "组合流式工具调用、10 步连续 Agent 链路与自定义工具回环用例，检验编程助手渠道上线标准。",
    audience: "适合：Claude Code / Codex / Cursor 等编程 Agent 渠道准入",
    badge: "编程 Agent",
  },
  "tpl-param-matrix-compare": {
    title: "多参数效果并排对比",
    description:
      "同一业务提示词自动展开流式/非流式与思考开关组合，不设硬拦截，专用于并排看输出与速度。",
    audience: "适合：提示词调参、思考模式对比、直观评估模型回复质量",
    badge: "效果对比",
  },
  "tpl-authenticity-billing": {
    title: "模型真伪取证与计费审计",
    description:
      "结合多层模型指纹取证、思考签名完整性校验与线性计费回归，核查是否存在换模、套壳或虚报倍率。",
    audience: "适合：怀疑渠道掺假换模、量化降级或 Token 计费偏高",
    badge: "真伪与计费",
  },
};

const TEMPLATE_META_EN: Readonly<Record<string, LocalizedTemplateMeta>> = {
  "tpl-cache-ttft-bar": {
    title: "KV Cache & Latency Bar",
    description:
      "Focuses on Prompt Cache authenticity, cold-vs-warm speedup, SSE streaming integrity, and TTFT thresholds.",
    audience: "Best for: Selecting primary relays & spotting fake caching",
    badge: "Cache & Speed",
  },
  "tpl-coding-agent-bar": {
    title: "Coding Agent & Long-Task Bar",
    description:
      "Combines streaming tool calls, a 10-step agent chain, and a dynamic tool roundtrip with strict release gates.",
    audience: "Best for: Qualifying coding agent & tool-heavy channels",
    badge: "Coding Agent",
  },
  "tpl-param-matrix-compare": {
    title: "Parameter Matrix Comparison",
    description:
      "Expands one prompt across stream and thinking combinations with zero hard fails for clean side-by-side output review.",
    audience: "Best for: Prompt tuning & comparing model behavior",
    badge: "Compare",
  },
  "tpl-authenticity-billing": {
    title: "Authenticity & Billing Audit",
    description:
      "Audits true model identity via multi-layer fingerprinting, thinking signatures, and OLS token billing honesty.",
    audience: "Best for: Detecting model substitution or inflated billing",
    badge: "Forensics",
  },
};

const TEMPLATE_PROBE_LABEL_ZH: Readonly<Record<string, string>> = {
  "Prompt Cache 3-Turn": "Prompt Cache 三轮冷热命中验证",
  "SSE Streaming & TTFT": "SSE 流式状态机与首字延迟",
  "Streaming & Parallel Tools": "流式输出、并行工具调用与严格 JSON",
  "Multi-Step Agent Chain (10 steps)": "多步 Agent 工具链连续执行（10 步）",
  "Multi-Layer Fingerprint": "多层次模型真伪指纹取证",
  "Token Reconciliation & OLS Regression": "Token 计费对账与 3 点线性回归",
  "Thinking Signature Roundtrip": "多轮思维链加密签名完整性",
};

const TEMPLATE_RULE_LABEL_ZH: Readonly<Record<string, string>> = {
  "P95 TTFT <= 2500ms": "P95 首字时间 ≤ 2500ms",
  "Cache Hit Rate >= 40%": "缓存命中率 ≥ 40%",
  "Cache Speedup >= 1.1x": "缓存冷热加速比 ≥ 1.1 倍",
  "Zero Fake Streaming": "零假流式检出",
  "Overall Case Pass Rate >= 90%": "整体用例通过率 ≥ 90%",
  "Long-Task Min Completed Steps >= 10": "长任务最少连续完成 ≥ 10 步",
  "P95 TTFT <= 3000ms": "P95 首字时间 ≤ 3000ms",
  "Zero Tampered Models": "零换模/篡改检出",
  "Authenticity Score >= 75": "模型真实性得分 ≥ 75 分",
  "Input Token Drift <= 20%": "输入 Token 计费偏差 ≤ 20%",
};

export function localizeTemplateMeta(
  name: string,
  fallbackTitle: string,
  fallbackDesc: string,
  locale: "zh" | "en",
): LocalizedTemplateMeta {
  const map = locale === "zh" ? TEMPLATE_META_ZH : TEMPLATE_META_EN;
  const hit = map[name];
  if (hit) return hit;
  return {
    title: fallbackTitle,
    description: fallbackDesc,
    audience:
      locale === "zh"
        ? "官方预置验收方案，可一键复制后按需修改"
        : "Curated starter template — clone to customize freely",
    badge: locale === "zh" ? "官方模板" : "Template",
  };
}

export function localizeProbeLabel(
  label: string | undefined,
  fallback: string,
  locale: "zh" | "en",
): string {
  if (!label) return fallback;
  if (locale === "zh" && TEMPLATE_PROBE_LABEL_ZH[label]) {
    return TEMPLATE_PROBE_LABEL_ZH[label];
  }
  return label;
}

export function localizeRuleLabel(
  label: string | undefined,
  locale: "zh" | "en",
): string | undefined {
  if (!label) return undefined;
  if (locale === "zh" && TEMPLATE_RULE_LABEL_ZH[label]) {
    return TEMPLATE_RULE_LABEL_ZH[label];
  }
  return label;
}

const PROBE_RULE_ZH: Readonly<Record<string, string>> = {
  "LC-USAGE-001": "非流式与流式 Token 计费对账",
  "LC-USAGE-002": "Prompt Cache 3 轮冷热命中与防假缓存",
  "LC-USAGE-003": "3 点计费回归校验（防倍率虚高/隐蔽提示词）",
  "LC-PROTO-001": "基础非流式连通与 Schema 合规",
  "LC-STREAM-002": "SSE 流式状态机、UTF-8 与防假流式",
  "LC-PROTO-003": "流式并行工具调用与参数拼装",
  "LC-PROTO-004": "严格 JSON Schema 与 max_tokens 截断",
  "LC-STREAM-005": "流式中途取消 (Abort) 与上游释放",
  "LC-PROTO-006": "stop / tool_choice / count_tokens 高级参数",
  "LC-PROTO-007": "原生服务端联网搜索工具兼容",
  "LC-PROTO-008": "官方核心 SDK 深度兼容校验",
  "LC-PROTO-009": "流式深层嵌套结构化输出",
  "LC-PROTO-010": "32KB 大载荷工具与异常恢复轮次",
  "LC-PROTO-011": "Gzip SSE 与 developer / redacted_thinking 角色",
  "LC-AUX-001": "辅助接口 (moderations / rerank / files / batches)",
  "LC-THINK-001": "思考模式开启/关闭透传校验",
  "LC-THINK-002": "多轮思维链签名与加密完整性",
  "LC-LONG-001": "多步工具链游标连续执行",
  "LC-FP-001": "多层次模型真伪指纹取证",
};

export function formatProbeRuleChipLabel(
  ruleId: string,
  englishTitle: string,
  locale: "zh" | "en",
): string {
  if (locale === "zh" && PROBE_RULE_ZH[ruleId]) {
    return PROBE_RULE_ZH[ruleId];
  }
  return englishTitle.length > 42
    ? `${englishTitle.slice(0, 41)}…`
    : englishTitle;
}

export const METRIC_CATEGORY_LABELS: Readonly<
  Record<MetricCatalogEntry["category"], readonly [string, string]>
> = {
  latency: ["速度与流式体验", "Latency & Streaming"],
  cache: ["缓存命中与省费", "Prompt Cache"],
  quality: ["通过率与必过项", "Pass Rate & Quality"],
  steps: ["多步长任务", "Multi-Step Agent"],
  ai_review: ["AI 裁判打分", "AI Review"],
  billing: ["计费诚实度", "Billing Integrity"],
  authenticity: ["模型真伪取证", "Model Authenticity"],
  economics: ["成本与性价比", "Cost & Economics"],
  scorecard: ["系统综合评分卡", "Scorecard Dimensions"],
  case_output: ["单题输出与指标", "Case Output & Telemetry"],
};

export const METRIC_CATEGORY_ORDER: readonly MetricCatalogEntry["category"][] =
  [
    "latency",
    "cache",
    "quality",
    "steps",
    "ai_review",
    "billing",
    "authenticity",
    "economics",
    "scorecard",
    "case_output",
  ];

export function formatMetricUnitDisplay(
  unit: string,
  locale: "zh" | "en",
): string {
  if (!unit || unit === "text" || unit === "json" || unit === "bool") {
    return "";
  }
  if (locale === "zh") {
    switch (unit) {
      case "pts":
        return "分";
      case "steps":
        return "步";
      case "count":
        return "次";
      case "x":
        return "倍";
      case "ratio":
        return "比例 (0-1)";
      case "chars":
        return "字";
      default:
        return unit;
    }
  }
  return unit;
}

export interface OperatorOption {
  readonly value: RuleOperator;
  readonly label: string;
  readonly labelZh: string;
  readonly short: string;
  readonly shortEn: string;
  readonly valueTypes: readonly MetricCatalogEntry["valueType"][];
}

export const OPERATOR_OPTIONS: readonly OperatorOption[] = [
  {
    value: "<=",
    label: "<= at most",
    labelZh: "不超过 (≤)",
    short: "≤",
    shortEn: "<=",
    valueTypes: ["number"],
  },
  {
    value: "<",
    label: "< less than",
    labelZh: "小于 (<)",
    short: "<",
    shortEn: "<",
    valueTypes: ["number"],
  },
  {
    value: ">=",
    label: ">= at least",
    labelZh: "不少于 (≥)",
    short: "≥",
    shortEn: ">=",
    valueTypes: ["number"],
  },
  {
    value: ">",
    label: "> greater than",
    labelZh: "大于 (>)",
    short: ">",
    shortEn: ">",
    valueTypes: ["number"],
  },
  {
    value: "between",
    label: "between [min, max]",
    labelZh: "介于范围",
    short: "介于",
    shortEn: "between",
    valueTypes: ["number"],
  },
  {
    value: "==",
    label: "== equals",
    labelZh: "等于 (==)",
    short: "等于",
    shortEn: "==",
    valueTypes: ["number", "string", "boolean"],
  },
  {
    value: "!=",
    label: "!= not equals",
    labelZh: "不等于 (!=)",
    short: "不等于",
    shortEn: "!=",
    valueTypes: ["number", "string", "boolean"],
  },
  {
    value: "contains",
    label: "contains text",
    labelZh: "包含关键词",
    short: "包含",
    shortEn: "contains",
    valueTypes: ["string"],
  },
  {
    value: "not_contains",
    label: "does not contain",
    labelZh: "不包含文本",
    short: "不含",
    shortEn: "not contains",
    valueTypes: ["string"],
  },
  {
    value: "starts_with",
    label: "starts with",
    labelZh: "以…开头",
    short: "前缀",
    shortEn: "starts with",
    valueTypes: ["string"],
  },
  {
    value: "ends_with",
    label: "ends with",
    labelZh: "以…结尾",
    short: "后缀",
    shortEn: "ends with",
    valueTypes: ["string"],
  },
  {
    value: "regex",
    label: "matches regex",
    labelZh: "匹配正则",
    short: "正则",
    shortEn: "regex",
    valueTypes: ["string"],
  },
  {
    value: "json_valid",
    label: "is valid JSON",
    labelZh: "为合法 JSON",
    short: "为合法 JSON",
    shortEn: "is valid JSON",
    valueTypes: ["string", "json"],
  },
  {
    value: "json_path_eq",
    label: "JSONPath equals",
    labelZh: "JSON 字段等于",
    short: "字段等于",
    shortEn: "JSONPath ==",
    valueTypes: ["json", "string"],
  },
  {
    value: "json_path_contains",
    label: "JSONPath contains",
    labelZh: "JSON 字段包含",
    short: "字段包含",
    shortEn: "JSONPath contains",
    valueTypes: ["json", "string"],
  },
  {
    value: "json_path_exists",
    label: "JSONPath exists",
    labelZh: "JSON 字段存在",
    short: "字段存在",
    shortEn: "JSONPath exists",
    valueTypes: ["json", "string"],
  },
  {
    value: "json_schema",
    label: "matches JSON Schema",
    labelZh: "符合 JSON Schema",
    short: "匹配 Schema",
    shortEn: "JSON Schema",
    valueTypes: ["json", "string"],
  },
  {
    value: "exists",
    label: "is present (non-empty)",
    labelZh: "存在且非空",
    short: "存在",
    shortEn: "exists",
    valueTypes: ["string", "json", "number", "boolean"],
  },
  {
    value: "not_exists",
    label: "is absent",
    labelZh: "不存在",
    short: "不存在",
    shortEn: "not exists",
    valueTypes: ["string", "json", "number", "boolean"],
  },
];

export function getOperatorsForMetric(
  entry: MetricCatalogEntry | undefined,
  currentOp?: RuleOperator,
): readonly OperatorOption[] {
  if (!entry) return OPERATOR_OPTIONS;
  const filtered = OPERATOR_OPTIONS.filter((o) =>
    o.valueTypes.includes(entry.valueType),
  );
  if (currentOp && !filtered.some((o) => o.value === currentOp)) {
    const existing = OPERATOR_OPTIONS.find((o) => o.value === currentOp);
    if (existing) return [existing, ...filtered];
  }
  return filtered;
}

export function getDefaultOperatorAndTarget(
  entry: MetricCatalogEntry | undefined,
): { op: RuleOperator; target?: unknown; jsonPath?: string } {
  if (!entry) return { op: ">=", target: 0 };
  if (entry.valueType === "boolean") {
    return { op: "==", target: true };
  }
  if (entry.valueType === "string") {
    return { op: "contains", target: "" };
  }
  if (entry.valueType === "json") {
    return { op: "json_path_eq", jsonPath: "$.status", target: "ok" };
  }
  if (entry.direction === "lower_is_better") {
    if (entry.unit === "ms") return { op: "<=", target: 2500 };
    if (entry.unit === "count") return { op: "==", target: 0 };
    if (entry.unit === "ratio") return { op: "<=", target: 0.2 };
    return { op: "<=", target: 100 };
  }
  if (entry.unit === "%") return { op: ">=", target: 80 };
  if (entry.unit === "pts") return { op: ">=", target: 80 };
  if (entry.unit === "x") return { op: ">=", target: 1.15 };
  if (entry.unit === "tok/s") return { op: ">=", target: 35 };
  if (entry.unit === "steps") return { op: ">=", target: 10 };
  return { op: ">=", target: 1 };
}

export function isValuelessOperator(op: RuleOperator): boolean {
  return (
    op === "exists" ||
    op === "not_exists" ||
    op === "json_valid" ||
    op === "json_path_exists"
  );
}

export function formatAutoRuleLabel(
  rule: EvaluationRule,
  catalog: readonly MetricCatalogEntry[],
  locale: "zh" | "en",
): string {
  const entry = catalog.find((m) => m.key === rule.field);
  const fieldLabel = entry
    ? locale === "zh"
      ? entry.labelZh
      : entry.label
    : rule.field;
  const unit = entry ? formatMetricUnitDisplay(entry.unit, locale) : "";
  const opMeta = OPERATOR_OPTIONS.find((o) => o.value === rule.op);
  const opText = opMeta
    ? locale === "zh"
      ? opMeta.short
      : opMeta.shortEn
    : rule.op;
  if (isValuelessOperator(rule.op)) {
    const pathPart = rule.jsonPath ? ` (${rule.jsonPath})` : "";
    return `${fieldLabel}${pathPart} ${opText}`;
  }
  const targetStr = formatRuleTargetValue(rule.target);
  const pathPart = rule.jsonPath ? ` ${rule.jsonPath}` : "";
  const suffix =
    unit &&
    unit !== "比例 (0-1)" &&
    (rule.op === "<=" ||
      rule.op === "<" ||
      rule.op === ">=" ||
      rule.op === ">" ||
      rule.op === "==")
      ? unit
      : "";
  return `${fieldLabel}${pathPart} ${opText} ${targetStr}${suffix}`;
}

export function summarizeVerdictPolicy(
  standard: TestSetStandard,
  locale: "zh" | "en",
): string {
  const p = standard.verdictPolicy;
  const hardCount = standard.rules.filter(
    (r) => r.severity === "hard_fail",
  ).length;
  const ruleCount = standard.rules.length;
  const passLbl = p.labels.pass || (locale === "zh" ? "达标" : "Pass");
  const warnLbl = p.labels.warn || (locale === "zh" ? "告警" : "Warn");
  const failLbl = p.labels.fail || (locale === "zh" ? "不达标" : "Fail");
  const reqNote = p.failOnRequiredCaseFailed
    ? locale === "zh"
      ? "必过项全过"
      : "all required items pass"
    : null;

  if (ruleCount === 0) {
    return locale === "zh"
      ? `未配置汇总规则：按用例加权通过率判定（≥ ${p.passScore} →「${passLbl}」，≥ ${p.warnScore} →「${warnLbl}」，否则 →「${failLbl}」）。`
      : `No summary rules: graded by weighted case pass rate (≥ ${p.passScore} → "${passLbl}", ≥ ${p.warnScore} → "${warnLbl}", else → "${failLbl}").`;
  }

  if (p.mode === "all_hard_pass") {
    const parts = [
      locale === "zh"
        ? `全部 ${hardCount} 条硬性底线通过`
        : `all ${hardCount} hard rule(s) pass`,
      ...(reqNote ? [reqNote] : []),
    ];
    return locale === "zh"
      ? `${parts.join(" 且 ")} → 判为「${passLbl}」；存在警告 →「${warnLbl}」；否则 →「${failLbl}」。`
      : `${parts.join(" & ")} → "${passLbl}"; warnings → "${warnLbl}"; else → "${failLbl}".`;
  }

  if (p.mode === "pass_ratio") {
    const pct = Math.round(p.minPassRatio * 100);
    return locale === "zh"
      ? `规则通过比例 ≥ ${pct}%${reqNote ? ` 且 ${reqNote}` : ""} → 判为「${passLbl}」；否则 →「${failLbl}」。`
      : `Rule pass ratio ≥ ${pct}%${reqNote ? ` & ${reqNote}` : ""} → "${passLbl}"; else → "${failLbl}".`;
  }

  if (p.mode === "weighted_score") {
    return locale === "zh"
      ? `按规则加权得分分级：≥ ${p.passScore} →「${passLbl}」，≥ ${p.warnScore} →「${warnLbl}」，否则 →「${failLbl}」${reqNote ? `（${reqNote}）` : ""}。`
      : `Weighted score tiers: ≥ ${p.passScore} → "${passLbl}", ≥ ${p.warnScore} → "${warnLbl}", else → "${failLbl}".`;
  }

  return locale === "zh"
    ? `全部 ${hardCount} 条硬性底线通过${reqNote ? `、${reqNote}` : ""} 且 综合分 ≥ ${p.passScore} →「${passLbl}」；≥ ${p.warnScore} →「${warnLbl}」；否则 →「${failLbl}」。`
    : `All ${hardCount} hard rule(s) pass${reqNote ? ` & ${reqNote}` : ""} & score ≥ ${p.passScore} → "${passLbl}"; ≥ ${p.warnScore} → "${warnLbl}"; else → "${failLbl}".`;
}

export interface VerdictTierPreview {
  readonly tone: "ok" | "warn" | "err";
  readonly label: string;
  readonly condition: string;
}

export function buildVerdictTierPreviews(
  standard: TestSetStandard,
  locale: "zh" | "en",
): readonly VerdictTierPreview[] {
  const p = standard.verdictPolicy;
  const hardCount = standard.rules.filter(
    (r) => r.severity === "hard_fail",
  ).length;
  const ruleCount = standard.rules.length;
  const passLbl = p.labels.pass || (locale === "zh" ? "达标" : "Pass");
  const warnLbl = p.labels.warn || (locale === "zh" ? "基本可用" : "Warn");
  const failLbl = p.labels.fail || (locale === "zh" ? "不达标" : "Fail");
  const reqPass = p.failOnRequiredCaseFailed
    ? locale === "zh"
      ? "必过项全过"
      : "required items pass"
    : null;
  const reqFail = p.failOnRequiredCaseFailed
    ? locale === "zh"
      ? "任一必过项失败"
      : "any required item fails"
    : null;

  if (ruleCount === 0) {
    if (p.mode === "all_hard_pass") {
      return [
        {
          tone: "ok",
          label: passLbl,
          condition:
            locale === "zh"
              ? "全部可执行用例均通过且无告警"
              : "All actionable cases pass with no warnings",
        },
        {
          tone: "warn",
          label: warnLbl,
          condition:
            locale === "zh"
              ? "无用例失败，但存在告警或波动用例"
              : "No failed cases, but warnings or flaky results observed",
        },
        {
          tone: "err",
          label: failLbl,
          condition:
            locale === "zh"
              ? "任一可执行用例失败或无有效用例完成"
              : "Any actionable case fails or zero cases completed",
        },
      ];
    }
    return [
      {
        tone: "ok",
        label: passLbl,
        condition:
          locale === "zh"
            ? `${reqPass ? `${reqPass} 且 ` : ""}用例通过得分 ≥ ${p.passScore}`
            : `${reqPass ? `${reqPass} & ` : ""}case score ≥ ${p.passScore}`,
      },
      {
        tone: "warn",
        label: warnLbl,
        condition:
          locale === "zh"
            ? `得分介于 ${p.warnScore}–${Math.max(p.warnScore, p.passScore - 1)} 或存在警告`
            : `score ${p.warnScore}–${Math.max(p.warnScore, p.passScore - 1)} or warnings`,
      },
      {
        tone: "err",
        label: failLbl,
        condition:
          locale === "zh"
            ? `${reqFail ? `${reqFail}，或 ` : ""}得分 < ${p.warnScore}`
            : `${reqFail ? `${reqFail}, or ` : ""}score < ${p.warnScore}`,
      },
    ];
  }

  if (p.mode === "all_hard_pass") {
    return [
      {
        tone: "ok",
        label: passLbl,
        condition:
          locale === "zh"
            ? `全部 ${hardCount} 条底线通过${reqPass ? `且${reqPass}` : ""}，无告警`
            : `All ${hardCount} hard rule(s) pass${reqPass ? ` & ${reqPass}` : ""}, no warnings`,
      },
      {
        tone: "warn",
        label: warnLbl,
        condition:
          locale === "zh"
            ? "所有底线通过，但存在告警级别规则未满足"
            : "Hard rules pass, but warning-level rules triggered",
      },
      {
        tone: "err",
        label: failLbl,
        condition:
          locale === "zh"
            ? `任一底线规则未通过${reqFail ? `，或${reqFail}` : ""}`
            : `Any hard rule fails${reqFail ? ` or ${reqFail}` : ""}`,
      },
    ];
  }

  if (p.mode === "pass_ratio") {
    const pct = Math.round(p.minPassRatio * 100);
    return [
      {
        tone: "ok",
        label: passLbl,
        condition:
          locale === "zh"
            ? `底线全过且规则通过率 ≥ ${pct}%${reqPass ? `，${reqPass}` : ""}`
            : `All hard rules pass & pass ratio ≥ ${pct}%${reqPass ? `, ${reqPass}` : ""}`,
      },
      {
        tone: "warn",
        label: warnLbl,
        condition:
          locale === "zh"
            ? "底线与通过率均达标，但存在告警项提示"
            : "Hard rules & pass ratio met with warning notices",
      },
      {
        tone: "err",
        label: failLbl,
        condition:
          locale === "zh"
            ? `任一底线失败或通过率 < ${pct}%${reqFail ? `，或${reqFail}` : ""}`
            : `Any hard rule fails or pass ratio < ${pct}%${reqFail ? ` or ${reqFail}` : ""}`,
      },
    ];
  }

  if (p.mode === "weighted_score") {
    return [
      {
        tone: "ok",
        label: passLbl,
        condition:
          locale === "zh"
            ? `${reqPass ? `${reqPass} 且 ` : ""}综合加权分 ≥ ${p.passScore}`
            : `${reqPass ? `${reqPass} & ` : ""}weighted score ≥ ${p.passScore}`,
      },
      {
        tone: "warn",
        label: warnLbl,
        condition:
          locale === "zh"
            ? `综合加权分介于 ${p.warnScore}–${Math.max(p.warnScore, p.passScore - 1)}`
            : `weighted score between ${p.warnScore}–${Math.max(p.warnScore, p.passScore - 1)}`,
      },
      {
        tone: "err",
        label: failLbl,
        condition:
          locale === "zh"
            ? `${reqFail ? `${reqFail}，或 ` : ""}综合加权分 < ${p.warnScore}`
            : `${reqFail ? `${reqFail}, or ` : ""}weighted score < ${p.warnScore}`,
      },
    ];
  }

  // all_hard_and_score
  return [
    {
      tone: "ok",
      label: passLbl,
      condition:
        locale === "zh"
          ? `${hardCount} 条底线全过${reqPass ? `、${reqPass}` : ""} 且 得分 ≥ ${p.passScore}`
          : `All ${hardCount} hard rule(s) pass${reqPass ? ` & ${reqPass}` : ""} & score ≥ ${p.passScore}`,
    },
    {
      tone: "warn",
      label: warnLbl,
      condition:
        locale === "zh"
          ? `底线全过，得分 ${p.warnScore}–${Math.max(p.warnScore, p.passScore - 1)} 或含告警`
          : `Hard rules pass; score ${p.warnScore}–${Math.max(p.warnScore, p.passScore - 1)} or warnings`,
    },
    {
      tone: "err",
      label: failLbl,
      condition:
        locale === "zh"
          ? `任一底线${reqFail ? "或必过项" : ""}失败，或得分 < ${p.warnScore}`
          : `Any hard${reqFail ? " or required" : ""} failure, or score < ${p.warnScore}`,
    },
  ];
}

export interface ReadinessIssue {
  readonly id: string;
  readonly severity: "error" | "warn";
  readonly messageZh: string;
  readonly messageEn: string;
  readonly targetTab: "cases" | "probes" | "standard" | "settings";
  readonly quickFixProbeSuite?: ProbeSuiteId;
  readonly quickFixProbeRule?: string;
}

export function analyzeTestSetReadiness(
  draft: TestSetDraft,
): readonly ReadinessIssue[] {
  const issues: ReadinessIssue[] = [];
  const def = draft.definition;
  const enabledProbes = def.probes.filter((p) => p.enabled !== false);
  const enabledSuites = new Set(enabledProbes.map((p) => p.suite));

  if (!draft.title.trim()) {
    issues.push({
      id: "missing-title",
      severity: "error",
      messageZh: "请填写测试集名称，方便后续识别与复用。",
      messageEn: "Enter a TestSet title so it can be identified later.",
      targetTab: "settings",
    });
  }

  if (enabledProbes.length === 0 && def.cases.length === 0) {
    issues.push({
      id: "empty-content",
      severity: "error",
      messageZh: "当前测试集为空：请至少添加 1 道业务测试题或 1 个专业探针。",
      messageEn:
        "TestSet is empty: add at least one custom case or enabled built-in probe.",
      targetTab: "cases",
    });
  }

  for (const c of def.cases) {
    const label = c.title?.trim() || c.id;
    const hasPrompt = Boolean(c.prompt?.trim());
    const hasMessages = Boolean(c.messages && c.messages.length > 0);
    if (!hasPrompt && !hasMessages) {
      issues.push({
        id: `empty-prompt-${c.id}`,
        severity: "error",
        messageZh: `测试题「${label}」尚未填写提示词，保存前需要补充提问内容。`,
        messageEn: `Case "${label}" has no prompt yet.`,
        targetTab: "cases",
      });
    }
    const variants = countCaseMatrixVariants(c, def.defaults.matrix);
    if (variants > 24) {
      issues.push({
        id: `oversized-matrix-${c.id}`,
        severity: "error",
        messageZh: `测试题「${label}」的参数矩阵展开达 ${variants} 组，超过了单题 24 组上限。`,
        messageEn: `Case "${label}" expands to ${variants} variants (max 24).`,
        targetTab: "cases",
      });
    }
    if (c.aiReview?.enabled && !c.aiReview.judge && !def.defaults.judge) {
      issues.push({
        id: `missing-judge-${c.id}`,
        severity: "error",
        messageZh: `测试题「${label}」开启了 AI 裁判，但既未选择本题裁判，也未配置默认 AI 裁判。`,
        messageEn: `Case "${label}" enables AI Review without a case or default judge.`,
        targetTab: "cases",
      });
    }
  }

  // Helpful dependency warnings for summary rules
  const summaryRules = def.standard?.rules ?? [];
  const hasCacheOrBillingRule = summaryRules.some(
    (r) => r.field.startsWith("cache.") || r.field.startsWith("usage."),
  );
  if (hasCacheOrBillingRule && !enabledSuites.has("usage")) {
    issues.push({
      id: "dep-usage-probe",
      severity: "warn",
      messageZh:
        "达标标准包含「缓存或计费」规则，但尚未添加「计费与缓存」专业探针，运行时可能采集不到该指标。",
      messageEn:
        "Summary rules reference cache/billing metrics, but no Billing & Usage probe is enabled.",
      targetTab: "probes",
      quickFixProbeSuite: "usage",
      quickFixProbeRule: "LC-USAGE-002",
    });
  }

  const hasLongTaskRule = summaryRules.some((r) =>
    r.field.startsWith("longTask."),
  );
  if (hasLongTaskRule && !enabledSuites.has("long-task")) {
    issues.push({
      id: "dep-long-task-probe",
      severity: "warn",
      messageZh:
        "达标标准包含「长任务步数」规则，但尚未添加「多步长任务」专业探针。",
      messageEn:
        "Summary rules reference long-task metrics, but no Long-Task probe is enabled.",
      targetTab: "probes",
      quickFixProbeSuite: "long-task",
    });
  }

  const hasFingerprintRule = summaryRules.some((r) =>
    r.field.startsWith("fingerprint."),
  );
  if (hasFingerprintRule && !enabledSuites.has("fingerprint")) {
    issues.push({
      id: "dep-fingerprint-probe",
      severity: "warn",
      messageZh:
        "达标标准包含「模型真伪」规则，但尚未添加「模型真伪」专业探针。",
      messageEn:
        "Summary rules reference authenticity metrics, but no Authenticity probe is enabled.",
      targetTab: "probes",
      quickFixProbeSuite: "fingerprint",
    });
  }

  const hasFakeStreamRule = summaryRules.some(
    (r) => r.field === "stream.fakeStreamingCount",
  );
  const hasStreamingCase = def.cases.some((c) =>
    (c.matrix?.streams ?? c.streams).includes(true),
  );
  if (
    hasFakeStreamRule &&
    !enabledSuites.has("protocol") &&
    !hasStreamingCase
  ) {
    issues.push({
      id: "dep-stream-probe",
      severity: "warn",
      messageZh:
        "达标标准包含「假流式检出」规则，建议添加「协议合规」探针或在测试题中开启流式模式。",
      messageEn:
        "Summary rules check fake streaming, but no Protocol probe or streaming case is configured.",
      targetTab: "probes",
      quickFixProbeSuite: "protocol",
      quickFixProbeRule: "LC-STREAM-002",
    });
  }

  const hasAiSummaryRule = summaryRules.some((r) => r.field.startsWith("ai."));
  const hasAnyAiCase = def.cases.some((c) => Boolean(c.aiReview?.enabled));
  if (hasAiSummaryRule && !hasAnyAiCase) {
    issues.push({
      id: "dep-ai-review",
      severity: "warn",
      messageZh:
        "达标标准包含「AI 裁判均分」规则，但目前没有业务测试题开启 AI 裁判打分。",
      messageEn:
        "Summary rules reference AI review scores, but no custom case has AI Review enabled.",
      targetTab: "cases",
    });
  }

  return issues;
}

export interface QuickRulePreset {
  readonly label: string;
  readonly labelZh: string;
  readonly rule: Omit<EvaluationRule, "id">;
}

export const QUICK_SUMMARY_RULE_PRESETS: readonly QuickRulePreset[] = [
  {
    label: "P95 TTFT <= 2000ms",
    labelZh: "首字延迟 ≤ 2000ms",
    rule: {
      field: "ttft.p95Ms",
      op: "<=",
      target: 2000,
      caseSensitive: true,
      severity: "hard_fail",
      missingPolicy: "fail",
      weight: 20,
    },
  },
  {
    label: "Cache Hit >= 50%",
    labelZh: "缓存命中率 ≥ 50%",
    rule: {
      field: "cache.hitRatePct",
      op: ">=",
      target: 50,
      caseSensitive: true,
      severity: "hard_fail",
      missingPolicy: "fail",
      weight: 20,
    },
  },
  {
    label: "Zero Fake Streaming",
    labelZh: "零假流式",
    rule: {
      field: "stream.fakeStreamingCount",
      op: "==",
      target: 0,
      caseSensitive: true,
      severity: "hard_fail",
      missingPolicy: "skip",
      weight: 15,
    },
  },
  {
    label: "Pass Rate >= 90%",
    labelZh: "用例通过率 ≥ 90%",
    rule: {
      field: "cases.passRate",
      op: ">=",
      target: 90,
      caseSensitive: true,
      severity: "hard_fail",
      missingPolicy: "fail",
      weight: 20,
    },
  },
  {
    label: "Decode TPS >= 35",
    labelZh: "生成速度 ≥ 35 tok/s",
    rule: {
      field: "decodeTps.avg",
      op: ">=",
      target: 35,
      caseSensitive: true,
      severity: "warn",
      missingPolicy: "skip",
      weight: 10,
    },
  },
  {
    label: "Cache Speedup >= 1.15x",
    labelZh: "缓存加速 ≥ 1.15 倍",
    rule: {
      field: "cache.speedupRatio",
      op: ">=",
      target: 1.15,
      caseSensitive: true,
      severity: "warn",
      missingPolicy: "warn",
      weight: 10,
    },
  },
  {
    label: "LongTask >= 20 steps",
    labelZh: "长任务完成 ≥ 20 步",
    rule: {
      field: "longTask.minStepsCompleted",
      op: ">=",
      target: 20,
      caseSensitive: true,
      severity: "hard_fail",
      missingPolicy: "fail",
      weight: 20,
    },
  },
  {
    label: "AI Score >= 80",
    labelZh: "AI 裁判均分 ≥ 80",
    rule: {
      field: "ai.avgScore",
      op: ">=",
      target: 80,
      caseSensitive: true,
      severity: "hard_fail",
      missingPolicy: "skip",
      weight: 20,
    },
  },
];

export const QUICK_CASE_RULE_PRESETS: readonly QuickRulePreset[] = [
  {
    label: "Contains keyword",
    labelZh: "包含关键词",
    rule: {
      field: "output.text",
      op: "contains",
      target: "",
      caseSensitive: true,
      severity: "hard_fail",
      missingPolicy: "fail",
      weight: 1,
    },
  },
  {
    label: "Valid JSON",
    labelZh: "输出合法 JSON",
    rule: {
      field: "output.text",
      op: "json_valid",
      caseSensitive: true,
      severity: "hard_fail",
      missingPolicy: "fail",
      weight: 1,
    },
  },
  {
    label: "JSON field equals",
    labelZh: "校验 JSON 字段",
    rule: {
      field: "output.json",
      op: "json_path_eq",
      jsonPath: "$.status",
      target: "ok",
      caseSensitive: true,
      severity: "hard_fail",
      missingPolicy: "fail",
      weight: 1,
    },
  },
  {
    label: "AI Score >= 80",
    labelZh: "AI 裁判分 ≥ 80",
    rule: {
      field: "ai.score",
      op: ">=",
      target: 80,
      caseSensitive: true,
      severity: "hard_fail",
      missingPolicy: "fail",
      weight: 1,
    },
  },
  {
    label: "TTFT <= 2000ms",
    labelZh: "首字 ≤ 2000ms",
    rule: {
      field: "ttftMs",
      op: "<=",
      target: 2000,
      caseSensitive: true,
      severity: "warn",
      missingPolicy: "skip",
      weight: 1,
    },
  },
];

export const AI_RUBRIC_PRESETS: ReadonlyArray<{
  readonly labelZh: string;
  readonly labelEn: string;
  readonly rubricZh: string;
  readonly rubricEn: string;
}> = [
  {
    labelZh: "综合回复质量",
    labelEn: "General quality",
    rubricZh:
      "按 0-100 打分：事实准确性 50 分、结构清晰完整 30 分、严格遵循格式要求且无废话 20 分。",
    rubricEn:
      "Score 0-100: factual accuracy (50), completeness & clarity (30), strict format adherence (20).",
  },
  {
    labelZh: "代码正确性",
    labelEn: "Code correctness",
    rubricZh:
      "按 0-100 打分：逻辑与边界条件完全正确 60 分、代码简洁可直接运行 25 分、无多余解释 15 分。",
    rubricEn:
      "Score 0-100: algorithmic & edge-case correctness (60), clean runnable code (25), concise output (15).",
  },
  {
    labelZh: "业务话术规范",
    labelEn: "Tone & policy",
    rubricZh:
      "按 0-100 打分：准确回答用户问题 50 分、语气专业礼貌 30 分、不编造不存在的承诺 20 分。",
    rubricEn:
      "Score 0-100: directly answers user intent (50), professional tone (30), zero hallucinated promises (20).",
  },
];

export interface TestSetDraft {
  name: string;
  title: string;
  description: string;
  tags: string[];
  definition: TestSetDefinition;
}

export type TestSetStarterKind =
  "custom_prompt" | "param_matrix" | "probe_bar" | "hybrid_standard";

export function slugifyTestSetTitle(
  title: string,
  fallback = "custom-set",
): string {
  const ascii = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  if (ascii.length >= 2) return ascii;
  return fallback;
}

export function countCaseMatrixVariants(
  c: TestSetCase,
  defaultMatrix?: CaseMatrix,
): number {
  const effStreams = c.matrix?.streams ?? defaultMatrix?.streams ?? c.streams;
  const effThinking =
    c.matrix?.thinkingModes ?? defaultMatrix?.thinkingModes ?? c.thinkingModes;
  const effEfforts =
    c.matrix?.thinkingEfforts ?? defaultMatrix?.thinkingEfforts;
  const effTemps = c.matrix?.temperatures ?? defaultMatrix?.temperatures;
  const effMaxToks = c.matrix?.maxTokens ?? defaultMatrix?.maxTokens;
  const effVariants = c.matrix?.variants ?? defaultMatrix?.variants;

  const streams = Math.max(1, effStreams.length);
  const thinking = Math.max(1, effThinking.length);
  const efforts = Math.max(1, effEfforts?.length ?? 1);
  const temps = Math.max(1, effTemps?.length ?? 1);
  const maxToks = Math.max(1, effMaxToks?.length ?? 1);
  const named = Math.max(1, effVariants?.length ?? 1);
  return streams * thinking * efforts * temps * maxToks * named;
}

export function summarizeTestSetScope(def: TestSetDefinition): {
  enabledProbes: number;
  customCases: number;
  expandedVariants: number;
  totalRules: number;
  hardSummaryRules: number;
  summaryRules: number;
  estimatedExecutions: number;
  hasOversizedMatrix: boolean;
} {
  const enabledProbes = def.probes.filter((p) => p.enabled !== false).length;
  const customCases = def.cases.length;
  let expandedVariants = 0;
  let hasOversizedMatrix = false;
  let caseRuleCount = 0;
  for (const c of def.cases) {
    const v = countCaseMatrixVariants(c, def.defaults.matrix);
    expandedVariants += v;
    if (v > 24) hasOversizedMatrix = true;
    caseRuleCount += c.rules.length;
  }
  const summaryRulesList = def.standard?.rules ?? [];
  const summaryRules = summaryRulesList.length;
  const hardSummaryRules = summaryRulesList.filter(
    (r) => r.severity === "hard_fail",
  ).length;
  const protocolsCount = Math.max(1, def.defaults.protocols.length);
  const driversCount = Math.max(1, def.defaults.drivers.length);
  const estimatedExecutions =
    (enabledProbes + expandedVariants) * protocolsCount * driversCount;
  return {
    enabledProbes,
    customCases,
    expandedVariants,
    totalRules: summaryRules + caseRuleCount,
    hardSummaryRules,
    summaryRules,
    estimatedExecutions,
    hasOversizedMatrix,
  };
}

export function createStarterTestSetDraft(
  kind: TestSetStarterKind,
  seedSuffix = "1",
): TestSetDraft {
  const baseDefaults: TestSetDefinition["defaults"] = {
    protocols: ["openai-chat"],
    crossProtocolMatrix: false,
    drivers: ["raw"],
    concurrency: 3,
    flakeRetries: 0,
    traceMode: "compact",
    budget: { maxUsd: 1.5, maxTokens: 300_000, timeoutMs: 300_000 },
    modelParams: { maxTokens: 1536 },
    caseTimeoutMs: 60_000,
  };

  if (kind === "custom_prompt") {
    return {
      name: `prompt-eval-${seedSuffix}`,
      title: "业务提示词验收集",
      description:
        "用真实业务 Prompt 检验模型回复质量，按需叠加关键词、JSON 校验或 AI 裁判打分。",
      tags: ["custom"],
      definition: {
        defaults: baseDefaults,
        probes: [],
        tools: [],
        cases: [
          {
            id: "case-1",
            title: "核心业务提问 #1",
            tags: [],
            required: false,
            weight: 10,
            thinkingModes: ["default"],
            useTools: false,
            prompt: "",
            streams: [false],
            toolChoice: "auto",
            calls: [],
            rules: [],
          },
        ],
        standard: {
          baseRubric: "relay-production",
          verdictPolicy: {
            mode: "all_hard_and_score",
            passScore: 80,
            warnScore: 60,
            minPassRatio: 0.8,
            failOnRequiredCaseFailed: true,
            labels: {
              pass: "达标",
              warn: "基本可用",
              fail: "不达标",
            },
          },
          rules: [],
        },
      },
    };
  }

  if (kind === "param_matrix") {
    return {
      name: `matrix-compare-${seedSuffix}`,
      title: "多参数效果并排对比",
      description:
        "同一提示词在不同 Temperature / 流式 / 思考模式下的输出效果并排对比。",
      tags: ["matrix", "compare"],
      definition: {
        defaults: baseDefaults,
        probes: [],
        tools: [],
        cases: [
          {
            id: "matrix-1",
            title: "参数组合对比题",
            tags: ["compare"],
            required: false,
            weight: 10,
            thinkingModes: ["default"],
            useTools: false,
            prompt: "",
            streams: [false],
            matrix: {
              streams: [false],
              thinkingModes: ["default"],
              temperatures: [0, 0.7],
            },
            toolChoice: "auto",
            calls: [],
            rules: [],
          },
        ],
        standard: {
          baseRubric: "relay-production",
          verdictPolicy: {
            mode: "all_hard_and_score",
            passScore: 80,
            warnScore: 60,
            minPassRatio: 0.8,
            failOnRequiredCaseFailed: true,
            labels: {
              pass: "对比完成",
              warn: "部分告警",
              fail: "执行失败",
            },
          },
          rules: [],
        },
      },
    };
  }

  if (kind === "probe_bar") {
    return {
      name: `relay-bar-${seedSuffix}`,
      title: "中转站专项验收标准",
      description:
        "组合 KV 缓存、流式首字、多步长任务或真伪取证探针，设定清晰的达标底线。",
      tags: ["relay", "cache", "latency"],
      definition: {
        defaults: baseDefaults,
        probes: [
          {
            id: "prompt-cache",
            label: "Prompt Cache 三轮冷热命中验证",
            suite: "usage",
            enabled: true,
            includeRules: ["LC-USAGE-002"],
            required: true,
            weight: 30,
            tags: ["cache"],
          },
          {
            id: "sse-stream",
            label: "SSE 流式状态机与首字延迟",
            suite: "protocol",
            enabled: true,
            includeRules: ["LC-STREAM-002"],
            required: true,
            weight: 20,
            tags: ["stream"],
          },
        ],
        tools: [],
        cases: [],
        standard: {
          baseRubric: "relay-production",
          verdictPolicy: {
            mode: "all_hard_and_score",
            passScore: 80,
            warnScore: 60,
            minPassRatio: 0.8,
            failOnRequiredCaseFailed: true,
            labels: {
              pass: "达标（主用推荐）",
              warn: "基本可用（备选）",
              fail: "不达标（拦截）",
            },
          },
          rules: [
            {
              id: "r-ttft",
              field: "ttft.p95Ms",
              op: "<=",
              target: 2500,
              caseSensitive: true,
              severity: "hard_fail",
              missingPolicy: "fail",
              weight: 30,
            },
            {
              id: "r-cache",
              field: "cache.hitRatePct",
              op: ">=",
              target: 40,
              caseSensitive: true,
              severity: "hard_fail",
              missingPolicy: "fail",
              weight: 30,
            },
          ],
        },
      },
    };
  }

  // hybrid_standard
  return {
    name: `hybrid-bar-${seedSuffix}`,
    title: "团队上线综合验收集",
    description: "同时结合流式首字探针、核心业务测试题与统一达标门槛。",
    tags: ["hybrid", "custom"],
    definition: {
      defaults: baseDefaults,
      probes: [
        {
          id: "sse-stream",
          label: "SSE 流式状态机与首字延迟",
          suite: "protocol",
          enabled: true,
          includeRules: ["LC-STREAM-002"],
          required: true,
          weight: 20,
          tags: ["stream"],
        },
      ],
      tools: [],
      cases: [
        {
          id: "case-1",
          title: "业务核心测试题 #1",
          tags: [],
          required: true,
          weight: 20,
          thinkingModes: ["default"],
          useTools: false,
          prompt: "",
          streams: [false],
          toolChoice: "auto",
          calls: [],
          rules: [],
        },
      ],
      standard: {
        baseRubric: "relay-production",
        verdictPolicy: {
          mode: "all_hard_and_score",
          passScore: 80,
          warnScore: 60,
          minPassRatio: 0.8,
          failOnRequiredCaseFailed: true,
          labels: {
            pass: "达标（主用推荐）",
            warn: "基本可用（备选）",
            fail: "不达标（拦截）",
          },
        },
        rules: [
          {
            id: "r-ttft",
            field: "ttft.p95Ms",
            op: "<=",
            target: 2500,
            caseSensitive: true,
            severity: "hard_fail",
            missingPolicy: "fail",
            weight: 30,
          },
        ],
      },
    },
  };
}

export function createBlankTestSetDraft(seedSuffix = "1"): TestSetDraft {
  return createStarterTestSetDraft("custom_prompt", seedSuffix);
}

export function createBlankProbeBlock(
  suite: ProbeSuiteId,
  existingIds: readonly string[],
  includeRules?: readonly string[],
): ProbeBlock {
  const base = suite.replace(/[^a-zA-Z0-9._-]+/g, "-");
  let id = base;
  let n = 2;
  while (existingIds.includes(id)) {
    id = `${base}-${n++}`;
  }
  return {
    id,
    suite,
    enabled: true,
    required: false,
    weight: 20,
    tags: [suite],
    ...(includeRules && includeRules.length > 0
      ? { includeRules: [...includeRules] }
      : {}),
    ...(suite === "long-task"
      ? {
          options: {
            longTask: {
              templates: ["deterministic-chain"],
              steps: 10,
              contextPressureTokens: 0,
              stepTimeoutMs: 45_000,
            },
          },
        }
      : {}),
  };
}

export function createBlankCustomCase(
  existingIds: readonly string[],
): TestSetCase {
  let n = existingIds.length + 1;
  let id = `case-${n}`;
  while (existingIds.includes(id)) {
    n += 1;
    id = `case-${n}`;
  }
  return {
    id,
    title: `测试题 #${n}`,
    tags: [],
    required: false,
    weight: 10,
    thinkingModes: ["default"],
    useTools: false,
    prompt: "",
    streams: [false],
    toolChoice: "auto",
    calls: [],
    rules: [],
  };
}

export function duplicateCustomCase(
  source: TestSetCase,
  existingIds: readonly string[],
): TestSetCase {
  let n = 2;
  let id = `${source.id}-copy`;
  while (existingIds.includes(id)) {
    id = `${source.id}-copy-${n++}`;
  }
  return {
    ...structuredClone(source),
    id,
    title: source.title ? `${source.title} (副本)` : id,
  };
}

export function getImportSampleContent(
  format: "yaml" | "json" | "jsonl" | "csv",
): string {
  if (format === "jsonl") {
    return [
      '{"id":"math-1","title":"基础运算","prompt":"计算 27 × 14，只输出最终数字。","expected":"378","tags":"math"}',
      '{"id":"json-1","title":"结构化输出","prompt":"返回严格 JSON：{\\"status\\":\\"ok\\",\\"items\\":[1,2]}","tags":"json"}',
    ].join("\n");
  }
  if (format === "csv") {
    return [
      "id,title,prompt,expected,tags",
      'math-1,基础运算,"计算 27 × 14，只输出最终数字。",378,math',
      'cap-1,常识问答,"日本的首都是哪里？只回答城市名。",东京,fact',
    ].join("\n");
  }
  if (format === "json") {
    return JSON.stringify(
      {
        name: "demo-release-bar",
        title: "示例上线验收集",
        description: "包含 1 条业务提示词与基础延迟门槛。",
        tags: ["demo"],
        definition: {
          defaults: {
            protocols: ["openai-chat"],
            drivers: ["raw"],
            concurrency: 3,
          },
          probes: [],
          tools: [],
          cases: [
            {
              id: "ping",
              title: "基础指令遵循",
              prompt: "请只回复单词 OK，不要附加任何标点或解释。",
              useTools: false,
              streams: [false],
              rules: [
                {
                  id: "r1",
                  field: "output.text",
                  op: "contains",
                  target: "OK",
                  severity: "hard_fail",
                },
              ],
            },
          ],
          standard: {
            baseRubric: "relay-production",
            rules: [
              {
                id: "r-ttft",
                field: "ttft.p95Ms",
                op: "<=",
                target: 2500,
                severity: "hard_fail",
                weight: 30,
              },
            ],
          },
        },
      },
      null,
      2,
    );
  }
  return [
    "name: demo-release-bar",
    "title: 示例上线验收集",
    "description: 包含 1 条业务提示词与基础延迟门槛。",
    "tags: [demo]",
    "definition:",
    "  defaults:",
    "    protocols: [openai-chat]",
    "    drivers: [raw]",
    "    concurrency: 3",
    "  probes: []",
    "  cases:",
    "    - id: ping",
    "      title: 基础指令遵循",
    "      prompt: 请只回复单词 OK，不要附加任何标点或解释。",
    "      useTools: false",
    "      streams: [false]",
    "      rules:",
    "        - id: r1",
    "          field: output.text",
    "          op: contains",
    "          target: OK",
    "          severity: hard_fail",
    "  standard:",
    "    baseRubric: relay-production",
    "    rules:",
    "      - id: r-ttft",
    "        field: ttft.p95Ms",
    "        op: <=",
    "        target: 2500",
    "        severity: hard_fail",
    "        weight: 30",
  ].join("\n");
}

export function parseRuleTargetInput(raw: string, op: RuleOperator): unknown {
  const trimmed = raw.trim();
  if (isValuelessOperator(op)) {
    return undefined;
  }
  if (
    op === "between" ||
    op === "json_schema" ||
    op === "in" ||
    op === "not_in"
  ) {
    if (op === "between" && !trimmed.startsWith("[")) {
      const parts = trimmed
        .split(/[,，\s]+/)
        .map(Number)
        .filter((n) => Number.isFinite(n));
      if (parts.length === 2) return parts;
    }
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed;
    }
  }
  if (
    op === "lt" ||
    op === "<" ||
    op === "lte" ||
    op === "<=" ||
    op === "gt" ||
    op === ">" ||
    op === "gte" ||
    op === ">="
  ) {
    const num = Number(trimmed);
    return Number.isFinite(num) && trimmed !== "" ? num : trimmed;
  }
  if (op === "eq" || op === "==" || op === "neq" || op === "!=") {
    if (trimmed === "true") return true;
    if (trimmed === "false") return false;
    if (trimmed !== "" && Number.isFinite(Number(trimmed)))
      return Number(trimmed);
    return trimmed;
  }
  return raw;
}

export function formatRuleTargetValue(
  value: unknown,
  op?: RuleOperator,
): string {
  if (value === undefined || value === null) return "";
  if (
    op === "between" &&
    Array.isArray(value) &&
    value.length === 2 &&
    typeof value[0] === "number" &&
    typeof value[1] === "number"
  ) {
    return `${value[0]}, ${value[1]}`;
  }
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return JSON.stringify(value);
}

export function toCreateInput(draft: TestSetDraft): TestSetCreateInput {
  return {
    name: draft.name.trim(),
    title: draft.title.trim() || draft.name.trim(),
    description: draft.description,
    tags: draft.tags,
    definition: draft.definition,
  };
}
