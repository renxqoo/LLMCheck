import { defineTool, type AnyLocalTool } from "@renxqoo/toolkit";
import { z } from "zod";
import {
  HttpUrlSchema,
  SuiteIdSchema,
  TokenizerSyncInputSchema,
} from "@llmcheck/spec";
import type { RelayAuditEngine } from "../engine.ts";
import { splitCsv } from "./shared.ts";

export function createSystemTools(engine: RelayAuditEngine): AnyLocalTool[] {
  const doctorTool = defineTool({
    name: "doctor",
    group: "system",
    description:
      "Inspect LLMCheck runtime, SQLite store, and available Core/Agent SDK drivers",
    policy: { mode: "read" },
    run: async () => {
      const runtime = engine.getRuntimeInfo();
      const drivers = await engine.listDrivers();
      return {
        data: {
          bunVersion: runtime.bunVersion,
          dbPath: runtime.dbPath,
          dataDir: runtime.dataDir,
          targetCount: runtime.targetCount,
          fingerprintProfileCount: runtime.fingerprintProfileCount,
          drivers,
        },
      };
    },
  });

  const catalogTool = defineTool({
    name: "catalog",
    group: "standards",
    description:
      "Inspect LLMCheck public test specifications (LC-* rules) and standard rubric profiles",
    policy: { mode: "read" },
    input: z.object({
      suite: SuiteIdSchema.optional().describe("Optional filter by suite ID"),
    }),
    run: (_ctx, input) => {
      const all = engine.getTestCatalog();
      const catalog = input.suite
        ? all.filter((e) => e.suiteId === input.suite)
        : all;
      const rubrics = engine.listRubrics();
      return {
        data: { catalog, rubrics },
        meta: { ruleCount: catalog.length, rubricCount: rubrics.length },
      };
    },
  });

  const tokenizersListTool = defineTool({
    name: "tokenizers.list",
    group: "system",
    description:
      "List exact local BPE/SentencePiece tokenizers, installed HF tokenizer.json files, and pricing catalog version",
    policy: { mode: "read" },
    run: () => ({
      data: engine.listTokenizers(),
    }),
  });

  const tokenizersSyncTool = defineTool({
    name: "tokenizers.sync",
    group: "system",
    description:
      "Download open-weight HuggingFace tokenizer.json files (DeepSeek, Qwen, Llama3, Mistral, Gemma, GLM, Kimi) into local cache",
    policy: { mode: "write", confirmation: "none" },
    input: z.object({
      models: z
        .string()
        .optional()
        .describe("Comma-separated slugs (e.g. deepseek,qwen,llama3,gemma)"),
      mirrorBaseUrl: HttpUrlSchema.optional(),
    }),
    run: async (ctx, input) => {
      const parsed = TokenizerSyncInputSchema.parse({
        slugs: splitCsv<string>(input.models),
        mirrorBaseUrl: input.mirrorBaseUrl,
      });
      return {
        data: await engine.syncTokenizers({
          slugs: parsed.slugs,
          mirrorBaseUrl: parsed.mirrorBaseUrl,
          signal: ctx.signal,
        }),
      };
    },
  });

  return [
    doctorTool,
    catalogTool,
    tokenizersListTool,
    tokenizersSyncTool,
  ] as AnyLocalTool[];
}
