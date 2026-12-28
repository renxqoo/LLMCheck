const SENSITIVE_HEADER_KEYS = new Set([
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "x-goog-api-key",
  "api-key",
  "cookie",
  "set-cookie",
  "x-auth-token",
  "x-llmcheck-secret",
]);

const SENSITIVE_QUERY_KEYS = new Set([
  "key",
  "api_key",
  "apikey",
  "api-key",
  "token",
  "access_token",
  "auth",
  "sig",
  "signature",
  "secret",
  "password",
]);

interface SecretPatternDescriptor {
  readonly regex: RegExp;
  readonly hasPrefixGroup: boolean;
}

const SECRET_PATTERNS: readonly SecretPatternDescriptor[] = [
  {
    regex: /\b(sk-ant-[a-zA-Z0-9_-]{8,})(?![a-zA-Z0-9_-])/g,
    hasPrefixGroup: false,
  },
  {
    regex: /\b(sk-[a-zA-Z0-9_-]{8,})(?![a-zA-Z0-9_-])/g,
    hasPrefixGroup: false,
  },
  {
    regex: /\b(AIza[a-zA-Z0-9_-]{16,})(?![a-zA-Z0-9_-])/g,
    hasPrefixGroup: false,
  },
  { regex: /\b(Bearer\s+)([a-zA-Z0-9._-]{12,})/gi, hasPrefixGroup: true },
];

export function maskSecretValue(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) return "";
  if (trimmed.length <= 8) return "***";
  return `${trimmed.slice(0, 4)}***${trimmed.slice(-4)}`;
}

export function redactHeaderValue(
  name: string,
  value: string,
  knownSecrets: readonly string[] = [],
): string {
  const lower = name.toLowerCase();
  if (SENSITIVE_HEADER_KEYS.has(lower)) {
    const bearerMatch = /^(\S+)\s+(.+)$/.exec(value.trim());
    if (
      bearerMatch &&
      (lower === "authorization" || lower === "proxy-authorization")
    ) {
      const scheme = bearerMatch[1] ?? "Bearer";
      const token = bearerMatch[2] ?? "";
      return `${scheme} ${maskSecretValue(token)}`;
    }
    return maskSecretValue(value);
  }
  return redactSecretsInText(value, knownSecrets);
}

export function redactHeaders(
  headers: Headers | Record<string, string>,
  knownSecrets: readonly string[] = [],
): Record<string, string> {
  const out: Record<string, string> = {};
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      out[key.toLowerCase()] = redactHeaderValue(key, value, knownSecrets);
    });
  } else {
    for (const [key, value] of Object.entries(headers)) {
      out[key.toLowerCase()] = redactHeaderValue(key, value, knownSecrets);
    }
  }
  return out;
}

/**
 * Unified predicate for query parameter keys that carry credentials or signatures.
 */
export function isSensitiveQueryKey(key: string): boolean {
  const lower = key.toLowerCase();
  return (
    SENSITIVE_QUERY_KEYS.has(lower) ||
    lower.includes("secret") ||
    lower.includes("token") ||
    lower.includes("key") ||
    lower.includes("auth") ||
    lower.includes("password") ||
    lower === "sig" ||
    lower.endsWith("_sig")
  );
}

/**
 * Redacts query parameters while preserving original key casing.
 * Any sensitive query key (key, api_key, token, sig, secret, auth, password, etc.)
 * is masked unconditionally; non-sensitive keys (e.g. api-version) are scrubbed
 * against knownSecrets and token patterns.
 */
export function redactQueryParams(
  params: Record<string, string>,
  knownSecrets: readonly string[] = [],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(params)) {
    out[key] = isSensitiveQueryKey(key)
      ? maskSecretValue(value)
      : redactSecretsInText(value, knownSecrets);
  }
  return out;
}

/**
 * Extracts raw secret values from custom query parameters so upstream echoes
 * of sensitive query values are scrubbed from logs/artifacts.
 */
