import type {
  AttributionOwner,
  CaseResult,
  ErrorCategory,
  ErrorDiagnostic,
  FailureStage,
} from "@llmcheck/spec";
import type { Locale } from "../i18n/index.tsx";

export interface FailureStageMeta {
  id: FailureStage;
  order: number;
  zhLabel: string;
  enLabel: string;
  zhShort: string;
  enShort: string;
  zhDesc: string;
  enDesc: string;
}

export interface AttributionOwnerMeta {
  id: AttributionOwner;
  zhLabel: string;
  enLabel: string;
  zhActionSide: string;
  enActionSide: string;
  tone: "err" | "warn" | "info" | "neutral";
}

export interface ErrorCategoryMeta {
  id: ErrorCategory;
  zhTitle: string;
  enTitle: string;
  zhSummary: string;
  enSummary: string;
  zhFix: string;
  enFix: string;
  defaultOwner: AttributionOwner;
  severity: "critical" | "error" | "warning";
}

export interface ParsedUpstreamError {
  message?: string;
  code?: string;
  type?: string;
  param?: string;
  requestId?: string;
  rawPreview?: string;
  isHtml?: boolean;
}

export const FAILURE_STAGE_PIPELINE: readonly FailureStageMeta[] = [
  {
    id: "dns_resolve",
    order: 1,
    zhLabel: "DNS 解析",
    enLabel: "DNS Resolve",
    zhShort: "DNS",
    enShort: "DNS",
    zhDesc: "域名无法解析为 IP 地址",
    enDesc: "Hostname failed DNS lookup",
  },
  {
    id: "tcp_connect",
    order: 2,
    zhLabel: "TCP 连接",
    enLabel: "TCP Connect",
    zhShort: "TCP",
    enShort: "TCP",
    zhDesc: "无法与目标端口建立网络连接",
    enDesc: "Network socket connection failed",
  },
  {
    id: "tls_handshake",
    order: 3,
    zhLabel: "TLS 握手",
    enLabel: "TLS Handshake",
    zhShort: "TLS",
    enShort: "TLS",
    zhDesc: "HTTPS 证书校验或加密握手失败",
    enDesc: "TLS certificate or handshake failed",
  },
  {
    id: "http_headers",
    order: 4,
    zhLabel: "HTTP 响应头",
    enLabel: "HTTP Headers",
    zhShort: "HTTP",
    enShort: "HTTP",
    zhDesc: "服务端在响应头阶段返回错误状态码或拒绝请求",
    enDesc: "Server rejected request or returned error status",
  },
  {
    id: "stream_first_token",
    order: 5,
    zhLabel: "首字响应",
    enLabel: "First Token",
    zhShort: "首字",
    enShort: "TTFT",
    zhDesc: "已建立 HTTP 响应但迟迟未吐出首字或出现假流式缓冲",
    enDesc: "Stalled waiting for first token or buffered fake stream",
  },
  {
    id: "stream_mid_body",
    order: 6,
    zhLabel: "流式传输",
    enLabel: "Stream Body",
    zhShort: "流式",
    enShort: "Stream",
    zhDesc: "流式输出中途断流、卡死或被客户端超时中断",
    enDesc: "Stream truncated, stalled, or timed out mid-body",
  },
  {
    id: "protocol_parse",
    order: 7,
    zhLabel: "协议解析",
    enLabel: "Protocol Parse",
    zhShort: "解析",
    enShort: "Parse",
    zhDesc: "响应体、SSE 帧、UTF-8 编码或工具 JSON 结构损坏",
    enDesc: "Malformed JSON, UTF-8 split, or broken SSE/tool payload",
  },
  {
    id: "semantic_assertion",
    order: 8,
    zhLabel: "业务与语义校验",
    enLabel: "Semantic Check",
    zhShort: "校验",
    enShort: "Assert",
    zhDesc: "响应返回正常但未满足规则断言、真伪指纹或计费红线",
    enDesc: "Response violated rule assertions, fingerprint, or billing gates",
  },
  {
    id: "client_guard",
    order: 9,
    zhLabel: "本地防护熔断",
    enLabel: "Client Guard",
    zhShort: "熔断",
    enShort: "Guard",
    zhDesc: "触发本地预算上限、安全策略或手动中止",
    enDesc: "Triggered local budget cap, guard, or manual cancellation",
  },
];

const STAGE_MAP = new Map<FailureStage, FailureStageMeta>(
  FAILURE_STAGE_PIPELINE.map((s) => [s.id, s]),
);

export const ATTRIBUTION_OWNER_META: Readonly<
  Record<AttributionOwner, AttributionOwnerMeta>
