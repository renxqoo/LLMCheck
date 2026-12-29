import {
  ChannelCheckLevelSchema,
  type ChannelCheckInput,
  type ChannelConnection,
  type CursorDriver,
  type ProtocolId,
} from "@llmcheck/spec";

export const MAX_CHECK_CHANNELS = 8;
export const MAX_CHECK_MODELS = 50;
export const MAX_CHECK_RUNS = 100;
export const MIN_CHECK_STEPS = 1;
export const MAX_CHECK_STEPS = 100;
export const MIN_CHECK_ROUNDS = 1;
export const MAX_CHECK_ROUNDS = 10;
export const MIN_CHECK_USD = 0.01;
export const MAX_CHECK_USD = 1000;

export const LEVEL_KEYS: readonly ChannelCheckInput["level"][] =
  ChannelCheckLevelSchema.options;

export const AGENT_NAMES: Readonly<Record<CursorDriver, string>> = {
  "codex-sdk": "Codex SDK",
  "claude-agent-sdk": "Claude Agent SDK",
  "pi-agent": "Pi Agent",
};

export const AGENT_LIST: readonly CursorDriver[] = Object.keys(
  AGENT_NAMES,
) as CursorDriver[];

export type ChannelCheckValidationIssue =
  | "no_channel"
  | "incomplete_temporary_channel"
  | "too_many_channels"
  | "no_model"
  | "too_many_models"
  | "no_protocol"
  | "no_agent"
  | "no_task"
  | "invalid_steps"
  | "invalid_rounds"
  | "invalid_budget"
  | "exceeds_max_runs";

export interface ChannelCheckValidationInput {
  saved: readonly string[];
  temporary: boolean;
  url: string;
  key: string;
  models: readonly string[];
  manual: string;
  level: ChannelCheckInput["level"];
  protocols: readonly ProtocolId[];
  agents: readonly CursorDriver[];
  tasks: ChannelCheckInput["tasks"];
  steps: number;
  rounds: number;
  maxUsd: number;
  includePromptCache?: boolean;
  testSetName?: string;
}

export interface ChannelCheckValidationResult {
  connections: ChannelConnection[];
  selectedModels: string[];
  totalRuns: number;
  ready: boolean;
  valid: boolean;
  issues: ChannelCheckValidationIssue[];
  payload: ChannelCheckInput;
}

export function parseManualModels(manual: string): string[] {
  return manual
    .split(/[,，\s]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function mergeSelectedModels(
  discoveredSelected: readonly string[],
  manual: string,
): string[] {
  return [...new Set([...discoveredSelected, ...parseManualModels(manual)])];
}

export function buildChannelConnections(
  saved: readonly string[],
  temporary: boolean,
  url: string,
  key: string,
): ChannelConnection[] {
  const connections: ChannelConnection[] = saved.map((targetName) => ({
    targetName,
  }));
  if (temporary) {
    connections.push({ baseUrl: url.trim(), apiKey: key.trim() });
  }
  return connections;
}

export function validateChannelCheck(
  input: ChannelCheckValidationInput,
): ChannelCheckValidationResult {
  const connections = buildChannelConnections(
    input.saved,
    input.temporary,
    input.url,
    input.key,
  );
  const selectedModels = mergeSelectedModels(input.models, input.manual);
  const agentOnly = input.level === "agent";
  const hasCustomTestSet = Boolean(input.testSetName?.trim());
  const issues: ChannelCheckValidationIssue[] = [];

  const temporaryComplete =
    !input.temporary ||
    (input.url.trim().length > 0 && input.key.trim().length > 0);
  const ready = connections.length > 0 && temporaryComplete;

  if (connections.length === 0) {
    issues.push("no_channel");
  }
  if (!temporaryComplete) {
    issues.push("incomplete_temporary_channel");
  }
  if (connections.length > MAX_CHECK_CHANNELS) {
    issues.push("too_many_channels");
  }
  if (selectedModels.length === 0) {
    issues.push("no_model");
  }
  if (selectedModels.length > MAX_CHECK_MODELS) {
    issues.push("too_many_models");
  }
  if (!hasCustomTestSet) {
    if (agentOnly) {
      if (input.agents.length === 0) {
        issues.push("no_agent");
      }
    } else if (input.protocols.length === 0) {
      issues.push("no_protocol");
    }
  }
  if (input.tasks.length === 0) {
    issues.push("no_task");
  }
  if (
    !Number.isInteger(input.steps) ||
    input.steps < MIN_CHECK_STEPS ||
    input.steps > MAX_CHECK_STEPS
  ) {
    issues.push("invalid_steps");
  }
  if (
    !Number.isInteger(input.rounds) ||
    input.rounds < MIN_CHECK_ROUNDS ||
    input.rounds > MAX_CHECK_ROUNDS
  ) {
    issues.push("invalid_rounds");
  }
  if (
    !Number.isFinite(input.maxUsd) ||
    input.maxUsd < MIN_CHECK_USD ||
    input.maxUsd > MAX_CHECK_USD
  ) {
    issues.push("invalid_budget");
  }

  const totalRuns = selectedModels.length * connections.length * input.rounds;
  if (totalRuns > MAX_CHECK_RUNS) {
    issues.push("exceeds_max_runs");
  }

  const payload: ChannelCheckInput = {
    connections,
    protocols: hasCustomTestSet ? [] : agentOnly ? [] : [...input.protocols],
    models: selectedModels,
    agents: hasCustomTestSet ? [] : [...input.agents],
    tasks: [...input.tasks],
    steps: input.steps,
    rounds: input.rounds,
    maxUsd: input.maxUsd,
    level: input.level,
    ...(hasCustomTestSet ? { testSetName: input.testSetName!.trim() } : {}),
    ...(input.includePromptCache && !agentOnly && !hasCustomTestSet
      ? { includePromptCache: true }
      : {}),
  };

  return {
    connections,
    selectedModels,
    totalRuns,
    ready,
    valid: issues.length === 0 && totalRuns >= 1,
    issues,
    payload,
  };
}
