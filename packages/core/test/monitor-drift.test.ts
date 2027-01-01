import { expect, test } from "bun:test";
import {
  FingerprintReportSchema,
  MonitorRecordSchema,
  type MonitorTick,
  RunPlanInputSchema,
} from "@llmcheck/spec";
import { forAll, forAllAsync, type Prng } from "@llmcheck/spec/testing";
import {
  computeMonitorHeatmap,
  emptyScorecard,
  RelayAuditEngine,
  RunEventChannel,
} from "../src/index.ts";

const checkedAt = "2026-01-01T00:00:00.000Z";
const monitor = MonitorRecordSchema.parse({
  id: "monitor",
  name: "drift",
  targetName: "relay",
  targetId: null,
  model: "gpt-5",
  mode: "full-blood-drift",
  createdAt: checkedAt,
  driftAlertThreshold: 75,
});

function history(rng: Prng, trial: number): MonitorTick[] {
  return Array.from({ length: trial === 0 ? 2 : rng.int(1, 29) }, (_, i) => ({
    id: String(i),
    monitorId: monitor.id,
    checkedAt,
    latencyMs: rng.int(1, 1000),
    available: trial > 0 && rng.bool(),
    fullBloodScore: trial === 0 ? 100 : rng.int(0, 100),
    driftDetected: trial > 0 && rng.bool(),
  }));
}

test("unavailable ticks within the drift history window never change EWMA, CUSUM or alerts", async () => {
  const engine = new RelayAuditEngine({ storeOptions: { dbPath: ":memory:" } });
  try {
    const { store } = engine;
    store.getMonitorById = () => monitor;
    store.recordMonitorTick = () => {};
    store.createRun({
      id: "current",
      targetId: monitor.targetId,
      targetName: monitor.targetName,
      config: RunPlanInputSchema.parse({ models: [monitor.model] }),
      budgetLimitUsd: 1,
      caseTotal: 1,
      scorecard: emptyScorecard(),
    });
    const run = engine.getRun("current")!;
    run.status = "completed";
    const report = FingerprintReportSchema.parse({
      claimedModel: monitor.model,
      protocol: monitor.protocol,
      verdict: "likely_genuine",
      confidence: 1,
      authenticityScore: 80,
      fullBloodScore: 80,
    });
    run.fingerprintReports = [report];
    store.getRunDetail = () => run;
    const events = new RunEventChannel();
    events.close();
    engine.startRun = async () => ({
      runId: run.id,
      done: Promise.resolve(run),
      events: events.subscribe(),
      subscribeFrom: () => events.subscribe(),
      cancel: async () => {},
    });
    const evaluate = async (ticks: MonitorTick[]) => {
      store.getRecentTicks = () => ticks;
      const tick = await engine.runMonitorTick(monitor.id);
      expect(tick?.available).toBe(true);
      const { ewmaScore, cusumNeg, driftDetected, errorCode } = tick!;
      return { ewmaScore, cusumNeg, driftDetected, errorCode };
    };
    await forAllAsync({ seed: 0x347 }, async (rng, trial) => {
      const ticks = history(rng, trial);
      report.fullBloodScore = trial === 0 ? 80 : rng.int(0, 100);
      const expected = await evaluate(ticks.filter((t) => t.available));
      if (trial === 0) {
        expect(expected).toMatchObject({ driftDetected: false, cusumNeg: 0 });
        const valid = ticks.map((t) => ({ ...t, available: true }));
        expect(await evaluate(valid)).toMatchObject({
          driftDetected: true,
          cusumNeg: 17,
        });
      }
      expect(await evaluate(ticks)).toEqual(expected);
    });
  } finally {
    await engine.dispose();
  }
});

test("heatmaps count outages for availability and latency but ignore their scores and drift flags", () => {
  forAll({ seed: 0x348 }, (rng, trial) => {
    const ticks = history(rng, trial);
    const range = rng.pick(["24h", "7d", "30d"] as const);
    const aggregate = (ticks: MonitorTick[]) =>
      computeMonitorHeatmap({ monitorId: monitor.id, range, ticks });
    const available = ticks.filter((t) => t.available);
    const result = aggregate(ticks);
    const expected = aggregate(available);
    expect(result.overallAvailability).toBe(
      Math.round((available.length / ticks.length) * 10000) / 10000,
    );
    expect(result.totalChecks).toBe(ticks.length);
    expect(result.buckets[0]?.availableChecks).toBe(available.length);
    expect(result.buckets[0]?.p95LatencyMs).toBeDefined();
    expect(result.overallFullBloodRate).toBe(expected.overallFullBloodRate);
    expect(result.driftStatus).toBe(expected.driftStatus);
    expect(result.buckets[0]?.avgFullBloodScore).toBe(
      expected.buckets[0]?.avgFullBloodScore,
    );
    expect(result.buckets[0]?.driftAlerts).toBe(
      expected.buckets[0]?.driftAlerts,
    );
  });
});
