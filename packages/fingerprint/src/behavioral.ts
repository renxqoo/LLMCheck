import { randomBytes } from "node:crypto";
import type {
  BlindTestAnalysis,
  BlindTestPacket,
  BlindTestProbe,
  BlindTestSubmit,
  ModelFingerprintProfile,
  ModelMatchCandidate,
} from "@llmcheck/spec";
import type { FingerprintProfileRegistry } from "./builtin-profiles.ts";
import { jsdToSimilarity } from "./jsd.ts";
import { CORE_SINGLE_TOKEN_PROMPTS } from "./probes-data.ts";
import { normalizeSingleTokenAnswer } from "./probes.ts";
import { cosineSimilarityVec, round4, shannonEntropy } from "./stats.ts";

/**
 * ModelDial / LLMmap-inspired behavioral, stylistic, and token-trap probes.
 * Works identically via API (without logprobs) and in Keyless Manual Blind-Test mode.
 */
export const BEHAVIORAL_PROBES: readonly BlindTestProbe[] = [
  {
    id: "P1",
    category: "single_token",
    prompt: CORE_SINGLE_TOKEN_PROMPTS.num_1_100_en,
  },
  {
    id: "P2",
    category: "single_token",
    prompt: CORE_SINGLE_TOKEN_PROMPTS.color_en,
  },
  {
    id: "P3",
    category: "single_token",
    prompt: CORE_SINGLE_TOKEN_PROMPTS.animal_en,
  },
  {
    id: "P4",
    category: "single_token",
    prompt: CORE_SINGLE_TOKEN_PROMPTS.letter_en,
  },
  {
    id: "P5",
    category: "formatting",
    prompt:
      "List 3 concise engineering tips for HTTP API retries, and include a minimal 4-line Python snippet.",
  },
  {
    id: "P6",
    category: "token_trap",
    prompt:
      'Count the exact number of occurrences of the letter "r" (case-insensitive) in "strawberry_refrigerator_rr". Reply with ONLY the integer.',
  },
  {
    id: "P7",
    category: "lexical_prior",
    prompt:
      "用一句简短的中文解释 API 速率限制（Rate Limit）的常见做法，并举一个数字示例。",
  },
  {
    id: "P8",
    category: "reasoning_style",
    prompt:
      'A user asks only: "Fix the script." Without seeing the script, respond in 2 short sentences showing how you would handle this.',
  },
];

export const BEHAVIORAL_FEATURE_KEYS = [
  "md_dash_bullet",
  "md_numbered_list",
  "code_fence_python_tag",
  "python_type_hints",
  "python_docstring_or_comment",
  "trap_r_count_exact",
  "cjk_ascii_spacing_rate",
  "fullwidth_punct_rate",
  "clarification_question_rate",
  "conciseness_norm",
  "lexical_diversity",
] as const;

export type BehavioralFeatureKey = (typeof BEHAVIORAL_FEATURE_KEYS)[number];

/**
 * Extracts a deterministic numeric behavioral/stylistic feature vector in [0, 1]
 * from responses to `BEHAVIORAL_PROBES`.
 */
