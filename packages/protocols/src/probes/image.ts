import type { AuthScheme, ProtocolId } from "@llmcheck/spec";
import { joinGeminiUrl, joinRelayUrl } from "@llmcheck/wire-proxy";
import { asRecord, buildAuthHeaders } from "../adapters/helpers.ts";
import { safeDownloadUrl } from "../http/transport.ts";
import { parseJsonObject } from "../json.ts";

export type ImageProbeResult = {
  statusCode: number;
  bytes?: Uint8Array;
  imageUrl?: string;
  error?: string;
  latencyMs: number;
};

interface ImageModelPayloadRule {
  readonly match: (model: string) => boolean;
  readonly defaults: Readonly<Record<string, unknown>>;
}

const IMAGE_MODEL_PAYLOAD_RULES: readonly ImageModelPayloadRule[] = [
  {
    match: (model) => model.startsWith("gpt-image-"),
    defaults: {
      size: "1024x1024",
      quality: "medium",
      n: 1,
      output_format: "png",
    },
  },
  {
    match: (model) => model === "seedream-4.5",
    defaults: {
      resolution: "2K",
      aspect_ratio: "1:1",
      response_format: "b64_json",
    },
  },
];

const DEFAULT_IMAGE_PAYLOAD_OPTIONS: Readonly<Record<string, unknown>> = {
  size: "1024x1024",
  response_format: "b64_json",
};

const MAX_IMAGE_DOWNLOAD_BYTES = 20 * 1024 * 1024;

function resolveImageModelOptions(
  model: string,
): Readonly<Record<string, unknown>> {
  return (
    IMAGE_MODEL_PAYLOAD_RULES.find((rule) => rule.match(model))?.defaults ??
    DEFAULT_IMAGE_PAYLOAD_OPTIONS
  );
}

/**
 * Shared OpenAI-compatible Images API (`data[0].b64_json` / `data[0].url`)
 * response parser and SSRF-safe downloader for generation and edit probes.
 */
export async function extractImageResult(params: {
  readonly statusCode: number;
  readonly ok: boolean;
  readonly rawText: string;
  readonly latencyMs: number;
  readonly endpointLabel: string;
  readonly itemLabel: string;
  readonly signal?: AbortSignal;
}): Promise<ImageProbeResult> {
  const { statusCode, ok, rawText, latencyMs, endpointLabel, itemLabel } =
    params;
  if (!ok) {
    return { statusCode, error: rawText, latencyMs };
  }
  const json = parseJsonObject(rawText);
  if (!json) {
    return {
      statusCode,
      error: `Invalid JSON body from ${endpointLabel} endpoint`,
      latencyMs,
    };
  }
  const dataArr = Array.isArray(json.data) ? json.data : [];
  const first = asRecord(dataArr[0]);
  if (typeof first?.b64_json === "string" && first.b64_json.length > 0) {
    return {
      statusCode,
      bytes: new Uint8Array(Buffer.from(first.b64_json, "base64")),
      latencyMs,
    };
  }
  if (typeof first?.url === "string" && first.url.length > 0) {
    // Second-order SSRF defense: validate untrusted relay-returned image URL before downloading
    const dl = await safeDownloadUrl({
      url: first.url,
      maxBytes: MAX_IMAGE_DOWNLOAD_BYTES,
      allowSingleRedirect: false,
      blockPrivateNetwork: true,
      signal: params.signal,
    });
    if (!dl.ok || !dl.bytes) {
      return {
        statusCode,
        imageUrl: first.url,
        error: dl.exceeded
          ? `Downloaded ${itemLabel} exceeds 20MB safety cap`
          : `Failed to download ${itemLabel} URL (${dl.statusCode})`,
        latencyMs,
      };
    }
    return {
      statusCode,
      imageUrl: first.url,
      bytes: dl.bytes,
      latencyMs,
    };
  }
  return {
    statusCode,
    error: `Empty ${endpointLabel} data array`,
    latencyMs,
  };
}

