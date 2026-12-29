import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { RelayAuditEngine } from "@llmcheck/core";
import type { CalibrationProgressEvent } from "@llmcheck/fingerprint";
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

const SSE_KEEPALIVE_MS = 15_000;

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
    const job = engine.startCalibrationJob(body, {
      allowEnvRefs: allowRemoteEnvRefs,
    });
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

  routes.get("/calibrations/:id/events", (c) => {
    const jobId = c.req.param("id");
    const reqSignal = c.req.raw.signal;

    return streamSSE(c, async (stream) => {
      const disconnectAc = new AbortController();
      const onDisconnect = () => disconnectAc.abort();
      stream.onAbort(onDisconnect);
      if (reqSignal.aborted) {
        disconnectAc.abort();
      } else {
        reqSignal.addEventListener("abort", onDisconnect, { once: true });
      }

      const isAborted = () =>
        disconnectAc.signal.aborted || reqSignal.aborted || stream.closed;

      let seq = 0;
      let resolveDone!: () => void;
      const donePromise = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      const finish = () => {
        resolveDone();
      };
      disconnectAc.signal.addEventListener("abort", finish, { once: true });

      const keepalive = setInterval(() => {
        if (isAborted()) {
          clearInterval(keepalive);
          return;
        }
        void stream.write(": keepalive\n\n").catch(() => disconnectAc.abort());
      }, SSE_KEEPALIVE_MS);

      let writeChain: Promise<void> = Promise.resolve();
      const unsubscribe = engine.subscribeCalibrationJob(jobId, (ev) => {
        if (isAborted()) return;
        seq += 1;
        const id = String(seq);
        const payload = JSON.stringify(ev);
        writeChain = writeChain.then(() => {
          if (isAborted()) return;
          return stream
            .writeSSE({ id, event: ev.type, data: payload })
            .catch(() => disconnectAc.abort());
        });
        if (
          ev.type === "completed" ||
          ev.type === "cancelled" ||
          ev.type === "error"
        ) {
          finish();
        }
      });

      if (!unsubscribe) {
        clearInterval(keepalive);
        reqSignal.removeEventListener("abort", onDisconnect);
        if (!isAborted()) {
          await stream.writeSSE({
            event: "error",
            data: JSON.stringify({
              code: "CALIBRATION_NOT_FOUND",
              message: `Calibration job ${jobId} not found`,
            }),
          });
        }
        return;
      }

      try {
        await donePromise;
        await writeChain;
      } finally {
        unsubscribe();
        clearInterval(keepalive);
        reqSignal.removeEventListener("abort", onDisconnect);
      }
    });
  });

  // Streaming SSE calibration endpoint pushing live per-stage & per-probe progress
  routes.post("/calibrate/stream", async (c) => {
    const body = CalibrateInputSchema.parse(await parseJsonObject(c));
    const reqSignal = c.req.raw.signal;

    return streamSSE(c, async (stream) => {
      const disconnectAc = new AbortController();
      const onDisconnect = () => disconnectAc.abort();
      stream.onAbort(onDisconnect);
      if (reqSignal.aborted) {
        disconnectAc.abort();
      } else {
        reqSignal.addEventListener("abort", onDisconnect, { once: true });
      }

      const isAborted = () =>
        disconnectAc.signal.aborted || reqSignal.aborted || stream.closed;

      let seq = 0;
      const stats = {
        totalProbes: 0,
        completedProbes: 0,
        okProbes: 0,
        failedProbes: 0,
      };
      const started = performance.now();
      let writeChain: Promise<void> = Promise.resolve();

      const enqueue = (event: string, data: unknown) => {
        if (isAborted()) return;
        seq += 1;
        const id = String(seq);
        const payload = JSON.stringify(data);
        writeChain = writeChain.then(() => {
          if (isAborted()) return;
          return stream
            .writeSSE({ id, event, data: payload })
            .catch(() => disconnectAc.abort());
        });
      };

      const keepalive = setInterval(() => {
        if (isAborted()) {
          clearInterval(keepalive);
          return;
        }
        void stream.write(": keepalive\n\n").catch(() => disconnectAc.abort());
      }, SSE_KEEPALIVE_MS);

      try {
        const profile = await engine.calibrateFingerprint(body, {
          allowEnvRefs: allowRemoteEnvRefs,
          signal: disconnectAc.signal,
          onProgress: (ev: CalibrationProgressEvent) => {
            stats.totalProbes = ev.totalProbes;
            stats.completedProbes = ev.completedProbes;
            stats.okProbes = ev.okProbes;
            stats.failedProbes = ev.failedProbes;
            enqueue("progress", ev);
          },
        });
        await writeChain;
        if (!isAborted()) {
          await stream.writeSSE({
            id: String(++seq),
            event: "completed",
            data: JSON.stringify({
              profile,
              stats: {
                durationMs: Math.round(performance.now() - started),
                ...stats,
              },
            }),
          });
        }
      } catch (err) {
        await writeChain;
        if (!isAborted()) {
          const code =
            err instanceof LLMCheckError ? err.code : "CALIBRATION_FAILED";
          const message = err instanceof Error ? err.message : String(err);
          await stream.writeSSE({
            id: String(++seq),
            event: "error",
            data: JSON.stringify({ code, message }),
          });
        }
      } finally {
        clearInterval(keepalive);
        reqSignal.removeEventListener("abort", onDisconnect);
      }
    });
  });

  return routes;
}
