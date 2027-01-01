import { join } from "node:path";
import type {
  AbilityQuickCheckSummary,
  DetectorBankStatus,
  SequenceAnalyzeInput,
  SequenceDetectorAnalysis,
} from "@llmcheck/spec";
import {
  getBuiltinStarterBank,
  resolveBankModelEntry,
  type SequenceDetectorBank,
} from "./bank.ts";
import {
  LMFPD_CACHE_FILENAME,
  loadCustomEnrollmentDatasets,
  readCompiledCustomBank,
  readSharedV2Cache,
  resolveDetectorBankDir,
} from "./bank-store.ts";
import { SEQUENCE_DETECTOR_NOTICE } from "./notice.ts";
import { analyzeSequenceOutputs } from "./ranker.ts";
import {
  analyzeSharedDetectorV2Outputs,
  resolveSharedV2ModelIndex,
  type LoadedSharedDetectorV2,
} from "./shared-v2.ts";

export interface ActiveDetectorRuntime {
  readonly bankDir: string;
  readonly sharedV2: LoadedSharedDetectorV2 | null;
  readonly customBank: SequenceDetectorBank | null;
  readonly starterBank: SequenceDetectorBank;
}

/**
 * Loads the unified Detector v3 runtime combining:
 * 1. Real 90+ model `shared-detector-v2` cache (`lmfpd-shared-v2.cache`, MIT `lmfpd-data@latest`)
 * 2. Local custom-enrolled models (`compiled-custom-bank.json`)
 * 3. Offline `builtin-starter` fallback (clearly labeled uncalibrated demo)
 */
export function loadActiveDetectorRuntime(
  dataDir?: string,
): ActiveDetectorRuntime {
  const bankDir = resolveDetectorBankDir(dataDir);
  return {
    bankDir,
    sharedV2: readSharedV2Cache(join(bankDir, LMFPD_CACHE_FILENAME)),
    customBank: readCompiledCustomBank(bankDir),
    starterBank: getBuiltinStarterBank(),
  };
}

/**
 * Checks whether a claimed model is backed by a real enrolled or synced reference
 * (never returning true for synthetic `builtin-starter` archetypes).
 */
export function resolveClaimedModelInRuntime(
  runtime: ActiveDetectorRuntime,
  claimedModel?: string,
): {
  enrolled: boolean;
  isReal: boolean;
  canonicalId?: string;
  source: "synced-open" | "custom-enrolled" | "builtin-starter" | "none";
} {
  if (!claimedModel?.trim()) {
    return { enrolled: false, isReal: false, source: "none" };
  }
  if (runtime.customBank) {
    const customHit = resolveBankModelEntry(runtime.customBank, claimedModel);
    if (customHit && customHit.source === "custom-enrolled") {
      return {
        enrolled: true,
        isReal: true,
        canonicalId: customHit.modelId,
        source: "custom-enrolled",
      };
    }
  }
  if (runtime.sharedV2) {
    const idx = resolveSharedV2ModelIndex(
      runtime.sharedV2.bundle,
      claimedModel,
    );
    if (idx >= 0) {
      return {
        enrolled: true,
        isReal: true,
        canonicalId: runtime.sharedV2.bundle.models[idx]!.id,
        source: "synced-open",
      };
    }
    return { enrolled: false, isReal: false, source: "none" };
  }
  const starterHit = resolveBankModelEntry(runtime.starterBank, claimedModel);
  if (starterHit) {
    return {
      enrolled: true,
      isReal: false,
      canonicalId: starterHit.modelId,
      source: "builtin-starter",
    };
  }
  return { enrolled: false, isReal: false, source: "none" };
}

/**
 * Unified scoring entry point: routes custom-enrolled claimed models to the custom bank,
 * real official/public models to the 90-model `shared-detector-v2` bank when synced,
 * and uses local custom or starter references when offline.
 */
export function analyzeWithActiveRuntime(
  input: SequenceAnalyzeInput,
  runtime: ActiveDetectorRuntime,
  extras?: { abilityQuickCheck?: AbilityQuickCheckSummary },
): SequenceDetectorAnalysis {
  if (input.claimedModel && runtime.customBank) {
    const customHit = resolveBankModelEntry(
      runtime.customBank,
      input.claimedModel,
    );
    if (customHit && customHit.source === "custom-enrolled") {
      return analyzeSequenceOutputs(input, runtime.customBank, extras);
    }
  }
  if (runtime.sharedV2) {
    return analyzeSharedDetectorV2Outputs(input, runtime.sharedV2, extras);
  }
  return analyzeSequenceOutputs(
    input,
    runtime.customBank ?? runtime.starterBank,
    extras,
  );
}

export function getDetectorBankStatus(dataDir?: string): DetectorBankStatus {
  const runtime = loadActiveDetectorRuntime(dataDir);
  const customDatasets = loadCustomEnrollmentDatasets(runtime.bankDir);
  const customIds = customDatasets.map((d) => d.modelId);

  if (runtime.sharedV2) {
    const v2Models = runtime.sharedV2.bundle.models.map((m) => ({
      modelId: m.id,
      displayName: m.display_name,
      family: m.family,
      familyName: m.family_name,
      responseCount: m.response_count,
      source: "synced-open" as const,
      mergedGroupId: undefined,
    }));
    const v2IdsLower = new Set(v2Models.map((m) => m.modelId.toLowerCase()));
    const extraCustom = customDatasets
      .filter((d) => !v2IdsLower.has(d.modelId.toLowerCase()))
      .map((d) => ({
        modelId: d.modelId,
        displayName: d.displayName ?? d.modelId,
        family: d.family,
        familyName: d.familyName ?? d.family,
        responseCount: d.sequences.length,
        source: "custom-enrolled" as const,
        mergedGroupId: undefined,
      }));
    const combinedModels = [...extraCustom, ...v2Models];
    return {
      source: "synced-open",
      version: runtime.sharedV2.version,
      bankDir: runtime.bankDir,
      modelCount: combinedModels.length,
      customEnrolledModels: customIds,
      models: combinedModels,
      notice: SEQUENCE_DETECTOR_NOTICE,
    };
  }

  const bank = runtime.customBank ?? runtime.starterBank;
  return {
    source: bank.bankSource,
    version: bank.version,
    bankDir: runtime.bankDir,
    modelCount: bank.models.length,
    customEnrolledModels: customIds,
    models: bank.models.map((m) => ({
      modelId: m.modelId,
      displayName: m.displayName,
      family: m.family,
      familyName: m.familyName,
      responseCount: m.responseCount,
      source: m.source,
      mergedGroupId: m.mergedGroupId,
    })),
    notice: SEQUENCE_DETECTOR_NOTICE,
  };
}
