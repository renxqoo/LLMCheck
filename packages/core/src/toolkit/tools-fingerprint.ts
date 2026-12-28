import { defineTool, type AnyLocalTool } from "@renxqoo/toolkit";
import { z } from "zod";
import {
  BlindTestSubmitSchema,
  HttpUrlSchema,
  ProfileBundleSchema,
  ProtocolIdSchema,
} from "@llmcheck/spec";
import type { RelayAuditEngine } from "../engine.ts";
import { streamRunToCompletion } from "../services/run-executor-helpers.ts";
import { type CreateToolkitOptions, splitCsv } from "./shared.ts";

export function createFingerprintTools(
  engine: RelayAuditEngine,
  options: CreateToolkitOptions,
): AnyLocalTool[] {
  const fingerprintCheckTool = defineTool({
    name: "fingerprint.check",
    group: "fingerprint",
    description:
      "Run five-layer model authenticity & anti-substitution forensics against a relay",
    policy: {
      mode: "write",
      confirmation: "none",
      sensitiveFields: ["/apiKey"],
    },
    input: z.object({
      target: z.string().optional(),
      baseUrl: HttpUrlSchema.optional(),
      apiKey: z.string().optional(),
      model: z.string().min(1),
      protocol: ProtocolIdSchema.default("anthropic-messages"),
      depth: z.enum(["quick", "standard", "forensic"]).default("standard"),
      samplesPerCell: z.number().int().min(2).max(40).default(5),
      contextDepths: z
        .string()
        .optional()
        .describe("Comma-separated token depths e.g. 2000,8000,16000"),
      maxBudgetUsd: z.number().positive().default(0.5),
    }),
    run: async (ctx, input) => {
      const depths = splitCsv<string>(input.contextDepths)
        ?.map((d) => Number(d))
        .filter((n) => Number.isFinite(n) && n > 0);
      const { summary } = await streamRunToCompletion(
        engine,
        {
          targetName: input.target,
          baseUrl: input.baseUrl,
          apiKey: input.apiKey,
          models: [input.model],
          protocols: [input.protocol],
          crossProtocolMatrix: false,
          drivers: ["raw"],
          preset: "standard",
          rubric: "relay-production",
          traceMode: "compact",
          flakeRetries: 0,
          suites: ["fingerprint"],
          concurrency: 1,
          budget: {
            maxUsd: input.maxBudgetUsd,
            maxTokens: 300_000,
            timeoutMs: 180_000,
          },
          fingerprint: {
            depth: input.depth,
            samplesPerCell: input.samplesPerCell,
            contextDepths: depths ?? [2000, 8000, 16000],
            batchConsistencyRuns: 4,
          },
          qualityGate: { failOnTampered: true },
        },
        {
          allowEnvRefs: options.allowEnvRefs,
          signal: ctx.signal,
          onEvent: (ev) => options.onRunEvent?.(ev),
          onComplete: options.onRunComplete,
        },
      );
      const detail = engine.getRun(summary.id);
      return {
        data: {
          runId: summary.id,
          report: detail?.fingerprintReports[0] ?? null,
          scorecard: summary.scorecard,
        },
      };
    },
  });

  const fingerprintListTool = defineTool({
    name: "fingerprint.list",
    group: "fingerprint",
    description: "List built-in and user-calibrated model fingerprint profiles",
    policy: { mode: "read" },
    run: () => {
      const profiles = engine.listFingerprintProfiles();
      return {
        data: {
          profiles: profiles.map((p) => ({
            modelId: p.modelId,
            family: p.family,
            source: p.source,
            supportsCryptoSignature: p.supportsCryptoSignature,
            cellCount: Object.keys(p.singleTokenCells).length,
            updatedAt: p.updatedAt,
          })),
        },
        meta: { count: profiles.length },
      };
    },
  });

  const fingerprintCalibrateTool = defineTool({
    name: "fingerprint.calibrate",
    group: "fingerprint",
    description:
      "Sample a trusted/official endpoint to capture and save a new model fingerprint baseline",
    policy: {
      mode: "write",
      confirmation: "none",
      sensitiveFields: ["/apiKey"],
    },
    input: z.object({
      target: z.string().optional(),
      baseUrl: HttpUrlSchema.optional(),
      apiKey: z.string().optional(),
      protocol: ProtocolIdSchema,
      modelId: z.string().min(1),
      family: z.string().min(1),
      samplesPerCell: z.number().int().min(3).max(40).default(8),
    }),
    run: async (ctx, input) => {
      const profile = await engine.calibrateFingerprint(
        {
          targetName: input.target,
          baseUrl: input.baseUrl,
          apiKey: input.apiKey,
          protocol: input.protocol,
          modelId: input.modelId,
          family: input.family,
          samplesPerCell: input.samplesPerCell,
        },
        { allowEnvRefs: options.allowEnvRefs, signal: ctx.signal },
      );
      return { data: { profile } };
    },
  });

  const fingerprintExportTool = defineTool({
    name: "fingerprint.export",
    group: "fingerprint",
    description:
      "Export v2 model fingerprint profiles as a portable JSON bundle",
    policy: { mode: "read" },
    input: z.object({
      customOnly: z.boolean().default(false),
    }),
    run: (_ctx, input) => ({
      data: engine.exportFingerprintProfiles({ customOnly: input.customOnly }),
    }),
  });

  const fingerprintImportTool = defineTool({
    name: "fingerprint.import",
    group: "fingerprint",
    description:
      "Import a v2 model fingerprint profile JSON bundle into the local registry and SQLite store",
    policy: { mode: "write", confirmation: "none" },
    input: z.object({
      bundle: ProfileBundleSchema,
    }),
    run: (_ctx, input) => ({
      data: engine.importFingerprintProfiles(input.bundle),
    }),
  });

  const blindPacketTool = defineTool({
    name: "fingerprint.blind.packet",
    group: "fingerprint",
    description:
      "Generate a copy-pasteable keyless blind-test probe packet for identifying models in Web UIs without API keys",
    policy: { mode: "read" },
    input: z.object({
      sessionId: z.string().optional(),
    }),
    run: (_ctx, input) => ({
      data: engine.createBlindTestPacket(input.sessionId),
    }),
  });

  const blindAnalyzeTool = defineTool({
    name: "fingerprint.blind.analyze",
    group: "fingerprint",
    description:
      "Analyze pasted responses from a keyless blind-test packet offline and rank top candidate models",
    policy: { mode: "read" },
    input: BlindTestSubmitSchema,
    run: (_ctx, input) => ({
      data: engine.analyzeBlindTest(input),
    }),
  });

  return [
    fingerprintCheckTool,
    fingerprintListTool,
    fingerprintCalibrateTool,
    fingerprintExportTool,
    fingerprintImportTool,
    blindPacketTool,
    blindAnalyzeTool,
  ] as AnyLocalTool[];
}
