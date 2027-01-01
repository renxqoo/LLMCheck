import { randomUUID } from "node:crypto";
import { createProtocolOutputCapRewriter } from "@llmcheck/protocols";
import { LLMCheckError, type ProtocolId } from "@llmcheck/spec";
import {
  type ProxyRouteConfig,
  type WireAuditProxy,
  collectHeaderSecrets,
  collectQuerySecrets,
  redactSecretsInText,
  redactUnknownValue,
  validateOutboundUrl,
} from "@llmcheck/wire-proxy";
import {
  type ConnectionInputs,
  type ConnectionResolver,
  type ResolveConnectionOptions,
  type ResolvedConnection,
  collectConnectionSecrets,
  collectUrlSecrets,
} from "./connection-resolver.ts";

export interface ProxySessionManagerOptions {
  readonly proxy: WireAuditProxy;
  readonly connectionResolver: ConnectionResolver;
  readonly maxConcurrentRuns?: number;
  readonly blockPrivateNetwork: boolean;
}

export interface EphemeralRouteParams {
  readonly runIdPrefix: string;
  readonly caseId: string;
  readonly protocol: ProtocolId;
  readonly connection: ConnectionInputs;
  readonly resolveOptions?: ResolveConnectionOptions;
  readonly captureExchanges?: boolean;
  readonly reserveSlot?: boolean;
  readonly maxOutputTokens?: number;
  readonly signal?: AbortSignal;
}

export interface EphemeralRouteContext {
  readonly runId: string;
  readonly routeId: string;
  readonly proxyBaseUrl: string;
  readonly conn: ResolvedConnection;
  readonly knownSecrets: string[];
}

function collectRawInputSecrets(input: ConnectionInputs): string[] {
  return Array.from(
    new Set(
      [
        ...(input.apiKey && !input.apiKey.trim().startsWith("env:")
          ? [input.apiKey]
          : []),
        ...collectHeaderSecrets(input.headers),
        ...collectQuerySecrets(input.queryParams),
        ...collectUrlSecrets(input.baseUrl),
      ].filter((secret) => secret.length > 0),
    ),
  );
}

function redactThrownError(
  err: unknown,
  knownSecrets: readonly string[],
  seen = new WeakSet<object>(),
): unknown {
  if (typeof err === "string") {
    return redactSecretsInText(err, knownSecrets);
  }
  if (err && typeof err === "object") {
    if (seen.has(err)) return err;
    seen.add(err);
  }
  if (err instanceof LLMCheckError) {
    const redactedMessage = redactSecretsInText(err.message, knownSecrets);
    const redactedDetails = err.details
      ? redactUnknownValue(err.details, knownSecrets)
      : undefined;
    const redactedCause =
      err.cause !== undefined
        ? redactThrownError(err.cause, knownSecrets, seen)
        : undefined;
    const out = new LLMCheckError(err.code, redactedMessage, {
      statusCode: err.statusCode,
      details: redactedDetails,
      ...(redactedCause !== undefined ? { cause: redactedCause } : {}),
    });
    if (err.stack) {
      out.stack = redactSecretsInText(err.stack, knownSecrets);
    }
    return out;
  }
  if (err instanceof Error) {
    const redactedMessage = redactSecretsInText(err.message, knownSecrets);
    const redactedStack = err.stack
      ? redactSecretsInText(err.stack, knownSecrets)
      : undefined;
    const redactedCause =
      err.cause !== undefined
        ? redactThrownError(err.cause, knownSecrets, seen)
        : undefined;
    let changed =
      redactedMessage !== err.message ||
      redactedStack !== err.stack ||
      redactedCause !== err.cause;

    const extraEntries: Array<[string, unknown]> = [];
    for (const [k, v] of Object.entries(err)) {
      const redactedVal = redactUnknownValue(v, knownSecrets);
      if (redactedVal !== v) changed = true;
      extraEntries.push([k, redactedVal]);
    }
    if (!changed) {
      return err;
    }
    const out = new Error(
      redactedMessage,
      redactedCause !== undefined ? { cause: redactedCause } : undefined,
    );
    out.name = err.name;
    if (redactedStack !== undefined) {
      out.stack = redactedStack;
    }
    for (const [k, v] of extraEntries) {
      (out as unknown as Record<string, unknown>)[k] = v;
    }
    return out;
  }
  return redactUnknownValue(err, knownSecrets);
}

export class ProxySessionManager {
  private readonly proxy: WireAuditProxy;
  private readonly connectionResolver: ConnectionResolver;
  readonly maxConcurrentRuns?: number;
  readonly blockPrivateNetwork: boolean;

  private activeSlots = 0;
  private readonly slotWaiters = new Set<() => void>();
  private proxyStartPromise: Promise<void> | null = null;
  private disposed = false;

  constructor(options: ProxySessionManagerOptions) {
    this.proxy = options.proxy;
    this.connectionResolver = options.connectionResolver;
    this.maxConcurrentRuns = options.maxConcurrentRuns;
    this.blockPrivateNetwork = options.blockPrivateNetwork;
  }

  get activeSlotCount(): number {
    return this.activeSlots;
  }

  private get atCapacity(): boolean {
    return (
      this.maxConcurrentRuns !== undefined &&
      this.activeSlots >= this.maxConcurrentRuns
    );
  }