> = {
  relay_gateway: {
    id: "relay_gateway",
    zhLabel: "中转网关 / 渠道商",
    enLabel: "Relay Gateway",
    zhActionSide: "建议反馈给渠道供应商排查",
    enActionSide: "Escalate to relay vendor",
    tone: "err",
  },
  protocol_translator: {
    id: "protocol_translator",
    zhLabel: "协议转换层",
    enLabel: "Protocol Translator",
    zhActionSide: "网关跨协议参数/流式转换存在缺陷",
    enActionSide: "Fix relay protocol conversion",
    tone: "err",
  },
  cdn_waf: {
    id: "cdn_waf",
    zhLabel: "CDN / WAF 防火墙",
    enLabel: "CDN / WAF",
    zhActionSide: "调整 WAF 放行规则或代理超时配置",
    enActionSide: "Adjust CDN/WAF allowlist or timeouts",
    tone: "warn",
  },
  upstream_model: {
    id: "upstream_model",
    zhLabel: "上游模型服务",
    enLabel: "Upstream Model",
    zhActionSide: "上游模型行为异常或暂时过载",
    enActionSide: "Upstream provider model issue",
    tone: "warn",
  },
  client_config: {
    id: "client_config",
    zhLabel: "本地配置 / 鉴权",
    enLabel: "Client Config",
    zhActionSide: "检查本地密钥、超时、预算或参数配置",
    enActionSide: "Adjust local key, timeout, budget, or params",
    tone: "info",
  },
  network: {
    id: "network",
    zhLabel: "网络 / TLS 链路",
    enLabel: "Network / TLS",
    zhActionSide: "检查域名、证书、代理网络与防火墙",
    enActionSide: "Verify DNS, TLS certificate, and connectivity",
    tone: "warn",
  },
  unknown: {
    id: "unknown",
    zhLabel: "待人工研判",
    enLabel: "Needs Triage",
    zhActionSide: "请结合原始报文抓包进一步定位",
    enActionSide: "Inspect captured wire payload to triage",
    tone: "neutral",
  },
};

export const ERROR_CATEGORY_META: Readonly<
  Record<ErrorCategory, ErrorCategoryMeta>
