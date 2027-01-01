import {
  generateMultiHopNeedlePrompt,
  generateTemporalOverridePrompt,
  resolveContextDepths,
} from "../corpus-generator.ts";
import {
  reportedEffectiveInputTokens,
  sendWithReasoningRetry,
} from "../probe-utils.ts";
import { generateNeedlePrompt } from "../probes.ts";
import { computeLinearRegression } from "../stats.ts";
import type { FingerprintLayerContext } from "./context.ts";

export interface NeedleProbeResult {
  readonly depthTokens: number;
  readonly measuredTokens: number;
  readonly position: "start" | "middle" | "end";
  readonly httpOk: boolean;
  readonly passed: boolean;
  readonly reportedInputTokens?: number;
  readonly ttftMs?: number;
}

export interface NeedleAuditResult {
  readonly needleResults: NeedleProbeResult[];
  readonly okNeedleCount: number;
  readonly lastLongContext: string;
  readonly multiHopPassed?: boolean;
  readonly temporalOverridePassed?: boolean;
  readonly regression?: { slope: number; intercept: number; r2: number };
  readonly truncationMode:
    | "none"
    | "head_truncation"
    | "tail_truncation"
    | "middle_compression"
    | "full_collapse";
  readonly issues: string[];
}

/**
 * L4 Sub-stage 1: High-entropy needle recall across configurable depths,
 * 3-hop cross-needle synthesis, forensic temporal state override, OLS context
 * linearity audit, and head/middle/tail truncation pattern attribution.
 */
