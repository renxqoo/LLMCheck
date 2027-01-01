import {
  compactPastedSequenceOutput,
  parsePastedSequence,
} from "@llmcheck/fingerprint/sequence-input";
import { renderShareCardCanvas } from "../src/shared/ui/ShareCardModal.tsx";
import { countCaseMatrixVariants } from "@llmcheck/spec";
import {
  staleRunSummaryId,
  rerunScope,
} from "../src/shared/utils/runStatus.ts";
import { HomeView } from "../src/features/home/HomeView.tsx";
import { RunOutcomePill } from "../src/shared/ui/StatusPill.tsx";
import { parseCsvModels, toggleItem } from "../src/shared/utils/collections.ts";
import { effectiveInputTokens } from "@llmcheck/protocols/usage";
import { describe, expect, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ALL_PROTOCOLS,
  ChannelCheckSchema,
  LongTaskTemplateSchema,
  ModalityIdSchema,
  PresetIdSchema,
  RunPlanInputSchema,
  RunRequestSchema,
  RunStatusSchema,
  SequenceAnalyzeInputSchema,
  TargetCreateInputSchema,
  type MonitorHeatmap,
  type RunDetail,
  type RunEvent,
  type TargetSummary,
  type WireExchange,
} from "@llmcheck/spec";
import { ApiError } from "../src/api/client.ts";
import {
  buildUniqueCandidateLabels,
  formatFollowupReasons,
  formatForensicEvent,
  verdictAlertVariant,
} from "../src/features/detector/detectorHelpers.ts";
import {
  buildDetectorHtmlReport,
  buildDetectorMarkdownReport,
} from "../src/features/detector/detectorHistory.ts";
import {
  buildRunHtmlReport,
  buildRunMarkdownReport,
} from "../src/features/runs/runReportRenderer.ts";
import { RunVisualOverview } from "../src/features/runs/RunVisualOverview.tsx";
import {
  buildRunDiagnosticHighlights,
  buildRunRecommendation,
} from "../src/features/runs/runDiagnosisHelper.ts";
import {
  CasesDiagnosticsTab,
  cleanCaseTitle,
} from "../src/features/runs/CasesDiagnosticsTab.tsx";
import {
  computeCaseKvSummary,
  computeEnrichedRunMetrics,
  extractAgentStepTelemetry,
  resolveCaseWaterfall,
} from "../src/features/runs/runMetricsHelper.ts";
import {
  formatLanguageCode,
  formatModality,
  formatSequenceProtocol,
  formatThinkingEffort,
  localizeAbilitySummary,
  localizeDetectorEvidence,
  localizeRunText,
} from "../src/shared/i18n/formatters.ts";
import {
  buildDiscoveryConnection,
  isAutoDiscoverableUrl,
} from "../src/shared/ui/ModelDiscoveryPicker.tsx";
import { I18nProvider } from "../src/shared/i18n/index.tsx";
import {
  resolveSelectedTargetName,
  shouldAutoSelectFirstTarget,
} from "../src/shared/ui/TargetEndpointFields.tsx";
import {
  formatByteSize,
  parseDownloadFilename,
} from "../src/shared/utils/download.ts";
import { toErrorMessage } from "../src/shared/utils/errors.ts";
import { sanitizePdfTitle } from "../src/shared/utils/pdf.ts";
import {
  MAX_CHECK_CHANNELS,
  MAX_CHECK_MODELS,
  MAX_CHECK_RUNS,
  mergeSelectedModels,
  parseManualModels,
  validateChannelCheck,
  type ChannelCheckValidationInput,
} from "../src/features/channel-checks/validation.ts";
import {
  CreateMonitorCard,
  deriveMonitorTargetName,
  sanitizeTargetName,
} from "../src/features/monitors/CreateMonitorCard.tsx";
import { buildMonitorTrendBuckets } from "../src/features/monitors/MonitorTrend.tsx";
import {
  CONTEXT_DEPTHS,
  CURSOR_LONG_TASK_TEMPLATES,
  MODALITY_OPTIONS,
  PRESET_OPTIONS,
  STANDARD_LONG_TASK_TEMPLATES,
  buildRunPayload,
  createInitialWorkbenchState,
  isCursorChainActive,
  matchesCursorPreset,
  parseScenarioJson,
  workbenchReducer,
} from "../src/features/workbench/buildRunPayload.ts";
import { CheckTaskConfigCard } from "../src/features/channel-checks/CheckTaskConfigCard.tsx";
import {
  analyzeTestSetReadiness,
  buildVerdictTierPreviews,
  createBlankCustomCase,
  createStarterTestSetDraft,
  duplicateCustomCase,
  formatRuleTargetValue,
  getDefaultOperatorAndTarget,
  getImportSampleContent,
  getOperatorsForMetric,
  localizeTemplateMeta,
  parseRuleTargetInput,
} from "../src/features/testsets/testSetHelpers.ts";
import {
  createInitialCalibrationStages,
  extractProfileSignals,
  formatCalibrationStageLabel,
  redactCalibrationEndpoint,
} from "../src/features/targets/calibrationHistory.ts";
import {
  applyRunEventToLiveState,
  createInitialLiveRunState,
  formatLiveRunEvent,
  localizeStepSummary,
} from "../src/shared/live/liveRunState.ts";
import { METRIC_CATALOG } from "@llmcheck/spec";

function createValidCheckInput(
  overrides: Partial<ChannelCheckValidationInput> = {},
): ChannelCheckValidationInput {
  const saved = overrides.saved ?? [savedChannel("relay-a")];
  return {
    saved,
    targets: saved,
    testSets: overrides.testSet ? [overrides.testSet] : [],
    temporary: false,
    url: "",
    key: "",
    models: ["claude-opus-4-6"],
    manual: "",
    level: "quick",
    protocols: ["openai-chat"],
    agents: [],
    tasks: ["cursor-chain"],
    steps: 30,
    rounds: 1,
    concurrency: 3,
    maxUsd: 1,
    ...overrides,
  };
}

function savedChannel(name: string) {
  return { name, id: "tgt_a", updatedAt: "2027-01-01T00:00:00.000Z" };
}

describe("Workbench buildRunPayload & workbenchReducer", () => {
  test("option constants derive directly from @llmcheck/spec schemas without drift", () => {
    expect(PRESET_OPTIONS).toEqual(PresetIdSchema.options);
    expect(MODALITY_OPTIONS).toEqual(ModalityIdSchema.options);
    expect([
      ...CURSOR_LONG_TASK_TEMPLATES,
      ...STANDARD_LONG_TASK_TEMPLATES,
    ]).toEqual([...LongTaskTemplateSchema.options]);
  });

  function renderQuickCheck(targets: TargetSummary[]) {
    return renderToStaticMarkup(
      React.createElement(HomeView, {
        targets,
        runs: [],
        onNavigateTab: () => {},
        onOpenRun: () => {},
        onQuickRunStarted: () => {},
        onRefreshTargets: () => {},
      }),
    );
  }

  test("direct Quick Check exposes every protocol and keeps key autofill off", () => {
    const html = renderQuickCheck([]);
    for (const protocol of ALL_PROTOCOLS) {
      expect(html).toContain(`value="${protocol}"`);
    }
    expect(html.toLowerCase()).toContain('autocomplete="new-password"');
    expect(html).toContain('type="password"');
  });

  test("Quick Check submits after direct credentials and stays inline for saved channels", () => {
    const direct = renderQuickCheck([]);
    const saved = renderQuickCheck([
      {
        ...savedChannel("my relay"),
        baseUrl: "https://saved.test",
        protocols: ["openai-chat"],
        apiKeyPreview: "masked",
        headers: {},
        authOverrides: {},
        queryParams: {},
        createdAt: "2027-01-01T00:00:00.000Z",
      },
    ]);
    for (const form of [direct, saved]) {
      expect(form.match(/type="submit"/g)).toHaveLength(1);
    }
    expect(direct.indexOf('type="submit"')).toBeGreaterThan(
      direct.indexOf('type="password"'),
    );
    expect(saved).not.toContain('type="password"');
    const savedBar = saved
      .split('class="quick-check-bar"')[1]
      ?.split("</div>")[0];
    expect(savedBar).toContain('type="submit"');
  });

  test("a missing or mismatched channel cannot create an unbound run", () => {
    const state = {
      ...createInitialWorkbenchState("relay"),
      baseUrl: "https://old.test",
      apiKey: "old-key",
    };
    for (const channel of [null, savedChannel("other")]) {
      expect(() => buildRunPayload(state, null, channel)).toThrow(/channel/i);
    }
  });

  test("the models shown by the picker exactly match preset and playbook requests", () => {
    for (const sep of [",", "，", "\n", " , "]) {
      for (const targetName of ["", "relay"]) {
        const state = {
          ...createInitialWorkbenchState(targetName),
          modelsText: ["a", " a ", "b", ""].join(sep),
          baseUrl: " https://example.com ",
          apiKey: " key ",
        };
        for (const ts of [null, { name: "custom", id: "ts_a", version: 1 }]) {
          const request = buildRunPayload(
            { ...state, testSetName: ts?.name ?? "" },
            ts,
            targetName ? savedChannel(targetName) : null,
          );
          expect(request.models).toEqual(["a", "b"]);
          expect(request.apiKey).toBe(targetName ? undefined : "key");
          expect(request.baseUrl).toBe(
            targetName ? undefined : "https://example.com",
          );
          expect(RunRequestSchema.safeParse(request).success).toBe(true);
        }
      }
    }
  });

  test("cursor presets and scenario controls are composable in either order", () => {
    for (const agent of [
      "pi-agent",
      "codex-sdk",
      "claude-agent-sdk",
    ] as const) {
      const chain = workbenchReducer(
        { ...createInitialWorkbenchState("relay"), modelsText: "m" },
        {
          type: "SELECT_CURSOR_CHAIN",
          agents: [agent],
        },
      );
      const combined = workbenchReducer(chain, {
        type: "TOGGLE_SUITE",
        suite: "scenario",
      });
      for (const state of [
        combined,
        workbenchReducer(combined, { type: "APPLY_SCENARIO_OPENAI" }),
        workbenchReducer(combined, { type: "TOGGLE_SUITE", suite: "scenario" }),
      ]) {
        const payload = buildRunPayload(
          state,
          null,
          savedChannel(state.targetName),
        );
        expect(payload.drivers).toContain(agent);
        expect(RunPlanInputSchema.safeParse(payload).success).toBe(true);
      }
      for (const state of [
        workbenchReducer(chain, { type: "CLEAR_CUSTOM_SUITES" }),
        workbenchReducer(chain, {
          type: "PATCH",
          patch: { preset: "standard", customSuites: [] },
        }),
      ]) {
        expect(
          buildRunPayload(state, null, savedChannel(state.targetName)).drivers,
        ).toEqual(["raw"]);
      }
    }
  });

  test("builds valid default preset payload with saved target and shared CONTEXT_DEPTHS", () => {
    const state = {
      ...createInitialWorkbenchState("prod-relay"),
      modelsText: "m",
    };
    const payload = buildRunPayload(
      state,
      null,
      savedChannel(state.targetName),
    );

    expect(RunPlanInputSchema.safeParse(payload).success).toBe(true);
    expect(payload.targetName).toBe("prod-relay");
    expect(payload.baseUrl).toBeUndefined();
    expect(payload.apiKey).toBeUndefined();
    expect(payload.suites).toBeUndefined();
    expect(payload.scenarios).toBeUndefined();
    expect(payload.fingerprint?.contextDepths).toEqual([
      ...CONTEXT_DEPTHS.standard,
    ]);
    expect(payload.fingerprint?.depth).toBe("standard");
    expect(payload.thinking?.enabled).toBe(true);
    expect(payload.budget?.maxUsd).toBe(1);
    expect(payload.budget?.maxTokens).toBeUndefined();
    expect(payload.budget?.timeoutMs).toBeUndefined();
    expect(payload.longTask?.stepTimeoutMs).toBe(45_000);
  });

  test("builds direct endpoint payload, trims models, maps context profiles & multimodal options", () => {
    const base = createInitialWorkbenchState();
    const state = workbenchReducer(base, {
      type: "PATCH",
      patch: {
        targetName: "",
        baseUrl: "  https://relay.example.com  ",
        apiKey: "sk-test-123",
        modelsText: " gpt-5.4 , claude-opus-4-6 , ",
        preset: "forensic",
        contextProfile: "extreme",
        thinkingEffort: "none",
        modalities: ["image-vision", "audio-realtime"],
      },
    });

    const payload = buildRunPayload(state, null, null);
    expect(RunPlanInputSchema.safeParse(payload).success).toBe(true);
    expect(payload.targetName).toBeUndefined();
    expect(payload.baseUrl).toBe("https://relay.example.com");
    expect(payload.apiKey).toBe("sk-test-123");
    expect(payload.models).toEqual(["gpt-5.4", "claude-opus-4-6"]);
    expect(payload.fingerprint?.depth).toBe("forensic");
    expect(payload.fingerprint?.contextProfile).toBe("extreme");
    expect(payload.fingerprint?.contextDepths).toEqual([
      ...CONTEXT_DEPTHS.extreme,
    ]);
    expect(payload.thinking?.enabled).toBe(false);
    expect(payload.multimodal?.modalities).toEqual([
      "image-vision",
      "audio-realtime",
    ]);
  });

  test("enforces cursor-chain constraints via reducer and adjusts timeouts", () => {
    let state = {
      ...createInitialWorkbenchState("prod-relay"),
      modelsText: "m",
    };
    state = workbenchReducer(state, {
      type: "SELECT_CURSOR_CHAIN",
      agents: ["codex-sdk", "claude-agent-sdk"],
    });

    expect(isCursorChainActive(state)).toBe(true);
    expect(state.customSuites).toEqual(["long-task"]);
    expect(state.templates).toEqual(["cursor-chain"]);
    expect(state.selectedDrivers).toEqual(["codex-sdk", "claude-agent-sdk"]);
    expect(state.protocols).toEqual(["openai-responses", "anthropic-messages"]);
    expect(state.crossProtocol).toBe(false);
    expect(state.steps).toBe(30);

    // Non-cursor drivers are ignored while cursor-chain is active
    const ignored = workbenchReducer(state, {
      type: "TOGGLE_DRIVER",
      driver: "raw",
    });
    expect(ignored.selectedDrivers).toEqual(["codex-sdk", "claude-agent-sdk"]);

    // Toggling one cursor driver off updates protocol mapping; last cursor driver cannot be removed
    const oneAgent = workbenchReducer(state, {
      type: "TOGGLE_DRIVER",
      driver: "claude-agent-sdk",
    });
    expect(oneAgent.selectedDrivers).toEqual(["codex-sdk"]);
    expect(oneAgent.protocols).toEqual(["openai-responses"]);

    const stillOne = workbenchReducer(oneAgent, {
      type: "TOGGLE_DRIVER",
      driver: "codex-sdk",
    });
    expect(stillOne.selectedDrivers).toEqual(["codex-sdk"]);

    const payload = buildRunPayload(
      oneAgent,
      null,
      savedChannel(oneAgent.targetName),
    );
    expect(RunPlanInputSchema.safeParse(payload).success).toBe(true);
    expect(payload.budget?.maxUsd).toBe(1);
    expect(payload.budget?.maxTokens).toBeUndefined();
    expect(payload.budget?.timeoutMs).toBeUndefined();
    expect(payload.longTask?.stepTimeoutMs).toBe(65_000);

    // Selecting a standard template exits cursor-chain mode and restores raw driver
    const exited = workbenchReducer(oneAgent, {
      type: "TOGGLE_STANDARD_TEMPLATE",
      template: "repo-bugfix",
    });
    expect(isCursorChainActive(exited)).toBe(false);
    expect(exited.selectedDrivers).toEqual(["raw"]);
    expect(exited.templates).toEqual(["repo-bugfix"]);
  });

  test("matchesCursorPreset highlights only the exact active Cursor-Chain preset when switching", () => {
    let state = {
      ...createInitialWorkbenchState("prod-relay"),
      modelsText: "m",
    };
    state = workbenchReducer(state, {
      type: "SELECT_CURSOR_CHAIN",
      agents: ["pi-agent"],
    });
    expect(matchesCursorPreset(state, ["pi-agent"])).toBe(true);
    expect(matchesCursorPreset(state, ["codex-sdk"])).toBe(false);
    expect(
      matchesCursorPreset(state, ["codex-sdk", "claude-agent-sdk", "pi-agent"]),
    ).toBe(false);

    state = workbenchReducer(state, {
      type: "SELECT_CURSOR_CHAIN",
      agents: ["codex-sdk", "claude-agent-sdk", "pi-agent"],
    });
    expect(matchesCursorPreset(state, ["pi-agent"])).toBe(false);
    expect(
      matchesCursorPreset(state, ["codex-sdk", "claude-agent-sdk", "pi-agent"]),
    ).toBe(true);

    state = workbenchReducer(state, {
      type: "SELECT_CURSOR_CHAIN",
      agents: ["codex-sdk"],
    });
    expect(matchesCursorPreset(state, ["codex-sdk"])).toBe(true);
    expect(matchesCursorPreset(state, ["claude-agent-sdk"])).toBe(false);
    expect(state.protocols).toEqual(["openai-responses"]);

    state = workbenchReducer(state, {
      type: "SELECT_CURSOR_CHAIN",
      agents: ["claude-agent-sdk"],
    });
    expect(matchesCursorPreset(state, ["claude-agent-sdk"])).toBe(true);
    expect(matchesCursorPreset(state, ["codex-sdk"])).toBe(false);
    expect(state.protocols).toEqual(["anthropic-messages"]);
  });

  test("combines scenario suite with cursor-chain and strips cursor drivers if long-task is removed", () => {
    let state = {
      ...createInitialWorkbenchState("prod-relay"),
      modelsText: "m",
    };
    state = workbenchReducer(state, {
      type: "TOGGLE_SUITE",
      suite: "scenario",
    });
    state = workbenchReducer(state, {
      type: "SELECT_CURSOR_CHAIN",
      agents: ["pi-agent"],
    });

    expect(state.customSuites).toEqual(["scenario", "long-task"]);
    expect(state.selectedDrivers).toEqual(["raw", "pi-agent"]);
    expect(state.protocols).toEqual([...ALL_PROTOCOLS]);

    // Removing long-task drops the cursor template and filters cursor drivers
    const scenarioOnly = workbenchReducer(state, {
      type: "TOGGLE_SUITE",
      suite: "long-task",
    });
    expect(isCursorChainActive(scenarioOnly)).toBe(false);

    const payload = buildRunPayload(
      scenarioOnly,
      null,
      savedChannel(scenarioOnly.targetName),
    );
    expect(payload.longTask).toBeUndefined();
    expect(payload.drivers).toEqual(["raw"]);
    expect(payload.scenarios?.cases).toHaveLength(1);
  });

  test("parses scenario JSON cleanly and formats readable syntax and schema errors", () => {
    const valid = parseScenarioJson(
      JSON.stringify({
        cases: [{ id: "smoke", prompt: "Say OK", expectedText: "OK" }],
      }),
    );
    expect(valid.cases[0]?.id).toBe("smoke");

    expect(() => parseScenarioJson("{not valid json")).toThrow(
      /^Invalid scenario JSON:/,
    );

    expect(() => parseScenarioJson(JSON.stringify({ cases: [] }))).toThrow(
      /^Invalid scenario config: cases:/,
    );

    expect(() =>
      parseScenarioJson(JSON.stringify({ cases: [{ id: "bad" }] })),
    ).toThrow(/cases\.0\.prompt/);

    // Invalid scenario text does not throw when scenario suite is not selected
    const nonScenario = workbenchReducer(createInitialWorkbenchState("r"), {
      type: "PATCH",
      patch: { scenarioText: "{broken" },
    });
    const channel = savedChannel(nonScenario.targetName);
    expect(() => buildRunPayload(nonScenario, null, channel)).not.toThrow();

    // Selecting scenario suite triggers readable error during payload build
    const withScenario = workbenchReducer(nonScenario, {
      type: "TOGGLE_SUITE",
      suite: "scenario",
    });
    expect(() => buildRunPayload(withScenario, null, channel)).toThrow(
      /^Invalid scenario JSON:/,
    );
  });

  test("formatLiveRunEvent supports both Chinese and English SSE log formats", () => {
    const stepEv: RunEvent = {
      seq: 2,
      runId: "r1",
      timestamp: "2026-01-01T00:00:00.000Z",
      type: "step.completed",
      caseId: "lt-1",
      stepIndex: 0,
      totalSteps: 5,
      summary: "fetched cursor page 1",
      durationMs: 420,
    };
    expect(formatLiveRunEvent(stepEv, "zh")).toContain("步骤 1/5");
    expect(formatLiveRunEvent(stepEv, "en")).toContain("step 1/5");
  });
});

