import { Hono } from "hono";
import type { ChannelCheckService } from "@llmcheck/core";
import { parseJsonObject } from "../middleware/json-body.ts";

export interface ChannelCheckRoutesDeps {
  readonly checks: ChannelCheckService;
}

export function createChannelCheckRoutes(deps: ChannelCheckRoutesDeps): Hono {
  const { checks } = deps;
  const routes = new Hono();

  routes.post("/plan", async (c) =>
    c.json(await checks.plan(await parseJsonObject(c))),
  );

  routes.post("/", async (c) =>
    c.json(await checks.start(await parseJsonObject(c)), 202),
  );

  routes.get("/", (c) => c.json({ checks: checks.list() }));

  routes.get("/:id", (c) => c.json(checks.report(c.req.param("id"))));

  routes.post("/:id/cancel", async (c) =>
    c.json(await checks.cancel(c.req.param("id"))),
  );

  return routes;
}
