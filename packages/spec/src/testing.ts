/**
 * Lightweight, zero-dependency, deterministic property-based testing harness
 * shared across @llmcheck/* workspace test suites.
 */

export interface Prng {
  /** Uniform float in [0, 1). */
  next(): number;
  /** Uniform integer in [min, max] inclusive. */
  int(min: number, max: number): number;
  /** Uniform float in [min, max). */
  float(min: number, max: number): number;
  /** Bernoulli boolean with probability p. */
  bool(p?: number): boolean;
  /** Pick a uniformly random element from a non-empty array. */
  pick<T>(items: readonly T[]): T;
  /** Return a Fisher-Yates shuffled copy of an array. */
  shuffle<T>(items: readonly T[]): T[];
  /** Random string from given alphabet with length in [minLen, maxLen]. */
  string(alphabet: string, minLen: number, maxLen: number): string;
  /** Random byte array with length in [minLen, maxLen]. */
  bytes(minLen: number, maxLen: number): Uint8Array;
  /** Randomly partition a byte buffer into 1..maxChunks non-empty chunks. */
  partitionBytes(input: Uint8Array, maxChunks?: number): Uint8Array[];
  /** Generate an arbitrary JSON value (null, bool, number, string, array, object). */
  jsonValue(maxDepth?: number): unknown;
}

export const ALPHA_LOWER = "abcdefghijklmnopqrstuvwxyz";
export const ALPHA_NUM =
  "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
export const SECRET_CHARS =
  "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-+=/.";

/**
 * Mulberry32 deterministic 32-bit PRNG.
 */
export function createRng(seed: number): Prng {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  const int = (min: number, max: number): number => {
    if (max <= min) return min;
    return min + Math.floor(next() * (max - min + 1));
  };

  const float = (min: number, max: number): number =>
    min + next() * (max - min);

  const bool = (p = 0.5): boolean => next() < p;

  const pick = <T>(items: readonly T[]): T => {
    if (items.length === 0) {
      throw new Error("rng.pick called on empty array");
    }
    return items[int(0, items.length - 1)]!;
  };

  const shuffle = <T>(items: readonly T[]): T[] => {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i--) {
      const j = int(0, i);
      const tmp = out[i]!;
      out[i] = out[j]!;
      out[j] = tmp;
    }
    return out;
  };

  const string = (alphabet: string, minLen: number, maxLen: number): string => {
    const len = int(minLen, maxLen);
    let out = "";
    for (let i = 0; i < len; i++) {
      out += alphabet[int(0, alphabet.length - 1)]!;
    }
    return out;
  };

  const bytes = (minLen: number, maxLen: number): Uint8Array => {
    const len = int(minLen, maxLen);
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) out[i] = int(0, 255);
    return out;
  };

  const partitionBytes = (input: Uint8Array, maxChunks = 24): Uint8Array[] => {
    if (input.byteLength <= 1) return [input];
    const chunks: Uint8Array[] = [];
    let offset = 0;
    const targetChunks = int(1, Math.min(maxChunks, input.byteLength));
    const avgSize = Math.max(1, Math.floor(input.byteLength / targetChunks));
    while (offset < input.byteLength) {
      const remaining = input.byteLength - offset;
      const step = bool(0.35)
        ? 1 // frequently force 1-byte splits across UTF-8 & CRLF boundaries
        : int(1, Math.min(remaining, Math.max(2, avgSize * 2)));
      chunks.push(input.subarray(offset, offset + step));
      offset += step;
    }
    return chunks;
  };

  const jsonValue = (maxDepth = 2): unknown => {
    const kind = maxDepth <= 0 ? int(0, 3) : int(0, 5);
    switch (kind) {
      case 0:
        return null;
      case 1:
        return bool();
      case 2:
        return bool(0.5)
          ? int(-1000, 1000)
          : Math.round(float(-100, 100) * 100) / 100;
      case 3:
        return pick([
          "",
          "ok",
          "null",
          "<script>alert(1)</script>",
          "中文🚀",
          string(ALPHA_NUM, 0, 12),
        ]);
      case 4: {
        const len = int(0, 4);
        return Array.from({ length: len }, () => jsonValue(maxDepth - 1));
      }
      default: {
        const len = int(0, 4);
        const obj: Record<string, unknown> = {};
        const keys = [
          "id",
          "type",
          "model",
          "choices",
          "delta",
          "content",
          "usage",
          "error",
          "output",
          "candidates",
          "parts",
          "arguments",
          "input",
          "args",
        ];
        for (let i = 0; i < len; i++) {
          obj[pick(keys)] = jsonValue(maxDepth - 1);
        }
        return obj;
      }
    }
  };

  return {
    next,
    int,
    float,
    bool,
    pick,
    shuffle,
    string,
    bytes,
    partitionBytes,
    jsonValue,
  };
}

export interface PropertyOptions {
  readonly seed?: number;
  readonly trials?: number;
  readonly name?: string;
}

export function forAll(
  opts: PropertyOptions,
  fn: (rng: Prng, trial: number) => void,
): void {
  const seed = opts.seed ?? 0x5eed1234;
  const trials = opts.trials ?? 200;
  const rng = createRng(seed);
  for (let i = 0; i < trials; i++) {
    try {
      fn(rng, i);
    } catch (err) {
      const label = opts.name ? `Property "${opts.name}"` : "Property";
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `${label} failed on trial ${i}/${trials} (seed=${seed}): ${detail}`,
        { cause: err },
      );
    }
  }
}

export async function forAllAsync(
  opts: PropertyOptions,
  fn: (rng: Prng, trial: number) => Promise<void>,
): Promise<void> {
  const seed = opts.seed ?? 0x5eed1234;
  const trials = opts.trials ?? 100;
  const rng = createRng(seed);
  for (let i = 0; i < trials; i++) {
    try {
      await fn(rng, i);
    } catch (err) {
      const label = opts.name ? `Property "${opts.name}"` : "Property";
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `${label} failed on trial ${i}/${trials} (seed=${seed}): ${detail}`,
        { cause: err },
      );
    }
  }
}
