import { z } from "zod";
import {
  AuthSchemeSchema,
  HttpUrlSchema,
  ProtocolIdSchema,
} from "./protocols.ts";
import { PricingConfigSchema } from "./pricing.ts";

export const TargetCreateInputSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-zA-Z0-9._-]+$/, "Target name must be alphanumeric with . _ -"),
  baseUrl: HttpUrlSchema,
  apiKeyRef: z.string().min(1),
  protocols: z.array(ProtocolIdSchema).min(1).default(["openai-chat"]),
  authOverrides: z.partialRecord(ProtocolIdSchema, AuthSchemeSchema).optional(),
  defaultModel: z.string().min(1).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  queryParams: z.record(z.string(), z.string()).optional(),
  pricing: PricingConfigSchema.optional(),
  notes: z.string().max(500).optional(),
});
export type TargetCreateInput = z.infer<typeof TargetCreateInputSchema>;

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
