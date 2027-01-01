import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
  LLMCheckError,
  type TargetCreateInput,
  type PricingConfig,
  type TargetRecord,
  type TargetUpdateInput,
} from "@llmcheck/spec";
import {
  aadForTargetHeaders,
  aadForTargetKey,
  aadForTargetQueryParams,
  decryptJsonAtRest,
  encryptJsonAtRest,
  protectApiKeyRef,
} from "../../secrets.ts";
import type { TargetRepository } from "../interfaces.ts";
import { runInTransaction } from "./db.ts";

export class SqliteTargetRepository implements TargetRepository {
  constructor(
    private readonly db: Database,
    private readonly dataDir: string,
  ) {}

  upsertTarget(input: TargetCreateInput): TargetRecord {
    return runInTransaction(this.db, () => this.writeTarget(input));
  }

  updateTarget(
    id: string,
    { expectedUpdatedAt, ...patch }: TargetUpdateInput,
  ): TargetRecord {
    return runInTransaction(this.db, () => {
      const current = this.getTargetById(id);
      if (!current)
        throw new LLMCheckError("TARGET_NOT_FOUND", "Target not found");
      if (current.updatedAt !== expectedUpdatedAt) {
        throw new LLMCheckError(
          "TARGET_CONFLICT",
          "The channel changed while you were editing it. Reload and review the current URL before saving.",
        );
      }
      const moved =
        patch.baseUrl !== undefined && patch.baseUrl !== current.baseUrl;
      if (moved && !patch.apiKeyRef) {
        throw new LLMCheckError(
          "VALIDATION_ERROR",
          "Changing the base URL requires a new API key",
        );
      }
      return this.writeTarget(
        {
          ...current,
          ...patch,
          defaultModel:
            patch.defaultModel === null
              ? undefined
              : (patch.defaultModel ?? current.defaultModel),
          notes:
            patch.notes === null ? undefined : (patch.notes ?? current.notes),
          headers: patch.headers ?? (moved ? {} : current.headers),
          queryParams: patch.queryParams ?? (moved ? {} : current.queryParams),
        },
        patch.apiKeyRef === undefined ? current : undefined,
      );
    });
  }

  // Lookup and deletion must work even if stored credentials cannot be read.
  private findIdentifiers(value: string) {
    return this.db
      .query(
        "SELECT id, name, updated_at FROM targets WHERE id = ? OR name = ?",
      )
      .all(value, value) as { id: string; name: string; updated_at: string }[];
  }

  private writeTarget(
    input: TargetCreateInput,
    retainedKey?: TargetRecord,
  ): TargetRecord {
    const matches = this.findIdentifiers(input.name);
    if (matches.some((row) => row.name !== input.name)) {
      throw new LLMCheckError(
        "TARGET_CONFLICT",
        "The target name matches another target's ID. Choose a different name.",
      );
    }
    const existing = matches[0];
    let id = existing?.id;
    if (!id) {
      do {
        id = `tgt_${randomUUID().slice(0, 10)}`;
      } while (id === input.name || this.findIdentifiers(id).length > 0);
    }

    const { storedRef, preview } = retainedKey
      ? { storedRef: retainedKey.apiKeyRef, preview: retainedKey.apiKeyPreview }
      : protectApiKeyRef(input.apiKeyRef, this.dataDir, {
          aad: aadForTargetKey(input.name),
        });
    const encryptedHeaders = encryptJsonAtRest(
      input.headers ?? {},
      this.dataDir,
      aadForTargetHeaders(input.name),
    );
    const encryptedQueryParams = encryptJsonAtRest(
      input.queryParams ?? {},
      this.dataDir,
      aadForTargetQueryParams(input.name),
    );

    const existingUpdatedMs = existing?.updated_at
      ? Date.parse(String(existing.updated_at))
      : 0;
    const now = new Date(
      Math.max(
        Date.now(),
        Number.isFinite(existingUpdatedMs) && existingUpdatedMs > 0
          ? existingUpdatedMs + 1
          : 0,
      ),
    ).toISOString();

    this.db
      .query(
        `INSERT INTO targets (
            id, name, base_url, api_key_ref, api_key_preview, protocols_json,
            auth_overrides_json, default_model, headers_json, query_params_json,
            pricing_json, notes, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(name) DO UPDATE SET
            base_url = excluded.base_url,
            api_key_ref = excluded.api_key_ref,
            api_key_preview = excluded.api_key_preview,
            protocols_json = excluded.protocols_json,
            auth_overrides_json = excluded.auth_overrides_json,
            default_model = excluded.default_model,
            headers_json = excluded.headers_json,
            query_params_json = excluded.query_params_json,
            pricing_json = excluded.pricing_json,
            notes = excluded.notes,
            updated_at = excluded.updated_at`,
      )
      .run(
        id,
        input.name,
        input.baseUrl,
        storedRef,
        preview,
        JSON.stringify(input.protocols),
        JSON.stringify(input.authOverrides ?? {}),
        input.defaultModel ?? null,
        encryptedHeaders,
        encryptedQueryParams,
        input.pricing ? JSON.stringify(input.pricing) : null,
        input.notes ?? null,
        now,
        now,
      );

    return this.getTargetByName(input.name)!;
  }

