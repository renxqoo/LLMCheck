import { defineTool, type AnyLocalTool } from "@renxqoo/toolkit";
import { z } from "zod";
import { ReportExportFormatSchema } from "@llmcheck/spec";
import type { RelayAuditEngine } from "../engine.ts";
import { exportRunReport } from "../reporting/exporter.ts";
import { streamRunToCompletion } from "../services/run-executor-helpers.ts";
import { runInputSchema, toRunPlanInput } from "./run-input-schema.ts";
import type { CreateToolkitOptions } from "./shared.ts";

function extractCliExplicitKeys(
  input: Record<string, unknown>,
): ReadonlySet<string> | undefined {
  if (!input.testSet) return undefined;
  const keys = new Set<string>(["models"]);
  if (input.protocols !== undefined) keys.add("protocols");
  if (input.crossProtocol !== undefined) keys.add("crossProtocolMatrix");
  if (input.drivers !== undefined) keys.add("drivers");
  if (input.concurrency !== undefined) keys.add("concurrency");
  if (input.rubric !== undefined) keys.add("rubric");
  if (input.traceMode !== undefined) keys.add("traceMode");
  if (input.flakeRetries !== undefined) keys.add("flakeRetries");
  if (input.maxBudgetUsd !== undefined || input.maxTokens !== undefined) {
    keys.add("budget");
  }
  return keys;
}

