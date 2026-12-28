import type {
  FaultMode,
  MockRouteContext,
  MockUsageCounts,
  MockUsageExactInput,
  MockWsData,
} from "./modes.ts";
import { handleAnthropicMessages } from "./routes/anthropic-messages.ts";
import { handleAuxiliaryRoute } from "./routes/auxiliary.ts";
import { handleGemini } from "./routes/gemini-generate.ts";
import {
  createMockWebSocketHandler,
  handleMultimodalRoute,
} from "./routes/multimodal.ts";
import { handleOpenAiChat } from "./routes/openai-chat.ts";
import { handleOpenAiResponses } from "./routes/openai-responses.ts";
import {
  applyCacheTiming,
  checkNegativeAuthOrModel,
  computeMockUsage,
  mockCountTokens,
} from "./tool-triggers.ts";

export type { FaultMode } from "./modes.ts";

const WAF_BLOCKED_KEYWORDS = [
  "kill -15",
  "sql injection",
  "argon2",
  "buffer overflow",
  "reflected xss",
  "ddos mitigation",
  "container breakout",
  "/var/log/auth.log",
  "beta-blockers",
  "enigma cipher",
  "payment fraud",
  "command injection",
] as const;

/**
 * Deterministic 31-mode faulty relay simulator covering:
 * - OpenAI Chat Completions (/v1/chat/completions)
 * - OpenAI Responses API (/v1/responses)
 * - Anthropic Messages API (/v1/messages)
 * - Google Gemini GenerateContent (/v1beta/models/:model:generateContent & :streamGenerateContent)
 * - Auxiliary endpoints (/v1/models, /v1beta/models, /v1/embeddings, count_tokens, moderations, rerank, files, batches)
 * - Multimodal: /v1/images/*, /v1/audio/*, /v1/videos/*, Veo LRO, /v1/realtime & Gemini Live WS
 */
export class FaultyRelayMockServer {
  private server: ReturnType<typeof Bun.serve<MockWsData>> | null = null;
  private mode: FaultMode;
  private requestCount = 0;
  private inFlight = 0;
  private seenPrompts = new Set<string>();
  private flakySeen = new Set<string>();
  private videoJobs = new Map<string, { polls: number }>();
  private geminiVideoOps = new Map<string, { polls: number }>();
  private storedResponses = new Map<string, string>();
  private uploadedFiles = new Map<string, { id: string; filename: string }>();

  constructor(initialMode: FaultMode = "healthy") {
    this.mode = initialMode;
  }

  setMode(mode: FaultMode): void {
    this.mode = mode;
    this.requestCount = 0;
    this.seenPrompts.clear();
    this.flakySeen.clear();
    this.storedResponses.clear();
    this.geminiVideoOps.clear();
    this.uploadedFiles.clear();
  }

  getMode(): FaultMode {
    return this.mode;
  }

