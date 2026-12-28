import type { ProtocolId } from "@llmcheck/spec";
import type { SuiteCaseDefinition } from "../types.ts";
import { buildLinearBillingAuditCase } from "./linear-billing.ts";
import { buildPromptCacheCase } from "./prompt-cache.ts";
import { buildReconciliationCase } from "./reconciliation.ts";

export {
  reconcileOutputTokensLocal,
  resolveReferenceTokenCount,
  type ReferenceTokenResolution,
} from "./token-resolution.ts";

export function buildUsageSuiteCases(params: {
  protocol: ProtocolId;
  model: string;
}): SuiteCaseDefinition[] {
  const { protocol, model } = params;
  return [
    buildReconciliationCase(protocol, model),
    buildLinearBillingAuditCase(protocol, model),
    buildPromptCacheCase(protocol, model),
  ];
}
