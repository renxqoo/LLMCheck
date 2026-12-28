import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { migrateSqliteDatabase } from "./migrations.ts";

const ACTIVE_STORE_INSTANCES = new Set<string>();

export function registerStoreInstance(instanceId: string): void {
  ACTIVE_STORE_INSTANCES.add(instanceId);
}

export function unregisterStoreInstance(instanceId: string): void {
  ACTIVE_STORE_INSTANCES.delete(instanceId);
}

export function isStoreInstanceActive(instanceId: string): boolean {
  return ACTIVE_STORE_INSTANCES.has(instanceId);
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

export function ensurePrivateDir(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dirPath, 0o700);
  } catch {
    // ignore on filesystems without POSIX chmod
  }
}

export function runInTransaction<T>(db: Database, fn: () => T): T {
  const tx = db.transaction(fn);
  return tx.immediate();
}

export function openSqliteDatabase(params: {
  readonly dbPath: string;
  readonly dataDir: string;
}): {
  readonly db: Database;
  readonly instanceId: string;
} {
  const instanceId = randomUUID();
  const isMemory = params.dbPath === ":memory:";

  if (!isMemory) {
    ensurePrivateDir(params.dataDir);
    ensurePrivateDir(dirname(params.dbPath));
  }

  const db = new Database(params.dbPath, { create: true });
  try {
    if (!isMemory) {
      try {
        chmodSync(params.dbPath, 0o600);
      } catch {
        // ignore on filesystems without POSIX chmod
      }
    }

    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec("PRAGMA busy_timeout = 5000;");
    migrateSqliteDatabase(db);
    registerStoreInstance(instanceId);
  } catch (err) {
    try {
      db.close();
    } catch {
      // ignore close error while propagating startup failure
    }
    throw err;
  }

  return { db, instanceId };
}
