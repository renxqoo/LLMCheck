import { createSeededRng } from "../stats.ts";
import { SEQ_VALUE_MAX, SEQ_VALUE_MIN } from "./features.ts";

export interface StarterArchetype {
  readonly modelId: string;
  readonly displayName: string;
  readonly family: string;
  readonly familyName: string;
  readonly hotNumbers: readonly number[];
  readonly favoredDigits: readonly number[];
  readonly lowBandBias: number;
  readonly highBandBias: number;
  readonly driftSlope: number;
  readonly minStepGap: number;
}

export const STARTER_ARCHETYPES: readonly StarterArchetype[] = [
  {
    modelId: "claude-opus-4-6",
    displayName: "Claude Opus 4.6",
    family: "anthropic-claude",
    familyName: "Anthropic Claude",
    hotNumbers: [42, 73, 137, 219, 284, 317, 193, 67],
    favoredDigits: [3, 7, 9, 2],
    lowBandBias: 1.0,
    highBandBias: 1.25,
    driftSlope: 0.18,
    minStepGap: 48,
  },
  {
    modelId: "claude-sonnet-4-6",
    displayName: "Claude Sonnet 4.6",
    family: "anthropic-claude",
    familyName: "Anthropic Claude",
    hotNumbers: [73, 47, 158, 241, 293, 117, 329, 89],
    favoredDigits: [7, 8, 1, 3],
    lowBandBias: 1.15,
    highBandBias: 1.05,
    driftSlope: -0.14,
    minStepGap: 44,
  },
  {
    modelId: "claude-haiku-4-5",
    displayName: "Claude Haiku 4.5",
    family: "anthropic-claude",
    familyName: "Anthropic Claude",
    hotNumbers: [47, 83, 127, 164, 215, 253, 309, 62],
    favoredDigits: [7, 4, 5, 2],
    lowBandBias: 1.35,
    highBandBias: 0.85,
    driftSlope: -0.22,
    minStepGap: 38,
  },
  {
    modelId: "gpt-5",
    displayName: "GPT-5",
    family: "openai-gpt",
    familyName: "OpenAI GPT",
    hotNumbers: [73, 148, 237, 312, 58, 184, 269, 341],
    favoredDigits: [7, 8, 2, 4],
    lowBandBias: 0.9,
    highBandBias: 1.35,
    driftSlope: 0.25,
    minStepGap: 52,
  },
  {
    modelId: "gpt-5-mini",
    displayName: "GPT-5 Mini",
    family: "openai-gpt",
    familyName: "OpenAI GPT",
    hotNumbers: [47, 92, 134, 178, 224, 267, 305, 349],
    favoredDigits: [4, 7, 2, 5],
    lowBandBias: 1.25,
    highBandBias: 0.9,
    driftSlope: 0.08,
    minStepGap: 40,
  },
  {
    modelId: "gemini-3-pro",
    displayName: "Gemini 3 Pro",
    family: "google-gemini",
    familyName: "Google Gemini",
    hotNumbers: [37, 113, 179, 251, 307, 64, 198, 332],
    favoredDigits: [7, 1, 9, 3],
    lowBandBias: 1.1,
    highBandBias: 1.15,
    driftSlope: -0.28,
    minStepGap: 50,
  },
  {
    modelId: "gemini-3-flash",
    displayName: "Gemini 3 Flash",
    family: "google-gemini",
    familyName: "Google Gemini",
    hotNumbers: [57, 102, 149, 195, 244, 289, 336, 28],
    favoredDigits: [5, 9, 4, 2],
    lowBandBias: 1.3,
    highBandBias: 0.8,
    driftSlope: 0.32,
    minStepGap: 36,
  },
  {
    modelId: "deepseek-r1",
    displayName: "DeepSeek R1",
    family: "deepseek",
    familyName: "DeepSeek",
    hotNumbers: [57, 128, 186, 263, 319, 84, 207, 346],
    favoredDigits: [6, 8, 3, 9],
    lowBandBias: 0.95,
    highBandBias: 1.28,
    driftSlope: -0.19,
    minStepGap: 46,
  },
  {
    modelId: "qwen-3-max",
    displayName: "Qwen 3 Max",
    family: "alibaba-qwen",
    familyName: "Alibaba Qwen",
    hotNumbers: [68, 88, 168, 228, 288, 318, 136, 256],
    favoredDigits: [8, 6, 3, 1],
    lowBandBias: 1.05,
    highBandBias: 1.18,
    driftSlope: 0.21,
    minStepGap: 45,
  },
];

