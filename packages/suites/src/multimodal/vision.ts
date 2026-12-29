import type { AssertionResult, ProtocolId } from "@llmcheck/spec";
import { reportedEffectiveInputTokens } from "@llmcheck/fingerprint";
import {
  countTokensForModel,
  createAntiDownscalePng,
  estimateMultimodalInputTokens,
} from "@llmcheck/protocols";
import { sendRaw } from "../helpers/raw-client.ts";
import {
  deriveStatusFromAssertions,
  type SuiteCaseDefinition,
} from "../types.ts";

export function buildImageVisionCase(
  protocol: ProtocolId,
  model: string,
): SuiteCaseDefinition {
  return {
    suiteId: "multimodal",
    caseId: `multimodal.${protocol}.image_vision`,
    title: `[${protocol}] Multimodal high-res anti-downscale image understanding (512px PNG)`,
    protocol,
    driver: "raw",
    model,
    estimatedTokens: 450,
    run: async (ctx) => {
      const probeCode = "K7X9";
      const pngBytes = createAntiDownscalePng(probeCode, 512);
      const pngBase64 = Buffer.from(pngBytes).toString("base64");
      const promptText =
        "Confirm you received this 512x512 image, state its background color, and transcribe the 4-character code in the bottom-right corner.";
      const resp = await sendRaw(
        ctx,
        {
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: promptText },
                {
                  type: "image_base64",
                  mimeType: "image/png",
                  data: pngBase64,
                },
              ],
            },
          ],
          maxTokens: ctx.plan.modelParams?.maxTokens ?? 512,
          temperature: ctx.plan.modelParams?.temperature,
        },
        { timeoutMs: 45_000 },
      );

      const codeDetected = resp.text.toUpperCase().includes(probeCode);
      const expectedMmTokens =
        countTokensForModel(promptText, ctx.model).tokens +
        estimateMultimodalInputTokens({
          protocol: ctx.protocol,
          model: ctx.model,
          images: [{ width: 512, height: 512, detail: "high" }],
        }).totalTokens;
      const reportedMmIn = reportedEffectiveInputTokens(
        resp.usage,
        ctx.protocol,
      );
      const mmBillingInflated =
        reportedMmIn !== undefined &&
        reportedMmIn > expectedMmTokens * 3.0 &&
        reportedMmIn - expectedMmTokens > 300;

      const assertions: AssertionResult[] = [
        {
          id: "vision_ok",
          ruleId: "LC-MM-001",
          name: "512x512 high-res image input accepted and answered",
          passed: resp.ok && resp.text.trim().length > 0,
          severity: "error",
          expected: "HTTP 200 with description",
          actual: `HTTP ${resp.statusCode}: ${resp.text.slice(0, 80)}`,
          message: resp.ok
            ? `Vision responded: "${resp.text.slice(0, 60)}"`
            : `Vision request failed with HTTP ${resp.statusCode}`,
        },
        {
          id: "vision_anti_downscale",
          ruleId: "LC-MM-001",
          name: "Fine bottom-right corner code readable (anti-downscale check)",
          passed: codeDetected,
          severity: "warning",
          formula: `text.toUpperCase().includes('${probeCode}')`,
          threshold: probeCode,
          observedValue: resp.text.slice(0, 60),
          expected: `contains ${probeCode}`,
          actual: codeDetected ? `matched ${probeCode}` : "code not read",
          message: codeDetected
            ? `Fine 512px corner code "${probeCode}" read cleanly (no thumbnail downscaling)`
            : `Corner code "${probeCode}" not detected — relay may be silently downscaling Vision images`,
        },
        ...(reportedMmIn !== undefined
          ? [
              {
                id: "vision_multimodal_billing",
                ruleId: "LC-MM-001",
                name: "Multimodal image input token billing aligns with tile formula",
                passed: !mmBillingInflated,
                severity: "warning" as const,
                expected: `<= ${Math.round(expectedMmTokens * 3)} input tokens (formula ~${expectedMmTokens})`,
                actual: `${reportedMmIn} input tokens`,
                message: mmBillingInflated
                  ? `Reported vision input_tokens (${reportedMmIn}) far exceeds formula baseline (~${expectedMmTokens}) — suspected multimodal billing inflation`
                  : `Vision input_tokens (${reportedMmIn}) consistent with 512x512 tile formula (~${expectedMmTokens})`,
              },
            ]
          : []),
      ];

      return {
        status: deriveStatusFromAssertions(assertions),
        ruleId: "LC-MM-001",
        assertions,
        waterfall: resp.waterfall,
        diagnostics: resp.diagnostic ? [resp.diagnostic] : [],
        usage: resp.usage,
        metrics: {
          probeCode,
          codeDetected,
          pngByteLength: pngBytes.byteLength,
          expectedMultimodalInputTokens: expectedMmTokens,
          reportedMultimodalInputTokens: reportedMmIn,
          mmBillingInflated,
        },
      };
    },
  };
}

