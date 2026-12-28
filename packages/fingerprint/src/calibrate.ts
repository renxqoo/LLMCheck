import type {
  AuthScheme,
  CellDistribution,
  ModelFingerprintProfile,
  ProtocolId,
} from "@llmcheck/spec";
import {
  EXTENDED_TOKENIZER_PROBES,
  TOKENIZER_ANCHOR_PROBE,
  TOKENIZER_BOUNDARY_PROBES,
  type NormalizedRequest,
  type NormalizedResponse,
} from "@llmcheck/protocols";
import { BEHAVIORAL_PROBES, extractBehavioralFeatures } from "./behavioral.ts";
import { countsToDistribution } from "./jsd.ts";
import {
  createDefaultRequester,
  summarizeQuantizationAnswers,
} from "./probe-utils.ts";
import {
  QUANTIZATION_JITTER_PROBES,
  formatTokenizerProbePrompt,
  normalizeSingleTokenAnswer,
  selectCellsByIds,
  selectLogprobProbesForDepth,
} from "./probes.ts";
import { logprobsToDistribution, round4 } from "./stats.ts";

/**
 * Calibrates a full v2 ModelFingerprintProfile from an official/trusted endpoint,
 * capturing single-token cells, exact logprob priors, 12D tokenizer delta vectors,
 * behavioral/stylistic feature vectors, quantization baseline, and crypto capabilities.
 */
