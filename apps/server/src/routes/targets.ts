import { Hono } from "hono";
import type { RelayAuditEngine } from "@llmcheck/core";
import { LLMCheckError, TargetCreateInputSchema } from "@llmcheck/spec";
import { parseJsonObject } from "../middleware/json-body.ts";

export interface TargetRoutesDeps {
  readonly engine: RelayAuditEngine;
  readonly allowRemoteEnvRefs: boolean;
}

export function createTargetRoutes(deps: TargetRoutesDeps): Hono {
  const { engine, allowRemoteEnvRefs } = deps;
  const routes = new Hono();

  routes.get("/", (c) => c.json({ targets: engine.listTargets() }));

  routes.post("/", async (c) => {
    const body = TargetCreateInputSchema.parse(await parseJsonObject(c));
    const target = engine.upsertTarget(body, {
      allowEnvRefs: allowRemoteEnvRefs,
    });
    return c.json({ target }, 201);
  });

  routes.delete("/:id", (c) => {
    const removed = engine.deleteTarget(c.req.param("id"));
    if (!removed) {
      throw new LLMCheckError("TARGET_NOT_FOUND", "Target not found");
    }
    return c.json({ removed: true });
  });

  return routes;
}
