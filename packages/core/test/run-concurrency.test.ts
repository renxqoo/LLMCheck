import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunPlanInputSchema } from "@llmcheck/spec";
import { FaultyRelayMockServer } from "@llmcheck/test-fixtures";
import { RelayAuditEngine } from "../src/index.ts";

test("parallel runs rotate models while serial runs and reports retain plan order", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "run-concurrency-"));
  const mock = new FaultyRelayMockServer();
  const { baseUrl } = await mock.start();
  const engine = new RelayAuditEngine({
    storeOptions: { dataDir, dbPath: ":memory:" },
  });
  try {
    for (const models of [["a"], ["a", "b"], ["b", "a/b", "a_b"]]) {
      for (const concurrency of [1, 2, 3, 8]) {
        const input = RunPlanInputSchema.parse({
          baseUrl,
          apiKey: "fixture-value",
          models,
          protocols: ["openai-chat"],
          drivers: ["raw"],
          concurrency,
          suites: ["scenario", "embeddings"],
          scenarios: {
            cases: ["first", "second"].map((id) => ({ id, prompt: id })),
          },
        });
        const { cases } = await engine.plan(input);
        const planned = cases.map((c) => c.caseId);
        expect(cases).toHaveLength(2 * models.length + 1);
        const run = await engine.startRun(input);
        const started: string[] = [];
        let active = 0;
        let peak = 0;
        for await (const event of run.events) {
          if (event.type === "run.started") {
            expect(event.plannedCases?.map((c) => c.caseId)).toEqual(planned);
          } else if (event.type === "case.started") {
            started.push(event.caseId);
            peak = Math.max(peak, ++active);
          } else if (event.type === "case.finished") active--;
        }
        expect(peak).toBe(Math.min(concurrency, planned.length));
        expect(active).toBe(0);
        expect((await run.done).status).toBe("completed");
        const rotated = [
          ...[0, 1].flatMap((i) => models.map((_, j) => planned[2 * j + i]!)),
          planned.at(-1)!,
        ];
        expect(started).toEqual(concurrency === 1 ? planned : rotated);
        const saved = engine.getRun(run.runId)!.cases;
        expect(saved.map((c) => c.caseId)).toEqual(planned);
        expect(saved.map((c) => c.seq)).toEqual(planned.map((_, i) => i));
      }
    }
  } finally {
    await engine.dispose();
    mock.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
