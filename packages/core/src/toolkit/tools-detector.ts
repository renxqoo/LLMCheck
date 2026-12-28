import { defineTool, type AnyLocalTool } from "@renxqoo/toolkit";
import {
  DetectorCheckInputSchema,
  DetectorEnrollInputSchema,
  DetectorSyncInputSchema,
  LocalShellCommandInputSchema,
  SequenceAnalyzeInputSchema,
  SequenceChallengeProtocolSchema,
  SequenceChallengeRequestSchema,
} from "@llmcheck/spec";
import type { RelayAuditEngine } from "../engine.ts";
import type { CreateToolkitOptions } from "./shared.ts";

const detectorCheckToolInputSchema = DetectorCheckInputSchema.omit({
  targetName: true,
  claimedModel: true,
}).extend({
  target: DetectorCheckInputSchema.shape.targetName,
  model: DetectorCheckInputSchema.shape.claimedModel,
  sequenceProtocol: SequenceChallengeProtocolSchema.default("adaptive128-v2"),
});

export function createDetectorTools(
  engine: RelayAuditEngine,
  options: CreateToolkitOptions,
): AnyLocalTool[] {
  const detectorStatusTool = defineTool({
    name: "detector.status",
    group: "detector",
    description:
      "Inspect the active Detector v3 integer-sequence fingerprint bank, model coverage, and MIT attribution",
    policy: { mode: "read" },
    run: () => ({
      data: engine.getDetectorBankStatus(),
    }),
  });

  const detectorChallengeTool = defineTool({
    name: "detector.challenge",
    group: "detector",
    description:
      "Generate dynamic 2+1 integer-sequence challenges (adaptive128-v2 or 8-language multilingual-random-v1) for keyless detection",
    policy: { mode: "read" },
    input: SequenceChallengeRequestSchema,
    run: async (_ctx, input) => ({
      data: await engine.createSequenceChallenge(input),
    }),
  });

  const detectorAnalyzeTool = defineTool({
    name: "detector.analyze",
    group: "detector",
    description:
      "Score 1-3 pasted sequence responses (plain text, raw JSON, or SSE stream) offline against Detector v3 dual banks",
    policy: { mode: "read" },
    input: SequenceAnalyzeInputSchema,
    run: (_ctx, input) => ({
      data: engine.analyzeSequenceDetector(input),
    }),
  });

  const detectorShellCmdTool = defineTool({
    name: "detector.shell-command",
    group: "detector",
    description:
      "Generate an interactive hidden-key Bash or PowerShell command so secrets never leave the local terminal",
    policy: { mode: "read" },
    input: LocalShellCommandInputSchema,
    run: (_ctx, input) => ({
      data: engine.generateLocalShellCommand(input),
    }),
  });

  const detectorCheckTool = defineTool({
    name: "detector.check",
    group: "detector",
    description:
      "Run fast 2-3 call ModelDial-style Detector v3 identification via API with optional companion 2-task quick ability check",
    policy: {
      mode: "write",
      confirmation: "none",
      sensitiveFields: ["/apiKey"],
    },
    input: detectorCheckToolInputSchema,
    run: async (ctx, input) => {
      const normalized = DetectorCheckInputSchema.parse({
        targetName: input.target,
        baseUrl: input.baseUrl,
        apiKey: input.apiKey,
        protocol: input.protocol,
        claimedModel: input.model,
        sequenceProtocol: input.sequenceProtocol,
        mode: input.mode,
        includeAbilityQuickCheck: input.includeAbilityQuickCheck,
        seed: input.seed,
      });
      return {
        data: await engine.runDetectorCheck(normalized, {
          allowEnvRefs: options.allowEnvRefs,
          signal: ctx.signal,
        }),
      };
    },
  });

  const detectorEnrollTool = defineTool({
    name: "detector.enroll",
    group: "detector",
    description:
      "Collect N independent integer-sequence samples from a trusted/official endpoint and retrain the local Detector v3 bank",
    policy: {
      mode: "write",
      confirmation: "none",
      sensitiveFields: ["/apiKey"],
    },
    input: DetectorEnrollInputSchema,
    run: async (ctx, input) => ({
      data: await engine.enrollDetectorModel(input, {
        allowEnvRefs: options.allowEnvRefs,
        signal: ctx.signal,
      }),
    }),
  });

  const detectorSyncTool = defineTool({
    name: "detector.sync",
    group: "detector",
    description:
      "Download and SHA-256 verify the latest real 90+ model MIT lmfpd-data@latest Detector v3 reference bank (zero-config default, or pass a custom manifestUrl)",
    policy: { mode: "write", confirmation: "none" },
    input: DetectorSyncInputSchema,
    run: async (ctx, input) => ({
      data: await engine.syncDetectorBank(input, { signal: ctx.signal }),
    }),
  });

  return [
    detectorStatusTool,
    detectorChallengeTool,
    detectorAnalyzeTool,
    detectorShellCmdTool,
    detectorCheckTool,
    detectorEnrollTool,
    detectorSyncTool,
  ] as AnyLocalTool[];
}
