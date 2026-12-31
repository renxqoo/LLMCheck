import type { AuthScheme, ProtocolId } from "@llmcheck/spec";
import { joinRelayUrl } from "@llmcheck/wire-proxy";
import { asRecord, buildAuthHeaders } from "../adapters/helpers.ts";
import { createTestWavBytes } from "../fixtures/media-fixtures.ts";
import { parseJsonObject } from "../json.ts";

export interface RealtimeProbeParams {
  baseUrl: string;
  apiKey: string;
  protocol?: ProtocolId;
  authScheme?: AuthScheme;
  model: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type RealtimeProbeResult = {
  connected: boolean;
  messagesReceived: number;
  eventTypes: string[];
  ttftMs?: number;
  error?: string;
};

interface RealtimeSessionController {
  send(payload: Record<string, unknown>): void;
  recordEvent(eventType: string): void;
  markPromptSent(): void;
  markModelResponse(): void;
  hasModelResponse(): boolean;
  hasEvent(eventType: string): boolean;
  eventCount(): number;
  finish(error?: string): void;
}

interface RealtimeSessionDriver {
  readonly url: string;
  readonly headers: Record<string, string>;
  onOpen(ctrl: RealtimeSessionController): void;
  onMessage(
    parsed: Record<string, unknown>,
    ctrl: RealtimeSessionController,
  ): void;
}

async function decodeWsPayload(data: unknown): Promise<string> {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) {
    return new TextDecoder().decode(new Uint8Array(data));
  }
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    );
  }
  if (data instanceof Blob) {
    return data.text();
  }
  return String(data);
}

function runRealtimeWebSocketLifecycle(
  driver: RealtimeSessionDriver,
  options: { readonly timeoutMs: number; readonly signal?: AbortSignal },
): Promise<RealtimeProbeResult> {
  if (options.signal?.aborted) {
    return Promise.resolve({
      connected: false,
      messagesReceived: 0,
      eventTypes: [],
      error: "Aborted by signal",
    });
  }

  const started = performance.now();

  return new Promise((resolve) => {
    let settled = false;
    let connected = false;
    let receivedModelResponse = false;
    let promptSentAtMs: number | undefined;
    let ttftMs: number | undefined;
    const timerRef: { id?: ReturnType<typeof setTimeout> } = {};
    let ws: WebSocket | undefined;
    const eventTypes: string[] = [];

    const finish = (error?: string) => {
      if (settled) return;
      settled = true;
      if (timerRef.id !== undefined) clearTimeout(timerRef.id);
      options.signal?.removeEventListener("abort", onAbort);
      try {
        ws?.close(1000, "probe done");
      } catch {
        // ignore close race
      }
      resolve({
        connected,
        messagesReceived: eventTypes.length,
        eventTypes,
        ttftMs,
        error,
      });
    };

    const onAbort = () => finish("Aborted by signal");
    options.signal?.addEventListener("abort", onAbort, { once: true });

    timerRef.id = setTimeout(
      () =>
        finish(
          !connected
            ? "Realtime WebSocket timeout"
            : receivedModelResponse
              ? undefined
              : "Realtime WebSocket timed out waiting for model response",
        ),
      options.timeoutMs,
    );

    const WsCtor = WebSocket as unknown as new (
      url: string,
      opts?: { headers?: Record<string, string> },
    ) => WebSocket;
    try {
      ws = new WsCtor(driver.url, { headers: driver.headers });
    } catch (err) {
      finish(err instanceof Error ? err.message : String(err));
      return;
    }

    const ctrl: RealtimeSessionController = {
      send: (payload) => ws?.send(JSON.stringify(payload)),
      recordEvent: (eventType) => eventTypes.push(eventType),
      markPromptSent: () => {
        if (promptSentAtMs === undefined) {
          promptSentAtMs = performance.now();
        }
      },
      markModelResponse: () => {
        if (ttftMs === undefined) {
          ttftMs =
            Math.round(
              Math.max(0, performance.now() - (promptSentAtMs ?? started)) *
                100,
            ) / 100;
        }
        receivedModelResponse = true;
      },
      hasModelResponse: () => receivedModelResponse,
      hasEvent: (eventType) => eventTypes.includes(eventType),
      eventCount: () => eventTypes.length,
      finish,
    };

    ws.addEventListener("open", () => {
      connected = true;
      driver.onOpen(ctrl);
    });

    ws.addEventListener("message", async (event) => {
      const rawPayload = await decodeWsPayload(event.data);
      const parsed = parseJsonObject(rawPayload);
      if (!parsed) {
        eventTypes.push("non-json");
        finish("Realtime server sent non-JSON frame");
        return;
      }
      driver.onMessage(parsed, ctrl);
    });

    ws.addEventListener("error", () => finish("WebSocket connection error"));
    ws.addEventListener("close", () =>
      finish(
        !connected
          ? "Closed before open"
          : receivedModelResponse
            ? undefined
            : "Closed before receiving model response",
      ),
    );
  });
}