> = {
  AUTH_INVALID_KEY: {
    id: "AUTH_INVALID_KEY",
    zhTitle: "API 密钥无效或无权限",
    enTitle: "Invalid or Unauthorized API Key",
    zhSummary: "中转站或上游拒绝了当前 API Key（HTTP 401）。",
    enSummary: "Relay or upstream rejected the API key (HTTP 401).",
    zhFix:
      "核对 API Key 是否过期、填错，或检查该令牌在渠道后台的分组与模型权限。",
    enFix:
      "Verify API key validity, expiration, and group permissions on the relay.",
    defaultOwner: "client_config",
    severity: "critical",
  },
  AUTH_HEADER_MISMATCH: {
    id: "AUTH_HEADER_MISMATCH",
    zhTitle: "鉴权请求头格式不兼容",
    enTitle: "Auth Header Mismatch",
    zhSummary:
      "该渠道对 Anthropic Messages 等接口要求 Bearer Token 而非原生 x-api-key。",
    enSummary:
      "Relay rejected native x-api-key and expects Authorization: Bearer.",
    zhFix:
      "在「渠道配置」中为该协议开启 Bearer 鉴权覆盖，或联系渠道兼容原生 x-api-key。",
    enFix:
      "Configure Bearer auth override for this protocol or fix relay x-api-key handling.",
    defaultOwner: "relay_gateway",
    severity: "error",
  },
  AUTH_QUOTA_EXHAUSTED: {
    id: "AUTH_QUOTA_EXHAUSTED",
    zhTitle: "账户余额或上游额度耗尽",
    enTitle: "Quota or Balance Exhausted",
    zhSummary: "账户余额不足或上游渠道额度已用尽（HTTP 402/403）。",
    enSummary: "Account balance or upstream channel quota is exhausted.",
    zhFix: "充值账户余额，或在网关路由中禁用已欠费的上游渠道。",
    enFix: "Top up balance or disable exhausted upstream channels in routing.",
    defaultOwner: "relay_gateway",
    severity: "critical",
  },
  MODEL_NOT_FOUND: {
    id: "MODEL_NOT_FOUND",
    zhTitle: "模型不存在或接口路径不支持",
    enTitle: "Model or Endpoint Not Found",
    zhSummary:
      "中转站未开通所填模型 ID，或未实现当前所选协议路径（HTTP 404）。",
    enSummary:
      "Requested model ID or protocol path is unavailable on this relay.",
    zhFix:
      "通过「在线模型目录」核对准确模型名，确认分组权限与所选协议（Chat / Responses / Messages / Gemini）是否匹配。",
    enFix:
      "Check exact model ID in model discovery and verify protocol path support.",
    defaultOwner: "relay_gateway",
    severity: "error",
  },
  RATE_LIMITED: {
    id: "RATE_LIMITED",
    zhTitle: "触发限流 (HTTP 429)",
    enTitle: "Rate Limited (HTTP 429)",
    zhSummary: "请求频率或并发超过渠道/上游限制。",
    enSummary: "Request rate or token throughput exceeded limits (HTTP 429).",
    zhFix:
      "降低并发数或扩容上游渠道；若缺失 Retry-After 头，建议网关透传限流响应头以保证 SDK 自动退避。",
    enFix:
      "Lower concurrency or add upstream capacity; preserve Retry-After headers for SDK backoff.",
    defaultOwner: "relay_gateway",
    severity: "warning",
  },
  GATEWAY_BAD_UPSTREAM: {
    id: "GATEWAY_BAD_UPSTREAM",
    zhTitle: "网关或上游服务端故障 (5xx)",
    enTitle: "Bad Upstream / Gateway 5xx",
    zhSummary: "中转站无法连向上游或上游直接返回 500/502/503 错误。",
    enSummary: "Relay returned 500/502/503 due to upstream or gateway error.",
    zhFix:
      "检查上游渠道健康状态与故障自动切换策略，将脱敏 curl 和 request_id 发给渠道商排查。",
    enFix:
      "Inspect upstream channel health checks, failover rules, and relay logs.",
    defaultOwner: "relay_gateway",
    severity: "critical",
  },
  GATEWAY_IDLE_TIMEOUT: {
    id: "GATEWAY_IDLE_TIMEOUT",
    zhTitle: "网关超时或流式卡死",
    enTitle: "Gateway Timeout / Stream Stall",
    zhSummary:
      "等待首字或流式输出中途长时间无数据返回，触发超时（504/524 或读超时）。",
    enSummary:
      "Timed out waiting for first token or stalled mid-stream without keepalives.",
    zhFix:
      "调高反代读取超时（如 Nginx proxy_read_timeout ≥ 300s），深度思考期间建议网关周期发送 SSE 心跳注释（: ping）。",
    enFix:
      "Increase reverse-proxy read timeouts (>= 300s) and emit SSE keepalive comments during long reasoning pauses.",
    defaultOwner: "relay_gateway",
    severity: "critical",
  },
  WAF_OR_CONTENT_FILTER: {
    id: "WAF_OR_CONTENT_FILTER",
    zhTitle: "被 WAF 防火墙或风控策略拦截",
    enTitle: "WAF / Content Policy Block",
    zhSummary:
      "请求被 Cloudflare/CDN 安全挑战页、IP 策略或内容风控拦截（HTTP 403）。",
    enSummary:
      "Blocked by CDN/WAF challenge (HTML page) or upstream policy filter.",
    zhFix:
      "在 WAF 中为 /v1/* 接口关闭人机验证并放行 API 客户端 IP，或核查区域与模型访问权限。",
    enFix:
      "Allowlist API client in WAF rules or bypass bot-fight mode for /v1/* endpoints.",
    defaultOwner: "cdn_waf",
    severity: "error",
  },
  HTTP_200_FAKE_ALIVE: {
    id: "HTTP_200_FAKE_ALIVE",
    zhTitle: "HTTP 200 假活（空回或内嵌报错）",
    enTitle: "HTTP 200 Fake-Alive",
    zhSummary: "网关返回 HTTP 200 成功状态，但正文为空或内部包裹了错误 JSON。",
    enSummary:
      "Relay returned HTTP 200 OK while wrapping an error payload or empty content.",
    zhFix:
      "修复网关状态码映射，上游失败时必须透传真实 4xx/5xx，避免客户端 SDK 误判成功。",
    enFix:
      "Propagate true 4xx/5xx HTTP status codes instead of wrapping errors in HTTP 200.",
    defaultOwner: "relay_gateway",
    severity: "critical",
  },
  PARAM_INCOMPATIBLE: {
    id: "PARAM_INCOMPATIBLE",
    zhTitle: "请求参数或 Schema 协议不兼容",
    enTitle: "Parameter / Schema Incompatible",
    zhSummary:
      "请求中的参数（如 tools、max_tokens、reasoning_effort、response_format）被网关或上游拒绝（HTTP 400/422）。",
    enSummary:
      "Parameter or schema was rejected by the relay or upstream (HTTP 400/422).",
    zhFix:
      "检查网关协议转换对 tools、structured output、max_tokens 与思考参数的字段映射；若是思考耗尽输出上限，请调大 max_tokens。",
    enFix:
      "Check protocol translation for tools, response_format, max_tokens, and reasoning params.",
    defaultOwner: "protocol_translator",
    severity: "error",
  },
  SIGNATURE_BROKEN: {
    id: "SIGNATURE_BROKEN",
    zhTitle: "加密思考签名损坏或被篡改",
    enTitle: "Reasoning Signature Broken",
    zhSummary:
      "多轮推理中的 thinking.signature / thoughtSignature / encrypted_content 校验失败。",
    enSummary:
      "Upstream rejected reasoning signature or encrypted_content during replay.",
    zhFix:
      "确保中转站原样透传加密思考签名，禁止修改、截断或跨不兼容渠道混路由多轮推理请求。",
    enFix:
      "Preserve thinking.signature / thoughtSignature / encrypted_content verbatim without mutation.",
    defaultOwner: "protocol_translator",
    severity: "critical",
  },
  FAKE_STREAMING_BUFFERED: {
    id: "FAKE_STREAMING_BUFFERED",
    zhTitle: "检出假流式缓冲",
    enTitle: "Buffered Fake Streaming",
    zhSummary: "网关将整段回复攒齐后一次性吐出，无真实逐字流式体验。",
    enSummary:
      "Gateway buffered the full response before flushing in a single burst.",
    zhFix:
      "关闭反代响应缓冲（Nginx 配置 proxy_buffering off 及响应头 X-Accel-Buffering: no）。",
    enFix:
      "Disable reverse-proxy buffering (X-Accel-Buffering: no) and forward SSE chunks incrementally.",
    defaultOwner: "relay_gateway",
    severity: "error",
  },
  STREAM_TRUNCATED: {
    id: "STREAM_TRUNCATED",
    zhTitle: "流式输出中途截断（无结束标记）",
    enTitle: "Stream Truncated Prematurely",
    zhSummary:
      "SSE 连接提前断开，未收到标准 [DONE] / message_stop / response.completed 结束帧。",
    enSummary:
      "SSE stream closed before emitting its protocol terminal marker.",
    zhFix: "检查上游断连重试逻辑与网关超时时间，确保流结束时刷出完整终止事件。",
    enFix:
      "Ensure relay flushes final [DONE] / message_stop / response.completed markers cleanly.",
    defaultOwner: "relay_gateway",
    severity: "critical",
  },
  STREAM_CORRUPTED_ENCODING: {
    id: "STREAM_CORRUPTED_ENCODING",
    zhTitle: "SSE 流编码乱码或 JSON 帧损坏",
    enTitle: "Corrupted UTF-8 or SSE JSON Frame",
    zhSummary:
      "多字节中文/Emoji 跨分片被劈裂产生 U+FFFD 乱码，或输出了非法 JSON 帧。",
    enSummary:
      "Multi-byte UTF-8 characters split across chunks or malformed JSON SSE frames emitted.",
    zhFix:
      "网关转发流式数据时必须使用支持多字节边界的流式 UTF-8 解码器（TextDecoder stream: true）按完整行转发。",
    enFix:
      "Use a streaming UTF-8 decoder and line-buffered SSE parser instead of decoding raw chunks independently.",
    defaultOwner: "protocol_translator",
    severity: "critical",
  },
  TOOL_JSON_CORRUPTED: {
    id: "TOOL_JSON_CORRUPTED",
    zhTitle: "流式工具调用参数 JSON 损坏",
    enTitle: "Corrupted Tool Call JSON",
    zhSummary:
      "流式拼接出的 function/tool_calls arguments 不是合法 JSON，会导致 Agent 工具链崩溃。",
    enSummary: "Assembled streaming tool_calls arguments formed invalid JSON.",
    zhFix: "检查协议转换器对并行 tool_calls 的 index / id 槽位映射与分片顺序。",
    enFix:
      "Check tool_call index slot tracking and delta ordering in protocol conversion.",
    defaultOwner: "protocol_translator",
    severity: "critical",
  },
  USAGE_ANOMALY_OR_FAKE_CACHE: {
    id: "USAGE_ANOMALY_OR_FAKE_CACHE",
    zhTitle: "Token 计费异常或疑似伪缓存",
    enTitle: "Usage Drift / Suspected Fake Cache",
    zhSummary:
      "上报 Token 数与本地精确分词显著偏离，或 KV 缓存命中与首字加速不匹配。",
    enSummary:
      "Reported usage diverges from local tokenizer counts or cache speedup is absent.",
    zhFix:
      "核对渠道是否注入隐藏系统提示词、重复计费或伪造 cached_tokens 统计字段。",
    enFix:
      "Audit relay for hidden system prompt injection, billing inflation, or fabricated cache metrics.",
    defaultOwner: "relay_gateway",
    severity: "error",
  },
  MODEL_SUBSTITUTED_OR_TAMPERED: {
    id: "MODEL_SUBSTITUTED_OR_TAMPERED",
    zhTitle: "疑似换模、套壳或量化降级",
    enTitle: "Suspected Model Swap / Tampering",
    zhSummary: "多引擎指纹取证与宣称模型存在显著背离，高度疑似替换为更弱模型。",
    enSummary:
      "Multi-layer fingerprint diverges strongly from the claimed model.",
    zhFix:
      "立即切出主力流量，前往「真伪取证」导出证据长图与原始报文向渠道方核实。",
    enFix:
      "Remove relay from primary routing and inspect full 7-engine forensic evidence.",
    defaultOwner: "relay_gateway",
    severity: "critical",
  },
  CONTEXT_TRUNCATED_OR_OVERFLOW: {
    id: "CONTEXT_TRUNCATED_OR_OVERFLOW",
    zhTitle: "长上下文被静默截断或溢出",
    enTitle: "Context Truncated / Overflow",
    zhSummary:
      "长文大海捞针丢失关键信息，说明网关可能暗中裁切上下文或路由至小窗口版本。",
    enSummary:
      "Long-context recall dropped sharply, indicating silent truncation or small-window routing.",
    zhFix:
      "核对网关最大上下文限制与上游真实模型规格，避免长对话场景使用该渠道。",
    enFix:
      "Verify upstream context window size and check for silent prompt truncation.",
    defaultOwner: "relay_gateway",
    severity: "error",
  },
  MEDIA_CORRUPT_OR_STUCK: {
    id: "MEDIA_CORRUPT_OR_STUCK",
    zhTitle: "多模态媒体损坏或生成卡死",
    enTitle: "Multimodal Media Corrupt / Stuck",
    zhSummary: "图像、音频或视频载荷解析异常、封装损坏或长时间未返回结果。",
    enSummary:
      "Image, audio, or video payload failed integrity validation or timed out.",
    zhFix: "检查多模态字段转换与媒体文件编码格式，确认目标模型支持对应模态。",
    enFix:
      "Inspect multimodal payload conversion and verify model modality support.",
    defaultOwner: "protocol_translator",
    severity: "error",
  },
  NETWORK_OR_TLS_ERROR: {
    id: "NETWORK_OR_TLS_ERROR",
    zhTitle: "网络不可达或 TLS 证书错误",
    enTitle: "Network / TLS Connection Error",
    zhSummary: "DNS 解析失败、TCP 拒绝连接或 HTTPS TLS 握手报错。",
    enSummary: "DNS lookup, TCP socket connection, or TLS handshake failed.",
    zhFix:
      "检查 Base URL 是否拼写正确、本地代理/防火墙是否放行，以及服务端 TLS 证书链是否有效。",
    enFix:
      "Verify base URL reachability, local firewall/proxy rules, and server TLS certificate chain.",
    defaultOwner: "network",
    severity: "critical",
  },
  CLIENT_BUDGET_OR_ABORT: {
    id: "CLIENT_BUDGET_OR_ABORT",
    zhTitle: "触发本地超时或预算熔断",
    enTitle: "Client Timeout / Budget Cap Abort",
    zhSummary: "任务耗时超过单题超时上限、累计费用触及预算熔断，或被手动取消。",
    enSummary:
      "Aborted locally due to case timeout, budget cap, or manual cancellation.",
    zhFix:
      "对慢速/深度思考模型适当调高单题超时或降低 reasoning_effort；预算不足时可在工作台调高预算上限后复测。",
    enFix:
      "Increase case timeout or budget cap (or lower reasoning_effort) and re-run.",
    defaultOwner: "client_config",
    severity: "warning",
  },
  UNKNOWN_ERROR: {
    id: "UNKNOWN_ERROR",
    zhTitle: "未分类异常",
    enTitle: "Unclassified Error",
    zhSummary: "发生未能归入已知故障模式的异常。",
    enSummary: "An error occurred outside known diagnostic categories.",
    zhFix: "查看下方原始报错内容与关联抓包报文进一步排查。",
    enFix: "Inspect raw error evidence and linked wire frames below.",
    defaultOwner: "unknown",
    severity: "error",
  },
};

