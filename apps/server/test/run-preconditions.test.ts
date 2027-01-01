import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLLMCheckRuntime, RelayAuditEngine } from "@llmcheck/core";
import {
  TestSetCreateInputSchema,
  TestSetDefinitionSchema,
} from "@llmcheck/spec";
import { createLLMCheckServer } from "../src/app.ts";

test("detector and calibration requests never use a changed channel", async () => {
  const dir = mkdtempSync(join(tmpdir(), "llmcheck-detector-revision-"));
  const engine = new RelayAuditEngine({
    storeOptions: { dataDir: dir, dbPath: ":memory:" },
  });
  const server = createLLMCheckServer({ engine, enableScheduler: false });
  let requests = 0;
  const relay = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      requests++;
      return new Response("Unexpected request", { status: 400 });
    },
  });
  try {
    const saved = engine.upsertTarget({
      name: "saved",
      baseUrl: relay.url.href,
      apiKeyRef: "fixture-private-key",
      protocols: ["openai-chat"],
    });
    const moved = engine.updateTarget(saved.id, {
      expectedUpdatedAt: saved.updatedAt,
      baseUrl: relay.url.href + "new",
      apiKeyRef: "new-fixture-key",
    });
    expect(moved.id).toBe(saved.id);
    expect(moved.updatedAt).not.toBe(saved.updatedAt);
    const expectedTarget = { id: saved.id, updatedAt: saved.updatedAt };
    const model = { modelId: "m", family: "custom", protocol: "openai-chat" };
    for (const [path, fields] of [
      ["/detector/check", { claimedModel: "m" }],
      ["/detector/enroll", model],
      ["/fingerprints/calibrate", model],
      ["/fingerprints/calibrations", model],
    ] as const) {
      const post = (connection: object) =>
        server.app.request("/api" + path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...connection, ...fields }),
        });
      for (const revision of [
        expectedTarget,
        { id: "replaced", updatedAt: moved.updatedAt },
      ]) {
        const res = await post({
          targetName: saved.name,
          expectedTarget: revision,
        });
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({
          error: { code: "RUN_CONFLICT" },
        });
      }
      const orphan = await post({
        baseUrl: relay.url.href,
        apiKey: "fixture-private-key",
        expectedTarget,
      });
      expect(orphan.status).toBe(400);
    }
    const result = await createLLMCheckRuntime(engine).invoke({
      tool: "detector.check",
      input: { target: saved.name, expectedTarget, model: "m" },
    });
    expect(!result.ok && result.error.cause).toMatchObject({
      code: "RUN_CONFLICT",
    });
    expect(engine.listCalibrationJobs()).toHaveLength(0);
    expect(requests).toBe(0);
  } finally {
    await server.close();
    await engine.dispose();
    relay.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("plan and launch require the selected channel and playbook revisions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "llmcheck-planned-"));
  const engine = new RelayAuditEngine({
    storeOptions: { dataDir: dir, dbPath: ":memory:" },
  });
  const server = createLLMCheckServer({ engine, enableScheduler: false });
  const requests: string[] = [];
  const relay = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      requests.push(new URL(req.url).pathname);
      return Response.json({
        id: "fixture",
        model: "m",
        choices: [
          {
            message: { role: "assistant", content: "ok" },
            finish_reason: "stop",
          },
        ],
      });
    },
  });
  const post = (suffix: string, body: unknown) =>
    server.app.request("/api/runs" + suffix, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  try {
    const target = engine.upsertTarget({
      name: "saved",
      baseUrl: relay.url.href,
      apiKeyRef: "fixture-private-key",
      protocols: ["openai-chat"],
    });
    const definition = TestSetDefinitionSchema.parse({
      defaults: { budget: { maxUsd: 0.2 } },
      cases: [{ id: "A", prompt: "A", expectedText: "ok", useTools: false }],
    });
    const createSet = () =>
      engine.createTestSet(
        TestSetCreateInputSchema.parse({
          name: "saved-set",
          title: "Saved",
          definition,
        }),
      );
    const set = createSet();
    const selected = {
      targetName: target.name,
      expectedTarget: { id: target.id, updatedAt: target.updatedAt },
      testSetName: set.name,
      expectedTestSet: { id: set.id, version: set.version },
      models: ["m"],
    };
    const assertConflict = async (payload: unknown) => {
      for (const path of ["/plan", ""]) {
        const res = await post(path, payload);
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({
          error: { code: "RUN_CONFLICT" },
        });
        expect(engine.listRuns()).toHaveLength(0);
        expect(requests).toHaveLength(0);
      }
    };
    expect(await (await post("/plan", selected)).json()).toMatchObject({
      plan: { caseCount: 1, budgetLimitUsd: 0.2 },
    });
    for (const invalid of [
      { targetName: undefined, baseUrl: relay.url.href },
      { testSetName: undefined },
      { testSetSnapshot: set },
      { expectedTarget: { id: target.id } },
      { expectedTestSet: { version: set.version } },
    ]) {
      for (const path of ["/plan", ""]) {
        const res = await post(path, { ...selected, ...invalid });
        expect(res.status).toBe(400);
      }
    }
    engine.updateTestSet(set.id, {
      definition: TestSetDefinitionSchema.parse({
        defaults: { budget: { maxUsd: 10 } },
        cases: [...definition.cases, { id: "B", prompt: "B" }],
      }),
    });
    await assertConflict(selected);
    engine.deleteTestSet(set.id);
    await assertConflict(selected);
    const replacement = createSet();
    expect(replacement.version).toBe(set.version);
    await assertConflict(selected);
    const reselected = {
      ...selected,
      expectedTestSet: { id: replacement.id, version: replacement.version },
    };
    expect((await post("/plan", reselected)).status).toBe(200);
    const moved = engine.updateTarget(target.id, {
      expectedUpdatedAt: target.updatedAt,
      baseUrl: relay.url.href + "new",
      apiKeyRef: "new-fixture-key",
    });
    await assertConflict(reselected);
    await assertConflict({
      ...reselected,
      expectedTarget: { id: "different", updatedAt: moved.updatedAt },
    });
    const current = {
      ...reselected,
      expectedTarget: { id: moved.id, updatedAt: moved.updatedAt },
    };
    expect((await post("/plan", current)).status).toBe(200);
    const run = await post("", current);
    expect(run.status).toBe(202);
    const { runId } = (await run.json()) as { runId: string };
    await engine.getActiveRun(runId)?.done;
    const detail = engine.getRun(runId)!;
    expect(detail.casePassed).toBe(1);
    expect(detail.config).not.toHaveProperty("expectedTarget");
    expect(detail.config).not.toHaveProperty("expectedTestSet");
    engine.deleteTestSet(replacement.id);
    const replay = await post("/" + runId + "/rerun", { failedOnly: false });
    expect(replay.status).toBe(202);
    const next = (await replay.json()) as { runId: string };
    await engine.getActiveRun(next.runId)?.done;
    expect(requests).toHaveLength(2);
    expect(requests[0]).toContain("/new/");
    expect(requests[1]).toEqual(requests[0]);
    engine.deleteTarget(moved.id);
    for (const path of ["/plan", ""]) {
      const res = await post(path, {
        ...current,
        testSetName: undefined,
        expectedTestSet: undefined,
      });
      expect(res.status).toBe(409);
    }
    expect(requests).toHaveLength(2);
  } finally {
    await server.close();
    await engine.dispose();
    relay.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});
