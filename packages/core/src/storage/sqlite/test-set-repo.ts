import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
  LLMCheckError,
  TestSetCreateInputSchema,
  TestSetDefinitionSchema,
  TestSetUpdateInputSchema,
  type TestSetCreateInput,
  type TestSetDefinition,
  type TestSetRecord,
  type TestSetUpdateInput,
} from "@llmcheck/spec";
import type { ListTestSetsFilter, TestSetRepository } from "../interfaces.ts";
import { runInTransaction } from "./db.ts";

export class SqliteTestSetRepository implements TestSetRepository {
  constructor(private readonly db: Database) {}

  createTestSet(rawInput: TestSetCreateInput): TestSetRecord {
    const input = TestSetCreateInputSchema.parse(rawInput);
    return runInTransaction(this.db, () => {
      const existing = this.db
        .query("SELECT id FROM test_sets WHERE name = ?")
        .get(input.name);
      if (existing) {
        throw new LLMCheckError(
          "TARGET_CONFLICT",
          `TestSet "${input.name}" already exists`,
        );
      }

      const id = `ts_${randomUUID().slice(0, 10)}`;
      const now = new Date().toISOString();
      this.db
        .query(
          `INSERT INTO test_sets (id, name, title, description, tags_json, version, definition_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`,
        )
        .run(
          id,
          input.name,
          input.title,
          input.description ?? "",
          JSON.stringify(input.tags ?? []),
          JSON.stringify(input.definition),
          now,
          now,
        );
      return this.getTestSetById(id)!;
    });
  }

  updateTestSet(idOrName: string, rawPatch: TestSetUpdateInput): TestSetRecord {
    const patch = TestSetUpdateInputSchema.parse(rawPatch);
    return runInTransaction(this.db, () => {
      const current = this.getTestSet(idOrName);
      if (!current) {
        throw new LLMCheckError("NOT_FOUND", `TestSet "${idOrName}" not found`);
      }

      const nextName = patch.name ?? current.name;
      if (nextName !== current.name) {
        const conflict = this.db
          .query("SELECT id FROM test_sets WHERE name = ? AND id != ?")
          .get(nextName, current.id);
        if (conflict) {
          throw new LLMCheckError(
            "TARGET_CONFLICT",
            `TestSet "${nextName}" already exists`,
          );
        }
      }

      const nextTitle = patch.title ?? current.title;
      const nextDescription =
        patch.description !== undefined
          ? patch.description
          : current.description;
      const nextTags = patch.tags !== undefined ? patch.tags : current.tags;
      const nextDefinition =
        patch.definition !== undefined ? patch.definition : current.definition;
      const nextVersion = current.version + 1;
      const now = new Date().toISOString();

      this.db
        .query(
          `UPDATE test_sets
           SET name = ?, title = ?, description = ?, tags_json = ?, version = ?, definition_json = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          nextName,
          nextTitle,
          nextDescription,
          JSON.stringify(nextTags),
          nextVersion,
          JSON.stringify(nextDefinition),
          now,
          current.id,
        );
      return this.getTestSetById(current.id)!;
    });
  }

  getTestSetById(id: string): TestSetRecord | null {
    const row = this.db
      .query("SELECT * FROM test_sets WHERE id = ?")
      .get(id) as Record<string, unknown> | null;
    return row ? this.mapRow(row) : null;
  }

  getTestSetByName(name: string): TestSetRecord | null {
    const row = this.db
      .query("SELECT * FROM test_sets WHERE name = ?")
      .get(name) as Record<string, unknown> | null;
    return row ? this.mapRow(row) : null;
  }

  getTestSet(idOrName: string): TestSetRecord | null {
    return this.getTestSetById(idOrName) ?? this.getTestSetByName(idOrName);
  }

  listTestSets(filter: ListTestSetsFilter = {}): TestSetRecord[] {
    const rows = this.db
      .query("SELECT * FROM test_sets ORDER BY updated_at DESC")
      .all() as Array<Record<string, unknown>>;
    let items = rows.map((r) => this.mapRow(r));
    if (filter.tag) {
      const needle = filter.tag.toLowerCase();
      items = items.filter((item) =>
        item.tags.some((t) => t.toLowerCase() === needle),
      );
    }
    if (filter.q) {
      const q = filter.q.trim().toLowerCase();
      if (q) {
        items = items.filter(
          (item) =>
            item.name.toLowerCase().includes(q) ||
            item.title.toLowerCase().includes(q) ||
            item.description.toLowerCase().includes(q) ||
            item.tags.some((t) => t.toLowerCase().includes(q)),
        );
      }
    }
    return items;
  }

  deleteTestSet(idOrName: string): boolean {
    const res = this.db
      .query("DELETE FROM test_sets WHERE id = ? OR name = ?")
      .run(idOrName, idOrName);
    return res.changes > 0;
  }

  private mapRow(row: Record<string, unknown>): TestSetRecord {
    const rawDef = JSON.parse(String(row.definition_json)) as unknown;
    const parsedDef = TestSetDefinitionSchema.safeParse(rawDef);
    const definition: TestSetDefinition = parsedDef.success
      ? parsedDef.data
      : (rawDef as TestSetDefinition);
    return {
      id: String(row.id),
      name: String(row.name),
      title: String(row.title),
      description: String(row.description ?? ""),
      tags: JSON.parse(String(row.tags_json ?? "[]")) as string[],
      version: Number(row.version ?? 1),
      definition,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }
}
