import type { Database } from "bun:sqlite";
import type { ModelFingerprintProfile } from "@llmcheck/spec";
import type { FingerprintRepository } from "../interfaces.ts";
import { runInTransaction } from "./db.ts";

export class SqliteFingerprintRepository implements FingerprintRepository {
  constructor(private readonly db: Database) {}

  saveFingerprintProfile(profile: ModelFingerprintProfile): void {
    const normalizedId = profile.modelId.trim().toLowerCase();
    const normalized: ModelFingerprintProfile = {
      ...profile,
      modelId: normalizedId,
    };
    this.db
      .query(
        `INSERT OR REPLACE INTO fingerprint_profiles (model_id, family, source, version, profile_json, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        normalized.modelId,
        normalized.family,
        normalized.source,
        normalized.version,
        JSON.stringify(normalized),
        normalized.updatedAt,
      );
  }

  saveFingerprintProfilesBatch(
    profiles: readonly ModelFingerprintProfile[],
  ): void {
    runInTransaction(this.db, () => {
      for (const p of profiles) {
        this.saveFingerprintProfile(p);
      }
    });
  }

  listFingerprintProfiles(): ModelFingerprintProfile[] {
    const rows = this.db
      .query(
        "SELECT profile_json FROM fingerprint_profiles ORDER BY model_id ASC",
      )
      .all() as Array<{ profile_json: string }>;
    const out: ModelFingerprintProfile[] = [];
    for (const r of rows) {
      try {
        const parsed = JSON.parse(r.profile_json) as ModelFingerprintProfile;
        if (parsed && typeof parsed.modelId === "string") {
          out.push(parsed);
        }
      } catch {
        // Skip corrupted profile row cleanly instead of crashing startup
      }
    }
    return out;
  }
}
