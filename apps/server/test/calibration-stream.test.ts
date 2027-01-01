import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RelayAuditEngine } from "@llmcheck/core";
import { MAX_CONCURRENCY, SseDecoder } from "@llmcheck/spec";
import { createFingerprintRoutes } from "../src/routes/fingerprints.ts";

test("calibration events cover each subscribed job once, even across missing IDs and mixed outcomes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cal-sse-"));
  const jobs = Array.from({ length: MAX_CONCURRENCY }, (_, i) => ({
    id: "cal_" + i,
    modelId: "model-" + i,
    createdAt: new Date(i).toISOString(),
    status: ["failed", "completed", "cancelled"][i % 3],
  }));
  writeFileSync(join(dir, "calibration-jobs.json"), JSON.stringify(jobs));
  const engine = new RelayAuditEngine({
    storeOptions: { dataDir: dir, dbPath: join(dir, "test.db") },
  });
  try {
    const routes = createFingerprintRoutes({
      engine,
      allowRemoteEnvRefs: false,
    });
    for (const n of [1, 2, 8, MAX_CONCURRENCY]) {
      const selected = jobs.slice(0, n);
      const ids = ["absent", ...selected.map((j) => j.id), "cal_0", "absent"];
      const response = await routes.request(
        "/calibrations/" + ids.join(",") + "/events",
      );
      expect(response.status).toBe(200);
      const frames = [...new SseDecoder().push(await response.text())];
      expect(frames[0]?.event).toBe("error");
      expect(JSON.parse(frames[0]!.data)).toMatchObject({
        code: "CALIBRATION_NOT_FOUND",
        jobId: "absent",
      });
      expect(
        frames.slice(1).map((f) => [f.event, JSON.parse(f.data).job.id]),
      ).toEqual(
        selected.flatMap((job) => [
          ["snapshot", job.id],
          [job.status === "failed" ? "error" : job.status, job.id],
        ]),
      );
    }
  } finally {
    await engine.dispose();
    rmSync(dir, { force: true, recursive: true });
  }
});
