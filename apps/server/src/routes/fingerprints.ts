import { Hono } from "hono";
import { eventStream } from "./event-stream.ts";
import type { RelayAuditEngine } from "@llmcheck/core";
import {
  BlindTestPacketRequestSchema,
  BlindTestSubmitSchema,
  CalibrateInputSchema,
  LLMCheckError,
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

  // Detached background calibration jobs (survive page refresh / disconnect!)
  routes.get("/calibrations", (c) => {
    return c.json({ jobs: engine.listCalibrationJobs() });
  });

  routes.post("/calibrations", async (c) => {
    const body = CalibrateInputSchema.parse(await parseJsonObject(c));
    const launch = () =>
      engine.startCalibrationJob(body, {
        allowEnvRefs: allowRemoteEnvRefs,
      });
    const job =
      c.req.query("wait") === "1"
        ? await engine.whenAvailable(c.req.raw.signal, launch)
        : launch();
    return c.json({ job }, 202);
  });

  routes.get("/calibrations/:id", (c) => {
    const job = engine.getCalibrationJob(c.req.param("id"));
    if (!job) {
      throw new LLMCheckError("NOT_FOUND", "Calibration job not found");
    }
    return c.json({ job });
  });

  routes.post("/calibrations/:id/cancel", (c) => {
    const job = engine.cancelCalibrationJob(c.req.param("id"));
    if (!job) {
      throw new LLMCheckError("NOT_FOUND", "Calibration job not found");
    }
    return c.json({ job });
  });

  routes.delete("/calibrations/:id", (c) => {
    const deleted = engine.deleteCalibrationJob(c.req.param("id"));
    return c.json({ deleted });
  });

  routes.delete("/calibrations", (c) => {
    const removed = engine.clearCalibrationJobs();
    return c.json({ removed });
  });

  // Job IDs never contain commas. One stream carries a snapshot and updates
  // for each requested job, leaving browser connections free for cancel/start.
  routes.get("/calibrations/:ids/events", (c) => {
    const jobIds = new Set(c.req.param("ids").split(","));
    return eventStream(c, async (stream, signal) => {
      let finish!: () => void;
      const done = new Promise<void>((resolve) => {
        finish = resolve;
      });
      signal.addEventListener("abort", finish, { once: true });
      let writes = Promise.resolve();
      const send = (event: string, value: unknown) => {
        const data = JSON.stringify(value);
        writes = writes
          .then(async () => {
            if (!signal.aborted) await stream.writeSSE({ event, data });
          })
          .catch(() => stream.abort());
      };
      const unsubscribes: Array<() => void> = [];
      let remaining = jobIds.size;
      try {
        for (const jobId of jobIds) {
          const unsubscribe = engine.subscribeCalibrationJob(jobId, (ev) => {
            if (signal.aborted) return;
            send(ev.type, ev);
            if (
              ev.type === "completed" ||
              ev.type === "cancelled" ||
              ev.type === "error"
            ) {
              if (--remaining === 0) finish();
            }
          });
          if (unsubscribe) unsubscribes.push(unsubscribe);
          else {
            send("error", {
              code: "CALIBRATION_NOT_FOUND",
              message: `Calibration job ${jobId} not found`,
              jobId,
            });
            if (--remaining === 0) finish();
          }
        }
        await done;
        await writes;
      } finally {
        for (const unsubscribe of unsubscribes) unsubscribe();
      }
    });
  });

  return routes;
}
