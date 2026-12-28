import {
  ProfileBundleSchema,
  type ModelFingerprintProfile,
  type ProfileBundle,
} from "@llmcheck/spec";
import { BUILTIN_FINGERPRINT_PROFILES } from "./builtin-profiles-data.ts";
import { matchTierSafePrefix } from "./model-identity.ts";

export { BUILTIN_FINGERPRINT_PROFILES };

const BUILTIN_MODEL_IDS = new Set(
  BUILTIN_FINGERPRINT_PROFILES.map((p) => p.modelId.toLowerCase()),
);

export class FingerprintProfileRegistry {
  private readonly profiles = new Map<string, ModelFingerprintProfile>();

  constructor(
    customProfiles: readonly ModelFingerprintProfile[] = [],
    options: { readonly includeBuiltins?: boolean } = {},
  ) {
    if (options.includeBuiltins !== false) {
      for (const p of BUILTIN_FINGERPRINT_PROFILES) {
        this.profiles.set(p.modelId.toLowerCase(), p);
      }
    }
    for (const p of customProfiles) {
      this.profiles.set(p.modelId.toLowerCase(), p);
    }
  }

  upsert(profile: ModelFingerprintProfile): void {
    this.profiles.set(profile.modelId.toLowerCase(), profile);
  }

  list(): ModelFingerprintProfile[] {
    return Array.from(this.profiles.values());
  }

  exportBundle(opts?: { customOnly?: boolean }): ProfileBundle {
    const profiles = this.list().filter((p) =>
      opts?.customOnly ? p.source !== "builtin-open" : true,
    );
    return {
      bundleVersion: "2.0.0",
      exportedAt: new Date().toISOString(),
      profiles,
    };
  }

  /**
   * Imports shared profile bundles safely:
   * - Protects built-in profiles from overwrite unless `allowOverwriteBuiltins` is explicitly true
   * - Always normalizes `modelId` to lowercase and pins `source` to `"community"`
   */
  importBundle(
    raw: unknown,
    opts?: { allowOverwriteBuiltins?: boolean },
  ): {
    imported: number;
    skippedBuiltins: string[];
    profiles: ModelFingerprintProfile[];
  } {
    const bundle = ProfileBundleSchema.parse(raw);
    const importedProfiles: ModelFingerprintProfile[] = [];
    const skippedBuiltins: string[] = [];

    for (const rawProfile of bundle.profiles) {
      const normalizedId = rawProfile.modelId.trim().toLowerCase();
      if (
        !opts?.allowOverwriteBuiltins &&
        BUILTIN_MODEL_IDS.has(normalizedId) &&
        this.profiles.has(normalizedId)
      ) {
        skippedBuiltins.push(rawProfile.modelId);
        continue;
      }
      const sanitized: ModelFingerprintProfile = {
        ...rawProfile,
        modelId: normalizedId,
        source: "community",
      };
      this.upsert(sanitized);
      importedProfiles.push(sanitized);
    }
    return {
      imported: importedProfiles.length,
      skippedBuiltins,
      profiles: importedProfiles,
    };
  }

  find(modelId: string): ModelFingerprintProfile | undefined {
    const lower = modelId.toLowerCase().trim();
    if (!lower) return undefined;

    // 1. Exact primary modelId match
    const direct = this.profiles.get(lower);
    if (direct) return direct;

    // 2. Exact alias match across all profiles (order-independent)
    for (const profile of this.profiles.values()) {
      if (profile.aliases.some((a) => a.toLowerCase() === lower)) {
        return profile;
      }
    }

    // 3. Longest delimiter-bounded prefix match that does not cross model tiers
    return matchTierSafePrefix(
      lower,
      Array.from(this.profiles.values()),
      (p) => [p.modelId, ...p.aliases],
    );
  }
}
