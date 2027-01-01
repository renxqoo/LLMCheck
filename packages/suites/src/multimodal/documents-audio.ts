import type { AssertionResult, ProtocolId } from "@llmcheck/spec";
import {
  callAudioStt,
  callAudioTts,
  computeAudioErrorRates,
  createTestPdfBytes,
  createTestWavBytes,
  validateAudioBytes,
  validateAudioBytesAsync,
} from "@llmcheck/protocols";
import { probeSignal, sendRaw } from "../helpers/raw-client.ts";
import {
  deriveStatusFromAssertions,
  type SuiteCaseDefinition,
} from "../types.ts";

export function buildDocumentPdfCase(
  protocol: ProtocolId,
  model: string,
): SuiteCaseDefinition {
  return {
    suiteId: "multimodal",
    caseId: `multimodal.${protocol}.document_pdf`,
    title: `[${protocol}] Inline PDF document understanding`,
    protocol,
    driver: "raw",
    model,
    estimatedTokens: 500,
    run: async (ctx) => {
      const pdfToken = "PDF-K7X9";
      const pdfBytes = createTestPdfBytes(pdfToken);
      const resp = await sendRaw(
        ctx,
        {
          messages: [
            {
              role: "user",
              content: [
                {
                  type: "text",
                  text: "Read the attached PDF document and reply with the exact verification token inside it.",
                },
                {
                  type: "document_base64",
                  mimeType: "application/pdf",
                  filename: "probe.pdf",
                  data: Buffer.from(pdfBytes).toString("base64"),
                },
              ],
            },
          ],
          maxTokens: ctx.plan.modelParams?.maxTokens ?? 256,
          temperature: ctx.plan.modelParams?.temperature,
        },
        { timeoutMs: 45_000 },
      );

      const tokenRead = resp.ok && resp.text.toUpperCase().includes(pdfToken);
      const assertions: AssertionResult[] = [
        {
          id: "pdf_accepted",
          ruleId: "LC-MM-001",
          name: "Inline PDF document payload accepted cleanly",
          passed: resp.ok && resp.text.trim().length > 0,
          severity: resp.statusCode >= 500 ? "error" : "warning",
          expected: "HTTP 2xx with document answer",
          actual: `HTTP ${resp.statusCode}: ${resp.text.slice(0, 80)}`,
          message: resp.ok
            ? `PDF document accepted (${pdfBytes.byteLength}B)`
            : `PDF document input rejected with HTTP ${resp.statusCode}`,
        },
        {
          id: "pdf_token_extracted",
          ruleId: "LC-MM-001",
          name: `Extracted PDF verification token "${pdfToken}"`,
          passed: tokenRead,
          severity: "warning",
          expected: pdfToken,
          actual: resp.text.slice(0, 80) || "<empty>",
          message: tokenRead
            ? `Extracted "${pdfToken}" from inline PDF`
            : `Did not observe "${pdfToken}" in model response`,
        },
      ];

      return {
        status: deriveStatusFromAssertions(assertions),
        ruleId: "LC-MM-001",
        assertions,
        waterfall: resp.waterfall,
        diagnostics:
          resp.statusCode >= 500 && resp.diagnostic ? [resp.diagnostic] : [],
        usage: resp.usage,
        metrics: {
          pdfToken,
          tokenRead,
          pdfByteLength: pdfBytes.byteLength,
        },
      };
    },
  };
}