export const ALL_ERROR_CATEGORIES: readonly ErrorCategoryMeta[] =
  Object.values(ERROR_CATEGORY_META);

export function getFailureStageMeta(stage: FailureStage): FailureStageMeta {
  return (
    STAGE_MAP.get(stage) ?? {
      id: stage,
      order: 9,
      zhLabel: stage,
      enLabel: stage,
      zhShort: stage,
      enShort: stage,
      zhDesc: "",
      enDesc: "",
    }
  );
}

export function getOwnerMeta(owner: AttributionOwner): AttributionOwnerMeta {
  return ATTRIBUTION_OWNER_META[owner] ?? ATTRIBUTION_OWNER_META.unknown;
}

export function getCategoryMeta(category: ErrorCategory): ErrorCategoryMeta {
  return ERROR_CATEGORY_META[category] ?? ERROR_CATEGORY_META.UNKNOWN_ERROR;
}

/**
 * Safely parses upstream JSON or HTML error snippets from `diagnostic.evidence`
 * (OpenAI, Anthropic, Gemini, One-API/New-API, Cloudflare HTML).
 */
export function parseUpstreamErrorBody(
  evidence: Record<string, unknown> | undefined,
): ParsedUpstreamError | null {
  if (!evidence) return null;

  const rawCandidate =
    typeof evidence.bodyPreview === "string"
      ? evidence.bodyPreview
      : typeof evidence.errorBody === "string"
        ? evidence.errorBody
        : typeof evidence.errorBody === "object" && evidence.errorBody !== null
          ? JSON.stringify(evidence.errorBody)
          : undefined;

  if (!rawCandidate || !rawCandidate.trim()) return null;
  const trimmed = rawCandidate.trim();

  if (/^<!doctype\s+html|^<html/i.test(trimmed)) {
    const titleMatch = trimmed.match(/<title[^>]*>([^<]+)<\/title>/i);
    return {
      isHtml: true,
      message: titleMatch?.[1]?.trim() || "HTML firewall / challenge page",
      rawPreview: trimmed.slice(0, 320),
    };
  }

  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const errObj =
      parsed.error && typeof parsed.error === "object"
        ? (parsed.error as Record<string, unknown>)
        : parsed;

    const message =
      typeof errObj.message === "string"
        ? errObj.message
        : typeof parsed.message === "string"
          ? parsed.message
          : typeof parsed.detail === "string"
            ? parsed.detail
            : undefined;
    const code =
      errObj.code !== undefined && errObj.code !== null && errObj.code !== ""
        ? String(errObj.code)
        : parsed.code !== undefined &&
            parsed.code !== null &&
            parsed.code !== ""
          ? String(parsed.code)
          : undefined;
    const type =
      typeof errObj.type === "string" && errObj.type
        ? errObj.type
        : typeof errObj.status === "string" && errObj.status
          ? errObj.status
          : undefined;
    const param =
      typeof errObj.param === "string" && errObj.param
        ? errObj.param
        : undefined;
    const requestId =
      typeof parsed.request_id === "string" && parsed.request_id
        ? parsed.request_id
        : typeof parsed.requestId === "string" && parsed.requestId
          ? parsed.requestId
          : typeof errObj.request_id === "string" && errObj.request_id
            ? errObj.request_id
            : typeof parsed.id === "string" && parsed.id
              ? parsed.id
              : undefined;

    if (message || code || type || requestId) {
      return {
        message,
        code,
        type,
        param,
        requestId,
        rawPreview: trimmed,
      };
    }
  } catch {
    // Non-JSON text preview
  }

  return {
    message: trimmed.slice(0, 240),
    rawPreview: trimmed,
  };
}

