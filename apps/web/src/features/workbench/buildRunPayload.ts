import {
  ALL_PROTOCOLS,
  CURSOR_PROTOCOL,
  ContextProfileSchema,
  CursorTemplateSchema,
  LongTaskTemplateSchema,
  ModalityIdSchema,
  PresetIdSchema,
  RubricProfileIdSchema,
  ScenarioOptionsSchema,
  ThinkingEffortSchema,
  TraceModeSchema,
  isCursorDriver,
  isCursorTemplate,
  type ContextProfile,
  type CursorDriver,
  type CursorTemplate,
  type DriverId,
  type LongTaskTemplate,
  type ModalityId,
  type PresetId,
  type ProtocolId,
  type RubricProfileId,
  type RunPlanInput,
  type ScenarioOptions,
  type SuiteId,
  type ThinkingEffort,
  type TraceMode,
} from "@llmcheck/spec";
import {
  CONTEXT_DEPTHS,
  getContextDepths,
} from "../../shared/constants/context-depths.ts";
import { toggleItem } from "../../shared/utils/collections.ts";

export { CONTEXT_DEPTHS };

export const PRESET_OPTIONS: readonly PresetId[] = PresetIdSchema.options;
export const STANDARD_LONG_TASK_TEMPLATES: readonly LongTaskTemplate[] =
  LongTaskTemplateSchema.options.filter((tpl) => !isCursorTemplate(tpl));
export const CURSOR_LONG_TASK_TEMPLATES: readonly CursorTemplate[] =
  CursorTemplateSchema.options;
export const MODALITY_OPTIONS: readonly ModalityId[] = ModalityIdSchema.options;
export const RUBRIC_OPTIONS: readonly RubricProfileId[] =
  RubricProfileIdSchema.options;
export const THINKING_EFFORT_OPTIONS: readonly ThinkingEffort[] =
  ThinkingEffortSchema.options;
export const TRACE_MODE_OPTIONS: readonly TraceMode[] = TraceModeSchema.options;
export const CONTEXT_PROFILE_OPTIONS: readonly ContextProfile[] =
  ContextProfileSchema.options;

export type StabilityStressMode = "waves" | "ramp-up" | "soak";

export const DEFAULT_SCENARIO_JSON = JSON.stringify(
  {
    cases: [
      {
        id: "ping",
        prompt: "Reply with exactly PONG",
        streams: [false, true],
        expectedText: "PONG",
      },
    ],
  },
  null,
  2,
);

export interface WorkbenchFormState {
  targetName: string;
  testSetName: string;
  baseUrl: string;
  apiKey: string;
  modelsText: string;
  protocols: ProtocolId[];
  crossProtocol: boolean;
  selectedDrivers: DriverId[];
  preset: PresetId;
  rubric: RubricProfileId;
  traceMode: TraceMode;
  flakeRetries: number;
  embeddingModel: string;
  customSuites: SuiteId[];
  scenarioText: string;
  steps: number;
  templates: LongTaskTemplate[];
  contextPressure: number;
  contextProfile: ContextProfile;
  stabilityMode: StabilityStressMode;
  thinkingEffort: ThinkingEffort;
  thinkingBudget: number;
  modalities: ModalityId[];
  maxBudgetUsd: number;
}

export function createInitialWorkbenchState(
  defaultTargetName = "",
): WorkbenchFormState {
  return {
    targetName: defaultTargetName,
    testSetName: "",
    baseUrl: "",
    apiKey: "",
    modelsText: "claude-opus-4-6",
    protocols: ["openai-chat", "anthropic-messages"],
    crossProtocol: false,
    selectedDrivers: ["raw"],
    preset: "standard",
    rubric: "relay-production",
    traceMode: "compact",
    flakeRetries: 0,
    embeddingModel: "text-embedding-3-small",
    customSuites: [],
    scenarioText: DEFAULT_SCENARIO_JSON,
    steps: 5,
    templates: ["deterministic-chain", "repo-bugfix"],
    contextPressure: 0,
    contextProfile: "standard",
    stabilityMode: "waves",
    thinkingEffort: "high",
    thinkingBudget: 2048,
    modalities: ["image-vision", "image-gen", "audio-tts", "video-gen"],
    maxBudgetUsd: 1.0,
  };
}

export function isCursorChainActive(
  state: Pick<WorkbenchFormState, "templates" | "customSuites">,
): boolean {
  return (
    state.templates.some(isCursorTemplate) &&
    state.customSuites.includes("long-task")
  );
}

export function matchesCursorPreset(
  state: Pick<
    WorkbenchFormState,
    "templates" | "customSuites" | "selectedDrivers"
  >,
  presetAgents: readonly CursorDriver[],
): boolean {
  if (!isCursorChainActive(state)) return false;
  const activeAgents = state.selectedDrivers.filter(isCursorDriver);
  return (
    activeAgents.length === presetAgents.length &&
    presetAgents.every((agent) => activeAgents.includes(agent))
  );
}