  getTargetByName(name: string): TargetRecord | null {
    const row = this.db
      .query("SELECT * FROM targets WHERE name = ?")
      .get(name) as Record<string, unknown> | null;
    return row ? this.mapTargetRow(row) : null;
  }

  getTargetById(id: string): TargetRecord | null {
    const row = this.db
      .query("SELECT * FROM targets WHERE id = ?")
      .get(id) as Record<string, unknown> | null;
    return row ? this.mapTargetRow(row) : null;
  }

  listTargets(): TargetRecord[] {
    const rows = this.db
      .query("SELECT * FROM targets ORDER BY created_at DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTargetRow(r));
  }

  deleteTarget(idOrName: string): boolean {
    return runInTransaction(this.db, () => {
      const matches = this.findIdentifiers(idOrName);
      if (matches.length > 1) {
        throw new LLMCheckError(
          "TARGET_CONFLICT",
          "Ambiguous target identifier. Use a unique name or ID.",
        );
      }
      const targetId = matches[0]?.id;
      if (!targetId) return false;
      this.db
        .query("UPDATE runs SET target_id = NULL WHERE target_id = ?")
        .run(targetId);
      this.db
        .query(
          "UPDATE monitors SET target_id = NULL, enabled = 0 WHERE target_id = ?",
        )
        .run(targetId);
      const res = this.db
        .query("DELETE FROM targets WHERE id = ?")
        .run(targetId);
      return res.changes > 0;
    });
  }

  private mapTargetRow(row: Record<string, unknown>): TargetRecord {
    const name = String(row.name);
    const headers = decryptJsonAtRest<Record<string, string>>(
      String(row.headers_json ?? "{}"),
      this.dataDir,
      aadForTargetHeaders(name),
      {},
    );
    const queryParams = decryptJsonAtRest<Record<string, string>>(
      String(row.query_params_json ?? "{}"),
      this.dataDir,
      aadForTargetQueryParams(name),
      {},
    );
    return {
      id: String(row.id),
      name,
      baseUrl: String(row.base_url),
      apiKeyRef: String(row.api_key_ref),
      apiKeyPreview: String(row.api_key_preview),
      protocols: JSON.parse(String(row.protocols_json)),
      authOverrides: JSON.parse(String(row.auth_overrides_json ?? "{}")),
      defaultModel: row.default_model ? String(row.default_model) : undefined,
      headers,
      queryParams,
      pricing: row.pricing_json
        ? (JSON.parse(String(row.pricing_json)) as PricingConfig)
        : undefined,
      notes: row.notes ? String(row.notes) : undefined,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }
}