/**
 * Localizes English backend `ErrorDiagnostic.why` strings into natural Chinese
 * while keeping concrete numbers, HTTP statuses, and identifiers intact.
 */
export function localizeDiagnosticWhy(
  dg: ErrorDiagnostic,
  locale: Locale,
): string {
  if (locale !== "zh") return dg.why;
  const why = dg.why.trim();

  // Client mid-stream timeout
  const clientAbortMatch = why.match(
    /^Client request timeout \((\d+)ms\) aborted an active HTTP (\d+) SSE stream after (\d+) frame\(s\)(.*)/i,
  );
  if (clientAbortMatch) {
    const [, totalMs, status, frames, rest] = clientAbortMatch;
    const reasoningOnly = /still in reasoning phase/i.test(rest ?? "");
    const tailMatch = (rest ?? "").match(/last frame arrived (\d+)ms/i);
    return `客户端在 ${totalMs}ms 到达超时上限，主动中断了正在传输的 HTTP ${status} SSE 流（已收到 ${frames} 帧${reasoningOnly ? "，仍处于思考阶段尚无可见正文" : ""}${tailMatch ? `，断开前 ${tailMatch[1]}ms 仍有新帧到达` : ""}）。`;
  }

  // Mid-stream stall timeout
  const midStallMatch = why.match(
    /^HTTP (\d+) SSE stream stalled mid-body after (\d+) frame\(s\)(.*)/i,
  );
  if (midStallMatch) {
    const [, status, frames, rest] = midStallMatch;
    const silentMatch = (rest ?? "").match(/silent for (\d+)ms/i);
    const totalMatch = (rest ?? "").match(/timeout at (\d+)ms/i);
    return `HTTP ${status} SSE 流在收到 ${frames} 帧后中途卡死${silentMatch ? `（已静默 ${silentMatch[1]}ms` : ""}${totalMatch ? `${silentMatch ? "，" : "（"}在 ${totalMatch[1]}ms 超时）` : silentMatch ? "）" : ""}。`;
  }

  // Headers received, timed out waiting first token
  const firstTokMatch = why.match(
    /^HTTP (\d+) headers received(?: in (\d+)ms)?, but timed out after (\d+)ms waiting for the first token/i,
  );
  if (firstTokMatch) {
    const [, status, ttfb, total] = firstTokMatch;
    return `已收到 HTTP ${status} 响应头${ttfb ? `（耗时 ${ttfb}ms）` : ""}，但在等待首个模型 Token 时于 ${total}ms 超时。`;
  }

  // HTTP 400/422 param mismatch
  if (/Parameter or schema mismatch rejected by relay\/upstream/i.test(why)) {
    return `返回 HTTP ${dg.statusCode ?? 400}：请求参数或数据结构（如 tools、max_tokens、response_format）被中转站或上游拒绝。`;
  }
  if (/Upstream rejected reasoning\/thinking signature/i.test(why)) {
    return `返回 HTTP ${dg.statusCode ?? 400}：上游拒绝了多轮推理中的思考签名（thinking.signature / encrypted_content）。`;
  }
  if (/HTTP 401 on Anthropic Messages/i.test(why)) {
    return "Anthropic Messages 接口返回 HTTP 401：该中转站可能仅接受 Authorization: Bearer，而不兼容原生 x-api-key 请求头。";
  }
  if (/HTTP 401 Unauthorized/i.test(why)) {
    return "返回 HTTP 401 未授权：API Key 被中转站或上游拒绝。";
  }
  if (/quota exhausted/i.test(why)) {
    return `返回 HTTP ${dg.statusCode ?? 402}：账户余额或上游渠道额度已耗尽。`;
  }
  if (/intercepted by/i.test(why) && /403/.test(why)) {
    return "返回 HTTP 403：请求被 CDN / WAF 防火墙拦截（返回了 HTML 校验页而非 API JSON）。";
  }
  if (/Requested model or protocol endpoint path is unavailable/i.test(why)) {
    return `返回 HTTP ${dg.statusCode ?? 404}：目标中转站不支持该模型 ID 或当前接口路径。`;
  }
  if (/HTTP 429 Too Many Requests/i.test(why)) {
    const retry = dg.rateLimit?.retryAfterSec;
    return `返回 HTTP 429 请求限流${retry !== undefined ? `（建议 ${retry} 秒后重试）` : "（响应缺失 Retry-After 头）"}。`;
  }
  if (/gateway timeout via/i.test(why)) {
    return `返回 HTTP ${dg.statusCode ?? 504} 网关超时：在等待首字响应期间超过反代超时阈值（长思考场景常见）。`;
  }
  if (/upstream\/gateway failure/i.test(why)) {
    return `返回 HTTP ${dg.statusCode ?? 502}：中转网关连接上游失败或上游服务内部报错。`;
  }
  if (/HTTP 200 OK while wrapping an error payload/i.test(why)) {
    return "假活故障：网关返回 HTTP 200 OK，但响应体内包裹了错误对象。";
  }
  if (/HTTP 200 OK returned empty assistant content/i.test(why)) {
    return "假活故障：网关返回 HTTP 200 OK，但未输出任何可见文本或工具调用。";
  }
  if (/Buffered\/fake streaming detected/i.test(why)) {
    return "检出假流式缓冲：首字耗时几乎等于总耗时且帧数极少，网关疑似攒齐整段回复后一次性吐出。";
  }
  if (/Multi-byte UTF-8 characters were split/i.test(why)) {
    return "流式 UTF-8 编码损坏：中文或 Emoji 多字节字符在 SSE 分片边界被劈裂（检出 U+FFFD 乱码）。";
  }
  if (
    /Assembled streaming tool_calls arguments produced syntactically invalid JSON/i.test(
      why,
    )
  ) {
    return "流式工具调用参数 JSON 拼接损坏：解析 arguments 失败，会导致 Agent 无法执行工具。";
  }
  if (/SSE stream closed prematurely without terminal sentinel/i.test(why)) {
    return "SSE 流式响应中途截断：连接关闭前未收到协议约定的结束标记（如 [DONE] / message_stop）。";
  }
  if (/exhausted max_tokens during reasoning/i.test(why)) {
    return "模型在深度思考阶段即耗尽 max_tokens 额度，导致未能输出最终可见正文。";
  }
  if (/DNS lookup failed/i.test(why)) {
    return `域名 DNS 解析失败（${String(dg.evidence?.networkError ?? "")}）。`;
  }
  if (/TLS handshake failed/i.test(why)) {
    return `HTTPS TLS 证书握手失败（${String(dg.evidence?.networkError ?? "")}）。`;
  }
  if (/Request timed out waiting for response/i.test(why)) {
    return `等待服务端响应超时（${String(dg.evidence?.networkError ?? "")}）。`;
  }
  if (/Network connection failed/i.test(why)) {
    return `底层网络连接失败（${String(dg.evidence?.networkError ?? "")}）。`;
  }

  return why;
}

