import { readFileSync, writeFileSync } from "node:fs";
import { extname } from "node:path";
import { defineTool, type AnyLocalTool } from "@renxqoo/toolkit";
import { z } from "zod";
import {
  LLMCheckError,
  METRIC_CATALOG,
  TestSetCreateInputSchema,
  TestSetImportFormatSchema,
  TestSetUpdateInputSchema,
} from "@llmcheck/spec";
import type { RelayAuditEngine } from "../engine.ts";
import type { CreateToolkitOptions } from "./shared.ts";

export function createTestSetTools(
  engine: RelayAuditEngine,
  options: CreateToolkitOptions = {},
): AnyLocalTool[] {
  const listTool = defineTool({
    name: "testset.list",
    group: "testset",
    description: "List saved custom TestSets and optional built-in templates",
    policy: { mode: "read" },
    input: z.object({
      tag: z.string().optional(),
      q: z.string().optional(),
      includeTemplates: z.boolean().default(true),
    }),
    run: (_ctx, input) => {
      const testSets = engine.listTestSetSummaries({
        tag: input.tag,
        q: input.q,
        includeTemplates: input.includeTemplates,
      });
      return { data: { testSets }, meta: { count: testSets.length } };
    },
  });

  const getTool = defineTool({
    name: "testset.get",
    group: "testset",
    description: "Inspect full definition of a custom TestSet or template",
    policy: { mode: "read" },
    input: z.object({
      idOrName: z.string().min(1),
    }),
    positionalArgs: ["idOrName"] as const,
    run: (_ctx, input) => {
      const testSet = engine.getTestSet(input.idOrName);
      if (!testSet) {
        throw new LLMCheckError(
          "NOT_FOUND",
          `TestSet "${input.idOrName}" not found`,
        );
      }
      return { data: { testSet } };
    },
  });

  const createTool = defineTool({
    name: "testset.create",
    group: "testset",
    description: "Create and save a reusable custom TestSet",
    policy: { mode: "write", confirmation: "none" },
    input: TestSetCreateInputSchema,
    run: (_ctx, input) => {
      const testSet = engine.createTestSet(input);
      return { data: { testSet } };
    },
  });

  const updateTool = defineTool({
    name: "testset.update",
    group: "testset",
    description: "Update a saved custom TestSet (increments version)",
    policy: { mode: "write", confirmation: "none" },
    input: TestSetUpdateInputSchema.extend({
      idOrName: z.string().min(1),
    }),
    positionalArgs: ["idOrName"] as const,
    run: (_ctx, input) => {
      const { idOrName, ...patch } = input;
      const testSet = engine.updateTestSet(idOrName, patch);
      return { data: { testSet } };
    },
  });

  const deleteTool = defineTool({
    name: "testset.delete",
    group: "testset",
    description: "Delete a saved custom TestSet",
    policy: { mode: "write", confirmation: "none" },
    input: z.object({
      idOrName: z.string().min(1),
    }),
    positionalArgs: ["idOrName"] as const,
    run: (_ctx, input) => {
      const deleted = engine.deleteTestSet(input.idOrName);
      return { data: { deleted, idOrName: input.idOrName } };
    },
  });

  const cloneTool = defineTool({
    name: "testset.clone",
    group: "testset",
    description: "Clone an existing TestSet or built-in template",
    policy: { mode: "write", confirmation: "none" },
    input: z.object({
      source: z.string().min(1),
      name: z.string().optional(),
      title: z.string().optional(),
    }),
    positionalArgs: ["source"] as const,
    run: (_ctx, input) => {
      const testSet = engine.cloneTestSet(input.source, {
        name: input.name,
        title: input.title,
      });
      return { data: { testSet } };
    },
  });

  const importTool = defineTool({
    name: "testset.import",
    group: "testset",
    description:
      "Import a YAML/JSON TestSet or bulk JSONL/CSV cases from a file or inline content",
    policy: { mode: "write", confirmation: "none" },
    input: z.object({
      file: z.string().optional().describe("Local file path to import"),
      content: z
        .string()
        .optional()
        .describe("Inline YAML/JSON/JSONL/CSV content"),
      format: TestSetImportFormatSchema.optional(),
      targetTestSet: z.string().optional(),
      name: z.string().optional(),
      title: z.string().optional(),
      overwrite: z.boolean().default(false),
    }),
    positionalArgs: ["file"] as const,
    run: (_ctx, input) => {
      let content = input.content;
      let format = input.format;
      if (!content && input.file) {
        if (!options.allowLocalFiles) {
          throw new LLMCheckError(
            "VALIDATION_ERROR",
            "Local file path import is disabled on remote MCP; provide inline content instead",
          );
        }
        content = readFileSync(input.file, "utf8");
        if (!format) {
          const ext = extname(input.file).toLowerCase();
          format =
            ext === ".json"
              ? "json"
              : ext === ".jsonl" || ext === ".ndjson"
                ? "jsonl"
                : ext === ".csv"
                  ? "csv"
                  : "yaml";
        }
      }
      if (!content) {
        throw new LLMCheckError(
          "VALIDATION_ERROR",
          "Provide either --file or --content to import",
        );
      }
      const res = engine.importTestSet({
        format: format ?? "yaml",
        content,
        targetTestSet: input.targetTestSet,
        name: input.name,
        title: input.title,
        overwrite: input.overwrite,
      });
      return {
        data: {
          testSet: res.record,
          importedCasesCount: res.importedCasesCount,
          created: res.created,
        },
      };
    },
  });

  const exportTool = defineTool({
    name: "testset.export",
    group: "testset",
    description: "Export a saved TestSet or template to YAML or JSON",
    policy: { mode: "read" },
    input: z.object({
      idOrName: z.string().min(1),
      format: z.enum(["yaml", "json"]).default("yaml"),
      out: z.string().optional().describe("Optional output file path"),
    }),
    positionalArgs: ["idOrName"] as const,
    run: (_ctx, input) => {
      if (input.out && !options.allowLocalFiles) {
        throw new LLMCheckError(
          "VALIDATION_ERROR",
          "Writing export files (--out) is disabled on remote MCP; read exported content directly from the tool output",
        );
      }
      const exported = engine.exportTestSet(input.idOrName, input.format);
      if (input.out) {
        writeFileSync(input.out, exported.content, "utf8");
      }
      return {
        data: {
          filename: exported.filename,
          out: input.out,
          content: exported.content,
        },
      };
    },
  });

  const metricsTool = defineTool({
    name: "testset.metrics",
    group: "testset",
    description:
      "List all standard observable metrics available for declarative evaluation rules",
    policy: { mode: "read" },
    run: () => ({
      data: { metrics: METRIC_CATALOG },
      meta: { count: METRIC_CATALOG.length },
    }),
  });

  return [
    listTool,
    getTool,
    createTool,
    updateTool,
    deleteTool,
    cloneTool,
    importTool,
    exportTool,
    metricsTool,
  ] as AnyLocalTool[];
}
