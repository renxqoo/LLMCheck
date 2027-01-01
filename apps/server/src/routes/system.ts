import { Hono } from "hono";
import type { RelayAuditEngine } from "@llmcheck/core";
import { TokenizerSyncInputSchema } from "@llmcheck/spec";
import { parseJsonObject } from "../middleware/json-body.ts";
import { version as SERVER_VERSION } from "../../package.json";

export interface SystemRoutesDeps {
  readonly engine: RelayAuditEngine;
  readonly allowRemoteEnvRefs: boolean;
  readonly authRequired: boolean;
}

export function createSystemRoutes(deps: SystemRoutesDeps): Hono {
  const { engine, allowRemoteEnvRefs, authRequired } = deps;
  const routes = new Hono();

  routes.get("/health", async (c) => {
    const runtime = engine.getRuntimeInfo();
    const drivers = await engine.listDrivers();
    return c.json({
      status: "ok",
      version: SERVER_VERSION,
      bunVersion: runtime.bunVersion,
      authRequired,
      customSandboxEnabled: runtime.customSandboxEnabled,
      maxConcurrentRuns: runtime.maxConcurrentRuns,
      targets: runtime.targetCount,
      monitors: engine.listMonitors().length,
      testSets: runtime.testSetCount,
      fingerprintProfiles: runtime.fingerprintProfileCount,
      availableDrivers: drivers.filter((d) => d.available).map((d) => d.id),
    });
  });

  routes.get("/drivers", async (c) => {
    return c.json({ drivers: await engine.listDrivers() });
  });

  routes.get("/catalog", (c) => {
    return c.json({
      catalog: engine.getTestCatalog(),
      rubrics: engine.listRubrics(),
    });
  });

  routes.get("/rubrics", (c) => {
    return c.json({ rubrics: engine.listRubrics() });
  });

  routes.post("/models/discover", async (c) => {
    const models = await engine.discoverModels(
      await parseJsonObject(c),
      allowRemoteEnvRefs,
      c.req.raw.signal,
    );
    return c.json({ models });
  });

  routes.get("/tokenizers", (c) => {
    return c.json(engine.listTokenizers());
  });

  routes.post("/tokenizers/sync", async (c) => {
    const body = TokenizerSyncInputSchema.parse(await parseJsonObject(c));
    const result = await engine.syncTokenizers({
      slugs: body.slugs,
      mirrorBaseUrl: body.mirrorBaseUrl,
      signal: c.req.raw.signal,
    });
    return c.json(result, 200);
  });

  return routes;
}
