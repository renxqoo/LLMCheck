import { Hono } from "hono";
import type { RelayAuditEngine } from "@llmcheck/core";
import {
  DetectorCheckInputSchema,
  DetectorEnrollInputSchema,
  DetectorSyncInputSchema,
  LocalShellCommandInputSchema,
  SequenceAnalyzeInputSchema,
  SequenceChallengeRequestSchema,
} from "@llmcheck/spec";
import { parseJsonObject } from "../middleware/json-body.ts";

export interface DetectorRoutesDeps {
  readonly engine: RelayAuditEngine;
  readonly allowRemoteEnvRefs: boolean;
}

export function createDetectorRoutes(deps: DetectorRoutesDeps): Hono {
  const { engine, allowRemoteEnvRefs } = deps;
  const routes = new Hono();

  routes.get("/status", (c) => {
    return c.json({ status: engine.getDetectorBankStatus() });
  });

  routes.post("/challenge", async (c) => {
    const body = SequenceChallengeRequestSchema.parse(await parseJsonObject(c));
    const challenge = await engine.createSequenceChallenge(body);
    return c.json({ challenge });
  });

  routes.post("/analyze", async (c) => {
    const body = SequenceAnalyzeInputSchema.parse(await parseJsonObject(c));
    const analysis = engine.analyzeSequenceDetector(body);
    return c.json({ analysis });
  });

  routes.post("/shell-command", async (c) => {
    const body = LocalShellCommandInputSchema.parse(await parseJsonObject(c));
    const command = engine.generateLocalShellCommand(body);
    return c.json({ command });
  });

  routes.post("/check", async (c) => {
    const body = DetectorCheckInputSchema.parse(await parseJsonObject(c));
    const analysis = await engine.runDetectorCheck(body, {
      allowEnvRefs: allowRemoteEnvRefs,
      signal: c.req.raw.signal,
    });
    return c.json({ analysis });
  });

  routes.post("/enroll", async (c) => {
    const body = DetectorEnrollInputSchema.parse(await parseJsonObject(c));
    const result = await engine.enrollDetectorModel(body, {
      allowEnvRefs: allowRemoteEnvRefs,
      signal: c.req.raw.signal,
    });
    return c.json(result, 201);
  });

  routes.post("/sync", async (c) => {
    const body = DetectorSyncInputSchema.parse(await parseJsonObject(c));
    const result = await engine.syncDetectorBank(body, {
      signal: c.req.raw.signal,
    });
    return c.json(result, 200);
  });

  return routes;
}