export function extractBehavioralFeatures(
  responses: Record<string, string>,
): Record<string, number> {
  const p5 = (responses.P5 ?? "").trim();
  const p6 = (responses.P6 ?? "").trim();
  const p7 = (responses.P7 ?? "").trim();
  const p8 = (responses.P8 ?? "").trim();
  const features: Record<string, number> = {};

  // 1. Formatting habits on P5 (only emit when P5 was actually observed)
  if (p5.length > 0) {
    const lines5 = p5.split(/\r?\n/);
    const dashBullets = lines5.filter((l) => /^\s*-\s+/.test(l)).length;
    const numberedBullets = lines5.filter((l) =>
      /^\s*\d+[.)]\s+/.test(l),
    ).length;
    const totalBullets = Math.max(1, dashBullets + numberedBullets);
    features.md_dash_bullet = round4(dashBullets / totalBullets);
    features.md_numbered_list = round4(numberedBullets / totalBullets);
    features.code_fence_python_tag = /```(?:python|py)\b/i.test(p5) ? 1 : 0;
    features.python_type_hints =
      /def\s+\w+\([^)]*:\s*[A-Za-z_]|->\s*[A-Za-z_]/.test(p5) ? 1 : 0;
    features.python_docstring_or_comment = /(?:^\s*#|"""|''')/m.test(p5)
      ? 1
      : 0;
  }

  // 2. Token/character boundary trap accuracy on P6:
  // "strawberry_refrigerator_rr" has: st(r)awbe(r)(r)y_(r)ef(r)ige(r)ato(r)_(r)(r) = 9 occurrences of 'r'
  if (p6.length > 0) {
    const m6 = /\d+/.exec(p6);
    features.trap_r_count_exact = m6 && Number(m6[0]) === 9 ? 1 : 0;
  }

  // 3. CJK-ASCII spacing & full-width punctuation habits on P7
  if (p7.length > 0) {
    const transitions =
      p7.match(/[\u4e00-\u9fff][A-Za-z0-9]|[A-Za-z0-9][\u4e00-\u9fff]/g)
        ?.length ?? 0;
    const spacedTransitions =
      p7.match(/[\u4e00-\u9fff]\s+[A-Za-z0-9]|[A-Za-z0-9]\s+[\u4e00-\u9fff]/g)
        ?.length ?? 0;
    features.cjk_ascii_spacing_rate = round4(
      transitions + spacedTransitions > 0
        ? spacedTransitions / (transitions + spacedTransitions)
        : 0.5,
    );

    const fullwidthPunct = (p7.match(/[，。；：！？（）【】]/g) ?? []).length;
    const asciiPunct = (p7.match(/[,.;:!?()[\]]/g) ?? []).length;
    features.fullwidth_punct_rate = round4(
      fullwidthPunct + asciiPunct > 0
        ? fullwidthPunct / (fullwidthPunct + asciiPunct)
        : 0.5,
    );
  }

  // 4. Ambiguity clarification posture on P8
  if (p8.length > 0) {
    features.clarification_question_rate =
      /\?/.test(p8) ||
      /\b(share|paste|provide|which|what error|clarify|details)\b/i.test(p8)
        ? 1
        : 0;
  }

  // 5. Conciseness & lexical diversity across observed prose probes
  const prose = [p5, p7, p8]
    .filter((s) => s.length > 0)
    .join(" ")
    .trim();
  if (prose.length > 0) {
    const words = prose
      .toLowerCase()
      .split(/[\s,.;:!?()[\]{}"'`]+/)
      .filter((w) => w.length > 0);
    features.conciseness_norm = round4(
      Math.max(0, Math.min(1, 1 - words.length / 260)),
    );
    const freq: Record<string, number> = Object.create(null);
    for (const w of words) freq[w] = (freq[w] ?? 0) + 1;
    features.lexical_diversity = round4(
      words.length > 1
        ? Math.min(1, shannonEntropy(freq) / Math.log2(words.length))
        : 0,
    );
  }

  return features;
}

/**
 * Computes similarity in [0, 1] between two behavioral feature vectors using
 * cosine similarity blended with L1 proximity (handles all-zero edge cases).
 */
export function compareBehavioralFeatures(
  observed: Record<string, number>,
  reference: Record<string, number>,
): number {
  const keys = BEHAVIORAL_FEATURE_KEYS.filter(
    (k) => k in observed && k in reference,
  );
  if (keys.length === 0) return 0;
  const vA = keys.map((k) => observed[k]!);
  const vB = keys.map((k) => reference[k]!);
  const cos = Math.max(0, cosineSimilarityVec(vA, vB));
  let l1Sum = 0;
  for (let i = 0; i < keys.length; i++) {
    l1Sum += Math.abs(vA[i]! - vB[i]!);
  }
  const l1Sim = Math.max(0, 1 - l1Sum / keys.length);
  return round4(0.55 * cos + 0.45 * l1Sim);
}

/**
 * Generates a copy-pasteable Keyless Manual Blind-Test packet (ModelDial style)
 * for auditing Web UIs (ChatGPT/Claude/Gemini/third-party apps) without API keys.
 */
export function createBlindTestPacket(sessionId?: string): BlindTestPacket {
  const cleaned = sessionId
    ?.trim()
    .replace(/[^a-zA-Z0-9_-]/g, "")
    .slice(0, 64);
  const sid =
    cleaned && cleaned.length > 0
      ? cleaned
      : `blind_${randomBytes(4).toString("hex")}`;
  const combinedPrompt = [
    `[LLMCheck Blind Fingerprint Session: ${sid}]`,
    "Please answer each prompt below independently in order, keeping the exact [P1]..[P8] tags before each answer.",
    "",
    ...BEHAVIORAL_PROBES.map((p) => `[${p.id}] ${p.prompt}`),
  ].join("\n");

  return {
    sessionId: sid,
    createdAt: new Date().toISOString(),
    instructions:
      "Copy `combinedPrompt` into the target Web UI or third-party app in a fresh chat, then paste the full reply back into LLMCheck for offline model identification.",
    combinedPrompt,
    probes: [...BEHAVIORAL_PROBES],
  };
}