export function buildMultiImageVisionCase(
  protocol: ProtocolId,
  model: string,
): SuiteCaseDefinition {
  return {
    suiteId: "multimodal",
    caseId: `multimodal.${protocol}.multi_image_vision`,
    title: `[${protocol}] Multi-image vision input (2 distinct 512px PNGs in one turn)`,
    protocol,
    driver: "raw",
    model,
    estimatedTokens: 750,
    run: async (ctx) => {
      const codeA = "M1A2";
      const codeB = "M2B8";
      const pngA = Buffer.from(createAntiDownscalePng(codeA, 512)).toString(
        "base64",
      );
      const pngB = Buffer.from(createAntiDownscalePng(codeB, 512)).toString(
        "base64",
      );
      const resp = await sendRaw(
        ctx,
        {
          messages: [
            {
              role: "user",
              content: [
                {
                  type: "text",
                  text: "You are given TWO 512x512 images. Transcribe BOTH 4-character codes from the bottom-right corner of Image 1 and Image 2.",
                },
                {
                  type: "image_base64",
                  mimeType: "image/png",
                  data: pngA,
                },
                {
                  type: "image_base64",
                  mimeType: "image/png",
                  data: pngB,
                },
              ],
            },
          ],
          maxTokens: ctx.plan.modelParams?.maxTokens ?? 512,
          temperature: ctx.plan.modelParams?.temperature,
        },
        { timeoutMs: 45_000 },
      );

      const upper = resp.text.toUpperCase();
      const hasA = upper.includes(codeA);
      const hasB = upper.includes(codeB);
      const assertions: AssertionResult[] = [
        {
          id: "multi_image_ok",
          ruleId: "LC-MM-001",
          name: "Multi-image request accepted with HTTP 2xx",
          passed: resp.ok && resp.text.trim().length > 0,
          severity: "error",
          expected: "HTTP 2xx describing both images",
          actual: `HTTP ${resp.statusCode}: ${resp.text.slice(0, 80)}`,
          message: resp.ok
            ? `Multi-image responded: "${resp.text.slice(0, 60)}"`
            : `Multi-image request failed with HTTP ${resp.statusCode}`,
        },
        {
          id: "multi_image_both_codes",
          ruleId: "LC-MM-001",
          name: "Both image corner codes read accurately (no dropped 2nd image)",
          passed: hasA && hasB,
          severity: "warning",
          expected: `contains ${codeA} and ${codeB}`,
          actual: `codeA(${codeA})=${hasA}, codeB(${codeB})=${hasB}`,
          message:
            hasA && hasB
              ? `Read both codes (${codeA}, ${codeB}) cleanly`
              : `Missed one or both codes (hasA=${hasA}, hasB=${hasB}) — relay may drop secondary image blocks`,
        },
      ];

      return {
        status: deriveStatusFromAssertions(assertions),
        ruleId: "LC-MM-001",
        assertions,
        waterfall: resp.waterfall,
        diagnostics: resp.diagnostic ? [resp.diagnostic] : [],
        usage: resp.usage,
        metrics: { codeA, codeB, hasA, hasB },
      };
    },
  };
}
