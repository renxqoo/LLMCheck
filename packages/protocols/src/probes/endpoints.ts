import type { AuthScheme, ProtocolId } from "@llmcheck/spec";
import { joinGeminiUrl, joinRelayUrl } from "@llmcheck/wire-proxy";
import { asRecord, buildAuthHeaders } from "../adapters/helpers.ts";
import { parseJsonObject } from "../json.ts";

export async function callModelsList(params: {
  baseUrl: string;
  apiKey: string;
  protocol: ProtocolId;
  authScheme?: AuthScheme;
  signal?: AbortSignal;
}): Promise<{
  statusCode: number;
  ok: boolean;
  modelIds: string[];
  rawBodyText: string;
  latencyMs: number;
}> {
  const started = performance.now();
  let url: string;
  let headers: Record<string, string>;

  if (params.protocol === "gemini-generate") {
    const useQueryKey = params.authScheme === "query-key";
    url = joinGeminiUrl(
      params.baseUrl,
      "/models",
      useQueryKey ? `?key=${encodeURIComponent(params.apiKey)}` : "",
    );
    headers = buildAuthHeaders(
      params.apiKey,
      params.authScheme,
      "x-goog-api-key",
    );
  } else if (params.protocol === "anthropic-messages") {
    url = joinRelayUrl(params.baseUrl, "/v1/models");
    headers = buildAuthHeaders(params.apiKey, params.authScheme, "x-api-key", {
      "anthropic-version": "2023-06-01",
    });
  } else {
    url = joinRelayUrl(params.baseUrl, "/v1/models");
    headers = buildAuthHeaders(params.apiKey, params.authScheme, "bearer");
  }

  const resp = await fetch(url, {
    method: "GET",
    headers,
    signal: params.signal,
    redirect: "manual",
  });
  const rawBodyText = await resp.text();
  const latencyMs = performance.now() - started;

  const modelIds: string[] = [];
  if (resp.ok) {
    const json = parseJsonObject(rawBodyText);
    if (json) {
      const dataArr = Array.isArray(json.data) ? json.data : [];
      for (const rawItem of dataArr) {
        const item = asRecord(rawItem);
        if (typeof item?.id === "string") modelIds.push(item.id);
      }
      const modelsArr = Array.isArray(json.models) ? json.models : [];
      for (const rawItem of modelsArr) {
        const item = asRecord(rawItem);
        if (typeof item?.name === "string") {
          modelIds.push(item.name.replace(/^models\//, ""));
        } else if (typeof item?.id === "string") {
          modelIds.push(item.id);
        }
      }
    }
  }

  return {
    statusCode: resp.status,
    ok: resp.ok,
    modelIds,
    rawBodyText,
    latencyMs,
  };
}

/**
 * Calls the native token-counting endpoint for protocols that define one:
 * - anthropic-messages: POST /v1/messages/count_tokens
 * - gemini-generate: POST /v1beta/models/{model}:countTokens
 * - openai-responses: POST /v1/responses/input_tokens
 */
export async function callCountTokens(params: {
  baseUrl: string;
  apiKey: string;
  protocol: ProtocolId;
  model: string;
  text: string;
  authScheme?: AuthScheme;
  signal?: AbortSignal;
}): Promise<{
  supported: boolean;
  statusCode: number;
  ok: boolean;
  inputTokens?: number;
  rawBodyText: string;
  latencyMs: number;
}> {
  if (params.protocol === "openai-chat") {
    return {
      supported: false,
      statusCode: 0,
      ok: true,
      rawBodyText: "",
      latencyMs: 0,
    };
  }
  const started = performance.now();
  let url: string;
  let headers: Record<string, string>;
  let body: Record<string, unknown>;

  if (params.protocol === "anthropic-messages") {
    url = joinRelayUrl(params.baseUrl, "/v1/messages/count_tokens");
    headers = buildAuthHeaders(params.apiKey, params.authScheme, "x-api-key", {
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
    });
    body = {
      model: params.model,
      messages: [{ role: "user", content: params.text }],
    };
  } else if (params.protocol === "gemini-generate") {
    const bareModel = params.model.replace(/^models\//, "");
    const useQueryKey = params.authScheme === "query-key";
    url = joinGeminiUrl(
      params.baseUrl,
      `/models/${encodeURIComponent(bareModel)}:countTokens`,
      useQueryKey ? `?key=${encodeURIComponent(params.apiKey)}` : "",
    );
    headers = buildAuthHeaders(
      params.apiKey,
      params.authScheme,
      "x-goog-api-key",
      { "content-type": "application/json" },
    );
    body = {
      contents: [{ role: "user", parts: [{ text: params.text }] }],
    };
  } else {
    url = joinRelayUrl(params.baseUrl, "/v1/responses/input_tokens");
    headers = buildAuthHeaders(params.apiKey, params.authScheme, "bearer", {
      "content-type": "application/json",
    });
    body = {
      model: params.model,
      input: params.text,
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
    return {
      supported: true,
      statusCode: resp.status,
      ok: false,
      rawBodyText,
      latencyMs,
    };
  }
  const json = parseJsonObject(rawBodyText);
  const inputTokens =
    typeof json?.input_tokens === "number"
      ? json.input_tokens
      : typeof json?.totalTokens === "number"
        ? json.totalTokens
        : undefined;
  return {
    supported: true,
    statusCode: resp.status,
    ok: inputTokens !== undefined && inputTokens > 0,
    inputTokens,
    rawBodyText,
    latencyMs,
  };
}

/**
 * Probes POST /v1/moderations for OpenAI-compatible moderation API compliance.
 */
export async function callModeration(params: {
  baseUrl: string;
  apiKey: string;
  model?: string;
  input: string;
  authScheme?: AuthScheme;
  signal?: AbortSignal;
}): Promise<{
  statusCode: number;
  ok: boolean;
  flagged?: boolean;
  hasCategories: boolean;
  rawBodyText: string;
  latencyMs: number;
}> {
  const started = performance.now();
  const url = joinRelayUrl(params.baseUrl, "/v1/moderations");
  const resp = await fetch(url, {
    method: "POST",
    headers: buildAuthHeaders(params.apiKey, params.authScheme, "bearer", {
      "content-type": "application/json",
    }),
    body: JSON.stringify({
      model: params.model ?? "omni-moderation-latest",
      input: params.input,
    }),
    signal: params.signal,
    redirect: "manual",
  });
  const rawBodyText = await resp.text();
  const latencyMs = performance.now() - started;
  if (!resp.ok) {
    return {
      statusCode: resp.status,
      ok: false,
      hasCategories: false,
      rawBodyText,
      latencyMs,
    };
  }
  const json = parseJsonObject(rawBodyText);
  const results = Array.isArray(json?.results) ? json.results : [];
  const first = asRecord(results[0]);
  const flagged =
    typeof first?.flagged === "boolean" ? first.flagged : undefined;
  const hasCategories = Boolean(asRecord(first?.categories));
  return {
    statusCode: resp.status,
    ok: flagged !== undefined && hasCategories,
    flagged,
    hasCategories,
    rawBodyText,
    latencyMs,
  };
}

/**
 * Probes POST /v1/rerank (Cohere / Jina / One-API / New-API standard rerank contract).
 */
export async function callRerank(params: {
  baseUrl: string;
  apiKey: string;
  model?: string;
  query: string;
  documents: string[];
  authScheme?: AuthScheme;
  signal?: AbortSignal;
}): Promise<{
  statusCode: number;
  ok: boolean;
  results: Array<{ index: number; relevanceScore: number }>;
  rawBodyText: string;
  latencyMs: number;
}> {
  const started = performance.now();
  const url = joinRelayUrl(params.baseUrl, "/v1/rerank");
  const resp = await fetch(url, {
    method: "POST",
    headers: buildAuthHeaders(params.apiKey, params.authScheme, "bearer", {
      "content-type": "application/json",
    }),
    body: JSON.stringify({
      model: params.model ?? "bge-reranker-v2-m3",
      query: params.query,
      documents: params.documents,
      top_n: params.documents.length,
    }),
    signal: params.signal,
    redirect: "manual",
  });
  const rawBodyText = await resp.text();
  const latencyMs = performance.now() - started;
  if (!resp.ok) {
    return {
      statusCode: resp.status,
      ok: false,
      results: [],
      rawBodyText,
      latencyMs,
    };
  }
  const json = parseJsonObject(rawBodyText);
  const rawResults = Array.isArray(json?.results) ? json.results : [];
  const results: Array<{ index: number; relevanceScore: number }> = [];
  for (const item of rawResults) {
    const obj = asRecord(item);
    if (!obj) continue;
    const score =
      typeof obj.relevance_score === "number"
        ? obj.relevance_score
        : typeof obj.score === "number"
          ? obj.score
          : undefined;
    if (typeof obj.index === "number" && score !== undefined) {
      results.push({ index: obj.index, relevanceScore: score });
    }
  }
  return {
    statusCode: resp.status,
    ok: results.length > 0,
    results,
    rawBodyText,
    latencyMs,
  };
}

/**
 * Probes OpenAI-compatible Files API upload -> retrieve -> delete lifecycle (/v1/files).
 */
export async function callFilesLifecycle(params: {
  baseUrl: string;
  apiKey: string;
  authScheme?: AuthScheme;
  signal?: AbortSignal;
}): Promise<{
  uploadStatus: number;
  retrieveStatus?: number;
  deleteStatus?: number;
  fileId?: string;
  ok: boolean;
  error?: string;
  latencyMs: number;
}> {
  const started = performance.now();
  const headers = buildAuthHeaders(params.apiKey, params.authScheme, "bearer");
  const form = new FormData();
  form.append("purpose", "batch");
  const jsonl =
    JSON.stringify({
      custom_id: "rp-file-probe-1",
      method: "POST",
      url: "/v1/chat/completions",
      body: {
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: "ping" }],
      },
    }) + "\n";
  form.append(
    "file",
    new Blob([jsonl], { type: "application/jsonl" }),
    "llmcheck-probe.jsonl",
  );

  const uploadResp = await fetch(joinRelayUrl(params.baseUrl, "/v1/files"), {
    method: "POST",
    headers,
    body: form,
    signal: params.signal,
    redirect: "manual",
  });
  const uploadText = await uploadResp.text();
  if (!uploadResp.ok) {
    return {
      uploadStatus: uploadResp.status,
      ok: false,
      error: uploadText.slice(0, 240),
      latencyMs: performance.now() - started,
    };
  }
  const uploaded = parseJsonObject(uploadText);
  const fileId =
    typeof uploaded?.id === "string" && uploaded.id.length > 0
      ? uploaded.id
      : undefined;
  if (!fileId) {
    return {
      uploadStatus: uploadResp.status,
      ok: false,
      error: "Files upload response missing file id",
      latencyMs: performance.now() - started,
    };
  }

  let retrieveStatus: number | undefined;
  let deleteStatus: number | undefined;
  let retrieveOk: boolean;
  let deleteOk = false;
  let lifecycleError: string | undefined;
  try {
    const getResp = await fetch(
      joinRelayUrl(params.baseUrl, `/v1/files/${encodeURIComponent(fileId)}`),
      {
        method: "GET",
        headers,
        signal: params.signal,
        redirect: "manual",
      },
    );
    retrieveStatus = getResp.status;
    const getText = await getResp.text();
    const getJson = parseJsonObject(getText);
    retrieveOk = getResp.ok && getJson?.id === fileId;
    if (!retrieveOk) {
      lifecycleError = `GET /v1/files/${fileId} failed (${getResp.status}): ${getText.slice(0, 160)}`;
    }
  } finally {
    try {
      // Independent short cleanup timeout so even aborted runs delete the uploaded probe file
      const delResp = await fetch(
        joinRelayUrl(params.baseUrl, `/v1/files/${encodeURIComponent(fileId)}`),
        {
          method: "DELETE",
          headers,
          signal: AbortSignal.timeout(5000),
          redirect: "manual",
        },
      );
      deleteStatus = delResp.status;
      const delText = await delResp.text().catch(() => "");
      const delJson = parseJsonObject(delText);
      deleteOk = delResp.ok && (delJson === null || delJson.deleted !== false);
      if (!deleteOk && !lifecycleError) {
        lifecycleError = `DELETE /v1/files/${fileId} failed (${delResp.status}): ${delText.slice(0, 160)}`;
      }
    } catch (err) {
      if (!lifecycleError) {
        lifecycleError = `DELETE cleanup error: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
  }

  return {
    uploadStatus: uploadResp.status,
    retrieveStatus,
    deleteStatus,
    fileId,
    ok: retrieveOk && deleteOk,
    ...(lifecycleError ? { error: lifecycleError } : {}),
    latencyMs: performance.now() - started,
  };
}

/**
 * Probes GET /v1/batches?limit=1 reachability & schema compliance without incurring batch execution cost.
 */
export async function callBatchesListProbe(params: {
  baseUrl: string;
  apiKey: string;
  authScheme?: AuthScheme;
  signal?: AbortSignal;
}): Promise<{
  statusCode: number;
  ok: boolean;
  count: number;
  rawBodyText: string;
  latencyMs: number;
}> {
  const started = performance.now();
  const url = joinRelayUrl(params.baseUrl, "/v1/batches", "?limit=1");
  const resp = await fetch(url, {
    method: "GET",
    headers: buildAuthHeaders(params.apiKey, params.authScheme, "bearer"),
    signal: params.signal,
    redirect: "manual",
  });
  const rawBodyText = await resp.text();
  const latencyMs = performance.now() - started;
  if (!resp.ok) {
    return {
      statusCode: resp.status,
      ok: false,
      count: 0,
      rawBodyText,
      latencyMs,
    };
  }
  const json = parseJsonObject(rawBodyText);
  const data = Array.isArray(json?.data) ? json.data : undefined;
  return {
    statusCode: resp.status,
    ok: data !== undefined,
    count: data?.length ?? 0,
    rawBodyText,
    latencyMs,
  };
}
