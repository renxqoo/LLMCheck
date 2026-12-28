import { Hono } from "hono";
import type { RelayAuditEngine } from "@llmcheck/core";
import {
  MonitorCreateInputSchema,
  MonitorHeatmapRangeSchema,
  LLMCheckError,
} from "@llmcheck/spec";
import { parseJsonObject } from "../middleware/json-body.ts";

export interface MonitorRoutesDeps {
  readonly engine: RelayAuditEngine;
}

export function createMonitorRoutes(deps: MonitorRoutesDeps): Hono {
  const { engine } = deps;
  const routes = new Hono();

  routes.get("/", (c) => c.json({ monitors: engine.listMonitors() }));

  routes.post("/", async (c) => {
    const body = MonitorCreateInputSchema.parse(await parseJsonObject(c));
    const monitor = engine.createMonitor(body, {
      uniqueActiveTuple: c.req.query("unique") === "true",
    });
    return c.json({ monitor }, 201);
  });

  routes.delete("/:id", (c) => {
    const removed = engine.deleteMonitor(c.req.param("id"));
    if (!removed) {
      throw new LLMCheckError("TARGET_NOT_FOUND", "Monitor not found");
    }
    return c.json({ removed: true });
  });

  routes.post("/:id/tick", async (c) => {
    const tick = await engine.runMonitorTick(c.req.param("id"));
    return c.json({ tick });
  });

  routes.get("/:id/heatmap", (c) => {
    const rangeRaw = c.req.query("range") ?? "24h";
    const parsedRange = MonitorHeatmapRangeSchema.safeParse(rangeRaw);
    if (!parsedRange.success) {
      throw new LLMCheckError(
        "VALIDATION_ERROR",
        `Invalid heatmap range "${rangeRaw}". Expected one of: ${MonitorHeatmapRangeSchema.options.join(", ")}`,
      );
    }
    return c.json({
      heatmap: engine.getMonitorHeatmap(c.req.param("id"), parsedRange.data),
    });
  });

  routes.get("/:id/deliveries", (c) => {
    const id = c.req.param("id");
    const rawLimit = c.req.query("limit");
    const parsedLimit = rawLimit !== undefined ? Number(rawLimit) : 50;
    const limit = Number.isFinite(parsedLimit) ? parsedLimit : 50;
    return c.json({
      deliveries: engine.listAlertDeliveries(id, limit),
    });
  });

  return routes;
}
