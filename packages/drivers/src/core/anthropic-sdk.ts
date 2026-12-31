import Anthropic from "@anthropic-ai/sdk";
import { DRIVER_SUPPORTED_PROTOCOLS, type ProtocolId } from "@llmcheck/spec";
import {
  buildAnthropicMessagesRequest,
  parseAnthropicMessagesJson,
  type NormalizedRequest,
  type NormalizedResponse,
} from "@llmcheck/protocols";
import type {
  DriverAvailability,
  DriverExecutionContext,
  ExecutionDriver,
} from "../types.ts";
import {
  attachNonStreamWaterfall,
  readSdkEvents,
  sdkErrorResponse,
} from "./sdk-stream.ts";

export class AnthropicSdkDriver implements ExecutionDriver {
  readonly id = "anthropic-sdk" as const;
  readonly kind = "core-sdk" as const;
  readonly supportedProtocols: readonly ProtocolId[] =
    DRIVER_SUPPORTED_PROTOCOLS["anthropic-sdk"];

  async checkAvailability(): Promise<DriverAvailability> {
    return {
      id: this.id,
      kind: this.kind,
      available: true,
      version: "@anthropic-ai/sdk",
      supportedProtocols: [...this.supportedProtocols],
    };
  }

  async executePrompt(
    ctx: DriverExecutionContext,
    req: NormalizedRequest,
  ): Promise<NormalizedResponse> {
    const authScheme = req.authScheme ?? ctx.authScheme;
    const baseURL = ctx.proxyBaseUrl.replace(/\/+$/, "");
    const client =
      authScheme === "bearer"
        ? new Anthropic({
            authToken: ctx.apiKey,
            apiKey: null,
            baseURL,
            maxRetries: 0,
          })
        : authScheme === "api-key"
          ? new Anthropic({
              apiKey: null,
              baseURL,
              defaultHeaders: { "api-key": ctx.apiKey, authorization: null },
              maxRetries: 0,
            })
          : new Anthropic({
              apiKey: ctx.apiKey,
              baseURL,
              maxRetries: 0,
            });
    const startedAt = performance.now();

    try {
      const { body } = buildAnthropicMessagesRequest(
        ctx.proxyBaseUrl,
        ctx.apiKey,
        { ...req, authScheme },
      );
      const params =
        body as unknown as Anthropic.Messages.MessageCreateParamsNonStreaming;
      const options = { signal: ctx.signal, headers: req.headers };
      if (body.stream) {
        const events = await client.messages.create(
          { ...params, stream: true },
          options,
        );
        return await readSdkEvents(events, ctx, startedAt);
      }
      const msg = await client.messages.create(params, options);
      return attachNonStreamWaterfall(
        parseAnthropicMessagesJson(
          200,
          JSON.stringify(msg),
          {},
          { totalMs: performance.now() - startedAt },
        ),
      );
    } catch (err) {
      return sdkErrorResponse(
        "anthropic-messages",
        err,
        performance.now() - startedAt,
        ctx.signal.aborted,
      );
    }
  }
}
