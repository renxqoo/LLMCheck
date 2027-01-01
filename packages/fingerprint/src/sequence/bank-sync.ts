import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import {
  LMFPD_CACHE_FILENAME,
  TOKENIZER_BANK_FILENAME,
  resolveDetectorBankDir,
  writeSharedV2CacheAtomic,
} from "./bank-store.ts";
import { SEQUENCE_DETECTOR_NOTICE } from "./notice.ts";
import {
  decodeSharedDetectorV2,
  supportsSharedDetectorV2,
  type SharedV2BundleManifest,
} from "./shared-v2.ts";

export const DEFAULT_LMFPD_DATA_URLS: readonly string[] = [
  "https://cdn.jsdelivr.net/npm/lmfpd-data@latest/",
  "https://cdn.jsdmirror.com/npm/lmfpd-data@latest/",
  "https://lm.ikale.io/data/",
];

export const DEFAULT_TOKENIZER_BANK_URLS: readonly string[] = [
  "https://cdn.jsdelivr.net/gh/Ikaleio/dubias@main/data/tokenizer_bank.json",
  "https://cdn.jsdmirror.com/gh/Ikaleio/dubias@main/data/tokenizer_bank.json",
  "https://raw.githubusercontent.com/Ikaleio/dubias/main/data/tokenizer_bank.json",
];

const MAX_MANIFEST_BYTES = 2 * 1024 * 1024; // 2 MiB
const MAX_BANK_DOWNLOAD_BYTES = 50 * 1024 * 1024; // 50 MiB
const MAX_BANK_DECOMPRESSED_BYTES = 100 * 1024 * 1024; // 100 MiB
const MAX_SYNC_REDIRECTS = 5;

async function readResponseBytesCapped(
  resp: Response,
  maxBytes: number,
  label: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const contentLength = Number(resp.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error(
      `${label} exceeds maximum allowed size (${contentLength} > ${maxBytes} bytes)`,
    );
  }
  if (!resp.body) {
    const ab = new Uint8Array(await resp.arrayBuffer());
    if (ab.byteLength > maxBytes) {
      throw new Error(
        `${label} exceeds maximum allowed size (${ab.byteLength} > ${maxBytes} bytes)`,
      );
    }
    return ab;
  }
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(
          `${label} exceeds maximum allowed size (> ${maxBytes} bytes)`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function fetchUrlValidated(params: {
  url: string;
  fetcher: typeof fetch;
  validateUrl?: (url: string) => Promise<unknown>;
  maxBytes: number;
  label: string;
  signal?: AbortSignal;
}): Promise<{ bytes: Uint8Array<ArrayBuffer>; finalUrl: string }> {
  let currentUrl = params.url;
  for (let hop = 0; hop <= MAX_SYNC_REDIRECTS; hop++) {
    const parsed = new URL(currentUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(
        `Unsupported protocol "${parsed.protocol}" for ${params.label}`,
      );
    }
    if (params.validateUrl) {
      await params.validateUrl(currentUrl);
    }
    const resp = await params.fetcher(currentUrl, {
      method: "GET",
      signal: params.signal,
      redirect: "manual",
    });
    if (
      resp.status >= 300 &&
      resp.status < 400 &&
      resp.headers.get("location")
    ) {
      await resp.body?.cancel().catch(() => undefined);
      if (hop === MAX_SYNC_REDIRECTS) {
        throw new Error(`Too many redirects while fetching ${params.label}`);
      }
      currentUrl = new URL(
        resp.headers.get("location")!,
        currentUrl,
      ).toString();
      continue;
    }
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => undefined);
      throw new Error(`Failed to fetch ${params.label} (HTTP ${resp.status})`);
    }
    const bytes = await readResponseBytesCapped(
      resp,
      params.maxBytes,
      params.label,
    );
    return { bytes, finalUrl: currentUrl };
  }
  throw new Error(`Too many redirects while fetching ${params.label}`);
}

