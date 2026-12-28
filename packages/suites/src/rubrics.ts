import type { RubricProfileId, StandardRubric } from "@llmcheck/spec";

export const STANDARD_RUBRICS: Record<RubricProfileId, StandardRubric> = {
  "strict-official": {
    id: "strict-official",
    version: "1.0.0",
    name: "Strict Official Standard",
    description:
      "First-party official API bar: low TTFT, tight usage accuracy, strict caching, zero fake streaming, zero tampered signatures.",
    thresholds: {
      maxP95TtftMs: 2000,
      maxStallMs: 1500,
      maxUsageInputDriftRatio: 0.15,
      maxUsageOutputDriftRatio: 0.2,
      maxHiddenSystemTokens: 30,
      minCacheSpeedupRatio: 1.15,
      maxJsdSameModel: 0.25,
      minSlaAvailability: 0.99,
      minContextLinearityR2: 0.95,
      maxAudioCer: 0.15,
    },
    scoreWeights: {
      stability: 0.25,
      protocolCompliance: 0.3,
      billingIntegrity: 0.2,
      modelAuthenticity: 0.25,
    },
  },
  "relay-production": {
    id: "relay-production",
    version: "1.0.0",
    name: "Relay Production Standard",
    description:
      "Balanced production bar for third-party relays & self-hosted AI gateways accounting for cross-protocol translation overhead.",
    thresholds: {
      maxP95TtftMs: 4000,
      maxStallMs: 2500,
      maxUsageInputDriftRatio: 0.28,
      maxUsageOutputDriftRatio: 0.35,
      maxHiddenSystemTokens: 80,
      minCacheSpeedupRatio: 1.05,
      maxJsdSameModel: 0.35,
      minSlaAvailability: 0.95,
      minContextLinearityR2: 0.9,
      maxAudioCer: 0.25,
    },
    scoreWeights: {
      stability: 0.25,
      protocolCompliance: 0.3,
      billingIntegrity: 0.2,
      modelAuthenticity: 0.25,
    },
  },
  "dev-relaxed": {
    id: "dev-relaxed",
    version: "1.0.0",
    name: "Development / Staging Relaxed Standard",
    description:
      "Permissive latency & billing thresholds for early gateway debugging while still blocking fatal protocol & tampering bugs.",
    thresholds: {
      maxP95TtftMs: 10_000,
      maxStallMs: 5000,
      maxUsageInputDriftRatio: 0.45,
      maxUsageOutputDriftRatio: 0.5,
      maxHiddenSystemTokens: 150,
      minCacheSpeedupRatio: 1.0,
      maxJsdSameModel: 0.45,
      minSlaAvailability: 0.85,
      minContextLinearityR2: 0.8,
      maxAudioCer: 0.4,
    },
    scoreWeights: {
      stability: 0.25,
      protocolCompliance: 0.3,
      billingIntegrity: 0.2,
      modelAuthenticity: 0.25,
    },
  },
};

export function resolveStandardRubric(
  id: RubricProfileId = "relay-production",
  overrides?: Partial<StandardRubric["thresholds"]>,
): StandardRubric {
  const base = STANDARD_RUBRICS[id] ?? STANDARD_RUBRICS["relay-production"];
  if (!overrides) return base;
  return {
    ...base,
    thresholds: {
      ...base.thresholds,
      ...overrides,
    },
  };
}
