import { defineTool, type AnyLocalTool } from "@renxqoo/toolkit";
import { z } from "zod";
import { HttpUrlSchema, ProtocolIdSchema } from "@llmcheck/spec";
import type { RelayAuditEngine } from "../engine.ts";
import { type CreateToolkitOptions, splitCsv } from "./shared.ts";

export function createTargetTools(
  engine: RelayAuditEngine,
  options: CreateToolkitOptions,
): AnyLocalTool[] {
  const targetListTool = defineTool({
    name: "target.list",
    group: "target",
    description:
      "List all configured LLM relay targets (API keys are always redacted)",
    policy: { mode: "read" },
    run: () => {
      const targets = engine.listTargets();
      return { data: { targets }, meta: { count: targets.length } };
    },
  });

  const targetAddTool = defineTool({
    name: "target.add",
    group: "target",
    description:
      "Add or update an LLM relay target with encrypted or env-referenced API key",
    policy: {
      mode: "write",
      confirmation: "none",
      sensitiveFields: ["/apiKey"],
    },
    input: z.object({
      name: z.string().min(1),
      baseUrl: HttpUrlSchema,
      apiKey: z
        .string()
        .min(1)
        .describe("Raw key (stored AES-256-GCM encrypted) or env:VAR_NAME"),
      protocols: z.string().optional().describe("Comma-separated protocols"),
      defaultModel: z.string().optional(),
      priceMultiplier: z
        .number()
        .positive()
        .max(1000)
        .optional()
        .describe(
          "Channel pricing multiplier relative to base catalog rates (e.g. 0.5 for 50% off)",
        ),
      notes: z.string().optional(),
    }),
    positionalArgs: ["name"] as const,
    run: (_ctx, input) => {
      const protocols = splitCsv<z.infer<typeof ProtocolIdSchema>>(
        input.protocols,
      ) ?? ["openai-chat"];
      const saved = engine.upsertTarget(
        {
          name: input.name,
          baseUrl: input.baseUrl,
          apiKeyRef: input.apiKey,
          protocols: protocols.map((p) => ProtocolIdSchema.parse(p)),
          defaultModel: input.defaultModel,
          ...(input.priceMultiplier !== undefined
            ? { pricing: { multiplier: input.priceMultiplier } }
            : {}),
          notes: input.notes,
        },
        { allowEnvRefs: options.allowEnvRefs },
      );
      return { data: { target: saved } };
    },
  });

  const targetRemoveTool = defineTool({
    name: "target.remove",
    group: "target",
    description: "Delete a saved relay target by name or ID",
    policy: { mode: "write", confirmation: "none" },
    input: z.object({ target: z.string().min(1) }),
    positionalArgs: ["target"] as const,
    run: (_ctx, input) => ({
      data: {
        removed: engine.deleteTarget(input.target),
        target: input.target,
      },
    }),
  });

  return [targetListTool, targetAddTool, targetRemoveTool] as AnyLocalTool[];
}