export function collectQuerySecrets(params?: Record<string, string>): string[] {
  if (!params) return [];
  const out: string[] = [];
  for (const [key, value] of Object.entries(params)) {
    const trimmed = value.trim();
    if (trimmed.length < 4) continue;
    if (isSensitiveQueryKey(key)) {
      out.push(trimmed);
    }
  }
  return out;
}

export function redactUrl(
  rawUrl: string,
  knownSecrets: readonly string[] = [],
): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username) parsed.username = "***";
    if (parsed.password) parsed.password = "***";
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (isSensitiveQueryKey(key)) {
        parsed.searchParams.set(key, "***");
      }
    }
    // Redact Telegram, Slack, Feishu, and generic webhook path tokens if present
    const redactedPath = parsed.pathname
      .replace(/(\/bot)([^/]+)/i, "$1***REDACTED***")
      .replace(/(\/services\/[^/]+\/[^/]+\/)([^/]+)/i, "$1***REDACTED***")
      .replace(/(\/open-apis\/bot\/v2\/hook\/)([^/]+)/i, "$1***REDACTED***")
      .replace(/(\/webhooks?\/[^/]+\/)([^/]+)/i, "$1***REDACTED***");
    parsed.pathname = redactedPath;
    return redactSecretsInText(parsed.toString(), knownSecrets);
  } catch {
    return redactSecretsInText(rawUrl, knownSecrets);
  }
}

export function redactSecretsInText(
  text: string,
  knownSecrets: readonly string[] = [],
): string {
  let result = text;

  // Sort known secrets longest-first so shorter prefix secrets never leave trailing fragments unredacted
  const orderedSecrets: string[] = [];
  const seen = new Set<string>();
  for (const raw of knownSecrets) {
    if (!raw || raw.length < 6) continue;
    for (const variant of [raw, encodeURIComponent(raw)]) {
      if (variant.length >= 6 && !seen.has(variant)) {
        seen.add(variant);
        orderedSecrets.push(variant);
      }
    }
  }
  orderedSecrets.sort((a, b) => b.length - a.length);

  for (const secret of orderedSecrets) {
    if (result.includes(secret)) {
      result = result.split(secret).join("***REDACTED***");
    }
  }

  for (const { regex, hasPrefixGroup } of SECRET_PATTERNS) {
    result = result.replace(regex, (full, g1: string, g2?: unknown) => {
      if (hasPrefixGroup && typeof g2 === "string") {
        return `${g1}${maskSecretValue(g2)}`;
      }
      return maskSecretValue(full);
    });
  }
  return result;
}

/**
 * Extracts raw secret values from custom request headers so upstream echoes
 * of sensitive custom headers can be scrubbed from captured logs/artifacts.
 */
export function collectHeaderSecrets(
  headers?: Record<string, string>,
): string[] {
  if (!headers) return [];
  const out: string[] = [];
  for (const [key, value] of Object.entries(headers)) {
    const trimmed = value.trim();
    if (trimmed.length < 6) continue;
    const lower = key.toLowerCase();
    if (
      SENSITIVE_HEADER_KEYS.has(lower) ||
      lower.includes("secret") ||
      lower.includes("token") ||
      lower.includes("key") ||
      lower.includes("auth")
    ) {
      out.push(trimmed);
      const bearerMatch = /^\S+\s+(.+)$/.exec(trimmed);
      if (bearerMatch?.[1] && bearerMatch[1].length >= 6) {
        out.push(bearerMatch[1]);
      }
    }
  }
  return out;
}

/**
 * Recursively scrubs all string leaves inside structured objects/arrays
 * (e.g. CaseResult, ErrorDiagnostic, CaseTrajectoryArtifact) before persistence.
 */
export function redactUnknownValue<T>(
  value: T,
  knownSecrets: readonly string[] = [],
): T {
  if (typeof value === "string") {
    return redactSecretsInText(value, knownSecrets) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) =>
      redactUnknownValue(item, knownSecrets),
    ) as unknown as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactUnknownValue(v, knownSecrets);
    }
    return out as T;
  }
  return value;
}