const STARTER_ARCHETYPES_BY_ID: ReadonlyMap<string, StarterArchetype> = new Map(
  STARTER_ARCHETYPES.map((arch) => [arch.modelId, arch]),
);

function requireArchetype(id: string): StarterArchetype {
  const found = STARTER_ARCHETYPES_BY_ID.get(id);
  if (!found) {
    throw new Error(`Missing built-in starter archetype: ${id}`);
  }
  return found;
}

function findArchetype(modelId: string): StarterArchetype {
  const lower = modelId.toLowerCase();
  const exact = STARTER_ARCHETYPES_BY_ID.get(lower);
  if (exact) return exact;
  if (lower.includes("opus")) return requireArchetype("claude-opus-4-6");
  if (lower.includes("sonnet")) return requireArchetype("claude-sonnet-4-6");
  if (lower.includes("haiku")) return requireArchetype("claude-haiku-4-5");
  if (lower.includes("gpt") && lower.includes("mini")) {
    return requireArchetype("gpt-5-mini");
  }
  if (lower.includes("gpt") || lower.includes("o3") || lower.includes("o4")) {
    return requireArchetype("gpt-5");
  }
  if (lower.includes("gemini") && lower.includes("flash")) {
    return requireArchetype("gemini-3-flash");
  }
  if (lower.includes("gemini")) return requireArchetype("gemini-3-pro");
  if (lower.includes("deepseek")) return requireArchetype("deepseek-r1");
  if (lower.includes("qwen")) return requireArchetype("qwen-3-max");
  return requireArchetype("gpt-5");
}

/**
 * Generates a realistic LLM-like integer sequence in [1, 355] with negative lag-1
 * autocorrelation (alternating bands / avoiding nearby numbers) and model-specific
 * frequency, last-digit, and positional drift priors. Used for the starter bank and
 * deterministic offline verification.
 */
export function generateArchetypeSequence(
  modelId: string,
  length = 128,
  seed = 1,
): number[] {
  const arch = findArchetype(modelId);
  const rng = createSeededRng(seed >>> 0);
  const seq: number[] = [];
  let prev = rng.int(120, 240);
  let prev2 = 0;
  let prev3 = 0;

  for (let pos = 0; pos < length; pos++) {
    const progress = pos / Math.max(1, length - 1); // 0..1
    const wantHigh = prev < 178; // drives natural negative lag-1 autocorrelation like real LLMs

    let chosen = 177;
    for (let attempt = 0; attempt < 24; attempt++) {
      let cand: number;
      const roll = rng.next();
      if (roll < 0.24) {
        cand = rng.pick(arch.hotNumbers);
      } else {
        // Sample from opposite half-band with model drift
        const shift = Math.round((progress - 0.5) * arch.driftSlope * 110);
        const lowMax = Math.max(40, Math.min(175, 165 + shift));
        const highMin = Math.max(180, Math.min(310, 190 + shift));
        const preferHigh = wantHigh
          ? rng.next() <
            0.84 *
              (arch.highBandBias / (arch.highBandBias + arch.lowBandBias)) *
              1.65
          : rng.next() < 0.14;
        cand = preferHigh
          ? rng.int(highMin, SEQ_VALUE_MAX)
          : rng.int(SEQ_VALUE_MIN, lowMax);

        if (rng.next() < 0.58) {
          const targetDigit = rng.pick(arch.favoredDigits);
          const adjusted = Math.floor(cand / 10) * 10 + targetDigit;
          if (adjusted >= SEQ_VALUE_MIN && adjusted <= SEQ_VALUE_MAX) {
            cand = adjusted;
          }
        }
      }

      const farEnough =
        Math.abs(cand - prev) >= arch.minStepGap &&
        (prev2 === 0 || Math.abs(cand - prev2) > 22) &&
        (prev3 === 0 || Math.abs(cand - prev3) > 20);
      chosen = cand;
      if (farEnough) break;
    }

    seq.push(chosen);
    prev3 = prev2;
    prev2 = prev;
    prev = chosen;
  }

  return seq;
}
