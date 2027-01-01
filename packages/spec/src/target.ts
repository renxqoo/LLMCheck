import { z } from "zod";
import {
  AuthSchemeSchema,
  HttpUrlSchema,
  ProtocolIdSchema,
} from "./protocols.ts";
import { PricingConfigSchema } from "./pricing.ts";

const TargetConnectionFields = z.object({
  targetName: z.string().min(1).optional(),
  expectedTarget: z
    .strictObject({
      id: z.string().min(1),
      updatedAt: z.iso.datetime(),
    })
    .optional(),
  baseUrl: HttpUrlSchema.optional(),
  apiKey: z.string().min(1).optional(),
});
export type TargetConnection = z.infer<typeof TargetConnectionFields>;

export function validateTargetReference(
  input: TargetConnection,
  ctx: z.RefinementCtx,
) {
  if (input.expectedTarget && !input.targetName) {
    ctx.addIssue({
      code: "custom",
      path: ["expectedTarget"],
      message: "A channel revision requires a saved target",
    });
  }
}

export const TargetConnectionSchema = TargetConnectionFields.superRefine(
  validateTargetReference,
);

export const TargetCreateInputSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-zA-Z0-9._-]+$/, "Target name must be alphanumeric with . _ -"),
  baseUrl: HttpUrlSchema,
  apiKeyRef: z.string().trim().min(1),
  protocols: z.array(ProtocolIdSchema).min(1).default(["openai-chat"]),
  authOverrides: z.partialRecord(ProtocolIdSchema, AuthSchemeSchema).optional(),
  defaultModel: z.string().min(1).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  queryParams: z.record(z.string(), z.string()).optional(),
  pricing: PricingConfigSchema.optional(),
  notes: z.string().max(500).optional(),
});
export type TargetCreateInput = z.infer<typeof TargetCreateInputSchema>;

// An omitted field is untouched. Null explicitly clears optional text.
export const TargetUpdateInputSchema = TargetCreateInputSchema.omit({
  name: true,
  protocols: true,
})
  .partial()
  .extend({
    expectedUpdatedAt: z.iso.datetime(),
    protocols: z.array(ProtocolIdSchema).min(1).optional(),
    defaultModel: z.string().min(1).nullish(),
    notes: z.string().max(500).nullish(),
  })
  .strict()
  .refine((patch) =>
    Object.keys(patch).some((key) => key !== "expectedUpdatedAt"),
  );
export type TargetUpdateInput = z.infer<typeof TargetUpdateInputSchema>;

export const TargetRecordSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  baseUrl: HttpUrlSchema,
  apiKeyRef: z.string().min(1),
  apiKeyPreview: z.string(),
  protocols: z.array(ProtocolIdSchema).min(1),
  authOverrides: z
    .partialRecord(ProtocolIdSchema, AuthSchemeSchema)
    .default({}),
  defaultModel: z.string().optional(),
  headers: z.record(z.string(), z.string()).default({}),
  queryParams: z.record(z.string(), z.string()).default({}),
  pricing: PricingConfigSchema.optional(),
  notes: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type TargetRecord = z.infer<typeof TargetRecordSchema>;

export const TargetSummarySchema = TargetRecordSchema.omit({
  apiKeyRef: true,
});
export type TargetSummary = z.infer<typeof TargetSummarySchema>;
