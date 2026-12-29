import type { FingerprintLayerEvidence } from "@llmcheck/spec";
import { mutateSignature } from "@llmcheck/protocols";
import type { FingerprintLayerContext } from "./context.ts";

/**
 * Layer 1: Cryptographic Thinking Signature + Control & 1-Byte Tamper Counter-Proof.
 */
export async function runCryptoSignatureLayer(
  ctx: FingerprintLayerContext,
): Promise<FingerprintLayerEvidence> {
  const { options, claimedProfile, flags, send, snapWires } = ctx;

  if (options.signal?.aborted) {
    return {
      layer: "L1_crypto_signature",
      status: "skipped",
      weight: 0,
      confidence: 0,
      summary:
        "Cryptographic signature layer interrupted (run aborted or budget limit reached)",
      details: { aborted: true },
      wireIds: [],
    };
  }

  if (
    options.protocol !== "anthropic-messages" &&
    options.protocol !== "gemini-generate" &&
    options.protocol !== "openai-responses"
  ) {
    return {
      layer: "L1_crypto_signature",
      status: "skipped",
      weight: 0,
      confidence: 0,
      summary:
        "OpenAI Chat Completions protocol does not expose native cryptographic thinking signatures",
      details: {},
      wireIds: [],
    };
  }

  const wBefore = snapWires().length;
  const turn1 = await send({
    protocol: options.protocol,
    model: options.claimedModel,
    messages: [
      {
        role: "user",
        content: "Think briefly and solve: what is 19 * 23? Answer briefly.",
      },
    ],
    maxTokens: 2048,
    thinking: {
      enabled: true,
      effort: "medium",
      budgetTokens: 1024,
      includeThoughts: true,
    },
  });

  const sig =
    turn1.thinkingSignature ?? turn1.encryptedReasoning?.encryptedContent;

  if (options.signal?.aborted) {
    return {
      layer: "L1_crypto_signature",
      status: "skipped",
      weight: 0.35,
      confidence: 0,
      summary: "L1 signature probe aborted before completion",
      details: {},
      wireIds: snapWires().slice(wBefore),
    };
  }
  if (!turn1.ok) {
    return {
      layer: "L1_crypto_signature",
      status: "skipped",
      weight: 0.35,
      confidence: 0,
      summary: `Thinking probe skipped due to HTTP ${turn1.statusCode}`,
      details: { statusCode: turn1.statusCode },
      wireIds: snapWires().slice(wBefore),
    };
  }
  if (!sig || sig.length < 16) {
    // ADR-04: unknown/uncalibrated models must never falsely fail L1
    const expectedSig = claimedProfile?.supportsCryptoSignature === true;
    if (expectedSig) flags.push("signature_dropped");
    return {
      layer: "L1_crypto_signature",
      status: expectedSig ? "fail" : "skipped",
      weight: expectedSig ? 0.35 : 0,
      confidence: expectedSig ? 0.85 : 0,
      summary: expectedSig
        ? `Expected cryptographic reasoning signature for ${options.protocol}, but received none/short (${sig?.length ?? 0} chars)`
        : claimedProfile
          ? "Model profile does not mandate crypto thinking signatures"
          : `No reference profile confirming native crypto signatures for "${options.claimedModel}" (calibrate to enforce)`,
      details: { signatureLength: sig?.length ?? 0 },
      wireIds: snapWires().slice(wBefore),
    };
  }

  // Step 1a: Unmodified control replay (preserve native thinking blocks & Gemini parts verbatim)
  const turn2Control = await send({
    protocol: options.protocol,
    model: options.claimedModel,
    messages: [
      {
        role: "user",
        content: "Think briefly and solve: what is 19 * 23? Answer briefly.",
      },
      {
        role: "assistant",
        content: turn1.text || "437",
        thinkingText: turn1.thinkingText,
        thinkingSignature: sig,
        redactedThinking: turn1.redactedThinking,
        anthropicThinkingBlocks: turn1.anthropicThinkingBlocks,
        geminiParts: turn1.geminiParts,
        encryptedReasoning: turn1.encryptedReasoning,
      },
      { role: "user", content: "Confirm the result." },
    ],
    maxTokens: 2048,
    thinking: {
      enabled: true,
      effort: "low",
      budgetTokens: 1024,
      includeThoughts: true,
    },
  });

  if (options.signal?.aborted) {
    return {
      layer: "L1_crypto_signature",
      status: "skipped",
      weight: 0.35,
      confidence: 0,
      summary: "L1 signature probe aborted before tamper replay",
      details: {},
      wireIds: snapWires().slice(wBefore),
    };
  }

  // Step 1b: 1-byte tampered replay (preserve native Anthropic thinking blocks & Gemini parts with 1-byte signature tamper)
  const tamperedSig = mutateSignature(sig);
  const tamperedAnthropicBlocks = turn1.anthropicThinkingBlocks?.map((block) =>
    block.type === "thinking"
      ? {
          ...block,
          signature: block.signature
            ? mutateSignature(block.signature)
            : tamperedSig,
        }
      : block,
  );
  const tamperedGeminiParts = turn1.geminiParts?.map((part) => {
    if (typeof part.thoughtSignature === "string") {
      return {
        ...part,
        thoughtSignature: mutateSignature(part.thoughtSignature),
      };
    }
    if (typeof part.thought_signature === "string") {
      return {
        ...part,
        thought_signature: mutateSignature(part.thought_signature),
      };
    }
    return part;
  });

  const turn2Tampered = await send({
    protocol: options.protocol,
    model: options.claimedModel,
    messages: [
      {
        role: "user",
        content: "Think briefly and solve: what is 19 * 23? Answer briefly.",
      },
      {
        role: "assistant",
        content: turn1.text || "437",
        thinkingText: turn1.thinkingText ?? "calculating",
        thinkingSignature: tamperedSig,
        redactedThinking: turn1.redactedThinking,
        anthropicThinkingBlocks: tamperedAnthropicBlocks,
        geminiParts: tamperedGeminiParts,
        encryptedReasoning: turn1.encryptedReasoning
          ? {
              id: turn1.encryptedReasoning.id,
              encryptedContent: tamperedSig,
            }
          : undefined,
      },
      { role: "user", content: "Double check that answer." },
    ],
    maxTokens: 2048,
    thinking: {
      enabled: true,
      effort: "low",
      budgetTokens: 1024,
      includeThoughts: true,
    },
  });

  const rejectedWithValidationErr =
    !turn2Tampered.ok &&
    (turn2Tampered.statusCode === 400 || turn2Tampered.statusCode === 422);

  if (turn2Tampered.ok) {
    const enforcesCryptoSig = claimedProfile?.supportsCryptoSignature === true;
    if (enforcesCryptoSig) {
      flags.push("tampered_signature_accepted");
      return {
        layer: "L1_crypto_signature",
        status: "fail",
        weight: 0.35,
        confidence: 0.95,
        summary: `CRITICAL: Tampered reasoning signature was accepted with HTTP ${turn2Tampered.statusCode} (relay stripped signature or spoofed backend)`,
        details: {
          signatureLength: sig.length,
          controlStatus: turn2Control.statusCode,
          tamperedReplayStatus: turn2Tampered.statusCode,
        },
        wireIds: snapWires().slice(wBefore),
      };
    }
    const isResponseIdPlaceholder =
      Boolean(turn1.responseId) && sig === turn1.responseId;
    return {
      layer: "L1_crypto_signature",
      status: "skipped",
      weight: 0,
      confidence: 0,
      summary: isResponseIdPlaceholder
        ? `Endpoint returned non-cryptographic responseId placeholder as signature (${sig.length} chars) and did not verify replay — uncalibrated model "${options.claimedModel}" has no baseline enforcing crypto signatures`
        : `Endpoint accepted mutated signature replay (HTTP ${turn2Tampered.statusCode}), but "${options.claimedModel}" has no calibrated profile enforcing native crypto signatures`,
      details: {
        signatureLength: sig.length,
        isResponseIdPlaceholder,
        controlStatus: turn2Control.statusCode,
        tamperedReplayStatus: turn2Tampered.statusCode,
      },
      wireIds: snapWires().slice(wBefore),
    };
  }

  if (rejectedWithValidationErr && turn2Control.ok) {
    return {
      layer: "L1_crypto_signature",
      status: "pass",
      weight: 0.35,
      confidence: 0.95,
      summary: `Cryptographic signature (${sig.length} chars) passed unmodified replay (HTTP ${turn2Control.statusCode}) and rejected tampered replay (HTTP ${turn2Tampered.statusCode})`,
      details: {
        signatureLength: sig.length,
        controlStatus: turn2Control.statusCode,
        tamperedReplayStatus: turn2Tampered.statusCode,
      },
      wireIds: snapWires().slice(wBefore),
    };
  }

  return {
    layer: "L1_crypto_signature",
    status: "warn",
    weight: 0.35,
    confidence: 0.4,
    summary: `Inconclusive signature replay (control HTTP ${turn2Control.statusCode}, tampered HTTP ${turn2Tampered.statusCode})`,
    details: {
      signatureLength: sig.length,
      controlStatus: turn2Control.statusCode,
      tamperedReplayStatus: turn2Tampered.statusCode,
    },
    wireIds: snapWires().slice(wBefore),
  };
}
