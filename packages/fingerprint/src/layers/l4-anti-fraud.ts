import type {
  CellDistribution,
  FingerprintLayerEvidence,
} from "@llmcheck/spec";
import type { SingleTokenCell } from "../probes.ts";
import type { FingerprintLayerContext } from "./context.ts";
import { runBatchMixingAudit } from "./l4-batch-mixing.ts";
import { runNeedleAudit } from "./l4-needles.ts";
import { runShortVsLongAudit } from "./l4-short-vs-long.ts";

export interface AntiFraudLayerResult {
  readonly evidence: FingerprintLayerEvidence;
  readonly shortVsLongJsd?: number;
  readonly splitBatchJsd?: number;
  readonly contextTruncated: boolean;
}

/**
 * Layer 4 (Engine 5): Anti-Dynamic Fraud & High-Entropy Long-Context Verification.
 * Coordinates three focused sub-audits:
 * - `l4-needles.ts`: high-entropy needle recall, multi-hop synthesis, temporal override, OLS linearity
 * - `l4-short-vs-long.ts`: dual-batch short-vs-long JSD + deep-context Detector v3 sequence swap check
 * - `l4-batch-mixing.ts`: split-batch deterministic consistency & split-half permutation mixing check
 */
export async function runAntiFraudLayer(
  ctx: FingerprintLayerContext,
  params: {
    readonly cells: readonly SingleTokenCell[];
    readonly observedCells: Record<string, CellDistribution>;
    readonly rawSamplesByCell: Record<string, string[]>;
    readonly splitHalfJsd?: number;
    readonly splitHalfPValue?: number;
  },
): Promise<AntiFraudLayerResult> {
  const { options, flags, snapWires } = ctx;
  const wBefore = snapWires().length;
  const seedBase = options.seed ?? 0x20260000;

  const firstCell = params.cells[0];
  const firstCellDist = firstCell
    ? params.observedCells[firstCell.id]
    : undefined;
  const firstCellRawSamples = firstCell
    ? (params.rawSamplesByCell[firstCell.id] ?? [])
    : [];

  const needles = await runNeedleAudit(ctx, seedBase);
  const shortVsLong = await runShortVsLongAudit(ctx, {
    firstCell,
    firstCellDist,
    firstCellRawSamples,
    lastLongContext: needles.lastLongContext,
    seedBase,
  });
  const batch = await runBatchMixingAudit(ctx, {
    firstCellRawSamples,
    splitHalfJsd: params.splitHalfJsd,
    splitHalfPValue: params.splitHalfPValue,
    seedBase,
  });

  const antiFraudIssues = [
    ...needles.issues,
    ...shortVsLong.issues,
    ...batch.issues,
  ];
  const wireIds = snapWires().slice(wBefore);

  if (needles.okNeedleCount === 0 && batch.batchAnswersCount === 0) {
    const abortedEarly = Boolean(
      options.signal?.aborted &&
      needles.needleResults.length === 0 &&
      batch.batchAnswersCount === 0,
    );
    return {
      evidence: {
        layer: "L4_dynamic_anti_fraud",
        status: "skipped",
        weight: 0.15,
        confidence: 0,
        summary: abortedEarly
          ? "Dynamic anti-fraud layer interrupted before probing (run aborted or budget limit reached)"
          : "Dynamic anti-fraud layer skipped (no probes returned HTTP 2xx)",
        details: {
          needleResults: needles.needleResults,
          ...(abortedEarly ? { aborted: true } : {}),
        },
        wireIds,
      },
      contextTruncated: false,
    };
  }

  const hasL4Fail =
    flags.includes("context_truncated") ||
    flags.includes("context_linearity_cliff") ||
    flags.includes("mid_conversation_swap_detected");

  return {
    evidence: {
      layer: "L4_dynamic_anti_fraud",
      status: hasL4Fail ? "fail" : antiFraudIssues.length > 0 ? "warn" : "pass",
      weight: 0.15,
      confidence: 0.8,
      summary:
        antiFraudIssues.length === 0
          ? `Passed high-entropy needle recall (${needles.needleResults.length} depths), context linearity (R²=${needles.regression?.r2 ?? "n/a"}, slope=${needles.regression?.slope ?? "n/a"}), short-vs-long continuity (JSD=${shortVsLong.shortVsLongJsd ?? "n/a"}), and split-batch consistency`
          : antiFraudIssues.join("; "),
      details: {
        needleResults: needles.needleResults,
        multiHopPassed: needles.multiHopPassed,
        temporalOverridePassed: needles.temporalOverridePassed,
        contextCurve: {
          points: needles.needleResults,
          slope: needles.regression?.slope,
          intercept: needles.regression?.intercept,
          linearityR2: needles.regression?.r2,
        },
        midTurnJsd: shortVsLong.shortVsLongJsd,
        shortVsLongJsd: shortVsLong.shortVsLongJsd,
        shortVsLongPValue: shortVsLong.shortVsLongPValue,
        deepSequenceTop1: shortVsLong.deepSequenceTop1,
        deepSequenceSwapDetected: shortVsLong.deepSequenceSwapDetected,
        truncationMode: needles.truncationMode,
        splitBatchJsd: batch.splitBatchJsd,
        splitBatchPValue: batch.splitBatchPValue,
        batchDistinctOutputs: batch.distinctOutputs,
        batchEchoedModels: batch.batchEchoedModels,
        batchSystemFingerprints: batch.batchSystemFingerprints,
      },
      wireIds,
    },
    shortVsLongJsd: shortVsLong.shortVsLongJsd,
    splitBatchJsd: batch.splitBatchJsd,
    contextTruncated:
      flags.includes("context_truncated") ||
      flags.includes("context_linearity_cliff"),
  };
}