export function localizeDiagnosticRemediation(
  dg: ErrorDiagnostic,
  locale: Locale,
): string {
  if (locale !== "zh") return dg.remediation;
  const meta = getCategoryMeta(dg.category);
  if (/Increase caseTimeoutMs/i.test(dg.remediation)) {
    return "适当提高单题超时时间（caseTimeoutMs）或降低深度思考挡位（reasoning_effort），同时排查上游出字速度（本次为客户端总超时主动断开，非网关空闲超时）。";
  }
  if (/Increase max_tokens/i.test(dg.remediation)) {
    return "调大 max_tokens（建议 ≥ 512）或调低思考强度，为最终可见正文预留足够 Token 预算。";
  }
  if (/authOverrides/i.test(dg.remediation)) {
    return "在「渠道配置」中为 Anthropic Messages 切换 Authorization: Bearer 鉴权，或联系中转站兼容原生 x-api-key 请求头。";
  }
  return meta.zhFix || dg.remediation;
}

export interface DiagnosticEvidenceChip {
  label: string;
  value: string;
  tone?: "err" | "warn" | "info" | "neutral";
}

export function extractDiagnosticContextChips(
  dg: ErrorDiagnostic,
  locale: Locale,
): DiagnosticEvidenceChip[] {
  const chips: DiagnosticEvidenceChip[] = [];
  const ev = dg.evidence ?? {};
  const zh = locale === "zh";

  if (typeof ev.vendorHint === "string" && ev.vendorHint) {
    chips.push({
      label: zh ? "网关特征" : "Gateway",
      value: ev.vendorHint,
      tone: "info",
    });
  }
  if (typeof ev.frameCount === "number") {
    chips.push({
      label: zh ? "已收帧数" : "Frames",
      value: `${ev.frameCount}`,
      tone: "neutral",
    });
  }
  if (typeof ev.tailSilenceMs === "number") {
    chips.push({
      label: zh ? "断前静默" : "Tail Silence",
      value:
        ev.tailSilenceMs >= 1000
          ? `${(ev.tailSilenceMs / 1000).toFixed(1)}s`
          : `${ev.tailSilenceMs}ms`,
      tone: ev.tailSilenceMs >= 15000 ? "err" : "warn",
    });
  }
  if (typeof ev.totalMs === "number") {
    chips.push({
      label: zh ? "总耗时" : "Elapsed",
      value:
        ev.totalMs >= 1000
          ? `${(ev.totalMs / 1000).toFixed(2)}s`
          : `${ev.totalMs}ms`,
      tone: "neutral",
    });
  }
  if (ev.reasoningOnly === true) {
    chips.push({
      label: zh ? "阶段状态" : "Phase",
      value: zh ? "仅思考未出正文" : "Reasoning only (no content)",
      tone: "warn",
    });
  }
  if (dg.faultFrameSeq !== undefined) {
    chips.push({
      label: zh ? "故障帧" : "Fault Frame",
      value: `#${dg.faultFrameSeq}`,
      tone: "err",
    });
  }
  if (dg.rateLimit?.retryAfterSec !== undefined) {
    chips.push({
      label: "Retry-After",
      value: `${dg.rateLimit.retryAfterSec}s`,
      tone: "warn",
    });
  }
  if (dg.rateLimit?.remainingRequests !== undefined) {
    chips.push({
      label: zh ? "剩余请求配额" : "Rem. Req",
      value: String(dg.rateLimit.remainingRequests),
      tone: dg.rateLimit.remainingRequests === 0 ? "err" : "neutral",
    });
  }
  if (dg.rateLimit?.remainingTokens !== undefined) {
    chips.push({
      label: zh ? "剩余 Token 配额" : "Rem. Tok",
      value: dg.rateLimit.remainingTokens.toLocaleString(),
      tone: dg.rateLimit.remainingTokens === 0 ? "err" : "neutral",
    });
  }
  if (typeof ev.finishReason === "string" && ev.finishReason) {
    chips.push({
      label: "finish_reason",
      value: ev.finishReason,
      tone: "neutral",
    });
  }
  return chips;
}