export async function callImageGeneration(params: {
  baseUrl: string;
  apiKey: string;
  protocol: ProtocolId;
  model: string;
  prompt: string;
  authScheme?: AuthScheme;
  signal?: AbortSignal;
}): Promise<ImageProbeResult> {
  const started = performance.now();
  if (params.protocol === "gemini-generate") {
    const useQueryKey = params.authScheme === "query-key";
    const url = joinGeminiUrl(
      params.baseUrl,
      `/models/${encodeURIComponent(params.model)}:generateContent`,
      useQueryKey ? `?key=${encodeURIComponent(params.apiKey)}` : "",
    );
    const headers = buildAuthHeaders(
      params.apiKey,
      params.authScheme,
      "x-goog-api-key",
      { "content-type": "application/json" },
    );
    const resp = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: params.prompt }] }],
        generationConfig: { responseModalities: ["IMAGE", "TEXT"] },
      }),
      signal: params.signal,
      redirect: "manual",
    });
    const latencyMs = performance.now() - started;
    const rawText = await resp.text();
    if (!resp.ok) {
      return { statusCode: resp.status, error: rawText, latencyMs };
    }
    const json = parseJsonObject(rawText);
    if (!json) {
      return {
        statusCode: resp.status,
        error: "Invalid JSON body from Gemini image generation",
        latencyMs,
      };
    }
    const candidates = Array.isArray(json.candidates) ? json.candidates : [];
    const content = asRecord(asRecord(candidates[0])?.content);
    const parts = Array.isArray(content?.parts) ? content.parts : [];
    let b64: string | undefined;
    for (const part of parts) {
      const inline = asRecord(asRecord(part)?.inlineData);
      if (typeof inline?.data === "string") {
        b64 = inline.data;
        break;
      }
    }
    if (!b64) {
      return {
        statusCode: resp.status,
        error: "No inlineData image returned",
        latencyMs,
      };
    }
    return {
      statusCode: resp.status,
      bytes: new Uint8Array(Buffer.from(b64, "base64")),
      latencyMs,
    };
  }

  const url = joinRelayUrl(params.baseUrl, "/v1/images/generations");
  const resp = await fetch(url, {
    method: "POST",
    headers: buildAuthHeaders(params.apiKey, params.authScheme, "bearer", {
      "content-type": "application/json",
    }),
    body: JSON.stringify({
      model: params.model,
      prompt: params.prompt,
      ...resolveImageModelOptions(params.model),
    }),
    signal: params.signal,
    redirect: "manual",
  });
  const latencyMs = performance.now() - started;
  const rawText = await resp.text();
  return extractImageResult({
    statusCode: resp.status,
    ok: resp.ok,
    rawText,
    latencyMs,
    endpointLabel: "image generation",
    itemLabel: "image",
    signal: params.signal,
  });
}

/**
 * Probes POST /v1/images/edits with multipart PNG upload + prompt.
 */
export async function callImageEdit(params: {
  baseUrl: string;
  apiKey: string;
  model: string;
  prompt: string;
  imageBytes: Uint8Array;
  authScheme?: AuthScheme;
  signal?: AbortSignal;
}): Promise<ImageProbeResult> {
  const started = performance.now();
  const url = joinRelayUrl(params.baseUrl, "/v1/images/edits");
  const form = new FormData();
  form.append("model", params.model);
  form.append("prompt", params.prompt);
  form.append(
    "image",
    new Blob([Buffer.from(params.imageBytes)], { type: "image/png" }),
    "source.png",
  );
  const resp = await fetch(url, {
    method: "POST",
    headers: buildAuthHeaders(params.apiKey, params.authScheme, "bearer"),
    body: form,
    signal: params.signal,
    redirect: "manual",
  });
  const latencyMs = performance.now() - started;
  const rawText = await resp.text();
  return extractImageResult({
    statusCode: resp.status,
    ok: resp.ok,
    rawText,
    latencyMs,
    endpointLabel: "image edit",
    itemLabel: "edited image",
    signal: params.signal,
  });
}