export function buildAudioInputCase(
  protocol: ProtocolId,
  model: string,
): SuiteCaseDefinition {
  return {
    suiteId: "multimodal",
    caseId: `multimodal.${protocol}.audio_input`,
    title: `[${protocol}] Inline chat/generateContent audio input`,
    protocol,
    driver: "raw",
    model,
    estimatedTokens: 400,
    run: async (ctx) => {
      if (ctx.protocol === "anthropic-messages") {
        return {
          status: "skipped",
          ruleId: "LC-MM-001",
          assertions: [
            {
              id: "audio_input_protocol_support",
              ruleId: "LC-MM-001",
              name: "Protocol natively supports inline audio blocks",
              passed: true,
              severity: "info",
              message:
                "Skipped on anthropic-messages (Anthropic Messages API does not define native inline audio content blocks)",
            },
          ],
        };
      }
      const wavBytes = createTestWavBytes(400);
      const resp = await sendRaw(
        ctx,
        {
          messages: [
            {
              role: "user",
              content: [
                {
                  type: "text",
                  text: "Confirm whether you received the attached audio clip and briefly describe what you hear.",
                },
                {
                  type: "audio_base64",
                  mimeType: "audio/wav",
                  data: Buffer.from(wavBytes).toString("base64"),
                },
              ],
            },
          ],
          maxTokens: ctx.plan.modelParams?.maxTokens ?? 256,
          temperature: ctx.plan.modelParams?.temperature,
        },
        { timeoutMs: 45_000 },
      );

      const assertions: AssertionResult[] = [
        {
          id: "audio_input_accepted",
          ruleId: "LC-MM-001",
          name: "Inline WAV audio block accepted by model endpoint",
          passed: resp.ok && resp.text.trim().length > 0,
          severity: resp.statusCode >= 500 ? "error" : "warning",
          expected: "HTTP 2xx acknowledging audio input",
          actual: `HTTP ${resp.statusCode}: ${resp.text.slice(0, 80)}`,
          message: resp.ok
            ? `Inline audio input accepted (${wavBytes.byteLength}B WAV)`
            : `Inline audio input rejected with HTTP ${resp.statusCode} (model/relay may not enable audio input)`,
        },
      ];

      return {
        status: deriveStatusFromAssertions(assertions),
        ruleId: "LC-MM-001",
        assertions,
        waterfall: resp.waterfall,
        diagnostics:
          resp.statusCode >= 500 && resp.diagnostic ? [resp.diagnostic] : [],
        usage: resp.usage,
        metrics: {
          wavByteLength: wavBytes.byteLength,
          statusCode: resp.statusCode,
        },
      };
    },
  };
}

export function buildAudioTtsCase(audioModel?: string): SuiteCaseDefinition {
  const ttsModel = audioModel ?? "gpt-4o-mini-tts";
  return {
    suiteId: "multimodal",
    caseId: "multimodal.audio_tts",
    title: "[audio] TTS synthesis & non-silent WAV/MP3 validation",
    protocol: "openai-chat",
    driver: "raw",
    model: ttsModel,
    estimatedTokens: 0,
    estimatedFixedUsd: 0.001,
    run: async (ctx) => {
      const res = await callAudioTts({
        baseUrl: ctx.proxyBaseUrl,
        apiKey: ctx.apiKey,
        authScheme: ctx.authScheme,
        model: ttsModel,
        input: "LLMCheck audio synthesis verification.",
        signal: probeSignal(ctx),
      });
      if (res.statusCode >= 200 && res.statusCode < 300) {
        ctx.recordFixedCall?.(ttsModel, 0.001);
      }
      const check = res.bytes
        ? await validateAudioBytesAsync(res.bytes)
        : undefined;
      const assertions: AssertionResult[] = [
        {
          id: "tts_ok",
          ruleId: "LC-MM-001",
          name: "TTS returned valid audio stream",
          passed: Boolean(check?.valid && !check.isSilent),
          severity: "error",
          expected: "valid non-silent audio header",
          actual: check
            ? `${check.format ?? "invalid"} ${check.byteLength}B silent=${check.isSilent ?? false}`
            : (res.error ?? "no bytes"),
          message:
            check?.valid && !check.isSilent
              ? `Valid ${check.format} audio (${check.byteLength}B, ${check.sampleRate ?? "n/a"}Hz)`
              : check?.valid && check.isSilent
                ? `TTS returned silent ${check.format} audio (${check.byteLength}B)`
                : `Invalid TTS payload: ${check?.reason ?? res.error ?? "empty"}`,
        },
      ];
      return {
        status: deriveStatusFromAssertions(assertions),
        ruleId: "LC-MM-001",
        assertions,
        metrics: { audioValidation: check },
      };
    },
  };
}

