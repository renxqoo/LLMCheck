import { createHash } from "node:crypto";
import type {
  AssertionResult,
  ImageGenerationOptions,
  ProtocolId,
} from "@llmcheck/spec";
import {
  analyzeImageQuality,
  callImageEdit,
  callImageGeneration,
  createTestPngBytes,
  estimateTokensLocal,
  extractUsageFromWires,
  validateImageBytes,
  type ImageProbeResult,
  type VideoGenerationResult,
} from "@llmcheck/protocols";
import { probeSignal, sendRaw } from "../helpers/raw-client.ts";
import {
  deriveStatusFromAssertions,
  type SuiteCaseDefinition,
  type SuiteExecutionContext,
} from "../types.ts";

const IMAGE_ESTIMATE_USD = 0.04;

// Never apply the per-output fallback on top of measured tokens, to prior
// attempts, or to a rejected request with no output.
export function recordMediaUsage(
  ctx: SuiteExecutionContext,
  before: number,
  response: ImageProbeResult | VideoGenerationResult,
  estimatedUsd: number,
) {
  if (!ctx.recordUsage && !ctx.recordFixedCall) return;
  const usage = extractUsageFromWires(ctx.getWireExchanges().slice(before));
  if (
    usage.inputTokens ||
    usage.outputTokens ||
    usage.reasoningTokens ||
    usage.toolInputTokens
  ) {
    ctx.recordUsage?.(ctx.model, usage);
    return;
  }
  // A later download failure can change the HTTP status after generation.
  const generated =
    ("imageUrl" in response && response.imageUrl) ||
    ("finalStatus" in response &&
      (response.finalStatus === "completed" ||
        response.finalStatus === "succeeded")) ||
    (response.statusCode >= 200 &&
      response.statusCode < 300 &&
      response.bytes?.length);
  if (generated) {
    if (ctx.recordFixedCall) ctx.recordFixedCall(ctx.model, estimatedUsd);
    else ctx.recordUsage?.(ctx.model, { estimatedCostUsd: estimatedUsd });
  }
}

export function buildImageEditCase(imageModel?: string): SuiteCaseDefinition {
  const editModel = imageModel ?? "gpt-image-1";
  return {
    suiteId: "multimodal",
    caseId: "multimodal.image_edit",
    title:
      "[image] Image edit multipart upload (/v1/images/edits) & binary decode",
    protocol: "openai-chat",
    driver: "raw",
    model: editModel,
    estimatedTokens: 0,
    estimatedFixedUsd: IMAGE_ESTIMATE_USD,
    run: async (ctx) => {
      const sourcePng = createTestPngBytes(64, 64);
      const before = ctx.getWireExchanges().length;
      const res = await callImageEdit({
        baseUrl: ctx.proxyBaseUrl,
        apiKey: ctx.apiKey,
        authScheme: ctx.authScheme,
        model: editModel,
        prompt: "Add a clean black border around the geometric image",
        imageBytes: sourcePng,
        signal: probeSignal(ctx),
      });
      recordMediaUsage(ctx, before, res, IMAGE_ESTIMATE_USD);
      const check = res.bytes ? validateImageBytes(res.bytes) : undefined;
      const assertions: AssertionResult[] = [
        {
          id: "image_edit_ok",
          ruleId: "LC-MM-001",
          name: "Image edit returned valid decoded image payload",
          passed: Boolean(
            res.statusCode >= 200 && res.statusCode < 300 && check?.valid,
          ),
          severity: res.statusCode >= 500 ? "critical" : "warning",
          expected: "HTTP 2xx + valid PNG/JPEG/WEBP bytes",
          actual: check
            ? `${check.format ?? "unknown"} ${check.width ?? "?"}x${check.height ?? "?"}`
            : (res.error ?? `HTTP ${res.statusCode}`),
          message: check?.valid
            ? `Valid edited ${check.format} (${check.width ?? "?"}x${check.height ?? "?"}) in ${Math.round(res.latencyMs)}ms`
            : `Image edit failed: ${check?.reason ?? res.error ?? `HTTP ${res.statusCode}`}`,
        },
      ];
      return {
        status: deriveStatusFromAssertions(assertions),
        ruleId: "LC-MM-001",
        assertions,
        metrics: { imageValidation: check, latencyMs: res.latencyMs },
      };
    },
  };
}

