import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RelayAuditEngine } from "@llmcheck/core";
import {
  RunRequestSchema,
  TestSetCreateInputSchema,
  TestSetDefinitionSchema,
} from "@llmcheck/spec";
import { forAllAsync } from "@llmcheck/spec/testing";
import { createLLMCheckServer } from "../src/app.ts";

test("a rerun executes exactly the recorded failed/error cases with the saved snapshot and budget", async () => {
  const dir = mkdtempSync(join(tmpdir(), "llmcheck-rerun-"));
  const engine = new RelayAuditEngine({
    storeOptions: { dataDir: dir, dbPath: join(dir, "state.db") },
  });
  const server = createLLMCheckServer({ engine, enableScheduler: false });
  const requests: string[] = [];
  const relay = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { model, messages } = (await req.json()) as {
        model: string;
        messages: { content: string }[];
      };
      const prompt = messages.at(-1)!.content;
      requests.push(model + "/" + prompt);
      return Response.json({
        id: "fixture",
        usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 },
        model,
        choices: [
          {
            message: { role: "assistant", content: "ok" },
            finish_reason: "stop",
          },
        ],
      });
    },
  });
  const post = (id: string, failedOnly: boolean) =>
    server.app.request("/api/runs/" + id + "/rerun", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ failedOnly }),
    });
  const target = {
    name: "saved",
    baseUrl: relay.url.href,
    apiKeyRef: "fixture-private-key",
    protocols: ["openai-chat" as const],
  };
  const budget = { maxUsd: 0.07, maxTokens: 25000, timeoutMs: 12000 };
  const db = new Database(engine.store.dbPath);
  try {
    engine.upsertTarget(target);
    const cases = ["A", "B", "C"].map((id) => ({
      id,
      prompt: id,
      expectedText: "ok",
      useTools: false,
    }));
    const set = engine.createTestSet(
      TestSetCreateInputSchema.parse({
        name: "saved-set",
        title: "Saved",
        definition: { cases },
      }),
    );
    const input = RunRequestSchema.parse({
      targetName: target.name,
      models: ["m1", "m2"],
      testSetName: set.name,
      budget,
      idempotencyKey: "original-run",
      preset: "smoke",
      concurrency: 1,
    });
    const source = await engine.startRun(input);
    expect((await source.done).casePassed).toBe(6);
    const records = engine.getRun(source.runId)!.cases;
    const original = [...requests];
    expect(original).toEqual(["m1/A", "m1/B", "m1/C", "m2/A", "m2/B", "m2/C"]);
    // An edited definition must never replace the recorded snapshot.
    engine.updateTestSet(set.id, {
      definition: TestSetDefinitionSchema.parse({
        cases: [{ id: "new", prompt: "changed" }],
      }),
    });
    requests.length = 0;
    expect((await post(source.runId, true)).status).toBe(409);
    await forAllAsync({ seed: 0x323, trials: 4 }, async (rng) => {
      // Seed a historical mix of statuses without injecting upstream failures.
      const statuses = rng.shuffle([
        "error",
        "passed",
        "failed",
        "warning",
        "flaky",
        "skipped",
      ]);
      for (const [i, c] of records.entries()) {
        db.query("UPDATE run_cases SET status=? WHERE id=?").run(
          statuses[i]!,
          c.id,
        );
      }
      const wanted = original.filter((_, i) =>
        ["failed", "error"].includes(statuses[i]!),
      );
      for (const failedOnly of [true, false]) {
        const response = await post(source.runId, failedOnly);
        expect(response.status).toBe(202);
        const { runId } = (await response.json()) as { runId: string };
        expect(runId).not.toBe(source.runId);
        await engine.getActiveRun(runId)?.done;
        const detail = engine.getRun(runId)!;
        expect(detail.config.budget).toEqual(budget);
        expect(detail.testSetVersion).toBe(1);
        expect(detail.preset).toBe("smoke");
        expect(detail.config.idempotencyKey).toBeUndefined();
        expect(JSON.stringify(detail)).not.toContain(target.apiKeyRef);
        expect(requests.splice(0)).toEqual(failedOnly ? wanted : original);
      }
    });
    // A second, mutable target must never silently receive a recorded prompt.
    engine.upsertTarget({ ...target, name: "judge" });
    for (const useDefault of [true, false]) {
      const judge = { targetName: "judge" };
      const plan = RunRequestSchema.parse({
        targetName: target.name,
        models: ["m1"],
        testSet: {
          defaults: useDefault ? { judge } : {},
          cases: [
            {
              id: "review",
              prompt: "private",
              aiReview: {
                judge: useDefault ? undefined : judge,
                rubric: "correctness",
              },
            },
          ],
        },
      });
      const withJudge = await engine.startRun(plan);
      await withJudge.done;
      requests.length = 0;
      engine.upsertTarget({
        ...target,
        name: "judge",
        apiKeyRef: "changed-" + useDefault,
      });
      expect((await post(withJudge.runId, false)).status).toBe(409);
      expect(requests).toHaveLength(0);
    }
    // A rerun may only describe models it selected, even across repeated reruns.
    db.query("UPDATE run_cases SET status='passed' WHERE run_id=?").run(
      source.runId,
    );
    db.query("UPDATE run_cases SET status='failed' WHERE id=?").run(
      records[5]!.id,
    );
    let parent = source.runId;
    for (const failedOnly of [true, false]) {
      const response = await post(parent, failedOnly);
      expect(response.status).toBe(202);
      parent = ((await response.json()) as { runId: string }).runId;
      await engine.getActiveRun(parent)?.done;
      const detail = engine.getRun(parent)!;
      expect(requests.splice(0)).toEqual(["m2/C"]);
      expect(detail.models).toEqual(["m2"]);
      for (const model of ["m1", "m2"]) {
        expect(engine.listRuns({ model }).some((r) => r.id === parent)).toBe(
          model === "m2",
        );
      }
      expect(detail.protocols).toEqual(["openai-chat"]);
      expect(detail.suites).toEqual(["scenario"]);
    }
    // The UI must not offer a partial list as a full test after an early stop.
    db.query(
      "UPDATE runs SET case_total=7,status='budget_exceeded' WHERE id=?",
    ).run(parent);
    expect((await post(parent, false)).status).toBe(409);
    expect(requests).toHaveLength(0);
    for (const record of records) {
      expect(record.waterfall?.e2eTps).toBeGreaterThan(0);
      expect(record.tps).toBeUndefined();
    }
    expect(
      engine.getRun(source.runId)?.economics?.avgDecodeTps,
    ).toBeUndefined();
    const direct = await engine.startRun({
      ...input,
      targetName: undefined,
      baseUrl: target.baseUrl,
      apiKey: target.apiKeyRef,
      idempotencyKey: undefined,
    });
    await direct.done;
    requests.length = 0;
    expect((await post(direct.runId, false)).status).toBe(409);
    engine.upsertTarget({ ...target, apiKeyRef: "changed" });
    expect((await post(source.runId, true)).status).toBe(409);
    expect(requests).toHaveLength(0);
  } finally {
    db.close();
    await server.close();
    await engine.dispose();
    relay.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});