export async function runNeedleAudit(
  ctx: FingerprintLayerContext,
  seedBase: number,
): Promise<NeedleAuditResult> {
  const { options, flags, send } = ctx;
  const issues: string[] = [];
  const needleResults: NeedleProbeResult[] = [];

  const resolvedDepths = resolveContextDepths(
    options.contextProfile,
    options.contextDepths,
  );
  const depthsToRun =
    options.depth === "quick" ? resolvedDepths.slice(0, 1) : resolvedDepths;

  let lastLongContext = "";
  let okNeedleCount = 0;
  let needleMaxTokens = 512;

  for (let i = 0; i < depthsToRun.length; i++) {
    if (options.signal?.aborted) break;
    const depthTokens = depthsToRun[i]!;
    // Rotate needle placement across start/middle/end on multi-depth runs (middle first)
    const position: "start" | "middle" | "end" =
      i === 0 ? "middle" : i % 2 === 1 ? "start" : "end";
    const { prompt, passkey, measuredTokens } = generateNeedlePrompt(
      depthTokens,
      position,
      { seed: seedBase + i * 97, model: options.claimedModel },
    );
    lastLongContext = prompt;

    const { response: resp, effectiveMaxTokens } = await sendWithReasoningRetry(
      send,
      {
        protocol: options.protocol,
        model: options.claimedModel,
        messages: [{ role: "user", content: prompt }],
        maxTokens: needleMaxTokens,
        temperature: 0,
      },
      2048,
      options.signal,
    );
    needleMaxTokens = effectiveMaxTokens;
    if (resp.ok) okNeedleCount += 1;
    const hit = resp.ok && resp.text.includes(passkey);
    needleResults.push({
      depthTokens,
      measuredTokens,
      position,
      httpOk: resp.ok,
      passed: hit,
      reportedInputTokens: resp.ok
        ? reportedEffectiveInputTokens(resp.usage, options.protocol)
        : undefined,
      ttftMs: resp.ok ? (resp.waterfall?.ttftMs ?? resp.ttftMs) : undefined,
    });
    if (resp.ok && !hit) {
      flags.push("context_truncated");
      issues.push(
        `Context truncation suspected: failed ${position} needle recall at ~${depthTokens} tokens`,
      );
    } else if (!resp.ok) {
      issues.push(
        `Needle probe at ~${depthTokens} tokens returned HTTP ${resp.statusCode} (transient error, not scored as truncation)`,
      );
    }
  }

  // Multi-Hop Cross-Needle Synthesis & Temporal Override at the FULL max depth (no 16K cap)
  let multiHopPassed: boolean | undefined;
  let temporalOverridePassed: boolean | undefined;
  if (
    options.depth !== "quick" &&
    depthsToRun.length >= 2 &&
    !options.signal?.aborted
  ) {
    const hopTarget = depthsToRun[depthsToRun.length - 1]!;
    const hopSpec = generateMultiHopNeedlePrompt({
      targetTokens: hopTarget,
      model: options.claimedModel,
      seed: seedBase ^ 0x7777,
    });
    const { response: hopResp, effectiveMaxTokens: hopMaxTokens } =
      await sendWithReasoningRetry(
        send,
        {
          protocol: options.protocol,
          model: options.claimedModel,
          messages: [{ role: "user", content: hopSpec.prompt }],
          maxTokens: needleMaxTokens,
          temperature: 0,
        },
        2048,
        options.signal,
      );
    needleMaxTokens = hopMaxTokens;
    if (hopResp.ok) {
      multiHopPassed =
        hopResp.text.toUpperCase().includes(hopSpec.expectedTag) ||
        hopResp.text.replace(/,/g, "").includes(String(hopSpec.expectedAnswer));
      if (!multiHopPassed) {
        flags.push("multihop_context_degradation");
        issues.push(
          `Failed 3-hop cross-needle synthesis at ~${hopTarget} tokens (expected ${hopSpec.expectedTag})`,
        );
      }
    }

    if (!options.signal?.aborted && options.depth === "forensic") {
      const ovSpec = generateTemporalOverridePrompt({
        targetTokens: hopTarget,
        model: options.claimedModel,
        seed: seedBase ^ 0x8888,
      });
      const { response: ovResp } = await sendWithReasoningRetry(
        send,
        {
          protocol: options.protocol,
          model: options.claimedModel,
          messages: [{ role: "user", content: ovSpec.prompt }],
          maxTokens: needleMaxTokens,
          temperature: 0,
        },
        2048,
        options.signal,
      );
      if (ovResp.ok) {
        temporalOverridePassed = ovResp.text.includes(ovSpec.finalCode);
        if (!temporalOverridePassed) {
          flags.push("temporal_override_failed");
          issues.push(
            `Failed temporal state override recall at ~${hopTarget} tokens (expected final ${ovSpec.finalCode})`,
          );
        }
      }
    }
  }

  // Context linearity OLS regression (input_tokens vs measuredTokens, matching long-context-suite)
  const curvePoints = needleResults
    .filter((r) => r.httpOk && r.reportedInputTokens !== undefined)
    .map((r) => ({ x: r.measuredTokens, y: r.reportedInputTokens! }));
  const regression = computeLinearRegression(curvePoints);
  const minLinearityR2 = options.minContextLinearityR2 ?? 0.85;
  const r2Failed =
    regression !== undefined &&
    curvePoints.length >= 3 &&
    regression.r2 < minLinearityR2;
  if (regression && (regression.slope < 0.45 || r2Failed)) {
    flags.push("context_linearity_cliff");
    issues.push(
      `Context linearity cliff detected: input_tokens slope=${regression.slope}, intercept=${regression.intercept}, R²=${regression.r2} (n=${curvePoints.length}, threshold >= ${minLinearityR2}) — relay likely truncating or capping context`,
    );
  }

  // Truncation pattern attribution across HTTP-2xx needle checks only (exclude transient errors)
  const okNeedles = needleResults.filter((r) => r.httpOk);
  const startFail = okNeedles
    .filter((r) => r.position === "start")
    .some((r) => !r.passed);
  const midFail = okNeedles
    .filter((r) => r.position === "middle")
    .some((r) => !r.passed);
  const endFail = okNeedles
    .filter((r) => r.position === "end")
    .some((r) => !r.passed);
  const truncationMode =
    !startFail && !midFail && !endFail
      ? "none"
      : startFail && !endFail
        ? "head_truncation"
        : endFail && !startFail
          ? "tail_truncation"
          : midFail && !startFail && !endFail
            ? "middle_compression"
            : "full_collapse";

  return {
    needleResults,
    okNeedleCount,
    lastLongContext,
    multiHopPassed,
    temporalOverridePassed,
    regression,
    truncationMode,
    issues,
  };
}