function toWebSocketUrl(httpUrl: string): string {
  return httpUrl.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:");
}

export function runGeminiLiveSession(
  params: RealtimeProbeParams,
): Promise<RealtimeProbeResult> {
  const httpUrl = joinRelayUrl(
    params.baseUrl,
    "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent",
    params.authScheme === "query-key"
      ? `?key=${encodeURIComponent(params.apiKey)}`
      : "",
  );
  const headers = buildAuthHeaders(
    params.apiKey,
    params.authScheme,
    "x-goog-api-key",
  );
  const modelName = params.model.startsWith("models/")
    ? params.model
    : `models/${params.model}`;

  return runRealtimeWebSocketLifecycle(
    {
      url: toWebSocketUrl(httpUrl),
      headers,
      onOpen(ctrl) {
        ctrl.send({
          setup: {
            model: modelName,
            generationConfig: { responseModalities: ["TEXT"] },
          },
        });
      },
      onMessage(parsed, ctrl) {
        if (parsed.error) {
          ctrl.recordEvent("error");
          ctrl.finish(JSON.stringify(parsed.error).slice(0, 200));
          return;
        }
        if ("setupComplete" in parsed) {
          ctrl.recordEvent("setupComplete");
          ctrl.markPromptSent();
          ctrl.send({
            clientContent: {
              turns: [{ role: "user", parts: [{ text: "Say OK" }] }],
              turnComplete: true,
            },
          });
          return;
        }
        if ("serverContent" in parsed) {
          ctrl.recordEvent("serverContent");
          ctrl.markModelResponse();
          ctrl.finish();
          return;
        }
        ctrl.recordEvent(Object.keys(parsed)[0] ?? "unknown");
      },
    },
    { timeoutMs: params.timeoutMs ?? 5000, signal: params.signal },
  );
}

export function runOpenAiRealtimeSession(
  params: RealtimeProbeParams,
): Promise<RealtimeProbeResult> {
  const httpUrl = joinRelayUrl(
    params.baseUrl,
    "/v1/realtime",
    `?model=${encodeURIComponent(params.model)}`,
  );
  const headers = buildAuthHeaders(params.apiKey, params.authScheme, "bearer", {
    "OpenAI-Beta": "realtime=v1",
  });

  return runRealtimeWebSocketLifecycle(
    {
      url: toWebSocketUrl(httpUrl),
      headers,
      onOpen(ctrl) {
        ctrl.send({
          type: "session.update",
          session: { modalities: ["text", "audio"] },
        });
        const pcmFrame = Buffer.from(
          createTestWavBytes(120).subarray(44),
        ).toString("base64");
        ctrl.send({
          type: "input_audio_buffer.append",
          audio: pcmFrame,
        });
        ctrl.send({ type: "input_audio_buffer.commit" });
        ctrl.markPromptSent();
        ctrl.send({
          type: "response.create",
          response: { instructions: "Say OK" },
        });
      },
      onMessage(parsed, ctrl) {
        const t = typeof parsed.type === "string" ? parsed.type : "unknown";
        ctrl.recordEvent(t);
        if (t === "error") {
          const errObj = asRecord(parsed.error);
          const errMsg =
            typeof errObj?.message === "string"
              ? errObj.message
              : "Realtime server returned error event";
          ctrl.finish(errMsg);
          return;
        }
        // Only timestamp model response on actual content/terminal events (not `response.created` control ack)
        if (
          t === "response.text.delta" ||
          t === "response.audio.delta" ||
          t === "response.audio_transcript.delta" ||
          t === "response.content_part.added" ||
          t === "response.output_item.done" ||
          t === "response.done"
        ) {
          ctrl.markModelResponse();
        }
        if (t === "response.audio.delta" && !ctrl.hasEvent("barge_in_sent")) {
          ctrl.recordEvent("barge_in_sent");
          ctrl.send({ type: "response.cancel" });
        }
        if (
          t === "response.done" ||
          (ctrl.hasModelResponse() && ctrl.eventCount() >= 3)
        ) {
          ctrl.finish();
        }
      },
    },
    { timeoutMs: params.timeoutMs ?? 5000, signal: params.signal },
  );
}

export async function callRealtimeWebSocketProbe(
  params: RealtimeProbeParams,
): Promise<RealtimeProbeResult> {
  return params.protocol === "gemini-generate"
    ? runGeminiLiveSession(params)
    : runOpenAiRealtimeSession(params);
}
