import OpenAI from "openai";
import {
  DRIVER_SUPPORTED_PROTOCOLS,
  type AuthScheme,
  type ProtocolId,
} from "@llmcheck/spec";
import {
  buildOpenAiChatRequest,
  buildOpenAiResponsesRequest,
  parseOpenAiChatJson,
  parseOpenAiResponsesJson,
  type NormalizedRequest,
  type NormalizedResponse,
} from "@llmcheck/protocols";
import type {
  DriverAvailability,
  DriverExecutionContext,
  ExecutionDriver,
  ImagePrompt,
} from "../types.ts";
import {
  attachNonStreamWaterfall,
  readSdkEvents,
  sdkErrorResponse,
} from "./sdk-stream.ts";

function normalizeOpenAiBaseUrl(proxyBaseUrl: string): string {
  const clean = proxyBaseUrl.replace(/\/+$/, "");
  return clean.endsWith("/v1") ? clean : `${clean}/v1`;
}

function canRecoverHistory(err: unknown, req: NormalizedRequest): boolean {
  if (
    !req.previousResponseId ||
    !req.previousResponseHistory?.length ||
    req.extraBody ||
    !(err instanceof OpenAI.APIError) ||
    err.status !== 400
  ) {
    return false;
  }
  return (
    err.code === "previous_response_not_found" ||
    (err.param === "previous_response_id" && err.code === "invalid_parameter")
  );
}

export class OpenAiSdkDriver implements ExecutionDriver {
  readonly id = "openai-sdk" as const;
  readonly kind = "core-sdk" as const;
  readonly supportedProtocols: readonly ProtocolId[] =
    DRIVER_SUPPORTED_PROTOCOLS["openai-sdk"];

  private createClient(
    ctx: DriverExecutionContext,
    authScheme: AuthScheme | undefined,
    timeoutMs?: number,
  ): OpenAI {
    const defaultHeaders: Record<string, string | null> | undefined =
      authScheme === "api-key"
        ? { "api-key": ctx.apiKey, authorization: null }
        : authScheme === "x-api-key"
          ? { "x-api-key": ctx.apiKey, authorization: null }
          : undefined;
    return new OpenAI({
      apiKey: ctx.apiKey,
      baseURL: normalizeOpenAiBaseUrl(ctx.proxyBaseUrl),
      defaultHeaders,
      maxRetries: 0,
      ...(timeoutMs !== undefined ? { timeout: timeoutMs } : {}),
    });
  }

  async checkAvailability(): Promise<DriverAvailability> {
    return {
      id: this.id,
      kind: this.kind,
      available: true,
      version: "openai",
      supportedProtocols: [...this.supportedProtocols],
    };
  }

  async generateImage(ctx: DriverExecutionContext, params: ImagePrompt) {
    const client = this.createClient(ctx, ctx.authScheme, params.timeoutMs);
    try {
      const { data, response } = await client.images
        .generate(
          {
            model: ctx.model,
            prompt: params.prompt,
            n: 1,
            quality: params.quality,
            size: params.size,
            output_format: "png",
          },
          { signal: ctx.signal },
        )
        .withResponse();
      const encoded =
        data.data?.length === 1 ? data.data[0]?.b64_json : undefined;
      return {
        statusCode: response.status,
        bytes: encoded ? Buffer.from(encoded, "base64") : undefined,
        returnedModel: data.model,
        quality: data.quality,
        usage: data.usage
          ? {
              inputTokens: data.usage.input_tokens,
              outputTokens: data.usage.output_tokens,
              totalTokens: data.usage.total_tokens,
            }
          : undefined,
        error: encoded ? undefined : "Expected one inline PNG image",
      };
    } catch (err) {
      if (!(err instanceof OpenAI.APIError)) throw err;
      return { statusCode: err.status ?? 0, error: err.message.slice(0, 400) };
    }
  }

  async executePrompt(
    ctx: DriverExecutionContext,
    req: NormalizedRequest,
  ): Promise<NormalizedResponse> {
    const authScheme = req.authScheme ?? ctx.authScheme;
    const client = this.createClient(ctx, authScheme);
    const startedAt = performance.now();

    if (ctx.protocol === "openai-responses") {
      let opened = false;
      try {
        const { body } = buildOpenAiResponsesRequest(
          ctx.proxyBaseUrl,
          ctx.apiKey,
          req,
        );
        const params =
          body as unknown as OpenAI.Responses.ResponseCreateParamsNonStreaming;
        const options = { signal: ctx.signal, headers: req.headers };
        if (body.stream) {
          const events = await client.responses.create(
            { ...params, stream: true },
            options,
          );
          opened = true;
          return await readSdkEvents(events, ctx, startedAt);
        }
        const resp = await client.responses.create(params, options);
        return attachNonStreamWaterfall(
          parseOpenAiResponsesJson(
            200,
            JSON.stringify(resp),
            {},
            { totalMs: performance.now() - startedAt },
          ),
        );
      } catch (err) {
        if (!opened && !ctx.signal.aborted && canRecoverHistory(err, req)) {
          const retry = await this.executePrompt(ctx, {
            ...req,
            previousResponseId: undefined,
            previousResponseHistory: undefined,
            messages: [...(req.previousResponseHistory ?? []), ...req.messages],
          });
          return { ...retry, totalMs: performance.now() - startedAt };
        }
        return sdkErrorResponse(
          ctx.protocol,
          err,
          performance.now() - startedAt,
          ctx.signal.aborted,
        );
      }
    }

    try {
      const { body } = buildOpenAiChatRequest(
        ctx.proxyBaseUrl,
        ctx.apiKey,
        req,
      );
      const params =
        body as unknown as OpenAI.Chat.ChatCompletionCreateParamsNonStreaming;
      const options = { signal: ctx.signal, headers: req.headers };
      if (body.stream) {
        const events = await client.chat.completions.create(
          { ...params, stream: true },
          options,
        );
        return await readSdkEvents(events, ctx, startedAt);
      }
      const completion = await client.chat.completions.create(params, options);
      return attachNonStreamWaterfall(
        parseOpenAiChatJson(
          200,
          JSON.stringify(completion),
          {},
          { totalMs: performance.now() - startedAt },
        ),
      );
    } catch (err) {
      return sdkErrorResponse(
        "openai-chat",
        err,
        performance.now() - startedAt,
        ctx.signal.aborted,
      );
    }
  }
}
