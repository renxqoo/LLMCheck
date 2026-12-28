import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  ftruncateSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  LLMCheckError,
  type CaseTrajectoryArtifact,
  type RunEvent,
  type WireExchange,
} from "@llmcheck/spec";
import type { LogArtifactStore, WireLineLocation } from "../interfaces.ts";
import { ensurePrivateDir } from "./db.ts";

export interface FsLogStoreOptions {
  readonly wiresDir: string;
  readonly eventsDir: string;
  readonly artifactsDir: string;
  readonly eagerCreateDirs: boolean;
}

const RUN_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;

function readBytesAt(
  fd: number,
  byteOffset: number,
  byteLength: number,
): Buffer | null {
  if (
    !Number.isInteger(byteOffset) ||
    byteOffset < 0 ||
    !Number.isInteger(byteLength) ||
    byteLength <= 0
  ) {
    return null;
  }
  const buf = Buffer.allocUnsafe(byteLength);
  let totalRead = 0;
  while (totalRead < byteLength) {
    const n = readSync(
      fd,
      buf,
      totalRead,
      byteLength - totalRead,
      byteOffset + totalRead,
    );
    if (n <= 0) return null;
    totalRead += n;
  }
  return buf;
}

function parseWireBuffer(buf: Buffer): WireExchange | null {
  try {
    return JSON.parse(buf.toString("utf8")) as WireExchange;
  } catch {
    return null;
  }
}

export class FsLogStore implements LogArtifactStore {
  readonly wiresDir: string;
  readonly eventsDir: string;
  readonly artifactsDir: string;

  constructor(options: FsLogStoreOptions) {
    this.wiresDir = options.wiresDir;
    this.eventsDir = options.eventsDir;
    this.artifactsDir = options.artifactsDir;

    if (options.eagerCreateDirs) {
      ensurePrivateDir(this.wiresDir);
      ensurePrivateDir(this.eventsDir);
      ensurePrivateDir(this.artifactsDir);
    }
  }

  private safeSubPath(
    baseDir: string,
    runId: string,
    suffix: string,
    label: string,
  ): string {
    if (!RUN_ID_RE.test(runId)) {
      throw new LLMCheckError(
        "VALIDATION_ERROR",
        `Invalid runId format "${runId}"`,
      );
    }
    const root = resolve(baseDir);
    const target = resolve(root, `${runId}${suffix}`);
    const rel = relative(root, target);
    if (rel.startsWith("..") || isAbsolute(rel)) {
      throw new LLMCheckError(
        "VALIDATION_ERROR",
        `${label} path traversal blocked`,
      );
    }
    return target;
  }

  assertValidRunId(runId: string, label = "Wire"): void {
    this.safeSubPath(this.wiresDir, runId, ".jsonl", label);
  }

  private safeWireJsonlPath(runId: string): string {
    return this.safeSubPath(this.wiresDir, runId, ".jsonl", "Wire");
  }

  private isPathInsideWiresDir(jsonlPath: string): boolean {
    const root = resolve(this.wiresDir);
    const target = resolve(jsonlPath);
    const rel = relative(root, target);
    return !rel.startsWith("..") && !isAbsolute(rel) && rel.length > 0;
  }

  private safeEventJsonlPath(runId: string): string {
    return this.safeSubPath(this.eventsDir, runId, ".jsonl", "Event");
  }

  private safeArtifactDir(runId: string): string {
    return this.safeSubPath(this.artifactsDir, runId, "", "Artifact");
  }