describe("Channel Checks validation", () => {
  test("every concurrency choice survives preview and launch without changing the pair count or budget", () => {
    const set = { name: "custom", id: "ts_a", version: 1 };
    for (const testSet of [null, set]) {
      for (const concurrency of [
        1,
        2,
        3,
        8,
        20,
        21,
        101,
        1024,
        Number.MAX_SAFE_INTEGER,
      ]) {
        const result = validateChannelCheck(
          createValidCheckInput({
            models: ["a", "b", "c", "d"],
            rounds: 2,
            maxUsd: 0.4,
            concurrency,
            testSet,
          }),
        );
        expect(result.totalRuns).toBe(8);
        expect(ChannelCheckSchema.parse(result.payload)).toMatchObject({
          concurrency,
          rounds: 2,
          maxUsd: 0.4,
        });
      }
    }
  });

  test("edited, removed or replaced choices stay blocked until the user reselects them", () => {
    const original = savedChannel("east");
    const set = { name: "bar", id: "ts_a", version: 7 };
    for (const targets of [
      [],
      [{ ...original, id: "new" }],
      [{ ...original, updatedAt: "2027-01-02T00:00:00.000Z" }],
      [original],
    ]) {
      for (const testSets of [
        [],
        [{ ...set, id: "new" }],
        [{ ...set, version: 8 }],
        [set],
      ]) {
        const draft = createValidCheckInput({
          saved: [original],
          targets,
          testSet: set,
          testSets,
        });
        // Workspace refreshes replace object identities even for unchanged records.
        const result = validateChannelCheck(structuredClone(draft));
        expect(result.valid).toBe(
          targets[0] === original && testSets[0] === set,
        );
        expect(result.ready).toBe(targets[0] === original);
        expect(result.payload.testSetName).toBe("bar");
        expect(result.payload.expectedTestSet).toEqual({
          id: "ts_a",
          version: 7,
        });
        if (targets[0] && testSets[0]) {
          const reviewed = validateChannelCheck({
            ...draft,
            saved: targets,
            testSet: testSets[0],
          });
          expect(reviewed.valid).toBe(true);
        }
      }
    }
  });

  test("selection revisions travel with the matching saved channel or playbook, never with temporary credentials", () => {
    const east = savedChannel("east");
    const west = {
      name: "west",
      id: "tgt_b",
      updatedAt: "2027-01-02T00:00:00.000Z",
    };
    const testSet = { name: "arithmetic", id: "ts_a", version: 12 };
    for (const saved of [
      [east, west],
      [west, east],
    ]) {
      const check = validateChannelCheck(
        createValidCheckInput({
          saved,
          testSet,
          temporary: true,
          url: "https://temp.example",
          key: "temp",
        }),
      );
      expect(check.valid).toBe(true);
      expect(check.payload.connections).toEqual([
        ...saved.map(({ name, id, updatedAt }) => ({
          targetName: name,
          expectedTarget: { id, updatedAt },
        })),
        { baseUrl: "https://temp.example", apiKey: "temp" },
      ]);
      expect(check.payload).toMatchObject({
        testSetName: "arithmetic",
        expectedTestSet: { id: "ts_a", version: 12 },
        protocols: [],
        agents: [],
      });
      expect(ChannelCheckSchema.parse(check.payload)).toEqual(check.payload);
    }
  });

  test("parses manual models across ASCII/Chinese commas and whitespace, deduplicating cleanly", () => {
    expect(
      parseManualModels("gpt-5, claude-opus-4-6，gemini-2.5\n o3 "),
    ).toEqual(["gpt-5", "claude-opus-4-6", "gemini-2.5", "o3"]);
    expect(
      mergeSelectedModels(["gpt-5", "claude-opus-4-6"], "gpt-5, gemini-2.5"),
    ).toEqual(["gpt-5", "claude-opus-4-6", "gemini-2.5"]);
  });

  test("accepts valid non-agent and agent-only checks that satisfy ChannelCheckSchema", () => {
    const quick = validateChannelCheck(createValidCheckInput());
    expect(quick.valid).toBe(true);
    expect(quick.ready).toBe(true);
    expect(quick.issues).toEqual([]);
    expect(ChannelCheckSchema.safeParse(quick.payload).success).toBe(true);

    const agentOnly = validateChannelCheck(
      createValidCheckInput({
        level: "agent",
        protocols: ["openai-chat"],
        agents: ["pi-agent"],
      }),
    );
    expect(agentOnly.valid).toBe(true);
    expect(agentOnly.payload.protocols).toEqual([]);
    expect(ChannelCheckSchema.safeParse(agentOnly.payload).success).toBe(true);
  });

  test("enforces channel count, temporary credentials, and model count boundaries", () => {
    const noChannel = validateChannelCheck(
      createValidCheckInput({ saved: [], temporary: false }),
    );
    expect(noChannel.valid).toBe(false);
    expect(noChannel.ready).toBe(false);
    expect(noChannel.issues).toContain("no_channel");

    const incompleteTemp = validateChannelCheck(
      createValidCheckInput({
        saved: [],
        temporary: true,
        url: "https://relay.example.com",
        key: "   ",
      }),
    );
    expect(incompleteTemp.valid).toBe(false);
    expect(incompleteTemp.ready).toBe(false);
    expect(incompleteTemp.issues).toContain("incomplete_temporary_channel");

    const tooManyChannels = validateChannelCheck(
      createValidCheckInput({
        saved: Array.from({ length: MAX_CHECK_CHANNELS + 1 }, (_, i) =>
          savedChannel(`ch-${i}`),
        ),
      }),
    );
    expect(tooManyChannels.valid).toBe(false);
    expect(tooManyChannels.issues).toContain("too_many_channels");

    const noModels = validateChannelCheck(
      createValidCheckInput({ models: [], manual: "  ,  " }),
    );
    expect(noModels.valid).toBe(false);
    expect(noModels.issues).toContain("no_model");

    const tooManyModels = validateChannelCheck(
      createValidCheckInput({
        models: Array.from(
          { length: MAX_CHECK_MODELS + 1 },
          (_, i) => `model-${i}`,
        ),
      }),
    );
    expect(tooManyModels.valid).toBe(false);
    expect(tooManyModels.issues).toContain("too_many_models");
  });

  test("enforces protocol/agent requirements, rounds/steps/budget bounds, and 100-run product cap", () => {
    const noProtocol = validateChannelCheck(
      createValidCheckInput({ level: "standard", protocols: [] }),
    );
    expect(noProtocol.valid).toBe(false);
    expect(noProtocol.issues).toContain("no_protocol");

    const noAgent = validateChannelCheck(
      createValidCheckInput({ level: "agent", agents: [] }),
    );
    expect(noAgent.valid).toBe(false);
    expect(noAgent.issues).toContain("no_agent");

    const badBounds = validateChannelCheck(
      createValidCheckInput({
        rounds: 11,
        steps: 0,
        maxUsd: 0.001,
        tasks: [],
      }),
    );
    expect(badBounds.valid).toBe(false);
    expect(badBounds.issues).toEqual(
      expect.arrayContaining([
        "invalid_rounds",
        "invalid_steps",
        "invalid_budget",
        "no_task",
      ]),
    );

    // Exactly 100 runs (5 channels * 4 models * 5 rounds = 100) is valid
    const atLimit = validateChannelCheck(
      createValidCheckInput({
        saved: ["c1", "c2", "c3", "c4", "c5"].map(savedChannel),
        models: ["m1", "m2", "m3", "m4"],
        rounds: 5,
      }),
    );
    expect(atLimit.totalRuns).toBe(MAX_CHECK_RUNS);
    expect(atLimit.valid).toBe(true);

    // 105 runs exceeds MAX_CHECK_RUNS
    const overLimit = validateChannelCheck(
      createValidCheckInput({
        saved: ["c1", "c2", "c3", "c4", "c5"].map(savedChannel),
        models: ["m1", "m2", "m3"],
        rounds: 7,
      }),
    );
    expect(overLimit.totalRuns).toBe(105);
    expect(overLimit.valid).toBe(false);
    expect(overLimit.issues).toContain("exceeds_max_runs");
  });
});

describe("MonitorTrend bucket alignment", () => {
  test("preserves empty buckets along the full range timeline so latency aligns with availability", () => {
    const nowMs = Date.UTC(2026, 4, 15, 12, 30, 0);
    const endHourMs = Date.UTC(2026, 4, 15, 12, 0, 0);
    const sixHoursAgoIso = new Date(endHourMs - 6 * 3_600_000).toISOString();
    const latestIso = new Date(endHourMs).toISOString();

    const heatmap: MonitorHeatmap = {
      monitorId: "mon-1",
      range: "24h",
      overallAvailability: 0.95,
      totalChecks: 10,
      buckets: [
        {
          bucketStart: sixHoursAgoIso,
          totalChecks: 5,
          availableChecks: 5,
          availabilityRate: 1,
          p95LatencyMs: 820,
          avgTtftMs: 210,
        },
        {
          bucketStart: latestIso,
          totalChecks: 5,
          availableChecks: 4,
          availabilityRate: 0.8,
          p95LatencyMs: 1450,
          avgTtftMs: 390,
        },
      ],
    };

    const series = buildMonitorTrendBuckets(heatmap, "en", nowMs);
    expect(series.unitHours).toBe(1);
    expect(series.rows).toHaveLength(25);
    expect(series.maxP95).toBe(1450);

    // Observations sit at exact timeline indices (18 and 24), with empty buckets in between preserved
    expect(series.rows[18]?.bucket?.p95LatencyMs).toBe(820);
    expect(series.rows[19]?.bucket).toBeUndefined();
    expect(series.rows[24]?.bucket?.p95LatencyMs).toBe(1450);
    expect(series.rows.filter((r) => r.bucket !== undefined)).toHaveLength(2);
    expect(series.rows[0]?.timeLabel.length).toBeGreaterThan(0);
  });
});

