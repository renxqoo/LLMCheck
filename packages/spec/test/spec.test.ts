import { describe, expect, test } from "bun:test";
import {
  ALL_PROTOCOLS,
  ALL_SUITES,
  BaselineCreateInputSchema,
  CaseTrajectoryArtifactSchema,
  ChannelRecommendationSchema,
  ChannelReportSchema,
  CheckSampleSchema,
  DetectorCheckInputSchema,
  DriverAvailabilitySchema,
  ErrorDiagnosticSchema,
  HealthResponseSchema,
  LatencyWaterfallSchema,
  MonitorHeatmapRangeSchema,
  LLMCheckError,
  LLMCheckErrorCodeSchema,
  ReportExportFormatSchema,
  RunBudgetSchema,
  RunPlanInputSchema,
  RunRequestSchema,
  RunSummarySchema,
  StandardRubricSchema,
  TargetCreateInputSchema,
  TokenizerSyncInputSchema,
} from "../src/index.ts";

describe("@llmcheck/spec contracts", () => {
  test("validates target creation and rejects invalid names", () => {
    const valid = TargetCreateInputSchema.parse({
      name: "vendor-a_1",
      baseUrl: "https://relay.example.com",
      apiKeyRef: "env:VENDOR_A_KEY",
      protocols: ["openai-chat", "anthropic-messages"],
    });
    expect(valid.protocols).toEqual(["openai-chat", "anthropic-messages"]);

    expect(() =>
      TargetCreateInputSchema.parse({
        name: "bad name with spaces",
        baseUrl: "https://relay.example.com",
        apiKeyRef: "env:KEY",
      }),
    ).toThrow();
  });

  test("applies sensible defaults to RunPlanInput", () => {
    const parsed = RunPlanInputSchema.parse({
      baseUrl: "https://relay.example.com",
      models: ["gpt-5"],
    });
    expect(parsed.protocols).toEqual(["openai-chat"]);
    expect(parsed.drivers).toEqual(["raw"]);
    expect(parsed.preset).toBe("standard");
    expect(parsed.concurrency).toBe(3);
    expect(ALL_PROTOCOLS.length).toBe(4);
    expect(ALL_SUITES.length).toBe(14);
    expect(ALL_SUITES).toContain("long-context");

    const defaultBudget = RunBudgetSchema.parse({});
    expect(defaultBudget.maxUsd).toBe(1.0);
    expect(defaultBudget.maxTokens).toBeUndefined();
    expect(defaultBudget.timeoutMs).toBeUndefined();

    const explicitBudget = RunBudgetSchema.parse({
      maxUsd: 2.5,
      maxTokens: 120_000,
      timeoutMs: 60_000,
    });
    expect(explicitBudget).toEqual({
      maxUsd: 2.5,
      maxTokens: 120_000,
      timeoutMs: 60_000,
    });
  });

  test("invalid or unsupported scenario plans are rejected before launch", () => {
    const item = { id: "answer", prompt: "Hello", expectedText: "OK" };
    const plan = { models: ["demo"], scenarios: { cases: [item] } };
    expect(RunPlanInputSchema.parse(plan).scenarios?.cases[0]?.streams).toEqual(
      [false],
    );
    for (const invalid of [
      { suites: ["scenario"], scenarios: undefined },
      { scenarios: { cases: [item, item] } },
      {
        scenarios: {
          cases: [
            {
              ...item,
              calls: [{ name: "unknown", arguments: {}, output: "1" }],
            },
          ],
        },
      },
      { scenarios: { cases: [{ ...item, streams: [false, false] }] } },
      { scenarios: { cases: [{ ...item, expectedText: "{{code}}" }] } },
      { drivers: ["pi-agent"] },
      { protocols: ["gemini-generate"], drivers: ["openai-sdk"] },
      {
        scenarios: {
          cases: [{ ...item, thinkingModes: ["enabled", "enabled"] }],
        },
      },
      {
        scenarios: { cases: [{ ...item, protocols: ["anthropic-messages"] }] },
      },
      { scenarios: { cases: [{ ...item, expectedText: "{{receipt}}" }] } },
      { crossProtocolMatrix: true },
      { suites: ["protocol"] },
      { modelParams: { extraBody: { stream: false } } },
      {
        protocols: ["openai-chat", "anthropic-messages"],
        drivers: ["openai-sdk"],
      },
      {
        protocols: ["openai-chat"],
        drivers: ["anthropic-sdk"],
      },
      {
        protocols: ["anthropic-messages"],
        drivers: ["gemini-sdk"],
      },
    ])
      expect(
        RunPlanInputSchema.safeParse({ ...plan, ...invalid }).success,
      ).toBe(false);

    // All three official Core SDKs are valid on their compatible protocols
    for (const valid of [
      { protocols: ["anthropic-messages"], drivers: ["anthropic-sdk"] },
      { protocols: ["gemini-generate"], drivers: ["gemini-sdk"] },
      {
        protocols: [
          "openai-chat",
          "openai-responses",
          "anthropic-messages",
          "gemini-generate",
        ],
        drivers: ["openai-sdk", "anthropic-sdk", "gemini-sdk"],
      },
    ])
      expect(RunPlanInputSchema.safeParse({ ...plan, ...valid }).success).toBe(
        true,
      );
  });

  test("validates white-box diagnostics, latency waterfall, rubric, and trajectory artifact schemas", () => {
    const diag = ErrorDiagnosticSchema.parse({
      stage: "http_headers",
      category: "RATE_LIMITED",
      owner: "relay_gateway",
      statusCode: 429,
      why: "Too many requests",
      remediation: "Back off",
      rateLimit: { retryAfterSec: 12, remainingRequests: 0 },
    });
    expect(diag.rateLimit?.retryAfterSec).toBe(12);

    const wf = LatencyWaterfallSchema.parse({
      ttfbMs: 40,
      ttftMs: 55,
      ttfrMs: 55,
      ttfcMs: 120,
      thinkingDurationMs: 65,
      decodeDurationMs: 200,
      totalMs: 320,
      decodeTps: 80,
      fakeStreamingDetected: false,
    });
    expect(wf.thinkingDurationMs).toBe(65);

    const rubric = StandardRubricSchema.parse({
      id: "strict-official",
      version: "1.0.0",
      name: "Strict",
      description: "Strict rubric",
      thresholds: {
        maxP95TtftMs: 2000,
        maxStallMs: 1500,
        maxUsageInputDriftRatio: 0.15,
        maxUsageOutputDriftRatio: 0.2,
        maxHiddenSystemTokens: 30,
        minCacheSpeedupRatio: 1.15,
        maxJsdSameModel: 0.25,
        minSlaAvailability: 0.99,
        minContextLinearityR2: 0.95,
        maxAudioCer: 0.15,
      },
      scoreWeights: {
        stability: 0.25,
        protocolCompliance: 0.3,
        billingIntegrity: 0.2,
        modelAuthenticity: 0.25,
      },
    });
    expect(rubric.thresholds.maxHiddenSystemTokens).toBe(30);

    const art = CaseTrajectoryArtifactSchema.parse({
      runId: "run_1",
      caseId: "long_task.openai-chat.raw.repo-bugfix",
      template: "repo-bugfix",
      driver: "raw",
      protocol: "openai-chat",
      model: "gpt-5",
      turns: [],
      fileDiffs: [
        { path: "src/math.ts", status: "modified", afterPreview: "ok" },
      ],
      objectivePassed: true,
      createdAt: new Date().toISOString(),
    });
    expect(art.fileDiffs.length).toBe(1);
  });

  test("maps LLMCheckError codes to expected HTTP status codes", () => {
    const budgetErr = new LLMCheckError("BUDGET_EXCEEDED", "Limit hit", {
      details: { limit: 0.5 },
    });
    expect(budgetErr.statusCode).toBe(422);
    expect(budgetErr.toJSON().error.code).toBe("BUDGET_EXCEEDED");

    const notFound = new LLMCheckError("TARGET_NOT_FOUND", "Missing target");
    expect(notFound.statusCode).toBe(404);

    const genericNotFound = new LLMCheckError("NOT_FOUND", "Unknown route");
    expect(genericNotFound.statusCode).toBe(404);

    // Every error code in LLMCheckErrorCodeSchema maps to a valid HTTP status
    for (const code of LLMCheckErrorCodeSchema.options) {
      const err = new LLMCheckError(code, `err:${code}`);
      expect(err.statusCode).toBeGreaterThanOrEqual(400);
      expect(err.statusCode).toBeLessThan(600);
    }
  });

  test("validates newly added server/detector/monitor/acceptance contracts while remaining backward-compatible", () => {
    // StandardRubricSchema supports optional modelQuality and safetyAlignment weights
    const rubricWithV3Weights = StandardRubricSchema.parse({
      id: "relay-production",
      version: "2.0.0",
      name: "V3 Production",
      description: "Includes quality & safety weights",
      thresholds: {
        maxP95TtftMs: 2500,
        maxStallMs: 2000,
        maxUsageInputDriftRatio: 0.2,
        maxUsageOutputDriftRatio: 0.2,
        maxHiddenSystemTokens: 50,
        minCacheSpeedupRatio: 1.1,
        maxJsdSameModel: 0.3,
        minSlaAvailability: 0.98,
        minContextLinearityR2: 0.9,
        maxAudioCer: 0.2,
      },
      scoreWeights: {
        stability: 0.2,
        protocolCompliance: 0.25,
        billingIntegrity: 0.15,
        modelAuthenticity: 0.2,
        modelQuality: 0.1,
        safetyAlignment: 0.1,
      },
    });
    expect(rubricWithV3Weights.scoreWeights.modelQuality).toBe(0.1);
    expect(rubricWithV3Weights.scoreWeights.safetyAlignment).toBe(0.1);

    // DetectorCheckInputSchema & TokenizerSyncInputSchema
    const checkInput = DetectorCheckInputSchema.parse({
      claimedModel: "gpt-5",
      baseUrl: "https://relay.example.com",
      apiKey: "sk-test",
    });
    expect(checkInput.protocol).toBe("openai-chat");
    expect(checkInput.mode).toBe("standard");
    expect(checkInput.includeAbilityQuickCheck).toBe(false);

    const tokSync = TokenizerSyncInputSchema.parse({
      slugs: ["deepseek", "gemma"],
      mirrorBaseUrl: "https://mirror.example.com",
    });
    expect(tokSync.slugs).toEqual(["deepseek", "gemma"]);

    // BaselineCreateInputSchema, ReportExportFormatSchema, DriverAvailabilitySchema, HealthResponseSchema
    expect(
      BaselineCreateInputSchema.parse({
        name: " gold-1 ",
        runId: " run_123 ",
      }),
    ).toEqual({ name: "gold-1", runId: "run_123" });
    expect(() =>
      BaselineCreateInputSchema.parse({ name: "   ", runId: "run_1" }),
    ).toThrow();

    for (const fmt of ["md", "html", "junit", "json"] as const) {
      expect(ReportExportFormatSchema.parse(fmt)).toBe(fmt);
    }
    expect(ReportExportFormatSchema.safeParse("pdf").success).toBe(false);

    const drv = DriverAvailabilitySchema.parse({
      id: "openai-sdk",
      kind: "core-sdk",
      available: true,
      version: "5.0.0",
      supportedProtocols: ["openai-chat", "openai-responses"],
    });
    expect(drv.available).toBe(true);

    const health = HealthResponseSchema.parse({
      status: "ok",
      version: "0.1.0",
      bunVersion: "1.2.0",
      authRequired: false,
      targets: 2,
      monitors: 1,
      fingerprintProfiles: 9,
      availableDrivers: ["raw", "openai-sdk"],
    });
    expect(health.availableDrivers).toEqual(["raw", "openai-sdk"]);

    // RunSummarySchema accepts optional gateFailureCodes
    const summary = RunSummarySchema.parse({
      id: "run_1",
      targetName: "relay-a",
      preset: "smoke",
      models: ["gpt-5"],
      protocols: ["openai-chat"],
      suites: ["protocol"],
      status: "completed",
      budgetLimitUsd: 1,
      estimatedCostUsd: 0.01,
      totalInputTokens: 100,
      totalOutputTokens: 50,
      caseTotal: 1,
      casePassed: 1,
      caseFailed: 0,
      caseWarned: 0,
      scorecard: {
        overall: 100,
        grade: "A",
        stability: { score: 100, testedCount: 1, passedCount: 1 },
        protocolCompliance: { score: 100, testedCount: 1, passedCount: 1 },
        billingIntegrity: { score: 100, testedCount: 0, passedCount: 0 },
        modelAuthenticity: { score: 100, testedCount: 0, passedCount: 0 },
      },
      gateFailureCodes: ["TAMPERED_MODEL"],
      startedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
    });
    expect(summary.gateFailureCodes).toEqual(["TAMPERED_MODEL"]);

    // MonitorHeatmapRangeSchema
    for (const range of ["24h", "7d", "30d"] as const) {
      expect(MonitorHeatmapRangeSchema.parse(range)).toBe(range);
    }
    expect(MonitorHeatmapRangeSchema.safeParse("90d").success).toBe(false);

    // Acceptance Zod schemas (CheckSample, ChannelRecommendation, ChannelReport) with optional reasonCode
    const sample = CheckSampleSchema.parse({
      channel: "relay-a",
      model: "gpt-5",
      round: 1,
      state: "completed",
      passed: 2,
      total: 2,
      warnings: 0,
      failures: 0,
      usd: 0.02,
      reasonCode: "OK",
      agents: [],
    });
    const rec = ChannelRecommendationSchema.parse({
      channel: "relay-a",
      model: "gpt-5",
      verdict: "primary",
      reason: "All rounds passed",
      reasonCode: "PRIMARY_FASTEST",
      passed: 6,
      total: 6,
      rounds: 3,
      usd: 0.06,
    });
    const report = ChannelReportSchema.parse({
      id: "chk_1",
      status: "completed",
      createdAt: new Date().toISOString(),
      level: "standard",
      rounds: 3,
      samples: [sample],
      rankings: [rec],
    });
    expect(report.rankings[0]?.reasonCode).toBe("PRIMARY_FASTEST");
  });
});