  private safeArtifactFilePath(runId: string, caseId: string): string {
    const dir = this.safeArtifactDir(runId);
    const safeCase = caseId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 140);
    if (!safeCase || safeCase === "." || safeCase === "..") {
      throw new LLMCheckError("VALIDATION_ERROR", `Invalid caseId "${caseId}"`);
    }
    const target = resolve(dir, `${safeCase}.json`);
    const rel = relative(dir, target);
    if (
      rel === ".." ||
      rel.startsWith("../") ||
      rel.startsWith("..\\") ||
      isAbsolute(rel)
    ) {
      throw new LLMCheckError(
        "VALIDATION_ERROR",
        "Artifact file traversal blocked",
      );
    }
    return target;
  }

  appendWireLine(runId: string, exchange: WireExchange): WireLineLocation {
    const jsonlPath = this.safeWireJsonlPath(runId);
    ensurePrivateDir(this.wiresDir);
    const payload = Buffer.from(`${JSON.stringify(exchange)}\n`, "utf8");
    const fd = openSync(jsonlPath, "a", 0o600);
    try {
      const byteOffset = fstatSync(fd).size;
      let written = 0;
      try {
        while (written < payload.length) {
          const n = writeSync(fd, payload, written, payload.length - written);
          if (n <= 0) {
            throw new LLMCheckError(
              "INTERNAL_ERROR",
              "Short write while appending wire exchange",
            );
          }
          written += n;
        }
      } catch (err) {
        try {
          ftruncateSync(fd, byteOffset);
        } catch {
          // best-effort rollback of partial line
        }
        throw err;
      }
      return {
        jsonlPath,
        byteOffset,
        byteLength: payload.length,
      };
    } finally {
      closeSync(fd);
    }
  }

  readWireLineAt(
    jsonlPath: string,
    byteOffset: number,
    byteLength: number,
  ): WireExchange | null {
    if (!this.isPathInsideWiresDir(jsonlPath) || !existsSync(jsonlPath)) {
      return null;
    }
    let fd: number | null = null;
    try {
      fd = openSync(jsonlPath, "r");
      const buf = readBytesAt(fd, byteOffset, byteLength);
      if (!buf) return null;
      return parseWireBuffer(buf);
    } catch {
      return null;
    } finally {
      if (fd !== null) closeSync(fd);
    }
  }

  readWireLinesAt(
    locations: readonly WireLineLocation[],
  ): Array<WireExchange | null> {
    if (locations.length === 0) return [];
    const results: Array<WireExchange | null> = new Array(
      locations.length,
    ).fill(null);
    const byPath = new Map<
      string,
      Array<{ index: number; byteOffset: number; byteLength: number }>
    >();
    for (let i = 0; i < locations.length; i++) {
      const loc = locations[i]!;
      if (!this.isPathInsideWiresDir(loc.jsonlPath)) continue;
      let list = byPath.get(loc.jsonlPath);
      if (!list) {
        list = [];
        byPath.set(loc.jsonlPath, list);
      }
      list.push({
        index: i,
        byteOffset: loc.byteOffset,
        byteLength: loc.byteLength,
      });
    }

    for (const [jsonlPath, entries] of byPath.entries()) {
      if (!existsSync(jsonlPath)) continue;
      let fd: number | null = null;
      try {
        fd = openSync(jsonlPath, "r");
        for (const entry of entries) {
          const buf = readBytesAt(fd, entry.byteOffset, entry.byteLength);
          results[entry.index] = buf ? parseWireBuffer(buf) : null;
        }
      } catch {
        // leave entries as null so caller can gracefully fallback
      } finally {
        if (fd !== null) closeSync(fd);
      }
    }
    return results;
  }

  scanWireExchanges(runId: string, caseId?: string): WireExchange[] {
    const jsonlPath = this.safeWireJsonlPath(runId);
    if (!existsSync(jsonlPath)) return [];
    const lines = readFileSync(jsonlPath, "utf8")
      .split("\n")
      .filter((l) => l.trim().length > 0);
    const out: WireExchange[] = [];
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as WireExchange;
        if (!caseId || parsed.caseId === caseId) {
          out.push(parsed);
        }
      } catch {
        // skip corrupted line
      }
    }
    return out;
  }

  appendRunEvent(event: RunEvent): void {
    const jsonlPath = this.safeEventJsonlPath(event.runId);
    ensurePrivateDir(this.eventsDir);
    appendFileSync(jsonlPath, `${JSON.stringify(event)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
  }

  getRunEvents(runId: string, afterSeq = 0): RunEvent[] {
    const jsonlPath = this.safeEventJsonlPath(runId);
    if (!existsSync(jsonlPath)) return [];
    const lines = readFileSync(jsonlPath, "utf8")
      .split("\n")
      .filter((l) => l.trim().length > 0);
    const events: RunEvent[] = [];
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as RunEvent;
        if (parsed.seq > afterSeq) events.push(parsed);
      } catch {
        // skip corrupted line
      }
    }
    return events;
  }

  saveImage(runId: string, bytes: Uint8Array): string {
    const dir = this.safeArtifactDir(runId);
    ensurePrivateDir(dir);
    const name = `image_${randomUUID()}.png`;
    writeFileSync(join(dir, name), bytes, { flag: "wx", mode: 0o600 });
    return name;
  }

  saveCaseArtifact(artifact: CaseTrajectoryArtifact): void {
    const dir = this.safeArtifactDir(artifact.runId);
    ensurePrivateDir(dir);
    const filePath = this.safeArtifactFilePath(artifact.runId, artifact.caseId);
    writeFileSync(filePath, JSON.stringify(artifact, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
  }

  getCaseArtifact(
    runId: string,
    caseId: string,
  ): CaseTrajectoryArtifact | null {
    const filePath = this.safeArtifactFilePath(runId, caseId);
    if (!existsSync(filePath)) return null;
    try {
      return JSON.parse(
        readFileSync(filePath, "utf8"),
      ) as CaseTrajectoryArtifact;
    } catch {
      return null;
    }
  }

  listCaseArtifacts(runId: string): CaseTrajectoryArtifact[] {
    const dir = this.safeArtifactDir(runId);
    if (!existsSync(dir)) return [];
    const out: CaseTrajectoryArtifact[] = [];
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".json")) continue;
      try {
        out.push(
          JSON.parse(
            readFileSync(join(dir, file), "utf8"),
          ) as CaseTrajectoryArtifact,
        );
      } catch {
        // skip corrupted artifact
      }
    }
    return out;
  }
}
