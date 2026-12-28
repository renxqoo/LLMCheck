import {
  createTestMp4Bytes,
  createTestPngBytes,
  createTestWavBytes,
} from "@llmcheck/protocols";
import type { MockRouteContext, MockWsData } from "../modes.ts";

export type MultimodalRouteResult =
  | { readonly handled: true; readonly response: Response | undefined }
  | { readonly handled: false };

export function createMockWebSocketHandler(): Bun.WebSocketHandler<MockWsData> {
  return {
    open(ws) {
      if (!ws.data.isGeminiLive) {
        ws.send(
          JSON.stringify({ type: "session.created", model: ws.data.model }),
        );
      }
    },
    message(ws, msg) {
      const text = String(msg);
      if (ws.data.isGeminiLive) {
        if (text.includes('"setup"')) {
          ws.send(JSON.stringify({ setupComplete: {} }));
        } else if (text.includes('"clientContent"')) {
          ws.send(
            JSON.stringify({
              serverContent: {
                modelTurn: { parts: [{ text: "OK" }] },
                turnComplete: true,
              },
            }),
          );
        }
        return;
      }
      if (text.includes("input_audio_buffer.commit")) {
        ws.send(JSON.stringify({ type: "input_audio_buffer.committed" }));
        return;
      }
      if (text.includes("response.cancel")) {
        ws.send(JSON.stringify({ type: "response.cancelled" }));
        return;
      }
      if (text.includes("response.create")) {
        ws.send(
          JSON.stringify({ type: "response.audio.delta", delta: "AAAA" }),
        );
        ws.send(JSON.stringify({ type: "response.done", status: "completed" }));
      }
    },
  };
}

export function handleMultimodalRoute(
  ctx: MockRouteContext,
  req: Request,
  url: URL,
  path: string,
  server: Bun.Server<MockWsData>,
): MultimodalRouteResult {
  // Realtime WebSocket (OpenAI /v1/realtime & Gemini Live BidiGenerateContent)
  if (
    (path.includes("/realtime") || path.includes("BidiGenerateContent")) &&
    req.headers.get("upgrade")?.toLowerCase() === "websocket"
  ) {
    if (ctx.mode === "corrupt_media") {
      return {
        handled: true,
        response: new Response("Realtime disabled", { status: 503 }),
      };
    }
    const upgraded = server.upgrade(req, {
      data: {
        model: url.searchParams.get("model") ?? "gpt-4o-realtime-preview",
        isGeminiLive: path.includes("BidiGenerateContent"),
      },
    });
    return {
      handled: true,
      response: upgraded
        ? undefined
        : new Response("Upgrade failed", { status: 500 }),
    };
  }

  // Image Edit
  if (path.endsWith("/images/edits") && req.method === "POST") {
    const bytes =
      ctx.mode === "corrupt_media"
        ? new Uint8Array([0, 1, 2, 3])
        : createTestPngBytes(64, 64);
    return {
      handled: true,
      response: Response.json({
        created: Math.floor(Date.now() / 1000),
        data: [{ b64_json: Buffer.from(bytes).toString("base64") }],
      }),
    };
  }

  // Gemini Veo Async LRO Video
  if (path.includes(":predictLongRunning") && req.method === "POST") {
    const opName = `operations/veo_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`;
    ctx.geminiVideoOps.set(opName, { polls: 0 });
    return {
      handled: true,
      response: Response.json({ name: opName, done: false }),
    };
  }
  const veoOpMatch = /\/v1beta\/(operations\/[^/]+)$/.exec(path);
  if (veoOpMatch && req.method === "GET") {
    const opName = veoOpMatch[1]!;
    const job = ctx.geminiVideoOps.get(opName) ?? { polls: 0 };
    job.polls += 1;
    ctx.geminiVideoOps.set(opName, job);
    const bytes =
      ctx.mode === "corrupt_media" ? new Uint8Array(8) : createTestMp4Bytes();
    return {
      handled: true,
      response: Response.json({
        name: opName,
        done: job.polls >= 1,
        response: {
          generateVideoResponse: {
            generatedSamples: [
              {
                video: {
                  bytesBase64Encoded: Buffer.from(bytes).toString("base64"),
                },
              },
            ],
          },
        },
      }),
    };
  }

  // Image Gen
  if (path.endsWith("/images/generations")) {
    const bytes =
      ctx.mode === "corrupt_media"
        ? new Uint8Array([0, 1, 2, 3])
        : createTestPngBytes(32, 32);
    return {
      handled: true,
      response: Response.json({
        created: Math.floor(Date.now() / 1000),
        data: [{ b64_json: Buffer.from(bytes).toString("base64") }],
      }),
    };
  }

  // Audio TTS
  if (path.endsWith("/audio/speech")) {
    const bytes =
      ctx.mode === "corrupt_media"
        ? new Uint8Array(4)
        : createTestWavBytes(300);
    return {
      handled: true,
      response: new Response(Buffer.from(bytes), {
        status: 200,
        headers: { "content-type": "audio/wav" },
      }),
    };
  }

  // Audio STT
  if (path.endsWith("/audio/transcriptions")) {
    return {
      handled: true,
      response: Response.json({
        text: "LLMCheck audio synthesis verification.",
      }),
    };
  }

  // Video Async
  if (path.endsWith("/videos") && req.method === "POST") {
    const id = `vid_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`;
    ctx.videoJobs.set(id, { polls: 0 });
    return {
      handled: true,
      response: Response.json({ id, status: "queued" }),
    };
  }
  const vidPoll = /\/videos\/([^/]+)$/.exec(path);
  if (vidPoll && req.method === "GET") {
    const id = vidPoll[1]!;
    const job = ctx.videoJobs.get(id) ?? { polls: 0 };
    job.polls += 1;
    ctx.videoJobs.set(id, job);
    return {
      handled: true,
      response: Response.json({
        id,
        status: job.polls >= 1 ? "completed" : "in_progress",
      }),
    };
  }
  const vidContent = /\/videos\/([^/]+)\/content$/.exec(path);
  if (vidContent && req.method === "GET") {
    const bytes =
      ctx.mode === "corrupt_media" ? new Uint8Array(8) : createTestMp4Bytes();
    return {
      handled: true,
      response: new Response(Buffer.from(bytes), {
        status: 200,
        headers: { "content-type": "video/mp4" },
      }),
    };
  }

  return { handled: false };
}
