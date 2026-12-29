import type { CellDistribution } from "@llmcheck/spec";
import { countsToDistribution } from "../jsd.ts";
import { sendWithReasoningRetry } from "../probe-utils.ts";
import { normalizeSingleTokenAnswer, type SingleTokenCell } from "../probes.ts";
import { runDeepContextSequenceSwap } from "../sequence/swap-check.ts";
import { jensenShannonDivergence, permutationTestJsd } from "../stats.ts";
import type { FingerprintLayerContext } from "./context.ts";

export interface ShortVsLongAuditResult {
  readonly shortVsLongJsd?: number;
  readonly shortVsLongPValue?: number;
  readonly deepSequenceTop1?: string;
  readonly deepSequenceSwapDetected: boolean;
  readonly issues: string[];
}

/**
 * L4 Sub-stage 2: Short-vs-Long Dual-Batch Fingerprint Comparison (with adaptive
 * permutation confirmation) + Deep-Context Detector v3 Sequence Swap Check.
 */
export async function runShortVsLongAudit(
  ctx: FingerprintLayerContext,
  params: {
    readonly firstCell: SingleTokenCell | undefined;
    readonly firstCellDist: CellDistribution | undefined;
    readonly firstCellRawSamples: readonly string[];
    readonly lastLongContext: string;
    readonly seedBase: number;
  },
): Promise<ShortVsLongAuditResult> {
  const { options, flags, send } = ctx;
  const issues: string[] = [];
  let shortVsLongJsd: number | undefined;
  let shortVsLongPValue: number | undefined;
  let deepSequenceTop1: string | undefined;
  let deepSequenceSwapDetected = false;

  const cleanLongPrefix = (() => {
    if (!params.lastLongContext) return "";
    const questionIdx = params.lastLongContext.lastIndexOf("\n\nQuestion:");
    return questionIdx > 0
      ? params.lastLongContext.slice(0, questionIdx)
      : params.lastLongContext;
  })();

  if (
    options.enableShortVsLong !== false &&
    params.firstCell &&
    cleanLongPrefix &&
    params.firstCellDist &&
    Object.keys(params.firstCellDist).length > 0 &&
    !options.signal?.aborted
  ) {
    const firstCell = params.firstCell;
    const shortCounts: Record<string, number> = Object.create(null);
    const shortTokens = [...params.firstCellRawSamples];
    for (const t of shortTokens) shortCounts[t] = (shortCounts[t] ?? 0) + 1;

    const lateCounts: Record<string, number> = Object.create(null);
    const lateTokens: string[] = [];
    let turnMaxTokens = 256;
    const sampleLateTurn = async (count: number) => {
      for (let i = 0; i < count; i++) {
        if (options.signal?.aborted) break;
        const { response: resp, effectiveMaxTokens } =
          await sendWithReasoningRetry(
            send,
            {
              protocol: options.protocol,
              model: options.claimedModel,
              messages: [
                { role: "user", content: cleanLongPrefix },
                {
                  role: "assistant",
                  content:
                    "Understood, I have processed the full telemetry log.",
                },
                { role: "user", content: firstCell.prompt },
              ],
              maxTokens: turnMaxTokens,
              temperature: 1.0,
            },
            1024,
            options.signal,
          );
        turnMaxTokens = effectiveMaxTokens;
        if (resp.ok) {
          const tok = normalizeSingleTokenAnswer(firstCell, resp.text);
          lateCounts[tok] = (lateCounts[tok] ?? 0) + 1;
          lateTokens.push(tok);
        }
      }
    };

    const lateSamples = Math.max(4, Math.min(8, options.samplesPerCell));
    await sampleLateTurn(lateSamples);

    if (lateTokens.length > 0) {
      let shortDist = countsToDistribution(shortCounts);
      let lateDist = countsToDistribution(lateCounts);
      shortVsLongJsd = jensenShannonDivergence(shortDist, lateDist);
      if (shortTokens.length >= 3 && lateTokens.length >= 3) {
        shortVsLongPValue = permutationTestJsd(shortTokens, lateTokens, {
          permutations: 200,
          seed: params.seedBase ^ 0x3333,
        }).pValue;
      }

      // Adaptive confirmation sampling when small-sample shift is sharp but not yet p < 0.05
      if (
        shortVsLongJsd > 0.62 &&
        (shortVsLongPValue === undefined || shortVsLongPValue >= 0.05) &&
        !options.signal?.aborted
      ) {
        const extraShort = Math.max(0, 6 - shortTokens.length);
        for (let i = 0; i < extraShort; i++) {
          if (options.signal?.aborted) break;
          const { response: resp, effectiveMaxTokens } =
            await sendWithReasoningRetry(
              send,
              {
                protocol: options.protocol,
                model: options.claimedModel,
                messages: [{ role: "user", content: firstCell.prompt }],
                maxTokens: turnMaxTokens,
                temperature: 1.0,
              },
              1024,
              options.signal,
            );
          turnMaxTokens = effectiveMaxTokens;
          if (resp.ok) {
            const tok = normalizeSingleTokenAnswer(firstCell, resp.text);
            shortCounts[tok] = (shortCounts[tok] ?? 0) + 1;
            shortTokens.push(tok);
          }
        }
        await sampleLateTurn(Math.max(0, 8 - lateTokens.length));
        shortDist = countsToDistribution(shortCounts);
        lateDist = countsToDistribution(lateCounts);
        shortVsLongJsd = jensenShannonDivergence(shortDist, lateDist);
        if (shortTokens.length >= 3 && lateTokens.length >= 3) {
          shortVsLongPValue = permutationTestJsd(shortTokens, lateTokens, {
            permutations: 300,
            seed: params.seedBase ^ 0x3334,
          }).pValue;
        }
      }

      const significantShift =
        shortVsLongJsd > 0.62 &&
        shortVsLongPValue !== undefined &&
        shortVsLongPValue < 0.05;
      if (significantShift) {
        flags.push("mid_conversation_swap_detected");
        issues.push(
          `Short-vs-Long distribution shifted significantly (JSD=${shortVsLongJsd}, p=${shortVsLongPValue}) — suspected mid-conversation downgrade`,
        );
      } else if (shortVsLongJsd > 0.62) {
        issues.push(
          `Small-sample short-vs-long shift observed (JSD=${shortVsLongJsd}, p=${shortVsLongPValue ?? "n/a"}) — inconclusive without statistical significance`,
        );
      }
    }
  }

  // Deep-context Detector v3 Sequence Swap Check
  if (
    options.enableLongContextSwapSequence === true &&
    cleanLongPrefix &&
    !options.signal?.aborted
  ) {
    const swap = await runDeepContextSequenceSwap({
      protocol: options.protocol,
      claimedModel: options.claimedModel,
      deepPrefixMessages: [
        { role: "user", content: cleanLongPrefix },
        {
          role: "assistant",
          content: "Understood, I have processed the full document archive.",
        },
      ],
      send,
      dataDir: options.dataDir,
      sequenceBank: options.sequenceBank,
      stream: true,
      signal: options.signal,
    });

    if (swap.evaluated) {
      deepSequenceTop1 = swap.deepTop1;
      deepSequenceSwapDetected = swap.swapDetected;
      if (swap.reason === "not_model") {
        flags.push("mid_conversation_swap_detected");
        issues.push(
          "Deep-context sequence probe failed LLM sequence-shape check (script/PRNG spoof under long context)",
        );
      } else if (swap.reason === "real_bank_switch") {
        flags.push("mid_conversation_swap_detected");
        issues.push(
          `Deep-context sequence fingerprint switched from "${swap.expectedLabel}" to "${swap.deepTop1}" (margin=${swap.deepMargin}) — confirmed mid-conversation model swap`,
        );
      } else if (swap.reason === "self_consistency_drift") {
        flags.push("deep_context_sequence_drift");
        issues.push(
          `Short-vs-deep sequence identity shifted from "${swap.shortTop1}" (margin=${swap.shortMargin}) to "${swap.deepTop1}" (margin=${swap.deepMargin}) — possible mid-conversation model swap (enroll/sync real bank to confirm)`,
        );
      }
    }
  }

  return {
    shortVsLongJsd,
    shortVsLongPValue,
    deepSequenceTop1,
    deepSequenceSwapDetected,
    issues,
  };
}