/**
 * Generates a vendor-ready incident ticket summary for 1-click copy.
 */
export function buildIncidentTicketText(params: {
  targetName?: string;
  runId?: string;
  caseItem: CaseResult;
  diagnostic?: ErrorDiagnostic;
  locale: Locale;
}): string {
  const { targetName, runId, caseItem, diagnostic, locale } = params;
  const zh = locale === "zh";
  const upstream = diagnostic
    ? parseUpstreamErrorBody(diagnostic.evidence)
    : null;
  const lines: string[] = [];

  lines.push(
    zh ? `### LLMCheck 渠道异常排查工单` : `### LLMCheck Relay Incident Ticket`,
  );
  if (targetName) {
    lines.push(`- ${zh ? "渠道名称" : "Channel"}: ${targetName}`);
  }
  if (runId) {
    lines.push(`- Run ID: ${runId}`);
  }
  lines.push(`- ${zh ? "模型" : "Model"}: ${caseItem.model}`);
  lines.push(
    `- ${zh ? "协议 / 驱动" : "Protocol / Driver"}: ${caseItem.protocol} / ${caseItem.driver}`,
  );
  lines.push(
    `- ${zh ? "检测用例" : "Check Case"}: ${caseItem.ruleId ? `[${caseItem.ruleId}] ` : ""}${caseItem.caseId}`,
  );

  if (diagnostic) {
    const cat = getCategoryMeta(diagnostic.category);
    const stage = getFailureStageMeta(diagnostic.stage);
    const owner = getOwnerMeta(diagnostic.owner);
    if (diagnostic.statusCode !== undefined) {
      lines.push(`- HTTP Status: ${diagnostic.statusCode}`);
    }
    lines.push(
      `- ${zh ? "错误分类" : "Error Category"}: ${zh ? cat.zhTitle : cat.enTitle} (${diagnostic.category})`,
    );
    lines.push(
      `- ${zh ? "中断阶段" : "Failure Stage"}: ${zh ? stage.zhLabel : stage.enLabel} (${diagnostic.stage})`,
    );
    lines.push(
      `- ${zh ? "责任归属" : "Attribution"}: ${zh ? owner.zhLabel : owner.enLabel} (${diagnostic.owner})`,
    );
    if (upstream?.requestId) {
      lines.push(`- Request ID: ${upstream.requestId}`);
    }
    if (upstream?.message) {
      lines.push(
        `- ${zh ? "上游原始报错" : "Upstream Error"}: ${upstream.message}${upstream.code ? ` (code=${upstream.code})` : ""}`,
      );
    }
    lines.push(
      `- ${zh ? "根因说明" : "Root Cause"}: ${localizeDiagnosticWhy(diagnostic, locale)}`,
    );
    lines.push(
      `- ${zh ? "修复建议" : "Remediation"}: ${localizeDiagnosticRemediation(diagnostic, locale)}`,
    );
  } else if (caseItem.error) {
    lines.push(
      `- ${zh ? "错误" : "Error"}: [${caseItem.error.code}] ${caseItem.error.message}`,
    );
  }

  const failedAsserts = caseItem.assertions.filter((a) => !a.passed);
  if (failedAsserts.length > 0) {
    lines.push(`- ${zh ? "失败断言" : "Failed Assertions"}:`);
    for (const a of failedAsserts.slice(0, 4)) {
      const diff =
        a.expected || a.actual
          ? ` (expected: ${a.expected ?? "—"} | actual: ${a.actual ?? "—"})`
          : "";
      lines.push(`  - ${a.name}: ${a.message}${diff}`);
    }
  }

  const curl = diagnostic?.reproCurl ?? caseItem.reproCurl;
  if (curl) {
    lines.push("");
    lines.push(zh ? "#### 脱敏复现命令 (curl)" : "#### Redacted Repro (curl)");
    lines.push("```bash");
    lines.push(curl);
    lines.push("```");
  }

  return lines.join("\n");
}
