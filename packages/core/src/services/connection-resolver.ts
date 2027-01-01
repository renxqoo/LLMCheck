import {
  LLMCheckError,
  type AuthScheme,
  type ProtocolId,
  type TargetConnection,
} from "@llmcheck/spec";
import {
  collectHeaderSecrets,
  collectQuerySecrets,
  isSensitiveQueryKey,
} from "@llmcheck/wire-proxy";
import { aadForTargetKey, resolveApiKeyRef } from "../secrets.ts";
import type { RelayStore } from "../storage/interfaces.ts";

export interface ConnectionInputs extends Readonly<TargetConnection> {
  readonly headers?: Record<string, string>;
  readonly queryParams?: Record<string, string>;
}

export interface ResolvedConnection {
  readonly targetId: string | null;
  readonly targetUpdatedAt?: string;
  readonly targetName: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly headers: Record<string, string>;
  readonly queryParams: Record<string, string>;
  readonly authOverrides: Partial<Record<ProtocolId, AuthScheme>>;
}

export interface ConnectionResolverConfig {
  readonly store: Pick<RelayStore, "dataDir" | "getTargetByName">;
  readonly allowEnvRefs: boolean;
  readonly allowStoredEnvRefs: boolean;
  readonly envPrefixAllowlist?: readonly string[];
}

export interface ResolveConnectionOptions {
  readonly allowEnvRefs?: boolean;
  /**
   * When true (default), an ad-hoc `baseUrl` without an explicit `apiKey`
   * falls back to `process.env.LLMCHECK_API_KEY` (when `allowEnvRefs` is true)
   * or `"sk-anonymous-probe"`. When false (e.g. fingerprint calibration),
   * an explicit `apiKey` or saved `targetName` is required.
   */
  readonly allowAnonymousFallback?: boolean;
  readonly missingCredentialsMessage?: string;
}

export function normalizeBaseUrlForComparison(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
  } catch {
    return url.trim().replace(/\/+$/, "");
  }
}

