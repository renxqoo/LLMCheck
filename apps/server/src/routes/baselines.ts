import { Hono } from "hono";
import type { RelayAuditEngine } from "@llmcheck/core";
import { BaselineCreateInputSchema, LLMCheckError } from "@llmcheck/spec";
import { parseJsonObject } from "../middleware/json-body.ts";

export interface BaselineRoutesDeps {
  readonly engine: RelayAuditEngine;
}

export function createBaselineRoutes(deps: BaselineRoutesDeps): Hono {
  const { engine } = deps;
  const routes = new Hono();

  routes.get("/", (c) => {
    return c.json({ baselines: engine.listBaselines() });
  });

  routes.post("/", async (c) => {
    const body = BaselineCreateInputSchema.parse(await parseJsonObject(c));
    const baseline = engine.setBaseline(body);
    return c.json({ baseline }, 201);
  });

  routes.delete("/:name", (c) => {
    const removed = engine.deleteBaseline(c.req.param("name"));
    if (!removed) {
      throw new LLMCheckError("TARGET_NOT_FOUND", "Baseline not found");
    }
    return c.json({ removed: true });
  });

  routes.get("/:name/diff", (c) => {
    const runId = c.req.query("runId");
    if (!runId) {
      throw new LLMCheckError(
        "VALIDATION_ERROR",
        "Query parameter 'runId' is required",
      );
    }
    return c.json({
      diff: engine.diffWithBaseline(c.req.param("name"), runId),
    });
  });

  return routes;
}
