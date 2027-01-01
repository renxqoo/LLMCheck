import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { describe, expect, test } from "bun:test";
import {
  analyzeSequenceOutputs,
  analyzeWithActiveRuntime,
  calibrateRankingV2,
  clearActiveRuntimeCache,
  decodeSharedDetectorV2,
  encodeSharedDetectorV2,
  enrollModelIntoDetectorBank,
  evaluateSequenceShape,
  generateArchetypeSequence,
  generateGeometrySvgProblem,
  generateLocalShellCommand,
  generateSequenceChallengeSet,
  generateUniqueCspScheduleProblem,
  getBuiltinStarterBank,
  getDetectorBankStatus,
  gradeCspScheduleAnswer,
  gradeGeometrySvgAnswer,
  loadActiveDetectorRuntime,
  normalizeModelSlugForBank,
  parseSequenceNumbers,
  rankSharedNumbersV2,
  resolveClaimedModelInRuntime,
  resolveSharedV2ModelIndex,
  syncDetectorBank,
  trainSequenceDetectorBank,
  unwrapRawApiResponse,
  type SharedDetectorV2Artifact,
  type SharedV2BundleManifest,
} from "../src/index.ts";

describe("@llmcheck/fingerprint Detector v3 (sequence engine)", () => {
  test("generates deterministic AES-CTR multilingual challenges with reproducible challengeHash", async () => {
    const seed =
      "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const c1 = await generateSequenceChallengeSet({
      protocol: "multilingual-random-v1",
      seed,
    });
    const c2 = await generateSequenceChallengeSet({
      protocol: "multilingual-random-v1",
      seed,
    });
    expect(c1.challengeHash).toBe(c2.challengeHash);
    expect(c1.questions.length).toBe(3);
    // Lengths are unique within [292, 332]
    const lengths = c1.questions.map((q) => q.expectedCount);
    expect(new Set(lengths).size).toBe(3);
    for (const len of lengths) {
      expect(len).toBeGreaterThanOrEqual(292);
      expect(len).toBeLessThanOrEqual(332);
    }
  });

  test("unwrapRawApiResponse extracts assistant text & usage from JSON and SSE without crashing on plain arrays", () => {
    const plain = unwrapRawApiResponse("[42, 188, 73, 291]");
    expect(plain.format).toBe("plain");
    expect(parseSequenceNumbers(plain.text).numbers).toEqual([
      42, 188, 73, 291,
    ]);

    const chatJson = unwrapRawApiResponse(
      JSON.stringify({
        model: "gpt-5-2026",
        choices: [{ message: { content: "[73, 241, 48, 312]" } }],
        usage: { prompt_tokens: 45, completion_tokens: 210 },
      }),
    );
    expect(chatJson.format).toBe("json");
    expect(chatJson.echoedModel).toBe("gpt-5-2026");
    expect(chatJson.inputTokens).toBe(45);
    expect(chatJson.outputTokens).toBe(210);
    expect(parseSequenceNumbers(chatJson.text).numbers).toEqual([
      73, 241, 48, 312,
    ]);

    const sse = unwrapRawApiResponse(
      [
        'data: {"model":"claude-opus-4-6","choices":[{"delta":{"content":"[42, 219, "}}]}',
        'data: {"choices":[{"delta":{"content":"73, 317]"}}],"usage":{"prompt_tokens":38,"completion_tokens":190}}',
        "data: [DONE]",
      ].join("\n"),
    );
    expect(sse.format).toBe("sse");
    expect(sse.frameCount).toBe(2);
    expect(sse.outputTokens).toBe(190);
    expect(parseSequenceNumbers(sse.text).numbers).toEqual([42, 219, 73, 317]);
  });

  test("generateLocalShellCommand prompts API key interactively without embedding secrets", () => {
    const bash = generateLocalShellCommand({
      shell: "bash",
      protocol: "anthropic-messages",
      baseUrl: "https://relay.example.com",
      model: "claude-opus-4-6",
      prompt: "Choose 128 integers",
      stream: true,
      reasoningEffort: "low",
    });
    expect(bash.command).toContain("read -rs RP_API_KEY");
    expect(bash.command).toContain("unset RP_API_KEY");
    expect(bash.command).toContain("https://relay.example.com/v1/messages");

    const ps = generateLocalShellCommand({
      shell: "powershell",
      protocol: "openai-responses",
      baseUrl: "https://relay.example.com/v1",
      model: "gpt-5",
      prompt: "Choose 128 integers",
      stream: false,
      reasoningEffort: "medium",
    });
    expect(ps.command).toContain("Read-Host");
    expect(ps.command).toContain("-AsSecureString");
    expect(ps.command).toContain("https://relay.example.com/v1/responses");
  });

  test("sequence-shape anti-spoof gate rejects sorted / arithmetic / uniform PRNG sequences as not_model", () => {
    const bank = getBuiltinStarterBank();
    // 1. Arithmetic progression
    const sorted = Array.from({ length: 128 }, (_, i) => ((i * 2) % 355) + 1);
    const shapeSorted = evaluateSequenceShape([sorted], false);
    expect(shapeSorted.modelLike).toBe(false);

    // 2. Uniform LCG PRNG (near-zero autocorrelation, ~11% small steps)
    let state = 1234567;
    const prng = Array.from({ length: 128 }, () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return (state % 355) + 1;
    });
    const prngAnalysis = analyzeSequenceOutputs(
      {
        protocol: "adaptive128-v2",
        claimedModel: "gpt-5",
        outputs: [{ text: JSON.stringify(prng), expectedCount: 128 }],
      },
      bank,
    );
    expect(prngAnalysis.decision).toBe("not_model");
    expect(prngAnalysis.verdict).toBe("confirmed_tampered_or_substituted");
  });

  test("dual-bank sequence ranker accurately separates models, triggers calibrated closed-set probabilities on 3 replies, and reports out_of_bank honestly", () => {
    const bank = getBuiltinStarterBank();
    const opusReplies = [1, 2, 3].map((r) => ({
      text: JSON.stringify(
        generateArchetypeSequence("claude-opus-4-6", 128, 0x99000 + r * 41),
      ),
      expectedCount: 128,
    }));

    const genuine = analyzeSequenceOutputs(
      {
        protocol: "adaptive128-v2",
        claimedModel: "claude-opus-4-6",
        outputs: opusReplies,
      },
      bank,
    );
    expect(genuine.decision).toBe("ranked");
    expect(genuine.primaryCandidates[0]?.modelId).toBe("claude-opus-4-6");
    expect(genuine.supplementalCandidates[0]?.modelId).toBe("claude-opus-4-6");
    expect(genuine.probabilityScope).toBe("reference-closed-set");
    expect(genuine.primaryCandidates[0]?.probability).toBeGreaterThan(0.4);
    expect(genuine.verdict).toBe("likely_genuine"); // starter bank caps at likely_genuine (ADR-04)

    // Claiming gpt-5 while sending qwen-3-max sequences
    const qwenReplies = [1, 2, 3].map((r) => ({
      text: JSON.stringify(
        generateArchetypeSequence("qwen-3-max", 128, 0xaa000 + r * 53),
      ),
      expectedCount: 128,
    }));
    const swapped = analyzeSequenceOutputs(
      {
        protocol: "adaptive128-v2",
        claimedModel: "gpt-5",
        outputs: qwenReplies,
      },
      bank,
    );
    expect(swapped.primaryCandidates[0]?.modelId).toBe("qwen-3-max");
    expect(swapped.verdict).toBe("suspicious");

    // Out-of-bank model never triggers false substitution claim
    const unknown = analyzeSequenceOutputs(
      {
        protocol: "adaptive128-v2",
        claimedModel: "brand-new-unseen-model-v9",
        outputs: opusReplies.slice(0, 2),
      },
      bank,
    );
    expect(unknown.decision).toBe("out_of_bank");
    expect(unknown.coverage.claimedEnrolled).toBe(false);
    expect(unknown.verdict).toBe("inconclusive");
  });

  test("enrollModelIntoDetectorBank retrains and reloads the compiled custom bank", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "rp-seq-bank-test-"));
    try {
      let call = 0;
      const enrolled = await enrollModelIntoDetectorBank({
        dataDir: tmpDir,
        protocol: "openai-chat",
        modelId: "acme-nova-70b",
        displayName: "Acme Nova 70B",
        family: "acme",
        familyName: "Acme Labs",
        samples: 4,
        send: async (req) => {
          call += 1;
          const seq = generateArchetypeSequence(
            "deepseek-r1",
            128,
            0x10101 + call * 17,
          );
          return {
            protocol: req.protocol,
            statusCode: 200,
            ok: true,
            text: JSON.stringify(seq),
            toolCalls: [],
            usage: { inputTokens: 40, outputTokens: 200 },
            rawBodyText: "",
            headers: {},
            totalMs: 10,
            aborted: false,
          };
        },
      });
      expect(enrolled.enrolledSamples).toBe(4);
      expect(enrolled.bank.bankSource).toBe("custom-enrolled");
      expect(
        enrolled.bank.models.some((m) => m.modelId === "acme-nova-70b"),
      ).toBe(true);

      const { customBank } = loadActiveDetectorRuntime(tmpDir);
      expect(customBank?.bankSource).toBe("custom-enrolled");
      expect(customBank?.models.map((m) => m.modelId)).toContain(
        "acme-nova-70b",
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("retired manifests are rejected before requesting an asset or writing a bank", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "rp-seq-old-manifest-"));
    try {
      const manifestUrl = "https://cdn.example.com/manifest.json";
      for (const gzip of [false, true]) {
        const urls: string[] = [];
        const fetcher = (async (url: string | URL) => {
          urls.push(String(url));
          return Response.json({
            schema: "llmcheck-seq-manifest-v1",
            version: "open-v1",
            bankUrl: gzip
              ? "https://cdn.example.com/bank.json.gz"
              : "bank.json",
            sha256: "a".repeat(64),
            gzip,
          });
        }) as unknown as typeof fetch;
        await expect(
          syncDetectorBank({ manifestUrl, fetcher, dataDir: tmpDir }),
        ).rejects.toThrow("Invalid lmfpd-data-v1 bundle.json schema");
        expect(urls).toEqual([manifestUrl]);
        expect(readdirSync(tmpDir)).toEqual([]);
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("retired JSON and gzip files stay untouched and cannot promote starter models to real references", () => {
    const starter = getBuiltinStarterBank();
    const json = Buffer.from(
      JSON.stringify({
        ...starter,
        bankSource: "synced-open",
        models: starter.models.map((m) => ({ ...m, source: "synced-open" })),
      }),
    );
    for (const gzip of [false, true]) {
      const tmpDir = mkdtempSync(join(tmpdir(), "rp-seq-old-file-"));
      try {
        const bankDir = join(tmpDir, "detector-banks");
        mkdirSync(bankDir);
        const path = join(
          bankDir,
          gzip ? "synced-bank.json.gz" : "synced-bank.json",
        );
        const bytes = gzip ? Bun.gzipSync(json) : json;
        writeFileSync(path, bytes);
        const runtime = loadActiveDetectorRuntime(tmpDir);
        expect(
          resolveClaimedModelInRuntime(runtime, starter.models[0]!.modelId),
        ).toMatchObject({
          isReal: false,
          source: "builtin-starter",
        });
        expect(runtime.sharedV2).toBeNull();
        expect(runtime.customBank).toBeNull();
        expect(getDetectorBankStatus(tmpDir).source).toBe("builtin-starter");
        expect(readFileSync(path).equals(bytes)).toBe(true);
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  });

  test("companion ability quick checks guarantee unique CSP schedule and exact SVG grading", () => {
    const csp = generateUniqueCspScheduleProblem(20261227);
    expect(csp.constraints.length).toBeGreaterThanOrEqual(4);
    const ok = gradeCspScheduleAnswer(csp, JSON.stringify(csp.uniqueSolution));
    expect(ok.passed).toBe(true);
    expect(ok.score).toBe(1);

    const wrong = gradeCspScheduleAnswer(
      csp,
      JSON.stringify({ Alpha: 1, Beta: 1, Gamma: 2, Delta: 3, Epsilon: 4 }),
    );
    expect(wrong.passed).toBe(false);

    const svg = generateGeometrySvgProblem(20261228);
    const goodSvg = `<svg viewBox="0 0 ${svg.width} ${svg.height}"><circle cx="${svg.cx}" cy="${svg.cy}" r="${svg.r}"/><rect x="${svg.rectX}" y="${svg.rectY}" width="${svg.rectW}" height="${svg.rectH}"/><line x1="${svg.cx}" y1="${svg.cy}" x2="${svg.rectX + svg.rectW / 2}" y2="${svg.rectY + svg.rectH / 2}"/></svg>`;
    expect(gradeGeometrySvgAnswer(svg, goodSvg).passed).toBe(true);
    expect(gradeGeometrySvgAnswer(svg, "<svg></svg>").passed).toBe(false);
  });

  test("shared-detector-v2 binary round-trip, Top-4 rerank v2, calibrated binding, and tier-safe aliasing", () => {
    const modelIds = ["claude-opus-5.6", "gpt-5", "gpt-5.3", "gemini-4-neon"];
    const archetypeMap = [
      "claude-opus-4-6",
      "gpt-5",
      "deepseek-r1",
      "qwen-3-max",
    ];
    const samplesPerModel = 6;
    const rawSeqs = archetypeMap.map((arch, mIdx) =>
      Array.from({ length: samplesPerModel }, (_, r) =>
        generateArchetypeSequence(arch, 128, 0x44000 + mIdx * 131 + r * 29),
      ),
    );

    // Pack sequences into upstream shortlist format: [groupCount, len, seq..., len, seq..., len, seq...]
    const rerankRows = rawSeqs.map((seqs) => {
      const groups = Math.floor(seqs.length / 3);
      const flat: number[] = [groups];
      for (let g = 0; g < groups; g++) {
        for (let j = 0; j < 3; j++) {
          const s = seqs[g * 3 + j]!;
          flat.push(s.length, ...s);
        }
      }
      return flat;
    });

    // Build a valid compact shared-detector-v2 artifact using real feature dimensions
    const dimF = 355;
    const dimB = 74;
    const dimK = 102;
    const dimD = 220;
    const dimFull = dimF + dimB;
    const dimPos = dimF + dimB + dimK + dimD;
    const zero = (n: number) => Array.from({ length: n }, () => 0);
    const one = (n: number) => Array.from({ length: n }, () => 1);
    const unitVec = (n: number, idx: number) =>
      Array.from({ length: n }, (_, i) => (i === idx ? 1 : 0));

    const trainedV1 = trainSequenceDetectorBank(
      modelIds.map((id, idx) => ({
        modelId: id,
        family: id.split("-")[0]!,
        source: "synced-open" as const,
        sequences: rawSeqs[idx]!,
      })),
      { bankSource: "synced-open", version: "test-v2" },
    );

    const artifact: SharedDetectorV2Artifact = {
      schema: "shared-detector-v2",
      source_run: "test-run-20261227",
      base_sha256: "a".repeat(64),
      source_reference_sha256: "b".repeat(64),
      bank_built_at: "2026-12-27T08:59:18.383Z",
      model_ids: modelIds,
      response_counts: modelIds.map(() => samplesPerModel),
      rerank: rerankRows,
      rerank_version: 2,
      calibration_sha256: "c".repeat(64),
      calibration: {
        schema: "shared-confidence-v2",
        method: "ranking-temperature",
        tau: 1.8,
        rerank_tau: 2.1,
        transition_tau: 2.4,
        binding: {
          base_sha256: "a".repeat(64),
          reference_sha256: "b".repeat(64),
          model_ids: modelIds,
        },
        calibration_run: "cal-20261227",
      },
      ranker: {
        head_params: trainedV1.headParams.map((p) => ({
          mean: [...p.mean],
          scale: [...p.scale],
        })),
        full_params: trainedV1.fullParams.map((p) => ({
          mean: [...p.mean],
          scale: [...p.scale],
        })),
        lda_weights: trainedV1.ldaWeights.map((r) => [...r]),
        lda_bias: [...trainedV1.ldaBias],
        references: trainedV1.references.map((m) => m.map((r) => [...r])),
        bank: {
          hellinger: {
            feature_mean: [...trainedV1.hellingerBank.mean],
            feature_scale: [...trainedV1.hellingerBank.scale],
            nuisance_basis: trainedV1.hellingerBank.nuisanceBasis.map((r) => [
              ...r,
            ]),
            centroids: trainedV1.hellingerBank.centroids.map((r) => [...r]),
          },
          ordered_blocks: {
            feature_mean: [...trainedV1.orderedBank.mean],
            feature_scale: [...trainedV1.orderedBank.scale],
            nuisance_basis: trainedV1.orderedBank.nuisanceBasis.map((r) => [
              ...r,
            ]),
            centroids: trainedV1.orderedBank.centroids.map((r) => [...r]),
            environment_centroids: [
              trainedV1.orderedBank.centroids.map((r) => [...r]),
            ],
          },
        },
        blend: { frequency: 0.72, positional: 0.28 },
        positional: {
          params: [
            { mean: zero(dimF), scale: one(dimF) },
            { mean: zero(dimB), scale: one(dimB) },
            { mean: zero(dimK), scale: one(dimK) },
            { mean: zero(dimD), scale: one(dimD) },
          ],
          weights: modelIds.map((_, idx) => unitVec(dimPos, idx)),
          bias: zero(modelIds.length),
        },
      },
    };
    expect(dimFull).toBe(429);

    const encoded = encodeSharedDetectorV2(artifact);
    const decoded = decodeSharedDetectorV2(encoded);
    expect(decoded.schema).toBe("shared-detector-v2");
    expect(decoded.model_ids).toEqual(modelIds);
    expect(decoded.rerank_version).toBe(2);
    expect(decoded.rerank?.length).toBe(modelIds.length);
    expect(decoded.calibration?.transition_tau).toBeCloseTo(2.4, 5);

    // 3-reply query triggers ShortlistRerankerV2 (v2 transition rerank)
    const opusQuery = [0, 1, 2].map((r) =>
      generateArchetypeSequence("claude-opus-4-6", 128, 0x88000 + r * 37),
    );
    const ranked = rankSharedNumbersV2(opusQuery, decoded);
    expect(ranked.reranked).toBe(true);
    expect(ranked.ranking.length).toBe(modelIds.length);
    const bestIdx = ranked.ranking.indexOf(Math.max(...ranked.ranking));
    expect(modelIds[bestIdx]).toBe("claude-opus-5.6");

    const probs = calibrateRankingV2(ranked.ranking, decoded, true);
    expect(probs).not.toBeNull();
    const probSum = probs!.reduce((a, b) => a + b, 0);
    expect(probSum).toBeCloseTo(1, 6);
    expect(probs![0]).toBeGreaterThan(0.5);

    // Tampered calibration binding must return null
    const tampered: SharedDetectorV2Artifact = {
      ...decoded,
      base_sha256: "f".repeat(64),
    };
    expect(calibrateRankingV2(ranked.ranking, tampered, true)).toBeNull();

    // Tier-safe aliasing across provider formats
    const bundle: SharedV2BundleManifest = {
      schema: "lmfpd-data-v1",
      detector_schema: "shared-detector-v2",
      built_at: artifact.bank_built_at,
      models: modelIds.map((id) => ({
        id,
        display_name: id,
        family: id.split("-")[0]!,
        family_name: id.split("-")[0]!,
        response_count: samplesPerModel,
      })),
    };
    expect(
      normalizeModelSlugForBank("anthropic/claude-opus-5-6-20261201"),
    ).toBe("claude-opus-5.6");
    expect(resolveSharedV2ModelIndex(bundle, "claude-opus-5-6")).toBe(0);
    expect(
      resolveSharedV2ModelIndex(bundle, "anthropic/claude-opus-5-6:thinking"),
    ).toBe(0);
    expect(resolveSharedV2ModelIndex(bundle, "claude-opus-5-6-preview")).toBe(
      0,
    );
    // Must never cross model tiers!
    expect(resolveSharedV2ModelIndex(bundle, "gpt-5-mini")).toBe(-1);
    expect(resolveSharedV2ModelIndex(bundle, "gpt-5.3-codex")).toBe(-1);
    expect(resolveSharedV2ModelIndex(bundle, "claude-opus-5.6-fast")).toBe(-1);
  });

  test("syncDetectorBank zero-config syncs lmfpd-data-v1 zstd chunks with SHA-256, SSRF checks, and custom-enrolled coexistence", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "rp-lmfpd-sync-test-"));
    clearActiveRuntimeCache();
    try {
      const modelIds = ["claude-opus-5.6", "gpt-6.3-astra", "gemini-4-neon"];
      const archetypes = ["claude-opus-4-6", "gpt-5", "qwen-3-max"];
      const rawSeqs = archetypes.map((arch, mIdx) =>
        Array.from({ length: 6 }, (_, r) =>
          generateArchetypeSequence(arch, 128, 0x55000 + mIdx * 97 + r * 23),
        ),
      );
      const trainedV1 = trainSequenceDetectorBank(
        modelIds.map((id, idx) => ({
          modelId: id,
          family: id.split("-")[0]!,
          source: "synced-open" as const,
          sequences: rawSeqs[idx]!,
        })),
        { bankSource: "synced-open", version: "lmfpd-test" },
      );

      const dimF = 355;
      const dimB = 74;
      const dimK = 102;
      const dimD = 220;
      const dimPos = dimF + dimB + dimK + dimD;
      const zero = (n: number) => Array.from({ length: n }, () => 0);
      const one = (n: number) => Array.from({ length: n }, () => 1);
      const artifact: SharedDetectorV2Artifact = {
        schema: "shared-detector-v2",
        source_run: "sync-test",
        base_sha256: "1".repeat(64),
        source_reference_sha256: "2".repeat(64),
        bank_built_at: "2026-12-27T08:59:18.383Z",
        model_ids: modelIds,
        response_counts: modelIds.map(() => 6),
        rerank: rawSeqs.map((seqs) => [
          2,
          ...seqs.slice(0, 6).flatMap((s) => [s.length, ...s]),
        ]),
        rerank_version: 2,
        calibration_sha256: "3".repeat(64),
        calibration: {
          schema: "shared-confidence-v2",
          method: "ranking-temperature",
          tau: 1.5,
          transition_tau: 2.2,
          binding: {
            base_sha256: "1".repeat(64),
            reference_sha256: "2".repeat(64),
            model_ids: modelIds,
          },
          calibration_run: "cal-sync",
        },
        ranker: {
          head_params: trainedV1.headParams.map((p) => ({
            mean: [...p.mean],
            scale: [...p.scale],
          })),
          full_params: trainedV1.fullParams.map((p) => ({
            mean: [...p.mean],
            scale: [...p.scale],
          })),
          lda_weights: trainedV1.ldaWeights.map((r) => [...r]),
          lda_bias: [...trainedV1.ldaBias],
          references: trainedV1.references.map((m) => m.map((r) => [...r])),
          bank: {
            hellinger: {
              feature_mean: [...trainedV1.hellingerBank.mean],
              feature_scale: [...trainedV1.hellingerBank.scale],
              nuisance_basis: trainedV1.hellingerBank.nuisanceBasis.map((r) => [
                ...r,
              ]),
              centroids: trainedV1.hellingerBank.centroids.map((r) => [...r]),
            },
            ordered_blocks: {
              feature_mean: [...trainedV1.orderedBank.mean],
              feature_scale: [...trainedV1.orderedBank.scale],
              nuisance_basis: trainedV1.orderedBank.nuisanceBasis.map((r) => [
                ...r,
              ]),
              centroids: trainedV1.orderedBank.centroids.map((r) => [...r]),
              environment_centroids: [
                trainedV1.orderedBank.centroids.map((r) => [...r]),
              ],
            },
          },
          blend: { frequency: 0.72, positional: 0.28 },
          positional: {
            params: [
              { mean: zero(dimF), scale: one(dimF) },
              { mean: zero(dimB), scale: one(dimB) },
              { mean: zero(dimK), scale: one(dimK) },
              { mean: zero(dimD), scale: one(dimD) },
            ],
            weights: modelIds.map(() => zero(dimPos)),
            bias: zero(modelIds.length),
          },
        },
      };

      const rawBin = encodeSharedDetectorV2(artifact);
      const decompressedSha = createHash("sha256").update(rawBin).digest("hex");
      const zstdAll = new Uint8Array(zstdCompressSync(rawBin));
      const splitAt = Math.floor(zstdAll.byteLength / 2);
      const part0 = zstdAll.subarray(0, splitAt);
      const part1 = zstdAll.subarray(splitAt);

      const bundle: SharedV2BundleManifest = {
        schema: "lmfpd-data-v1",
        detector_schema: "shared-detector-v2",
        built_at: artifact.bank_built_at,
        models: modelIds.map((id) => ({
          id,
          display_name: id,
          family: id.split("-")[0]!,
          family_name: id.split("-")[0]!,
          response_count: 6,
        })),
        files: {
          "shared_detector.bin": {
            parts: ["shared.zst.000", "shared.zst.001"],
            bytes: rawBin.byteLength,
            sha256: decompressedSha,
          },
        },
      };

      const mockFetcher = (async (url: string | URL) => {
        const s = String(url);
        if (s.endsWith("bundle.json")) return Response.json(bundle);
        if (s.endsWith("chunks/shared.zst.000"))
          return new Response(part0, { status: 200 });
        if (s.endsWith("chunks/shared.zst.001"))
          return new Response(part1, { status: 200 });
        if (s.includes("tokenizer_bank.json")) {
          return Response.json({
            schema: "tokenizer-bank-v1",
            classes: [{ id: "cls-1" }, { id: "cls-2" }],
            probes: Array.from({ length: 12 }, (_, i) => `p${i}`),
          });
        }
        return new Response("not found", { status: 404 });
      }) as unknown as typeof fetch;

      const synced = await syncDetectorBank({
        sourceUrls: ["https://cdn.example.com/lmfpd-data/"],
        dataDir: tmpDir,
        fetcher: mockFetcher,
      });
      expect(synced.modelCount).toBe(3);
      expect(synced.sha256).toBe(decompressedSha);
      expect(synced.tokenizerBankSynced).toBe(true);

      // Runtime loads sharedV2 and scores claude-opus-5-6 -> claude-opus-5.6
      const runtime = loadActiveDetectorRuntime(tmpDir);
      expect(runtime.sharedV2).not.toBeNull();
      const opusReplies = [1, 2, 3].map((r) => ({
        text: JSON.stringify(
          generateArchetypeSequence("claude-opus-4-6", 128, 0x77000 + r * 43),
        ),
        expectedCount: 128,
      }));
      const analysis = analyzeWithActiveRuntime(
        {
          protocol: "adaptive128-v2",
          claimedModel: "claude-opus-5-6",
          outputs: opusReplies,
        },
        runtime,
      );
      expect(analysis.coverage.bankSource).toBe("synced-open");
      expect(analysis.coverage.claimedEnrolled).toBe(true);
      expect(analysis.primaryCandidates[0]?.modelId).toBe("claude-opus-5.6");
      expect(analysis.probabilityScope).toBe("reference-closed-set");
      expect(analysis.verdict).toBe("verified_genuine");

      // Enrolling a private custom model MUST NOT clobber the synced sharedV2 bank!
      const makePrivateModelSeq = (seed: number) =>
        generateArchetypeSequence("deepseek-r1", 128, seed).map(
          (v) => ((v + 137) % 355) + 1,
        );
      let call = 0;
      await enrollModelIntoDetectorBank({
        dataDir: tmpDir,
        protocol: "openai-chat",
        modelId: "acme-private-70b",
        family: "acme",
        samples: 6,
        send: async (req) => {
          call += 1;
          return {
            protocol: req.protocol,
            statusCode: 200,
            ok: true,
            text: JSON.stringify(makePrivateModelSeq(0x61000 + call * 19)),
            toolCalls: [],
            usage: { inputTokens: 30, outputTokens: 180 },
            rawBodyText: "",
            headers: {},
            totalMs: 5,
            aborted: false,
          };
        },
      });

      const status = getDetectorBankStatus(tmpDir);
      expect(status.source).toBe("synced-open");
      expect(status.modelCount).toBe(4); // 3 synced + 1 custom
      expect(status.customEnrolledModels).toContain("acme-private-70b");

      const reloadedRt = loadActiveDetectorRuntime(tmpDir);
      const customCheck = analyzeWithActiveRuntime(
        {
          protocol: "adaptive128-v2",
          claimedModel: "acme-private-70b",
          outputs: [1, 2, 3].map((r) => ({
            text: JSON.stringify(makePrivateModelSeq(0x62000 + r * 31)),
            expectedCount: 128,
          })),
        },
        reloadedRt,
      );
      expect(customCheck.coverage.bankSource).toBe("custom-enrolled");
      expect(customCheck.primaryCandidates[0]?.modelId).toBe(
        "acme-private-70b",
      );

      // SHA-256 mismatch on decompressed bytes must fail
      const badBundle: SharedV2BundleManifest = {
        ...bundle,
        files: {
          "shared_detector.bin": {
            parts: ["shared.zst.000", "shared.zst.001"],
            bytes: rawBin.byteLength,
            sha256: "0".repeat(64),
          },
        },
      };
      const badShaFetcher = (async (url: string | URL) => {
        if (String(url).endsWith("bundle.json"))
          return Response.json(badBundle);
        return mockFetcher(url);
      }) as unknown as typeof fetch;
      await expect(
        syncDetectorBank({
          sourceUrls: ["https://cdn.example.com/lmfpd-data/"],
          dataDir: tmpDir,
          fetcher: badShaFetcher,
        }),
      ).rejects.toThrow("SHA-256 mismatch");

      // SSRF redirect guard on chunk fetch must fail
      const redirectFetcher = (async (url: string | URL) => {
        if (String(url).endsWith("bundle.json")) return Response.json(bundle);
        return new Response(null, {
          status: 302,
          headers: { location: "http://169.254.169.254/latest/meta-data" },
        });
      }) as unknown as typeof fetch;
      await expect(
        syncDetectorBank({
          sourceUrls: ["https://cdn.example.com/lmfpd-data/"],
          dataDir: tmpDir,
          fetcher: redirectFetcher,
          validateUrl: async (u) => {
            if (u.includes("169.254.169.254")) {
              throw new Error("SSRF blocked private host");
            }
          },
        }),
      ).rejects.toThrow("SSRF blocked");
    } finally {
      clearActiveRuntimeCache();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

test("pasted transcripts isolate the first candidate and count repeated Responses summaries once", () => {
  const text = "[12, 99, 4]";
  const other = "[77, 12]";
  const chat = [other, text].map((content, i) => ({
    index: 1 - i,
    message: { content: [{ type: "text", text: content }] },
  }));
  const candidates = [other, text].map((value, i) => ({
    index: 1 - i,
    content: { parts: [{ text: other, thought: true }, { text: value }] },
    finishReason: "STOP",
  }));
  const output = [
    { type: "message", content: [{ type: "output_text", text }] },
  ];
  const response = {
    status: "completed",
    model: "m",
    output,
    usage: { input_tokens: 20, output_tokens: 4 },
  };
  for (const json of [
    { choices: chat },
    { candidates },
    response,
    { type: "response.completed", response },
    { type: "message", content: [{ type: "text", text }] },
  ]) {
    expect(unwrapRawApiResponse(JSON.stringify(json))).toMatchObject({
      format: "json",
      text,
    });
  }
  for (const eol of ["\n", "\r", "\r\n"]) {
    for (const frames of [
      [{ type: "response.completed", response }],
      [
        { type: "response.output_text.delta", delta: text },
        { type: "response.completed", response },
      ],
      [
        {
          choices: chat.map(({ index, message }) => ({
            index,
            delta: message,
          })),
        },
      ],
      [{ candidates }],
      [
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text },
        },
      ],
    ]) {
      const dump = frames
        .map((frame) =>
          JSON.stringify(frame, null, 2)
            .split("\n")
            .map((line) => "data: " + line)
            .join(eol),
        )
        .join(eol + eol);
      const observed = unwrapRawApiResponse(dump);
      expect(observed).toMatchObject({
        text,
        format: "sse",
        frameCount: frames.length,
      });
      if ("response" in frames.at(-1)!)
        expect(observed).toMatchObject({
          echoedModel: "m",
          inputTokens: 20,
          outputTokens: 4,
        });
    }
  }
  for (const payload of [
    { choices: [{ message: { content: null, reasoning_content: other } }] },
    { candidates: [{ content: { parts: [{ thought: true, text: other }] } }] },
  ]) {
    expect(unwrapRawApiResponse(JSON.stringify(payload)).text).toBe("");
  }
});

test("sequence acceptance requires exactly 55 percent rounded up or 80 integers, whichever is larger", () => {
  const bank = getBuiltinStarterBank();
  for (let expectedCount = 80; expectedCount <= 500; expectedCount++) {
    const { diagnostics } = analyzeSequenceOutputs(
      { protocol: "adaptive128-v2", outputs: [{ expectedCount, text: "1" }] },
      bank,
    );
    const minimum = diagnostics[0]!.minimumNumbers;
    expect(minimum).toBeGreaterThanOrEqual(80);
    expect(minimum * 100).toBeGreaterThanOrEqual(expectedCount * 55);
    expect(minimum === 80 || (minimum - 1) * 100 < expectedCount * 55).toBe(
      true,
    );
  }
});
