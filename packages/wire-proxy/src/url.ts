function splitUrlSearch(rawUrl: string): {
  baseNoSearch: string;
  baseParams: URLSearchParams;
} {
  const qIdx = rawUrl.indexOf("?");
  if (qIdx === -1) {
    return {
      baseNoSearch: rawUrl.replace(/\/+$/, ""),
      baseParams: new URLSearchParams(),
    };
  }
  return {
    baseNoSearch: rawUrl.slice(0, qIdx).replace(/\/+$/, ""),
    baseParams: new URLSearchParams(rawUrl.slice(qIdx + 1)),
  };
}

function combineSearch(
  baseParams: URLSearchParams,
  extraSearch: string,
  extraParams?: Record<string, string>,
): string {
  const merged = new URLSearchParams(baseParams);
  if (extraParams) {
    for (const [k, v] of Object.entries(extraParams)) {
      merged.set(k, v);
    }
  }
  if (extraSearch) {
    const incoming = new URLSearchParams(
      extraSearch.startsWith("?") ? extraSearch.slice(1) : extraSearch,
    );
    incoming.forEach((v, k) => merged.set(k, v));
  }
  const qs = merged.toString();
  return qs ? `?${qs}` : "";
}

/**
 * Merges extra query parameters onto a URL.
 * When `overrideExisting` is false (default), existing query params in `rawUrl` take precedence;
 * when true, `extraParams` overwrite matching keys.
 */
export function mergeQueryParams(
  rawUrl: string,
  extraParams?: Record<string, string>,
  overrideExisting = false,
): string {
  if (!extraParams || Object.keys(extraParams).length === 0) return rawUrl;
  const { baseNoSearch, baseParams } = splitUrlSearch(rawUrl);
  const merged = new URLSearchParams(baseParams);
  for (const [k, v] of Object.entries(extraParams)) {
    if (overrideExisting || !merged.has(k)) merged.set(k, v);
  }
  const qs = merged.toString();
  return qs ? `${baseNoSearch}?${qs}` : baseNoSearch;
}

/**
 * Canonical URL joiner shared across wire-proxy, protocol adapters, and extra probes.
 * - Prevents duplicate `/v1/v1/...` segments.
 * - Routes `/v1beta/...` and `/v1alpha/...` paths cleanly through `joinGeminiUrl` so
 *   Vertex AI, AI Studio `/v1beta`, and `/v1` OpenAI-style relay base URLs all resolve accurately.
 * - Strips trailing `/v1`, `/v1beta`, `/v1alpha` before `/ws/...` (Gemini Live WebSocket).
 * - Supports Azure OpenAI deployment base URLs (`/openai/deployments/<name>`) by stripping
 *   leading `/v1` from OpenAI-style paths while preserving `?api-version=...`.
 * - Merges query strings cleanly from `baseUrl`, `extraParams` (overrides base defaults), and `search` (highest precedence).
 */
export function joinRelayUrl(
  baseUrl: string,
  suffixPath: string,
  search = "",
  extraParams?: Record<string, string>,
): string {
  const normalizedSuffix = suffixPath.startsWith("/")
    ? suffixPath
    : `/${suffixPath}`;
  if (
    normalizedSuffix.startsWith("/v1beta/") ||
    normalizedSuffix.startsWith("/v1alpha/")
  ) {
    return joinGeminiUrl(baseUrl, normalizedSuffix, search, extraParams);
  }
  const { baseNoSearch, baseParams } = splitUrlSearch(baseUrl);
  const combinedSearch = combineSearch(baseParams, search, extraParams);
  if (normalizedSuffix === "/") {
    return `${baseNoSearch}${combinedSearch}`;
  }
  if (normalizedSuffix.startsWith("/ws/")) {
    const wsRoot = baseNoSearch.replace(/\/v1(?:beta|alpha)?$/i, "");
    return `${wsRoot}${normalizedSuffix}${combinedSearch}`;
  }
  const isAzureDeploymentBase = /\/openai\/deployments\/[^/]+$/i.test(
    baseNoSearch,
  );
  if (
    (baseNoSearch.endsWith("/v1") || isAzureDeploymentBase) &&
    normalizedSuffix.startsWith("/v1/")
  ) {
    return `${baseNoSearch}${normalizedSuffix.slice(3)}${combinedSearch}`;
  }
  return `${baseNoSearch}${normalizedSuffix}${combinedSearch}`;
}

/**
 * Joins a Gemini `/v1beta/...` (or `/v1alpha/...`) path cleanly onto a base URL:
 * - Strips a trailing `/v1` on OpenAI-style relay base URLs so it does not produce `/v1/v1beta/...`.
 * - Preserves Vertex AI Gemini publisher base URLs (`/publishers/google` or `/publishers/google/models`, case-insensitively)
 *   and explicit `/v1beta` or `/v1alpha` prefixes.
 * - Preserves and merges query parameters cleanly (`baseUrl` < `extraParams` < `search`).
 */
export function joinGeminiUrl(
  baseUrl: string,
  betaSuffixPath: string,
  search = "",
  extraParams?: Record<string, string>,
): string {
  const { baseNoSearch, baseParams } = splitUrlSearch(baseUrl);
  const combinedSearch = combineSearch(baseParams, search, extraParams);
  let clean = baseNoSearch;
  const isVertexPublisher = /\/publishers\/google(?:\/models)?$/i.test(clean);
  const isVertexModelsRoot = /\/publishers\/google\/models$/i.test(clean);
  if (!isVertexPublisher && clean.endsWith("/v1")) {
    clean = clean.slice(0, -3);
  }
  let normalizedSuffix = betaSuffixPath.startsWith("/")
    ? betaSuffixPath
    : `/${betaSuffixPath}`;
  const suffixVersion = normalizedSuffix.startsWith("/v1alpha/")
    ? "/v1alpha"
    : "/v1beta";
  if (normalizedSuffix.startsWith("/v1beta/")) {
    normalizedSuffix = normalizedSuffix.slice("/v1beta".length);
  } else if (normalizedSuffix.startsWith("/v1alpha/")) {
    normalizedSuffix = normalizedSuffix.slice("/v1alpha".length);
  }
  const prefix =
    isVertexPublisher || clean.endsWith("/v1beta") || clean.endsWith("/v1alpha")
      ? clean
      : `${clean}${suffixVersion}`;
  if (isVertexModelsRoot && normalizedSuffix.startsWith("/models/")) {
    normalizedSuffix = normalizedSuffix.slice("/models".length);
  }
  return `${prefix}${normalizedSuffix}${combinedSearch}`;
}
