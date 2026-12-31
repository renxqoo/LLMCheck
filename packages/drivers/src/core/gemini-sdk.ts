import { GoogleGenAI } from "@google/genai";
import { DRIVER_SUPPORTED_PROTOCOLS, type ProtocolId } from "@llmcheck/spec";
import {
  buildGeminiGenerateRequest,
  parseGeminiGenerateJson,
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

  async executePrompt(
    ctx: DriverExecutionContext,
    req: NormalizedRequest,
  ): Promise<NormalizedResponse> {
    const authScheme = req.authScheme ?? ctx.authScheme;
    const customAuthFetch:
      | ((
          input: string | URL | Request,
          init?: RequestInit,
        ) => Promise<Response>)
      | undefined =
      authScheme === "bearer" ||
      authScheme === "query-key" ||
      authScheme === "api-key"
        ? async (input, init) => {
            const headers = new Headers(init?.headers);
            headers.delete("x-goog-api-key");
            let url =
              typeof input === "string"
                ? input
                : input instanceof URL
                  ? input.toString()
                  : input.url;
            if (authScheme === "bearer") {
              headers.set("authorization", `Bearer ${ctx.apiKey}`);
            } else if (authScheme === "api-key") {
              headers.set("api-key", ctx.apiKey);
            } else if (authScheme === "query-key") {
              const parsed = new URL(url);
              parsed.searchParams.set("key", ctx.apiKey);
              url = parsed.toString();
            }
            return fetch(url, { ...init, headers });
          }
        : undefined;
    const ai = new GoogleGenAI({
      apiKey: ctx.apiKey,
      apiVersion: "v1beta",
      httpOptions: {
        baseUrl: ctx.proxyBaseUrl
          .replace(/\/+$/, "")
          .replace(/\/v1(?:beta)?$/, ""),
        ...(req.headers ? { headers: req.headers } : {}),
        ...(customAuthFetch ? { fetch: customAuthFetch } : {}),
        retryOptions: { attempts: 1 },
      },
    });
    const startedAt = performance.now();

    try {
      const { body } = buildGeminiGenerateRequest(
        ctx.proxyBaseUrl,
        ctx.apiKey,
        { ...req, authScheme },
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
        return await readSdkEvents(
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
    } catch (err) {
      return sdkErrorResponse(
        "gemini-generate",
        err,
        performance.now() - startedAt,
        ctx.signal.aborted,
      );
    }
  }
}