export function createRunTools(
  engine: RelayAuditEngine,
  options: CreateToolkitOptions,
): AnyLocalTool[] {
  const planTool = defineTool({
    name: "plan",
    group: "audit",
    description:
      "Dry-run plan and cost estimation for an LLMCheck audit matrix",
    policy: { mode: "read" },
    input: runInputSchema,
    run: async (_ctx, input) => {
      const planned = await engine.plan(toRunPlanInput(input), {
        explicitKeys: extractCliExplicitKeys(input),
      });
      return { data: planned };
    },
  });

  const runTool = defineTool({
    name: "run",
    group: "audit",
    description:
      "Execute an LLMCheck multi-protocol, streaming, usage, fingerprint, long-task, multimodal, or custom TestSet audit",
    policy: {
      mode: "write",
      confirmation: "none",
      dryRun: true,
      sensitiveFields: ["/apiKey"],
    },
    input: runInputSchema,
    dryRunPreview: async (_ctx, input) => ({
      data: await engine.plan(toRunPlanInput(input), {
        explicitKeys: extractCliExplicitKeys(input),
      }),
      meta: { dryRun: true },
    }),
    run: async (ctx, input) => {
      let totalCases = 0;
      let finishedCases = 0;
      const { summary } = await streamRunToCompletion(
        engine,
        toRunPlanInput(input),
        {
          allowEnvRefs: options.allowEnvRefs,
          explicitKeys: extractCliExplicitKeys(input),
          signal: ctx.signal,
          onEvent: (ev, handle) => {
            options.onRunEvent?.(ev);
            if (ev.type === "run.started") {
              totalCases = ev.totalCases;
              ctx.onProgress?.({
                id: handle.runId,
                state: "running",
                progress: 0,
              });
            } else if (ev.type === "case.finished") {
              finishedCases += 1;
              const pct =
                totalCases > 0
                  ? Math.min(99, Math.round((finishedCases / totalCases) * 100))
                  : undefined;
              ctx.onProgress?.({
                id: handle.runId,
                state: "running",
                progress: pct,
              });
            } else if (ev.type === "run.completed") {
              ctx.onProgress?.({
                id: handle.runId,
                state: "succeeded",
                progress: 100,
              });
            }
          },
          onComplete: options.onRunComplete,
        },
      );
      const detail = engine.getRun(summary.id);
      return { data: { summary, detail } };
    },
  });

  const runsListTool = defineTool({
    name: "runs.list",
    group: "runs",
    description: "List recent LLMCheck audit runs",
    policy: { mode: "read" },
    input: z.object({
      target: z.string().optional(),
      limit: z.number().int().min(1).max(200).default(20),
    }),
    run: (_ctx, input) => {
      const runs = engine.listRuns({
        targetName: input.target,
        limit: input.limit,
      });
      return { data: { runs }, meta: { count: runs.length } };
    },
  });

  const runsShowTool = defineTool({
    name: "runs.show",
    group: "runs",
    description:
      "Inspect full details, assertions, and fingerprint evidence for a specific run",
    policy: { mode: "read" },
    input: z.object({ runId: z.string().min(1) }),
    positionalArgs: ["runId"] as const,
    run: (_ctx, input) => {
      const detail = engine.getRun(input.runId);
      return { data: { found: detail !== null, runId: input.runId, detail } };
    },
  });

  const runsExportTool = defineTool({
    name: "runs.export",
    group: "runs",
    description: "Export an audit run in markdown, html, junit, or json format",
    policy: { mode: "read" },
    input: z.object({
      runId: z.string().min(1),
      format: ReportExportFormatSchema.default("md"),
    }),
    positionalArgs: ["runId"] as const,
    run: (_ctx, input) => {
      const detail = engine.getRun(input.runId);
      if (!detail) {
        return { data: { found: false, format: input.format, content: "" } };
      }
      const { content } = exportRunReport(engine, detail, input.format);
      return { data: { found: true, format: input.format, content } };
    },
  });

  const runsTimelineTool = defineTool({
    name: "runs.timeline",
    group: "runs",
    description:
      "Read persisted chronological event timeline for a completed or active audit run",
    policy: { mode: "read" },
    input: z.object({
      runId: z.string().min(1),
      afterSeq: z.number().int().nonnegative().default(0),
    }),
    positionalArgs: ["runId"] as const,
    run: (_ctx, input) => {
      const events = engine.getRunEvents(input.runId, input.afterSeq);
      return {
        data: { runId: input.runId, events },
        meta: { count: events.length },
      };
    },
  });

  const runsArtifactTool = defineTool({
    name: "runs.artifact",
    group: "runs",
    description:
      "Inspect full multi-turn agent trajectory and sandbox file diffs for a scenario or long-task run",
    policy: { mode: "read" },
    input: z.object({
      runId: z.string().min(1),
      caseId: z.string().optional(),
    }),
    positionalArgs: ["runId"] as const,
    run: (_ctx, input) => {
      if (input.caseId) {
        const artifact = engine.getCaseArtifact(input.runId, input.caseId);
        return {
          data: {
            runId: input.runId,
            artifacts: artifact ? [artifact] : [],
          },
        };
      }
      const artifacts = engine.listCaseArtifacts(input.runId);
      return { data: { runId: input.runId, artifacts } };
    },
  });

  const runsCurlTool = defineTool({
    name: "runs.curl",
    group: "runs",
    description:
      "Generate redacted curl reproduction command(s) for a wire exchange or failed cases in a run",
    policy: { mode: "read" },
    input: z.object({
      runId: z.string().min(1),
      wireId: z.string().optional(),
      caseId: z.string().optional(),
    }),
    positionalArgs: ["runId"] as const,
    run: (_ctx, input) => {
      if (input.wireId) {
        return {
          data: {
            runId: input.runId,
            commands: [
              {
                wireId: input.wireId,
                caseId: input.caseId ?? "",
                curl: engine.getWireCurl(input.runId, input.wireId),
              },
            ],
          },
        };
      }
      const wires = engine.getWireExchanges(input.runId, input.caseId);
      const commands = wires
        .filter((w) => w.reproCurl)
        .map((w) => ({
          wireId: w.id,
          caseId: w.caseId,
          statusCode: w.statusCode,
          curl: w.reproCurl!,
        }));
      return { data: { runId: input.runId, commands } };
    },
  });

  const diffTool = defineTool({
    name: "diff",
    group: "runs",
    description:
      "Compare two audit runs to detect score regressions, latency shifts, or vendor differences",
    policy: { mode: "read" },
    input: z.object({
      runIdA: z.string().min(1),
      runIdB: z.string().min(1),
    }),
    positionalArgs: ["runIdA", "runIdB"] as const,
    run: (_ctx, input) => ({
      data: engine.diffRuns(input.runIdA, input.runIdB),
    }),
  });

  const baselineSetTool = defineTool({
    name: "baseline.set",
    group: "baseline",
    description:
      "Pin an audit run as a named Golden Baseline for regression diffs",
    policy: { mode: "write", confirmation: "none" },
    input: z.object({
      name: z.string().min(1),
      runId: z.string().min(1),
      notes: z.string().optional(),
    }),
    positionalArgs: ["name", "runId"] as const,
    run: (_ctx, input) => ({
      data: { baseline: engine.setBaseline(input) },
    }),
  });

  const baselineListTool = defineTool({
    name: "baseline.list",
    group: "baseline",
    description: "List all pinned Golden Baselines",
    policy: { mode: "read" },
    run: () => {
      const baselines = engine.listBaselines();
      return { data: { baselines }, meta: { count: baselines.length } };
    },
  });

  const baselineDiffTool = defineTool({
    name: "baseline.diff",
    group: "baseline",
    description: "Compare an audit run against a pinned Golden Baseline",
    policy: { mode: "read" },
    input: z.object({
      name: z.string().min(1),
      runId: z.string().min(1),
    }),
    positionalArgs: ["name", "runId"] as const,
    run: (_ctx, input) => ({
      data: engine.diffWithBaseline(input.name, input.runId),
    }),
  });

  return [
    planTool,
    runTool,
    runsListTool,
    runsShowTool,
    runsExportTool,
    runsTimelineTool,
    runsArtifactTool,
    runsCurlTool,
    diffTool,
    baselineSetTool,
    baselineListTool,
    baselineDiffTool,
  ] as AnyLocalTool[];
}
