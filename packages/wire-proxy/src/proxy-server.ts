import { randomUUID } from "node:crypto";
import type { ProtocolId, TraceMode, WireExchange } from "@llmcheck/spec";
import type { RequestBodyRewriter } from "./body-rewriter.ts";
import { buildRedactedCurl } from "./curl.ts";
import { forwardHttpRequest } from "./http-forwarder.ts";
import { redactSecretsInText } from "./redaction.ts";
import { validateOutboundUrl } from "./ssrf.ts";
import { joinRelayUrl } from "./url.ts";
import {
  type WsBridgeData,
  handleWsClose,
  handleWsMessage,
  handleWsOpen,
  upgradeWsRequest,
} from "./ws-bridge.ts";

export interface ProxyRouteConfig {
  /** Explicit output ceiling for all HTTP text requests, including helper calls. */
  readonly maxOutputTokens?: number;
  /** Optional pluggable hook to inspect, rewrite, or short-circuit HTTP request bodies. */
  readonly rewriteRequestBody?: RequestBodyRewriter;
  /** Maximum byte size buffered for non-SSE HTTP responses (defaults to 128 MiB). */
  readonly maxResponseBytes?: number;
  /** Optional SSE stall threshold in milliseconds aligned with active rubric `maxStallMs`. */
  readonly stallThresholdMs?: number;
  readonly signal?: AbortSignal;
  readonly runId: string;
  readonly caseId: string;
  readonly protocol?: ProtocolId;
  readonly traceMode?: TraceMode;
  readonly upstreamBaseUrl: string;
  readonly knownSecrets?: readonly string[];
  readonly extraHeaders?: Record<string, string>;
  readonly extraQueryParams?: Record<string, string>;
  /**
   * Optional headers injected/overwritten onto outgoing upstream requests in memory
   * so sandboxed subprocesses (e.g. Agent CLIs) never need real API keys on disk.
   */
  readonly overrideHeaders?: Record<string, string>;
  /**
   * Optional lowercase header names to strip before forwarding upstream
   * (e.g. remove dummy `authorization` when injecting `x-api-key`).
   */
  readonly stripHeaders?: readonly string[];
  readonly blockPrivateNetwork?: boolean;
  readonly captureExchanges?: boolean;
  readonly onExchange?: (exchange: WireExchange) => void;
}

interface ActiveRoute extends ProxyRouteConfig {
  readonly lifetime: AbortController;
  readonly routeId: string;
}

// Going over loopback for in-process probes consumes a second HTTP client
// slot. A full pool can then leave every proxy request waiting for itself.
// Use the exact same wire handler as external drivers and SDKs.
const localProxies = new Map<string, (req: Request) => Promise<Response>>();

function localTransport(server: Bun.Server<WsBridgeData>) {
  // A cold burst can fill the upstream TCP listen queue. Give it a turn
  // to accept connections without waiting for any probe to finish.
  let starts = 0;
  let ready = Promise.resolve();
  return async (req: Request) => {
    if (starts && starts % 32 === 0) ready = ready.then(() => Bun.sleep(1));
    starts++;
    await ready;
    req.signal.throwIfAborted();
    return server.fetch(req);
  };
}

export async function fetchProbe(
  url: string,
  init: RequestInit,
): Promise<Response> {
  const proxy = localProxies.get(new URL(url).origin);
  if (!proxy) return fetch(url, init);
  return proxy(new Request(url, init));
}

export class WireAuditProxy {
  private server: ReturnType<typeof Bun.serve<WsBridgeData>> | null = null;
  private readonly routes = new Map<string, ActiveRoute>();
  private readonly exchangesByRun = new Map<string, WireExchange[]>();

  async start(): Promise<{ port: number; origin: string }> {
    if (this.server) {
      return {
        port: this.server.port ?? 0,
        origin: `http://127.0.0.1:${this.server.port}`,
      };
    }

    this.server = Bun.serve<WsBridgeData>({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 120,
      fetch: async (req, server) => this.handleRequest(req, server),
      websocket: {
        open: (ws) => handleWsOpen(ws),
        message: (ws, msg) => handleWsMessage(ws, msg),
        close: (ws, code, reason) => handleWsClose(ws, code, reason),
      },
    });

    localProxies.set(this.getOrigin(), localTransport(this.server));
    const port = this.server.port ?? 0;
    return { port, origin: `http://127.0.0.1:${port}` };
  }

