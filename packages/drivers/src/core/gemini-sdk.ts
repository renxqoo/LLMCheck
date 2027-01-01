import { GoogleGenAI, type Fetch } from "@google/genai";
import { DRIVER_SUPPORTED_PROTOCOLS, type ProtocolId } from "@llmcheck/spec";
import {
  buildAuthHeaders,
  buildGeminiGenerateRequest,
  withQueryKey,
  parseGeminiGenerateJson,
  type NormalizedRequest,
  type NormalizedResponse,
} from "@llmcheck/protocols";
import type {
  DriverAvailability,
  DriverExecutionContext,
  ExecutionDriver,
} from "../types.ts";
import { withSdkRequest } from "./sdk-request.ts";
import { attachNonStreamWaterfall, readSdkEvents } from "./sdk-stream.ts";

export class GeminiSdkDriver implements ExecutionDriver {
  readonly id = "gemini-sdk" as const;
  readonly kind = "core-sdk" as const;
  readonly supportedProtocols: readonly ProtocolId[] =
    DRIVER_SUPPORTED_PROTOCOLS["gemini-sdk"];

  async checkAvailability(): Promise<DriverAvailability> {
    return {
      id: this.id,
      kind: this.kind,
      available: true,
      version: "@google/genai",
      supportedProtocols: [...this.supportedProtocols],
    };
  }

  executePrompt(
    context: DriverExecutionContext,
    req: NormalizedRequest,
  ): Promise<NormalizedResponse> {
    return withSdkRequest(context, req, async (ctx, startedAt) => {
      const { apiKey, authScheme } = ctx;
      // GenAI adds x-goog-api-key after applying custom headers. Strip it for
      // other schemes on this client only, preserving the SDK's SSE query.
      const customAuthFetch: Fetch | undefined =
        authScheme === "x-goog-api-key"
          ? undefined
          : async (input, init) => {
              const headers = new Headers(init?.headers);
              headers.delete("x-goog-api-key");
              const url =
                input instanceof Request ? input.url : input.toString();
              return fetch(withQueryKey(url, apiKey, authScheme), {
                ...init,
                headers,
              });
            };
      const ai = new GoogleGenAI({
        apiKey,
        apiVersion: "v1beta",
        httpOptions: {
          baseUrl: ctx.proxyBaseUrl
            .replace(/\/+$/, "")
            .replace(/\/v1(?:beta)?$/, ""),
          headers: buildAuthHeaders(
            apiKey,
            authScheme,
            "x-goog-api-key",
            req.headers,
          ),
          fetch: customAuthFetch,
          retryOptions: { attempts: 1 },
        },
      });
      const { body } = buildGeminiGenerateRequest(
        ctx.proxyBaseUrl,
        ctx.apiKey,
        req,
      );
      const { contents, generationConfig, ...rest } = body;
      const config: Record<string, unknown> = {
        ...rest,
        ...(generationConfig as Record<string, unknown>),
        abortSignal: ctx.signal,
      };
      if (req.responseJsonSchema) {
        delete config.responseSchema;
        config.responseJsonSchema = req.responseJsonSchema.schema;
      }
      const params = { model: req.model, contents, config } as Parameters<
        typeof ai.models.generateContent
      >[0];
      if (req.stream) {
        return readSdkEvents(
          await ai.models.generateContentStream(params),
          ctx,
          startedAt,
        );
      }
      const resp = await ai.models.generateContent(params);
      return attachNonStreamWaterfall(
        parseGeminiGenerateJson(
          200,
          JSON.stringify(resp),
          {},
          { totalMs: performance.now() - startedAt },
        ),
      );
    });
  }
}
