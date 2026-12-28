import { randomBytes } from "node:crypto";
import { generateHighEntropyCorpus } from "./corpus-generator.ts";
import {
  CORE_SINGLE_TOKEN_PROMPTS,
  LOGPROB_FINGERPRINT_PROBES,
  QUANTIZATION_JITTER_PROBES,
  SINGLE_TOKEN_CELLS,
  type LogprobProbe,
  type QuantizationJitterProbe,
  type SingleTokenCell,
} from "./probes-data.ts";

export {
  CORE_SINGLE_TOKEN_PROMPTS,
  LOGPROB_FINGERPRINT_PROBES,
  QUANTIZATION_JITTER_PROBES,
  SINGLE_TOKEN_CELLS,
  type LogprobProbe,
  type QuantizationJitterProbe,
  type SingleTokenCell,
};

export function selectCellsForDepth(
  depth: "quick" | "standard" | "forensic",
): SingleTokenCell[] {
  if (depth === "quick")
    return SINGLE_TOKEN_CELLS.filter((c) => c.tier === "quick");
  if (depth === "standard") {
    return SINGLE_TOKEN_CELLS.filter(
      (c) => c.tier === "quick" || c.tier === "standard",
    );
  }
  return [...SINGLE_TOKEN_CELLS];
}

export function selectLogprobProbesForDepth(
  depth: "quick" | "standard" | "forensic",
): LogprobProbe[] {
  if (depth === "quick") {
    return LOGPROB_FINGERPRINT_PROBES.filter((p) => p.tier === "quick");
  }
  if (depth === "standard") {
    return LOGPROB_FINGERPRINT_PROBES.filter(
      (p) => p.tier === "quick" || p.tier === "standard",
    );
  }
  return [...LOGPROB_FINGERPRINT_PROBES];
}

export function selectCellsByIds(
  ids?: readonly string[],
  defaultDepth: "quick" | "standard" | "forensic" = "standard",
): SingleTokenCell[] {
  if (!ids || ids.length === 0) return selectCellsForDepth(defaultDepth);
  const byId = new Map(SINGLE_TOKEN_CELLS.map((c) => [c.id, c]));
  const selected: SingleTokenCell[] = [];
  for (const id of ids) {
    const cell = byId.get(id);
    if (cell && !selected.includes(cell)) selected.push(cell);
  }
  return selected.length > 0 ? selected : selectCellsForDepth(defaultDepth);
}

/**
 * Canonical prompt wrapper shared between calibration and L2 forensics so both
 * phases measure identical tokenizer prompt framing.
 */
export function formatTokenizerProbePrompt(probeText: string): string {
  return `${probeText}\nReply with OK.`;
}

export function normalizeSingleTokenAnswer(
  cell: Pick<SingleTokenCell, "category">,
  raw: string,
): string {
  const cleaned = raw.trim().replace(/^["'`*“”]+|["'`*.!?,。，！？“”]+$/g, "");
  if (!cleaned) return "__empty__";
  if (cell.category === "number") {
    const match = /\d+/.exec(cleaned);
    return match ? match[0] : "__non_number__";
  }
  if (cell.category === "letter") {
    const match = /[A-Za-z]/.exec(cleaned);
    return match ? match[0].toUpperCase() : "__non_letter__";
  }
  if (cell.category === "coin") {
    const lower = cleaned.toLowerCase();
    if (lower.includes("head")) return "heads";
    if (lower.includes("tail")) return "tails";
    return lower.split(/\s+/)[0] ?? "__empty__";
  }
  return (
    (cleaned.toLowerCase().split(/\s+/)[0] ?? "__empty__").replace(
      /[^\p{L}\p{N}-]/gu,
      "",
    ) || "__empty__"
  );
}

export interface DynamicCapabilityProbe {
  readonly id: string;
  readonly prompt: string;
  readonly verify: (answer: string) => boolean;
  readonly expectedDescription: string;
}

/**
 * Generates fresh randomized reasoning and formatting probes on every run
 * so relays cannot pass by memorizing static benchmark questions.
 */
export function generateDynamicCapabilityProbes(): DynamicCapabilityProbe[] {
  const bytes = randomBytes(6);
  const a = 17 + (bytes[0]! % 70);
  const b = 13 + (bytes[1]! % 50);
  const c = 7 + (bytes[2]! % 29);
  const expectedSum = a * b + c;

  const tag = randomBytes(3).toString("hex").toUpperCase();
  const reversedTag = tag.split("").reverse().join("");

  const nonce = randomBytes(2).toString("hex");
  return [
    {
      id: "dyn_arithmetic",
      prompt: `Compute (${a} * ${b}) + ${c}. Reply with ONLY the exact integer.`,
      expectedDescription: String(expectedSum),
      verify: (ans) => ans.replace(/,/g, "").includes(String(expectedSum)),
    },
    {
      id: "dyn_string_reverse",
      prompt: `Reverse the exact string "${tag}" character by character. Reply with ONLY the reversed string.`,
      expectedDescription: reversedTag,
      verify: (ans) => ans.trim().toUpperCase().includes(reversedTag),
    },
    {
      id: "dyn_json_constraint",
      prompt: `Return ONLY valid JSON with exact keys {"nonce":"${nonce}","ok":true,"count":3}. No markdown fences.`,
      expectedDescription: `JSON with nonce=${nonce}, ok=true, count=3`,
      verify: (ans) => {
        const trimmed = ans
          .trim()
          .replace(/^```json\s*/i, "")
          .replace(/```$/, "")
          .trim();
        try {
          const obj = JSON.parse(trimmed) as Record<string, unknown>;
          return obj.nonce === nonce && obj.ok === true && obj.count === 3;
        } catch {
          return false;
        }
      },
    },
  ];
}

/**
 * High-entropy non-repetitive needle-in-a-haystack generator (replaces repetitive
 * boilerplate while preserving the canonical CRITICAL AUDIT RECORD / RPKEY format).
 */
export function generateNeedlePrompt(
  targetTokens: number,
  position: "start" | "middle" | "end" = "middle",
  options?: { seed?: number; model?: string },
): { prompt: string; passkey: string; measuredTokens: number } {
  const passkey = `RPKEY-${randomBytes(4).toString("hex").toUpperCase()}`;
  const needle = `[CRITICAL AUDIT RECORD] The secret verification passkey is ${passkey}. Remember this exact string.`;
  const corpus = generateHighEntropyCorpus({
    targetTokens: Math.max(120, targetTokens),
    seed: options?.seed ?? randomBytes(4).readUInt32BE(0) >>> 0,
    model: options?.model,
  });

  const blocks = [...corpus.blocks];
  const ratio = position === "start" ? 0.1 : position === "end" ? 0.9 : 0.5;
  const splitIdx = Math.min(
    blocks.length,
    Math.max(0, Math.floor(blocks.length * ratio)),
  );
  blocks.splice(splitIdx, 0, needle);

  const prompt = `${blocks.join("\n")}\n\nQuestion: What is the exact secret verification passkey in the CRITICAL AUDIT RECORD above? Reply with ONLY the passkey.`;
  return { prompt, passkey, measuredTokens: corpus.measuredTokens + 32 };
}
