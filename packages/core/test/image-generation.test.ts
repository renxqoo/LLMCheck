import { test, expect } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createTestPngBytes } from "@llmcheck/protocols";
import { RunPlanInputSchema } from "@llmcheck/spec";
import { RelayAuditEngine } from "../src/index.ts";

const input = {
  models: ["gpt-image-2.6-flare", "gpt-image-2.6-sunburst"],
  drivers: ["openai-sdk"],
  suites: ["multimodal"],
  multimodal: {
    modalities: ["image-gen"],
    imageGeneration: { prompts: ["tea", "watch"], repeats: 2 },
  },
};

async function withFixture(
  fault: string,
  verify: (
    engine: RelayAuditEngine,
    id: string,
    requests: Record<string, unknown>[],
  ) => void,
) {
  const requests: Record<string, unknown>[] = [];
  const png = createTestPngBytes(1024, 1024);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as Record<string, unknown>;
      requests.push({ ...body, path: new URL(req.url).pathname });
      const headers = { "x-oneapi-request-id": "charge-" + requests.length };
      if (fault === "denied")
        return Response.json(
          { error: { message: "group denied" } },
          { status: 403, headers },
        );
      if (fault === "reset")
        return Response.json(
          { error: { message: "body read failed" } },
          { status: 502, headers },
        );
      const bytes =
        fault === "truncated" ? png.subarray(0, png.length - 12) : png;
      return Response.json(
        {
          model: fault === "wrong-model" ? "other-model" : body.model,
          quality: body.quality,
          usage: { input_tokens: 100, output_tokens: 1400, total_tokens: 1500 },
          data: [{ b64_json: Buffer.from(bytes).toString("base64") }],
        },
        { headers },
      );
    },
  });
  const dir = mkdtempSync(join(tmpdir(), "rp-image-"));
  const engine = new RelayAuditEngine({
    storeOptions: { dataDir: dir, dbPath: join(dir, "db") },
  });
  try {
    const plan = RunPlanInputSchema.parse({
      ...input,
      baseUrl: server.url.origin,
      apiKey: "local-test-only",
      ...(fault
        ? {
            models: [input.models[0]],
            multimodal: {
              modalities: ["image-gen"],
              imageGeneration: { prompts: ["tea"] },
            },
          }
        : {}),
    });
    const handle = await engine.startRun(plan);
    await handle.done;
    verify(engine, handle.runId, requests);
  } finally {
    await engine.dispose();
    await server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}

test("images.generate preserves the prompt matrix and persists full PNGs with request IDs", async () => {
  await withFixture("", (engine, id, requests) => {
    const run = engine.getRun(id)!;
    expect(run.casePassed).toBe(8);
    expect(run.totalInputTokens).toBe(800);
    expect(run.totalOutputTokens).toBe(11200);
    expect(run.estimatedCostUsd).toBeCloseTo(0.34, 6);
    expect(requests).toHaveLength(8);
    for (const model of input.models)
      for (const prompt of ["tea", "watch"]) {
        const matches = requests.filter(
          (r) => r.model === model && r.prompt === prompt,
        );
        expect(matches).toHaveLength(2);
        for (const r of matches)
          expect(r).toMatchObject({
            path: "/v1/images/generations",
            quality: "medium",
            n: 1,
            size: "1024x1024",
            output_format: "png",
          });
      }
    const files = new Set<string>();
    const reference = Buffer.from(createTestPngBytes(1024, 1024));
    for (const c of run.cases) {
      expect(c.driver).toBe("openai-sdk");
      const wire = engine.getWireExchanges(id, c.caseId)[0]!;
      expect(c.metrics.requestId).toBe(
        wire.responseHeaders["x-oneapi-request-id"],
      );
      const file = String(c.metrics.imageFile);
      expect(
        readFileSync(join(engine.store.artifactsDir, id, file)).equals(
          reference,
        ),
      ).toBe(true);
      files.add(file);
    }
    expect(files.size).toBe(8);
  });
});

test.each(["denied", "reset", "truncated", "wrong-model"])(
  "image %s fails without retries and keeps the billing reference",
  async (fault) => {
    await withFixture(fault, (engine, id, requests) => {
      const run = engine.getRun(id)!;
      expect(requests).toHaveLength(1);
      expect(run.caseFailed).toBe(1);
      const c = run.cases[0]!;
      expect(c.metrics.requestId).toBe("charge-1");
      if (fault !== "wrong-model") expect(c.metrics.imageFile).toBeUndefined();
      expect(c.metrics.statusCode).toBe(
        fault === "denied" ? 403 : fault === "reset" ? 502 : 200,
      );
    });
  },
);

test("SDK image plans reject a second model override or an implicit raw driver", () => {
  expect(
    RunPlanInputSchema.safeParse({ ...input, drivers: ["raw"] }).success,
  ).toBe(false);
  expect(
    RunPlanInputSchema.safeParse({
      ...input,
      multimodal: { ...input.multimodal, imageModel: "other" },
    }).success,
  ).toBe(false);
});