describe("Detector v3 helpers & regressions", () => {
  test("compactPastedSequenceOutput shrinks huge reasoning SSE streams while preserving SSE framing, text, and usage", () => {
    const reasoningFrames = Array.from(
      { length: 1800 },
      (_, i) =>
        `data: ${JSON.stringify({
          id: "chunk-1",
          model: "gpt-6.3-astra",
          choices: [
            {
              index: 0,
              delta: {
                content: null,
                reasoning_content: `step ${i} thinking tokens...`,
              },
            },
          ],
        })}`,
    );
    const contentFrames = [
      `data: ${JSON.stringify({
        id: "chunk-2",
        model: "gpt-6.3-astra",
        choices: [{ index: 0, delta: { content: "[42, 118, 255, " } }],
      })}`,
      `data: ${JSON.stringify({
        id: "chunk-3",
        model: "gpt-6.3-astra",
        choices: [{ index: 0, delta: { content: "91, 304]" } }],
      })}`,
      `data: ${JSON.stringify({
        id: "chunk-4",
        model: "gpt-6.3-astra",
        choices: [],
        usage: { prompt_tokens: 45, completion_tokens: 512 },
      })}`,
      "data: [DONE]",
    ];
    const hugeSse = [...reasoningFrames, ...contentFrames].join("\n\n");
    expect(hugeSse.length).toBeGreaterThan(150_000);

    const compacted = compactPastedSequenceOutput(hugeSse);
    expect(compacted.length).toBeLessThan(2_000);
    expect(compacted).toContain("data: ");
    expect(compacted).toContain("[42, 118, 255, ");
    expect(compacted).toContain("91, 304]");
    expect(compacted).toContain("gpt-6.3-astra");
    expect(compacted).toContain('"completion_tokens":512');
    expect(compacted).toContain("data: [DONE]");

    // Backend spec schema also accepts raw large SSE outputs up to 2MB
    expect(
      SequenceAnalyzeInputSchema.safeParse({
        protocol: "adaptive128-v2",
        outputs: [{ text: hugeSse }],
      }).success,
    ).toBe(true);
  });

  test("buildUniqueCandidateLabels disambiguates sibling models sharing truncated prefixes", () => {
    const labels = buildUniqueCandidateLabels(
      [
        "deepseek-v4.1-flash-1214",
        "deepseek-v4.1-flash-1017",
        "gemini-3.6-flash",
        "deepseek-v4.1-flash",
        "deepseek-v4-pro-0813",
      ],
      15,
    );
    expect(new Set(labels).size).toBe(5);
    expect(labels[0]).toContain("1214");
    expect(labels[1]).toContain("1017");
    expect(labels[3]).toContain("flash");
  });

  test("resolveSelectedTargetName resets deleted saved targets to Direct Base URL mode", () => {
    const targets: TargetSummary[] = [
      {
        id: "tgt-1",
        name: "prod-relay",
        baseUrl: "https://relay.example.com/v1",
        apiKeyPreview: "sk-***",
        protocols: ["openai-chat"],
        authOverrides: {},
        headers: {},
        queryParams: {},
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
    ];
    expect(resolveSelectedTargetName("prod-relay", targets)).toBe("prod-relay");
    expect(resolveSelectedTargetName("deleted-target", targets)).toBe("");
    expect(resolveSelectedTargetName("prod-relay", [])).toBe("");
  });

  test("unified ModelDiscoveryPicker helpers build connections, validate URLs, and toggle CSV models cleanly", () => {
    expect(
      buildDiscoveryConnection({
        targetName: "prod-relay",
        baseUrl: "http://ignored",
        apiKey: "ignored",
      }),
    ).toEqual({ targetName: "prod-relay" });
    expect(
      buildDiscoveryConnection({
        baseUrl: "  http://127.0.0.1:8080/v1 ",
        apiKey: " sk-test-123456 ",
      }),
    ).toEqual({
      baseUrl: "http://127.0.0.1:8080/v1",
      apiKey: "sk-test-123456",
    });
    expect(
      buildDiscoveryConnection({ baseUrl: "http://127.0.0.1:8080/v1" }),
    ).toBeNull();

    expect(isAutoDiscoverableUrl("http://127.0.0.1:8080/v1")).toBe(true);
    expect(isAutoDiscoverableUrl("https://api.vendor.com")).toBe(true);
    expect(isAutoDiscoverableUrl("ftp://example.com")).toBe(false);
    expect(isAutoDiscoverableUrl("not-a-url")).toBe(false);

    for (const middle of ["", "ax", "1", "中"]) {
      const key = (variant: string) =>
        buildDiscoveryConnection({
          baseUrl: "https://example.com",
          apiKey: "same" + middle + variant + "tail",
        });
      expect(key("A")).not.toEqual(key("B"));
    }

    expect(parseCsvModels("gpt-5, claude-opus-4-6，gpt-5\ngemini-3")).toEqual([
      "gpt-5",
      "claude-opus-4-6",
      "gemini-3",
    ]);
    const chosen = parseCsvModels("gpt-5, claude-opus-4-6");
    expect(toggleItem(chosen, "gemini-3")).toEqual([...chosen, "gemini-3"]);
    expect(toggleItem(chosen, "gpt-5")).toEqual(["claude-opus-4-6"]);
  });

  test("formatForensicEvent renders meaningful latency, status, and cost lines instead of raw event types", () => {
    const wireEv: RunEvent = {
      seq: 3,
      runId: "run_1",
      timestamp: "2026-12-28T07:00:00Z",
      type: "wire.captured",
      caseId: "fingerprint.openai-chat.five_layer",
      wireId: "wire_1",
      statusCode: 200,
      ttftMs: 526.4,
      totalMs: 855.7,
    };
    const budgetEv: RunEvent = {
      seq: 4,
      runId: "run_1",
      timestamp: "2026-12-28T07:00:01Z",
      type: "budget.updated",
      estimatedCostUsd: 0.1234,
      budgetLimitUsd: 1,
      totalTokens: 1200,
    };

    expect(formatForensicEvent(wireEv, "zh")).toContain("HTTP 200");
    expect(formatForensicEvent(wireEv, "zh")).toContain("526ms");
    expect(formatForensicEvent(budgetEv, "zh")).toContain("$0.1234");
    expect(formatForensicEvent(budgetEv, "zh")).toContain("1200 token");
    expect(formatForensicEvent(budgetEv, "en")).toContain("1200 tokens");
  });

  test("toErrorMessage surfaces Zod validation details from ApiError", () => {
    const err = new ApiError("Request validation failed", 400, {
      code: "VALIDATION_ERROR",
      details: {
        issues: [
          {
            path: ["outputs", 1, "text"],
            message: "Too big: expected string to have <=120000 characters",
          },
        ],
      },
    });
    expect(toErrorMessage(err)).toContain("outputs.1.text");
    expect(toErrorMessage(err)).toContain("<=120000 characters");
  });

  test("formatFollowupReasons and verdictAlertVariant map semantics cleanly", () => {
    expect(formatFollowupReasons(["narrow-margin", "insufficient"], "zh")).toBe(
      "Top-1 与 Top-2 分差偏小、有效样本数不足",
    );
    expect(verdictAlertVariant("verified_genuine")).toBe("ok");
    expect(verdictAlertVariant("suspicious")).toBe("warn");
    expect(verdictAlertVariant("confirmed_tampered_or_substituted")).toBe(
      "err",
    );
  });

  test("parseDownloadFilename & formatByteSize handle Content-Disposition headers and sizes", () => {
    expect(
      parseDownloadFilename(
        'attachment; filename="llmcheck-run_123.html"',
        "fallback.html",
      ),
    ).toBe("llmcheck-run_123.html");
    expect(
      parseDownloadFilename(
        "attachment; filename*=UTF-8''report%20test.md",
        "fallback.md",
      ),
    ).toBe("report test.md");
    expect(parseDownloadFilename(null, "fallback.json")).toBe("fallback.json");
    expect(formatByteSize(512)).toBe("512 B");
    expect(formatByteSize(2048)).toBe("2.0 KB");
    expect(formatByteSize(2 * 1024 * 1024)).toBe("2.00 MB");
  });

  test("buildDetectorMarkdownReport & buildDetectorHtmlReport escape content and include top matches", () => {
    const sample = {
      createdAt: "2026-12-28T08:00:00Z",
      mode: "api" as const,
      endpointLabel: "http://127.0.0.1:8080/v1",
      protocol: "openai-chat",
      claimedModel: "claude-opus-5.6",
      analysis: {
        schema: "llmcheck-detector-v3" as const,
        protocol: "adaptive128-v2" as const,
        claimedModel: "claude-opus-5.6",
        decision: "ranked" as const,
        usedOutputs: 3,
        sequenceShape: null,
        diagnostics: [
          {
            index: 0,
            parsedNumbers: 128,
            expectedCount: 128,
            minimumNumbers: 80,
            accepted: true,
            usedNumbers: 128,
            extraNumbers: 0,
            rawOutOfRangeCount: 0,
            unwrappedFormat: "plain" as const,
          },
        ],
        primaryCandidates: [
          {
            modelId: "deepseek-v4.1-flash-1214",
            displayName: "deepseek-v4.1-flash-1214",
            family: "deepseek",
            familyName: "DeepSeek",
            score: 2.7,
            similarity: 1,
            probability: 0.92,
          },
        ],
        supplementalCandidates: [],
        topMargin: 0.8,
        probabilityScope: "reference-closed-set" as const,
        followup: { recommended: false, reasons: [] },
        coverage: {
          status: "enrolled" as const,
          bankSource: "synced-open" as const,
          bankVersion: "shared-v2-2026-12-27",
          bankModelCount: 90,
          claimedEnrolled: true,
        },
        verdict: "confirmed_tampered_or_substituted" as const,
        confidence: 0.94,
        evidence: ["Primary Top-1: <script>alert(1)</script>"],
      },
    };
    const md = buildDetectorMarkdownReport(sample, "zh");
    expect(md).toContain("claude-opus-5.6");
    expect(md).toContain("deepseek-v4.1-flash-1214");
    expect(md).toContain("92.0%");
    expect(md).toContain("执行结论");
    expect(md).toContain("通过");
    expect(md).not.toContain("format=plain");

    const html = buildDetectorHtmlReport(sample, "zh");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("@media print");
    expect(html).toContain("size: A4");
    expect(html).toContain("window.print()");
    expect(html).toContain("执行结论");
    expect(html).toContain("候选模型匹配排名");
    expect(html).toContain("导出 PDF / 打印");

    const embeddedHtml = buildDetectorHtmlReport(sample, "zh", {
      embedded: true,
    });
    expect(embeddedHtml).toContain('class="embedded"');
  });

  test("Chinese i18n formatters localize detector evidence, ability checks, run text, and PDF titles", () => {
    expect(
      localizeDetectorEvidence(
        "[synced-open/adaptive128-v2] Primary Top-1: gpt-5 (score=2.81, closed-set p=96.4%), margin=1.12, baseline Top-1: gpt-5",
        "zh",
      ),
    ).toContain("主引擎首选：gpt-5");
    expect(
      localizeDetectorEvidence(
        "Sequence shape passed LLM check (autocorr=0.14, smallStep=0.22, nearby=0.08, used=3/3)",
        "zh",
      ),
    ).toContain("序列形态通过语言模型真实性门禁");
    expect(
      localizeAbilitySummary(
        "Solved unique 5-task CSP schedule (6/6 constraints)",
        "zh",
      ),
    ).toContain("成功求解 5 任务唯一排程约束");
    expect(
      localizeAbilitySummary("Passed all 4 SVG geometric checks", "zh"),
    ).toContain("通过全部 4 项 SVG");
    expect(
      localizeRunText("Interrupted (CANCELLED): Cancelled via API", "zh"),
    ).toBe("任务已中断（手动取消）");
    expect(formatLanguageCode("en", "zh")).toBe("英文");
    expect(formatThinkingEffort("high", "zh")).toBe("高");
    expect(formatModality("image", "zh")).toBe("图像");
    expect(formatSequenceProtocol("adaptive128-v2", "zh")).toContain(
      "极速 128",
    );
    expect(sanitizePdfTitle("LLMCheck / 审计报告: test.pdf")).toBe(
      "LLMCheck - 审计报告- test",
    );
  });

  const sampleDetail: RunDetail = {
    id: "run_test_01",
    targetName: "super-token-gateway",
    status: "completed",
    createdAt: "2026-12-28T08:00:00Z",
    startedAt: "2026-12-28T08:00:00Z",
    finishedAt: "2026-12-28T08:01:00Z",
    preset: "standard",
    rubricId: "relay-production",
    rubricVersion: "1.0.0",
    gatePassed: true,
    gateFailures: [],
    models: ["gpt-5.4"],
    protocols: ["openai-chat"],
    suites: ["protocol"],
    traceMode: "compact",
    budgetLimitUsd: 5,
    errorBreakdown: {},
    totalInputTokens: 1200,
    totalOutputTokens: 340,
    estimatedCostUsd: 0.0123,
    caseTotal: 2,
    casePassed: 2,
    caseFailed: 0,
    caseWarned: 0,
    caseFlaky: 0,
    config: {
      baseUrl: "http://127.0.0.1:8080/v1",
      models: ["gpt-5.4"],
      protocols: ["openai-chat"],
      crossProtocolMatrix: false,
      drivers: ["raw"],
      preset: "standard",
      rubric: "relay-production",
      traceMode: "compact",
      concurrency: 2,
    },
    scorecard: {
      overall: 94,
      grade: "A",
      stability: {
        score: 96,
        passedCount: 2,
        testedCount: 2,
        highlights: [],
      },
      protocolCompliance: {
        score: 92,
        passedCount: 2,
        testedCount: 2,
        highlights: [],
      },
      billingIntegrity: {
        score: 0,
        passedCount: 0,
        testedCount: 0,
        highlights: [],
      },
      modelAuthenticity: {
        score: 0,
        passedCount: 0,
        testedCount: 0,
        highlights: [],
      },
    },
    cases: [
      {
        id: "c1",
        runId: "run_test_01",
        seq: 1,
        caseId: "protocol.openai-chat.basic",
        suiteId: "protocol",
        title: "Non-stream connectivity, anti-fake-alive & schema compliance",
        model: "gpt-5.4",
        protocol: "openai-chat",
        driver: "raw",
        status: "passed",
        severity: "info",
        durationMs: 850,
        attempts: 1,
        createdAt: "2026-12-28T08:00:05Z",
        assertions: [
          {
            id: "a1",
            name: "Case execution completed",
            passed: true,
            severity: "info",
            message: "HTTP 200 OK",
          },
        ],
        diagnostics: [],
        metrics: {},
        wireIds: [],
      },
    ],
    fingerprintReports: [],
  };

  test("run reports keep decode and E2E measurements separate and distinguish missing cache data from zero", () => {
    for (const avgDecodeTps of [undefined, 41]) {
      for (const avgE2eTps of [undefined, 17]) {
        for (const input of [0, 10]) {
          const detail: RunDetail = {
            ...sampleDetail,
            totalInputTokens: input,
            economics: {
              totalEstimatedCostUsd: 0,
              targetCostUsd: 0,
              validOutputTokens: 1,
              avgDecodeTps,
              avgE2eTps,
            },
            ttftDistribution: { count: 1, p50Ms: 100 },
          };
          const overview = renderToStaticMarkup(
            React.createElement(RunVisualOverview, { detail }),
          );
          const label = avgDecodeTps
            ? "Avg Decode TPS"
            : avgE2eTps
              ? "Avg E2E TPS"
              : "Avg TPS";
          const speed = avgDecodeTps ?? avgE2eTps;
          const rate = input ? "0.0%" : "—";
          expect(overview).toContain(label);
          expect(overview).toContain(input ? "No cache hit" : "No cache data");
          const finding = buildRunDiagnosticHighlights(detail, [], "en")[0]!;
          if (speed)
            expect(finding.detail).toContain(label + " " + speed + " tok/s");
          else expect(finding.detail).not.toContain("tok/s");
          for (const locale of ["zh", "en"] as const) {
            const html = buildRunHtmlReport(detail, { locale });
            const md = buildRunMarkdownReport(detail, locale);
            const cache = locale === "en" ? "KV Cache" : "KV 缓存效率";
            expect(md).toContain("**" + cache + "**: " + rate);
            expect(html).toContain(
              (locale === "en" ? "KV Cache Hit Rate" : "KV 缓存命中率") +
                '</div><div class="kpi-v">' +
                rate +
                "</div>",
            );
            for (const [name, value] of [
              [
                locale === "en" ? "Avg Decode TPS" : "平均解码速度",
                avgDecodeTps,
              ],
              [locale === "en" ? "Avg E2E TPS" : "平均端到端吞吐", avgE2eTps],
            ] as const) {
              expect(md).toContain(
                name + "=" + (value ? value + " tok/s" : "—"),
              );
            }
          }
        }
      }
    }
  });

  test("a persisted hit rate without read counts does not imply zero hits", () => {
    const detail = {
      ...sampleDetail,
      cases: [],
      economics: {
        totalEstimatedCostUsd: 0,
        targetCostUsd: 0,
        validOutputTokens: 1,
        cacheHitRatePct: 25,
      },
    };
    for (const report of [
      renderToStaticMarkup(React.createElement(RunVisualOverview, { detail })),
      buildRunHtmlReport(detail, { locale: "en" }),
      buildRunMarkdownReport(detail, "en"),
    ]) {
      expect(report).toContain("25.0%");
      expect(report).not.toMatch(/No cache hit|read 0\b/i);
    }
  });

  test("a high grade does not certify untested capabilities or absent streaming", () => {
    const untested = {
      score: 0,
      passedCount: 0,
      testedCount: 0,
      highlights: [],
    };
    for (const preset of PresetIdSchema.options) {
      for (const locale of ["zh", "en"] as const) {
        const detail: RunDetail = {
          ...sampleDetail,
          preset,
          suites: ["protocol"],
          casePassed: 1,
          caseTotal: 1,
          scorecard: { ...sampleDetail.scorecard, stability: untested },
          cases: [sampleDetail.cases[0]!],
        };
        const recommendation = buildRunRecommendation(detail, locale);
        const findings = buildRunDiagnosticHighlights(detail, [], locale);
        const report = buildRunHtmlReport(detail, { locale });
        expect(recommendation.tone).toBe("ok");
        expect(findings[0]?.id).toBe("all-passed");
        expect(report).toContain(recommendation.label);
        for (const text of [
          recommendation.label,
          findings[0]!.title,
          findings[0]!.detail,
          report,
        ]) {
          expect(
            /主力|建议上线|Recommended Primary|clean streaming|未检出假流式|stability assertions passed/i.test(
              text,
            ),
          ).toBe(false);
        }
      }
    }
  });

  test("rerun uses recorded failures only and requires an unchanged saved target", () => {
    const target = { id: "tg1", updatedAt: "2026-12-30T00:00:00Z" };
    for (const status of [
      "passed",
      "warning",
      "flaky",
      "skipped",
      "failed",
      "error",
    ] as const) {
      const detail = {
        ...sampleDetail,
        targetId: target.id,
        caseTotal: 1,
        config: {
          ...sampleDetail.config,
          targetName: sampleDetail.targetName,
          rerunTargetUpdatedAt: target.updatedAt,
        },
        cases: [{ ...sampleDetail.cases[0]!, status }],
      };
      expect(rerunScope(detail, [target])).toBe(
        status === "failed" || status === "error" ? "failed" : "all",
      );
      expect(rerunScope(detail, [])).toBeNull();
      expect(
        rerunScope({ ...detail, status: "budget_exceeded", caseTotal: 2 }, [
          target,
        ]),
      ).toBeNull();
      expect(
        rerunScope(detail, [{ ...target, updatedAt: "2026-12-31T00:00:00Z" }]),
      ).toBeNull();
      expect(
        rerunScope({ ...detail, config: sampleDetail.config }, [target]),
      ).toBeNull();
      expect(rerunScope({ ...detail, status: "running" }, [target])).toBeNull();
    }
  });

  test("live status, badges and all report templates never promote incomplete or gated audits", () => {
    for (const status of [
      "pending",
      "running",
      "failed",
      "cancelled",
      "budget_exceeded",
      "aborted_on_restart",
      "completed",
    ] as const) {
      const detail = {
        ...sampleDetail,
        status,
        gatePassed: status !== "completed",
        casePassed: 0,
        cases: [{ ...sampleDetail.cases[0]!, status: "warning" as const }],
      };
      const pill = renderToStaticMarkup(
        React.createElement(RunOutcomePill, { run: detail }),
      );
      expect(pill).not.toContain("status-dot ok");
      if (status !== "pending" && status !== "running") {
        const state = applyRunEventToLiveState(createInitialLiveRunState(), {
          type: "run.completed",
          summary: detail,
          seq: 2,
          runId: detail.id,
          timestamp: detail.createdAt,
        });
        expect(state.status).toBe(status);
        expect(state.feed.at(-1)?.tone).not.toBe("ok");
      }
      for (const locale of ["zh", "en"] as const) {
        const recommendation = buildRunRecommendation(detail, locale);
        expect(recommendation.tone).not.toBe("ok");
        if (status === "running" || status === "pending") {
          const finding = buildRunDiagnosticHighlights(detail, [], locale)[0];
          expect(finding?.id).toBe("running-in-progress");
          expect(finding?.title).toContain("1/2");
          expect(buildRunMarkdownReport(detail, locale)).not.toContain(
            locale === "zh" ? "门禁通过" : "Gate PASS",
          );
        }
        for (const template of [
          "executive",
          "clean-print",
          "forensic",
        ] as const) {
          const html = buildRunHtmlReport(detail, { locale, template });
          expect(html.includes('class="exec-callout ok"')).toBe(false);
          expect(
            html.includes(locale === "zh" ? "验收通过" : "Audit Passed"),
          ).toBe(false);
        }
      }
    }
  });

  test("buildRunHtmlReport & buildRunMarkdownReport produce localized A4 print-ready audit reports", () => {
    const zhHtml = buildRunHtmlReport(sampleDetail, { locale: "zh" });
    expect(zhHtml).toContain("综合审计报告");
    expect(zhHtml).toContain("执行摘要");
    expect(zhHtml).toContain("维度评分卡");
    expect(zhHtml).toContain("中转站生产可用标准");
    expect(zhHtml).toContain("非流式连通性、防假活与响应结构合规");
    expect(zhHtml).toContain("@media print");
    expect(zhHtml).toContain("size: A4");
    expect(zhHtml).toContain("导出 PDF / 打印");

    const enHtml = buildRunHtmlReport(sampleDetail, { locale: "en" });
    expect(enHtml).toContain("Forensic Audit");
    expect(enHtml).toContain("Executive Summary");
    expect(enHtml).toContain("Export PDF / Print");

    const zhMd = buildRunMarkdownReport(sampleDetail, "zh");
    expect(zhMd).toContain("LLMCheck 综合审计与取证报告");
    expect(zhMd).toContain("维度评分卡");
    expect(zhMd).toContain("中转站生产可用标准");
  });

  test("runMetricsHelper computes protocol-aware KV cache hit rates and backfills Agent TTFT/TPS from wires", () => {
    // 1. pi-agent on Responses API (cacheRead > inputTokens -> exclusive accounting)
    expect(
      effectiveInputTokens(
        { inputTokens: 6108, cacheReadInputTokens: 35328, outputTokens: 1238 },
        "openai-responses",
      ),
    ).toBe(41436);

    // 2. OpenAI Chat standard inclusive cached_tokens (cacheRead <= inputTokens)
    expect(
      effectiveInputTokens(
        { inputTokens: 706, cacheReadInputTokens: 384, outputTokens: 127 },
        "openai-chat",
      ),
    ).toBe(706);

    // 3. Anthropic Messages exclusive cache accounting
    expect(
      effectiveInputTokens(
        {
          inputTokens: 445,
          cacheReadInputTokens: 256,
          cacheCreationInputTokens: 100,
          outputTokens: 101,
        },
        "anthropic-messages",
      ),
    ).toBe(801);

    // 4. OpenAI Responses inclusive cache_write + cache_read (e.g. Codex SDK)
    expect(
      effectiveInputTokens(
        {
          inputTokens: 102505,
          cacheReadInputTokens: 93840,
          cacheCreationInputTokens: 1200,
          outputTokens: 287,
        },
        "openai-responses",
      ),
    ).toBe(102505);

    // 5. Gemini thinking + caching (thoughtsTokenCount excluded from candidatesTokenCount, cached included in promptTokenCount)
    expect(
      effectiveInputTokens(
        {
          inputTokens: 1000,
          cacheReadInputTokens: 400,
          outputTokens: 200,
          reasoningTokens: 500,
          totalTokens: 1700,
        },
        "gemini-generate",
      ),
    ).toBe(1000);

    // 6. Non-finite/negative tokens safely clamp to 0
    expect(
      effectiveInputTokens(
        {
          inputTokens: Number.NaN,
          cacheReadInputTokens: Number.POSITIVE_INFINITY,
          outputTokens: -10,
        },
        "openai-responses",
      ),
    ).toBe(0);

    const agentDetail: RunDetail = {
      id: "run_agent_kv",
      targetName: "127.0.0.1:8080",
      status: "completed",
      createdAt: "2026-12-28T08:57:18Z",
      startedAt: "2026-12-28T08:57:18Z",
      finishedAt: "2026-12-28T08:57:36Z",
      preset: "standard",
      rubricId: "relay-production",
      rubricVersion: "1.0.0",
      gatePassed: true,
      gateFailures: [],
      models: ["claude-opus-5.6"],
      protocols: ["openai-responses"],
      suites: ["long-task"],
      traceMode: "compact",
      budgetLimitUsd: 1,
      errorBreakdown: {},
      totalInputTokens: 41436,
      totalOutputTokens: 1238,
      estimatedCostUsd: 0.2375,
      config: {
        baseUrl: "http://127.0.0.1:8080/v1",
        models: ["claude-opus-5.6"],
        protocols: ["openai-responses"],
        crossProtocolMatrix: false,
        drivers: ["pi-agent"],
        preset: "standard",
        rubric: "relay-production",
        traceMode: "compact",
        concurrency: 1,
      },
      caseTotal: 1,
      casePassed: 1,
      caseFailed: 0,
      caseWarned: 0,
      caseFlaky: 0,
      scorecard: {
        overall: 100,
        grade: "A",
        stability: {
          score: 100,
          passedCount: 1,
          testedCount: 1,
          highlights: [],
        },
        protocolCompliance: {
          score: 0,
          passedCount: 0,
          testedCount: 0,
          highlights: [],
        },
        billingIntegrity: {
          score: 0,
          passedCount: 0,
          testedCount: 0,
          highlights: [],
        },
        modelAuthenticity: {
          score: 0,
          passedCount: 0,
          testedCount: 0,
          highlights: [],
        },
      },
      cases: [
        {
          id: "c_agent",
          runId: "run_agent_kv",
          seq: 0,
          caseId: "long_task.openai-responses.pi-agent.cursor-chain",
          suiteId: "long-task",
          title: "Long task cursor-chain",
          model: "claude-opus-5.6",
          protocol: "openai-responses",
          driver: "pi-agent",
          status: "passed",
          severity: "info",
          durationMs: 18149,
          attempts: 1,
          createdAt: "2026-12-28T08:57:36Z",
          usage: {
            inputTokens: 6108,
            outputTokens: 1238,
            reasoningTokens: 34,
            cacheCreationInputTokens: 0,
            cacheReadInputTokens: 35328,
            totalTokens: 7346,
          },
          assertions: [],
          diagnostics: [],
          metrics: {
            steps: [
              {
                stepIndex: 0,
                durationMs: 708,
                ok: true,
                summary: "Matched cursor 1",
                usage: {
                  inputTokens: 261,
                  outputTokens: 67,
                  cacheReadInputTokens: 128,
                },
              },
              {
                stepIndex: 1,
                durationMs: 539,
                ok: true,
                summary: "Matched cursor 2",
                usage: {
                  inputTokens: 221,
                  outputTokens: 47,
                  cacheReadInputTokens: 256,
                },
              },
            ],
          },
          wireIds: ["w1", "w2"],
        },
      ],
      fingerprintReports: [],
    };

    const wires = [
      {
        id: "w1",
        runId: "run_agent_kv",
        caseId: "long_task.openai-responses.pi-agent.cursor-chain",
        protocol: "openai-responses" as const,
        traceMode: "compact" as const,
        method: "POST",
        urlRedacted: "http://127.0.0.1:8080/v1/responses",
        requestHeaders: {},
        requestBodyPreview: "",
        requestBodyTruncated: false,
        requestByteLength: 100,
        statusCode: 200,
        responseHeaders: {},
        responseBodyPreview: "",
        responseBodyTruncated: false,
        responseByteLength: 400,
        sseFrames: [],
        sseStats: {
          isEventStream: true,
          frameCount: 38,
          commentCount: 0,
          hasDoneSentinel: false,
          utf8ReplacementCount: 0,
          invalidJsonFrames: 0,
          stallCount: 0,
          totalStallMs: 0,
          abortedByClient: false,
          abortedMidStream: false,
        },
        timings: {
          startedAtMs: 0,
          completedAtMs: 686,
          totalMs: 686,
          chunkCount: 12,
          ttfbMs: 366,
          ttftMs: 367,
          maxItlMs: 113,
          avgItlMs: 8.6,
          p50ItlMs: 0,
          p95ItlMs: 87.8,
        },
        createdAt: "2026-12-28T08:57:19Z",
      },
      {
        id: "w2",
        runId: "run_agent_kv",
        caseId: "long_task.openai-responses.pi-agent.cursor-chain",
        protocol: "openai-responses" as const,
        traceMode: "compact" as const,
        method: "POST",
        urlRedacted: "http://127.0.0.1:8080/v1/responses",
        requestHeaders: {},
        requestBodyPreview: "",
        requestBodyTruncated: false,
        requestByteLength: 100,
        statusCode: 200,
        responseHeaders: {},
        responseBodyPreview: "",
        responseBodyTruncated: false,
        responseByteLength: 300,
        sseFrames: [],
        sseStats: {
          isEventStream: true,
          frameCount: 18,
          commentCount: 0,
          hasDoneSentinel: false,
          utf8ReplacementCount: 0,
          invalidJsonFrames: 0,
          stallCount: 0,
          totalStallMs: 0,
          abortedByClient: false,
          abortedMidStream: false,
        },
        timings: {
          startedAtMs: 700,
          completedAtMs: 1231,
          totalMs: 531,
          chunkCount: 6,
          ttfbMs: 277,
          ttftMs: 278,
          maxItlMs: 131,
          avgItlMs: 14.9,
          p50ItlMs: 0,
          p95ItlMs: 131,
        },
        createdAt: "2026-12-28T08:57:20Z",
      },
    ];

    const kv = computeCaseKvSummary(agentDetail.cases[0]!);
    expect(kv.cacheRead).toBe(35328);
    expect(kv.cacheHitRatePct).toBe(85.3);

    const wf = resolveCaseWaterfall(agentDetail.cases[0]!, wires);
    expect(wf?.ttftMs).toBe(322.5);
    // Counts alone carry no evidence of output frames, even with a known TTFB.
    for (const n of [1, 2, 30]) {
      const noOutput = Array.from({ length: n }, () => ({
        ...wires[0]!,
        timings: { ...wires[0]!.timings, ttftMs: undefined },
      }));
      const partial = resolveCaseWaterfall(agentDetail.cases[0]!, noOutput);
      expect(partial?.ttftMs).toBeUndefined();
      expect(partial?.decodeTps).toBeUndefined();
      expect(
        computeEnrichedRunMetrics(agentDetail, noOutput).ttftDistribution,
      ).toBeUndefined();
    }
    expect(wf?.e2eTps).toBeGreaterThan(0);
    expect(wf?.prefillTps).toBeGreaterThan(0);

    const enriched = computeEnrichedRunMetrics(agentDetail, wires);
    expect(enriched.ttftDistribution?.count).toBe(2);
    expect(enriched.cacheHitRatePct).toBe(85.3);
    expect(enriched.cacheSavingsPct).toBeUndefined();
    expect(enriched.totalCacheReadTokens).toBe(35328);
    expect(enriched.protocolBreakdown).toHaveLength(1);

    const steps = extractAgentStepTelemetry(agentDetail.cases);
    expect(steps).toHaveLength(2);
    expect(steps[1]?.cacheReadTokens).toBe(256);

    const withCacheCheck = validateChannelCheck(
      createValidCheckInput({ includePromptCache: true }),
    );
    expect(withCacheCheck.valid).toBe(true);
    expect(withCacheCheck.payload.includePromptCache).toBe(true);
    expect(ChannelCheckSchema.safeParse(withCacheCheck.payload).success).toBe(
      true,
    );
  });

  test("protocolBreakdown does not mix E2E TPS into decode TPS averages and HTML report distinguishes non-streaming cases", () => {
    const detail: RunDetail = {
      id: "run_report_tps_stream",
      targetId: null,
      targetName: "api.example.com",
      preset: "standard",
      models: ["gpt-6.3-astra"],
      protocols: ["openai-chat", "openai-responses"],
      suites: ["scenario", "long-task"],
      status: "completed",
      budgetLimitUsd: 1,
      estimatedCostUsd: 0.005,
      totalInputTokens: 722,
      totalOutputTokens: 70,
      caseTotal: 5,
      casePassed: 4,
      caseFailed: 1,
      caseWarned: 0,
      caseFlaky: 0,
      rubricId: "relay-production",
      rubricVersion: "1.0.0",
      traceMode: "compact",
      errorBreakdown: {},
      scorecard: {
        overall: 55,
        grade: "D",
        stability: { score: 0, testedCount: 1, passedCount: 0, highlights: [] },
        protocolCompliance: {
          score: 100,
          testedCount: 4,
          passedCount: 4,
          highlights: [],
        },
        billingIntegrity: {
          score: 0,
          testedCount: 0,
          passedCount: 0,
          highlights: [],
        },
        modelAuthenticity: {
          score: 0,
          testedCount: 0,
          passedCount: 0,
          highlights: [],
        },
      },
      gatePassed: false,
      gateFailures: ["Failed cases 1 > maxFailedCases 0"],
      gateFailureCodes: ["MAX_FAILED_CASES"],
      startedAt: "2026-12-28T10:43:25Z",
      finishedAt: "2026-12-28T10:43:49Z",
      createdAt: "2026-12-28T10:43:25Z",
      config: {
        baseUrl: "https://api.example.com",
        preset: "standard",
        models: ["gpt-6.3-astra"],
        protocols: ["openai-chat", "openai-responses"],
        crossProtocolMatrix: true,
        drivers: ["codex-sdk", "raw"],
        rubric: "relay-production",
        traceMode: "compact",
        concurrency: 1,
      },
      cases: [
        {
          id: "c_fail",
          runId: "run_report_tps_stream",
          seq: 0,
          suiteId: "long-task",
          caseId: "long_task.openai-responses.codex-sdk.cursor-chain",
          title: "cursor-chain",
          protocol: "openai-responses",
          driver: "codex-sdk",
          model: "gpt-6.3-astra",
          status: "failed",
          severity: "critical",
          attempts: 1,
          durationMs: 4192,
          assertions: [],
          diagnostics: [],
          metrics: {},
          wireIds: [],
          createdAt: "2026-12-28T10:43:29Z",
        },
        {
          id: "c_chat_json",
          runId: "run_report_tps_stream",
          seq: 1,
          suiteId: "scenario",
          caseId: "scenario.openai-chat.raw.answer.json",
          title: "answer json",
          protocol: "openai-chat",
          driver: "raw",
          model: "gpt-6.3-astra",
          status: "passed",
          severity: "info",
          attempts: 1,
          durationMs: 2153,
          ttftMs: 2151,
          waterfall: {
            ttfbMs: 2151,
            ttftMs: 2151,
            ttfcMs: 2151,
            decodeDurationMs: 0.18,
            totalMs: 2151.32,
            e2eTps: 2.32,
            prefillTps: 9.3,
            stallCount: 0,
            totalStallMs: 0,
            frameCount: 0,
            fakeStreamingDetected: false,
          },
          usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 },
          assertions: [],
          diagnostics: [],
          metrics: {},
          wireIds: [],
          createdAt: "2026-12-28T10:43:31Z",
        },
        {
          id: "c_chat_lookup",
          runId: "run_report_tps_stream",
          seq: 2,
          suiteId: "scenario",
          caseId: "scenario.openai-chat.raw.lookup.stream",
          title: "lookup stream",
          protocol: "openai-chat",
          driver: "raw",
          model: "gpt-6.3-astra",
          status: "passed",
          severity: "info",
          attempts: 1,
          durationMs: 5053,
          ttftMs: 2497,
          tps: 331,
          waterfall: {
            ttfbMs: 2497,
            ttftMs: 2497,
            ttfcMs: 2497,
            decodeDurationMs: 54.38,
            totalMs: 2551.35,
            decodeTps: 331,
            e2eTps: 7.06,
            prefillTps: 57.27,
            tpotMs: 3.2,
            itlP95Ms: 54.16,
            maxItlMs: 54.16,
            stallCount: 0,
            totalStallMs: 0,
            frameCount: 7,
            fakeStreamingDetected: false,
          },
          usage: { inputTokens: 321, outputTokens: 25, totalTokens: 346 },
          assertions: [],
          diagnostics: [],
          metrics: {},
          wireIds: [],
          createdAt: "2026-12-28T10:43:38Z",
        },
        {
          id: "c_resp_json",
          runId: "run_report_tps_stream",
          seq: 3,
          suiteId: "scenario",
          caseId: "scenario.openai-responses.raw.answer.json",
          title: "responses answer json",
          protocol: "openai-responses",
          driver: "raw",
          model: "gpt-6.3-astra",
          status: "passed",
          severity: "info",
          attempts: 1,
          durationMs: 2644,
          ttftMs: 2642,
          waterfall: {
            ttfbMs: 2642,
            ttftMs: 2642,
            ttfcMs: 2642,
            decodeDurationMs: 0.03,
            totalMs: 2642.24,
            e2eTps: 1.89,
            prefillTps: 7.57,
            stallCount: 0,
            totalStallMs: 0,
            frameCount: 0,
            fakeStreamingDetected: false,
          },
          usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 },
          assertions: [],
          diagnostics: [],
          metrics: {},
          wireIds: [],
          createdAt: "2026-12-28T10:43:41Z",
        },
        {
          id: "c_resp_fake",
          runId: "run_report_tps_stream",
          seq: 4,
          suiteId: "scenario",
          caseId: "scenario.openai-responses.raw.fake.stream",
          title: "fake stream",
          protocol: "openai-responses",
          driver: "raw",
          model: "gpt-6.3-astra",
          status: "passed",
          severity: "info",
          attempts: 1,
          durationMs: 1200,
          ttftMs: 1180,
          waterfall: {
            ttfbMs: 1180,
            ttftMs: 1180,
            ttfcMs: 1180,
            decodeDurationMs: 20,
            totalMs: 1200,
            e2eTps: 50,
            stallCount: 0,
            totalStallMs: 0,
            frameCount: 1,
            fakeStreamingDetected: true,
          },
          usage: { inputTokens: 20, outputTokens: 60, totalTokens: 80 },
          assertions: [],
          diagnostics: [],
          metrics: {},
          wireIds: [],
          createdAt: "2026-12-28T10:43:43Z",
        },
      ],
      fingerprintReports: [],
    };

    const enriched = computeEnrichedRunMetrics(detail);
    const chatProto = enriched.protocolBreakdown.find(
      (p) => p.protocol === "openai-chat",
    );
    const respProto = enriched.protocolBreakdown.find(
      (p) => p.protocol === "openai-responses",
    );
    // openai-chat has decodeTps=331 from lookup.stream; answer.json e2eTps=2.32 must NOT dilute it
    expect(chatProto?.tps).toBe(331);
    expect(chatProto?.avgDecodeTps).toBe(331);
    expect(chatProto?.avgE2eTps).toBe(4.7);
    // openai-responses has no decodeTps; falls back cleanly to mean(e2eTps)
    expect(respProto?.tps).toBe(25.9);
    expect(respProto?.avgDecodeTps).toBeUndefined();
    expect(respProto?.avgE2eTps).toBe(25.9);

    const htmlZh = buildRunHtmlReport(detail, { locale: "zh" });
    expect(htmlZh).toContain("非流式");
    expect(htmlZh).toContain("真流式");
    expect(htmlZh).toContain("假流式");
    // Should accurately reflect stability failure, not falsely claim authenticity tampering
    expect(htmlZh).not.toContain("检测到严重协议故障或真伪异常");
    expect(htmlZh).toContain("稳定性");

    const htmlEn = buildRunHtmlReport(detail, { locale: "en" });
    expect(htmlEn).toContain("Non-stream");
    expect(htmlEn).not.toContain(
      "Critical protocol, billing, or authenticity defects detected",
    );
  });
});

