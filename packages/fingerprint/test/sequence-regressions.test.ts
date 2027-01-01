import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { describe, expect, test } from "bun:test";
import type {
  NormalizedRequest,
  NormalizedResponse,
} from "@llmcheck/protocols";
import {
  MODEL_TIER_TOKENS,
  clearActiveRuntimeCache,
  encodeSharedDetectorV2,
  generateArchetypeSequence,
  getDetectorBankStatus,
  isTierCrossingRemainder,
  kNearestMeanSqDist,
  loadActiveDetectorRuntime,
  matchTierSafePrefix,
  matchesClaimedModelName,
  normalizeModelSlug,
  round4,
  runAdaptiveSequenceProbes,
  runDeepContextSequenceSwap,
  summarizeQuantizationAnswers,
  syncDetectorBank,
  trainSequenceDetectorBank,
  wilsonCi95,
  type SharedDetectorV2Artifact,
  type SharedV2BundleManifest,
} from "../src/index.ts";

function buildMinimalLmfpdFixture(): {
  bundle: SharedV2BundleManifest;
  part0: Uint8Array<ArrayBuffer>;
  decompressedSha: string;
} {
  const modelIds = ["claude-opus-5.6", "gpt-6.3-astra"];
  const archetypes = ["claude-opus-4-6", "gpt-5"];
  const rawSeqs = archetypes.map((arch, mIdx) =>
    Array.from({ length: 6 }, (_, r) =>
      generateArchetypeSequence(arch, 128, 0x31000 + mIdx * 97 + r * 23),
    ),
  );
  const trainedV1 = trainSequenceDetectorBank(
    modelIds.map((id, idx) => ({
      modelId: id,
      family: id.split("-")[0]!,
      source: "synced-open" as const,
      sequences: rawSeqs[idx]!,
    })),
    { bankSource: "synced-open", version: "lmfpd-single-fetch" },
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
    source_run: "single-fetch-test",
    base_sha256: "1".repeat(64),
    source_reference_sha256: "2".repeat(64),
    bank_built_at: "2026-12-27T08:59:18.383Z",
    model_ids: modelIds,
    response_counts: modelIds.map(() => 6),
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
  const part0 = new Uint8Array(zstdCompressSync(rawBin));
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
        parts: ["shared.zst.000"],
        bytes: rawBin.byteLength,
        sha256: decompressedSha,
      },
    },
  };
  return { bundle, part0, decompressedSha };
}

