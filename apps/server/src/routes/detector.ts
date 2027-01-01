import { Hono } from "hono";
import type { RelayAuditEngine } from "@llmcheck/core";
import {
  DetectorBatchSchema,
  forEachConcurrent,
  DetectorCheckInputSchema,
  DetectorEnrollInputSchema,
  DetectorSyncInputSchema,
  LocalShellCommandInputSchema,
  SequenceAnalyzeInputSchema,
  SequenceChallengeRequestSchema,
} from "@llmcheck/spec";
import { eventStream } from "./event-stream.ts";
import { handleServerError } from "../middleware/error-handler.ts";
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

  routes.post("/batch", async (c) => {
    const batch = DetectorBatchSchema.parse(await parseJsonObject(c));
    const models = new Map<string, string>();
    for (const item of batch.models) {
      if (typeof item === "string") models.set(item, "");
      else if (!models.has(item.modelId)) models.set(item.modelId, item.family);
    }
    return eventStream(c, async (stream, signal) => {
      const options = { allowEnvRefs: allowRemoteEnvRefs, signal };
      await forEachConcurrent(
        [...models.keys()],
        batch.concurrency,
        async (model) => {
          try {
            const value = await engine.whenAvailable(signal, async () => {
              void stream.writeSSE({
                event: "running",
                data: JSON.stringify({ model }),
              });
              return batch.kind === "check"
                ? {
                    analysis: await engine.runDetectorCheck(
                      DetectorCheckInputSchema.parse({
                        ...batch.settings,
                        claimedModel: model,
                      }),
                      options,
                    ),
                  }
                : await engine.enrollDetectorModel(
                    DetectorEnrollInputSchema.parse({
                      ...batch.settings,
                      modelId: model,
                      family: models.get(model),
                    }),
                    options,
                  );
            });
            if (!signal.aborted)
              await stream.writeSSE({
                event: "result",
                data: JSON.stringify({ model, value }),
              });
          } catch (err) {
            if (signal.aborted) return;
            const failure = handleServerError(err, c, {
              knownSecrets: batch.settings.apiKey
                ? [batch.settings.apiKey]
                : [],
            });
            const { error } = await failure.json();
            await stream.writeSSE({
              event: "failed",
              data: JSON.stringify({ model, status: failure.status, error }),
            });
          }
        },
        signal,
      );
    });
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