describe("TargetEndpointFields & CreateMonitorCard direct endpoint support", () => {
  test("shouldAutoSelectFirstTarget stops snapping back once user chooses Direct Base URL or starts typing", () => {
    // Initial async load of targets auto-selects first target
    expect(
      shouldAutoSelectFirstTarget({
        autoSelectFirst: true,
        userChoseDirect: false,
        targetName: "",
        baseUrl: "",
        apiKey: "",
        targetCount: 2,
      }),
    ).toBe(true);

    // Explicitly switching to Direct Base URL must NOT snap back to saved target
    expect(
      shouldAutoSelectFirstTarget({
        autoSelectFirst: true,
        userChoseDirect: true,
        targetName: "",
        baseUrl: "",
        apiKey: "",
        targetCount: 2,
      }),
    ).toBe(false);

    // Already typing Base URL or API Key must NOT be overwritten when targets finish loading
    expect(
      shouldAutoSelectFirstTarget({
        autoSelectFirst: true,
        userChoseDirect: false,
        targetName: "",
        baseUrl: "https://api.vendor.com",
        apiKey: "",
        targetCount: 1,
      }),
    ).toBe(false);
    expect(
      shouldAutoSelectFirstTarget({
        autoSelectFirst: true,
        userChoseDirect: false,
        targetName: "",
        baseUrl: "",
        apiKey: "sk-live-123",
        targetCount: 1,
      }),
    ).toBe(false);
  });

  test("deriveMonitorTargetName produces valid non-colliding TargetCreateInputSchema names", () => {
    const first = deriveMonitorTargetName({
      baseUrl: "https://api.vendor.com/v1",
      monitorName: "主力巡检",
      existingTargetNames: [],
    });
    expect(first).toBe("api.vendor.com");
    expect(TargetCreateInputSchema.shape.name.safeParse(first).success).toBe(
      true,
    );

    const localPort = deriveMonitorTargetName({
      baseUrl: "http://127.0.0.1:8080/v1",
      existingTargetNames: [],
    });
    expect(localPort).toBe("127.0.0.1-8080");
    expect(
      TargetCreateInputSchema.shape.name.safeParse(localPort).success,
    ).toBe(true);

    // Never collides with existing saved targets
    const deduped = deriveMonitorTargetName({
      baseUrl: "https://api.vendor.com/v1",
      existingTargetNames: ["api.vendor.com", "api.vendor.com-2"],
    });
    expect(deduped).toBe("api.vendor.com-3");
    expect(TargetCreateInputSchema.shape.name.safeParse(deduped).success).toBe(
      true,
    );

    // Handles malformed URLs / non-ASCII cleanly with safe fallback
    const fallback = deriveMonitorTargetName({
      baseUrl: "not-a-url",
      monitorName: "中文巡检",
      existingTargetNames: [],
    });
    expect(fallback).toBe("relay-target");
    expect(sanitizeTargetName("  prod / opus@1  ")).toBe("prod-opus-1");
  });

  test("CreateMonitorCard renders Direct Base URL and API Key inputs when no targets are saved", () => {
    const html = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(CreateMonitorCard, {
          targets: [],
          onCreated: async () => undefined,
          onError: () => undefined,
          onNavigateTargets: () => undefined,
        }),
      ),
    );
    expect(html).not.toContain("尚未保存任何目标");
    expect(html).not.toContain("No targets saved");
    expect(html).toContain('placeholder="https://api.vendor.com"');
    expect(html).toContain('placeholder="sk-..."');
  });
});