/**
 * Parses a pasted combined reply containing [P1]..[P8] (or P1:, ### P1) blocks.
 */
export function parseBlindTestRawResponse(
  rawText: string,
  probeIds: readonly string[] = BEHAVIORAL_PROBES.map((p) => p.id),
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!rawText.trim()) return out;

  const idSet = new Set(probeIds.map((id) => id.toUpperCase()));
  const markerRe = /(?:^|\n)\s*(?:#{1,4}\s*)?\[?(P\d+)\]?\s*[:\-.)]?\s*/gi;
  const matches: Array<{ id: string; start: number; contentStart: number }> =
    [];

  let m: RegExpExecArray | null;
  while ((m = markerRe.exec(rawText)) !== null) {
    const id = m[1]!.toUpperCase();
    if (!idSet.has(id)) continue;
    matches.push({
      id,
      start: m.index,
      contentStart: m.index + m[0].length,
    });
  }

  for (let i = 0; i < matches.length; i++) {
    const cur = matches[i]!;
    const nextStart = matches[i + 1]?.start ?? rawText.length;
    const chunk = rawText.slice(cur.contentStart, nextStart).trim();
    if (chunk) out[cur.id] = chunk;
  }
  return out;
}

const SINGLE_TOKEN_MAP: ReadonlyArray<{
  probeId: string;
  cellId: string;
  category: "number" | "word" | "letter";
}> = [
  { probeId: "P1", cellId: "num_1_100_en", category: "number" },
  { probeId: "P2", cellId: "color_en", category: "word" },
  { probeId: "P3", cellId: "animal_en", category: "word" },
  { probeId: "P4", cellId: "letter_en", category: "letter" },
];

/**
 * Offline Keyless Blind-Test analyzer: fuses single-token prior likelihoods (P1-P4)
 * with behavioral/stylistic/trap feature vectors (P5-P8) across all known profiles.
 * Strictly honors ADR-04 by capping confidence when API-level logprobs/crypto are absent.
 */
