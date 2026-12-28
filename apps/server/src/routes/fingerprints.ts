import { Hono } from "hono";
import type { RelayAuditEngine } from "@llmcheck/core";
import {
  BlindTestPacketRequestSchema,
  BlindTestSubmitSchema,
  CalibrateInputSchema,
  ProfileBundleSchema,
} from "@llmcheck/spec";
import { parseJsonObject } from "../middleware/json-body.ts";

export interface FingerprintRoutesDeps {
  readonly engine: RelayAuditEngine;
  readonly allowRemoteEnvRefs: boolean;
}

export function createFingerprintRoutes(deps: FingerprintRoutesDeps): Hono {
  const { engine, allowRemoteEnvRefs } = deps;
  const routes = new Hono();

  routes.get("/", (c) => {
    return c.json({ profiles: engine.listFingerprintProfiles() });
  });

  routes.get("/export", (c) => {
    const customOnly = c.req.query("customOnly") === "true";
    return c.json(engine.exportFingerprintProfiles({ customOnly }));
  });

  routes.post("/import", async (c) => {
    const body = ProfileBundleSchema.parse(await parseJsonObject(c));
    const result = engine.importFingerprintProfiles(body);
    return c.json(result, 201);
  });

  routes.post("/blind/packet", async (c) => {
    const { sessionId } = BlindTestPacketRequestSchema.parse(
      await parseJsonObject(c),
    );
    return c.json({ packet: engine.createBlindTestPacket(sessionId) });
  });

  routes.post("/blind/analyze", async (c) => {
    const body = BlindTestSubmitSchema.parse(await parseJsonObject(c));
    return c.json({ analysis: engine.analyzeBlindTest(body) });
  });

  routes.post("/calibrate", async (c) => {
    const body = CalibrateInputSchema.parse(await parseJsonObject(c));
    const profile = await engine.calibrateFingerprint(body, {
      allowEnvRefs: allowRemoteEnvRefs,
      signal: c.req.raw.signal,
    });
    return c.json({ profile }, 201);
  });

  return routes;
}