export function buildImageGenProbeCase(
  protocol: ProtocolId,
  model: string,
  imageModel?: string,
): SuiteCaseDefinition {
  const imgModel =
    imageModel ?? (protocol === "gemini-generate" ? model : "gpt-image-1");
  return {
    suiteId: "multimodal",
    caseId: `multimodal.${protocol}.image_gen`,
    title: `[${protocol}] Image generation & binary header/dimension validation`,
    protocol,
    driver: "raw",
    model: imgModel,
    estimatedTokens: 0,
    estimatedFixedUsd: IMAGE_ESTIMATE_USD,
    run: async (ctx) => {
      const before = ctx.getWireExchanges().length;
      const res = await callImageGeneration({
        baseUrl: ctx.proxyBaseUrl,
        apiKey: ctx.apiKey,
        protocol: ctx.protocol,
        authScheme: ctx.authScheme,
        model: imgModel,
        prompt: "A crisp geometric blue cube on a white background",
        signal: probeSignal(ctx),
      });
      recordMediaUsage(ctx, before, res, IMAGE_ESTIMATE_USD);
      const check = res.bytes ? analyzeImageQuality(res.bytes) : undefined;
      let visionRoundtripOk: boolean | undefined;
      if (
        ctx.plan.multimodal?.verifyWithVision &&
        res.bytes &&
        check?.valid &&
        !ctx.signal.aborted
      ) {
        const b64 = Buffer.from(res.bytes).toString("base64");
        const mime =
          check.format === "jpeg"
            ? "image/jpeg"
            : check.format === "webp"
              ? "image/webp"
              : "image/png";
        const vlm = await sendRaw(
          ctx,
          {
            model,
            messages: [
              {
                role: "user",
                content: [
                  {
                    type: "text",
                    text: "Does this image show a blue geometric cube? Reply with YES or NO and one brief phrase.",
                  },
                  { type: "image_base64", mimeType: mime, data: b64 },
                ],
              },
            ],
            maxTokens: 64,
            temperature: 0,
          },
          { timeoutMs: 30_000 },
        );
        visionRoundtripOk = vlm.ok && /^\s*yes\b/i.test(vlm.text);
      }

      const assertions: AssertionResult[] = [
        {
          id: "image_http_ok",
          ruleId: "LC-MM-001",
          name: "Image generation returned binary payload",
          passed:
            res.statusCode >= 200 && res.statusCode < 300 && Boolean(res.bytes),
          severity: "critical",
          expected: "HTTP 2xx + image bytes",
          actual: res.error ?? `${res.bytes?.byteLength ?? 0} bytes`,
          message:
            res.error ??
            `Received ${res.bytes?.byteLength ?? 0} bytes in ${Math.round(res.latencyMs)}ms`,
        },
        {
          id: "image_valid_binary",
          ruleId: "LC-MM-001",
          name: "Generated image passes magic-byte, resolution & non-degenerate entropy check",
          passed: Boolean(check?.valid && !check.isDegenerate),
          severity: "critical",
          expected: "valid PNG/JPEG/WEBP/GIF with non-degenerate entropy",
          actual: check
            ? `${check.format ?? "unknown"} ${check.width ?? "?"}x${check.height ?? "?"} H=${check.payloadEntropy ?? "n/a"} (${check.reason ?? "valid"})`
            : "no bytes",
          message:
            check?.valid && !check.isDegenerate
              ? `Valid ${check.format} image (${check.width ?? "?"}x${check.height ?? "?"}, entropy=${check.payloadEntropy ?? "n/a"})`
              : `Corrupt or degenerate image payload: ${check?.reason ?? "missing"}`,
        },
        ...(visionRoundtripOk !== undefined
          ? [
              {
                id: "image_vlm_roundtrip",
                ruleId: "LC-MM-001",
                name: "VLM semantic round-trip confirmed generated image subject",
                passed: visionRoundtripOk,
                severity: "warning" as const,
                expected: "Vision model recognizes blue geometric cube",
                actual: visionRoundtripOk ? "Confirmed" : "Subject mismatch",
                message: visionRoundtripOk
                  ? "VLM round-trip verified generated image subject"
                  : "VLM round-trip did not confirm requested prompt subject",
              },
            ]
          : []),
      ];

      return {
        status: deriveStatusFromAssertions(assertions),
        ruleId: "LC-MM-001",
        assertions,
        metrics: {
          imageValidation: check,
          visionRoundtripOk,
          latencyMs: res.latencyMs,
        },
      };
    },
  };
}