async function syncLmfpdBundle(params: {
  bundleUrl: string;
  bankDir: string;
  fetcher: typeof fetch;
  validateUrl?: (url: string) => Promise<unknown>;
  signal?: AbortSignal;
}): Promise<{
  version: string;
  sha256: string;
  modelCount: number;
  savedPath: string;
}> {
  const { bytes: bundleBytes, finalUrl: bundleFinalUrl } =
    await fetchUrlValidated({
      url: params.bundleUrl,
      fetcher: params.fetcher,
      validateUrl: params.validateUrl,
      maxBytes: MAX_MANIFEST_BYTES,
      label: "lmfpd-data bundle.json",
      signal: params.signal,
    });

  const bundle = JSON.parse(
    new TextDecoder().decode(bundleBytes),
  ) as SharedV2BundleManifest;

  const fileMeta = bundle?.files?.["shared_detector.bin"];
  if (
    bundle?.schema !== "lmfpd-data-v1" ||
    bundle?.detector_schema !== "shared-detector-v2" ||
    !fileMeta ||
    !Array.isArray(fileMeta.parts) ||
    fileMeta.parts.length === 0 ||
    !/^[a-f0-9]{64}$/i.test(fileMeta.sha256 ?? "")
  ) {
    throw new Error("Invalid lmfpd-data-v1 bundle.json schema");
  }

  const chunkBase = bundleFinalUrl.slice(
    0,
    bundleFinalUrl.lastIndexOf("/") + 1,
  );
  const parts: Uint8Array[] = [];
  let totalCompressed = 0;

  for (const partName of fileMeta.parts) {
    if (
      typeof partName !== "string" ||
      partName.includes("/") ||
      partName.includes("..")
    ) {
      throw new Error(`Unsafe chunk filename in bundle.json: ${partName}`);
    }
    const chunkUrl = new URL(`chunks/${partName}`, chunkBase).toString();
    const { bytes: partBytes } = await fetchUrlValidated({
      url: chunkUrl,
      fetcher: params.fetcher,
      validateUrl: params.validateUrl,
      maxBytes: MAX_BANK_DOWNLOAD_BYTES - totalCompressed,
      label: `lmfpd-data chunk ${partName}`,
      signal: params.signal,
    });
    totalCompressed += partBytes.byteLength;
    parts.push(partBytes);
  }

  const compressed = new Uint8Array(totalCompressed);
  let offset = 0;
  for (const p of parts) {
    compressed.set(p, offset);
    offset += p.byteLength;
  }

  const decompressed = new Uint8Array(zstdDecompressSync(compressed));
  if (decompressed.byteLength > MAX_BANK_DECOMPRESSED_BYTES) {
    throw new Error(
      `Decompressed shared_detector.bin exceeds limit (${decompressed.byteLength} > ${MAX_BANK_DECOMPRESSED_BYTES} bytes)`,
    );
  }

  const actualSha = createHash("sha256").update(decompressed).digest("hex");
  if (actualSha.toLowerCase() !== fileMeta.sha256.toLowerCase()) {
    throw new Error(
      `shared_detector.bin SHA-256 mismatch: expected ${fileMeta.sha256}, got ${actualSha}`,
    );
  }

  const artifact = decodeSharedDetectorV2(decompressed);
  if (!supportsSharedDetectorV2(bundle, artifact)) {
    throw new Error(
      "Downloaded shared_detector.bin does not match bundle.json model metadata",
    );
  }

  mkdirSync(params.bankDir, { recursive: true, mode: 0o700 });
  const savedPath = join(params.bankDir, LMFPD_CACHE_FILENAME);
  writeSharedV2CacheAtomic(savedPath, bundleBytes, decompressed);
  writeFileSync(
    join(params.bankDir, "NOTICE.txt"),
    SEQUENCE_DETECTOR_NOTICE,
    "utf8",
  );

  return {
    version: `shared-v2-${bundle.built_at.slice(0, 10)}`,
    sha256: actualSha,
    modelCount: bundle.models.length,
    savedPath,
  };
}

