import type { AuthScheme } from "@llmcheck/spec";
import { joinRelayUrl } from "@llmcheck/wire-proxy";
import { buildAuthHeaders } from "../adapters/helpers.ts";
import { readResponseBytesWithLimit } from "../http/transport.ts";
import { parseJsonObject } from "../json.ts";

const MAX_TTS_AUDIO_BYTES = 50 * 1024 * 1024;

export async function callAudioTts(params: {
  baseUrl: string;
  apiKey: string;
  model: string;
  input: string;
  authScheme?: AuthScheme;
  signal?: AbortSignal;
}): Promise<{
  statusCode: number;
  bytes?: Uint8Array;
  error?: string;
  latencyMs: number;
}> {
  const started = performance.now();
  const url = joinRelayUrl(params.baseUrl, "/v1/audio/speech");
  const resp = await fetch(url, {
    method: "POST",
    headers: buildAuthHeaders(params.apiKey, params.authScheme, "bearer", {
      "content-type": "application/json",
    }),
    body: JSON.stringify({
      model: params.model,
      voice: "alloy",
      input: params.input,
      response_format: "wav",
    }),
    signal: params.signal,
    redirect: "manual",
  });
  const latencyMs = performance.now() - started;
  if (!resp.ok) {
    return { statusCode: resp.status, error: await resp.text(), latencyMs };
  }
  const limited = await readResponseBytesWithLimit(resp, MAX_TTS_AUDIO_BYTES);
  if (limited.exceeded || !limited.bytes) {
    return {
      statusCode: resp.status,
      error: "TTS audio response exceeded 50MB safety cap",
      latencyMs,
    };
  }
  return {
    statusCode: resp.status,
    bytes: limited.bytes,
    latencyMs,
  };
}

export async function callAudioStt(params: {
  baseUrl: string;
  apiKey: string;
  model: string;
  wavBytes: Uint8Array;
  authScheme?: AuthScheme;
  signal?: AbortSignal;
}): Promise<{
  statusCode: number;
  text?: string;
  error?: string;
  latencyMs: number;
}> {
  const started = performance.now();
  const url = joinRelayUrl(params.baseUrl, "/v1/audio/transcriptions");
  const form = new FormData();
  form.append("model", params.model);
  form.append(
    "file",
    new Blob([Buffer.from(params.wavBytes)], { type: "audio/wav" }),
    "probe.wav",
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
  if (!resp.ok) {
    return { statusCode: resp.status, error: rawText, latencyMs };
  }
  const json = parseJsonObject(rawText);
  if (!json) {
    return {
      statusCode: resp.status,
      error: "Invalid JSON body from audio transcription endpoint",
      latencyMs,
    };
  }
  return {
    statusCode: resp.status,
    text: typeof json.text === "string" ? json.text : "",
    latencyMs,
  };
}

/**
 * Exact Levenshtein distance for Character Error Rate (CER) and Word Error Rate (WER).
 */
export function levenshtein<T>(a: readonly T[], b: readonly T[]): number {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = 0; i <= m; i++) dp[i]![0] = i;
  for (let j = 0; j <= n; j++) dp[0]![j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i]![j] = Math.min(
        dp[i - 1]![j]! + 1,
        dp[i]![j - 1]! + 1,
        dp[i - 1]![j - 1]! + cost,
      );
    }
  }
  return dp[m]![n]!;
}

export function computeAudioErrorRates(
  reference: string,
  hypothesis: string,
): {
  cer: number;
  wer: number;
} {
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fff\s]/g, "")
      .trim();
  const refChars = Array.from(norm(reference).replace(/\s+/g, ""));
  const hypChars = Array.from(norm(hypothesis).replace(/\s+/g, ""));
  const cer =
    refChars.length > 0
      ? Math.round(
          (levenshtein(refChars, hypChars) / refChars.length) * 10_000,
        ) / 10_000
      : hypChars.length === 0
        ? 0
        : 1;

  const refWords = norm(reference).split(/\s+/).filter(Boolean);
  const hypWords = norm(hypothesis).split(/\s+/).filter(Boolean);
  const wer =
    refWords.length > 0
      ? Math.round(
          (levenshtein(refWords, hypWords) / refWords.length) * 10_000,
        ) / 10_000
      : hypWords.length === 0
        ? 0
        : 1;
  return { cer, wer };
}
