import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readResponseBytesWithLimit } from "../http/transport.ts";
import { HfBpeTokenizer, type HfTokenizerJson } from "./hf-engine.ts";

interface RegisteredHfTokenizer {
  readonly pattern: RegExp;
  readonly tokenizer: HfBpeTokenizer;
}

const CUSTOM_HF_TOKENIZERS: RegisteredHfTokenizer[] = [];
const DISK_HF_CACHE = new Map<string, HfBpeTokenizer | null>();

export function registerHfTokenizer(
  modelPattern: string | RegExp,
  name: string,
  json: HfTokenizerJson,
  options?: { byteLevel?: boolean },
): HfBpeTokenizer {
  const pattern =
    typeof modelPattern === "string"
      ? new RegExp(modelPattern, "i")
      : modelPattern;
  const tokenizer = new HfBpeTokenizer(name, json, options);
  CUSTOM_HF_TOKENIZERS.unshift({ pattern, tokenizer });
  return tokenizer;
}

export function clearRegisteredHfTokenizers(): void {
  CUSTOM_HF_TOKENIZERS.length = 0;
  DISK_HF_CACHE.clear();
}

export interface TokenizerCatalogEntry {
  readonly slug: string;
  readonly displayName: string;
  readonly familyPattern: string;
  readonly modelType: "bpe" | "unigram";
  readonly hfRepo: string;
  readonly filename: string;
}

export const HF_TOKENIZER_CATALOG: readonly TokenizerCatalogEntry[] = [
  {
    slug: "deepseek",
    displayName: "DeepSeek-V3 / R1",
    familyPattern: "deepseek",
    modelType: "bpe",
    hfRepo: "deepseek-ai/DeepSeek-V3",
    filename: "tokenizer.json",
  },
  {
    slug: "qwen",
    displayName: "Qwen 2.5 / Qwen 3",
    familyPattern: "qwen",
    modelType: "bpe",
    hfRepo: "Qwen/Qwen2.5-72B-Instruct",
    filename: "tokenizer.json",
  },
  {
    slug: "llama3",
    displayName: "Llama 3 / Llama 4",
    familyPattern: "llama",
    modelType: "bpe",
    hfRepo: "unsloth/Meta-Llama-3.1-8B-Instruct",
    filename: "tokenizer.json",
  },
  {
    slug: "mistral",
    displayName: "Mistral / Tekken",
    familyPattern: "mistral|mixtral|codestral",
    modelType: "bpe",
    hfRepo: "mistralai/Mistral-Small-24B-Instruct-2501",
    filename: "tokenizer.json",
  },
  {
    slug: "gemma",
    displayName: "Gemma 2 / Gemma 3 (SentencePiece Unigram)",
    familyPattern: "gemma",
    modelType: "unigram",
    hfRepo: "unsloth/gemma-2-9b-it",
    filename: "tokenizer.json",
  },
  {
    slug: "glm",
    displayName: "GLM-4 / Zhipu",
    familyPattern: "glm",
    modelType: "bpe",
    hfRepo: "THUDM/glm-4-9b-chat",
    filename: "tokenizer.json",
  },
  {
    slug: "kimi",
    displayName: "Kimi K2",
    familyPattern: "kimi|moonshot",
    modelType: "bpe",
    hfRepo: "moonshotai/Kimi-K2-Instruct",
    filename: "tokenizer.json",
  },
];

// Precompiled family matchers so model lookups never recompile RegExp per call
const COMPILED_CATALOG_PATTERNS: ReadonlyArray<{
  readonly slug: string;
  readonly regex: RegExp;
}> = HF_TOKENIZER_CATALOG.map((entry) => ({
  slug: entry.slug,
  regex: new RegExp(entry.familyPattern, "i"),
}));

let defaultTokenizersDir: string | undefined;

/**
 * Configures the process-wide default tokenizers directory (e.g. from engine `dataDir`)
 * so `findHfTokenizerForModel` persists synced tokenizers across restarts even under custom `--data-dir`.
 * Explicit `customDir` and `LLMCHECK_TOKENIZERS_DIR` still take precedence.
 */
export function setDefaultTokenizersDir(dir?: string): void {
  if (defaultTokenizersDir !== dir) {
    defaultTokenizersDir = dir;
    DISK_HF_CACHE.clear();
  }
}

export function resolveTokenizersDir(customDir?: string): string {
  return (
    customDir ??
    process.env.LLMCHECK_TOKENIZERS_DIR ??
    defaultTokenizersDir ??
    join(homedir(), ".llmcheck", "tokenizers")
  );
}

function resolveDiskSlug(model: string): string | undefined {
  const lower = model.toLowerCase();
  for (const entry of COMPILED_CATALOG_PATTERNS) {
    if (entry.regex.test(lower)) {
      return entry.slug;
    }
  }
  return undefined;
}

export function listLocalTokenizers(customDir?: string): Array<{
  slug: string;
  displayName: string;
  modelType: "bpe" | "unigram";
  installed: boolean;
  path: string;
}> {
  const dir = resolveTokenizersDir(customDir);
  return HF_TOKENIZER_CATALOG.map((entry) => {
    const filePath = join(dir, `${entry.slug}.tokenizer.json`);
    return {
      slug: entry.slug,
      displayName: entry.displayName,
      modelType: entry.modelType,
      installed: existsSync(filePath),
      path: filePath,
    };
  });
}

