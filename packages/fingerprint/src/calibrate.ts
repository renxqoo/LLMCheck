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
  reportedEffectiveInputTokens,
  sendWithReasoningRetry,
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

export type CalibrationStageId =
  | "single_token"
  | "tokenizer"
  | "logprobs"
  | "behavioral"
  | "quantization"
  | "crypto_signature";

export interface CalibrationProgressEvent {
  readonly stage: CalibrationStageId;
  readonly stageIndex: number;
  readonly totalStages: number;
  readonly status: "running" | "completed" | "skipped";
  readonly completedProbes: number;
  readonly totalProbes: number;
  readonly okProbes: number;
  readonly failedProbes: number;
  readonly message: string;
  readonly lastStatusCode?: number;
  readonly lastDurationMs?: number;
}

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
  onProgress?: (event: CalibrationProgressEvent) => void;
  requester?: (req: NormalizedRequest) => Promise<NormalizedResponse>;
}): Promise<ModelFingerprintProfile> {
  const rawSend =
    params.requester ??
    createDefaultRequester(
      params.baseUrl,
      params.apiKey,
      params.authScheme,
      params.signal,
    );

  const cells = selectCellsByIds(params.cells, "standard");
  const logprobProbes =
    params.includeLogprobs !== false && params.protocol !== "anthropic-messages"
      ? selectLogprobProbesForDepth("standard")
      : [];
  const proseProbes =
    params.includeBehavioral !== false
      ? BEHAVIORAL_PROBES.filter((x) => x.category !== "single_token")
      : [];
  const quantProbes =
    params.includeQuantization !== false
      ? QUANTIZATION_JITTER_PROBES.slice(0, 2)
      : [];

  const totalStages = 6;
  const totalProbes =
    cells.length * params.samplesPerCell +
    (1 + EXTENDED_TOKENIZER_PROBES.length) +
    logprobProbes.length +
    proseProbes.length +
    quantProbes.length * 3 +
    1;

  let completedProbes = 0;
  let okProbes = 0;
  let failedProbes = 0;
  let lastStatusCode: number | undefined;
  let lastDurationMs: number | undefined;
  let currentStage: CalibrationStageId = "single_token";
  let currentStageIndex = 1;

  const throwIfAborted = () => {
    if (params.signal?.aborted) {
      throw new Error("Calibration cancelled");
    }
  };

  const emitProgress = (
    stage: CalibrationStageId,
    stageIndex: number,
    status: CalibrationProgressEvent["status"],
    message: string,
  ) => {
    if (params.signal?.aborted) return;
    currentStage = stage;
    currentStageIndex = stageIndex;
    params.onProgress?.({
      stage,
      stageIndex,
      totalStages,
      status,
      completedProbes,
      totalProbes: Math.max(totalProbes, completedProbes),
      okProbes,
      failedProbes,
      message,
      lastStatusCode,
      lastDurationMs,
    });
  };

  const send = async (req: NormalizedRequest): Promise<NormalizedResponse> => {
    throwIfAborted();
    const resp = await rawSend(req);
    throwIfAborted();
    completedProbes += 1;
    if (resp.ok) okProbes += 1;
    else failedProbes += 1;
    lastStatusCode = resp.statusCode;
    lastDurationMs = Math.round(resp.totalMs);
    return resp;
  };

  // 1. Single-token distribution cells
  const singleTokenCells: Record<string, CellDistribution> = {};
  let cellMaxTokens = 256;
  let totalCellSamplesOk = 0;
  emitProgress(
    "single_token",
    1,
    "running",
    `Sampling ${cells.length} single-token cells (${params.samplesPerCell} samples/cell)…`,
  );
  for (let cIdx = 0; cIdx < cells.length; cIdx++) {
    const cell = cells[cIdx]!;
    if (params.signal?.aborted) break;
    const counts: Record<string, number> = Object.create(null);
    for (let i = 0; i < params.samplesPerCell; i++) {
      if (params.signal?.aborted) break;
      const { response: resp, effectiveMaxTokens } =
        await sendWithReasoningRetry(
          send,
          {
            protocol: params.protocol,
            model: params.modelId,
            messages: [{ role: "user", content: cell.prompt }],
            maxTokens: cellMaxTokens,
            temperature: 1.0,
          },
          1024,
          params.signal,
        );
      cellMaxTokens = effectiveMaxTokens;
      if (resp.ok) {
        const tok = normalizeSingleTokenAnswer(cell, resp.text);
        counts[tok] = (counts[tok] ?? 0) + 1;
        totalCellSamplesOk += 1;
      }
      emitProgress(
        "single_token",
        1,
        "running",
        `Cell ${cIdx + 1}/${cells.length} (${cell.id}) · sample ${i + 1}/${params.samplesPerCell}`,
      );
    }
    singleTokenCells[cell.id] = countsToDistribution(counts);
  }
  throwIfAborted();
  emitProgress(
    "single_token",
    1,
    totalCellSamplesOk > 0 ? "completed" : "skipped",
    `Collected ${totalCellSamplesOk}/${cells.length * params.samplesPerCell} single-token samples across ${cells.length} cells`,
  );

  // 2. Tokenizer vector (legacy 3D + v2 anchor-subtracted 12D delta vector)
  emitProgress(
    "tokenizer",
    2,
    "running",
    `Measuring anchor + ${EXTENDED_TOKENIZER_PROBES.length}D tokenizer boundary vector…`,
  );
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
    const effAnchor = anchorResp.ok
      ? reportedEffectiveInputTokens(anchorResp.usage, params.protocol)
      : undefined;
    if (effAnchor !== undefined) {
      anchorTokens = effAnchor;
    }
    emitProgress(
      "tokenizer",
      2,
      "running",
      `Anchor prompt measured (${anchorTokens ?? "n/a"} tokens); probing 12D boundaries…`,
    );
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
      const effIn = reportedEffectiveInputTokens(resp.usage, params.protocol);
      if (effIn !== undefined) {
        rawTokenByIdx[i] = effIn;
      }
      if (!expectedIdPrefix && resp.responseId) {
        const prefixMatch = /^([a-z]+[_-])/.exec(resp.responseId);
        if (prefixMatch) expectedIdPrefix = prefixMatch[1];
      }
    }
    emitProgress(
      "tokenizer",
      2,
      "running",
      `Tokenizer boundary probe ${i + 1}/${EXTENDED_TOKENIZER_PROBES.length}`,
    );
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
  emitProgress(
    "tokenizer",
    2,
    tokenizerDeltaVector || tokenizerVector ? "completed" : "skipped",
    tokenizerDeltaVector
      ? `Captured 12D tokenizer delta vector (prefix=${expectedIdPrefix ?? "none"})`
      : tokenizerVector
        ? `Captured legacy 3D tokenizer vector (anchor unavailable)`
        : "Tokenizer usage counts unavailable from endpoint",
  );

  // 3. Exact Logprob priors (when supported)
  throwIfAborted();
  let logprobPriors: Record<string, CellDistribution> | undefined;
  const margins: number[] = [];
  const entropies: number[] = [];
  if (logprobProbes.length > 0 && !params.signal?.aborted) {
    emitProgress(
      "logprobs",
      3,
      "running",
      `Probing top-20 logprob priors (${logprobProbes.length} prompts)…`,
    );
    const lpMap: Record<string, CellDistribution> = {};
    for (let i = 0; i < logprobProbes.length; i++) {
      const lp = logprobProbes[i]!;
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
      emitProgress(
        "logprobs",
        3,
        "running",
        `Logprob probe ${i + 1}/${logprobProbes.length} (${lp.id})`,
      );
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
    emitProgress(
      "logprobs",
      3,
      logprobPriors ? "completed" : "skipped",
      logprobPriors
        ? `Captured ${Object.keys(logprobPriors).length}/${logprobProbes.length} top-K logprob priors`
        : "Endpoint did not return top-K logprobs; skipped",
    );
  } else {
    emitProgress(
      "logprobs",
      3,
      "skipped",
      params.protocol === "anthropic-messages"
        ? "Anthropic Messages protocol does not expose logprobs"
        : "Logprob prior calibration disabled",
    );
  }

  // 4. Behavioral / stylistic feature vector
  throwIfAborted();
  let behavioralFeatures: Record<string, number> | undefined;
  let proseMaxTokens = 256;
  if (proseProbes.length > 0 && !params.signal?.aborted) {
    emitProgress(
      "behavioral",
      4,
      "running",
      `Capturing behavioral & stylistic features (${proseProbes.length} prompts)…`,
    );
    const responses: Record<string, string> = {};
    for (let i = 0; i < proseProbes.length; i++) {
      const p = proseProbes[i]!;
      if (params.signal?.aborted) break;
      const { response: resp, effectiveMaxTokens } =
        await sendWithReasoningRetry(
          send,
          {
            protocol: params.protocol,
            model: params.modelId,
            messages: [{ role: "user", content: p.prompt }],
            maxTokens: proseMaxTokens,
            temperature: 0,
          },
          2048,
          params.signal,
        );
      proseMaxTokens = effectiveMaxTokens;
      if (resp.ok && resp.text.trim()) responses[p.id] = resp.text;
      emitProgress(
        "behavioral",
        4,
        "running",
        `Behavioral probe ${i + 1}/${proseProbes.length} (${p.id})`,
      );
    }
    if (Object.keys(responses).length >= 2) {
      behavioralFeatures = extractBehavioralFeatures(responses);
    }
    emitProgress(
      "behavioral",
      4,
      behavioralFeatures ? "completed" : "skipped",
      behavioralFeatures
        ? `Extracted ${Object.keys(behavioralFeatures).length} behavioral/stylistic features`
        : "Insufficient behavioral prose responses",
    );
  } else {
    emitProgress("behavioral", 4, "skipped", "Behavioral vector disabled");
  }

  // 5. Quantization baseline (determinism + canary + logprob margin)
  throwIfAborted();
  let quantizationBaseline:
    ModelFingerprintProfile["quantizationBaseline"] | undefined;
  let quantMaxTokens = 256;
  if (quantProbes.length > 0 && !params.signal?.aborted) {
    emitProgress(
      "quantization",
      5,
      "running",
      `Measuring temp=0 determinism & precision canary (${quantProbes.length} × 3 repeats)…`,
    );
    let detSum = 0;
    let detCount = 0;
    let passCount = 0;
    let checkCount = 0;
    for (let qIdx = 0; qIdx < quantProbes.length; qIdx++) {
      const qProbe = quantProbes[qIdx]!;
      const ans: string[] = [];
      for (let r = 0; r < 3; r++) {
        if (params.signal?.aborted) break;
        const { response: resp, effectiveMaxTokens } =
          await sendWithReasoningRetry(
            send,
            {
              protocol: params.protocol,
              model: params.modelId,
              messages: [{ role: "user", content: qProbe.prompt }],
              maxTokens: quantMaxTokens,
              temperature: 0,
              seed: 42,
            },
            2048,
            params.signal,
          );
        quantMaxTokens = effectiveMaxTokens;
        if (resp.ok && resp.text.trim()) ans.push(resp.text.trim());
        emitProgress(
          "quantization",
          5,
          "running",
          `Quantization probe ${qIdx + 1}/${quantProbes.length} · repeat ${r + 1}/3`,
        );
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
    emitProgress(
      "quantization",
      5,
      quantizationBaseline ? "completed" : "skipped",
      quantizationBaseline
        ? `Temp=0 consistency ${Math.round(quantizationBaseline.determinismRate * 100)}%${quantizationBaseline.canaryPassRate !== undefined ? `, canary ${Math.round(quantizationBaseline.canaryPassRate * 100)}%` : ""}`
        : "Quantization probes returned insufficient responses",
    );
  } else {
    emitProgress(
      "quantization",
      5,
      "skipped",
      "Quantization baseline disabled",
    );
  }

  // 6. Crypto thinking signature probe
  throwIfAborted();
  emitProgress(
    "crypto_signature",
    6,
    "running",
    "Checking native cryptographic thinking signature support…",
  );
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
  const supportsCryptoSignature = Boolean(
    capturedSig &&
    capturedSig.length >= 16 &&
    capturedSig !== thinkResp?.responseId,
  );
  emitProgress(
    "crypto_signature",
    6,
    thinkResp?.ok ? "completed" : "skipped",
    supportsCryptoSignature
      ? `Captured native thinking signature (${capturedSig!.length} chars)`
      : thinkResp?.ok
        ? "No native cryptographic thinking signature returned"
        : `Signature probe skipped (${currentStageIndex}/${totalStages}: ${currentStage})`,
  );

  throwIfAborted();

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
    supportsCryptoSignature,
    singleTokenCells,
    logprobPriors,
    behavioralFeatures,
    quantizationBaseline,
    updatedAt: new Date().toISOString(),
  };
}
