import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scryptSync,
} from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { LLMCheckError } from "@llmcheck/spec";
import { maskSecretValue } from "@llmcheck/wire-proxy";

const HEX_RE = /^[0-9a-f]+$/i;

function parseStrictHex(raw: string, expectedBytes?: number): Buffer {
  if (raw.length % 2 !== 0 || (raw.length > 0 && !HEX_RE.test(raw))) {
    throw new LLMCheckError(
      "VALIDATION_ERROR",
      "Corrupted hex encoding in encrypted secret material",
    );
  }
  const buf = Buffer.from(raw, "hex");
  if (expectedBytes !== undefined && buf.length !== expectedBytes) {
    throw new LLMCheckError(
      "VALIDATION_ERROR",
      `Invalid byte length in encrypted secret material (expected ${expectedBytes}, got ${buf.length})`,
    );
  }
  return buf;
}

export function getDefaultDataDir(): string {
  return process.env.LLMCHECK_DATA_DIR || join(homedir(), ".llmcheck");
}

export function aadForTargetKey(name: string): string {
  return `target:${name}:apiKey`;
}

export function aadForTargetHeaders(name: string): string {
  return `target:${name}:headers`;
}

export function aadForTargetQueryParams(name: string): string {
  return `target:${name}:queryParams`;
}

export function aadForMonitorWebhook(name: string): string {
  return `monitor:${name}:webhook`;
}

const DERIVED_KEY_CACHE = new Map<string, Buffer>();

function loadOrCreateMasterKey(dataDir: string): Buffer {
  const envKey = process.env.LLMCHECK_MASTER_KEY;
  if (envKey !== undefined && envKey.length > 0) {
    if (envKey.length < 8) {
      throw new LLMCheckError(
        "VALIDATION_ERROR",
        "LLMCHECK_MASTER_KEY is set but shorter than 8 characters; refusing to silently fall back to disk key",
      );
    }
    const cached = DERIVED_KEY_CACHE.get(envKey);
    if (cached) return cached;
    const derived = scryptSync(envKey, "llmcheck-v1-salt", 32);
    if (DERIVED_KEY_CACHE.size > 8) DERIVED_KEY_CACHE.clear();
    DERIVED_KEY_CACHE.set(envKey, derived);
    return derived;
  }
  const keyPath = join(dataDir, ".master.key");
  if (existsSync(keyPath)) {
    const raw = readFileSync(keyPath, "utf8").trim();
    const buf = parseStrictHex(raw);
    if (buf.length !== 32) {
      throw new LLMCheckError(
        "INTERNAL_ERROR",
        `Corrupted master key file at "${keyPath}" (expected 32 bytes hex). Refusing to overwrite to prevent losing encrypted target credentials.`,
      );
    }
    return buf;
  }
  mkdirSync(dirname(keyPath), { recursive: true, mode: 0o700 });
  const key = randomBytes(32);
  try {
    writeFileSync(keyPath, key.toString("hex"), {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
      const existing = parseStrictHex(readFileSync(keyPath, "utf8").trim(), 32);
      return existing;
    }
    throw err;
  }
  try {
    chmodSync(keyPath, 0o600);
  } catch {
    // ignore on platforms without POSIX chmod
  }
  return key;
}

export interface ProtectApiKeyOptions {
  readonly aad?: string;
}

export function protectApiKeyRef(
  rawRef: string,
  dataDir: string,
  options: ProtectApiKeyOptions = {},
): {
  storedRef: string;
  preview: string;
} {
  const trimmed = rawRef.trim();
  if (trimmed.startsWith("env:")) {
    return { storedRef: trimmed, preview: trimmed };
  }
  if (trimmed.startsWith("enc:")) {
    throw new LLMCheckError(
      "VALIDATION_ERROR",
      "Encrypted enc:* references cannot be supplied directly as caller input",
    );
  }
  const key = loadOrCreateMasterKey(dataDir);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  if (options.aad) {
    cipher.setAAD(Buffer.from(options.aad, "utf8"));
  }
  const encrypted = Buffer.concat([
    cipher.update(trimmed, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  const storedRef = `enc:${iv.toString("hex")}:${tag.toString("hex")}:${encrypted.toString("hex")}`;
  return { storedRef, preview: maskSecretValue(trimmed) };
}

export interface ResolveApiKeyOptions {
  readonly allowEnv?: boolean;
  readonly allowEnc?: boolean;
  readonly aad?: string;
  readonly envPrefixAllowlist?: readonly string[];
}

export function resolveApiKeyRef(
  storedRef: string,
  dataDir: string,
  options: ResolveApiKeyOptions = {},
): string {
  const trimmed = storedRef.trim();
  if (trimmed.startsWith("env:")) {
    if (options.allowEnv === false) {
      throw new LLMCheckError(
        "VALIDATION_ERROR",
        "Environment variable API key references (env:*) are disabled in this context",
      );
    }
    const varName = trimmed.slice(4).trim();
    if (!/^[A-Z0-9_]+$/i.test(varName)) {
      throw new LLMCheckError(
        "VALIDATION_ERROR",
        `Invalid environment variable name "${varName}"`,
      );
    }
    if (options.envPrefixAllowlist && options.envPrefixAllowlist.length > 0) {
      const allowed = options.envPrefixAllowlist.some((p) =>
        varName.startsWith(p),
      );
      if (!allowed) {
        throw new LLMCheckError(
          "VALIDATION_ERROR",
          `Environment variable "${varName}" is outside allowed prefixes (${options.envPrefixAllowlist.join(", ")})`,
        );
      }
    }
    const val = process.env[varName];
    if (!val) {
      throw new LLMCheckError(
        "VALIDATION_ERROR",
        `Environment variable "${varName}" is not set for target API key`,
      );
    }
    return val;
  }
  if (trimmed.startsWith("enc:")) {
    if (options.allowEnc === false) {
      throw new LLMCheckError(
        "VALIDATION_ERROR",
        "Encrypted enc:* references are not permitted on untrusted inputs",
      );
    }
    const parts = trimmed.split(":");
    if (parts.length !== 4) {
      throw new LLMCheckError(
        "VALIDATION_ERROR",
        "Corrupted encrypted API key reference",
      );
    }
    const iv = parseStrictHex(parts[1]!, 12);
    const tag = parseStrictHex(parts[2]!, 16);
    const data = parseStrictHex(parts[3]!);
    const key = loadOrCreateMasterKey(dataDir);
    const decipher = createDecipheriv("aes-256-gcm", key, iv, {
      authTagLength: 16,
    });
    if (options.aad) {
      decipher.setAAD(Buffer.from(options.aad, "utf8"));
    }
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString(
      "utf8",
    );
  }
  return trimmed;
}

export function encryptJsonAtRest(
  value: unknown,
  dataDir: string,
  aad: string,
): string {
  return protectApiKeyRef(JSON.stringify(value), dataDir, { aad }).storedRef;
}

export function decryptJsonAtRest<T>(
  stored: string,
  dataDir: string,
  aad: string,
  fallback: T,
): T {
  const trimmed = stored.trim();
  if (!trimmed) return fallback;
  if (trimmed.startsWith("enc:")) {
    const plain = resolveApiKeyRef(trimmed, dataDir, {
      allowEnv: false,
      allowEnc: true,
      aad,
    });
    return JSON.parse(plain) as T;
  }
  return JSON.parse(trimmed) as T;
}
