import {
  ChannelCheckLevelSchema,
  type ChannelCheckInput,
  type ChannelConnection,
  type CursorDriver,
  type ProtocolId,
  type TestSetSummary,
} from "@llmcheck/spec";
import type { SelectedRunTarget } from "../../shared/utils/runConnection.ts";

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

type SelectedTestSet = Pick<TestSetSummary, "id" | "name" | "version">;

export interface ChannelCheckValidationInput {
  saved: readonly SelectedRunTarget[];
  targets: readonly SelectedRunTarget[];
  testSets: readonly SelectedTestSet[];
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
  concurrency: number;
  maxUsd: number;
  includePromptCache?: boolean;
  testSet?: SelectedTestSet | null;
}

export interface ChannelCheckValidationResult {
  connections: ChannelConnection[];
  selectedModels: string[];
  totalRuns: number;
  ready: boolean;
  valid: boolean;
  staleChannels: string[];
  staleTestSet: boolean;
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
  saved: readonly SelectedRunTarget[],
  temporary: boolean,
  url: string,
  key: string,
): ChannelConnection[] {
  const connections: ChannelConnection[] = saved.map(
    ({ name, id, updatedAt }) => ({
      targetName: name,
      expectedTarget: { id, updatedAt },
    }),
  );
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
  const { testSet } = input;
  const staleChannels = input.saved
    .filter(
      (s) =>
        !input.targets.some(
          (t) => t.id === s.id && t.updatedAt === s.updatedAt,
        ),
    )
    .map((s) => s.name);
  const staleTestSet =
    !!testSet &&
    !input.testSets.some(
      (t) => t.id === testSet.id && t.version === testSet.version,
    );
  const issues: ChannelCheckValidationIssue[] = [];

  const temporaryComplete =
    !input.temporary ||
    (input.url.trim().length > 0 && input.key.trim().length > 0);
  const ready =
    connections.length > 0 && temporaryComplete && !staleChannels.length;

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
  if (!testSet) {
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
    protocols: testSet || agentOnly ? [] : [...input.protocols],
    models: selectedModels,
    agents: testSet ? [] : [...input.agents],
    tasks: [...input.tasks],
    steps: input.steps,
    rounds: input.rounds,
    concurrency: input.concurrency,
    maxUsd: input.maxUsd,
    level: input.level,
    ...(testSet
      ? {
          testSetName: testSet.name,
          expectedTestSet: { id: testSet.id, version: testSet.version },
        }
      : {}),
    ...(input.includePromptCache && !agentOnly && !testSet
      ? { includePromptCache: true }
      : {}),
  };

  return {
    connections,
    selectedModels,
    totalRuns,
    ready,
    valid: ready && !staleTestSet && issues.length === 0 && totalRuns >= 1,
    staleChannels,
    staleTestSet,
    issues,
    payload,
  };
}