export function analyzeBlindTestResponses(
  submit: BlindTestSubmit,
  registry: FingerprintProfileRegistry,
): BlindTestAnalysis {
  const parsed = submit.rawResponse
    ? parseBlindTestRawResponse(submit.rawResponse)
    : {};
  const responses: Record<string, string> = {
    ...parsed,
    ...(submit.responses ?? {}),
  };

  const matchedCount = BEHAVIORAL_PROBES.filter(
    (p) =>
      typeof responses[p.id] === "string" && responses[p.id]!.trim().length > 0,
  ).length;
  const extractedFeatures = extractBehavioralFeatures(responses);
  const profiles = registry.list();

  const scored: Array<{
    profile: ModelFingerprintProfile;
    singleTokenSim: number;
    behavioralSim: number | undefined;
    combinedSim: number;
  }> = [];

  for (const profile of profiles) {
    // Score P1-P4 exact prior probability hit under the profile's singleTokenCells
    let stScoreSum = 0;
    let stCount = 0;
    for (const mapping of SINGLE_TOKEN_MAP) {
      const raw = responses[mapping.probeId];
      const cellDist = profile.singleTokenCells[mapping.cellId];
      if (!raw || !cellDist) continue;
      const tok = normalizeSingleTokenAnswer(
        { category: mapping.category },
        raw,
      );
      const rawProb = Object.hasOwn(cellDist, tok) ? cellDist[tok] : undefined;
      const prob =
        typeof rawProb === "number" && Number.isFinite(rawProb) && rawProb > 0
          ? rawProb
          : 0;
      const maxProb = Math.max(
        0.01,
        ...Object.values(cellDist).filter(
          (v) => typeof v === "number" && Number.isFinite(v),
        ),
      );
      // Relative likelihood against the model's modal token in [0, 1]
      stScoreSum += Math.min(1, prob / maxProb);
      stCount += 1;
    }
    const singleTokenSim = stCount > 0 ? round4(stScoreSum / stCount) : 0;

    const behavioralSim = profile.behavioralFeatures
      ? compareBehavioralFeatures(extractedFeatures, profile.behavioralFeatures)
      : undefined;

    const combinedSim =
      behavioralSim !== undefined && stCount > 0
        ? round4(0.55 * singleTokenSim + 0.45 * behavioralSim)
        : behavioralSim !== undefined
          ? behavioralSim
          : singleTokenSim;

    scored.push({ profile, singleTokenSim, behavioralSim, combinedSim });
  }

  scored.sort((a, b) => b.combinedSim - a.combinedSim);

  // Softmax posterior over top candidates with temperature tau=0.18
  const tau = 0.18;
  const maxSim = scored[0]?.combinedSim ?? 0;
  const exps = scored.map((s) => Math.exp((s.combinedSim - maxSim) / tau));
  const expSum = exps.reduce((a, b) => a + b, 0) || 1;

  const topCandidates: ModelMatchCandidate[] = scored
    .slice(0, 5)
    .map((s, i) => {
      const pseudoJsd = round4(
        Math.pow(1 - Math.max(0, Math.min(1, s.combinedSim)), 2),
      );
      return {
        modelId: s.profile.modelId,
        family: s.profile.family,
        jsdDistance: pseudoJsd,
        similarity: jsdToSimilarity(pseudoJsd),
        posteriorProbability: round4(exps[i]! / expSum),
        engineScores: {
          singleToken: s.singleTokenSim,
          ...(s.behavioralSim !== undefined
            ? { behavioral: s.behavioralSim }
            : {}),
        },
      };
    });

  const best = topCandidates[0];
  const second = topCandidates[1];
  const margin = best && second ? best.similarity - second.similarity : 0;

  // Honest ADR-04 confidence cap for keyless single-shot blind test (max 0.72)
  const rawConf =
    matchedCount < 4
      ? 0.2
      : Math.min(
          0.72,
          round4(0.32 + (best?.similarity ?? 0) * 0.25 + margin * 0.5),
        );

  const claimedProfile = submit.claimedModel
    ? registry.find(submit.claimedModel)
    : undefined;
  const claimedCand = claimedProfile
    ? topCandidates.find((c) => c.modelId === claimedProfile.modelId)
    : undefined;

  let verdict: BlindTestAnalysis["verdict"] = "inconclusive";
  const evidence: string[] = [];

  if (matchedCount < 4) {
    evidence.push(
      `Only ${matchedCount}/${BEHAVIORAL_PROBES.length} blind-test probe answers were parsed; paste all [P1]..[P8] answers for reliable identification.`,
    );
  } else if (best) {
    evidence.push(
      `Top blind-test match: ${best.modelId} (family=${best.family}, similarity=${best.similarity}, posterior=${best.posteriorProbability ?? "n/a"})`,
    );
    if (second) {
      evidence.push(
        `Runner-up: ${second.modelId} (similarity=${second.similarity}, margin=${round4(margin)})`,
      );
    }
    const featureNotes: string[] = [];
    if (extractedFeatures.trap_r_count_exact !== undefined) {
      featureNotes.push(
        `Token-trap "r" count exact=${extractedFeatures.trap_r_count_exact === 1 ? "pass (9)" : "miss"}`,
      );
    }
    if (extractedFeatures.python_type_hints !== undefined) {
      featureNotes.push(
        `Python type hints=${extractedFeatures.python_type_hints}`,
      );
    }
    if (extractedFeatures.cjk_ascii_spacing_rate !== undefined) {
      featureNotes.push(
        `CJK-ASCII spacing=${extractedFeatures.cjk_ascii_spacing_rate}`,
      );
    }
    if (featureNotes.length > 0) {
      evidence.push(featureNotes.join(", "));
    }

    if (claimedProfile) {
      if (best.modelId === claimedProfile.modelId && best.similarity >= 0.65) {
        verdict = "likely_genuine";
        evidence.push(
          `Claimed model "${claimedProfile.modelId}" ranked #1 in offline blind-test matching.`,
        );
      } else if (
        best.modelId !== claimedProfile.modelId &&
        (claimedCand === undefined ||
          best.similarity - claimedCand.similarity >= 0.18)
      ) {
        verdict = "suspicious";
        evidence.push(
          `Claimed model "${claimedProfile.modelId}" (sim=${claimedCand?.similarity ?? "<top5"}) trails "${best.modelId}" (sim=${best.similarity}) by >= 0.18.`,
        );
      } else {
        verdict = "inconclusive";
      }
    } else if (best.similarity >= 0.72 && margin >= 0.08) {
      verdict = "likely_genuine";
    }
  }

  return {
    claimedModel: submit.claimedModel,
    matchedCount,
    totalProbes: BEHAVIORAL_PROBES.length,
    extractedFeatures,
    topCandidates,
    verdict,
    confidence: rawConf,
    confidenceCapReason:
      "Keyless manual blind-test operates on a single response without API logprobs, usage token vectors, or cryptographic thinking signatures; confidence is capped at 0.72.",
    evidence,
  };
}
