import { parseJsonObject } from "@llmcheck/protocols";

/**
 * Runtime guard for plain non-null, non-array object records.
 */
export function isPlainRecord(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Strips markdown code fences (standalone or embedded in prose) and trims whitespace.
 */
export function stripMarkdownFence(raw: string): string {
  const trimmed = raw.trim();
  const fencedBlock = /```[a-zA-Z0-9_-]*[ \t]*\r?\n([\s\S]*?)```/.exec(trimmed);
  if (fencedBlock) {
    return fencedBlock[1]!.trim();
  }
  const inlineFence = /^```(?:[a-zA-Z0-9_-]+\s+)?([\s\S]*?)```$/.exec(trimmed);
  if (inlineFence && !inlineFence[1]!.includes("```")) {
    return inlineFence[1]!.trim();
  }
  return trimmed;
}

/**
 * Balanced-brace JSON object extractor that finds complete top-level `{ ... }`
 * candidates even when model output includes prose preamble, markdown fences,
 * and nested objects.
 */
export function extractLastJsonObject(
  raw: string,
): Record<string, unknown> | null {
  const trimmed = raw.trim();
  const direct = parseJsonObject(trimmed);
  if (direct) return direct;

  let lastFenced: Record<string, unknown> | null = null;
  const fenceRegex = /```(?:json)?[ \t]*\r?\n?([\s\S]*?)```/gi;
  for (const match of trimmed.matchAll(fenceRegex)) {
    const parsed = parseJsonObject(match[1]!.trim());
    if (parsed) lastFenced = parsed;
  }
  if (lastFenced) return lastFenced;

  let depth = 0;
  let inString = false;
  let escaped = false;
  let startIdx = -1;
  let lastValid: Record<string, unknown> | null = null;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) startIdx = i;
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0 && startIdx >= 0) {
        const candidate = parseJsonObject(trimmed.slice(startIdx, i + 1));
        if (candidate) lastValid = candidate;
        startIdx = -1;
      } else if (depth < 0) {
        depth = 0;
        startIdx = -1;
      }
    }
  }
  return lastValid;
}

/**
 * Extracts a JSON value (object or array) from raw or markdown-fenced model output.
 */
export function extractJsonFromText(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    // try stripping markdown fence
  }
  const stripped = stripMarkdownFence(trimmed);
  if (stripped !== trimmed) {
    try {
      return JSON.parse(stripped);
    } catch {
      // fall through
    }
  }
  return extractLastJsonObject(trimmed) ?? undefined;
}