export function buildImageGenerationCases(
  model: string,
  opts: ImageGenerationOptions,
): SuiteCaseDefinition[] {
  const cases: SuiteCaseDefinition[] = [];
  for (let repeat = 1; repeat <= opts.repeats; repeat++) {
    for (const [index, prompt] of opts.prompts.entries()) {
      const promptNumber = index + 1;
      const estimatedOutputTokens =
        { low: 500, medium: 2000, high: 6000 }[opts.quality] *
        (opts.size === "1024x1024" ? 1 : 1.5);
      cases.push({
        suiteId: "multimodal",
        protocol: "openai-chat",
        model,
        driver: "openai-sdk",
        caseId: `multimodal.openai-chat.image_gen.p${promptNumber}.r${repeat}`,
        title: `Images API · ${opts.quality} ${opts.size} · prompt ${promptNumber} · sample ${repeat}`,
        estimatedOutputTokens,
        estimatedTokens: estimatedOutputTokens + estimateTokensLocal(prompt),
        run: async (ctx) => {
          const driver = ctx.driverRegistry.get(ctx.driverId);
          if (!driver.generateImage)
            throw new Error("Image generation requires the OpenAI SDK");
          const started = performance.now();
          const timeoutMs = Math.min(ctx.timeoutMs ?? Infinity, opts.timeoutMs);
          const result = await driver.generateImage(
            { ...ctx, signal: probeSignal(ctx, timeoutMs) },
            {
              prompt,
              size: opts.size,
              quality: opts.quality,
              timeoutMs,
            },
          );
          const latencyMs = Math.round(performance.now() - started);
          const wire = ctx.getWireExchanges().at(-1);
          const requestId =
            wire?.responseHeaders["x-oneapi-request-id"] ??
            wire?.responseHeaders["x-request-id"];
          const bytes = result.bytes;
          const check = bytes ? validateImageBytes(bytes) : undefined;
          const valid = check?.format === "png" && check.valid;
          const actualSize = check?.valid
            ? `${check.width}x${check.height}`
            : undefined;
          const imageFile = valid && bytes ? ctx.saveImage?.(bytes) : undefined;
          const sha256 =
            valid && bytes
              ? createHash("sha256").update(bytes).digest("hex")
              : undefined;
          const sameModel =
            !result.returnedModel ||
            result.returnedModel === model ||
            (result.returnedModel.startsWith(model + "-") &&
              /^\d{4}-\d{2}-\d{2}$/.test(
                result.returnedModel.slice(model.length + 1),
              ));
          const passed =
            sameModel &&
            valid &&
            actualSize === opts.size &&
            (!result.quality || result.quality === opts.quality) &&
            result.statusCode >= 200 &&
            result.statusCode < 300;
          const message =
            result.error ??
            (!sameModel
              ? `Requested ${model}, received ${result.returnedModel}`
              : !valid
                ? "Missing, damaged or incomplete PNG"
                : `PNG ${actualSize} · ${result.quality ?? "quality unreported"} · ${latencyMs}ms`);
          return {
            status: passed ? "passed" : "failed",
            ruleId: "LC-MM-001",
            usage: result.usage,
            assertions: [
              {
                id: "image_generation",
                name: "OpenAI Images API returned one complete PNG at the requested settings",
                severity: "error",
                passed,
                expected: `${opts.size} ${opts.quality}`,
                actual: message,
                message,
              },
            ],
            metrics: {
              promptNumber,
              repeat,
              endpoint: "/v1/images/generations",
              requestId,
              latencyMs,
              upstreamStatus: wire?.statusCode,
              statusCode: result.statusCode,
              returnedModel: result.returnedModel,
              quality: result.quality,
              imageValidation: check,
              imageFile,
              sha256,
            },
          };
        },
      });
    }
  }
  return cases;
}