test("inline scenarios and saved cases apply the same effective matrix and tool validation", () => {
  for (const [scenario, valid] of [
    [
      {
        matrix: { maxTokens: [1, 2, 3, 4, 5] },
        streams: [false, true],
        thinkingModes: ["default", "enabled", "disabled"],
      },
      false,
    ],
    [
      {
        matrix: { maxTokens: [1, 2, 3, 4] },
        streams: [false, true],
        thinkingModes: ["default", "enabled", "disabled"],
      },
      true,
    ],
    [
      {
        toolChoice: "none",
        calls: [{ name: "test", arguments: {}, output: "ok" }],
      },
      false,
    ],
    [{ aiReview: { rubric: "quality" } }, false],
    [{ aiReview: { judge: { mode: "self" }, rubric: "quality" } }, true],
  ] as const) {
    for (const field of ["testSet", "scenarios"]) {
      const input = {
        models: ["m"],
        [field]: {
          tools: [{ name: "test", description: "test", parameters: {} }],
          cases: [{ id: "case", prompt: "ping", ...scenario }],
        },
      };
      expect(
        RunRequestSchema.safeParse(input).success,
        JSON.stringify(input),
      ).toBe(valid);
    }
  }
});

test("scenario validation uses effective protocol, thinking mode, tool choice and token caps", () => {
  const tool = { name: "read", description: "Read", parameters: {} };
  const calls = [{ name: "read", arguments: {}, output: "ok" }];
  for (const toolChoice of ["named", "required", "auto"]) {
    for (const [model, forcedAllowed] of [
      ["claude-sonnet-4-5", false],
      ["claude-opus-5", true],
      ["claude-sonnet-5-6", false],
    ] as const) {
      for (const thinkingMode of ["enabled", "disabled"]) {
        const blocked =
          toolChoice !== "auto" &&
          (model === "claude-sonnet-5-6" ||
            (!forcedAllowed && thinkingMode === "enabled"));
        const cases = [
          {
            id: "a",
            prompt: "ok",
            toolChoice,
            calls,
            matrix: { variants: [{ id: "t", thinkingMode }] },
          },
        ];
        expect(
          RunPlanInputSchema.safeParse({
            models: [model],
            protocols: ["anthropic-messages"],
            scenarios: { tools: [tool], cases },
          }).success,
        ).toBe(!blocked);
      }
    }
  }
  for (const protocol of ["openai-chat", "openai-responses"]) {
    for (const limit of [1, 15, 16, 17]) {
      const cases = [{ id: "a", prompt: "ok", matrix: { maxTokens: [limit] } }];
      expect(
        RunPlanInputSchema.safeParse({
          models: ["m"],
          protocols: [protocol],
          scenarios: { cases },
        }).success,
      ).toBe(protocol === "openai-chat" || limit >= 16);
    }
  }
});

