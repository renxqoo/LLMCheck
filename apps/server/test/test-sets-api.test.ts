import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RelayAuditEngine } from "@llmcheck/core";
import { createLLMCheckServer } from "../src/app.ts";

describe("Server /api/test-sets REST API & plan inheritance", () => {
  test("supports full CRUD, metrics-catalog, clone, validate, import/export, and /api/runs/plan with testSetName", async () => {
    const dir = mkdtempSync(join(tmpdir(), "llmcheck-ts-api-"));
    const engine = new RelayAuditEngine({
      storeOptions: { dataDir: dir, dbPath: join(dir, "state.db") },
    });
    const bundle = createLLMCheckServer({
      engine,
      enableScheduler: false,
      allowRemoteEnvRefs: false,
    });
    const req = (path: string, init?: RequestInit) =>
      bundle.app.request(`http://127.0.0.1${path}`, init);

    try {
      // 1. Metrics catalog
      const catRes = await req("/api/test-sets/metrics-catalog");
      expect(catRes.status).toBe(200);
      const catBody = (await catRes.json()) as {
        metrics: Array<{ key: string }>;
      };
      expect(catBody.metrics.some((m) => m.key === "cache.hitRatePct")).toBe(
        true,
      );
      expect(catBody.metrics.some((m) => m.key === "ttft.p95Ms")).toBe(true);
      expect(
        catBody.metrics.some((m) => m.key === "longTask.minStepsCompleted"),
      ).toBe(true);

      // 2. List templates
      const listRes = await req("/api/test-sets");
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as {
        testSets: Array<{ name: string; isTemplate?: boolean }>;
      };
      expect(
        listBody.testSets.some((t) => t.name === "tpl-cache-ttft-bar"),
      ).toBe(true);

      // 3. Clone template via REST
      const cloneRes = await req("/api/test-sets/tpl-cache-ttft-bar/clone", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "api-cache-bar", title: "API Cache Bar" }),
      });
      expect(cloneRes.status).toBe(201);
      const cloneBody = (await cloneRes.json()) as {
        testSet: { id: string; name: string; version: number };
      };
      expect(cloneBody.testSet.name).toBe("api-cache-bar");
      expect(cloneBody.testSet.version).toBe(1);

      // 4. Dry-run plan via /api/runs/plan inherits TestSet defaults (2 protocols x 2 filtered probes = 4 cases!)
      const planRes = await req("/api/runs/plan", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          baseUrl: "https://relay.example.com",
          models: ["claude-opus-4-6"],
          testSetName: "api-cache-bar",
        }),
      });
      expect(planRes.status).toBe(200);
      const planBody = (await planRes.json()) as {
        plan: { caseCount: number; cases: Array<{ caseId: string }> };
      };
      expect(planBody.plan.caseCount).toBe(4);
      expect(
        planBody.plan.cases.some((c) => c.caseId.includes("prompt_cache")),
      ).toBe(true);
      expect(
        planBody.plan.cases.some((c) => c.caseId.includes("streaming")),
      ).toBe(true);

      // 5. Import JSONL bulk cases into cloned TestSet
      const impRes = await req("/api/test-sets/import", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          format: "jsonl",
          targetTestSet: "api-cache-bar",
          content: '{"id":"q1","prompt":"Hello","expected":"World"}',
        }),
      });
      expect(impRes.status).toBe(200);
      const impBody = (await impRes.json()) as {
        testSet: { version: number };
        importedCasesCount: number;
      };
      expect(impBody.testSet.version).toBe(2);
      expect(impBody.importedCasesCount).toBe(1);

      // 6. Export YAML & Health testSets count
      const expRes = await req(
        "/api/test-sets/api-cache-bar/export?format=yaml",
      );
      expect(expRes.status).toBe(200);
      expect(await expRes.text()).toContain("api-cache-bar");

      const healthRes = await req("/api/health");
      const healthBody = (await healthRes.json()) as { testSets: number };
      expect(healthBody.testSets).toBe(1);

      // 7. Delete
      const delRes = await req("/api/test-sets/api-cache-bar", {
        method: "DELETE",
      });
      expect(delRes.status).toBe(200);

      // 8. Reserved clone name returns 409 TARGET_CONFLICT
      const badClone = await req("/api/test-sets/tpl-cache-ttft-bar/clone", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "metrics-catalog" }),
      });
      expect(badClone.status).toBe(409);

      // 9. Missing calibration job routes return 404 NOT_FOUND (not 400)
      const missingCal = await req(
        "/api/fingerprints/calibrations/cal_nonexistent",
      );
      expect(missingCal.status).toBe(404);
      const cancelMissingCal = await req(
        "/api/fingerprints/calibrations/cal_nonexistent/cancel",
        { method: "POST" },
      );
      expect(cancelMissingCal.status).toBe(404);

      // 10. Large (>2MB) TestSet import succeeds on /api/test-sets/import
      const bigPrompt = "A".repeat(25_000);
      const bigJsonl = Array.from({ length: 100 }, (_, idx) =>
        JSON.stringify({ id: `big_${idx}`, prompt: bigPrompt }),
      ).join("\n");
      expect(bigJsonl.length).toBeGreaterThan(2 * 1024 * 1024);
      const bigImpRes = await req("/api/test-sets/import", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          format: "jsonl",
          name: "large-import-bar",
          content: bigJsonl,
        }),
      });
      expect(bigImpRes.status).toBe(201);
      await req("/api/test-sets/large-import-bar", { method: "DELETE" });
    } finally {
      await bundle.close();
      await engine.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
