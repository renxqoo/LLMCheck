import { validateOutboundUrl } from "@llmcheck/wire-proxy";

export interface LinkedAbortController {
  readonly controller: AbortController;
  readonly signal: AbortSignal;
  readonly cleanup: () => void;
}

/**
 * Bridges an optional parent AbortSignal and optional timeout into a child
 * AbortController with deterministic listener & timer cleanup.
 */
export function createLinkedAbortController(
  parentSignal?: AbortSignal,
  timeoutMs?: number,
  timeoutMessage = "Request timeout",
): LinkedAbortController {
  const controller = new AbortController();
  const timeoutId = timeoutMs
    ? setTimeout(() => controller.abort(new Error(timeoutMessage)), timeoutMs)
    : undefined;

  const onParentAbort = () => controller.abort(parentSignal?.reason);
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }

  const cleanup = () => {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
    if (parentSignal) {
      parentSignal.removeEventListener("abort", onParentAbort);
    }
  };

  return { controller, signal: controller.signal, cleanup };
}

export function abortableSleep(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function readResponseBytesWithLimit(
  resp: Response,
  maxBytes: number,
): Promise<{ bytes?: Uint8Array<ArrayBuffer>; exceeded: boolean }> {
  const clHeader = resp.headers.get("content-length");
  if (clHeader) {
    const expected = Number(clHeader);
    if (Number.isFinite(expected) && expected > maxBytes) {
      try {
        await resp.body?.cancel();
      } catch {
        // ignore cancellation errors
      }
      return { exceeded: true };
    }
  }
  if (!resp.body) {
    const buf = new Uint8Array(await resp.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      return { exceeded: true };
    }
    return { bytes: buf, exceeded: false };
  }
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // ignore cancellation errors
        }
        return { exceeded: true };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes: out, exceeded: false };
}

export interface SafeDownloadOptions {
  readonly url: string;
  readonly baseOriginUrl?: string;
  readonly headers?: Record<string, string>;
  readonly maxBytes: number;
  readonly allowSingleRedirect?: boolean;
  readonly skipInitialSsrfCheck?: boolean;
  readonly blockPrivateNetwork?: boolean;
  readonly signal?: AbortSignal;
  readonly fetcher?: typeof fetch;
}

export interface SafeDownloadResult {
  readonly ok: boolean;
  readonly statusCode: number;
  readonly bytes?: Uint8Array<ArrayBuffer>;
  readonly exceeded?: boolean;
  readonly error?: string;
}

/**
 * Downloads a remote resource with SSRF validation, byte cap enforcement,
 * and optional single-hop redirect following that strips auth headers on
 * cross-origin hops (INV-04).
 */
export async function safeDownloadUrl(
  options: SafeDownloadOptions,
): Promise<SafeDownloadResult> {
  const fetcher = options.fetcher ?? fetch;
  const blockPrivateNetwork = options.blockPrivateNetwork ?? true;

  if (!options.skipInitialSsrfCheck) {
    await validateOutboundUrl(options.url, { blockPrivateNetwork });
  }

  const baseOrigin = options.baseOriginUrl
    ? new URL(options.baseOriginUrl).origin
    : new URL(options.url).origin;
  const sameInitialOrigin = new URL(options.url).origin === baseOrigin;
  const initialHeaders = sameInitialOrigin ? (options.headers ?? {}) : {};

  let resp = await fetcher(options.url, {
    headers: initialHeaders,
    signal: options.signal,
    redirect: options.allowSingleRedirect ? "manual" : "error",
  });

  if (options.allowSingleRedirect && resp.status >= 300 && resp.status < 400) {
    const loc = resp.headers.get("location");
    await resp.body?.cancel().catch(() => undefined);
    if (!loc) {
      return {
        ok: false,
        statusCode: resp.status,
        error: `Redirect missing Location (${resp.status})`,
      };
    }
    const resolvedLoc = new URL(loc, options.url).toString();
    await validateOutboundUrl(resolvedLoc, { blockPrivateNetwork });
    const sameRedirectOrigin = new URL(resolvedLoc).origin === baseOrigin;
    resp = await fetcher(resolvedLoc, {
      headers: sameRedirectOrigin ? initialHeaders : {},
      signal: options.signal,
      redirect: "error",
    });
  }

  if (!resp.ok) {
    await resp.body?.cancel().catch(() => undefined);
    return {
      ok: false,
      statusCode: resp.status,
      error: `Download failed (${resp.status})`,
    };
  }

  const limited = await readResponseBytesWithLimit(resp, options.maxBytes);
  if (limited.exceeded || !limited.bytes) {
    return {
      ok: false,
      statusCode: resp.status,
      exceeded: true,
      error: `Downloaded payload exceeded ${options.maxBytes} byte safety cap`,
    };
  }

  return {
    ok: true,
    statusCode: resp.status,
    bytes: limited.bytes,
  };
}
