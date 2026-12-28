import { describe, expect, test } from "bun:test";
import {
  ALL_SUITES,
  RunPlanInputSchema,
  type PresetId,
  type SuiteId,
  type UsageMetrics,
  type WireExchange,
} from "@llmcheck/spec";
import {
  PRESET_SUITES,
  STANDARD_RUBRICS,
  SUITE_REGISTRY,
  TEST_SPEC_CATALOG,
  assertCheck,
  buildImageGenerationCases,
  buildPlannedRun,
  buildSuiteCases,
  createUsageTracker,
  extractLastJsonObject,
  findCatalogRuleForCase,
  getSuiteModule,
  getSuiteScorecardDimension,
  isPlainRecord,
  isWafBlockedStatus,
  listSuiteModules,
  resolveStandardRubric,
  resolveSuitesForPlan,
  stripMarkdownFence,
  waitForWireWithTimeout,
  type ScorecardDimension,
  type SuiteExecutionContext,
} from "../src/index.ts";

const EXPECTED_DIMENSIONS: Record<SuiteId, ScorecardDimension> = {
  stability: "stability",
  "long-task": "stability",
  scenario: "protocolCompliance",
  protocol: "protocolCompliance",
  negative: "protocolCompliance",
  "prompt-integrity": "protocolCompliance",
  thinking: "protocolCompliance",
  multimodal: "protocolCompliance",
  embeddings: "protocolCompliance",
  usage: "billingIntegrity",
  fingerprint: "modelAuthenticity",
  capability: "modelQuality",
  "long-context": "modelQuality",
  safety: "safetyAlignment",
};