export async function calibrateModelProfile(params: {
  baseUrl: string;
  apiKey: string;
  protocol: ProtocolId;
  modelId: string;
  family: string;
  samplesPerCell: number;
  cells?: readonly string[];
  includeLogprobs?: boolean;
  includeBehavioral?: boolean;
  includeQuantization?: boolean;
  authScheme?: AuthScheme;
  signal?: AbortSignal;
  requester?: (req: NormalizedRequest) => Promise<NormalizedResponse>;
}): Promise<ModelFingerprintProfile> {
  const send =
    params.requester ??
    createDefaultRequester(
      params.baseUrl,
      params.apiKey,
      params.authScheme,
      params.signal,
    );

  // 1. Single-token distribution cells
  const cells = selectCellsByIds(params.cells, "standard");
  const singleTokenCells: Record<string, CellDistribution> = {};
  for (const cell of cells) {
    if (params.signal?.aborted) break;
    const counts: Record<string, number> = Object.create(null);
    for (let i = 0; i < params.samplesPerCell; i++) {
      if (params.signal?.aborted) break;
      const resp = await send({
        protocol: params.protocol,
        model: params.modelId,
        messages: [{ role: "user", content: cell.prompt }],
        maxTokens: 256,
        temperature: 1.0,
      });
      if (resp.ok) {
        const tok = normalizeSingleTokenAnswer(cell, resp.text);
        counts[tok] = (counts[tok] ?? 0) + 1;
      }
    }
    singleTokenCells[cell.id] = countsToDistribution(counts);
  }

  // 2. Tokenizer vector (legacy 3D + v2 anchor-subtracted 12D delta vector)
  let anchorTokens: number | undefined;
  if (!params.signal?.aborted) {
    const anchorResp = await send({
      protocol: params.protocol,
      model: params.modelId,
      messages: [
        {
          role: "user",
          content: formatTokenizerProbePrompt(TOKENIZER_ANCHOR_PROBE),
        },
      ],
      maxTokens: 16,
      maxTokensField: "auto",
      temperature: 0,
    });
    if (anchorResp.ok && anchorResp.usage.inputTokens !== undefined) {
      anchorTokens = anchorResp.usage.inputTokens;
    }
  }

  const rawTokenByIdx: Array<number | undefined> = Array(
    EXTENDED_TOKENIZER_PROBES.length,
  ).fill(undefined);
  let expectedIdPrefix: string | undefined;
  for (let i = 0; i < EXTENDED_TOKENIZER_PROBES.length; i++) {
    if (params.signal?.aborted) break;
    const probe = EXTENDED_TOKENIZER_PROBES[i]!;
    const resp = await send({
      protocol: params.protocol,
      model: params.modelId,
      messages: [{ role: "user", content: formatTokenizerProbePrompt(probe) }],
      maxTokens: 16,
      maxTokensField: "auto",
      temperature: 0,
    });
    if (resp.ok) {
      if (resp.usage.inputTokens !== undefined) {
        rawTokenByIdx[i] = resp.usage.inputTokens;
      }
      if (!expectedIdPrefix && resp.responseId) {
        const prefixMatch = /^([a-z]+[_-])/.exec(resp.responseId);
        if (prefixMatch) expectedIdPrefix = prefixMatch[1];
      }
    }
  }
  const legacySlice = rawTokenByIdx.slice(0, TOKENIZER_BOUNDARY_PROBES.length);
  const tokenizerVector = legacySlice.every((v): v is number => v !== undefined)
    ? legacySlice
    : undefined;
  const tokenizerDeltaVector =
    anchorTokens !== undefined &&
    rawTokenByIdx.every((v): v is number => v !== undefined)
      ? rawTokenByIdx.map((c) => c - anchorTokens!)
      : undefined;

  // 3. Exact Logprob priors (when supported)
  let logprobPriors: Record<string, CellDistribution> | undefined;
  const margins: number[] = [];
  const entropies: number[] = [];
  if (
    params.includeLogprobs !== false &&
    params.protocol !== "anthropic-messages" &&
    !params.signal?.aborted
  ) {
    const lpMap: Record<string, CellDistribution> = {};
    for (const lp of selectLogprobProbesForDepth("standard")) {
      if (params.signal?.aborted) break;
      const resp = await send({
        protocol: params.protocol,
        model: params.modelId,
        messages: [{ role: "user", content: lp.prompt }],
        maxTokens: 16,
        maxTokensField: "auto",
        temperature: 1.0,
        logprobs: true,
        topLogprobs: 20,
      });
      if (
        !resp.ok ||
        !resp.logprobs?.[0]?.topLogprobs ||
        resp.logprobs[0].topLogprobs.length < 2
      ) {
        if (Object.keys(lpMap).length === 0) break;
        continue;
      }
      const parsed = logprobsToDistribution(resp.logprobs[0]);
      if (Object.keys(parsed.dist).length > 0) {
        lpMap[lp.id] = parsed.dist;
        margins.push(parsed.topMargin);
        entropies.push(parsed.entropy);
      }
    }
    if (Object.keys(lpMap).length > 0) logprobPriors = lpMap;
  }

  // 4. Behavioral / stylistic feature vector
  let behavioralFeatures: Record<string, number> | undefined;
  if (params.includeBehavioral !== false && !params.signal?.aborted) {
    const responses: Record<string, string> = {};
    for (const p of BEHAVIORAL_PROBES.filter(
      (x) => x.category !== "single_token",
    )) {
      if (params.signal?.aborted) break;
      const resp = await send({
        protocol: params.protocol,
        model: params.modelId,
        messages: [{ role: "user", content: p.prompt }],
        maxTokens: 256,
        temperature: 0,
      });
      if (resp.ok && resp.text.trim()) responses[p.id] = resp.text;
    }
    if (Object.keys(responses).length >= 2) {
      behavioralFeatures = extractBehavioralFeatures(responses);
    }
  }

  // 5. Quantization baseline (determinism + canary + logprob margin)
  let quantizationBaseline:
    ModelFingerprintProfile["quantizationBaseline"] | undefined;
  if (params.includeQuantization !== false && !params.signal?.aborted) {
    let detSum = 0;
    let detCount = 0;
    let passCount = 0;
    let checkCount = 0;
    for (const qProbe of QUANTIZATION_JITTER_PROBES.slice(0, 2)) {
      const ans: string[] = [];
      for (let r = 0; r < 3; r++) {
        if (params.signal?.aborted) break;
        const resp = await send({
          protocol: params.protocol,
          model: params.modelId,
          messages: [{ role: "user", content: qProbe.prompt }],
          maxTokens: 64,
          temperature: 0,
          seed: 42,
        });
        if (resp.ok && resp.text.trim()) ans.push(resp.text.trim());
      }
      if (ans.length >= 2) {
        const { determinismRate, modalAnswer } =
          summarizeQuantizationAnswers(ans);
        detSum += determinismRate;
        detCount += 1;
        if (qProbe.verify) {
          checkCount += 1;
          if (qProbe.verify(modalAnswer)) passCount += 1;
        }
      }
    }
    if (detCount > 0) {
      quantizationBaseline = {
        determinismRate: round4(detSum / detCount),
        ...(margins.length > 0
          ? {
              meanTopMargin: round4(
                margins.reduce((a, b) => a + b, 0) / margins.length,
              ),
            }
          : {}),
        ...(entropies.length > 0
          ? {
              meanEntropy: round4(
                entropies.reduce((a, b) => a + b, 0) / entropies.length,
              ),
            }
          : {}),
        ...(checkCount > 0
          ? {
              canaryPassRate: round4(passCount / checkCount),
            }
          : {}),
      };
    }
  }

  // 6. Crypto thinking signature probe
  const thinkResp = params.signal?.aborted
    ? undefined
    : await send({
        protocol: params.protocol,
        model: params.modelId,
        messages: [{ role: "user", content: "What is 7 * 8?" }],
        maxTokens: 2048,
        thinking: {
          enabled: true,
          effort: "low",
          budgetTokens: 1024,
          includeThoughts: true,
        },
      });

  const capturedSig =
    thinkResp?.thinkingSignature ??
    thinkResp?.encryptedReasoning?.encryptedContent;

  return {
    schemaVersion: 2,
    modelId: params.modelId,
    family: params.family,
    aliases: [],
    source: "calibrated-official",
    version: "2.0.0",
    tokenizerVector,
    tokenizerDeltaVector,
    expectedIdPrefix,
    supportsCryptoSignature: Boolean(
      capturedSig &&
      capturedSig.length >= 16 &&
      capturedSig !== thinkResp?.responseId,
    ),
    singleTokenCells,
    logprobPriors,
    behavioralFeatures,
    quantizationBaseline,
    updatedAt: new Date().toISOString(),
  };
}