export function buildAudioSttCase(audioModel?: string): SuiteCaseDefinition {
  const sttModel = audioModel ?? "gpt-4o-transcribe";
  const ttsModel = "gpt-4o-mini-tts";
  return {
    suiteId: "multimodal",
    caseId: "multimodal.audio_stt",
    title: "[audio] STT transcription multipart upload",
    protocol: "openai-chat",
    driver: "raw",
    model: sttModel,
    estimatedTokens: 0,
    // Accounts for both TTS speech synthesis ($0.001) and STT transcription ($0.001)
    estimatedFixedUsd: 0.002,
    run: async (ctx) => {
      const referencePhrase = "LLMCheck audio synthesis verification.";
      // Prefer real speech synthesized via TTS so CER/WER measures true speech transcription;
      // if TTS is unavailable, fall back to a synthetic WAV for multipart connectivity only.
      let wav: Uint8Array | undefined;
      let usedRealSpeech = false;
      try {
        const tts = await callAudioTts({
          baseUrl: ctx.proxyBaseUrl,
          apiKey: ctx.apiKey,
          authScheme: ctx.authScheme,
          model: ttsModel,
          input: referencePhrase,
          signal: probeSignal(ctx),
        });
        if (tts.bytes && validateAudioBytes(tts.bytes).valid) {
          wav = tts.bytes;
          usedRealSpeech = true;
          ctx.recordFixedCall?.(ttsModel, 0.001);
        }
      } catch {
        // fall back to synthetic WAV
      }
      if (!wav) {
        wav = createTestWavBytes(400);
      }

      const res = await callAudioStt({
        baseUrl: ctx.proxyBaseUrl,
        apiKey: ctx.apiKey,
        authScheme: ctx.authScheme,
        model: sttModel,
        wavBytes: wav,
        signal: probeSignal(ctx),
      });
      if (res.statusCode >= 200 && res.statusCode < 300) {
        ctx.recordFixedCall?.(sttModel, 0.001);
      }
      const rates =
        usedRealSpeech && res.text !== undefined
          ? computeAudioErrorRates(referencePhrase, res.text)
          : undefined;
      const maxCer = ctx.rubric.thresholds.maxAudioCer;
      const assertions: AssertionResult[] = [
        {
          id: "stt_ok",
          ruleId: "LC-MM-001",
          name: "STT endpoint accepted multipart WAV and returned transcript",
          passed:
            res.statusCode >= 200 &&
            res.statusCode < 300 &&
            res.text !== undefined,
          severity: "error",
          expected: "HTTP 2xx with text field",
          actual:
            res.error ??
            `HTTP ${res.statusCode} text="${(res.text ?? "").slice(0, 60)}"`,
          message:
            res.error ?? `STT succeeded in ${Math.round(res.latencyMs)}ms`,
        },
        ...(rates
          ? [
              {
                id: "stt_cer_threshold",
                ruleId: "LC-MM-001",
                name: `STT transcription CER <= ${Math.round(maxCer * 100)}%`,
                passed: rates.cer <= maxCer,
                severity: "warning" as const,
                formula: "levenshtein_chars / ref_chars <= rubric.maxAudioCer",
                threshold: `<= ${maxCer}`,
                observedValue: rates.cer,
                expected: `CER <= ${maxCer}`,
                actual: `CER=${rates.cer}, WER=${rates.wer}`,
                message:
                  rates.cer <= maxCer
                    ? `STT fidelity clean (CER=${rates.cer}, WER=${rates.wer})`
                    : `High STT error rate (CER=${rates.cer} > ${maxCer}, WER=${rates.wer})`,
              },
            ]
          : [
              {
                id: "stt_cer_threshold",
                ruleId: "LC-MM-001",
                name: "STT transcription CER check (requires TTS speech sample)",
                passed: true,
                severity: "info" as const,
                message:
                  "Skipped CER grading because TTS speech synthesis was unavailable (uploaded 440Hz tone for connectivity only)",
              },
            ]),
      ];

      return {
        status: deriveStatusFromAssertions(assertions),
        ruleId: "LC-MM-001",
        assertions,
        metrics: {
          usedRealSpeech,
          cer: rates?.cer,
          wer: rates?.wer,
          latencyMs: res.latencyMs,
        },
      };
    },
  };
}
