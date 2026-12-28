import type { AuthScheme, ProtocolId, UsageMetrics } from "@llmcheck/spec";
import { joinGeminiUrl, joinRelayUrl } from "@llmcheck/wire-proxy";
import { asRecord, buildAuthHeaders } from "../adapters/helpers.ts";
import { parseJsonObject } from "../json.ts";

export type EmbeddingsProbeResult = {
  statusCode: number;
  ok: boolean;
  vectors: number[][];
  indices: number[];
  echoedModel?: string;
  usage: UsageMetrics;
  rawBodyText: string;
  latencyMs: number;
};

function isFiniteNumberArray(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.every((v) => typeof v === "number" && Number.isFinite(v))
  );
}

function parseEmbeddingVectors(
  rawItems: unknown,
  extract: (
    item: Record<string, unknown>,
    fallbackIndex: number,
  ) => { readonly values: unknown; readonly index: number },
): {
  readonly vectors: number[][];
  readonly indices: number[];
  readonly hadInvalidItem: boolean;
} {
  const items = Array.isArray(rawItems) ? rawItems : [];
  const vectors: number[][] = [];
  const indices: number[] = [];
  let hadInvalidItem = false;

  for (let i = 0; i < items.length; i++) {
    const item = asRecord(items[i]);
    if (!item) {
      hadInvalidItem = true;
      continue;
    }
    const { values, index } = extract(item, i);
    if (!isFiniteNumberArray(values)) {
      hadInvalidItem = true;
      continue;
    }
    vectors.push(values);
    indices.push(index);
  }

  return { vectors, indices, hadInvalidItem };
}

function failedEmbeddingsResult(
  statusCode: number,
  rawBodyText: string,
  latencyMs: number,
): EmbeddingsProbeResult {
  return {
    statusCode,
    ok: false,
    vectors: [],
    indices: [],
    usage: {},
    rawBodyText,
    latencyMs,
  };
}

export async function callEmbeddings(params: {
  baseUrl: string;
  apiKey: string;
  protocol?: ProtocolId;
  model: string;
  input: string[];
  dimensions?: number;
  authScheme?: AuthScheme;
  signal?: AbortSignal;
}): Promise<EmbeddingsProbeResult> {
  const started = performance.now();
  const isGemini = params.protocol === "gemini-generate";

  let url: string;
  let headers: Record<string, string>;
  let body: Record<string, unknown>;

  if (isGemini) {
    const bareModel = params.model.replace(/^models\//, "");
    const useQueryKey = params.authScheme === "query-key";
    url = joinGeminiUrl(
      params.baseUrl,
      `/models/${encodeURIComponent(bareModel)}:batchEmbedContents`,
      useQueryKey ? `?key=${encodeURIComponent(params.apiKey)}` : "",
    );
    headers = buildAuthHeaders(
      params.apiKey,
      params.authScheme,
      "x-goog-api-key",
      { "content-type": "application/json" },
    );
    body = {
      requests: params.input.map((text) => ({
        model: `models/${bareModel}`,
        content: { parts: [{ text }] },
        ...(params.dimensions
          ? { outputDimensionality: params.dimensions }
          : {}),
      })),
    };
  } else {
    url = joinRelayUrl(params.baseUrl, "/v1/embeddings");
    headers = buildAuthHeaders(params.apiKey, params.authScheme, "bearer", {
      "content-type": "application/json",
    });
    body = {
      model: params.model,
      input: params.input,
      ...(params.dimensions ? { dimensions: params.dimensions } : {}),
    };
  }

  const resp = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: params.signal,
    redirect: "manual",
  });
  const rawBodyText = await resp.text();
  const latencyMs = performance.now() - started;

  if (!resp.ok) {
    return failedEmbeddingsResult(resp.status, rawBodyText, latencyMs);
  }
  const json = parseJsonObject(rawBodyText);
  if (!json) {
    return failedEmbeddingsResult(resp.status, rawBodyText, latencyMs);
  }

  if (isGemini) {
    const { vectors, indices, hadInvalidItem } = parseEmbeddingVectors(
      json.embeddings,
      (item, idx) => ({ values: item.values, index: idx }),
    );
    return {
      statusCode: resp.status,
      ok: !hadInvalidItem,
      vectors,
      indices,
      echoedModel: params.model,
      usage: {},
      rawBodyText,
      latencyMs,
    };
  }

  const { vectors, indices, hadInvalidItem } = parseEmbeddingVectors(
    json.data,
    (item, idx) => ({
      values: item.embedding,
      index: typeof item.index === "number" ? item.index : idx,
    }),
  );
  const usageObj = asRecord(json.usage);
  return {
    statusCode: resp.status,
    ok: !hadInvalidItem,
    vectors,
    indices,
    echoedModel: typeof json.model === "string" ? json.model : undefined,
    usage: {
      inputTokens:
        typeof usageObj?.prompt_tokens === "number"
          ? usageObj.prompt_tokens
          : undefined,
      totalTokens:
        typeof usageObj?.total_tokens === "number"
          ? usageObj.total_tokens
          : undefined,
    },
    rawBodyText,
    latencyMs,
  };
}

export function l2Norm(vec: readonly number[]): number {
  let maxAbs = 0;
  for (const v of vec) {
    if (!Number.isFinite(v)) return 0;
    const abs = Math.abs(v);
    if (abs > maxAbs) maxAbs = abs;
  }
  if (maxAbs === 0) return 0;
  let sum = 0;
  for (const v of vec) {
    const scaled = v / maxAbs;
    sum += scaled * scaled;
  }
  return maxAbs * Math.sqrt(sum);
}

export function cosineSimilarity(
  a: readonly number[],
  b: readonly number[],
): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let maxA = 0;
  let maxB = 0;
  for (let i = 0; i < a.length; i++) {
    const av = a[i]!;
    const bv = b[i]!;
    if (!Number.isFinite(av) || !Number.isFinite(bv)) return 0;
    const aa = Math.abs(av);
    const bb = Math.abs(bv);
    if (aa > maxA) maxA = aa;
    if (bb > maxB) maxB = bb;
  }
  if (maxA === 0 || maxB === 0) return 0;

  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const av = a[i]! / maxA;
    const bv = b[i]! / maxB;
    dot += av * bv;
    na += av * av;
    nb += bv * bv;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  if (!(denom > 0) || !Number.isFinite(denom) || !Number.isFinite(dot)) {
    return 0;
  }
  const clamped = Math.max(-1, Math.min(1, dot / denom));
  const rounded = Math.round(clamped * 10_000) / 10_000;
  return rounded === 0 ? 0 : rounded;
}
