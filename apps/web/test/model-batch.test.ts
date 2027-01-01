import { expect, spyOn, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { SequenceDetectorAnalysis } from "@llmcheck/spec";
import {
  buildRunPayload,
  createInitialWorkbenchState,
} from "../src/features/workbench/buildRunPayload.ts";
import {
  ConcurrencyProvider,
  useConcurrency,
} from "../src/shared/ui/ConcurrencyField.tsx";
import { ConcurrencySchema, DetectorBatchSchema } from "@llmcheck/spec";
import { ModelCatalog } from "../src/shared/ui/ModelDiscoveryPicker.tsx";
import {
  parseCsvModels,
  toggleModelGroup,
} from "../src/shared/utils/collections.ts";
import { runModelBatch } from "../src/shared/utils/modelBatch.ts";
import {
  runQuickBatch,
  type QuickResult,
} from "../src/features/detector/quickBatch.ts";

test("select all toggles exactly the filtered IDs, preserving hidden and manual selections in order", () => {
  const ids = ["gpt", "gpt-mini", "gemini", "qwen"];
  const subset = (mask: number) => ids.filter((_, i) => mask & (1 << i));
  for (let a = 0; a < 16; a++)
    for (let b = 0; b < 16; b++) {
      const selected = ["manual", ...subset(a)];
      const visible = subset(b);
      const expected =
        (a & b) === b
          ? ["manual", ...subset(a & ~b)]
          : [...selected, ...subset(b & ~a)];
      const next = toggleModelGroup(selected, [...visible, ...visible]);
      expect(next).toEqual(expected);
      expect(selected).toEqual(["manual", ...subset(a)]);
      expect(parseCsvModels([...next, ...next].join(" ， "))).toEqual(next);
    }
  const big = Array.from({ length: 51 }, (_, i) => "m" + i);
  expect(toggleModelGroup([], big)).toEqual(big);
  expect(toggleModelGroup(big, big)).toEqual([]);
});

test("the expanded model catalog offers independent checkboxes and keeps selections beyond the chip preview", () => {
  const models = Array.from({ length: 24 }, (_, i) => "gemini-" + i);
  const selectedModels = models.filter((_, i) => i % 2 === 0);
  const html = renderToStaticMarkup(
    React.createElement(ModelCatalog, {
      models,
      selectedModels,
      expanded: true,
      onChange: () => {},
      onExpand: () => {},
    }),
  );
  expect(html.match(/type="checkbox"/g)).toHaveLength(24);
  expect(html.match(/checked=""/g)).toHaveLength(12);
  expect(html.match(/class="model-tag-chip mono"/g)).toHaveLength(8);
  expect(html).toContain("gemini-23");
});

test("batch workers start each unique ID once, bound parallelism and isolate all subsets of rejections", async () => {
  for (const concurrency of [1, 2, 3, 6])
    for (let mask = 0; mask < 16; mask++) {
      const ids = ["a", "b", "c", "d"];
      let running = 0,
        peak = 0;
      const started: string[] = [];
      const settled: string[] = [];
      await runModelBatch(
        [...ids, ...ids],
        async (model) => {
          started.push(model);
          peak = Math.max(peak, ++running);
          await Promise.resolve();
          running--;
          if (mask & (1 << ids.indexOf(model))) throw new Error(model);
          return "ok:" + model;
        },
        (model, result) => {
          settled.push(model);
          if (mask & (1 << ids.indexOf(model)))
            expect(result).toMatchObject({
              status: "rejected",
              reason: new Error(model),
            });
          else
            expect(result).toEqual({
              status: "fulfilled",
              value: "ok:" + model,
            });
        },
        { concurrency },
      );
      expect(started).toEqual(ids);
      expect(settled.sort()).toEqual(ids);
      expect(peak).toBe(Math.min(concurrency, ids.length));
    }
});

test("cancellation preserves completed results, suppresses late replies and never starts queued models", async () => {
  const ids = ["a", "b", "c", "d", "e"];
  for (const limit of [1, 2, 3])
    for (const cutoff of [0, 1, 2]) {
      const ac = new AbortController();
      const started: string[] = [];
      const settled: string[] = [];
      const release = Promise.withResolvers<void>();
      if (!cutoff) ac.abort();
      await runModelBatch(
        ids,
        async (model) => {
          started.push(model);
          // Hold all but the first worker so completion order is deterministic.
          if (model !== "a" && limit > 1 && model !== ids[limit])
            await release.promise;
          return model;
        },
        (model) => {
          settled.push(model);
          if (settled.length === cutoff) {
            ac.abort();
            release.resolve();
          }
        },
        { concurrency: limit, signal: ac.signal },
      );
      expect(started).toEqual(ids.slice(0, cutoff ? cutoff + limit - 1 : 0));
      expect(settled).toEqual(["a", ids[limit]!].slice(0, cutoff));
    }
});

function reply(model: string): SequenceDetectorAnalysis {
  return {
    schema: "llmcheck-detector-v3",
    protocol: "adaptive128-v2",
    claimedModel: model,
    decision: model === "empty" ? "unscorable" : "ranked",
    usedOutputs: model === "empty" ? 0 : 2,
    diagnostics: [],
    sequenceShape: null,
    primaryCandidates: [],
    supplementalCandidates: [],
    topMargin: null,
    followup: { recommended: false, reasons: [] },
    coverage: {
      status: "not-ranked",
      bankSource: "builtin-starter",
      bankVersion: "1",
      bankModelCount: 1,
      claimedEnrolled: false,
    },
    probabilityScope: "unavailable",
    verdict: model === "genuine" ? "likely_genuine" : "inconclusive",
    confidence: 0,
    evidence: [model + "-evidence"],
  };
}

test("quick detection keeps claims, reports and errors attached to the originating model when replies arrive out of order", async () => {
  const models = ["genuine", "empty", "unknown", "stale"];
  const requests: string[] = [];
  const options = {
    targetName: "demo",
    expectedTarget: { id: "fixture", updatedAt: "2027-01-01T00:00:00.000Z" },
    protocol: "openai-chat",
    mode: "standard",
  } as const;
  const ac = new AbortController();
  const fixture = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (_url: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));
        requests.push(...body.models);
        const frame = (event: string, data: unknown) =>
          `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
        return new Response(
          models.map((model) => frame("running", { model })).join("") +
            [...models]
              .reverse()
              .map((model) =>
                model === "stale"
                  ? frame("failed", {
                      model,
                      status: 409,
                      error: { message: "changed", code: "RUN_CONFLICT" },
                    })
                  : frame("result", {
                      model,
                      value: { analysis: reply(model) },
                    }),
              )
              .join(""),
        );
      },
      { preconnect: fetch.preconnect },
    ),
  );
  try {
    for (let offset = 0; offset < models.length; offset++) {
      const order = models.slice(offset).concat(models.slice(0, offset));
      requests.length = 0;
      const results: QuickResult[] = [];
      const summary = await runQuickBatch(
        [...order, ...order],
        options,
        4,
        ac.signal,
        (row) => results.push(row),
      );
      expect(summary).toEqual({ flagged: 1, failed: 2, conflict: true });
      expect(requests).toEqual(order);
      const [url, init] = fixture.mock.calls[offset]!;
      expect(url).toBe("/api/detector/batch");
      expect(init?.signal).toBe(ac.signal);
      expect(JSON.parse(String(init?.body))).toEqual({
        kind: "check",
        models: order,
        settings: options,
        concurrency: 4,
      });
      for (const model of order) {
        const rows = results.filter((row) => row.model === model);
        expect(rows.map((row) => row.status)).toEqual([
          "running",
          model === "empty" || model === "stale" ? "failed" : "completed",
        ]);
        const row = rows[1]!;
        if (model === "stale") {
          expect(row.error).toBe("changed");
          expect(row.report).toBeUndefined();
        } else {
          expect(row.report).toMatchObject({
            mode: "api",
            endpointLabel: "demo",
            protocol: options.protocol,
            claimedModel: model,
            analysis: reply(model),
          });
          expect(row.error).toBe(
            model === "empty" ? "empty-evidence" : undefined,
          );
        }
      }
    }
  } finally {
    fixture.mockRestore();
  }
});

test("a disconnected batch preserves delivered results and reports pending IDs without replaying the POST", async () => {
  const fixture = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(
      "event: result\ndata: " +
        JSON.stringify({ model: "done", value: { analysis: reply("done") } }) +
        '\n\nevent: running\ndata: {"model":"active"}\n\n',
    ),
  );
  try {
    const results: QuickResult[] = [];
    const summary = await runQuickBatch(
      ["done", "active", "queued"],
      { protocol: "openai-chat", targetName: "saved" },
      1,
      new AbortController().signal,
      (row) => results.push(row),
    );
    expect(fixture).toHaveBeenCalledTimes(1);
    expect(summary.failed).toBe(2);
    expect(results.map(({ model, status }) => [model, status])).toEqual([
      ["done", "completed"],
      ["active", "running"],
      ["active", "failed"],
      ["queued", "failed"],
    ]);
  } finally {
    fixture.mockRestore();
  }
});

test("the workspace supports every run concurrency and inherits playbook defaults until overridden", () => {
  const state = { ...createInitialWorkbenchState(""), modelsText: "a,b" };
  const playbook = { id: "ts", name: "test", version: 1 };
  for (const plan of [null, playbook]) {
    const input = { ...state, testSetName: plan?.name ?? "" };
    const automatic = buildRunPayload(input, plan, null);
    if (plan) expect(automatic).not.toHaveProperty("concurrency");
    else expect(automatic.concurrency).toBe(3);
    for (const n of [
      1,
      2,
      3,
      8,
      20,
      21,
      51,
      301,
      65536,
      Number.MAX_SAFE_INTEGER,
    ]) {
      expect(buildRunPayload(input, plan, null, n).concurrency).toBe(n);
    }
  }
  for (const n of [
    0,
    1.25,
    -1,
    Number.MAX_SAFE_INTEGER + 1,
    Infinity,
    NaN,
    "5",
  ]) {
    expect(ConcurrencySchema.safeParse(n).success).toBe(false);
    expect(
      DetectorBatchSchema.safeParse({
        kind: "check",
        settings: { targetName: "saved" },
        models: ["a"],
        concurrency: n,
      }).success,
    ).toBe(false);
  }
  function Fixture({ scope }: { scope: "operations" | "cases" }) {
    const { concurrency, field } = useConcurrency({ scope, defaultValue: 101 });
    return React.createElement("div", { "data-limit": concurrency }, field);
  }
  for (const scope of ["operations", "cases"] as const) {
    for (const capacity of [undefined, 5, 200]) {
      const html = renderToStaticMarkup(
        React.createElement(ConcurrencyProvider, {
          capacity,
          children: React.createElement(Fixture, { scope }),
        }),
      );
      expect(html).toContain(
        'data-limit="' +
          (scope === "operations" && capacity === 5 ? 5 : 101) +
          '"',
      );
      expect(html).toContain('type="number"');
      expect(html).toContain('min="1"');
      expect(html).toContain('step="1"');
      expect(html).not.toContain(" max=");
      expect(html).not.toContain("<select");
    }
  }
});
