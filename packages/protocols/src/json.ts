export function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const val: unknown = JSON.parse(raw);
    if (val !== null && typeof val === "object" && !Array.isArray(val)) {
      return val as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

export function parseToolArguments(raw: string): {
  parsed?: Record<string, unknown>;
  jsonValid: boolean;
} {
  const obj = parseJsonObject(raw);
  if (obj !== null) {
    return { parsed: obj, jsonValid: true };
  }
  return { jsonValid: false };
}

/**
 * Deterministically flips a single character in a cryptographic reasoning signature
 * so tampered-replay counter-proofs never produce an identical signature.
 */
export function mutateSignature(sig: string): string {
  if (sig.length < 4) return `${sig}X`;
  const mid = Math.floor(sig.length / 2);
  const replacement = sig[mid] === "A" ? "B" : "A";
  return `${sig.slice(0, mid)}${replacement}${sig.slice(mid + 1)}`;
}