describe("@llmcheck/fingerprint sequence detector & bank sync regressions", () => {
  test("syncDetectorBank with explicit lmfpd-data-v1 bundle.json URL fetches bundle.json strictly once", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "rp-t4-single-fetch-"));
    clearActiveRuntimeCache();
    try {
      const { bundle, part0, decompressedSha } = buildMinimalLmfpdFixture();
      const fetchedUrls: string[] = [];

      const mockFetcher = (async (url: string | URL) => {
        const s = String(url);
        fetchedUrls.push(s);
        if (s.endsWith("bundle.json")) {
          return Response.json(bundle);
        }
        if (s.endsWith("chunks/shared.zst.000")) {
          return new Response(part0, { status: 200 });
        }
        return new Response("not found", { status: 404 });
      }) as unknown as typeof fetch;

      const synced = await syncDetectorBank({
        manifestUrl: "https://cdn.example.com/lmfpd-data/bundle.json",
        dataDir: tmpDir,
        fetcher: mockFetcher,
      });

      expect(synced.sha256).toBe(decompressedSha);
      expect(synced.modelCount).toBe(2);
      expect(getDetectorBankStatus(tmpDir)).toMatchObject({
        source: "synced-open",
        modelCount: 2,
      });
      const bundleFetchCount = fetchedUrls.filter((u) =>
        u.endsWith("bundle.json"),
      ).length;
      expect(bundleFetchCount).toBe(1);

      // Directory-style explicit manifestUrl should also fetch bundle.json strictly once
      fetchedUrls.length = 0;
      const syncedDir = await syncDetectorBank({
        manifestUrl: "https://cdn.example.com/lmfpd-data/",
        dataDir: tmpDir,
        fetcher: mockFetcher,
      });
      expect(syncedDir.sha256).toBe(decompressedSha);
      expect(fetchedUrls.filter((u) => u.endsWith("bundle.json")).length).toBe(
        1,
      );

      // Reject a mismatched explicit bundle without replacing the last good cache.
      const badFetcher = (async (url: string | URL) => {
        if (!String(url).endsWith("bundle.json")) return mockFetcher(url);
        return Response.json({
          ...bundle,
          files: {
            "shared_detector.bin": {
              ...bundle.files?.["shared_detector.bin"],
              sha256: "f".repeat(64),
            },
          },
        });
      }) as unknown as typeof fetch;
      await expect(
        syncDetectorBank({
          manifestUrl: "https://cdn.example.com/lmfpd-data/bundle.json",
          dataDir: tmpDir,
          fetcher: badFetcher,
        }),
      ).rejects.toThrow("SHA-256 mismatch");
      clearActiveRuntimeCache();
      expect(loadActiveDetectorRuntime(tmpDir).sharedV2?.sha256).toBe(
        decompressedSha,
      );
    } finally {
      clearActiveRuntimeCache();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("model-identity unifies tier vocabulary, slug normalization, and tier-safe prefix matching", () => {
    // Union of all previously-diverged tier vocabularies
    for (const token of [
      "mini",
      "nano",
      "lite",
      "flash",
      "flashx",
      "haiku",
      "sonnet",
      "opus",
      "fable",
      "pro",
      "ultra",
      "max",
      "plus",
      "turbo",
      "small",
      "medium",
      "large",
      "micro",
      "sol",
      "luna",
      "terra",
      "astra",
      "neon",
      "carbon",
      "argon",
      "hydrogen",
      "helium",
      "fast",
      "codex",
      "reasoner",
    ]) {
      expect(MODEL_TIER_TOKENS.has(token)).toBe(true);
      // A snapshot suffix must not hide a different tier.
      const base = "gpt-5";
      const tier = `${base}-${token}`;
      for (const query of [
        `${tier}-20260501`,
        `${base}-preview-${token.toUpperCase()}`,
        `${base}:preview-v2.${token}`,
      ]) {
        expect(matchesClaimedModelName(query, base), query).toBe(false);
        expect(matchesClaimedModelName(base, query), query).toBe(false);
        expect(
          matchTierSafePrefix(query, [base], (id) => [id]),
          query,
        ).toBeUndefined();
      }
      expect(matchesClaimedModelName(`${tier}-20260501`, tier)).toBe(true);
    }

    expect(normalizeModelSlug("anthropic/claude-opus-5-6-20261201")).toBe(
      "claude-opus-5.6",
    );
    expect(normalizeModelSlug("openai/gpt-5-3-2026-12-01:thinking")).toBe(
      "gpt-5.3",
    );
    expect(normalizeModelSlug("google/gemini-3-pro:latest")).toBe(
      "gemini-3-pro",
    );
    expect(normalizeModelSlug("claude-opus-4-6-1")).toBe("claude-opus-4.6.1");

    expect(isTierCrossingRemainder("mini-20260501")).toBe(true);
    expect(isTierCrossingRemainder("preview.fast")).toBe(true);
    expect(isTierCrossingRemainder("codex")).toBe(true);
    expect(isTierCrossingRemainder("20260501")).toBe(false);
    expect(isTierCrossingRemainder("preview-v2")).toBe(false);

    // Snapshot & dot/hyphen equivalence allowed; cross-tier and cross-date rejected
    expect(matchesClaimedModelName("claude-opus-4.6", "claude-opus-4-6")).toBe(
      true,
    );
    expect(matchesClaimedModelName("gpt-5-20260501", "gpt-5")).toBe(true);
    expect(matchesClaimedModelName("gpt-5-20260501", "gpt-5-20260601")).toBe(
      false,
    );
    expect(matchesClaimedModelName("gpt-5-mini", "gpt-5")).toBe(false);
    expect(matchesClaimedModelName("gpt-5-preview-codex", "gpt-5")).toBe(false);
    expect(
      matchesClaimedModelName(
        "claude-opus-5-6-preview-fast",
        "claude-opus-5-6",
      ),
    ).toBe(false);

    // Longest delimiter-bounded tier-safe prefix matching
    const entries = [{ id: "gpt-5" }, { id: "gpt-5-mini" }, { id: "gpt-5.3" }];
    expect(
      matchTierSafePrefix("gpt-5-mini-20260501", entries, (e) => [e.id])?.id,
    ).toBe("gpt-5-mini");
    expect(
      matchTierSafePrefix("gpt-5-20260501", entries, (e) => [e.id])?.id,
    ).toBe("gpt-5");
    expect(
      matchTierSafePrefix("gpt-5-nano", entries, (e) => [e.id]),
    ).toBeUndefined();
    expect(
      matchTierSafePrefix("gpt-5.3-codex", entries, (e) => [e.id], {
        normalize: normalizeModelSlug,
        allowDotDelimiter: true,
      }),
    ).toBeUndefined();
  });

  test("Wilson intervals move monotonically and mirror when successes and failures are exchanged", () => {
    for (let n = 1; n <= 32; n++) {
      let previous: [number, number] = [0, 0];
      for (let k = 0; k <= n; k++) {
        const [lo, hi] = wilsonCi95(k, n);
        const [mirrorLo, mirrorHi] = wilsonCi95(n - k, n);
        expect(lo).toBeGreaterThanOrEqual(previous[0]);
        expect(hi).toBeGreaterThanOrEqual(previous[1]);
        expect(lo).toBeLessThanOrEqual(k / n);
        expect(hi).toBeGreaterThanOrEqual(k / n);
        expect(lo + mirrorHi).toBeCloseTo(1, 4);
        expect(hi + mirrorLo).toBeCloseTo(1, 4);
        previous = [lo, hi];
      }
    }
  });

  test("wilsonCi95, round4, kNearestMeanSqDist, and summarizeQuantizationAnswers match exact expected math", () => {
    // round4 normalizes -0 to +0
    expect(Object.is(round4(-0.00001), 0)).toBe(true);
    expect(round4(0.12346)).toBe(0.1235);

    // wilsonCi95 exact analytic values
    expect(wilsonCi95(0, 0)).toEqual([0, 0]);
    expect(wilsonCi95(5, 0)).toEqual([0, 0]);
    expect(wilsonCi95(Number.NaN, 10)[0]).toBe(0);

    // Symmetric 50% (5/10): z = 1.959964, z^2 = 3.84145888
    // center = 0.5, margin = (1.959964 * sqrt((0.25 + 0.09603647)/10)) / 1.38414588 = 0.2634
    const ciHalf = wilsonCi95(5, 10);
    expect(ciHalf).toEqual([0.2366, 0.7634]);
    expect(round4(ciHalf[0] + ciHalf[1])).toBe(1);

    // Boundary 0/10 and 10/10
    const ciZero = wilsonCi95(0, 10);
    expect(ciZero[0]).toBe(0);
    expect(ciZero[1]).toBe(0.2775);

    const ciFull = wilsonCi95(10, 10);
    expect(ciFull[0]).toBe(0.7225);
    expect(ciFull[1]).toBe(1);

    // Monotonicity: larger sample tightens interval
    const ciSmall = wilsonCi95(8, 10);
    const ciLarge = wilsonCi95(80, 100);
    expect(ciLarge[1] - ciLarge[0]).toBeLessThan(ciSmall[1] - ciSmall[0]);

    // kNearestMeanSqDist with and without precomputed ref norms
    const refs = [
      [0, 0],
      [1, 0],
      [3, 4],
    ];
    const refNorms = refs.map((r) => r[0]! * r[0]! + r[1]! * r[1]!);
    expect(kNearestMeanSqDist([0, 0], refs, 2)).toBe(0.5);
    expect(kNearestMeanSqDist([0, 0], refs, 2, refNorms)).toBe(0.5);
    expect(kNearestMeanSqDist([0, 0], [], 7)).toBe(10);

    // summarizeQuantizationAnswers canonicalizes case & whitespace consistently
    const qSum = summarizeQuantizationAnswers([
      "  Dijkstra ",
      "dijkstra",
      "DIJKSTRA\n",
    ]);
    expect(qSum.determinismRate).toBe(1);
    expect(qSum.distinctOutputs).toBe(1);
    expect(qSum.modalAnswer).toBe("  Dijkstra ");
  });

  test("runDeepContextSequenceSwap and runAdaptiveSequenceProbes execute cleanly with shared sequence infrastructure", async () => {
    const trained = trainSequenceDetectorBank(
      [
        {
          modelId: "model-opus-real",
          family: "anthropic",
          source: "synced-open",
          sequences: [1, 2, 3, 4, 5, 6].map((i) =>
            generateArchetypeSequence("claude-opus-4-6", 128, 0x1100 + i * 19),
          ),
        },
        {
          modelId: "model-qwen-real",
          family: "qwen",
          source: "synced-open",
          sequences: [1, 2, 3, 4, 5, 6].map((i) =>
            generateArchetypeSequence("qwen-3-max", 128, 0x2200 + i * 19),
          ),
        },
      ],
      { bankSource: "synced-open", version: "swap-test-v1" },
    );

    let seqCall = 0;
    const makeResp = (
      req: NormalizedRequest,
      arch: string,
    ): NormalizedResponse => {
      seqCall += 1;
      return {
        protocol: req.protocol,
        statusCode: 200,
        ok: true,
        text: JSON.stringify(
          generateArchetypeSequence(arch, 128, 0x9000 + seqCall * 31),
        ),
        toolCalls: [],
        usage: { inputTokens: 30, outputTokens: 160 },
        rawBodyText: "",
        headers: {},
        totalMs: 5,
        aborted: false,
      };
    };

    // Deep-context swap: claimed model-opus-real, but deep context replies as model-qwen-real
    const swap = await runDeepContextSequenceSwap({
      protocol: "openai-chat",
      claimedModel: "model-opus-real",
      deepPrefixMessages: [
        { role: "user", content: "Long archive..." },
        { role: "assistant", content: "Understood." },
      ],
      sequenceBank: trained,
      send: async (req) => makeResp(req, "qwen-3-max"),
    });
    expect(swap.evaluated).toBe(true);
    expect(swap.swapDetected).toBe(true);
    expect(swap.isHardSwap).toBe(true);
    expect(swap.reason).toBe("real_bank_switch");
    expect(swap.deepTop1).toBe("model-qwen-real");

    // Shared adaptive runner: forceThirdProbe triggers 3 replies and verified_genuine
    const probeRun = await runAdaptiveSequenceProbes({
      protocol: "openai-chat",
      claimedModel: "model-opus-real",
      forceThirdProbe: true,
      sequenceBank: trained,
      send: async (req) => makeResp(req, "claude-opus-4-6"),
    });
    expect(probeRun.outputs.length).toBe(3);
    expect(probeRun.analysis.decision).toBe("ranked");
    expect(probeRun.analysis.primaryCandidates[0]?.modelId).toBe(
      "model-opus-real",
    );
    expect(probeRun.analysis.verdict).toBe("verified_genuine");
  });

  test("symptom: reasoning-by-default model exhausts maxTokens on thinkingText and returns empty text with finishReason=length", async () => {
    const trained = trainSequenceDetectorBank(
      [
        {
          modelId: "deepseek-flash",
          family: "deepseek",
          source: "synced-open",
          sequences: [1, 2, 3, 4, 5, 6].map((i) =>
            generateArchetypeSequence("deepseek-r1", 300, 0x2100 + i * 19),
          ),
        },
        {
          modelId: "model-other",
          family: "openai",
          source: "synced-open",
          sequences: [1, 2, 3, 4, 5, 6].map((i) =>
            generateArchetypeSequence("gpt-5", 300, 0x3100 + i * 19),
          ),
        },
      ],
      { bankSource: "synced-open", version: "reasoning-retry-v1" },
    );

    const seenMaxTokens: number[] = [];
    let callIdx = 0;
    const run = await runAdaptiveSequenceProbes({
      protocol: "openai-chat",
      claimedModel: "deepseek-flash",
      sequenceProtocol: "multilingual-random-v1",
      longMaxTokens: 3000,
      recordEmptyTextErrors: true,
      sequenceBank: trained,
      send: async (req) => {
        callIdx += 1;
        seenMaxTokens.push(req.maxTokens ?? 0);
        if ((req.maxTokens ?? 0) <= 3000) {
          return {
            protocol: req.protocol,
            statusCode: 200,
            ok: true,
            text: "",
            thinkingText: "x".repeat(7791),
            finishReason: "length",
            toolCalls: [],
            usage: { inputTokens: 80, outputTokens: 3000 },
            rawBodyText: "",
            headers: {},
            totalMs: 10,
            aborted: false,
          };
        }
        return {
          protocol: req.protocol,
          statusCode: 200,
          ok: true,
          text: JSON.stringify(
            generateArchetypeSequence(
              "deepseek-r1",
              300,
              0x7000 + callIdx * 17,
            ),
          ),
          thinkingText: "brief thinking",
          finishReason: "stop",
          toolCalls: [],
          usage: { inputTokens: 80, outputTokens: 4500 },
          rawBodyText: "",
          headers: {},
          totalMs: 12,
          aborted: false,
        };
      },
    });

    expect(run.probeErrors).toEqual([]);
    expect(run.outputs.length).toBeGreaterThanOrEqual(2);
    expect(seenMaxTokens[0]).toBe(3000);
    expect(seenMaxTokens[1]).toBeGreaterThanOrEqual(12000);
    expect(seenMaxTokens[2]).toBe(seenMaxTokens[1]);

    let emptyStopCalls = 0;
    const noRetry = await runAdaptiveSequenceProbes({
      protocol: "openai-chat",
      claimedModel: "deepseek-flash",
      sequenceProtocol: "multilingual-random-v1",
      longMaxTokens: 3000,
      recordEmptyTextErrors: true,
      sequenceBank: trained,
      send: async (req) => {
        emptyStopCalls += 1;
        return {
          protocol: req.protocol,
          statusCode: 200,
          ok: true,
          text: "",
          finishReason: "stop",
          toolCalls: [],
          usage: { inputTokens: 80, outputTokens: 0 },
          rawBodyText: "",
          headers: {},
          totalMs: 5,
          aborted: false,
        };
      },
    });
    expect(emptyStopCalls).toBe(2);
    expect(noRetry.probeErrors.length).toBe(2);
  });
});

test("a cancelled model observes sequence and companion rejections in any completion order", async () => {
  const dir = mkdtempSync(join(tmpdir(), "llmcheck-parallel-abort-"));
  try {
    for (const first of [0, 1, 2]) {
      const ac = new AbortController();
      const gates = Array.from({ length: 3 }, () =>
        Promise.withResolvers<never>(),
      );
      const started = Promise.withResolvers<void>();
      let calls = 0;
      const result = runAdaptiveSequenceProbes({
        protocol: "openai-chat",
        claimedModel: "fixture",
        dataDir: dir,
        includeAbilityQuickCheck: true,
        signal: ac.signal,
        send: () => {
          const gate = gates[calls++]!;
          if (calls === gates.length) started.resolve();
          return gate.promise;
        },
      });
      const done = result.catch((e) => e);
      await started.promise;
      ac.abort();
      gates[first]!.reject(ac.signal.reason);
      await Bun.sleep(0);
      for (const gate of gates) gate.reject(ac.signal.reason);
      expect(await done).toBe(ac.signal.reason);
      expect(calls).toBe(3);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
