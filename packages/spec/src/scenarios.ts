import { z } from "zod";
import { ProtocolIdSchema } from "./protocols.ts";
import { ModelParamsSchema } from "./run-options.ts";
import {
  AiReviewConfigSchema,
  CaseAttachmentSchema,
  CaseMatrixSchema,
  CaseMessageSchema,
  EvaluationRuleSchema,
  SandboxCheckConfigSchema,
} from "./test-sets.ts";

const toolName = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const jsonObject = z.record(z.string(), z.json());

const tool = z.strictObject({
  name: toolName,
  description: z.string().min(1),
  parameters: jsonObject,
  strict: z.boolean().default(true),
});

const call = z.strictObject({
  name: toolName,
  arguments: jsonObject,
  matchMode: z.enum(["strict", "subset"]).default("strict"),
  output: z.string().min(1),
});

const ThinkingModeSchema = z.enum(["default", "enabled", "disabled"]);
export type ScenarioThinkingMode = z.infer<typeof ThinkingModeSchema>;
const scenario = z.strictObject({
  protocols: z
    .array(ProtocolIdSchema)
    .min(1)
    .refine((xs) => new Set(xs).size === xs.length, "Duplicate protocol")
    .optional(),
  thinkingModes: z
    .array(ThinkingModeSchema)
    .min(1)
    .refine((xs) => new Set(xs).size === xs.length, "Duplicate thinking mode")
    .default(["default"]),
  useTools: z.boolean().default(true),
  id: z.string().regex(/^[a-zA-Z0-9._-]{1,48}$/),
  title: z.string().trim().max(160).optional(),
  tags: z.array(z.string().trim().min(1).max(32)).max(16).optional(),
  required: z.boolean().optional(),
  weight: z.number().min(0).max(1000).optional(),
  system: z.string().max(64_000).optional(),
  systemRole: z.enum(["system", "developer"]).optional(),
  prompt: z.string().trim().min(1).optional(),
  messages: z.array(CaseMessageSchema).min(1).max(32).optional(),
  attachments: z.array(CaseAttachmentSchema).max(8).optional(),
  streams: z
    .array(z.boolean())
    .min(1)
    .max(2)
    .refine(
      (values) => new Set(values).size === values.length,
      "Duplicate stream mode",
    )
    .default([false]),
  toolChoice: z.enum(["auto", "named", "none", "required"]).default("auto"),
  calls: z.array(call).max(12).default([]),
  expectedText: z.string().trim().min(1).optional(),
  modelParams: ModelParamsSchema.optional(),
  responseJsonSchema: z
    .object({
      name: z.string().trim().min(1).max(64),
      schema: z.record(z.string(), z.unknown()),
    })
    .optional(),
  promptCache: z.boolean().optional(),
  matrix: CaseMatrixSchema.optional(),
  aiReview: AiReviewConfigSchema.optional(),
  sandboxCheck: SandboxCheckConfigSchema.optional(),
  rules: z.array(EvaluationRuleSchema).max(32).optional(),
  timeoutMs: z.number().int().positive().max(3_600_000).optional(),
});

export const ScenarioOptionsSchema = z
  .strictObject({
    timeoutMs: z.number().int().positive().max(3600000).default(60000),
    tools: z.array(tool).max(64).default([]),
    cases: z.array(scenario).min(1).max(200),
  })
  .superRefine(({ tools, cases }, ctx) => {
    const names = new Set(tools.map((t) => t.name));
    if (names.size !== tools.length)
      ctx.addIssue({
        code: "custom",
        path: ["tools"],
        message: "Duplicate tool name",
      });
    const ids = new Set<string>();
    for (const [index, item] of cases.entries()) {
      const issue = (message: string) =>
        ctx.addIssue({ code: "custom", path: ["cases", index], message });
      if (!item.prompt && (!item.messages || item.messages.length === 0))
        ctx.addIssue({
          code: "custom",
          path: ["cases", index, "prompt"],
          message: "Case requires either prompt or messages",
        });
      if (ids.has(item.id)) issue("Duplicate scenario ID");
      ids.add(item.id);
      if (item.toolChoice === "named" && !item.calls.length)
        issue("Named choice needs an expected call");
      if (!item.useTools && item.calls.length)
        issue("A tool-free case cannot expect calls");
      const placeholders = ["{{code}}", "{{receipt}}"];
      const returned = new Set<string>();
      for (const step of item.calls) {
        for (const token of placeholders) {
          if (
            !returned.has(token) &&
            JSON.stringify(step.arguments).includes(token)
          )
            issue(
              "A tool must return " + token + " before another call can use it",
            );
          if (step.output.includes(token)) returned.add(token);
        }
        if (!names.has(step.name))
          issue("Expected call references an undeclared tool");
      }
      if (item.expectedText) {
        for (const token of placeholders)
          if (item.expectedText.includes(token) && !returned.has(token))
            issue("The expected " + token + " must be returned by a tool");
      }
    }
  });

export type ScenarioOptions = z.infer<typeof ScenarioOptionsSchema>;
export type Scenario = ScenarioOptions["cases"][number];