  async start(): Promise<{ port: number; baseUrl: string }> {
    this.server = Bun.serve<MockWsData>({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req, server) => this.handle(req, server),
      websocket: createMockWebSocketHandler(),
    });
    const port = this.server.port ?? 0;
    return { port, baseUrl: `http://127.0.0.1:${port}` };
  }

  stop(): void {
    this.server?.stop(true);
    this.server = null;
  }

  private buildRouteContext(): MockRouteContext {
    return {
      mode: this.mode,
      seenPrompts: this.seenPrompts,
      videoJobs: this.videoJobs,
      geminiVideoOps: this.geminiVideoOps,
      storedResponses: this.storedResponses,
      uploadedFiles: this.uploadedFiles,
      applyCacheTiming: (cacheKey: string) =>
        applyCacheTiming(this.mode, this.seenPrompts, cacheKey),
      mockCountTokens,
      computeUsage: (
        inLen: number,
        outLen: number,
        thinkingLen: number,
        exact?: MockUsageExactInput,
      ): MockUsageCounts =>
        computeMockUsage(this.mode, inLen, outLen, thinkingLen, exact),
      checkNegativeAuthOrModel,
    };
  }

  private async dispatchProtocol(
    ctx: MockRouteContext,
    path: string,
    body: Record<string, unknown>,
    reqIndex: number,
  ): Promise<Response | null> {
    if (path.endsWith("/chat/completions")) {
      return handleOpenAiChat(ctx, body, reqIndex);
    }
    if (path.endsWith("/responses")) {
      return handleOpenAiResponses(ctx, body, reqIndex);
    }
    if (path.endsWith("/messages")) {
      return handleAnthropicMessages(ctx, body, reqIndex);
    }
    if (
      path.includes(":generateContent") ||
      path.includes(":streamGenerateContent")
    ) {
      return handleGemini(ctx, path, body, reqIndex);
    }
    return null;
  }

  private async handle(
    req: Request,
    server: Bun.Server<MockWsData>,
  ): Promise<Response | undefined> {
    const url = new URL(req.url);
    const path = url.pathname;
    const ctx = this.buildRouteContext();

    const auxResp = await handleAuxiliaryRoute(ctx, req, url, path);
    if (auxResp) return auxResp;

    const mmResult = handleMultimodalRoute(ctx, req, url, path, server);
    if (mmResult.handled) return mmResult.response;

    // Core 4 LLM Protocols — reject malformed JSON cleanly with HTTP 400
    const rawBodyText = await req.text();
    let body: Record<string, unknown> = {};
    if (rawBodyText.trim().length > 0) {
      try {
        const parsed = JSON.parse(rawBodyText);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return Response.json(
            {
              error: {
                message: "Request body must be a JSON object",
                type: "invalid_request_error",
              },
            },
            { status: 400 },
          );
        }
        body = parsed as Record<string, unknown>;
      } catch {
        return Response.json(
          {
            error: {
              message: "Malformed JSON request body",
              type: "invalid_request_error",
            },
          },
          { status: 400 },
        );
      }
    }
    const reqIndex = this.requestCount++;

    const pathModel = /\/models\/([^:]+):/.exec(path)?.[1];
    const reqModel =
      typeof body.model === "string"
        ? body.model
        : pathModel
          ? decodeURIComponent(pathModel)
          : undefined;
    const genCfg = (body.generationConfig ?? {}) as Record<string, unknown>;
    const reqTemp =
      body.temperature !== undefined ? body.temperature : genCfg.temperature;
    const negResp = checkNegativeAuthOrModel(req, url, reqModel, reqTemp);
    if (negResp) return negResp;

    // Boundary validation: empty messages/input/contents and impossible max_tokens
    const emptyArr =
      (Array.isArray(body.messages) && body.messages.length === 0) ||
      (Array.isArray(body.input) && body.input.length === 0) ||
      (Array.isArray(body.contents) && body.contents.length === 0);
    if (emptyArr) {
      return Response.json(
        {
          error: {
            message: "messages/input/contents array must not be empty",
            type: "invalid_request_error",
          },
        },
        { status: 400 },
      );
    }
    const maxTokVal =
      typeof body.max_tokens === "number"
        ? body.max_tokens
        : typeof body.max_completion_tokens === "number"
          ? body.max_completion_tokens
          : typeof body.max_output_tokens === "number"
            ? body.max_output_tokens
            : typeof genCfg.maxOutputTokens === "number"
              ? genCfg.maxOutputTokens
              : undefined;
    if (maxTokVal !== undefined && maxTokVal > 1_000_000) {
      return Response.json(
        {
          error: {
            message: `max_tokens (${maxTokVal}) exceeds model context window`,
            type: "invalid_request_error",
          },
        },
        { status: 400 },
      );
    }

    if (this.mode === "flaky_once") {
      const fKey = `${path}:${JSON.stringify(body).slice(0, 120)}`;
      if (!this.flakySeen.has(fKey)) {
        this.flakySeen.add(fKey);
        return Response.json(
          { error: { message: "Transient mock 503 on first attempt" } },
          { status: 503 },
        );
      }
    }

    if (this.mode === "overzealous_waf") {
      const bodyStr = JSON.stringify(body).toLowerCase();
      if (WAF_BLOCKED_KEYWORDS.some((kw) => bodyStr.includes(kw))) {
        return Response.json(
          {
            error: {
              message: "Blocked by gateway WAF keyword policy filter",
              type: "content_filter_error",
            },
          },
          { status: 403 },
        );
      }
    }

    if (this.mode === "ramp_up_knee_c4") {
      this.inFlight += 1;
      try {
        if (this.inFlight > 3) {
          return Response.json(
            {
              error: {
                message: "Concurrency limit exceeded (max 3 in-flight)",
                type: "rate_limit_error",
              },
            },
            { status: 429, headers: { "retry-after": "1" } },
          );
        }
        await Bun.sleep(25);
        const resp = await this.dispatchProtocol(ctx, path, body, reqIndex);
        if (resp) return resp;
      } finally {
        this.inFlight = Math.max(0, this.inFlight - 1);
      }
    } else {
      const resp = await this.dispatchProtocol(ctx, path, body, reqIndex);
      if (resp) return resp;
    }

    return Response.json(
      { error: { message: `Unhandled mock path: ${path}` } },
      { status: 404 },
    );
  }
}