  getOrigin(): string {
    if (!this.server) {
      throw new Error("WireAuditProxy has not been started");
    }
    return `http://127.0.0.1:${this.server.port}`;
  }

  registerRoute(config: ProxyRouteConfig): {
    routeId: string;
    proxyBaseUrl: string;
  } {
    if (!this.server) {
      throw new Error(
        "WireAuditProxy must be started before registering routes",
      );
    }
    const routeId = randomUUID().replace(/-/g, "").slice(0, 16);
    this.routes.set(routeId, {
      ...config,
      routeId,
      lifetime: new AbortController(),
    });
    return {
      routeId,
      proxyBaseUrl: `${this.getOrigin()}/r/${routeId}`,
    };
  }

  unregisterRoute(routeId: string): void {
    const route = this.routes.get(routeId);
    if (!route) return;
    this.routes.delete(routeId);
    route.lifetime.abort();
  }

  getExchanges(runId: string, caseId?: string): WireExchange[] {
    const all = this.exchangesByRun.get(runId) ?? [];
    return caseId ? all.filter((e) => e.caseId === caseId) : [...all];
  }

  clearRun(runId: string): void {
    this.exchangesByRun.delete(runId);
  }

  async stop(): Promise<void> {
    for (const id of Array.from(this.routes.keys())) {
      this.unregisterRoute(id);
    }
    if (this.server) {
      localProxies.delete(this.getOrigin());
      this.server.stop(true);
      this.server = null;
    }
  }

  private recordExchange(route: ActiveRoute, exchange: WireExchange): void {
    if (route.captureExchanges === false) return;
    const withCurl: WireExchange = exchange.reproCurl
      ? exchange
      : { ...exchange, reproCurl: buildRedactedCurl(exchange) };
    const list = this.exchangesByRun.get(route.runId) ?? [];
    list.push(withCurl);
    this.exchangesByRun.set(route.runId, list);
    try {
      route.onExchange?.(withCurl);
    } catch {
      // keep proxy forwarding resilient even if persistence listener throws
    }
  }

  private async handleRequest(
    req: Request,
    server: Bun.Server<WsBridgeData>,
  ): Promise<Response | undefined> {
    const parsedUrl = new URL(req.url);
    const match = /^\/r\/([^/]+)(\/.*)?$/.exec(parsedUrl.pathname);
    if (!match) {
      return Response.json(
        { error: "Unknown wire proxy route" },
        { status: 404 },
      );
    }

    const routeId = match[1] ?? "";
    const suffix = match[2] ?? "/";
    const route = this.routes.get(routeId);
    if (!route) {
      return Response.json(
        { error: "Expired or invalid wire proxy route" },
        { status: 410 },
      );
    }

    const targetUrl = joinRelayUrl(
      route.upstreamBaseUrl,
      suffix,
      parsedUrl.search,
      route.extraQueryParams,
    );
    const isWsUpgrade =
      req.headers.get("upgrade")?.toLowerCase() === "websocket";

    // Enforce SSRF protection on every proxied HTTP and WebSocket request
    if (route.blockPrivateNetwork) {
      try {
        await validateOutboundUrl(
          isWsUpgrade
            ? targetUrl.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:")
            : targetUrl,
          { blockPrivateNetwork: true, allowWs: isWsUpgrade },
        );
      } catch (err) {
        const safeMsg = redactSecretsInText(
          err instanceof Error ? err.message : String(err),
          route.knownSecrets ?? [],
        );
        return Response.json(
          { error: { message: safeMsg, type: "ssrf_blocked" } },
          { status: 403 },
        );
      }
    }

    const record = (exchange: WireExchange) =>
      this.recordExchange(route, exchange);

    if (isWsUpgrade) {
      return upgradeWsRequest({
        req,
        server,
        route,
        targetUrl,
        recordExchange: record,
      });
    }

    return forwardHttpRequest({
      req,
      route,
      targetUrl,
      recordExchange: record,
    });
  }
}
