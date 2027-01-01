import { createInterface } from "node:readline/promises";
import { stdin as defaultIn, stdout as defaultOut } from "node:process";
import {
  ALL_PROTOCOLS,
  ConcurrencySchema,
  DEFAULT_CONCURRENCY,
  DriverIdSchema,
  PresetIdSchema,
  ProtocolIdSchema,
  LLMCheckError,
  type DriverId,
  type PresetId,
  type ProtocolId,
  type RunPlanInput,
} from "@llmcheck/spec";
import { streamRunToCompletion, type RelayAuditEngine } from "@llmcheck/core";
import { deriveCiExitCode } from "./app.ts";
import {
  formatPlanHuman,
  formatRunHuman,
  renderLiveEventLine,
} from "./formatters.ts";

export async function runInteractiveWizard(
  engine: RelayAuditEngine,
  signal?: AbortSignal,
): Promise<number> {
  if (signal?.aborted) {
    defaultOut.write("Cancelled.\n");
    return 130;
  }

  const rl = createInterface({ input: defaultIn, output: defaultOut });
  const ask = (prompt: string): Promise<string> =>
    signal ? rl.question(prompt, { signal }) : rl.question(prompt);

  try {
    defaultOut.write("\n=== LLMCheck Interactive Audit Wizard ===\n\n");
    const targets = engine.listTargets();
    let targetName: string | undefined;
    let baseUrl: string | undefined;
    let apiKey: string | undefined;

    if (targets.length > 0) {
      defaultOut.write("Saved targets:\n");
      targets.forEach((t, i) => {
        defaultOut.write(`  [${i + 1}] ${t.name} (${t.baseUrl})\n`);
      });
      defaultOut.write("  [0] Enter a new URL directly\n");
      const pick = (await ask("Select target number [1]: ")).trim() || "1";
      const idx = Number(pick) - 1;
      if (idx >= 0 && targets[idx]) {
        targetName = targets[idx]!.name;
      }
    }

    if (!targetName) {
      baseUrl = (
        await ask("Relay Base URL (e.g. https://api.relay.com): ")
      ).trim();
      const rawApiKey = (await ask("API Key (or env:VAR_NAME): ")).trim();
      apiKey = rawApiKey || undefined;
    }

    const modelsRaw =
      (await ask("Models (comma-separated) [claude-opus-4-6]: ")).trim() ||
      "claude-opus-4-6";
    const models = modelsRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    const protoRaw =
      (
        await ask(
          `Protocols (${ALL_PROTOCOLS.join(",")} or "all") [openai-chat,anthropic-messages]: `,
        )
      ).trim() || "openai-chat,anthropic-messages";
    const protocols: ProtocolId[] =
      protoRaw === "all"
        ? [...ALL_PROTOCOLS]
        : protoRaw.split(",").map((s) => ProtocolIdSchema.parse(s.trim()));

    const presetRaw =
      (
        await ask(`Preset (${PresetIdSchema.options.join(" | ")}) [standard]: `)
      ).trim() || "standard";
    const preset: PresetId = PresetIdSchema.parse(presetRaw);

    const driversRaw =
      (
        await ask(`Drivers (${DriverIdSchema.options.join(",")}) [raw]: `)
      ).trim() || "raw";
    const drivers: DriverId[] = driversRaw
      .split(",")
      .map((s) => DriverIdSchema.parse(s.trim()));

    const stepsRaw =
      preset === "stress" || preset === "full"
        ? (await ask("Long-task step count [5]: ")).trim() || "5"
        : "4";
    const budgetRaw =
      (await ask("Max budget cap in USD [1.00]: ")).trim() || "1.00";

    const concurrency = ConcurrencySchema.parse(
      Number(
        (
          await ask(`Concurrency (positive integer) [${DEFAULT_CONCURRENCY}]: `)
        ).trim() || DEFAULT_CONCURRENCY,
      ),
    );
    const planInput: RunPlanInput = {
      targetName,
      baseUrl,
      apiKey,
      models,
      protocols,
      crossProtocolMatrix: false,
      drivers,
      preset,
      concurrency,
      budget: {
        maxUsd: Math.max(0.01, Number(budgetRaw) || 1.0),
      },
      longTask: {
        steps: Math.max(1, Number(stepsRaw) || 4),
        templates: ["deterministic-chain", "parallel-tools"],
        contextPressureTokens: 0,
        stepTimeoutMs: 45_000,
      },
    };

    if (signal?.aborted) {
      defaultOut.write("\nCancelled.\n");
      return 130;
    }

    const preview = await engine.plan(planInput);
    defaultOut.write(`\n${formatPlanHuman(preview)}\n\n`);
    const confirm = (await ask("Start audit run now? (Y/n): "))
      .trim()
      .toLowerCase();
    if (confirm === "n" || confirm === "no") {
      defaultOut.write("Cancelled.\n");
      return 0;
    }

    if (signal?.aborted) {
      defaultOut.write("\nCancelled.\n");
      return 130;
    }

    const { summary } = await streamRunToCompletion(engine, planInput, {
      signal,
      cancelReason: "Interrupted by signal",
      onEvent: (ev) => {
        const line = renderLiveEventLine(ev);
        if (line) defaultOut.write(`${line}\n`);
      },
    });
    const detail = engine.getRun(summary.id);
    defaultOut.write(`\n${formatRunHuman({ summary, detail })}\n`);
    return deriveCiExitCode(summary);
  } catch (err) {
    if (
      signal?.aborted ||
      (err instanceof Error && err.name === "AbortError") ||
      (err instanceof LLMCheckError && err.code === "CANCELLED")
    ) {
      defaultOut.write("\nCancelled.\n");
      return 130;
    }
    throw err;
  } finally {
    rl.close();
  }
}
