import {
  buildRunConnection,
  type SelectedRunTarget,
} from "../../shared/utils/runConnection.ts";
import { parseCsvModels } from "../../shared/utils/collections.ts";
import {
  ALL_PROTOCOLS,
  DEFAULT_CONCURRENCY,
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
  type RunRequest,
  type ScenarioOptions,
  type SuiteId,
  type TestSetSummary,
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
    modelsText: "",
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

type SelectedPlaybook = Pick<TestSetSummary, "name" | "id" | "version">;

/** Pin the selected records without overriding the playbook's execution defaults. */
export function buildRunPayload(
  state: WorkbenchFormState,
  activeTestSet: SelectedPlaybook | null,
  activeTarget: SelectedRunTarget | null,
  concurrency?: number,
): RunRequest {
  if (state.testSetName !== (activeTestSet?.name ?? ""))
    throw new Error("The selected playbook is no longer available.");
  const connection = buildRunConnection(state, activeTarget);
  const models = parseCsvModels(state.modelsText);
  if (activeTestSet)
    return {
      ...connection,
      models,
      ...(concurrency === undefined ? {} : {concurrency}),
      testSetName: activeTestSet.name,
      expectedTestSet: { id: activeTestSet.id, version: activeTestSet.version },
    };

  const cursorChain = isCursorChainActive(state);
  const hasScenarioSuite = state.customSuites.includes("scenario");
  return {
    ...connection,
    models,
    protocols: state.protocols,
    crossProtocolMatrix: state.crossProtocol,
    drivers: state.selectedDrivers,
    preset: state.preset,
    rubric: state.rubric,
    traceMode: state.traceMode,
    flakeRetries: state.flakeRetries,
    embeddingModel: state.embeddingModel.trim() || undefined,
    scenarios: hasScenarioSuite
      ? parseScenarioJson(state.scenarioText)
      : undefined,
    suites: state.customSuites.length > 0 ? state.customSuites : undefined,
    concurrency: concurrency ?? DEFAULT_CONCURRENCY,
    budget: {
      maxUsd: state.maxBudgetUsd,
    },
    thinking: {
      enabled: state.thinkingEffort !== "none",
      lowEffort: "low",
      highEffort: state.thinkingEffort,
      budgetTokens: state.thinkingBudget,
      verifyTamperedSignature: true,
    },
    longTask:
      state.customSuites.length > 0 && !state.customSuites.includes("long-task")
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

function updateSuites(
  state: WorkbenchFormState,
  customSuites: SuiteId[],
): WorkbenchFormState {
  const next = { ...state, customSuites };
  if (!isCursorChainActive(state)) {
    if (customSuites.includes("scenario")) next.crossProtocol = false;
    return next;
  }
  if (!customSuites.includes("long-task")) {
    const core = state.selectedDrivers.filter((d) => !isCursorDriver(d));
    return {
      ...next,
      templates: createInitialWorkbenchState().templates,
      selectedDrivers: core.length ? core : ["raw"],
    };
  }
  if (
    state.customSuites.includes("scenario") ===
    customSuites.includes("scenario")
  )
    return next;
  return {
    ...next,
    ...applyChainAgents(next, state.selectedDrivers.filter(isCursorDriver)),
  };
}

export function workbenchReducer(
  state: WorkbenchFormState,
  action: WorkbenchAction,
): WorkbenchFormState {
  switch (action.type) {
    case "PATCH":
      return {
        ...(action.patch.customSuites
          ? updateSuites(state, action.patch.customSuites)
          : state),
        ...action.patch,
      };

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
      return updateSuites(state, toggleItem(state.customSuites, action.suite));

    case "CLEAR_CUSTOM_SUITES":
      return updateSuites(state, []);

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
      if (cursorChain && activeAgents.includes("claude-agent-sdk"))
        return state;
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
