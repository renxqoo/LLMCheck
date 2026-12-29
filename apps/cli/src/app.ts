import { AsyncLocalStorage } from "node:async_hooks";
import { writeFileSync } from "node:fs";
import {
  createCli,
  defineTool,
  type AnyLocalTool,
  type CliIo,
  type ConfiguredCli,
} from "@renxqoo/toolkit";
import { z } from "zod";
import { ReportExportFormatSchema, type RunSummary } from "@llmcheck/spec";
import {
  createLLMCheckTools,
  exportRunReport,
  streamRunToCompletion,
  type RelayAuditEngine,
} from "@llmcheck/core";
import { loadRunPlanWithMeta } from "./config-file.ts";
import { version as CLI_VERSION } from "../package.json";
import {
  formatBaselineListHuman,
  formatCatalogHuman,
  formatCurlHuman,
  formatDiffHuman,
  formatDoctorHuman,
  formatFingerprintHuman,
  formatPlanHuman,
  formatRunHuman,
  formatTargetListHuman,
  formatTestSetListHuman,
  formatTimelineHuman,
  renderLiveEventLine,
} from "./formatters.ts";

export interface LLMCheckCliOptions {
  readonly engine: RelayAuditEngine;
  readonly liveStderr?: { write(chunk: string): unknown };
  readonly streamLiveEvents?: boolean;
}

export function deriveCiExitCode(summary: RunSummary): number {
  if (
    summary.status === "budget_exceeded" ||
    summary.status === "failed" ||
    summary.status === "aborted_on_restart"
  ) {
    return 3;
  }
  if (summary.gateFailureCodes?.includes("TAMPERED_MODEL")) {
    return 3;
  }
  if (
    (!summary.gateFailureCodes || summary.gateFailureCodes.length === 0) &&
    summary.gateFailures.some((f) => f.toLowerCase().includes("tampering"))
  ) {
    return 3;
  }
  if (!summary.gatePassed) {
    return 1;
  }
  return 0;
}

export function createLLMCheckCli(options: LLMCheckCliOptions): ConfiguredCli {
  const { engine } = options;
  const invocationSlot = new AsyncLocalStorage<{
    summary: RunSummary | null;
  }>();

  const recordRunSummary = (summary: RunSummary) => {
    const slot = invocationSlot.getStore();
    if (slot) slot.summary = summary;
  };

  const onRunEvent = options.streamLiveEvents
    ? (ev: Parameters<typeof renderLiveEventLine>[0]) => {
        const line = renderLiveEventLine(ev);
        if (line) options.liveStderr?.write(`${line}\n`);
      }
    : undefined;

  const coreTools = createLLMCheckTools(engine, {
    onRunEvent,
    onRunComplete: recordRunSummary,
    allowEnvRefs: true,
    allowLocalFiles: true,
  });

  const configRunTool = defineTool({
    name: "run.config",
    group: "audit",
    description:
      "Run an audit matrix from a YAML or JSON configuration file and optionally export a report",
    policy: { mode: "write", confirmation: "none", dryRun: true },
    input: z.object({
      file: z.string().min(1).describe("Path to YAML or JSON LLMCheck config"),
      format: ReportExportFormatSchema.optional(),
      out: z
        .string()
        .optional()
        .describe("Write exported report to this file path"),
    }),
    positionalArgs: ["file"] as const,
    dryRunPreview: async (_ctx, input) => {
      const { plan, explicitKeys } = loadRunPlanWithMeta(input.file);
      return {
        data: await engine.plan(plan, { explicitKeys }),
        meta: { dryRun: true },
      };
    },
    run: async (ctx, input) => {
      const { plan: planInput, explicitKeys } = loadRunPlanWithMeta(input.file);
      const { summary } = await streamRunToCompletion(engine, planInput, {
        allowEnvRefs: true,
        explicitKeys,
        signal: ctx.signal,
        onEvent: onRunEvent ? (ev) => onRunEvent(ev) : undefined,
        onComplete: recordRunSummary,
      });
      const detail = engine.getRun(summary.id);

      let exportedPath: string | undefined;
      if (detail && input.out) {
        const fmt = input.format ?? "md";
        const { content } = exportRunReport(engine, detail, fmt);
        writeFileSync(input.out, content, "utf8");
        exportedPath = input.out;
      }

      return { data: { summary, detail, exportedPath } };
    },
  }) as AnyLocalTool;

  const formatRunOrPlanHuman = (data: unknown): string =>
    data && typeof data === "object" && "caseCount" in data
      ? formatPlanHuman(data)
      : formatRunHuman(data);

  const baseCli = createCli({
    name: "llmcheck",
    version: CLI_VERSION,
    description:
      "Production LLM Relay & Gateway Audit Suite — 4 protocols, streaming, thinking, usage, multi-layer model fingerprinting (Detector v3), long-task Agent SDKs & multimodal.",
    mcp: true,
    tools: [...coreTools, configRunTool],
    humanFormatters: {
      doctor: formatDoctorHuman,
      catalog: formatCatalogHuman,
      run: formatRunOrPlanHuman,
      "run.config": formatRunOrPlanHuman,
      "fingerprint.check": formatFingerprintHuman,
      plan: formatPlanHuman,
      diff: formatDiffHuman,
      "baseline.diff": formatDiffHuman,
      "baseline.list": formatBaselineListHuman,
      "runs.timeline": formatTimelineHuman,
      "runs.curl": formatCurlHuman,
      "target.list": formatTargetListHuman,
      "testset.list": formatTestSetListHuman,
    },
  });

  return {
    name: baseCli.name,
    version: baseCli.version,
    runtime: baseCli.runtime,
    async execute(
      argv: readonly string[],
      io?: CliIo,
      signal?: AbortSignal,
    ): Promise<number> {
      const slot: { summary: RunSummary | null } = { summary: null };
      return invocationSlot.run(slot, async () => {
        const code = await baseCli.execute(argv, io, signal);
        if (code !== 0) return code;
        return slot.summary ? deriveCiExitCode(slot.summary) : 0;
      });
    },
    async run(argv?: readonly string[]): Promise<number> {
      const slot: { summary: RunSummary | null } = { summary: null };
      return invocationSlot.run(slot, async () => {
        const code = await baseCli.run(argv);
        const finalCode =
          code !== 0 ? code : slot.summary ? deriveCiExitCode(slot.summary) : 0;
        process.exitCode = finalCode;
        return finalCode;
      });
    },
  };
}
