import { createHttpMcpHandler } from "@renxqoo/toolkit/mcp";
import { Hono } from "hono";
import { createLLMCheckRuntime, type RelayAuditEngine } from "@llmcheck/core";
import { LLMCheckError } from "@llmcheck/spec";
import { createChannelChecks } from "./channel-checks.ts";
import { createErrorHandler } from "./middleware/error-handler.ts";
import { applySecurityMiddleware } from "./middleware/security.ts";
import { createBaselineRoutes } from "./routes/baselines.ts";
import { createChannelCheckRoutes } from "./routes/channel-checks.ts";
import { createDetectorRoutes } from "./routes/detector.ts";
import { createFingerprintRoutes } from "./routes/fingerprints.ts";
import { createMonitorRoutes } from "./routes/monitors.ts";
import { createRunRoutes } from "./routes/runs.ts";
import { createSystemRoutes } from "./routes/system.ts";
import { createTargetRoutes } from "./routes/targets.ts";
import { createTestSetRoutes } from "./routes/test-sets.ts";
import { MonitorScheduler } from "./scheduler.ts";
import { mountStaticSpa } from "./static-spa.ts";
import { version as SERVER_VERSION } from "../package.json";

export interface LLMCheckServerOptions {
  readonly engine: RelayAuditEngine;
  readonly apiToken?: string;
  readonly webDistDir?: string;
  readonly enableScheduler?: boolean;
  readonly allowRemoteEnvRefs?: boolean;
  readonly corsOrigins?: readonly string[];
}

export interface LLMCheckServerBundle {
  readonly app: Hono;
  readonly scheduler: MonitorScheduler;
  readonly close: () => Promise<void>;
}

export function createLLMCheckServer(
  options: LLMCheckServerOptions,
): LLMCheckServerBundle {
  const { engine } = options;
  const apiToken = options.apiToken?.trim() || undefined;
  const allowRemoteEnvRefs = options.allowRemoteEnvRefs ?? false;
  const checks = createChannelChecks(engine, allowRemoteEnvRefs);
  const scheduler = new MonitorScheduler(
    engine,
    options.enableScheduler !== false,
  );
  if (options.enableScheduler !== false) {
    scheduler.sync();
  }

  const runtime = createLLMCheckRuntime(engine, {
    allowEnvRefs: allowRemoteEnvRefs,
  });
  const mcp = createHttpMcpHandler({
    name: "llmcheck",
    version: SERVER_VERSION,
    runtime,
  });

  const app = new Hono();

  applySecurityMiddleware(app, {
    apiToken,
    corsOrigins: options.corsOrigins,
  });

  app.onError(
    createErrorHandler({
      knownSecrets: apiToken ? [apiToken] : undefined,
    }),
  );

  // Domain REST API routes
  app.route(
    "/api",
    createSystemRoutes({
      engine,
      allowRemoteEnvRefs,
      authRequired: Boolean(apiToken),
    }),
  );
  app.route("/api/targets", createTargetRoutes({ engine, allowRemoteEnvRefs }));
  app.route("/api/test-sets", createTestSetRoutes({ engine }));
  app.route("/api", createRunRoutes({ engine, allowRemoteEnvRefs }));
  app.route("/api/baselines", createBaselineRoutes({ engine }));
  app.route(
    "/api/fingerprints",
    createFingerprintRoutes({ engine, allowRemoteEnvRefs }),
  );
  app.route(
    "/api/detector",
    createDetectorRoutes({ engine, allowRemoteEnvRefs }),
  );
  app.route("/api/monitors", createMonitorRoutes({ engine }));
  app.route("/api/channel-checks", createChannelCheckRoutes({ checks }));

  // Explicit 404 JSON catch-all for unknown /api/* endpoints (never fall through to SPA HTML)
  app.all("/api/*", (c) => {
    throw new LLMCheckError(
      "NOT_FOUND",
      `Unknown API endpoint: ${c.req.method} ${c.req.path}`,
    );
  });

  // Authenticated Remote Streamable HTTP MCP endpoint powered by @renxqoo/toolkit
  app.all("/mcp", (c) => mcp.fetch(c.req.raw));
  app.all("/mcp/*", (c) => mcp.fetch(c.req.raw));

  // Web UI SPA static assets
  mountStaticSpa(app, options.webDistDir);

  return {
    app,
    scheduler,
    close: async () => {
      scheduler.stop();
      const results = await Promise.allSettled([checks.close(), mcp.close()]);
      const firstRejected = results.find(
        (r): r is PromiseRejectedResult => r.status === "rejected",
      );
      if (firstRejected) {
        throw firstRejected.reason;
      }
    },
  };
}
