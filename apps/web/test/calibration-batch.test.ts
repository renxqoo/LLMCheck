import { expect, spyOn, test } from "bun:test";
import {
  DEFAULT_CONCURRENCY,
  MAX_CONCURRENCY,
  type CalibrateInput,
} from "@llmcheck/spec";
import { api } from "../src/api/index.ts";
import { runCalibrationBatch } from "../src/features/targets/CalibrateBaselineCard.tsx";
import { buildRunConnection } from "../src/shared/utils/runConnection.ts";

const target = {
  name: "fixture",
  id: "tgt_test",
  updatedAt: "2027-01-01T00:00:00.000Z",
};
const settings = {
  ...buildRunConnection(
    { targetName: target.name, baseUrl: "", apiKey: "" },
    target,
  ),
  protocol: "openai-chat",
  samplesPerCell: 5,
  family: "",
} as const;

function startFixture(requests: CalibrateInput[]) {
  return spyOn(api, "startCalibrationJob").mockImplementation(async (input) => {
    requests.push(input);
    if (input.modelId === "reject") throw new Error("No capacity");
    return {
      job: {
        ...input,
        id: input.modelId,
        endpointLabel: target.name,
        status: "running",
        createdAt: target.updatedAt,
        startedAt: target.updatedAt,
        durationMs: 0,
        totalProbes: 10,
        completedProbes: 0,
        okProbes: 0,
        failedProbes: 0,
        stages: [],
        signals: [],
      },
    };
  });
}

test("calibration holds slots through job completion and isolates per-model errors and family overrides", async () => {
  const models = [
    "gemini-4-argon",
    "claude-opus-4-6",
    "gpt-5",
    "reject",
    "deepseek-r1",
    "qwen-3-max",
  ];
  const families = [
    "google-gemini",
    "anthropic-claude",
    "openai-gpt",
    "custom",
    "deepseek",
    "alibaba-qwen",
  ];
  const requests: CalibrateInput[] = [];
  const fixture = startFixture(requests);
  try {
    for (const family of ["", "  mine  "]) {
      for (const offset of [0, 1, 3]) {
        requests.length = 0;
        const order = models.slice(offset).concat(models.slice(0, offset));
        let active = 0;
        let maxActive = 0;
        const rejected: string[] = [];
        await runCalibrationBatch(
          [...order, ...order],
          { ...settings, family },
          {
            signal: new AbortController().signal,
            concurrency: DEFAULT_CONCURRENCY,
          },
          async () => {
            maxActive = Math.max(++active, maxActive);
            await Bun.sleep(1);
            active--;
          },
          (model) => rejected.push(model),
        );
        expect(maxActive).toBe(DEFAULT_CONCURRENCY);
        expect(active).toBe(0);
        expect(rejected).toEqual(["reject"]);
        expect(requests.map((r) => r.modelId)).toEqual(order);
        for (const request of requests) {
          expect(request).toEqual({
            ...settings,
            modelId: request.modelId,
            family: family.trim() || families[models.indexOf(request.modelId)]!,
          });
        }
      }
    }
  } finally {
    fixture.mockRestore();
  }
});

test("stopping the calibration queue does not submit the pending models", async () => {
  const requests: CalibrateInput[] = [];
  const fixture = startFixture(requests);
  try {
    const models = Array.from(
      { length: MAX_CONCURRENCY + 1 },
      (_, idx) => "model-" + idx,
    );
    for (let concurrency = 1; concurrency <= MAX_CONCURRENCY; concurrency++) {
      requests.length = 0;
      const ac = new AbortController();
      await runCalibrationBatch(
        models,
        settings,
        { signal: ac.signal, concurrency },
        async () => {
          ac.abort();
        },
        () => {
          throw new Error("Unexpected rejection");
        },
      );
      expect(requests.map((r) => r.modelId)).toEqual(
        models.slice(0, concurrency),
      );
      await runCalibrationBatch(
        models,
        settings,
        { signal: ac.signal, concurrency },
        async () => {},
        () => {
          throw new Error("Unexpected rejection");
        },
      );
      expect(requests).toHaveLength(concurrency);
    }
  } finally {
    fixture.mockRestore();
  }
});

test("a multiplexed calibration stream isolates missing jobs and drops replayed completions", async () => {
  const frame = (id: string, type: string, status: string) =>
    `event: ${type}\ndata: ${JSON.stringify({ type, job: { id, status } })}\n\n`;
  const absent =
    'event: error\ndata: {"code":"CALIBRATION_NOT_FOUND","message":"gone","jobId":"gone"}\n\n';
  const first =
    frame("a", "completed", "completed") +
    absent +
    frame("b", "snapshot", "running");
  const retry = first + frame("b", "cancelled", "cancelled");
  const calls: string[] = [];
  const mock = spyOn(globalThis, "fetch");
  mock.mockImplementation(
    Object.assign(
      async (url: RequestInfo | URL) => {
        calls.push(String(url));
        return new Response(calls.length === 1 ? first : retry);
      },
      { preconnect: fetch.preconnect },
    ),
  );
  try {
    const seen: string[] = [];
    const missing: string[] = [];
    await new Promise<void>((resolve, reject) =>
      api.subscribeCalibrationJob(
        "a,b,gone,a",
        (ev) => seen.push(ev.job.id + "." + ev.type),
        resolve,
        (err, id) => {
          if (id) missing.push(id);
          else reject(err);
        },
        { maxReconnects: 1, baseDelayMs: 0 },
      ),
    );
    expect(calls).toEqual(
      Array(2).fill("/api/fingerprints/calibrations/a,b,gone/events"),
    );
    expect(seen).toEqual([
      "a.completed",
      "b.snapshot",
      "b.snapshot",
      "b.cancelled",
    ]);
    expect(missing).toEqual(["gone"]);
  } finally {
    mock.mockRestore();
  }
});