describe("TestSets UX helpers: localization, type-aware operators, readiness & verdict previews", () => {
  test("localizeTemplateMeta returns crisp non-truncated localized titles for built-in templates", () => {
    const zh = localizeTemplateMeta(
      "tpl-cache-ttft-bar",
      "KV Cache & Latency Bar",
      "fallback",
      "zh",
    );
    expect(zh.title).toBe("缓存命中与首字延迟验收");
    expect(zh.audience).toContain("适合：");
    expect(zh.badge).toBe("性能与缓存");

    const en = localizeTemplateMeta(
      "tpl-authenticity-billing",
      "Model Authenticity",
      "fallback",
      "en",
    );
    expect(en.title).toBe("Authenticity & Billing Audit");
    expect(en.badge).toBe("Forensics");
  });

  test("getOperatorsForMetric restricts operators by metric valueType and picks sensible defaults", () => {
    const ttft = METRIC_CATALOG.find((m) => m.key === "ttft.p95Ms");
    const ttftOps = getOperatorsForMetric(ttft).map((o) => o.value);
    expect(ttftOps).toContain("<=");
    expect(ttftOps).toContain("between");
    expect(ttftOps).not.toContain("contains");
    expect(ttftOps).not.toContain("json_valid");
    expect(getDefaultOperatorAndTarget(ttft)).toEqual({
      op: "<=",
      target: 2500,
    });

    const outText = METRIC_CATALOG.find((m) => m.key === "output.text");
    const textOps = getOperatorsForMetric(outText).map((o) => o.value);
    expect(textOps).toContain("contains");
    expect(textOps).toContain("json_valid");
    expect(textOps).not.toContain("<=");

    const aiPassed = METRIC_CATALOG.find((m) => m.key === "ai.passed");
    expect(getDefaultOperatorAndTarget(aiPassed)).toEqual({
      op: "==",
      target: true,
    });
  });

  test("analyzeTestSetReadiness detects empty prompts, oversized matrices, and missing probe dependencies", () => {
    const draft = createStarterTestSetDraft("custom_prompt", "1");
    // Blank custom prompt starter starts with empty prompt -> blocking error
    const blankIssues = analyzeTestSetReadiness(draft);
    expect(blankIssues.some((i) => i.id.startsWith("empty-prompt-"))).toBe(
      true,
    );

    // Fill prompt and add a cache summary rule without usage probe -> actionable warning with quickFixProbeSuite
    draft.definition.cases[0]!.prompt = "Say hello";
    draft.definition.standard!.rules.push({
      id: "r-cache",
      field: "cache.hitRatePct",
      op: ">=",
      target: 50,
      caseSensitive: true,
      severity: "hard_fail",
      missingPolicy: "fail",
      weight: 20,
    });
    const depIssues = analyzeTestSetReadiness(draft);
    expect(depIssues.filter((i) => i.severity === "error")).toHaveLength(0);
    const cacheWarn = depIssues.find((i) => i.id === "dep-usage-probe");
    expect(cacheWarn?.severity).toBe("warn");
    expect(cacheWarn?.quickFixProbeSuite).toBe("usage");
    expect(cacheWarn?.quickFixProbeRule).toBe("LC-USAGE-002");
  });

  test("buildVerdictTierPreviews, duplicateCustomCase, and getImportSampleContent work cleanly", () => {
    const probeBar = createStarterTestSetDraft("probe_bar", "1");
    const tiers = buildVerdictTierPreviews(probeBar.definition.standard!, "zh");
    expect(tiers).toHaveLength(3);
    expect(tiers[0]?.tone).toBe("ok");
    expect(tiers[0]?.condition).toContain("2 条底线全过");
    expect(tiers[2]?.tone).toBe("err");

    const promptDraft = createStarterTestSetDraft("custom_prompt", "2");
    const copy = duplicateCustomCase(promptDraft.definition.cases[0]!, [
      "case-1",
    ]);
    expect(copy.id).toBe("case-1-copy");
    expect(copy.title).toContain("副本");

    expect(getImportSampleContent("yaml")).toContain("definition:");
    expect(getImportSampleContent("csv")).toContain("id,title,prompt");
    expect(JSON.parse(getImportSampleContent("json")).name).toBe(
      "demo-release-bar",
    );
  });

  test("liveRunState reducer tracks planned cases, active steps, rich wire metrics, budget, and findings cleanly", () => {
    let state = createInitialLiveRunState("run_live_1");
    expect(state.status).toBe("connecting");

    state = applyRunEventToLiveState(
      state,
      {
        seq: 1,
        runId: "run_live_1",
        timestamp: "2026-12-29T10:00:00.000Z",
        type: "run.started",
        totalCases: 2,
        targetName: "127.0.0.1:8080",
        budgetLimitUsd: 8,
        testSetName: "relay-full-audit",
        plannedCases: [
          {
            caseId: "fingerprint.anthropic-messages.five_layer",
            suiteId: "fingerprint",
            protocol: "anthropic-messages",
            driver: "raw",
            model: "claude-opus-5.6",
            title: "Six-engine model authenticity forensics",
            totalSteps: 8,
          },
          {
            caseId: "protocol.anthropic-messages.basic",
            suiteId: "protocol",
            protocol: "anthropic-messages",
            driver: "raw",
            model: "claude-opus-5.6",
            title: "Basic connectivity",
          },
        ],
      },
      "zh",
    );
    expect(state.status).toBe("running");
    expect(state.cases).toHaveLength(2);
    expect(state.cases[0]?.status).toBe("queued");
    expect(state.budgetLimitUsd).toBe(8);

    state = applyRunEventToLiveState(
      state,
      {
        seq: 2,
        runId: "run_live_1",
        timestamp: "2026-12-29T10:00:01.000Z",
        type: "case.started",
        caseId: "fingerprint.anthropic-messages.five_layer",
        suiteId: "fingerprint",
        protocol: "anthropic-messages",
        driver: "raw",
        model: "claude-opus-5.6",
        title: "Six-engine model authenticity forensics",
        totalSteps: 8,
      },
      "zh",
    );
    expect(state.cases[0]?.status).toBe("running");

    const wireEv: RunEvent = {
      seq: 3,
      runId: "run_live_1",
      timestamp: "2026-12-29T10:00:02.000Z",
      type: "wire.captured",
      caseId: "fingerprint.anthropic-messages.five_layer",
      wireId: "w_1",
      protocol: "anthropic-messages",
      method: "POST",
      endpoint: "/v1/messages",
      stream: true,
      statusCode: 200,
      ttftMs: 380,
      totalMs: 2400,
      inputTokens: 12000,
      outputTokens: 320,
      reasoningTokens: 190,
      cacheReadTokens: 11200,
    };
    state = applyRunEventToLiveState(state, wireEv, "zh");
    expect(state.wireCount).toBe(1);
    expect(state.cases[0]?.lastWire?.endpoint).toBe("/v1/messages");
    expect(state.cases[0]?.lastWire?.cacheReadTokens).toBe(11200);
    const formattedWire = formatLiveRunEvent(wireEv, "zh");
    expect(formattedWire).toContain("/v1/messages");
    expect(formattedWire).toContain("HTTP 200");
    expect(formattedWire).toContain("TTFT 380ms");
    expect(formattedWire).not.toBe("wire.captured");

    state = applyRunEventToLiveState(
      state,
      {
        seq: 4,
        runId: "run_live_1",
        timestamp: "2026-12-29T10:00:04.000Z",
        type: "step.completed",
        caseId: "fingerprint.anthropic-messages.five_layer",
        stepIndex: 3,
        totalSteps: 8,
        summary:
          "[L3s_sequence_fingerprint] fail: top1=deepseek-v4.1-flash-1214 (margin=0.69)",
        durationMs: 3100,
      },
      "zh",
    );
    expect(state.cases[0]?.completedSteps).toBe(4);
    expect(
      localizeStepSummary(state.cases[0]!.latestStep!.summary, "zh"),
    ).toContain("序列指纹");

    state = applyRunEventToLiveState(
      state,
      {
        seq: 5,
        runId: "run_live_1",
        timestamp: "2026-12-29T10:00:05.000Z",
        type: "budget.updated",
        estimatedCostUsd: 1.25,
        budgetLimitUsd: 8,
        totalTokens: 45000,
      },
      "zh",
    );
    expect(state.estimatedCostUsd).toBe(1.25);
    expect(state.totalTokens).toBe(45000);
  });

  test("calibrationHistory helpers format all 6 stages, redact endpoint query secrets, and extract v2 signals", () => {
    const stages = createInitialCalibrationStages();
    expect(stages).toHaveLength(6);
    expect(formatCalibrationStageLabel("tokenizer", "zh")).toContain("12 维");
    expect(formatCalibrationStageLabel("crypto_signature", "en")).toContain(
      "Signature",
    );
    expect(
      redactCalibrationEndpoint(
        "",
        "https://relay.example.com/v1?api_key=sk-secret-123",
      ),
    ).toBe("https://relay.example.com/v1");
    expect(
      redactCalibrationEndpoint("prod-official", "https://ignored.example.com"),
    ).toBe("prod-official");
    const signals = extractProfileSignals({
      schemaVersion: 2,
      modelId: "claude-opus-5.6",
      family: "claude",
      aliases: [],
      source: "calibrated-official",
      version: "2.0.0",
      tokenizerDeltaVector: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
      supportsCryptoSignature: true,
      singleTokenCells: { num_1_100_en: { "42": 1 } },
      behavioralFeatures: { conciseness_norm: 0.7 },
      quantizationBaseline: { determinismRate: 1 },
      updatedAt: "2026-12-29T00:00:00.000Z",
    });
    expect(signals).toEqual(["1TOK", "12D", "BHV", "QNT", "SIG"]);
  });

  test("CheckTaskConfigCard renders Custom TestSet summary card exactly once", () => {
    const selectedTestSet = {
      id: "ts_1",
      name: "my-bar",
      title: "Unique Production Bar",
      description: "desc",
      tags: [],
      version: 2,
      defaultConcurrency: 2,
      probeCount: 2,
      caseCount: 3,
      ruleCount: 4,
      hasAiReview: false,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const render = (staleTestSet: boolean) =>
      renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(CheckTaskConfigCard, {
            drivers: [],
            testSets: staleTestSet ? [] : [selectedTestSet],
            selectedTestSet,
            staleTestSet,
            level: "quick",
            levelLabels: {
              quick: "Quick",
              standard: "Standard",
              thorough: "Thorough",
              agent: "Agent",
            },
            protocols: ["openai-chat"],
            agents: [],
            tasks: ["cursor-chain"],
            steps: 10,
            rounds: 2,
            concurrencyField: "Parallel pairs",
            maxUsd: 1,
            includePromptCache: false,
            totalRuns: 2,
            valid: !staleTestSet,
            estimate: "",
            onSelectTestSet: () => undefined,
            onSelectLevel: () => undefined,
            onToggleProtocol: () => undefined,
            onToggleTask: () => undefined,
            onToggleAgent: () => undefined,
            onTogglePromptCache: () => undefined,
            onStepsChange: () => undefined,
            onRoundsChange: () => undefined,
            onMaxUsdChange: () => undefined,
            onPreviewPlan: () => undefined,
            onStartCheck: () => undefined,
          }),
        ),
      );
    const html = render(false);
    expect(html).toContain("Parallel pairs");
    const occurrences = html.split("Unique Production Bar").length - 1;
    // Appears once in <option> and once in the summary card (never 3x duplicated!)
    expect(occurrences).toBe(2);
    expect(html.split("inset-tile stack-xs mb-md").length - 1).toBe(1);
    const removed = render(true);
    expect(removed).toMatch(/<option[^>]*disabled[^>]*selected[^>]*>my-bar/);
    expect(removed).not.toContain("Unique Production Bar");
    expect(removed).not.toContain("Quick");
    expect(removed.match(/<button[^>]*disabled/g)).toHaveLength(2);
  });

  test("TestSets helpers count defaultMatrix/efforts/variants, format between cleanly, and require explicit selection after playbook deletion", () => {
    const baseCase = {
      id: "c1",
      tags: [],
      required: false,
      weight: 1,
      thinkingModes: ["default" as const],
      useTools: false,
      prompt: "hi",
      streams: [false],
      toolChoice: "auto" as const,
      calls: [],
      rules: [],
    };
    expect(
      countCaseMatrixVariants(baseCase, {
        streams: [false, true],
        thinkingModes: ["disabled", "enabled"],
      }),
    ).toBe(4);
    expect(
      countCaseMatrixVariants({
        ...baseCase,
        matrix: {
          streams: [false, true],
          thinkingEfforts: ["low", "high"],
          variants: [{ id: "v1" }, { id: "v2" }],
        },
      }),
    ).toBe(8);

    expect(formatRuleTargetValue([10, 100], "between")).toBe("10, 100");
    expect(parseRuleTargetInput("10, 100", "between")).toEqual([10, 100]);
    expect(parseRuleTargetInput("0.25", "<=")).toBe(0.25);

    const state = {
      ...createInitialWorkbenchState("relay-a"),
      testSetName: "deleted-bar",
      modelsText: "gpt-5",
    };
    const channel = savedChannel(state.targetName);
    const activePayload = buildRunPayload(
      state,
      {
        name: "deleted-bar",
        id: "ts_a",
        version: 1,
      },
      channel,
    );
    expect("testSetName" in activePayload && activePayload.testSetName).toBe(
      "deleted-bar",
    );
    expect("protocols" in activePayload).toBe(false);

    for (const missing of [null, { name: "other", id: "ts_b", version: 1 }]) {
      expect(() => buildRunPayload(state, missing, channel)).toThrow(
        /playbook/i,
      );
    }
    const preset = buildRunPayload(
      { ...state, testSetName: "" },
      null,
      channel,
    );
    expect("testSetName" in preset).toBe(false);
    expect("protocols" in preset).toBe(true);
  });

  test("run diagnostics, reports, and CasesDiagnosticsTab surface early termination reasons and multi-model filters", () => {
    const partialDetail: RunDetail = {
      id: "run_partial_01",
      targetName: "relay-multi",
      status: "failed",
      errorMessage: "Run timed out after 300000ms",
      createdAt: "2026-12-30T04:03:49Z",
      startedAt: "2026-12-30T04:03:49Z",
      finishedAt: "2026-12-30T04:08:49Z",
      preset: "standard",
      rubricId: "relay-production",
      rubricVersion: "1.0.0",
      gatePassed: false,
      gateFailures: [],
      models: ["gpt-6-astra", "gpt-6-sol", "gpt-6.1-sol"],
      protocols: ["openai-chat", "openai-responses"],
      suites: ["protocol"],
      traceMode: "compact",
      budgetLimitUsd: 5,
      errorBreakdown: {},
      totalInputTokens: 1000,
      totalOutputTokens: 200,
      estimatedCostUsd: 0.05,
      caseTotal: 6,
      casePassed: 1,
      caseFailed: 1,
      caseWarned: 0,
      caseFlaky: 0,
      config: {
        targetName: "relay-multi",
        models: ["gpt-6-astra", "gpt-6-sol", "gpt-6.1-sol"],
        protocols: ["openai-chat", "openai-responses"],
        crossProtocolMatrix: false,
        drivers: ["raw"],
        preset: "standard",
        rubric: "relay-production",
        traceMode: "compact",
        concurrency: 3,
      },
      scorecard: {
        overall: 60,
        grade: "C",
        stability: { score: 0, passedCount: 0, testedCount: 0, highlights: [] },
        protocolCompliance: {
          score: 50,
          passedCount: 1,
          testedCount: 2,
          highlights: [],
        },
        billingIntegrity: {
          score: 0,
          passedCount: 0,
          testedCount: 0,
          highlights: [],
        },
        modelAuthenticity: {
          score: 0,
          passedCount: 0,
          testedCount: 0,
          highlights: [],
        },
      },
      cases: [
        {
          id: "c1",
          runId: "run_partial_01",
          seq: 0,
          caseId: "protocol.openai-chat.basic@gpt-6-astra",
          suiteId: "protocol",
          title: "[gpt-6-astra] [openai-chat] Non-stream connectivity & schema",
          model: "gpt-6-astra",
          protocol: "openai-chat",
          driver: "raw",
          status: "passed",
          severity: "info",
          durationMs: 500,
          attempts: 1,
          createdAt: "2026-12-30T04:03:51Z",
          assertions: [
            {
              id: "a1",
              name: "Case execution completed",
              passed: true,
              severity: "info",
              message: "HTTP 200",
            },
          ],
          diagnostics: [],
          metrics: {},
          wireIds: [],
        },
        {
          id: "c2",
          runId: "run_partial_01",
          seq: 1,
          caseId: "protocol.openai-responses.basic@gpt-6-sol",
          suiteId: "protocol",
          title:
            "[gpt-6-sol] [openai-responses] Non-stream connectivity & schema",
          model: "gpt-6-sol",
          protocol: "openai-responses",
          driver: "raw",
          status: "failed",
          severity: "error",
          durationMs: 400,
          attempts: 1,
          createdAt: "2026-12-30T04:03:52Z",
          assertions: [
            {
              id: "a2",
              name: "HTTP 200",
              passed: false,
              severity: "error",
              message: "HTTP 400",
            },
          ],
          diagnostics: [],
          metrics: {},
          wireIds: [],
        },
      ],
      fingerprintReports: [],
    };

    // 1. Diagnostic findings surface termination reason first even when failures also exist
    const findings = buildRunDiagnosticHighlights(partialDetail, [], "zh");
    expect(findings[0]?.id).toBe("run-terminated");
    expect(findings[0]?.title).toContain("2/6");
    expect(findings[0]?.detail).toContain("Run timed out after 300000ms");

    // 2. Exported HTML and Markdown include errorMessage and unexecuted planned models
    const html = buildRunHtmlReport(partialDetail, { locale: "zh" });
    expect(html).toContain("Run timed out after 300000ms");
    expect(html).toContain("计划 6 项、实际执行 2 项用例");
    expect(html).toContain("<td>gpt-6.1-sol</td><td>—</td><td>—</td>");
    const md = buildRunMarkdownReport(partialDetail, "zh");
    expect(md).toContain("Run timed out after 300000ms");

    // 2b. Partial-pass early-terminated runs never get green "Audit Passed" / "Recommended Primary" / "all-passed"
    const partialPassTimedOut: RunDetail = {
      ...partialDetail,
      status: "failed",
      caseTotal: 6,
      casePassed: 1,
      caseFailed: 0,
      cases: [partialDetail.cases[0]!],
      scorecard: {
        ...partialDetail.scorecard,
        overall: 100,
        grade: "A",
        protocolCompliance: {
          score: 100,
          passedCount: 1,
          testedCount: 1,
          highlights: [],
        },
      },
      errorMessage: "Line 1 timeout\nLine 2 detail",
    };
    expect(buildRunRecommendation(partialPassTimedOut, "zh").tone).toBe("err");
    expect(
      buildRunRecommendation(
        { ...partialPassTimedOut, status: "budget_exceeded" },
        "zh",
      ).tone,
    ).toBe("warn");
    const partialHtml = buildRunHtmlReport(partialPassTimedOut, {
      locale: "zh",
    });
    expect(partialHtml).not.toContain('class="exec-callout ok"');
    expect(partialHtml).not.toContain("验收通过");
    expect(partialHtml).toContain("计划 6 项、实际执行 1 项用例");
    const partialMd = buildRunMarkdownReport(partialPassTimedOut, "zh");
    expect(partialMd).toContain("Line 1 timeout Line 2 detail");

    const budgetTrippedOnLastCase: RunDetail = {
      ...partialPassTimedOut,
      status: "budget_exceeded",
      caseTotal: 1,
      casePassed: 1,
    };
    const budgetFindings = buildRunDiagnosticHighlights(
      budgetTrippedOnLastCase,
      [],
      "zh",
    );
    expect(budgetFindings[0]?.id).toBe("run-terminated");
    expect(budgetFindings.some((f) => f.id === "all-passed")).toBe(false);

    // 3. cleanCaseTitle strips both dotted/dashed model prefix and protocol prefix while preserving TestSet probe labels
    expect(
      cleanCaseTitle(
        "[gpt-6.1-sol] [openai-chat] Non-stream connectivity & schema",
        "en",
        "gpt-6.1-sol",
        "openai-chat",
      ),
    ).toBe("Non-stream connectivity & schema");
    expect(
      cleanCaseTitle(
        "[gpt-6-astra] [openai-chat] Non-stream connectivity & schema",
        "en",
        "gpt-6-astra",
        "openai-chat",
      ),
    ).toBe("Non-stream connectivity & schema");
    expect(
      cleanCaseTitle(
        "[gpt-6.1-sol] [cache-probe] [openai-chat] Prompt cache check",
        "en",
        "gpt-6.1-sol",
        "openai-chat",
      ),
    ).toBe("[cache-probe] [openai-chat] Prompt cache check");

    // 4. CasesDiagnosticsTab renders multi-model filter chips (including 0-count unexecuted models) and row badges
    const casesMarkup = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(CasesDiagnosticsTab, {
          cases: partialDetail.cases,
          plannedModels: partialDetail.models,
          onCopyError: () => undefined,
        }),
      ),
    );
    expect(casesMarkup).toContain("gpt-6-astra");
    expect(casesMarkup).toContain("gpt-6-sol");
    expect(casesMarkup).toContain("gpt-6.1-sol");
    expect(casesMarkup).toContain("case-model-code");
    expect(casesMarkup).not.toContain("[openai-chat]");

    // 5. In-flight zero-cache runs without persisted economics omit cacheSpeedupRatio
    const zeroCacheDetail: RunDetail = {
      ...partialDetail,
      status: "completed",
      errorMessage: undefined,
      economics: {
        totalEstimatedCostUsd: 0.12,
        targetCostUsd: 0.12,
        validOutputTokens: 100,
        totalInputTokens: 12000,
      },
      cases: [
        {
          ...partialDetail.cases[0]!,
          usage: {
            inputTokens: 12000,
            outputTokens: 18,
            cacheReadInputTokens: 0,
            totalTokens: 12018,
          },
          usageAudit: {
            reported: {
              inputTokens: 4000,
              outputTokens: 6,
              cacheReadInputTokens: 0,
            },
            estimatedLocalInputTokens: 4000,
            estimatedLocalOutputTokens: 6,
            tokenizerMethod: "o200k_base",
            tokenizerConfidence: "exact",
            cacheReadObserved: false,
            cacheSpeedupRatio: 1.15,
            cacheSavingsPct: 0,
            anomalies: [],
          },
        },
      ],
    };
    expect(
      computeCaseKvSummary(zeroCacheDetail.cases[0]!).speedupRatio,
    ).toBeUndefined();
    expect(
      computeEnrichedRunMetrics(zeroCacheDetail, []).cacheSpeedupRatio,
    ).toBeUndefined();
    expect(
      computeEnrichedRunMetrics(
        { ...zeroCacheDetail, economics: undefined },
        [],
      ).cacheSpeedupRatio,
    ).toBeUndefined();

    // 6. Fake-cache diagnosis, global input-weighted cacheSavingsPct, true frame-level ITL P95, and transparent custom rule/baseline scores
    const frameDeltas = [
      ...Array.from({ length: 20 }, (_, idx) => ({
        seq: idx,
        receivedAtMs: 500 + idx * 50,
        deltaMs: idx === 0 ? 500 : 50,
        data: JSON.stringify({ choices: [{ delta: { content: "a" } }] }),
        isComment: false,
        byteLength: 40,
      })),
      {
        seq: 20,
        receivedAtMs: 13_650,
        deltaMs: 12_150,
        data: JSON.stringify({ choices: [{ delta: { content: "b" } }] }),
        isComment: false,
        byteLength: 40,
      },
    ];
    const mixedDetail: RunDetail = {
      ...partialDetail,
      status: "completed",
      errorMessage: undefined,
      caseTotal: 3,
      casePassed: 1,
      caseWarned: 1,
      caseFailed: 1,
      totalInputTokens: 30_000,
      totalOutputTokens: 300,
      scorecard: {
        overall: 54,
        grade: "F",
        stability: { score: 0, testedCount: 0, passedCount: 0, highlights: [] },
        protocolCompliance: {
          score: 49,
          testedCount: 1,
          passedCount: 0,
          highlights: [],
        },
        billingIntegrity: {
          score: 61,
          testedCount: 2,
          passedCount: 1,
          highlights: [],
        },
        modelAuthenticity: {
          score: 0,
          testedCount: 0,
          passedCount: 0,
          highlights: [],
        },
      },
      economics: {
        totalEstimatedCostUsd: 0.25,
        targetCostUsd: 0.25,
        validOutputTokens: 300,
        totalInputTokens: 30_000,
        totalCacheReadTokens: 16_000,
        cacheHitRatePct: 26.7,
        cacheSavingsPct: 24,
        cacheSpeedupRatio: 2,
      },
      evaluation: {
        testSetId: "ts_bar",
        testSetName: "relay-bar-2",
        testSetVersion: 1,
        verdict: "fail",
        verdictLabel: "不达标（拦截）",
        customScore: 0,
        passRatio: 0,
        hardFailures: 2,
        warnings: 0,
        requiredCasesFailed: 1,
        metrics: { "scorecard.overall": 54 },
        ruleResults: [
          {
            ruleId: "r-ttft",
            label: "ttft.p95Ms <=",
            field: "ttft.p95Ms",
            op: "<=",
            target: 2500,
            observedValue: 12000,
            passed: false,
            status: "fail",
            severity: "hard_fail",
            weight: 30,
            message: "failed",
          },
          {
            ruleId: "r-cache",
            label: "cache.hitRatePct >=",
            field: "cache.hitRatePct",
            op: ">=",
            target: 40,
            observedValue: 30.2,
            passed: false,
            status: "fail",
            severity: "hard_fail",
            weight: 30,
            message: "failed",
          },
          {
            ruleId: "r-info-note",
            label: "info check",
            field: "cases.total",
            op: ">=",
            target: 1,
            observedValue: 3,
            passed: true,
            status: "pass",
            severity: "info",
            weight: 0,
            message: "passed info",
          },
        ],
        summary: "不达标（拦截） (0/100) · 0/2 rules passed",
      },
      cases: [
        {
          ...partialDetail.cases[0]!,
          id: "case_genuine",
          caseId: "usage.openai-chat.prompt_cache@genuine",
          model: "genuine",
          status: "passed",
          usage: {
            inputTokens: 10_000,
            outputTokens: 100,
            cacheReadInputTokens: 8_000,
            totalTokens: 10_100,
          },
          usageAudit: {
            reported: {
              inputTokens: 10_000,
              outputTokens: 100,
              cacheReadInputTokens: 8_000,
            },
            estimatedLocalInputTokens: 10_000,
            estimatedLocalOutputTokens: 100,
            tokenizerMethod: "o200k_base",
            tokenizerConfidence: "exact",
            cacheReadObserved: true,
            cacheSpeedupRatio: 2.0,
            cacheSavingsPct: 72,
            anomalies: [],
          },
        },
        {
          ...partialDetail.cases[0]!,
          id: "case_fake",
          caseId: "usage.openai-chat.prompt_cache@fake",
          model: "fake",
          status: "failed",
          usage: {
            inputTokens: 10_000,
            outputTokens: 100,
            cacheReadInputTokens: 8_000,
            totalTokens: 10_100,
          },
          usageAudit: {
            reported: {
              inputTokens: 10_000,
              outputTokens: 100,
              cacheReadInputTokens: 8_000,
            },
            estimatedLocalInputTokens: 10_000,
            estimatedLocalOutputTokens: 100,
            tokenizerMethod: "o200k_base",
            tokenizerConfidence: "exact",
            cacheReadObserved: true,
            cacheSavingsPct: 0,
            anomalies: [
              "Suspected fabricated cache_read tokens on cold Turn 1 with unique prefix",
            ],
          },
        },
        {
          ...partialDetail.cases[0]!,
          id: "case_stream",
          caseId: "protocol.openai-chat.streaming@slow",
          model: "slow",
          status: "warning",
          ttftMs: 6000,
          maxItlMs: 12_150,
          usage: {
            inputTokens: 10_000,
            outputTokens: 100,
            cacheReadInputTokens: 0,
            totalTokens: 10_100,
          },
          waterfall: {
            ttfbMs: 500,
            ttftMs: 6000,
            totalMs: 13_600,
            itlP95Ms: 12_150,
            maxItlMs: 12_150,
            stallCount: 1,
            totalStallMs: 12_150,
            frameCount: 20,
            fakeStreamingDetected: false,
          },
        },
      ],
    };
    const mixedWires: WireExchange[] = [
      {
        id: "wire_stream_1",
        runId: mixedDetail.id,
        caseId: "protocol.openai-chat.streaming@slow",
        protocol: "openai-chat",
        traceMode: "compact",
        method: "POST",
        urlRedacted: "https://relay.example.com/v1/chat/completions",
        requestHeaders: {},
        requestBodyPreview: "",
        requestBodyTruncated: false,
        requestByteLength: 100,
        statusCode: 200,
        responseHeaders: { "content-type": "text/event-stream" },
        responseBodyPreview: "",
        responseBodyTruncated: false,
        responseByteLength: 800,
        timings: {
          startedAtMs: 0,
          completedAtMs: 13_600,
          totalMs: 13_600,
          chunkCount: 20,
          ttfbMs: 500,
          ttftMs: 500,
          p95ItlMs: 12_150,
          maxItlMs: 12_150,
        },
        sseStats: {
          isEventStream: true,
          frameCount: 20,
          commentCount: 0,
          hasDoneSentinel: true,
          utf8ReplacementCount: 0,
          invalidJsonFrames: 0,
          stallCount: 1,
          totalStallMs: 12_150,
          abortedByClient: false,
          abortedMidStream: false,
        },
        sseFrames: frameDeltas,
        createdAt: "2026-12-30T07:15:00Z",
      },
      // AI judge wire must be excluded from audited model ITL P95
      {
        id: "wire_judge_1",
        runId: mixedDetail.id,
        caseId: "protocol.openai-chat.streaming@slow::judge",
        protocol: "openai-chat",
        traceMode: "compact",
        method: "POST",
        urlRedacted: "https://judge.example.com/v1/chat/completions",
        requestHeaders: {},
        requestBodyPreview: "",
        requestBodyTruncated: false,
        requestByteLength: 100,
        statusCode: 200,
        responseHeaders: { "content-type": "text/event-stream" },
        responseBodyPreview: "",
        responseBodyTruncated: false,
        responseByteLength: 200,
        timings: {
          startedAtMs: 0,
          completedAtMs: 30_000,
          totalMs: 30_000,
          chunkCount: 3,
          ttfbMs: 500,
          ttftMs: 500,
          p95ItlMs: 19_000,
          maxItlMs: 19_000,
        },
        sseStats: {
          isEventStream: true,
          frameCount: 3,
          commentCount: 0,
          hasDoneSentinel: true,
          utf8ReplacementCount: 0,
          invalidJsonFrames: 0,
          stallCount: 2,
          totalStallMs: 29_000,
          abortedByClient: false,
          abortedMidStream: false,
        },
        sseFrames: [
          {
            seq: 0,
            receivedAtMs: 500,
            deltaMs: 500,
            data: JSON.stringify({ choices: [{ delta: { content: "j" } }] }),
            isComment: false,
            byteLength: 40,
          },
          {
            seq: 1,
            receivedAtMs: 19_500,
            deltaMs: 19_000,
            data: JSON.stringify({ choices: [{ delta: { content: "k" } }] }),
            isComment: false,
            byteLength: 40,
          },
          {
            seq: 2,
            receivedAtMs: 30_000,
            deltaMs: 10_500,
            data: "[DONE]",
            isComment: false,
            byteLength: 6,
          },
        ],
        createdAt: "2026-12-30T07:15:05Z",
      },
    ];

    const enrichedMixed = computeEnrichedRunMetrics(mixedDetail, mixedWires);
    expect(enrichedMixed.fakeCacheSuspected).toBe(true);
    // Backend economics is single source of truth for finalized runs
    expect(enrichedMixed.cacheHitRatePct).toBe(26.7);
    expect(enrichedMixed.cacheSavingsPct).toBe(24);
    expect(enrichedMixed.cacheSpeedupRatio).toBe(2);
    expect(enrichedMixed.targetCostUsd).toBe(0.25);
    expect(enrichedMixed.protocolBreakdown[0]?.cacheHitRatePct).toBe(26.7);
    // Per-case KV summary flags fake cache so UI renders red badge instead of green KV pill
    expect(computeCaseKvSummary(mixedDetail.cases[0]!).fakeCacheSuspected).toBe(
      false,
    );
    expect(computeCaseKvSummary(mixedDetail.cases[1]!).fakeCacheSuspected).toBe(
      true,
    );
    for (const protocol of ALL_PROTOCOLS) {
      for (const read of [1, 87, 100]) {
        const item = {
          ...mixedDetail.cases[1]!,
          protocol,
          usage: {
            inputTokens: 100,
            cacheReadInputTokens: read,
            outputTokens: 20,
            reasoningTokens: 7,
          },
        };
        const kv = computeCaseKvSummary(item);
        expect(kv.cacheHitRatePct).toBe(0);
        expect(kv.cacheSavingsPct).toBe(0);
        expect(kv.speedupRatio).toBeUndefined();
        expect(kv.cacheRead).toBe(read);
        expect(kv.outputTokens).toBe(protocol === "gemini-generate" ? 27 : 20);
      }
    }
    // Rounding a nonzero hit rate down to 0.0% is not evidence of fabrication.
    for (const inputTokens of [3000, 10000, 50000]) {
      const lowRate = {
        ...mixedDetail,
        cases: [
          {
            ...mixedDetail.cases[0]!,
            usage: { inputTokens, cacheReadInputTokens: 1 },
            usageAudit: undefined,
          },
        ],
      };
      expect(
        buildRunHtmlReport(lowRate, { locale: "zh", wires: [] }),
      ).not.toContain("疑似伪缓存 · 报读");
    }
    // Pure-fake run without backend economics computes live cacheHitRatePct = 0
    const pureFakeDetail: RunDetail = {
      ...mixedDetail,
      cases: [mixedDetail.cases[1]!],
      totalInputTokens: 10_000,
      economics: undefined,
    };
    const enrichedPureFake = computeEnrichedRunMetrics(pureFakeDetail, []);
    expect(enrichedPureFake.fakeCacheSuspected).toBe(true);
    expect(enrichedPureFake.cacheHitRatePct).toBe(0);
    expect(enrichedPureFake.cacheSavingsPct).toBeUndefined();
    expect(enrichedPureFake.protocolBreakdown[0]?.cacheHitRatePct).toBe(0);
    // True frame-level P95 across 20 intervals (19×50ms + 1×12150ms) = 50ms, excluding ::judge wire
    expect(enrichedMixed.itlP95Ms).toBe(50);
    expect(enrichedMixed.maxItlMs).toBe(12_150);

    // Compact 500-frame truncated wire (frameCount > sseFrames.length) must preserve uncapped case/wire p95ItlMs
    const truncatedMixed = computeEnrichedRunMetrics(mixedDetail, [
      {
        ...mixedWires[0]!,
        sseStats: { ...mixedWires[0]!.sseStats!, frameCount: 600 },
      },
    ]);
    expect(truncatedMixed.itlP95Ms).toBe(12_150);

    // AI Judge cost is excluded from targetCostUsd and fallback effectiveUsdPer1MOutput
    const judgeRunDetail: RunDetail = {
      ...mixedDetail,
      totalOutputTokens: 90_000,
      totalInputTokens: 60_000, // 30_000 audited + 30_000 judge
      economics: {
        ...mixedDetail.economics!,
        totalEstimatedCostUsd: 0.3,
        targetCostUsd: 0.25,
        judgeCostUsd: 0.05,
        totalInputTokens: 30_000,
        pricingMultiplier: 0.5,
        localEstimatedCostUsd: 0.01,
        fallbackPricingModels: ["custom-x"],
      },
    };
    const enrichedJudge = computeEnrichedRunMetrics(judgeRunDetail, mixedWires);
    expect(enrichedJudge.cacheSavingsPct).toBe(24);
    expect(enrichedJudge.targetCostUsd).toBe(0.25);
    expect(enrichedJudge.judgeCostUsd).toBe(0.05);
    expect(enrichedJudge.pricingMultiplier).toBe(0.5);
    expect(enrichedJudge.localEstimatedCostUsd).toBe(0.01);
    expect(enrichedJudge.fallbackPricingModels).toEqual(["custom-x"]);

    expect(
      computeEnrichedRunMetrics(judgeRunDetail, mixedWires).totalOutputTokens,
    ).toBe(300);
    const mixedFindings = buildRunDiagnosticHighlights(
      mixedDetail,
      mixedWires,
      "zh",
    );
    expect(mixedFindings.some((f) => f.id === "fake-cache")).toBe(true);
    expect(mixedFindings.some((f) => f.id === "kv-hit")).toBe(false);

    const mixedHtml = buildRunHtmlReport(mixedDetail, {
      locale: "zh",
      wires: mixedWires,
    });
    expect(mixedHtml).toContain("规则达标分");
    expect(mixedHtml).toContain("基础评分 54/100");
    // Passing info rule must NOT be counted in 0/2 evaluated rules
    expect(mixedHtml).toContain("0/2 规则");
    expect(mixedHtml).not.toContain("1/2 规则");
    // Fake cache pills must render as fail ("疑似伪缓存"), not pass
    expect(mixedHtml).toContain("疑似伪缓存");

    // M11: Gemini thinking outputTokens includes reasoningTokens; free ($0) AI judge does NOT leak judge tokens into target totals
    const geminiKv = computeCaseKvSummary({
      ...mixedDetail.cases[0]!,
      protocol: "gemini-generate",
      usage: {
        inputTokens: 500,
        outputTokens: 200,
        reasoningTokens: 800,
      },
    });
    expect(geminiKv.outputTokens).toBe(1000);
    expect(geminiKv.reasoningSharePct).toBe(80);

    const freeJudgeDetail: RunDetail = {
      ...mixedDetail,
      totalInputTokens: 60_000, // 30k target + 30k free judge
      totalOutputTokens: 25_000, // 5k target + 20k free judge
      economics: {
        ...mixedDetail.economics!,
        judgeCostUsd: 0,
        judgeInputTokens: 30_000,
        judgeOutputTokens: 20_000,
        totalInputTokens: 30_000,
        validOutputTokens: 5_000,
        targetOutputTokens: 5_000,
      },
    };
    const freeJudgeMetrics = computeEnrichedRunMetrics(freeJudgeDetail, []);
    expect(freeJudgeMetrics.totalInputTokens).toBe(30_000);
    expect(freeJudgeMetrics.totalOutputTokens).toBe(5_000);
    expect(freeJudgeMetrics.judgeInputTokens).toBe(30_000);
    expect(freeJudgeMetrics.judgeOutputTokens).toBe(20_000);

    // MAJ-R2-5: 100%-failed run with authoritative economics.validOutputTokens===0 must NOT fabricate $/1M from failed tokens
    const allFailedDetail: RunDetail = {
      ...mixedDetail,
      totalOutputTokens: 700,
      economics: {
        ...mixedDetail.economics!,
        targetCostUsd: 0.01,
        totalEstimatedCostUsd: 0.01,
        validOutputTokens: 0,
        targetOutputTokens: 700,
        effectiveUsdPer1MOutput: undefined,
        tpsPerUsd: undefined,
      },
    };
    const allFailedMetrics = computeEnrichedRunMetrics(allFailedDetail, []);
    expect(allFailedMetrics.effectiveUsdPer1MOutput).toBeUndefined();
    expect(allFailedMetrics.tpsPerUsd).toBeUndefined();

    // M11: 4-segment waterfall bar renders wf-wait for fake-streaming prefill buffer instead of 100% decode
    const fakeStreamHtml = buildRunHtmlReport(
      {
        ...mixedDetail,
        cases: [
          {
            ...mixedDetail.cases[0]!,
            durationMs: 9600,
            ttftMs: 9500,
            waterfall: {
              ttfbMs: 40,
              ttftMs: 9500,
              decodeDurationMs: 100,
              totalMs: 9600,
              stallCount: 0,
              totalStallMs: 0,
              frameCount: 12,
              fakeStreamingDetected: true,
            },
          },
        ],
      },
      { locale: "zh" },
    );
    expect(fakeStreamHtml).toContain('class="wf-wait"');
  });
});

