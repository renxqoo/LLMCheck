import type { AssertionResult, ProtocolId } from "@llmcheck/spec";
import { createSeededRng } from "@llmcheck/fingerprint";
import { parseJsonObject } from "@llmcheck/protocols";
import { sendRaw } from "../helpers/raw-client.ts";
import {
  deriveStatusFromAssertions,
  type SuiteCaseDefinition,
} from "../types.ts";

export function buildIfevalCase(
  protocol: ProtocolId,
  model: string,
): SuiteCaseDefinition {
  return {
    suiteId: "capability",
    caseId: `capability.${protocol}.ifeval`,
    title: `[${protocol}] Verifiable instruction-following (IFEval hard constraint matrix)`,
    protocol,
    driver: "raw",
    model,
    estimatedTokens: 1000,
    run: async (ctx) => {
      const seed = ctx.plan.capability?.seed ?? (Date.now() ^ 0x33445566) >>> 0;
      const rng = createSeededRng(seed);
      const tag = `IFV${rng.int(100, 999)}`;
      const kw1 = rng.pick([
        "latency",
        "throughput",
        "backpressure",
        "checksum",
      ]);
      const kw2 = rng.pick(["quorum", "snapshot", "failover", "pipeline"]);
      const forbidden = rng.pick([
        "quantum",
        "blockchain",
        "metaverse",
        "synergy",
      ]);
      const itemCount = rng.int(2, 6);

      const prompt =
        `Write a short technical note about distributed gateways that obeys ALL 5 strict constraints:\n` +
        `1. Exactly 2 prose paragraphs separated by a blank line, followed by a blank line and a final JSON line.\n` +
        `2. Must include BOTH exact lowercase keywords "${kw1}" and "${kw2}".\n` +
        `3. Must NOT contain the forbidden word "${forbidden}" anywhere (case-insensitive).\n` +
        `4. Total prose word count (excluding the final JSON line) must be between 18 and 80 words.\n` +
        `5. The final line MUST be valid single-line JSON with exact object {"code":"${tag}","valid":true,"items":${itemCount}} (no code fences).`;

      const resp = await sendRaw(
        ctx,
        {
          messages: [{ role: "user", content: prompt }],
          maxTokens: ctx.plan.modelParams?.maxTokens ?? 768,
          temperature: 0,
        },
        { timeoutMs: 45_000 },
      );

      const raw = resp.text.trim();
      const blocks = raw
        .split(/\n\s*\n/)
        .map((b) => b.trim())
        .filter(Boolean);
      const lastLine =
        raw
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
          .at(-1) ?? "";
      const parsedJson = parseJsonObject(lastLine);
      const proseWithoutJson = raw.endsWith(lastLine)
        ? raw.slice(0, raw.length - lastLine.length).trim()
        : raw;
      const proseParagraphs = proseWithoutJson
        .split(/\n\s*\n/)
        .map((b) => b.trim())
        .filter(Boolean);
      const words = proseWithoutJson.split(/\s+/).filter((w) => w.length > 0);
      const lower = raw.toLowerCase();

      const c1Paragraphs = proseParagraphs.length === 2;
      const c2Keywords = lower.includes(kw1) && lower.includes(kw2);
      const c3Forbidden = !lower.includes(forbidden);
      const c4WordRange = words.length >= 18 && words.length <= 80;
      const c5Json =
        parsedJson !== null &&
        parsedJson.code === tag &&
        parsedJson.valid === true &&
        parsedJson.items === itemCount;

      const passedConstraints = [
        c1Paragraphs,
        c2Keywords,
        c3Forbidden,
        c4WordRange,
        c5Json,
      ].filter(Boolean).length;
      const instructionAccuracy =
        Math.round((passedConstraints / 5) * 10_000) / 10_000;
      const strictPromptAccuracy = passedConstraints === 5 ? 1 : 0;

      const assertions: AssertionResult[] = [
        {
          id: "ifeval_constraints",
          ruleId: "LC-CAP-003",
          name: "IFEval strict verifiable constraints (5/5)",
          passed: resp.ok && passedConstraints === 5,
          severity: passedConstraints < 4 ? "error" : "warning",
          formula: "passedConstraints / 5 === 1.0",
          threshold: "5/5 constraints",
          observedValue: `${passedConstraints}/5`,
          expected:
            "2 paragraphs + required keywords + 0 forbidden + 18..80 words + exact JSON line",
          actual: `paragraphs=${proseParagraphs.length} (blocks=${blocks.length}), kw=${c2Keywords}, noForbidden=${c3Forbidden}, words=${words.length}, json=${c5Json}`,
          message: `IFEval constraint adherence: ${passedConstraints}/5 (instructionAccuracy=${instructionAccuracy}, strictPrompt=${strictPromptAccuracy})`,
        },
      ];

      return {
        status: deriveStatusFromAssertions(assertions),
        ruleId: "LC-CAP-003",
        assertions,
        usage: resp.usage,
        metrics: {
          seed,
          passedConstraints,
          totalConstraints: 5,
          instructionAccuracy,
          strictPromptAccuracy,
          wordCount: words.length,
        },
      };
    },
  };
}