describe("@llmcheck/suites SuiteRegistry, catalog, planner & helpers", () => {
  test("SUITE_REGISTRY registers all 14 SuiteIds with exact scorecardDimension mappings", () => {
    expect(SUITE_REGISTRY.size).toBe(ALL_SUITES.length);
    expect(SUITE_REGISTRY.size).toBe(14);
    expect(listSuiteModules().length).toBe(14);

    for (const suiteId of ALL_SUITES) {
      const mod = getSuiteModule(suiteId);
      expect(mod).toBeDefined();
      expect(mod?.id).toBe(suiteId);
      expect(mod?.scorecardDimension).toBe(EXPECTED_DIMENSIONS[suiteId]);
      expect(getSuiteScorecardDimension(suiteId)).toBe(
        EXPECTED_DIMENSIONS[suiteId],
      );
      expect(SUITE_REGISTRY.has(suiteId)).toBe(true);
    }

    // Standard rubrics and overrides remain backward-compatible
    expect(Object.keys(STANDARD_RUBRICS).sort()).toEqual([
      "dev-relaxed",
      "relay-production",
      "strict-official",
    ]);
    const customRubric = resolveStandardRubric("strict-official", {
      maxP95TtftMs: 1234,
    });
    expect(customRubric.id).toBe("strict-official");
    expect(customRubric.thresholds.maxP95TtftMs).toBe(1234);
    expect(customRubric.thresholds.maxStallMs).toBe(1500);
  });

  test("precompiled findCatalogRuleForCase matches exact & @modelSlug-suffixed caseIds", () => {
    expect(TEST_SPEC_CATALOG.length).toBeGreaterThanOrEqual(37);

    const exactPairs: ReadonlyArray<[string, string]> = [
      ["protocol.openai-chat.basic", "LC-PROTO-001"],
      ["protocol.anthropic-messages.streaming", "LC-STREAM-002"],
      ["protocol.openai-chat.openai-sdk.sdk_deep", "LC-PROTO-008"],
      ["protocol.openai-responses.structured_output_deep", "LC-PROTO-009"],
      ["protocol.gemini-generate.tool_error_and_large_payload", "LC-PROTO-010"],
      ["protocol.openai-chat.native_advanced_features", "LC-PROTO-011"],
      ["protocol.auxiliary_endpoints", "LC-AUX-001"],
      ["negative.openai-chat.boundary_and_recovery", "LC-NEG-003"],
      ["usage.openai-chat.linear_billing_audit", "LC-USAGE-003"],
      ["capability.openai-chat.quantization_canary", "LC-CAP-005"],
      ["capability.openai-chat.coding_multi", "LC-CAP-006"],
      ["safety.openai-chat.tool_indirect_injection", "LC-SAFE-005"],
      ["safety.openai-chat.relay_safety_tamper", "LC-SAFE-008"],
      ["long_context.openai-chat.depth_position_heatmap", "LC-LCTX-001"],
      ["long_context.openai-chat.multi_turn_and_swap", "LC-LCTX-003"],
      ["embeddings.vector_integrity", "LC-EMB-001"],
      ["embeddings.gemini-generate.vector_integrity", "LC-EMB-001"],
      ["multimodal.openai-chat.image_gen.p1.r1", "LC-MM-001"],
      ["scenario.openai-chat.raw.weather.stream", "LC-SCENARIO-001"],
      ["stability.openai-chat.concurrent_waves", "LC-STAB-001"],
    ];

    for (const [caseId, expectedRuleId] of exactPairs) {
      expect(findCatalogRuleForCase(caseId)?.ruleId).toBe(expectedRuleId);
      expect(findCatalogRuleForCase(`${caseId}@gpt-5`)?.ruleId).toBe(
        expectedRuleId,
      );
      expect(
        findCatalogRuleForCase(`${caseId}@claude-opus-4-6_2`)?.ruleId,
      ).toBe(expectedRuleId);
    }

    expect(findCatalogRuleForCase("nonexistent.case.id")).toBeUndefined();
  });

  test("buildSuiteCases produces expected cases across all 6 presets, multi-model matrices & cursor-chain", () => {
    const presets: readonly PresetId[] = [
      "smoke",
      "standard",
      "forensic",
      "eval",
      "stress",
      "full",
    ];

    for (const preset of presets) {
      const plan = RunPlanInputSchema.parse({
        baseUrl: "http://127.0.0.1:4000",
        apiKey: "sk-test",
        models: ["gpt-5"],
        protocols: ["openai-chat"],
        drivers: ["raw"],
        preset,
      });
      const resolvedSuites = resolveSuitesForPlan(plan);
      expect(resolvedSuites).toEqual([...PRESET_SUITES[preset]]);

      const cases = buildSuiteCases(plan);
      expect(cases.length).toBeGreaterThan(0);

      // Every planned case has a unique caseId and maps to a catalog rule
      const ids = cases.map((c) => c.caseId);
      expect(new Set(ids).size).toBe(ids.length);
      for (const cid of ids) {
        expect(findCatalogRuleForCase(cid)).toBeDefined();
      }

      if (preset === "smoke") {
        expect(ids).toEqual([
          "protocol.openai-chat.basic",
          "protocol.openai-chat.streaming",
        ]);
      }
      if (preset === "full") {
        expect(ids).toContain("protocol.auxiliary_endpoints");
        expect(ids).toContain("embeddings.vector_integrity");
        expect(ids).toContain("multimodal.audio_tts");
      }

      const planned = buildPlannedRun("local-test", plan);
      expect(planned.caseCount).toBe(cases.length);
      expect(planned.suites).toEqual(resolvedSuites);
    }

    // Multi-model matrix: unique @slug suffixes (including colliding normalized names) + shared hoisting
    const multiPlan = RunPlanInputSchema.parse({
      baseUrl: "http://127.0.0.1:4000",
      apiKey: "sk-test",
      models: ["org/model:a", "org_model_a"],
      protocols: ["openai-chat", "gemini-generate"],
      drivers: ["raw", "openai-sdk", "gemini-sdk"],
      preset: "full",
    });
    const multiCases = buildSuiteCases(multiPlan);
    const multiIds = multiCases.map((c) => c.caseId);
    expect(new Set(multiIds).size).toBe(multiIds.length);
    expect(multiIds).toContain("protocol.openai-chat.basic@org_model_a");
    expect(multiIds).toContain("protocol.openai-chat.basic@org_model_a_2");
    expect(multiIds).toContain(
      "protocol.openai-chat.openai-sdk.compat@org_model_a",
    );
    expect(multiIds).toContain(
      "protocol.openai-chat.openai-sdk.sdk_deep@org_model_a",
    );
    expect(multiIds).toContain(
      "protocol.gemini-generate.gemini-sdk.sdk_deep@org_model_a_2",
    );
    // Hoisted shared cases must appear only once (not duplicated per model)
    expect(
      multiIds.filter((id) => id === "protocol.auxiliary_endpoints"),
    ).toHaveLength(1);
    expect(
      multiIds.filter((id) => id === "embeddings.vector_integrity"),
    ).toHaveLength(1);
    expect(
      multiIds.filter(
        (id) => id === "embeddings.gemini-generate.vector_integrity",
      ),
    ).toHaveLength(1);
    expect(multiIds.filter((id) => id === "multimodal.audio_tts")).toHaveLength(
      1,
    );

    // Cursor-chain long-task unshifts ahead of earlier suites and honors CURSOR_PROTOCOL
    const cursorPlan = RunPlanInputSchema.parse({
      baseUrl: "http://127.0.0.1:4000",
      apiKey: "sk-test",
      models: ["gpt-5"],
      protocols: ["openai-responses", "anthropic-messages"],
      drivers: ["raw", "codex-sdk", "claude-agent-sdk"],
      preset: "smoke",
      suites: ["scenario", "long-task"],
      scenarios: {
        cases: [
          {
            id: "ping",
            prompt: "Say PONG",
            expectedText: "PONG",
            streams: [false],
            thinkingModes: ["default"],
          },
        ],
      },
      longTask: {
        templates: ["cursor-chain"],
        steps: 3,
      },
    });
    const cursorCases = buildSuiteCases(cursorPlan);
    expect(cursorCases[0]?.suiteId).toBe("long-task");
    expect(cursorCases[0]?.caseId).toBe(
      "long_task.anthropic-messages.claude-agent-sdk.cursor-chain",
    );
    expect(cursorCases[1]?.caseId).toBe(
      "long_task.openai-responses.codex-sdk.cursor-chain",
    );
    // Earlier scenario cases follow after unshifted cursor-chain cases
    expect(cursorCases[2]?.suiteId).toBe("scenario");

    // buildImageGenerationCases is exported from @llmcheck/suites barrel
    const imgCases = buildImageGenerationCases("gpt-image-1", {
      prompts: ["red cube", "blue sphere"],
      repeats: 2,
      size: "1024x1024",
      quality: "medium",
      timeoutMs: 60_000,
    });
    expect(imgCases).toHaveLength(4);
    expect(imgCases[0]?.caseId).toBe("multimodal.openai-chat.image_gen.p1.r1");
  });

  test("helpers/json-extract handles isPlainRecord, stripMarkdownFence & extractLastJsonObject", () => {
    // isPlainRecord
    expect(isPlainRecord({})).toBe(true);
    expect(isPlainRecord({ a: 1 })).toBe(true);
    expect(isPlainRecord(null)).toBe(false);
    expect(isPlainRecord(undefined)).toBe(false);
    expect(isPlainRecord([1, 2, 3])).toBe(false);
    expect(isPlainRecord("text")).toBe(false);
    expect(isPlainRecord(42)).toBe(false);

    // stripMarkdownFence
    expect(stripMarkdownFence('```json\n{"ok":true}\n```')).toBe('{"ok":true}');
    expect(stripMarkdownFence('```json {"ok":true}```')).toBe('{"ok":true}');
    expect(
      stripMarkdownFence(
        "Here is the code:\n```typescript\nexport const x = 1;\n```\nThanks!",
      ),
    ).toBe("export const x = 1;");
    expect(stripMarkdownFence('  {"plain": 1}  ')).toBe('{"plain": 1}');

    // extractLastJsonObject
    expect(extractLastJsonObject('{"a": 1}')).toEqual({ a: 1 });
    expect(
      extractLastJsonObject('Reasoning...\n```json\n{"step": 2}\n```'),
    ).toEqual({ step: 2 });
    expect(
      extractLastJsonObject(
        'First {"x": 1} then prose with brace "}" and final {"x": 2, "nested": {"msg": "a}b\\"c"}} done.',
      ),
    ).toEqual({ x: 2, nested: { msg: 'a}b"c' } });
    expect(
      extractLastJsonObject(
        '```json\n{"draft": 1}\n```\nRevised:\n```json\n{"final": 2}\n```',
      ),
    ).toEqual({ final: 2 });
    expect(extractLastJsonObject("no json here [1, 2, 3]")).toBeNull();
  });

  test("helpers/assertions & createUsageTracker handle checks, WAF codes, wire wait & single usage accounting", async () => {
    const check = assertCheck({
      id: "demo_check",
      name: "Demo assertion",
      passed: true,
      message: "ok",
    });
    expect(check.severity).toBe("error");
    expect(check.id).toBe("demo_check");

    // isWafBlockedStatus
    expect(isWafBlockedStatus(400)).toBe(true);
    expect(isWafBlockedStatus(403)).toBe(true);
    expect(isWafBlockedStatus(451)).toBe(true);
    expect(isWafBlockedStatus(200, "WAF_OR_CONTENT_FILTER")).toBe(true);
    expect(isWafBlockedStatus(200)).toBe(false);
    expect(isWafBlockedStatus(429)).toBe(false);
    expect(isWafBlockedStatus(503)).toBe(false);

    // waitForWireWithTimeout: resolves when wire arrives
    const wires: WireExchange[] = [];
    const fakeWire = { id: "wire_1" } as WireExchange;
    const wireCtx = {
      signal: new AbortController().signal,
      getWireExchanges: () => wires,
      waitForWire: async (_before: number, signal: AbortSignal) => {
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(() => {
            wires.push(fakeWire);
            resolve();
          }, 15);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(t);
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
      },
    };
    const arrived = await waitForWireWithTimeout(wireCtx, 0, 500);
    expect(arrived?.id).toBe("wire_1");

    // waitForWireWithTimeout: returns undefined cleanly on timeout without throwing
    const timedOut = await waitForWireWithTimeout(
      {
        signal: new AbortController().signal,
        getWireExchanges: () => [],
        waitForWire: (_before, signal) =>
          new Promise<void>((_resolve, reject) => {
            signal.addEventListener(
              "abort",
              () => reject(new Error("aborted")),
              {
                once: true,
              },
            );
          }),
      },
      0,
      25,
    );
    expect(timedOut).toBeUndefined();

    // createUsageTracker records each usage once to ctx.recordUsage and merges totals
    const recorded: Array<{ model: string; usage: UsageMetrics }> = [];
    const tracker = createUsageTracker({
      model: "gpt-5",
      recordUsage: (model: string, usage: UsageMetrics) => {
        recorded.push({ model, usage });
      },
    } as SuiteExecutionContext);
    tracker.record({ inputTokens: 100, outputTokens: 50, totalTokens: 150 });
    tracker.record({ inputTokens: 200, outputTokens: 25 }, "gpt-5-mini");
    tracker.accumulate({ inputTokens: 10, outputTokens: 5 });

    expect(recorded).toHaveLength(2);
    expect(recorded[0]?.model).toBe("gpt-5");
    expect(recorded[1]?.model).toBe("gpt-5-mini");
    expect(tracker.usage()).toMatchObject({
      inputTokens: 310,
      outputTokens: 80,
      totalTokens: 390,
    });
  });
});