/**
 * Best-effort downloads the MIT 62-class empirical `tokenizer_bank.json` alongside detector sync.
 */
async function syncUpstreamTokenizerBankBestEffort(params: {
  bankDir: string;
  fetcher: typeof fetch;
  validateUrl?: (url: string) => Promise<unknown>;
  signal?: AbortSignal;
}): Promise<boolean> {
  for (const url of DEFAULT_TOKENIZER_BANK_URLS) {
    try {
      const { bytes } = await fetchUrlValidated({
        url,
        fetcher: params.fetcher,
        validateUrl: params.validateUrl,
        maxBytes: MAX_MANIFEST_BYTES,
        label: "tokenizer_bank.json",
        signal: params.signal,
      });
      const parsed = JSON.parse(new TextDecoder().decode(bytes)) as {
        schema?: string;
        classes?: unknown[];
        probes?: unknown[];
      };
      if (
        parsed?.schema === "tokenizer-bank-v1" &&
        Array.isArray(parsed.classes) &&
        parsed.classes.length >= 2 &&
        Array.isArray(parsed.probes) &&
        parsed.probes.length >= 10
      ) {
        writeFileSync(join(params.bankDir, TOKENIZER_BANK_FILENAME), bytes);
        return true;
      }
    } catch {
      // try next mirror
    }
  }
  return false;
}

/**
 * Downloads and SHA-256 verifies a Detector v3 reference bank:
 * - When `manifestUrl` is omitted: automatically syncs the latest real 90+ model MIT
 *   `lmfpd-data@latest` (`shared-detector-v2`) bank from jsDelivr / JSDMirror / lm.ikale.io
 *   (plus best-effort 62-class `tokenizer_bank.json`).
 * - When `manifestUrl` points to a `bundle.json` / `lmfpd-data` directory: syncs `shared-detector-v2`
 *   reusing the already-fetched manifest without re-downloading `bundle.json`.
 *
 * Every outbound URL (initial, manifest-referenced, chunk URLs, and redirect hops) is validated
 * against SSRF policy (`validateUrl`) and bounded by strict download/decompression size caps.
 */
export async function syncDetectorBank(params: {
  manifestUrl?: string;
  sourceUrls?: readonly string[];
  dataDir?: string;
  fetcher?: typeof fetch;
  validateUrl?: (url: string) => Promise<unknown>;
  signal?: AbortSignal;
}): Promise<{
  version: string;
  sha256: string;
  modelCount: number;
  savedPath: string;
  tokenizerBankSynced?: boolean;
}> {
  const options = {
    bankDir: resolveDetectorBankDir(params.dataDir),
    fetcher: params.fetcher ?? fetch,
    validateUrl: params.validateUrl,
    signal: params.signal,
  };
  if (params.manifestUrl) {
    const url = params.manifestUrl;
    const bundleUrl =
      url.endsWith("/") && !url.endsWith(".json/") ? `${url}bundle.json` : url;
    return syncLmfpdBundle({ ...options, bundleUrl });
  }

  const sources = params.sourceUrls?.length
    ? params.sourceUrls
    : DEFAULT_LMFPD_DATA_URLS;
  const errors: string[] = [];
  for (const src of sources) {
    if (params.signal?.aborted) break;
    try {
      const bundleUrl = src.endsWith("bundle.json")
        ? src
        : `${src.replace(/\/$/, "")}/bundle.json`;
      const result = await syncLmfpdBundle({ ...options, bundleUrl });
      const tokenizerBankSynced =
        await syncUpstreamTokenizerBankBestEffort(options);
      return { ...result, tokenizerBankSynced };
    } catch (err) {
      errors.push(
        `${src}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  throw new Error(
    `Failed to sync real lmfpd-data detector bank from all sources: ${errors.join(" | ")}`,
  );
}