test("matrix preview counts only unbound dimensions of each named variant", () => {
  const item = createBlankCustomCase([]);
  for (const stream of [undefined, false, true]) {
    for (const thinkingMode of [
      undefined,
      "default",
      "enabled",
      "disabled",
    ] as const) {
      for (const thinkingEffort of [undefined, "low", "high"] as const) {
        const n =
          (stream === undefined ? 2 : 1) *
          (thinkingMode === undefined ? 3 : 1) *
          (thinkingEffort === undefined ? 2 : 1);
        expect(
          countCaseMatrixVariants(
            {
              ...item,
              matrix: {
                variants: [
                  { id: "all" },
                  { id: "override", stream, thinkingMode, thinkingEffort },
                ],
              },
            },
            {
              streams: [true, false],
              thinkingModes: ["default", "enabled", "disabled"],
              thinkingEfforts: ["low", "high"],
            },
          ),
        ).toBe(12 + n);
      }
    }
  }
});

test("fast completion refreshes only a stale active history entry for the same run", () => {
  for (const status of RunStatusSchema.options) {
    for (const previous of RunStatusSchema.options) {
      for (const id of ["current", "other"]) {
        const stale = previous === "running" || previous === "pending";
        const done = status !== "running" && status !== "pending";
        expect(
          staleRunSummaryId({ id: "current", status }, [
            { id, status: previous },
          ]),
        ).toBe(id === "current" && stale && done ? id : null);
      }
    }
  }
});

