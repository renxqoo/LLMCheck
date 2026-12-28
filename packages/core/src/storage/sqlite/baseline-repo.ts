import type { Database } from "bun:sqlite";
import type { BaselineRecord } from "@llmcheck/spec";
import type { BaselineRepository } from "../interfaces.ts";

function mapBaselineRow(row: Record<string, unknown>): BaselineRecord {
  return {
    name: String(row.name),
    runId: String(row.run_id),
    targetName: String(row.target_name),
    overallScore: Number(row.overall_score),
    notes: row.notes ? String(row.notes) : undefined,
    createdAt: String(row.created_at),
  };
}

export class SqliteBaselineRepository implements BaselineRepository {
  constructor(private readonly db: Database) {}

  setBaseline(record: BaselineRecord): BaselineRecord {
    this.db
      .query(
        `INSERT OR REPLACE INTO baselines (name, run_id, target_name, overall_score, notes, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.name,
        record.runId,
        record.targetName,
        record.overallScore,
        record.notes ?? null,
        record.createdAt,
      );
    return this.getBaseline(record.name)!;
  }

  getBaseline(name: string): BaselineRecord | null {
    const row = this.db
      .query("SELECT * FROM baselines WHERE name = ?")
      .get(name) as Record<string, unknown> | null;
    return row ? mapBaselineRow(row) : null;
  }

  listBaselines(): BaselineRecord[] {
    const rows = this.db
      .query("SELECT * FROM baselines ORDER BY created_at DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => mapBaselineRow(row));
  }

  deleteBaseline(name: string): boolean {
    const res = this.db.query("DELETE FROM baselines WHERE name = ?").run(name);
    return res.changes > 0;
  }
}
