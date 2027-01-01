import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ProtocolId, SequenceChallengeProtocol } from "@llmcheck/spec";
import type {
  NormalizedRequest,
  NormalizedResponse,
} from "@llmcheck/protocols";
import {
  getBuiltinStarterBank,
  trainSequenceDetectorBank,
  type EnrolledModelDataset,
  type SequenceDetectorBank,
} from "./bank.ts";
import {
  loadCustomEnrollmentDatasets,
  resolveDetectorBankDir,
  sanitizeSlug,
  type CustomEnrollmentRecord,
} from "./bank-store.ts";
import { generateSequenceChallengeSet } from "./challenge-generator.ts";
import { minimumSequenceLength } from "./input.ts";
import { evaluateSequenceShape, parseSequenceNumbers } from "./features.ts";
import { generateArchetypeSequence } from "./starter-archetypes.ts";
import { sendWithReasoningRetry } from "../probe-utils.ts";

/**
 * Retrains the local compiled bank by combining custom enrolled models with any
 * base datasets (starter or exported datasets) so new models are immediately scorable.
 */
export function retrainDetectorBank(params: {
  dataDir?: string;
  extraDatasets?: readonly EnrolledModelDataset[];
}): SequenceDetectorBank {
  const bankDir = resolveDetectorBankDir(params.dataDir);
  mkdirSync(bankDir, { recursive: true, mode: 0o700 });

  const customDatasets = loadCustomEnrollmentDatasets(bankDir);
  const byId = new Map<string, EnrolledModelDataset>();
  for (const ds of params.extraDatasets ?? []) {
    byId.set(ds.modelId.toLowerCase(), ds);
  }
  for (const ds of customDatasets) {
    byId.set(ds.modelId.toLowerCase(), ds);
  }

  const combined = Array.from(byId.values());
  if (combined.length < 2) {
    // Match starter archetype sequence length to enrolled dataset sequence lengths (e.g. 256/512 vs 128)
    const targetLen =
      combined.length > 0 && combined[0]!.sequences.length > 0
        ? Math.max(
            64,
            Math.round(
              combined.reduce(
                (acc, ds) =>
                  acc +
                  ds.sequences.reduce((s, seq) => s + seq.length, 0) /
                    Math.max(1, ds.sequences.length),
                0,
              ) / combined.length,
            ),
          )
        : 128;
    const starter = getBuiltinStarterBank();
    for (let i = 0; i < starter.models.length; i++) {
      const m = starter.models[i]!;
      if (byId.has(m.modelId.toLowerCase())) continue;
      combined.push({
        modelId: m.modelId,
        displayName: m.displayName,
        family: m.family,
        familyName: m.familyName,
        source: "builtin-starter",
        sequences: Array.from({ length: 10 }, (_, r) =>
          generateArchetypeSequence(
            m.modelId,
            targetLen,
            0x71000000 + i * 97 + r * 19,
          ),
        ),
      });
    }
  }

  const trained = trainSequenceDetectorBank(combined, {
    bankSource: "custom-enrolled",
    version: `custom-${new Date().toISOString().slice(0, 10)}`,
  });
  writeFileSync(
    join(bankDir, "compiled-custom-bank.json"),
    JSON.stringify(trained),
    "utf8",
  );
  return trained;
}

/**
 * Enrolls a new or custom model into the local Detector v3 bank by collecting N independent
 * integer-sequence samples, filtering non-LLM outputs via sequenceShape, persisting JSONL,
 * and automatically retraining the local compiled bank.
 */
export async function enrollModelIntoDetectorBank(params: {
  dataDir?: string;
  protocol: ProtocolId;
  modelId: string;
  displayName?: string;
  family: string;
  familyName?: string;
  samples: number;
  sequenceProtocol?: SequenceChallengeProtocol;
  send: (req: NormalizedRequest) => Promise<NormalizedResponse>;
  signal?: AbortSignal;
}): Promise<{
  enrolledSamples: number;
  rejectedSamples: number;
  bank: SequenceDetectorBank;
  jsonlPath: string;
}> {
  const bankDir = resolveDetectorBankDir(params.dataDir);
  const customDir = join(bankDir, "custom");
  mkdirSync(customDir, { recursive: true, mode: 0o700 });

  const seqProto = params.sequenceProtocol ?? "adaptive128-v2";
  const records: CustomEnrollmentRecord[] = [];
  let rejected = 0;

  for (let i = 0; i < params.samples; i++) {
    if (params.signal?.aborted) break;
    const challenge = await generateSequenceChallengeSet({
      protocol: seqProto,
    });
    const q = challenge.questions[i % challenge.questions.length]!;
    const { response: resp } = await sendWithReasoningRetry(
      params.send,
      {
        protocol: params.protocol,
        model: params.modelId,
        messages: [{ role: "user", content: q.prompt }],
        maxTokens: 2048,
        stream: true,
      },
      8192,
      params.signal,
    );
    if (!resp.ok) {
      rejected += 1;
      continue;
    }
    const parsed = parseSequenceNumbers(resp.text);
    const minNeeded = minimumSequenceLength(q.expectedCount);
    if (parsed.numbers.length < minNeeded) {
      rejected += 1;
      continue;
    }
    const trimmed = parsed.numbers.slice(0, q.expectedCount);
    const shape = evaluateSequenceShape([trimmed], false);
    if (!shape.modelLike) {
      rejected += 1;
      continue;
    }
    records.push({
      modelId: params.modelId,
      displayName: params.displayName ?? params.modelId,
      family: params.family,
      familyName: params.familyName ?? params.family,
      protocol: seqProto,
      challengeHash: challenge.challengeHash,
      numbers: trimmed,
      enrolledAt: new Date().toISOString(),
    });
  }

  if (records.length < 2) {
    throw new Error(
      `Enrollment for "${params.modelId}" collected only ${records.length} valid LLM-shaped sequence(s) (${rejected} rejected); at least 2 valid samples are required.`,
    );
  }

  const jsonlPath = join(customDir, `${sanitizeSlug(params.modelId)}.jsonl`);
  const existing = existsSync(jsonlPath)
    ? `${readFileSync(jsonlPath, "utf8").trim()}\n`
    : "";
  const appended = `${existing}${records.map((r) => JSON.stringify(r)).join("\n")}\n`;
  writeFileSync(jsonlPath, appended, "utf8");

  const bank = retrainDetectorBank({ dataDir: params.dataDir });
  return {
    enrolledSamples: records.length,
    rejectedSamples: rejected,
    bank,
    jsonlPath,
  };
}
