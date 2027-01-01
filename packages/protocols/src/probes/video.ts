import type { AuthScheme, ProtocolId } from "@llmcheck/spec";
import {
  fetchProbe,
  joinGeminiUrl,
  validateOutboundUrl,
} from "@llmcheck/wire-proxy";
import { asRecord, buildAuthHeaders, probeUrl } from "../adapters/helpers.ts";
import {
  abortableSleep,
  createLinkedAbortController,
  readResponseBytesWithLimit,
  safeDownloadUrl,
} from "../http/transport.ts";
import { parseJsonObject } from "../json.ts";

export interface VideoGenerationParams {
  baseUrl: string;
  apiKey: string;
  protocol?: ProtocolId;
  model: string;
  prompt: string;
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
  authScheme?: AuthScheme;
  signal?: AbortSignal;
}

export type VideoGenerationResult = {
  statusCode: number;
  jobId?: string;
  pollCount: number;
  finalStatus?: string;
  bytes?: Uint8Array;
  error?: string;
  latencyMs: number;
};

const MAX_VIDEO_DOWNLOAD_BYTES = 100 * 1024 * 1024;

function isSafeRelativePath(p: string): boolean {
  if (!p || p.startsWith("//")) return false;
  if (/[?#\\]/.test(p)) return false;
  if (!/^\/?[a-zA-Z0-9._:/-]+$/.test(p)) return false;
  return !p.split("/").some((seg) => seg === ".." || seg === ".");
}

function safeStayWithinBase(baseUrl: string, joined: string): boolean {
  try {
    const base = new URL(baseUrl);
    const target = new URL(joined);
    if (base.origin !== target.origin) return false;
    const basePrefix = base.pathname
      .replace(/\/+$/, "")
      .replace(/\/v1(?:beta|alpha)?$/i, "");
    return (
      basePrefix === "" ||
      target.pathname === basePrefix ||
      target.pathname.startsWith(`${basePrefix}/`)
    );
  } catch {
    return false;
  }
}

export interface PollAsyncJobOptions<TState> {
  readonly pollUrl: string;
  readonly headers: Record<string, string>;
  readonly initialState: TState;
  readonly isDone: (state: TState) => boolean;
  readonly parseState: (json: Record<string, unknown>) =>
    | { readonly ok: true; readonly state: TState }
    | {
        readonly ok: false;
        readonly statusCode: number;
        readonly finalStatus?: string;
        readonly error: string;
      };
  readonly startedAtMs: number;
  readonly pollIntervalMs: number;
  readonly pollTimeoutMs: number;
  readonly signal?: AbortSignal;
  readonly timeoutError: string;
  readonly httpError: (status: number) => string;
  readonly invalidJsonError: string;
}

export type PollAsyncJobOutcome<TState> =
  | { readonly ok: true; readonly state: TState; readonly pollCount: number }
  | {
      readonly ok: false;
      readonly statusCode: number;
      readonly pollCount: number;
      readonly finalStatus?: string;
      readonly error: string;
    };

/**
 * Shared polling loop for long-running async video jobs with abort signal
 * awareness, deadline enforcement, and structured error reporting.
 */
export async function pollAsyncJob<TState>(
  options: PollAsyncJobOptions<TState>,
): Promise<PollAsyncJobOutcome<TState>> {
  const deadline = options.startedAtMs + options.pollTimeoutMs;
  let pollCount = 0;
  let state = options.initialState;

  const interrupted = (): PollAsyncJobOutcome<TState> =>
    options.signal?.aborted
      ? {
          ok: false,
          statusCode: 499,
          pollCount,
          finalStatus: "cancelled",
          error: "Cancelled",
        }
      : {
          ok: false,
          statusCode: 504,
          pollCount,
          finalStatus: "timeout",
          error: options.timeoutError,
        };
  const remaining = Math.ceil(deadline - performance.now());
  if (options.signal?.aborted || remaining <= 0) return interrupted();
  const { signal, cleanup } = createLinkedAbortController(
    options.signal,
    remaining,
  );
  try {
    while (!options.isDone(state)) {
      await abortableSleep(options.pollIntervalMs, signal);
      if (signal.aborted || performance.now() >= deadline) return interrupted();
      pollCount += 1;
      const pollResp = await fetchProbe(options.pollUrl, {
        headers: options.headers,
        signal,
        redirect: "manual",
      });
      const pollText = await pollResp.text();
      if (signal.aborted || performance.now() >= deadline) return interrupted();
      if (!pollResp.ok) {
        return {
          ok: false,
          statusCode: pollResp.status,
          pollCount,
          error: options.httpError(pollResp.status),
        };
      }
      const parsed = parseJsonObject(pollText);
      if (!parsed) {
        return {
          ok: false,
          statusCode: pollResp.status,
          pollCount,
          error: options.invalidJsonError,
        };
      }
      const next = options.parseState(parsed);
      if (!next.ok) {
        return {
          ok: false,
          statusCode: next.statusCode,
          pollCount,
          finalStatus: next.finalStatus,
          error: next.error,
        };
      }
      state = next.state;
    }

    return { ok: true, state, pollCount };
  } catch (error) {
    if (signal.aborted) return interrupted();
    throw error;
  } finally {
    cleanup();
  }
}

export async function callGeminiVideoLro(
  params: VideoGenerationParams,
): Promise<VideoGenerationResult> {
  const started = performance.now();
  const bareModel = params.model.replace(/^models\//, "");
  const useQueryKey = params.authScheme === "query-key";
  const keyQs = useQueryKey ? `?key=${encodeURIComponent(params.apiKey)}` : "";
  const authHeaders = buildAuthHeaders(
    params.apiKey,
    params.authScheme,
    "x-goog-api-key",
  );
  const submitUrl = joinGeminiUrl(
    params.baseUrl,
    `/models/${encodeURIComponent(bareModel)}:predictLongRunning`,
    keyQs,
  );
  const submitResp = await fetchProbe(submitUrl, {
    method: "POST",
    headers: { ...authHeaders, "content-type": "application/json" },
    body: JSON.stringify({ instances: [{ prompt: params.prompt }] }),
    signal: params.signal,
    redirect: "manual",
  });
  const submitText = await submitResp.text();
  if (!submitResp.ok) {
    return {
      statusCode: submitResp.status,
      pollCount: 0,
      error: submitText,
      latencyMs: performance.now() - started,
    };
  }
  const op = parseJsonObject(submitText);
  const opName =
    typeof op?.name === "string" && op.name.length > 0 ? op.name : undefined;
  if (!opName) {
    return {
      statusCode: submitResp.status,
      pollCount: 0,
      error: "Gemini video LRO response missing operation name",
      latencyMs: performance.now() - started,
    };
  }
  if (!isSafeRelativePath(opName)) {
    return {
      statusCode: 502,
      jobId: opName,
      pollCount: 0,
      error: "Gemini video LRO returned unsafe operation name",
      latencyMs: performance.now() - started,
    };
  }
  const pollUrl = joinGeminiUrl(
    params.baseUrl,
    `/${opName.replace(/^\/+/, "")}`,
    keyQs,
  );
  if (!safeStayWithinBase(params.baseUrl, pollUrl)) {
    return {
      statusCode: 502,
      jobId: opName,
      pollCount: 0,
      error: "Gemini video LRO operation path escaped base URL",
      latencyMs: performance.now() - started,
    };
  }

  const pollTimeoutMs = params.pollTimeoutMs ?? 30_000;
  const pollOutcome = await pollAsyncJob<Record<string, unknown>>({
    pollUrl,
    headers: authHeaders,
    initialState: op ?? {},
    isDone: (state) => state.done === true,
    parseState: (json) => ({ ok: true, state: json }),
    startedAtMs: started,
    pollIntervalMs: params.pollIntervalMs ?? 300,
    pollTimeoutMs,
    signal: params.signal,
    timeoutError: `Gemini video LRO ${opName} timed out after ${pollTimeoutMs}ms`,
    httpError: (status) => `Gemini LRO poll failed (${status})`,
    invalidJsonError: "Invalid JSON body while polling Gemini video LRO",
  });

  if (!pollOutcome.ok) {
    return {
      statusCode: pollOutcome.statusCode,
      jobId: opName,
      pollCount: pollOutcome.pollCount,
      finalStatus: pollOutcome.finalStatus,
      error: pollOutcome.error,
      latencyMs: performance.now() - started,
    };
  }

  const { state: currentOp, pollCount } = pollOutcome;
  if (currentOp.error) {
    return {
      statusCode: 500,
      jobId: opName,
      pollCount,
      finalStatus: "failed",
      error: JSON.stringify(currentOp.error).slice(0, 240),
      latencyMs: performance.now() - started,
    };
  }

  const opResp = asRecord(currentOp.response);
  const genResp = asRecord(opResp?.generateVideoResponse);
  const samples = Array.isArray(genResp?.generatedSamples)
    ? genResp.generatedSamples
    : [];
  const videoObj = asRecord(asRecord(samples[0])?.video);

  if (typeof videoObj?.bytesBase64Encoded === "string") {
    return {
      statusCode: 200,
      jobId: opName,
      pollCount,
      finalStatus: "completed",
      bytes: new Uint8Array(Buffer.from(videoObj.bytesBase64Encoded, "base64")),
      latencyMs: performance.now() - started,
    };
  }
  if (typeof videoObj?.uri === "string" && videoObj.uri.length > 0) {
    const rawUri = videoObj.uri;
    const isRelative = rawUri.startsWith("/");
    let videoUri: string;
    if (isRelative) {
      if (!isSafeRelativePath(rawUri)) {
        return {
          statusCode: 502,
          jobId: opName,
          pollCount,
          finalStatus: "completed",
          error: "Gemini video LRO returned unsafe relative download URI",
          latencyMs: performance.now() - started,
        };
      }
      videoUri = joinGeminiUrl(params.baseUrl, rawUri, keyQs);
      if (!safeStayWithinBase(params.baseUrl, videoUri)) {
        return {
          statusCode: 502,
          jobId: opName,
          pollCount,
          finalStatus: "completed",
          error: "Gemini video download URI escaped base URL",
          latencyMs: performance.now() - started,
        };
      }
    } else {
      await validateOutboundUrl(rawUri, { blockPrivateNetwork: true });
      const isSameOrigin =
        new URL(rawUri).origin === new URL(params.baseUrl).origin;
      videoUri =
        isSameOrigin && useQueryKey
          ? `${rawUri}${rawUri.includes("?") ? "&" : "?"}key=${encodeURIComponent(params.apiKey)}`
          : rawUri;
    }

    const dl = await safeDownloadUrl({
      url: videoUri,
      baseOriginUrl: params.baseUrl,
      headers: authHeaders,
      maxBytes: MAX_VIDEO_DOWNLOAD_BYTES,
      allowSingleRedirect: true,
      skipInitialSsrfCheck: isRelative,
      blockPrivateNetwork: true,
      signal: params.signal,
    });
    if (!dl.ok || !dl.bytes) {
      return {
        statusCode: dl.exceeded ? 200 : dl.statusCode,
        jobId: opName,
        pollCount,
        finalStatus: "completed",
        error: dl.exceeded
          ? "Downloaded Gemini video exceeded 100MB safety cap"
          : dl.error?.startsWith("Redirect missing Location")
            ? `Gemini video redirect missing Location (${dl.statusCode})`
            : `Gemini video download failed (${dl.statusCode})`,
        latencyMs: performance.now() - started,
      };
    }
    return {
      statusCode: 200,
      jobId: opName,
      pollCount,
      finalStatus: "completed",
      bytes: dl.bytes,
      latencyMs: performance.now() - started,
    };
  }

  return {
    statusCode: 200,
    jobId: opName,
    pollCount,
    finalStatus: "completed",
    error: "Gemini video LRO completed without video bytes or uri",
    latencyMs: performance.now() - started,
  };
}

function isOpenAiVideoTerminalFailure(status: string): boolean {
  return status === "failed" || status === "cancelled" || status === "error";
}

export async function callOpenAiVideoJob(
  params: VideoGenerationParams,
): Promise<VideoGenerationResult> {
  const started = performance.now();
  const authHeaders = buildAuthHeaders(
    params.apiKey,
    params.authScheme,
    "bearer",
  );
  const submitUrl = probeUrl(params, "/v1/videos");
  const submitResp = await fetchProbe(submitUrl, {
    method: "POST",
    headers: { ...authHeaders, "content-type": "application/json" },
    body: JSON.stringify({
      model: params.model,
      prompt: params.prompt,
      seconds: 4,
    }),
    signal: params.signal,
    redirect: "manual",
  });
  const submitText = await submitResp.text();
  if (!submitResp.ok) {
    return {
      statusCode: submitResp.status,
      pollCount: 0,
      error: submitText,
      latencyMs: performance.now() - started,
    };
  }
  const job = parseJsonObject(submitText);
  const jobId =
    typeof job?.id === "string" && job.id.length > 0 ? job.id : undefined;
  if (!jobId) {
    return {
      statusCode: submitResp.status,
      pollCount: 0,
      error: "Video submit response missing valid job id",
      latencyMs: performance.now() - started,
    };
  }
  const initialStatus = typeof job?.status === "string" ? job.status : "queued";
  if (isOpenAiVideoTerminalFailure(initialStatus)) {
    return {
      statusCode: 500,
      jobId,
      pollCount: 0,
      finalStatus: initialStatus,
      error:
        typeof job?.error === "string"
          ? job.error
          : `Video job ${initialStatus} immediately on submission`,
      latencyMs: performance.now() - started,
    };
  }

  const pollTimeoutMs = params.pollTimeoutMs ?? 30_000;
  const pollOutcome = await pollAsyncJob<string>({
    pollUrl: probeUrl(params, `/v1/videos/${encodeURIComponent(jobId)}`),
    headers: authHeaders,
    initialState: initialStatus,
    isDone: (status) => status === "completed" || status === "succeeded",
    parseState: (polled) => {
      const status =
        typeof polled.status === "string" ? polled.status : "unknown";
      if (isOpenAiVideoTerminalFailure(status)) {
        return {
          ok: false,
          statusCode: 500,
          finalStatus: status,
          error:
            typeof polled.error === "string"
              ? polled.error
              : `Video job ${status}`,
        };
      }
      return { ok: true, state: status };
    },
    startedAtMs: started,
    pollIntervalMs: params.pollIntervalMs ?? 300,
    pollTimeoutMs,
    signal: params.signal,
    timeoutError: `Video job ${jobId} did not finish within ${pollTimeoutMs}ms`,
    httpError: (status) => `Poll failed (${status})`,
    invalidJsonError: "Invalid JSON body while polling video job",
  });

  if (!pollOutcome.ok) {
    return {
      statusCode: pollOutcome.statusCode,
      jobId,
      pollCount: pollOutcome.pollCount,
      finalStatus: pollOutcome.finalStatus,
      error: pollOutcome.error,
      latencyMs: performance.now() - started,
    };
  }

  const { state: finalStatus, pollCount } = pollOutcome;
  const dlResp = await fetchProbe(
    probeUrl(params, `/v1/videos/${encodeURIComponent(jobId)}/content`),
    {
      headers: authHeaders,
      signal: params.signal,
      redirect: "manual",
    },
  );
  if (!dlResp.ok) {
    return {
      statusCode: dlResp.status,
      jobId,
      pollCount,
      finalStatus,
      error: `Video content download failed (${dlResp.status})`,
      latencyMs: performance.now() - started,
    };
  }
  const limited = await readResponseBytesWithLimit(
    dlResp,
    MAX_VIDEO_DOWNLOAD_BYTES,
  );
  if (limited.exceeded || !limited.bytes) {
    return {
      statusCode: 200,
      jobId,
      pollCount,
      finalStatus,
      error: "Downloaded video exceeded 100MB safety cap",
      latencyMs: performance.now() - started,
    };
  }
  return {
    statusCode: 200,
    jobId,
    pollCount,
    finalStatus,
    bytes: limited.bytes,
    latencyMs: performance.now() - started,
  };
}

export async function callVideoGenerationAsync(
  params: VideoGenerationParams,
): Promise<VideoGenerationResult> {
  return params.protocol === "gemini-generate"
    ? callGeminiVideoLro(params)
    : callOpenAiVideoJob(params);
}
