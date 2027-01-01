import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RelayAuditEngine } from "@llmcheck/core";
import { SseDecoder } from "@llmcheck/spec";
import { createLLMCheckServer } from "../src/app.ts";

test("health only advertises a capacity when the operator sets one", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "llmcheck-slot-settings-"));
  try {
    for (const maxConcurrentRuns of [undefined, 1, 21, 500]) {
      const engine = new RelayAuditEngine({
        storeOptions: { dataDir, dbPath: ":memory:" },
        maxConcurrentRuns,
      });
      const server = createLLMCheckServer({ engine, enableScheduler: false });
      try {
        const health = await (await server.app.request("/api/health")).json();
        if (maxConcurrentRuns === undefined)
          expect(health).not.toHaveProperty("maxConcurrentRuns");
        else expect(health).toMatchObject({ maxConcurrentRuns });
      } finally {
        await server.close();
        await engine.dispose();
      }
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("detector batches wait for other operations, isolate invalid IDs and never repeat completed probes", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "llmcheck-detector-queue-"));
  const engine = new RelayAuditEngine({
    storeOptions: { dataDir, dbPath: ":memory:" },
    maxConcurrentRuns: 2,
  });
  const server = createLLMCheckServer({ engine, enableScheduler: false });
  const hold = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const requests = new Set<string>();
  const relay = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { model } = (await req.json()) as { model: string };
      requests.add(model);
      if (model === "standalone") {
        started.resolve();
        await hold.promise;
      }
      return Response.json({
        id: "fixture",
        model,
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: JSON.stringify(
                Array.from({ length: 128 }, (_, i) => ((i * 83 + 7) % 355) + 1),
              ),
            },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
      });
    },
  });
  const settings = {
    protocol: "openai-chat",
    baseUrl: relay.url.origin,
    apiKey: "fixture-batch",
  } as const;
  const post = (models: string[], concurrency: number, signal?: AbortSignal) =>
    server.app.request("/api/detector/batch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "check", settings, models, concurrency }),
      signal,
    });
  const standalone = engine.runDetectorCheck({
    ...settings,
    claimedModel: "standalone",
  });
  try {
    await started.promise;
    expect(
      await (await server.app.request("/api/health")).json(),
    ).toMatchObject({ maxConcurrentRuns: 2 });
    for (const n of [-1, 0, 1.1, Number.MAX_SAFE_INTEGER + 1])
      expect((await post(["bad"], n)).status).toBe(400);
    const invalid = "x".repeat(129);
    for (const concurrency of [1, 2, 21, Number.MAX_SAFE_INTEGER]) {
      const valid = ["a", "b", "c"].map((id) => id + concurrency);
      const response = await post([invalid, ...valid, ...valid], concurrency);
      expect(response.status).toBe(200);
      const frames = [...new SseDecoder().push(await response.text())].filter(
        (f) => !f.isComment,
      );
      const modelsFor = (event: string) =>
        frames
          .filter((f) => f.event === event)
          .map((f) => JSON.parse(f.data).model)
          .sort();
      expect(modelsFor("running")).toEqual([...valid, invalid].sort());
      expect(modelsFor("result")).toEqual(valid);
      expect(modelsFor("failed")).toEqual([invalid]);
      for (const model of valid) expect(requests.has(model)).toBe(true);
    }
    expect(requests.size).toBe(13);
    const second = engine.runDetectorCheck({
      ...settings,
      claimedModel: "standalone",
    });
    try {
      await expect(
        engine.runDetectorCheck({ ...settings, claimedModel: "rejected" }),
      ).rejects.toMatchObject({ code: "RATE_LIMITED" });
      const calibration = (suffix: string, signal?: AbortSignal) =>
        server.app.request("/api/fingerprints/calibrations" + suffix, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ...settings,
            modelId: "calibration",
            family: "custom",
          }),
          signal,
        });
      expect((await calibration("")).status).toBe(429);
      const ac = new AbortController();
      const waiting = calibration("?wait=1", ac.signal);
      const queued = await post(["must-not-start"], 1, ac.signal);
      const read = queued.text().catch(() => "");
      ac.abort();
      await read;
      expect(await (await waiting).json()).toMatchObject({
        error: { code: "CANCELLED" },
      });
    } finally {
      hold.resolve();
      await second;
    }
    await standalone;
    expect(engine.listCalibrationJobs()).toHaveLength(0);
    expect(requests.has("must-not-start")).toBe(false);
    expect(requests.has("rejected")).toBe(false);
  } finally {
    hold.resolve();
    await standalone;
    await server.close();
    await engine.dispose();
    await relay.stop(true);
    rmSync(dataDir, { recursive: true, force: true });
  }
});
