/**
 * Single authoritative model identity, tier vocabulary, and tier-safe matching module.
 * Unifies the tier token vocabularies and slug normalization rules across:
 * - FingerprintProfileRegistry (`builtin-profiles.ts`)
 * - L2 echoed model verification (`layers/l2-tokenizer.ts`)
 * - Detector v3 v1 sequence bank lookup (`sequence/bank.ts`)
 * - Detector v3 shared-detector-v2 lookup (`sequence/shared-v2.ts`)
 */

const SNAPSHOT_SUFFIX_RE =
  /^(?:20\d{6}|20\d{2}-\d{2}-\d{2}|latest|preview|exp|beta|v\d+(?:\.\d+)*)(?:-[a-z0-9.]+)*$/i;

/**
 * Unified set of model-tier and variant qualifier tokens that must NEVER be crossed
 * during prefix matching (e.g., `gpt-5` must never match `gpt-5-mini`, `claude-opus-5.6`
 * must never match `claude-opus-5.6-fast`, `gpt-5.3` must never match `gpt-5.3-codex`).
 */
export const MODEL_TIER_TOKENS: ReadonlySet<string> = new Set([
  "mini",
  "nano",
  "lite",
  "flash",
  "flashx",
  "haiku",
  "sonnet",
  "opus",
  "fable",
  "pro",
  "ultra",
  "max",
  "plus",
  "turbo",
  "small",
  "medium",
  "large",
  "micro",
  "sol",
  "luna",
  "terra",
  "astra",
  "neon",
  "carbon",
  "argon",
  "hydrogen",
  "helium",
  "fast",
  "codex",
  "reasoner",
]);

/**
 * Returns true if any delimiter-separated segment in `remainder` is a model tier token.
 */
export function isTierCrossingRemainder(remainder: string): boolean {
  const segments = remainder.split(/[-.:]/).filter(Boolean);
  return segments.some((seg) => MODEL_TIER_TOKENS.has(seg.toLowerCase()));
}

/**
 * Normalizes a model identifier into a canonical slug across provider conventions:
 * - strips provider namespace prefix (`anthropic/claude-opus-5-6` -> `claude-opus-5.6`)
 * - strips trailing mode/tag qualifiers (`:latest`, `:free`, `:beta`, `:thinking`)
 * - strips trailing snapshot dates (`-20261201`, `-2026-12-01`)
 * - normalizes numeric version separators (`5-6` -> `5.6`, `4-6-1` -> `4.6.1`)
 */
export function normalizeModelSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^[^/]+\//, "")
    .replace(/:(latest|free|beta|thinking)$/i, "")
    .replace(/-(?:20\d{6}|20\d{2}-\d{2}-\d{2})$/, "")
    .replace(/(\d)-(\d)/g, "$1.$2")
    .replace(/(\d)-(\d)/g, "$1.$2");
}

function normalizeForClaimComparison(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/^[^/]+\//, "")
    .replace(/(\d)\.(\d)/g, "$1-$2")
    .replace(/(\d)\.(\d)/g, "$1-$2");
}

function isSnapshotVariant(longer: string, shorter: string): boolean {
  if (!longer.startsWith(`${shorter}-`) && !longer.startsWith(`${shorter}:`)) {
    return false;
  }
  const suffix = longer.slice(shorter.length + 1);
  if (!SNAPSHOT_SUFFIX_RE.test(suffix)) return false;
  return !isTierCrossingRemainder(suffix);
}

/**
 * Checks whether an echoed model name matches the claimed model without
 * allowing silent tier downgrades (e.g. "gpt-5" vs "gpt-5-mini") or
 * cross-snapshot mismatches.
 */
export function matchesClaimedModelName(
  echoedModel: string,
  claimedModel: string,
): boolean {
  const normEcho = normalizeForClaimComparison(echoedModel);
  const normClaim = normalizeForClaimComparison(claimedModel);
  if (!normEcho || !normClaim) return false;
  if (normEcho === normClaim) return true;
  return (
    isSnapshotVariant(normEcho, normClaim) ||
    isSnapshotVariant(normClaim, normEcho)
  );
}

export interface TierSafePrefixOptions {
  /** Transform applied to both query and candidate names before comparison (default: trim + lowercase). */
  readonly normalize?: (value: string) => string;
  /** Minimum normalized candidate prefix length required for matching (default: 1). */
  readonly minPrefixLength?: number;
  /** Whether `.` is allowed as a delimiter boundary in addition to `-` and `:` (default: false). */
  readonly allowDotDelimiter?: boolean;
}

/**
 * Finds the candidate whose name/alias is the longest delimiter-bounded prefix of `query`
 * without crossing any model tier token in `MODEL_TIER_TOKENS`.
 * Registration-order invariant when candidate names have distinct lengths.
 */
export function matchTierSafePrefix<T>(
  query: string,
  candidates: readonly T[],
  getNames: (item: T) => readonly string[],
  options?: TierSafePrefixOptions,
): T | undefined {
  const normalize =
    options?.normalize ?? ((s: string) => s.trim().toLowerCase());
  const minPrefixLength = options?.minPrefixLength ?? 1;
  const allowDot = options?.allowDotDelimiter ?? false;
  const normQuery = normalize(query);
  if (!normQuery) return undefined;

  let bestItem: T | undefined;
  let bestLen = -1;

  for (const item of candidates) {
    for (const rawName of getNames(item)) {
      const name = normalize(rawName);
      if (name.length < minPrefixLength) continue;

      const isDelimitedPrefix =
        normQuery === name ||
        normQuery.startsWith(`${name}-`) ||
        normQuery.startsWith(`${name}:`) ||
        (allowDot && normQuery.startsWith(`${name}.`));
      if (!isDelimitedPrefix) continue;

      const remainder =
        normQuery.length > name.length ? normQuery.slice(name.length + 1) : "";
      if (remainder && isTierCrossingRemainder(remainder)) continue;

      if (name.length > bestLen) {
        bestLen = name.length;
        bestItem = item;
      }
    }
  }

  return bestItem;
}