  /**
   * Synchronously reserves a concurrency slot BEFORE any `await` so concurrent
   * callers cannot race past `maxConcurrentRuns`.
   */
  tryReserveSlot(errorMessage?: string): void {
    if (this.disposed) {
      throw new LLMCheckError("CANCELLED", "Proxy session has been disposed");
    }
    if (this.atCapacity) {
      throw new LLMCheckError(
        "RATE_LIMITED",
        errorMessage ??
          `Maximum concurrent operations (${this.maxConcurrentRuns}) reached. Retry later.`,
      );
    }
    this.activeSlots += 1;
  }

  // Batch launches reserve synchronously in tryReserveSlot. Check again after
  // waking: a standalone operation may have taken the released slot first.
  async whenAvailable<T>(
    signal: AbortSignal,
    launch: () => T | Promise<T>,
  ): Promise<T> {
    while (!this.disposed && !signal.aborted && this.atCapacity) {
      await new Promise<void>((resolve) => {
        const wake = () => {
          this.slotWaiters.delete(wake);
          signal.removeEventListener("abort", wake);
          resolve();
        };
        this.slotWaiters.add(wake);
        signal.addEventListener("abort", wake, { once: true });
      });
    }
    try {
      if (signal.aborted || this.disposed)
        throw new LLMCheckError("CANCELLED", "Batch cancelled");
      return launch();
    } finally {
      // Cancellation, invalid input or an idempotency hit may skip reservation.
      this.wakeNext();
    }
  }

  private wakeNext() {
    if (!this.atCapacity) this.slotWaiters.values().next().value?.();
  }

  releaseSlot(): void {
    this.activeSlots = Math.max(0, this.activeSlots - 1);
    this.wakeNext();
  }

  async ensureProxyStarted(): Promise<void> {
    if (this.disposed) {
      throw new LLMCheckError("CANCELLED", "Proxy session has been disposed");
    }
    if (!this.proxyStartPromise) {
      const startPromise = this.proxy.start().then(() => undefined);
      this.proxyStartPromise = startPromise;
      startPromise.catch(() => {
        if (this.proxyStartPromise === startPromise) {
          this.proxyStartPromise = null;
        }
      });
    }
    await this.proxyStartPromise;
    if (this.disposed) {
      throw new LLMCheckError("CANCELLED", "Proxy session has been disposed");
    }
  }

  registerRoute(config: ProxyRouteConfig): {
    routeId: string;
    proxyBaseUrl: string;
  } {
    if (this.disposed) {
      throw new LLMCheckError("CANCELLED", "Proxy session has been disposed");
    }
    // Delegate protocol-specific output token capping to @llmcheck/protocols
    // so wire-proxy stays a pure transport layer.
    const rewriteRequestBody =
      config.rewriteRequestBody ??
      (config.maxOutputTokens !== undefined
        ? createProtocolOutputCapRewriter(config.maxOutputTokens)
        : undefined);

    return this.proxy.registerRoute({
      ...config,
      rewriteRequestBody,
    });
  }

  unregisterRoute(routeId: string): void {
    this.proxy.unregisterRoute(routeId);
  }

  clearRun(runId: string): void {
    this.proxy.clearRun(runId);
  }

  async stop(): Promise<void> {
    this.disposed = true;
    for (const wake of this.slotWaiters) wake();
    const pendingStart = this.proxyStartPromise;
    this.proxyStartPromise = null;
    if (pendingStart) {
      await pendingStart.catch(() => undefined);
    }
    await this.proxy.stop();
  }

  /**
   * Shared template for ephemeral proxy-backed operations (model discovery,
   * Detector v3 check/enroll, Fingerprint v2 calibration): reserves a slot,
   * resolves connection & SSRF policy, ensures proxy start, registers a
   * scoped route, and guarantees cleanup on every exit path.
   */
  async withEphemeralRoute<T>(
    params: EphemeralRouteParams,
    fn: (ctx: EphemeralRouteContext) => Promise<T>,
  ): Promise<T> {
    const reserveSlot = params.reserveSlot ?? true;
    if (reserveSlot) {
      this.tryReserveSlot();
    }

    let knownSecrets = collectRawInputSecrets(params.connection);
    let resolved = false;
    try {
      const conn = this.connectionResolver.resolve(
        params.connection,
        params.resolveOptions,
      );
      resolved = true;
      knownSecrets = Array.from(
        new Set([...knownSecrets, ...collectConnectionSecrets(conn)]),
      );
      await validateOutboundUrl(conn.baseUrl, {
        blockPrivateNetwork: this.blockPrivateNetwork,
      });
      await this.ensureProxyStarted();

      const runId = `${params.runIdPrefix}_${randomUUID().slice(0, 10)}`;
      const { routeId, proxyBaseUrl } = this.registerRoute({
        signal: params.signal,
        runId,
        caseId: params.caseId,
        protocol: params.protocol,
        upstreamBaseUrl: conn.baseUrl,
        knownSecrets,
        extraHeaders: conn.headers,
        extraQueryParams: conn.queryParams,
        blockPrivateNetwork: this.blockPrivateNetwork,
        captureExchanges: params.captureExchanges,
        maxOutputTokens: params.maxOutputTokens,
      });

      try {
        return await fn({
          runId,
          routeId,
          proxyBaseUrl,
          conn,
          knownSecrets,
        });
      } finally {
        this.unregisterRoute(routeId);
        this.clearRun(runId);
      }
    } catch (err) {
      if (!resolved && params.connection.targetName) {
        knownSecrets = Array.from(
          new Set([
            ...knownSecrets,
            ...this.connectionResolver.tryCollectTargetSecrets(
              params.connection.targetName,
            ),
          ]),
        );
      }
      throw redactThrownError(err, knownSecrets);
    } finally {
      if (reserveSlot) {
        this.releaseSlot();
      }
    }
  }
}