test("inline scenarios cannot be shadowed by a TestSet or bypass plan constraints with nested extraBody", () => {
  const item = { id: "sample", prompt: "go" };
  const plan = { models: ["m"], scenarios: { cases: [item] } };
  for (const other of [
    { testSetName: "x" },
    { testSetId: "x" },
    { testSet: { cases: [item] } },
  ]) {
    expect(RunPlanInputSchema.safeParse({ ...plan, ...other }).success).toBe(
      false,
    );
  }
  for (const extraBody of [
    { stream: true },
    { model: "other" },
    { max_tokens: 1 },
  ]) {
    const modelParams = { extraBody };
    for (const patch of [
      { modelParams },
      { matrix: { variants: [{ id: "v", modelParams }] } },
    ]) {
      expect(
        RunPlanInputSchema.safeParse({
          ...plan,
          scenarios: { cases: [{ ...item, ...patch }] },
        }).success,
      ).toBe(false);
    }
  }
});

test("TestSet inputs stay sparse until resolution and cannot select two definitions", () => {
  const models = ["m"];
  const testSet = { cases: [{ id: "a", prompt: "Hello" }] };
  const testSetSnapshot = {
    id: "s",
    name: "set",
    title: "Set",
    definition: testSet,
  };
  for (const source of [
    { testSetId: "s" },
    { testSetName: "set" },
    { testSet },
  ]) {
    const request = RunRequestSchema.parse({
      models,
      ...source,
      budget: { maxTokens: 42 },
      thinking: { budgetTokens: 1024 },
    });
    expect(request.protocols).toBeUndefined();
    expect(request.budget).toEqual({ maxTokens: 42 });
    expect(request.thinking).toEqual({ budgetTokens: 1024 });
    expect(RunPlanInputSchema.safeParse(request).success).toBe(false);
    expect(
      RunRequestSchema.safeParse({ ...request, scenarios: testSet }).success,
    ).toBe(false);
  }
  for (const mixed of [
    { testSet, testSetId: "s" },
    { testSet, testSetName: "set" },
    { testSet, testSetSnapshot },
    { testSetSnapshot, testSetName: "other" },
    { testSetSnapshot, testSetId: "other" },
  ]) {
    expect(RunRequestSchema.safeParse({ models, ...mixed }).success).toBe(
      false,
    );
  }
  expect(
    RunPlanInputSchema.safeParse({
      models,
      testSetSnapshot,
      testSetId: "s",
      testSetName: "set",
    }).success,
  ).toBe(true);
});