export function collectUrlSecrets(rawUrl?: string): string[] {
  if (!rawUrl) return [];
  try {
    const parsed = new URL(rawUrl);
    const out: string[] = [];
    if (parsed.password) {
      out.push(parsed.password);
      try {
        const decoded = decodeURIComponent(parsed.password);
        if (decoded && decoded !== parsed.password) {
          out.push(decoded);
        }
      } catch {
        // ignore invalid percent-encoding
      }
    }
    for (const [key, value] of parsed.searchParams.entries()) {
      const trimmed = value.trim();
      if (trimmed.length >= 4 && isSensitiveQueryKey(key)) {
        out.push(trimmed);
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function collectConnectionSecrets(
  conn: Pick<ResolvedConnection, "apiKey" | "headers" | "queryParams"> & {
    readonly baseUrl?: string;
  },
): string[] {
  return Array.from(
    new Set(
      [
        conn.apiKey,
        ...collectHeaderSecrets(conn.headers),
        ...collectQuerySecrets(conn.queryParams),
        ...collectUrlSecrets(conn.baseUrl),
      ].filter((secret) => secret.length > 0),
    ),
  );
}

function mergeHeadersCaseInsensitive(
  base: Record<string, string>,
  override?: Record<string, string>,
): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    merged[k.toLowerCase()] = v;
  }
  if (override) {
    for (const [k, v] of Object.entries(override)) {
      merged[k.toLowerCase()] = v;
    }
  }
  return merged;
}

export function getSavedTarget(
  store: Pick<RelayStore, "getTargetByName">,
  name: string,
  expected?: TargetConnection["expectedTarget"],
) {
  const target = store.getTargetByName(name);
  if (
    expected &&
    (target?.id !== expected.id || target.updatedAt !== expected.updatedAt)
  ) {
    throw new LLMCheckError(
      "RUN_CONFLICT",
      "The selected channel changed. Refresh the configuration and review the new estimate.",
    );
  }
  if (!target) {
    throw new LLMCheckError("TARGET_NOT_FOUND", `Target "${name}" not found`);
  }
  return target;
}

export function resolveConnectionInputs(
  config: ConnectionResolverConfig,
  input: ConnectionInputs,
  opts: ResolveConnectionOptions = {},
): ResolvedConnection {
  const allowRemoteEnv = opts.allowEnvRefs ?? config.allowEnvRefs;
  const allowAnonymousFallback = opts.allowAnonymousFallback ?? true;
  const resolveKey = (
    ref: string,
    allowEnv: boolean,
    allowEnc: boolean,
    aad?: string,
  ) =>
    resolveApiKeyRef(ref, config.store.dataDir, {
      allowEnv,
      allowEnc,
      aad,
      envPrefixAllowlist: config.envPrefixAllowlist,
    });

  if (input.targetName) {
    const target = getSavedTarget(
      config.store,
      input.targetName,
      input.expectedTarget,
    );

    // Credential-origin binding (INV-04): never forward a saved target's stored
    // API key, custom headers, or query params to a different baseUrl.
    const overridesUrl =
      Boolean(input.baseUrl) &&
      normalizeBaseUrlForComparison(input.baseUrl!) !==
        normalizeBaseUrlForComparison(target.baseUrl);
    if (overridesUrl && !input.apiKey) {
      throw new LLMCheckError(
        "VALIDATION_ERROR",
        `Cannot override baseUrl for saved target "${target.name}" without providing an explicit apiKey`,
      );
    }

    const apiKey = input.apiKey
      ? resolveKey(input.apiKey, allowRemoteEnv, false)
      : resolveKey(
          target.apiKeyRef,
          config.allowStoredEnvRefs,
          true,
          aadForTargetKey(target.name),
        );

    return {
      targetId: target.id,
      targetUpdatedAt: target.updatedAt,
      targetName: target.name,
      baseUrl: input.baseUrl ?? target.baseUrl,
      apiKey,
      headers: overridesUrl
        ? mergeHeadersCaseInsensitive({}, input.headers)
        : mergeHeadersCaseInsensitive(target.headers, input.headers),
      queryParams: overridesUrl
        ? { ...(input.queryParams ?? {}) }
        : { ...(target.queryParams ?? {}), ...(input.queryParams ?? {}) },
      authOverrides: target.authOverrides ?? {},
    };
  }

  if (!input.baseUrl) {
    throw new LLMCheckError(
      "VALIDATION_ERROR",
      opts.missingCredentialsMessage ??
        "Either targetName or baseUrl must be provided",
    );
  }

  if (!allowAnonymousFallback && !input.apiKey) {
    throw new LLMCheckError(
      "VALIDATION_ERROR",
      opts.missingCredentialsMessage ??
        "Operation requires targetName or both baseUrl and apiKey",
    );
  }

  // Never leak host LLMCHECK_API_KEY to an untrusted ad-hoc URL when env refs are disabled
  const rawKey =
    input.apiKey ??
    (allowRemoteEnv ? process.env.LLMCHECK_API_KEY : undefined) ??
    "sk-anonymous-probe";
  const apiKey = resolveKey(rawKey, allowRemoteEnv, false);

  return {
    targetId: null,
    targetName: new URL(input.baseUrl).host,
    baseUrl: input.baseUrl,
    apiKey,
    headers: input.headers ?? {},
    queryParams: input.queryParams ?? {},
    authOverrides: {},
  };
}

export function resolveTargetConnection(
  config: ConnectionResolverConfig,
  input: ConnectionInputs,
  allowRemoteEnv?: boolean,
): ResolvedConnection {
  return resolveConnectionInputs(config, input, {
    allowEnvRefs: allowRemoteEnv,
  });
}

export class ConnectionResolver {
  constructor(private readonly config: ConnectionResolverConfig) {}

  resolve(
    input: ConnectionInputs,
    opts?: ResolveConnectionOptions,
  ): ResolvedConnection {
    return resolveConnectionInputs(this.config, input, opts);
  }

  /**
   * Best-effort secret collection for a saved target so error paths (such as
   * monitor tick failures) can redact non-standard/opaque credentials even when
   * key resolution or upstream calls throw.
   */
  tryCollectTargetSecrets(targetName: string): string[] {
    try {
      const target = this.config.store.getTargetByName(targetName);
      if (!target) return [];

      const secrets: string[] = [
        ...collectHeaderSecrets(target.headers),
        ...collectQuerySecrets(target.queryParams),
        ...collectUrlSecrets(target.baseUrl),
      ];
      try {
        const apiKey = resolveApiKeyRef(
          target.apiKeyRef,
          this.config.store.dataDir,
          {
            allowEnv: this.config.allowStoredEnvRefs,
            allowEnc: true,
            aad: aadForTargetKey(target.name),
            envPrefixAllowlist: this.config.envPrefixAllowlist,
          },
        );
        if (apiKey) secrets.push(apiKey);
      } catch {
        // Ignore unset env:* or decryption failures during best-effort scrubbing
      }
      return Array.from(new Set(secrets));
    } catch {
      return [];
    }
  }
}
