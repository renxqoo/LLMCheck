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
import { sdkAuthOptions, withSdkRequest } from "./sdk-request.ts";
import { attachNonStreamWaterfall, readSdkEvents } from "./sdk-stream.ts";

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

  executePrompt(
    context: DriverExecutionContext,
    req: NormalizedRequest,
  ): Promise<NormalizedResponse> {
    return withSdkRequest(context, req, async (ctx, startedAt) => {
      const client = new Anthropic({
        apiKey: ctx.apiKey,
        baseURL: ctx.proxyBaseUrl.replace(/\/+$/, ""),
        ...sdkAuthOptions(ctx),
        maxRetries: 0,
      });
      const { body } = buildAnthropicMessagesRequest(
        ctx.proxyBaseUrl,
        ctx.apiKey,
        req,
      );
      const params =
        body as unknown as Anthropic.Messages.MessageCreateParamsNonStreaming;
      const options = { signal: ctx.signal, headers: req.headers };
      if (body.stream) {
        const events = await client.messages.create(
          { ...params, stream: true },
          options,
        );
        return readSdkEvents(events, ctx, startedAt);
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
    });
  }
}