test("share cards retain metric values and units even when the text is wider than a tile", () => {
  for (const style of ["light", "dark", "poster"] as const) {
    for (const charWidth of [16, 12, 9]) {
      const drawn = new Map<string, number>();
      const ctx = new Proxy(
        {
          measureText: (s: string) => ({ width: s.length * charWidth }),
          fillText: (s: string, _x: number, _y: number, width: number) =>
            drawn.set(s, width),
        },
        { get: (target, key) => Reflect.get(target, key) ?? (() => {}) },
      );
      const canvas = {
        style: {},
        getContext: () => ctx,
      } as unknown as HTMLCanvasElement;
      const values = ["15507.17 tok/s", "0.01 tok/s", "123456789ms", "99.99%"];
      renderShareCardCanvas(
        canvas,
        {
          kind: "audit",
          badge: "Report",
          title: "relay",
          subtitle: "m",
          verdictLabel: "Passed",
          verdictTone: "ok",
          scoreText: "100",
          scoreSub: "A",
          metrics: values.map((value) => ({ label: "Metric", value })),
          highlights: [],
          timestamp: "today",
          filename: "local",
        },
        {
          style,
          anonymize: false,
          footerHint: "",
          dimHeading: "",
          findingsHeading: "",
          caseBarLabel: "",
        },
      );
      for (const value of values) {
        expect(drawn.has(value)).toBe(true);
        expect(drawn.get(value)).toBeGreaterThan(0);
      }
    }
  }
});

