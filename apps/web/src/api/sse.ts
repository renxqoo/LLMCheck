import { SseDecoder, type SseFrame, type RunEvent } from "@llmcheck/spec";
import { ApiError, authHeaders } from "./client.ts";

export interface SseErrorPayload {
  code?: string;
  message: string;
}

export interface SubscribeRunEventsOptions {
  maxReconnects?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
}

export function parseSseErrorData(data: string): SseErrorPayload {
  try {
    const parsed = JSON.parse(data) as {
      code?: unknown;
      message?: unknown;
      error?: { code?: unknown; message?: unknown };
    };
    if (parsed && typeof parsed === "object") {
      const source =
        parsed.error && typeof parsed.error === "object"
          ? parsed.error
          : parsed;
      return {
        code: typeof source.code === "string" ? source.code : undefined,
        message:
          typeof source.message === "string" && source.message.trim().length > 0
            ? source.message
            : data,
      };
    }
  } catch {
    // plain text payload
  }
  return { message: data || "SSE stream error" };
}

export async function* readSseFrames(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const frames = new SseDecoder();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      for (const frame of frames.push(
        decoder.decode(value, { stream: true }),
      )) {
        if (!frame.isComment) yield frame;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

export function streamError(data: string): ApiError {
  const { message, code } = parseSseErrorData(data);
  return new ApiError(
    message,
    code === "RUN_NOT_FOUND" || code === "CALIBRATION_NOT_FOUND" ? 404 : 500,
    { code },
  );
}

export function subscribeRunEvents(
  runId: string,
  onEvent: (ev: RunEvent) => void,
  onClose?: () => void,
  onError?: (err: Error) => void,
  options?: SubscribeRunEventsOptions,
): () => void {
  return subscribeEvents(
    `/api/runs/${encodeURIComponent(runId)}/events`,
    (frame, lastSeq) => {
      if (frame.event === "error") throw streamError(frame.data);
      const ev = JSON.parse(frame.data) as RunEvent;
      if (ev.runId !== runId || !Number.isSafeInteger(ev.seq))
        throw new Error("Invalid run event");
      if (ev.seq <= lastSeq) return;
      onEvent(ev);
      return ev.type === "run.completed" ? "done" : ev.seq;
    },
    onClose,
    onError,
    options,
  );
}

// A sequence number advances the run cursor. Calibration progress only resets
// the retry count, since its event IDs restart on each connection.
export function subscribeEvents(
  url: string,
  deliver: (
    frame: SseFrame,
    lastSeq: number,
  ) => number | "progress" | "done" | undefined,
  onClose?: () => void,
  onError?: (err: Error) => void,
  options?: SubscribeRunEventsOptions,
): () => void {
  const maxReconnects = options?.maxReconnects ?? 5;
  const baseDelayMs = options?.baseDelayMs ?? 500;
  const maxDelayMs = options?.maxDelayMs ?? 8000;
  const ac = new AbortController();
  let lastSeq = 0;
  let attempt = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  function stop() {
    clearTimeout(retryTimer);
    ac.abort();
  }

  function finish(error?: Error) {
    if (ac.signal.aborted) return;
    stop();
    if (error) onError?.(error);
    onClose?.();
  }

  function retry(error: Error) {
    if (ac.signal.aborted) return;
    if (attempt >= maxReconnects) return finish(error);
    const delay = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt++);
    retryTimer = setTimeout(() => void connect(), delay);
  }

  async function connect() {
    if (ac.signal.aborted) return;
    try {
      const resp = await fetch(url, {
        headers: authHeaders({
          Accept: "text/event-stream",
          ...(lastSeq ? { "Last-Event-ID": String(lastSeq) } : {}),
        }),
        signal: ac.signal,
      });

      if (!resp.ok) {
        const text = await resp.text().catch(() => "");
        const payload = text.trim()
          ? parseSseErrorData(text)
          : { message: `SSE request failed (${resp.status})` };
        const error = new ApiError(payload.message, resp.status, {
          code: payload.code,
        });
        return isRetryableStatus(resp.status) ? retry(error) : finish(error);
      }

      if (resp.body) {
        for await (const frame of readSseFrames(resp.body)) {
          if (ac.signal.aborted) return;
          const result = deliver(frame, lastSeq);
          if (result === "done") return finish();
          if (result !== undefined) {
            if (typeof result === "number") lastSeq = result;
            attempt = 0;
          }
        }
      }

      // EOF without the terminal event is a disconnect, even on HTTP 200.
      throw new Error("Event stream ended before completion");
    } catch (err) {
      if (err instanceof ApiError) return finish(err);
      retry(err instanceof Error ? err : new Error(String(err)));
    }
  }

  void connect();
  return stop;
}
