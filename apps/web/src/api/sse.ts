import type { RunEvent } from "@llmcheck/spec";
import { ApiError, authHeaders, getToken } from "./client.ts";

export interface SseFrame {
  event?: string;
  id?: string;
  retry?: number;
  data: string;
}

export interface SseErrorPayload {
  code?: string;
  message: string;
}

export interface SubscribeRunEventsOptions {
  maxReconnects?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
}

const RUN_EVENT_TYPES = [
  "run.started",
  "case.started",
  "step.completed",
  "wire.captured",
  "budget.updated",
  "case.finished",
  "run.completed",
] as const;

export function parseSseFrameBlock(block: string): SseFrame | null {
  const lines = block.split(/\r?\n/);
  let event: string | undefined;
  let id: string | undefined;
  let retry: number | undefined;
  const dataLines: string[] = [];

  for (const line of lines) {
    if (line === "" || line.startsWith(":")) {
      continue;
    }
    const colonIdx = line.indexOf(":");
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    let value = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }
    switch (field) {
      case "event":
        event = value;
        break;
      case "data":
        dataLines.push(value);
        break;
      case "id":
        if (!value.includes("\0")) {
          id = value;
        }
        break;
      case "retry":
        if (/^\d+$/.test(value)) {
          retry = Number(value);
        }
        break;
      default:
        break;
    }
  }

  if (dataLines.length === 0) {
    return null;
  }

  return {
    ...(event !== undefined ? { event } : {}),
    ...(id !== undefined ? { id } : {}),
    ...(retry !== undefined ? { retry } : {}),
    data: dataLines.join("\n"),
  };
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

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function createSseApiError(data: string): ApiError {
  const payload = parseSseErrorData(data);
  const status = payload.code === "RUN_NOT_FOUND" ? 404 : 500;
  return new ApiError(payload.message, status, { code: payload.code });
}

export function subscribeRunEvents(
  runId: string,
  onEvent: (ev: RunEvent) => void,
  onClose?: () => void,
  onError?: (err: Error) => void,
  options?: SubscribeRunEventsOptions,
): () => void {
  const token = getToken();
  const url = `/api/runs/${encodeURIComponent(runId)}/events`;
  let closed = false;

  const closeOnce = () => {
    if (!closed) {
      closed = true;
      onClose?.();
    }
  };

  // When Bearer token auth is enabled, use fetch-based SSE reader so Authorization header is sent
  if (token) {
    const maxReconnects = options?.maxReconnects ?? 5;
    const baseDelayMs = options?.baseDelayMs ?? 500;
    const maxDelayMs = options?.maxDelayMs ?? 8000;

    let stopped = false;
    let lastEventId: string | undefined;
    let attempt = 0;
    let currentAc: AbortController | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const failAndClose = (err: Error) => {
      stopped = true;
      currentAc?.abort();
      if (!closed) {
        onError?.(err);
      }
      closeOnce();
    };

    const handleFrame = (frame: SseFrame): "continue" | "stop" => {
      if (frame.id !== undefined) {
        lastEventId = frame.id;
      }
      if (frame.event === "error") {
        failAndClose(createSseApiError(frame.data));
        return "stop";
      }
      try {
        const parsed = JSON.parse(frame.data) as RunEvent;
        if (lastEventId === undefined && typeof parsed.seq === "number") {
          lastEventId = String(parsed.seq);
        }
        onEvent(parsed);
        if (parsed.type === "run.completed") {
          stopped = true;
          currentAc?.abort();
          closeOnce();
          return "stop";
        }
      } catch {
        // ignore malformed JSON frame
      }
      return "continue";
    };

    const scheduleReconnect = (err: Error) => {
      if (stopped) return;
      attempt += 1;
      if (attempt > maxReconnects) {
        failAndClose(err);
        return;
      }
      const delay = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (!stopped) {
          void connect();
        }
      }, delay);
    };

    const connect = async () => {
      if (stopped) return;
      const ac = new AbortController();
      currentAc = ac;

      try {
        const headers: Record<string, string> = {
          Accept: "text/event-stream",
          ...authHeaders(),
          ...(lastEventId !== undefined
            ? { "Last-Event-ID": lastEventId }
            : {}),
        };
        const resp = await fetch(url, { headers, signal: ac.signal });
        if (stopped) return;

        if (!resp.ok) {
          const text = await resp.text().catch(() => "");
          const payload = text.trim()
            ? parseSseErrorData(text)
            : { message: `SSE request failed (${resp.status})` };
          const apiErr = new ApiError(payload.message, resp.status, {
            code: payload.code,
          });
          if (isRetryableStatus(resp.status)) {
            scheduleReconnect(apiErr);
          } else {
            failAndClose(apiErr);
          }
          return;
        }

        if (!resp.body) {
          closeOnce();
          return;
        }

        attempt = 0;
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";

        while (!stopped) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const blocks = buf.split(/\r?\n\r?\n/);
          buf = blocks.pop() ?? "";
          for (const block of blocks) {
            const frame = parseSseFrameBlock(block);
            if (!frame) continue;
            if (handleFrame(frame) === "stop") {
              return;
            }
          }
        }

        if (!stopped) {
          buf += decoder.decode();
          if (buf.trim().length > 0) {
            const trailing = parseSseFrameBlock(buf);
            if (trailing && handleFrame(trailing) === "stop") {
              return;
            }
          }
          closeOnce();
        }
      } catch (err) {
        if (stopped || ac.signal.aborted) {
          return;
        }
        const errorObj = err instanceof Error ? err : new Error(String(err));
        scheduleReconnect(errorObj);
      }
    };

    void connect();

    return () => {
      stopped = true;
      closed = true;
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      currentAc?.abort();
    };
  }

  const es = new EventSource(url);
  for (const type of RUN_EVENT_TYPES) {
    es.addEventListener(type, (msg) => {
      if (closed) return;
      try {
        const parsed = JSON.parse((msg as MessageEvent).data) as RunEvent;
        onEvent(parsed);
        if (parsed.type === "run.completed") {
          es.close();
          closeOnce();
        }
      } catch {
        // ignore parse error
      }
    });
  }

  // Handle both structured server `event: error` frames (MessageEvent with data) and native disconnect errors
  es.addEventListener("error", (ev) => {
    if (closed) return;
    const msgEvent = ev as MessageEvent<unknown>;
    if (typeof msgEvent.data === "string" && msgEvent.data.length > 0) {
      es.close();
      onError?.(createSseApiError(msgEvent.data));
      closeOnce();
      return;
    }
    // Preserve native Last-Event-ID reconnect while CONNECTING; close only when permanently CLOSED
    if (es.readyState === EventSource.CLOSED) {
      onError?.(new Error("SSE connection closed"));
      closeOnce();
    }
  });

  return () => {
    closed = true;
    es.close();
  };
}
