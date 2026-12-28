import { randomBytes } from "node:crypto";
import {
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SequenceChallengeProtocol } from "@llmcheck/spec";
import type { EnrolledModelDataset, SequenceDetectorBank } from "./bank.ts";
import {
  decodeSharedDetectorV2,
  supportsSharedDetectorV2,
  type LoadedSharedDetectorV2,
  type SharedV2BundleManifest,
} from "./shared-v2.ts";

export const LMFPD_CACHE_FILENAME = "lmfpd-shared-v2.cache";
export const TOKENIZER_BANK_FILENAME = "tokenizer-bank-v1.json";

export interface CustomEnrollmentRecord {
  readonly modelId: string;
  readonly displayName: string;
  readonly family: string;
  readonly familyName: string;
  readonly protocol: SequenceChallengeProtocol;
  readonly challengeHash: string;
  readonly numbers: readonly number[];
  readonly enrolledAt: string;
}

let cachedSharedV2: {
  path: string;
  mtimeMs: number;
  size: number;
  loaded: LoadedSharedDetectorV2;
} | null = null;

export function clearActiveRuntimeCache(): void {
  cachedSharedV2 = null;
}

export function resolveDetectorBankDir(dataDir?: string): string {
  if (process.env.LLMCHECK_DETECTOR_DIR) {
    return process.env.LLMCHECK_DETECTOR_DIR;
  }
  const base = dataDir ?? join(homedir(), ".llmcheck");
  return join(base, "detector-banks");
}

export function sanitizeSlug(modelId: string): string {
  return (
    modelId
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 64) || "custom_model"
  );
}

export function isValidBankObject(obj: unknown): obj is SequenceDetectorBank {
  if (!obj || typeof obj !== "object") return false;
  const b = obj as Record<string, unknown>;
  return (
    b.schema === "llmcheck-seq-bank-v1" &&
    Array.isArray(b.models) &&
    b.models.length > 0 &&
    Array.isArray(b.ldaWeights) &&
    Array.isArray(b.references) &&
    typeof b.hellingerBank === "object" &&
    b.hellingerBank !== null &&
    typeof b.orderedBank === "object" &&
    b.orderedBank !== null
  );
}

export function loadCustomEnrollmentDatasets(
  bankDir: string,
): EnrolledModelDataset[] {
  const customDir = join(bankDir, "custom");
  if (!existsSync(customDir)) return [];

  const grouped = new Map<
    string,
    {
      modelId: string;
      displayName: string;
      family: string;
      familyName: string;
      sequences: number[][];
    }
  >();

  for (const file of readdirSync(customDir)) {
    if (!file.endsWith(".jsonl")) continue;
    const raw = readFileSync(join(customDir, file), "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const rec = JSON.parse(trimmed) as CustomEnrollmentRecord;
        if (
          typeof rec.modelId === "string" &&
          Array.isArray(rec.numbers) &&
          rec.numbers.length >= 80
        ) {
          const key = rec.modelId.toLowerCase();
          const cur = grouped.get(key) ?? {
            modelId: rec.modelId,
            displayName: rec.displayName || rec.modelId,
            family: rec.family || "custom",
            familyName: rec.familyName || rec.family || "Custom",
            sequences: [],
          };
          cur.sequences.push(rec.numbers.map(Number));
          grouped.set(key, cur);
        }
      } catch {
        // skip malformed line
      }
    }
  }

  return Array.from(grouped.values()).map((entry) => ({
    ...entry,
    source: "custom-enrolled" as const,
  }));
}

export function readSharedV2Cache(
  cachePath: string,
): LoadedSharedDetectorV2 | null {
  if (!existsSync(cachePath)) return null;
  try {
    const st = statSync(cachePath);
    if (
      cachedSharedV2 &&
      cachedSharedV2.path === cachePath &&
      cachedSharedV2.mtimeMs === st.mtimeMs &&
      cachedSharedV2.size === st.size
    ) {
      return cachedSharedV2.loaded;
    }
    const bytes = readFileSync(cachePath);
    if (bytes.byteLength < 12) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const bundleLen = view.getUint32(0, true);
    if (bundleLen === 0 || 4 + bundleLen >= bytes.byteLength) return null;
    const bundle = JSON.parse(
      new TextDecoder().decode(bytes.subarray(4, 4 + bundleLen)),
    ) as SharedV2BundleManifest;
    const detectorBytes = bytes.subarray(4 + bundleLen);
    const artifact = decodeSharedDetectorV2(detectorBytes);
    if (!supportsSharedDetectorV2(bundle, artifact)) return null;
    const sha256 =
      bundle.files?.["shared_detector.bin"]?.sha256 ?? artifact.base_sha256;
    const loaded: LoadedSharedDetectorV2 = {
      kind: "shared-detector-v2",
      bundle,
      artifact,
      sha256,
      version: `shared-v2-${bundle.built_at.slice(0, 10)}`,
    };
    cachedSharedV2 = {
      path: cachePath,
      mtimeMs: st.mtimeMs,
      size: st.size,
      loaded,
    };
    return loaded;
  } catch {
    return null;
  }
}

export function writeSharedV2CacheAtomic(
  cachePath: string,
  bundleBytes: Uint8Array,
  detectorBytes: Uint8Array,
): void {
  const headerLen = new Uint8Array(4);
  new DataView(headerLen.buffer).setUint32(0, bundleBytes.byteLength, true);
  const staging = `${cachePath}.tmp-${randomBytes(6).toString("hex")}`;
  const combined = new Uint8Array(
    4 + bundleBytes.byteLength + detectorBytes.byteLength,
  );
  combined.set(headerLen, 0);
  combined.set(bundleBytes, 4);
  combined.set(detectorBytes, 4 + bundleBytes.byteLength);
  writeFileSync(staging, combined);
  renameSync(staging, cachePath);
  cachedSharedV2 = null;
}

export function readLegacyBankFile(
  filePath: string,
): SequenceDetectorBank | null {
  if (!existsSync(filePath)) return null;
  try {
    const rawBytes = readFileSync(filePath);
    const decoded = filePath.endsWith(".gz")
      ? new TextDecoder().decode(Bun.gunzipSync(rawBytes))
      : rawBytes.toString("utf8");
    const parsed = JSON.parse(decoded) as unknown;
    return isValidBankObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function loadSyncedTokenizerBankPath(dataDir?: string): string | null {
  const p = join(resolveDetectorBankDir(dataDir), TOKENIZER_BANK_FILENAME);
  return existsSync(p) ? p : null;
}
