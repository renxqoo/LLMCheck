import { z } from "zod";

export const ModelPricingSchema = z.object({
  inputPerMillionUsd: z.number().finite().nonnegative(),
  outputPerMillionUsd: z.number().finite().nonnegative(),
  cacheReadPerMillionUsd: z.number().finite().nonnegative(),
  cacheWritePerMillionUsd: z.number().finite().nonnegative(),
  fixedCallUsd: z.number().finite().nonnegative().optional(),
});
export type ModelPricing = z.infer<typeof ModelPricingSchema>;

export const ModelPricingInputSchema = z.object({
  inputPerMillionUsd: z.number().finite().nonnegative(),
  outputPerMillionUsd: z.number().finite().nonnegative(),
  cacheReadPerMillionUsd: z.number().finite().nonnegative().optional(),
  cacheWritePerMillionUsd: z.number().finite().nonnegative().optional(),
  fixedCallUsd: z.number().finite().nonnegative().optional(),
});
export type ModelPricingInput = z.infer<typeof ModelPricingInputSchema>;

export const PricingSourceSchema = z.enum([
  "run",
  "target",
  "custom",
  "builtin",
  "fallback",
]);
export type PricingSource = z.infer<typeof PricingSourceSchema>;

export const PricingConfigSchema = z.object({
  multiplier: z.number().finite().positive().max(1000).optional(),
  models: z
    .record(z.string().trim().min(1).max(128), ModelPricingInputSchema)
    .refine((rec) => Object.keys(rec).length <= 200, {
      message: "At most 200 model pricing overrides are allowed",
    })
    .optional(),
});
export type PricingConfig = z.infer<typeof PricingConfigSchema>;