test("all four pasted formats preserve the same visible sequence and metering after compaction", () => {
  const text = "[43,55,91]";
  const hidden = "123 ".repeat(12_000);
  const usage = { input_tokens: 21, output_tokens: 14 };
  for (const events of [
    [
      { model: "m", choices: [{ delta: { reasoning_content: hidden } }] },
      {
        choices: [
          { index: 1, delta: { content: "301" } },
          { index: 0, delta: { content: text } },
        ],
        usage: { prompt_tokens: 21, completion_tokens: 14 },
      },
    ],
    [
      { type: "response.reasoning_summary_text.delta", delta: hidden },
      { type: "response.output_text.delta", delta: text },
      {
        type: "response.completed",
        response: {
          model: "m",
          usage,
          output: [
            { type: "message", content: [{ type: "output_text", text }] },
          ],
        },
      },
    ],
    [
      {
        type: "message_start",
        message: { model: "m", usage: { input_tokens: 21 } },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: hidden },
      },
      {
        type: "content_block_start",
        index: 1,
        content_block: { type: "text", text: "" },
      },
      {
        type: "content_block_delta",
        index: 1,
        delta: { type: "text_delta", text },
      },
      { type: "content_block_stop", index: 1 },
      { type: "message_delta", usage: { output_tokens: 14 } },
    ],
    [
      {
        modelVersion: "m",
        usageMetadata: { promptTokenCount: 21, candidatesTokenCount: 14 },
        candidates: [
          {
            content: { parts: [{ thought: true, text: hidden }, { text }] },
            finishReason: "STOP",
          },
        ],
      },
    ],
  ]) {
    for (const eol of ["\r", "\n", "\r\n"]) {
      const raw = events
        .map((e) => "data: " + JSON.stringify(e))
        .join(eol + eol);
      const compact = compactPastedSequenceOutput(raw);
      expect(compact.length).toBeLessThan(2000);
      expect(compactPastedSequenceOutput(compact)).toBe(compact);
      for (const source of [raw, compact]) {
        const { parsed, unwrapped } = parsePastedSequence(source);
        expect(parsed.numbers).toEqual([43, 55, 91]);
        expect(unwrapped).toMatchObject({
          format: "sse",
          text,
          echoedModel: "m",
          inputTokens: 21,
          outputTokens: 14,
        });
      }
    }
  }
});
