import type {
  AssertionResult,
  DriverId,
  LongTaskTemplate,
  ProtocolId,
} from "@llmcheck/spec";
import { LLMCheckError, isCursorTemplate } from "@llmcheck/spec";
import {
  deriveStatusFromAssertions,
  type SuiteCaseDefinition,
} from "./types.ts";

export function buildLongTaskSuiteCases(params: {
  protocol: ProtocolId;
  driver: DriverId;
  model: string;
  templates: readonly LongTaskTemplate[];
  steps: number;
  contextPressureTokens: number;
}): SuiteCaseDefinition[] {
  const { protocol, driver, model, templates, steps, contextPressureTokens } =
    params;

  return templates.map((template) => ({
    suiteId: "long-task",
    caseId: `long_task.${protocol}.${driver}.${template}`,
    title: `[${protocol}/${driver}] Long task "${template}" (${steps} steps)`,
    protocol,
    driver,
    model,
    totalSteps: isCursorTemplate(template) ? steps + 1 : steps,
    estimatedTokens: isCursorTemplate(template)
      ? (steps + 1) * (1200 + steps * 20)
      : steps * (1200 + contextPressureTokens),
    estimatedOutputTokens: isCursorTemplate(template)
      ? (steps + 1) * 180
      : steps * 300,
    run: async (ctx) => {
      const execDriver = ctx.driverRegistry.get(ctx.driverId);
      if (!execDriver.executeLongTask) {
        return {
          status: "skipped",
          ruleId: "LC-LONG-001",
          assertions: [
            {
              id: "driver_supports_long_task",
              name: "Driver supports long-task execution",
              passed: true,
              severity: "info",
              message: `Driver "${ctx.driverId}" does not implement multi-step agent loop; use raw or an agent-sdk driver`,
            },
          ],
        };
      }

      try {
        const result = await execDriver.executeLongTask(
          {
            runId: ctx.runId,
            caseId: ctx.caseId,
            protocol: ctx.protocol,
            proxyBaseUrl: ctx.proxyBaseUrl,
            apiKey: ctx.apiKey,
            authScheme: ctx.authScheme,
            model: ctx.model,
            sandboxesDir: ctx.sandboxesDir,
            stallThresholdMs: ctx.rubric.thresholds.maxStallMs,
            signal: ctx.signal,
            onStep: ctx.onStep,
          },
          {
            template,
            steps: ctx.plan.longTask?.steps ?? steps,
            contextPressureTokens:
              ctx.plan.longTask?.contextPressureTokens ?? contextPressureTokens,
            maxTokens: ctx.plan.modelParams?.maxTokens,
            thinkingEnabled:
              ctx.plan.thinking?.enabled ??
              (ctx.protocol !== "anthropic-messages" ||
                (ctx.plan.modelParams?.maxTokens ?? Infinity) > 1024),
            thinkingEffort: ctx.plan.thinking?.highEffort ?? "medium",
            thinkingBudgetTokens: ctx.plan.thinking?.budgetTokens ?? 2048,
            stepTimeoutMs: ctx.plan.longTask?.stepTimeoutMs ?? 45_000,
          },
        );

        // Opaque SDK events are not evidence of valid JSON or signature continuity.
        const observed = (
          key: "toolCallsJsonValid" | "thinkingSignaturePreserved",
          id: string,
          name: string,
          severity: "warning" | "error",
        ): AssertionResult[] => {
          const measured = result.steps.filter(
            (step) => step[key] !== undefined,
          );
          if (!measured.length) return [];
          const valid = measured.filter((step) => step[key]).length;
          return [
            {
              id,
              name,
              passed: valid === measured.length,
              severity,
              expected: String(measured.length),
              actual: String(valid),
              message: `${valid}/${measured.length} observed steps passed; ${result.steps.length - measured.length} unobserved`,
            },
          ];
        };
        const assertions: AssertionResult[] = [
          {
            id: "task_completed",
            name: "Multi-step execution finished without fatal HTTP/stream crash",
            passed: result.completed && result.stepsExecuted > 0,
            severity: "critical",
            expected: `completed within ${result.targetSteps} steps`,
            actual: `completed=${result.completed}, steps=${result.stepsExecuted}/${result.targetSteps}`,
            message: result.error
              ? `Aborted with error: ${result.error}`
              : `Executed ${result.stepsExecuted}/${result.targetSteps} steps in ${Math.round(result.totalDurationMs)}ms`,
          },
          ...observed(
            "toolCallsJsonValid",
            "tool_json_rate",
            "Valid tool-call JSON in observed steps",
            "error",
          ),
          ...observed(
            "thinkingSignaturePreserved",
            "sig_continuity",
            "Thinking signature preserved in observed turns",
            "warning",
          ),
          {
            id: "objective_check",
            name: "Objective task verification",
            passed: result.objectivePassed,
            severity: "error",
            expected: "objective verification passed",
            actual: result.objectiveSummary,
            message: result.objectiveSummary,
          },
        ];

        if (result.artifact) {
          ctx.saveArtifact?.(result.artifact);
        }

        return {
          status: deriveStatusFromAssertions(assertions),
          ruleId: "LC-LONG-001",
          assertions,
          usage: result.totalUsage,
          artifactId: result.artifact ? ctx.caseId : undefined,
          metrics: {
            stepsExecuted: result.stepsExecuted,
            // For cursor-chain, `stepsExecuted` is strictly valid completed cursor calls (`executed.length`).
            // For general agent tasks, count explicit `step.ok === true` entries when present.
            stepsCompleted: isCursorTemplate(template)
              ? result.stepsExecuted
              : result.steps.length > 0
                ? result.steps.filter((s) => s.ok).length
                : result.completed
                  ? result.stepsExecuted
                  : Math.max(0, result.stepsExecuted - 1),
            targetSteps: result.targetSteps,
            fileDiffCount: result.artifact?.fileDiffs.length ?? 0,
            steps: result.steps,
          },
        };
      } catch (err) {
        if (
          !isCursorTemplate(template) &&
          err instanceof LLMCheckError &&
          err.code === "DRIVER_UNAVAILABLE"
        ) {
          return {
            status: "skipped",
            ruleId: "LC-LONG-001",
            assertions: [
              {
                id: "driver_available",
                name: `Optional driver "${ctx.driverId}" installed`,
                passed: false,
                severity: "warning",
                message: err.message,
              },
            ],
            error: { code: err.code, message: err.message },
          };
        }
        throw err;
      }
    },
  }));
}
