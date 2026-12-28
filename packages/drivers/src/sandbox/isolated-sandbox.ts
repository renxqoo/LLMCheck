import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { LongTaskTemplate, SandboxFileDiff } from "@llmcheck/spec";
import {
  seedSandboxTemplate,
  verifyDeterministicChain,
  verifyLongOutput,
  verifyParallelTools,
  verifyRepoBugfix,
  verifySandboxTemplate,
  verifyThinkingDebug,
  type SandboxFileAccess,
  type TemplateVerificationResult,
  type VerifyTemplateOptions,
} from "./templates.ts";

export class IsolatedSandbox {
  readonly dir: string;
  private readonly rootReal: string;
  private readonly initialFiles = new Map<string, string>();
  private disposed = false;

  private constructor(dir: string) {
    this.dir = dir;
    this.rootReal = realpathSync(dir);
  }

  static async create(
    runId: string,
    template: LongTaskTemplate,
    sandboxesRootDir?: string,
  ): Promise<IsolatedSandbox> {
    const safeRun = runId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24);
    const parentRoot =
      sandboxesRootDir ??
      join(
        tmpdir(),
        `llmcheck-sandboxes-${typeof process.getuid === "function" ? process.getuid() : "local"}`,
      );
    await mkdir(parentRoot, { recursive: true, mode: 0o700 });
    try {
      await chmod(parentRoot, 0o700);
    } catch {
      // ignore on filesystems that don't support chmod
    }
    const dir = join(
      parentRoot,
      `llmcheck-sandbox-${safeRun}-${randomUUID().slice(0, 8)}`,
    );
    await mkdir(dir, { recursive: true, mode: 0o700 });
    try {
      await chmod(dir, 0o700);
    } catch {
      // ignore
    }
    const sandbox = new IsolatedSandbox(dir);
    await sandbox.seedTemplate(template);
    await sandbox.snapshotInitial();
    return sandbox;
  }

  private asFileAccess(): SandboxFileAccess {
    return {
      dir: this.dir,
      rootReal: this.rootReal,
      read: (relPath) => this.read(relPath),
      write: (relPath, content) => this.write(relPath, content),
    };
  }

  private assertInside(relPath: string): string {
    if (!relPath || relPath.includes("\0")) {
      throw new Error(`Sandbox path invalid: ${relPath}`);
    }
    const resolved = resolve(this.rootReal, relPath);
    const rel = relative(this.rootReal, resolved);
    if (
      rel === "" ||
      rel === ".." ||
      rel.startsWith("../") ||
      rel.startsWith("..\\") ||
      isAbsolute(rel)
    ) {
      throw new Error(`Sandbox path traversal blocked: ${relPath}`);
    }
    // Walk every segment with lstatSync so BOTH existing and dangling symlinks
    // at any depth (intermediate directory or leaf target) are blocked.
    const segments = rel.split(/[\\/]+/).filter(Boolean);
    let current = this.rootReal;
    for (const seg of segments) {
      current = join(current, seg);
      try {
        const lst = lstatSync(current);
        if (lst.isSymbolicLink()) {
          throw new Error(`Sandbox symlink traversal blocked: ${relPath}`);
        }
      } catch (err) {
        if (
          err instanceof Error &&
          err.message.startsWith("Sandbox symlink traversal blocked")
        ) {
          throw err;
        }
        // Remaining segments do not exist yet, so they cannot be symlinks.
        break;
      }
    }
    return resolved;
  }

  async write(relPath: string, content: string): Promise<void> {
    const target = this.assertInside(relPath);
    const parent = dirname(target);
    await mkdir(parent, { recursive: true });
    await writeFile(target, content, "utf8");
  }

  /**
   * Writes a harness-managed configuration file (e.g. `.codebuddy/models.json`)
   * and records it in `initialFiles` so it does not pollute model `fileDiffs`.
   */
  async writeHarnessFile(relPath: string, content: string): Promise<void> {
    await this.write(relPath, content);
    const normalizedRel = relative(this.rootReal, this.assertInside(relPath));
    this.initialFiles.set(normalizedRel, content);
  }

  async read(relPath: string): Promise<string> {
    const target = this.assertInside(relPath);
    return readFile(target, "utf8");
  }

  async list(): Promise<string[]> {
    const entries = await readdir(this.rootReal, { recursive: true });
    return entries
      .map((e) => String(e))
      .filter((rel) => {
        try {
          const lst = lstatSync(join(this.rootReal, rel));
          return !lst.isSymbolicLink() && lst.isFile();
        } catch {
          return false;
        }
      })
      .sort();
  }

  private async snapshotInitial(): Promise<void> {
    this.initialFiles.clear();
    const files = await this.list();
    for (const rel of files) {
      try {
        this.initialFiles.set(rel, await this.read(rel));
      } catch {
        // skip unreadable
      }
    }
  }

  async captureDiffs(): Promise<SandboxFileDiff[]> {
    const currentFiles = new Map<string, string>();
    const files = await this.list();
    for (const rel of files) {
      try {
        currentFiles.set(rel, await this.read(rel));
      } catch {
        // skip unreadable
      }
    }

    const diffs: SandboxFileDiff[] = [];
    const allPaths = Array.from(
      new Set([...this.initialFiles.keys(), ...currentFiles.keys()]),
    ).sort();

    for (const path of allPaths) {
      const before = this.initialFiles.get(path);
      const after = currentFiles.get(path);
      if (before === undefined && after !== undefined) {
        diffs.push({
          path,
          status: "added",
          afterPreview: after.slice(0, 4000),
        });
      } else if (before !== undefined && after === undefined) {
        diffs.push({
          path,
          status: "deleted",
          beforePreview: before.slice(0, 4000),
        });
      } else if (
        before !== undefined &&
        after !== undefined &&
        before !== after
      ) {
        diffs.push({
          path,
          status: "modified",
          beforePreview: before.slice(0, 4000),
          afterPreview: after.slice(0, 4000),
        });
      }
    }
    return diffs;
  }

  async seedTemplate(template: LongTaskTemplate): Promise<void> {
    return seedSandboxTemplate(this.asFileAccess(), template);
  }

  async verifyRepoBugfix(
    signal?: AbortSignal,
    timeoutMs = 15_000,
  ): Promise<TemplateVerificationResult> {
    return verifyRepoBugfix(this.asFileAccess(), signal, timeoutMs);
  }

  async verifyParallelTools(): Promise<TemplateVerificationResult> {
    return verifyParallelTools(this.asFileAccess());
  }

  async verifyDeterministicChain(): Promise<TemplateVerificationResult> {
    return verifyDeterministicChain(this.asFileAccess());
  }

  verifyLongOutput(finalText: string): TemplateVerificationResult {
    return verifyLongOutput(finalText);
  }

  verifyThinkingDebug(
    hadThinkingTrace: boolean,
    finalText: string,
  ): TemplateVerificationResult {
    return verifyThinkingDebug(hadThinkingTrace, finalText);
  }

  async verifyTemplate(
    template: LongTaskTemplate,
    opts: VerifyTemplateOptions,
  ): Promise<TemplateVerificationResult> {
    return verifySandboxTemplate(this.asFileAccess(), template, opts);
  }

  async cleanup(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    try {
      await rm(this.rootReal, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }
}
