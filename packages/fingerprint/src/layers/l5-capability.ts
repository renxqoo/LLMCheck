import type { FingerprintLayerEvidence } from "@llmcheck/spec";
import { generateDynamicCapabilityProbes } from "../probes.ts";
import { round4 } from "../stats.ts";
import type { FingerprintLayerContext } from "./context.ts";

export interface DynamicCapabilityLayerResult {
  readonly evidence: FingerprintLayerEvidence;
  readonly passRate?: number;
}

/**
 * Layer 5: Freshly randomized anti-memorization micro-capability probes.
 */
export async function runDynamicCapabilityLayer(
  ctx: FingerprintLayerContext,
): Promise<DynamicCapabilityLayerResult> {
  const { options, send, snapWires } = ctx;
  const wBefore = snapWires().length;
  const dynProbes = generateDynamicCapabilityProbes();
  let passed = 0;
  let attempted = 0;
  let okCount = 0;
  const probeDetails: Array<{
    id: string;
    passed: boolean;
    expected: string;
    actual: string;
  }> = [];

  for (const probe of dynProbes) {
    if (options.signal?.aborted) break;
    attempted += 1;
    const resp = await send({
      protocol: options.protocol,
      model: options.claimedModel,
      messages: [{ role: "user", content: probe.prompt }],
      maxTokens: 1024,
      temperature: 0,
    });
    if (resp.ok) okCount += 1;
    const ok = resp.ok && probe.verify(resp.text);
    if (ok) passed += 1;
    probeDetails.push({
      id: probe.id,
      passed: ok,
      expected: probe.expectedDescription,
      actual: resp.ok ? resp.text.slice(0, 80) : `HTTP ${resp.statusCode}`,
    });
  }

  const wireIds = snapWires().slice(wBefore);
  if (okCount === 0) {
    return {
      evidence: {
        layer: "L5_dynamic_capability",
        status: "skipped",
        weight: 0.05,
        confidence: 0,
        summary:
          attempted === 0
            ? "Dynamic capability probes skipped"
            : `Dynamic capability probes skipped (all ${attempted} requests returned non-2xx HTTP errors)`,
        details: { attempted, okCount, probeDetails },
        wireIds,
      },
    };
  }

  const ratio = passed / okCount;
  return {
    evidence: {
      layer: "L5_dynamic_capability",
      status: ratio >= 0.99 ? "pass" : ratio >= 0.66 ? "warn" : "fail",
      weight: 0.05,
      confidence: 0.6,
      summary: `Passed ${passed}/${okCount} freshly randomized anti-memorization probes`,
      details: { attempted, okCount, probeDetails },
      wireIds,
    },
    passRate: round4(ratio),
  };
}