export function parseScenarioJson(text: string): ScenarioOptions {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid scenario JSON: ${detail}`, { cause: err });
  }

  const parsed = ScenarioOptionsSchema.safeParse(raw);
  if (!parsed.success) {
    const summary = parsed.error.issues
      .map((issue) =>
        issue.path.length > 0
          ? `${issue.path.join(".")}: ${issue.message}`
          : issue.message,
      )
      .join("; ");
    throw new Error(`Invalid scenario config: ${summary}`);
  }
  return parsed.data;
}

export type EffectiveRunPayload =
  | RunPlanInput
  | {
      readonly targetName?: string;
      readonly baseUrl?: string;
      readonly apiKey?: string;
      readonly models: string[];
      readonly testSetName: string;
    };

/**
 * Builds the HTTP request payload for `/api/runs` & `/api/runs/plan`.
 * When a valid TestSet is selected, sends only connection + models + testSetName
 * so the TestSet's own defaults govern execution without accidental overrides.
 */
export function buildEffectiveRunPayload(
  state: WorkbenchFormState,
  activeTestSet: { readonly name: string } | null,
): EffectiveRunPayload {
  if (activeTestSet) {
    return {
      ...(state.targetName ? { targetName: state.targetName } : {}),
      ...(!state.targetName && state.baseUrl.trim()
        ? { baseUrl: state.baseUrl.trim() }
        : {}),
      ...(!state.targetName && state.apiKey ? { apiKey: state.apiKey } : {}),
      models: state.modelsText
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
      testSetName: activeTestSet.name,
    };
  }
  return buildRunPayload({ ...state, testSetName: "" });
}

export function buildRunPayload(state: WorkbenchFormState): RunPlanInput {
  if (state.testSetName.trim()) {
    return {
      targetName: state.targetName || undefined,
      baseUrl:
        !state.targetName && state.baseUrl.trim()
          ? state.baseUrl.trim()
          : undefined,
      apiKey: !state.targetName && state.apiKey ? state.apiKey : undefined,
      testSetName: state.testSetName.trim(),
      models: state.modelsText
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
      protocols: state.protocols,
      crossProtocolMatrix: state.crossProtocol,
      drivers: state.selectedDrivers,
      preset: state.preset,
      concurrency: 3,
      budget: {
        maxUsd: state.maxBudgetUsd,
        maxTokens: 500_000,
        timeoutMs: 600_000,
      },
    };
  }

  const cursorChain = isCursorChainActive(state);
  const hasCursorTemplates = state.templates.some(isCursorTemplate);
  const hasScenarioSuite = state.customSuites.includes("scenario");

  return {
    targetName: state.targetName || undefined,
    baseUrl:
      !state.targetName && state.baseUrl.trim()
        ? state.baseUrl.trim()
        : undefined,
    apiKey: !state.targetName && state.apiKey ? state.apiKey : undefined,
    models: state.modelsText
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    protocols: state.protocols,
    crossProtocolMatrix: state.crossProtocol,
    drivers:
      hasCursorTemplates && !cursorChain && hasScenarioSuite
        ? state.selectedDrivers.filter((d) => !isCursorDriver(d))
        : state.selectedDrivers,
    preset: state.preset,
    rubric: state.rubric,
    traceMode: state.traceMode,
    flakeRetries: state.flakeRetries,
    embeddingModel: state.embeddingModel.trim() || undefined,
    scenarios: hasScenarioSuite
      ? parseScenarioJson(state.scenarioText)
      : undefined,
    suites: state.customSuites.length > 0 ? state.customSuites : undefined,
    concurrency: 3,
    budget: {
      maxUsd: state.maxBudgetUsd,
      maxTokens: 500_000,
      timeoutMs: cursorChain ? 1_200_000 : 300_000,
    },
    thinking: {
      enabled: state.thinkingEffort !== "none",
      lowEffort: "low",
      highEffort: state.thinkingEffort,
      budgetTokens: state.thinkingBudget,
      verifyTamperedSignature: true,
    },
    longTask:
      hasCursorTemplates && !cursorChain
        ? undefined
        : {
            steps: state.steps,
            templates: state.templates,
            contextPressureTokens: state.contextPressure,
            stepTimeoutMs: cursorChain ? 65_000 : 45_000,
          },
    fingerprint: {
      depth: state.preset === "forensic" ? "forensic" : "standard",
      samplesPerCell: 6,
      contextProfile: state.contextProfile,
      contextDepths: getContextDepths(state.contextProfile),
      batchConsistencyRuns: 4,
    },
    stability: {
      mode: state.stabilityMode,
      concurrency: 4,
      requestsPerWave: 8,
      waves: 1,
      maxP95TtftMs: 5000,
    },
    multimodal: {
      modalities: state.modalities,
      pollIntervalMs: 300,
      pollTimeoutMs: 60_000,
    },
  };
}

export type WorkbenchAction =
  | { type: "PATCH"; patch: Partial<WorkbenchFormState> }
  | { type: "TOGGLE_PROTOCOL"; protocol: ProtocolId }
  | { type: "TOGGLE_DRIVER"; driver: DriverId }
  | { type: "TOGGLE_SUITE"; suite: SuiteId }
  | { type: "CLEAR_CUSTOM_SUITES" }
  | { type: "TOGGLE_STANDARD_TEMPLATE"; template: LongTaskTemplate }
  | { type: "TOGGLE_CURSOR_TEMPLATE"; template: CursorTemplate }
  | { type: "SELECT_CURSOR_CHAIN"; agents: CursorDriver[] }
  | { type: "TOGGLE_MODALITY"; modality: ModalityId }
  | { type: "APPLY_SCENARIO_OPENAI" }
  | { type: "APPLY_SCENARIO_ALL" };

function applyChainAgents(
  state: WorkbenchFormState,
  agents: CursorDriver[],
): Pick<WorkbenchFormState, "selectedDrivers" | "protocols" | "crossProtocol"> {
  const hasScenarios = state.customSuites.includes("scenario");
  return {
    selectedDrivers: hasScenarios ? ["raw", ...agents] : [...agents],
    protocols: hasScenarios
      ? [...ALL_PROTOCOLS]
      : [...new Set(agents.map((d) => CURSOR_PROTOCOL[d]))],
    crossProtocol: false,
  };
}

export function workbenchReducer(
  state: WorkbenchFormState,
  action: WorkbenchAction,
): WorkbenchFormState {
  switch (action.type) {
    case "PATCH":
      return { ...state, ...action.patch };

    case "TOGGLE_PROTOCOL":
      return {
        ...state,
        protocols: toggleItem(state.protocols, action.protocol, { min: 1 }),
      };

    case "TOGGLE_DRIVER": {
      if (isCursorChainActive(state)) {
        if (!isCursorDriver(action.driver)) return state;
        const activeAgents = state.selectedDrivers.filter(isCursorDriver);
        const nextAgents = toggleItem(activeAgents, action.driver, { min: 1 });
        return {
          ...state,
          ...applyChainAgents(state, nextAgents),
        };
      }
      return {
        ...state,
        selectedDrivers: toggleItem(state.selectedDrivers, action.driver, {
          min: 1,
        }),
      };
    }

    case "TOGGLE_SUITE":
      return {
        ...state,
        customSuites: toggleItem(state.customSuites, action.suite),
      };

    case "CLEAR_CUSTOM_SUITES":
      return { ...state, customSuites: [] };

    case "TOGGLE_STANDARD_TEMPLATE": {
      if (isCursorChainActive(state)) {
        return {
          ...state,
          selectedDrivers: ["raw"],
          templates: [action.template],
        };
      }
      const nextTemplates = state.templates.some(isCursorTemplate)
        ? [action.template]
        : toggleItem(state.templates, action.template, { min: 1 });
      return { ...state, templates: nextTemplates };
    }

    case "TOGGLE_CURSOR_TEMPLATE":
      return {
        ...state,
        templates: toggleItem(state.templates, action.template, { min: 1 }),
      };

    case "SELECT_CURSOR_CHAIN": {
      const hasScenarios = state.customSuites.includes("scenario");
      const nextSuites: SuiteId[] = hasScenarios
        ? ["scenario", "long-task"]
        : ["long-task"];
      const nextState: WorkbenchFormState = {
        ...state,
        templates: ["cursor-chain"],
        customSuites: nextSuites,
        contextPressure: 0,
        steps: 30,
        thinkingEffort: "medium",
        thinkingBudget: 1024,
      };
      return {
        ...nextState,
        ...applyChainAgents(nextState, action.agents),
      };
    }

    case "TOGGLE_MODALITY":
      return {
        ...state,
        modalities: toggleItem(state.modalities, action.modality, { min: 1 }),
      };

    case "APPLY_SCENARIO_OPENAI": {
      const activeAgents = state.selectedDrivers.filter(isCursorDriver);
      const cursorChain = isCursorChainActive(state);
      return {
        ...state,
        crossProtocol: false,
        protocols: ["openai-chat", "openai-responses"],
        selectedDrivers: cursorChain
          ? ["openai-sdk", ...activeAgents]
          : ["openai-sdk"],
      };
    }

    case "APPLY_SCENARIO_ALL": {
      const activeAgents = state.selectedDrivers.filter(isCursorDriver);
      const cursorChain = isCursorChainActive(state);
      return {
        ...state,
        crossProtocol: false,
        protocols: [...ALL_PROTOCOLS],
        selectedDrivers: cursorChain ? ["raw", ...activeAgents] : ["raw"],
      };
    }
  }
}