const MAX_TOKENIZER_BYTES = 32 * 1024 * 1024; // 32 MiB
const MAX_HF_REDIRECTS = 5;

async function fetchTokenizerBytesSafe(params: {
  url: string;
  fetcher: typeof fetch;
  validateUrl?: (url: string) => Promise<unknown>;
  signal?: AbortSignal;
}): Promise<Uint8Array<ArrayBuffer>> {
  let currentUrl = params.url;
  for (let hop = 0; hop <= MAX_HF_REDIRECTS; hop++) {
    const parsedUrl = new URL(currentUrl);
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new Error(`Unsupported protocol "${parsedUrl.protocol}"`);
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
      if (hop === MAX_HF_REDIRECTS) {
        throw new Error("Too many redirects while downloading tokenizer.json");
      }
      currentUrl = new URL(
        resp.headers.get("location")!,
        currentUrl,
      ).toString();
      continue;
    }
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => undefined);
      throw new Error(`HTTP ${resp.status}`);
    }
    const limited = await readResponseBytesWithLimit(resp, MAX_TOKENIZER_BYTES);
    if (limited.exceeded || !limited.bytes) {
      throw new Error(
        `Tokenizer exceeds size limit (> ${MAX_TOKENIZER_BYTES} bytes)`,
      );
    }
    return limited.bytes;
  }
  throw new Error("Too many redirects while downloading tokenizer.json");
}

/**
 * Downloads HuggingFace `tokenizer.json` files into the local tokenizers directory
 * with optional SHA-256 verification, per-hop SSRF validation, byte limits, and mirror support (`LLMCHECK_HF_MIRROR`).
 */
export async function syncHfTokenizers(params?: {
  slugs?: readonly string[];
  mirrorBaseUrl?: string;
  dir?: string;
  expectedSha256BySlug?: Record<string, string>;
  fetcher?: typeof fetch;
  validateUrl?: (url: string) => Promise<unknown>;
  signal?: AbortSignal;
}): Promise<{
  dir: string;
  synced: Array<{ slug: string; bytes: number; sha256: string; path: string }>;
  failed: Array<{ slug: string; error: string }>;
}> {
  const dir = resolveTokenizersDir(params?.dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const mirror = (
    params?.mirrorBaseUrl ??
    process.env.LLMCHECK_HF_MIRROR ??
    "https://huggingface.co"
  ).replace(/\/+$/, "");
  const fetcher = params?.fetcher ?? fetch;
  const targets = params?.slugs?.length
    ? HF_TOKENIZER_CATALOG.filter((e) => params.slugs!.includes(e.slug))
    : HF_TOKENIZER_CATALOG;

  const synced: Array<{
    slug: string;
    bytes: number;
    sha256: string;
    path: string;
  }> = [];
  const failed: Array<{ slug: string; error: string }> = [];

  for (const entry of targets) {
    if (params?.signal?.aborted) break;
    const url = `${mirror}/${entry.hfRepo}/resolve/main/${entry.filename}`;
    try {
      const bytes = await fetchTokenizerBytesSafe({
        url,
        fetcher,
        validateUrl: params?.validateUrl,
        signal: params?.signal,
      });
      const sha = createHash("sha256").update(bytes).digest("hex");
      const expected = params?.expectedSha256BySlug?.[entry.slug];
      if (expected && sha.toLowerCase() !== expected.toLowerCase()) {
        failed.push({
          slug: entry.slug,
          error: `SHA-256 mismatch (expected ${expected}, got ${sha})`,
        });
        continue;
      }
      const parsed = JSON.parse(
        new TextDecoder().decode(bytes),
      ) as HfTokenizerJson;
      if (!parsed?.model?.vocab) {
        failed.push({
          slug: entry.slug,
          error: "Invalid tokenizer.json schema",
        });
        continue;
      }
      const outPath = join(dir, `${entry.slug}.tokenizer.json`);
      writeFileSync(outPath, bytes);
      DISK_HF_CACHE.set(entry.slug, new HfBpeTokenizer(entry.slug, parsed));
      synced.push({
        slug: entry.slug,
        bytes: bytes.byteLength,
        sha256: sha,
        path: outPath,
      });
    } catch (err) {
      failed.push({
        slug: entry.slug,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { dir, synced, failed };
}

export function findHfTokenizerForModel(
  model: string,
): HfBpeTokenizer | undefined {
  for (const entry of CUSTOM_HF_TOKENIZERS) {
    if (entry.pattern.test(model)) return entry.tokenizer;
  }

  const slug = resolveDiskSlug(model);
  if (!slug) return undefined;
  if (DISK_HF_CACHE.has(slug)) {
    return DISK_HF_CACHE.get(slug) ?? undefined;
  }

  const dir = resolveTokenizersDir();
  const candidate = join(dir, `${slug}.tokenizer.json`);
  if (!existsSync(candidate)) {
    DISK_HF_CACHE.set(slug, null);
    return undefined;
  }

  try {
    const raw = JSON.parse(readFileSync(candidate, "utf8")) as HfTokenizerJson;
    if (
      raw?.model &&
      raw.model.vocab !== null &&
      typeof raw.model.vocab === "object"
    ) {
      const tok = new HfBpeTokenizer(slug, raw);
      DISK_HF_CACHE.set(slug, tok);
      return tok;
    }
  } catch {
    // Ignore malformed optional local tokenizer file and fall back cleanly
  }
  DISK_HF_CACHE.set(slug, null);
  return undefined;
}
