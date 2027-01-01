import type { AssertionResult, ProtocolId } from "@llmcheck/spec";
import { callEmbeddings, cosineSimilarity, l2Norm } from "@llmcheck/protocols";
import { probeSignal } from "./helpers/raw-client.ts";
import {
  deriveStatusFromAssertions,
  type SuiteCaseDefinition,
} from "./types.ts";

export function buildEmbeddingsSuiteCases(params: {
  protocol: ProtocolId;
  embeddingModel: string;
}): SuiteCaseDefinition[] {
  const { protocol, embeddingModel } = params;
  const isGemini = protocol === "gemini-generate";
  return [
    {
      suiteId: "embeddings",
      caseId: isGemini
        ? "embeddings.gemini-generate.vector_integrity"
        : "embeddings.vector_integrity",
      title: isGemini
        ? "[gemini-generate/embeddings] Gemini batchEmbedContents dimensions, L2 norm & semantic margin"
        : "[embeddings] Vector dimensions, L2 norm, batch order & semantic margin",
      protocol,
      driver: "raw",
      model: embeddingModel,
      estimatedTokens: 60,
      run: async (ctx) => {
        const inputs = [
          "TypeScript static compiler type checking",
          "Static type verification in TypeScript",
          "Tropical banana mango smoothie recipe",
        ];
        const res = await callEmbeddings({
          baseUrl: ctx.proxyBaseUrl,
          apiKey: ctx.apiKey,
          protocol: ctx.protocol,
          authScheme: ctx.authScheme,
          model: embeddingModel,
          input: inputs,
          signal: probeSignal(ctx),
        });
        ctx.recordUsage?.(embeddingModel, res.usage);

        const dims = res.vectors.map((v) => v.length);
        const uniformDims =
          res.vectors.length === 3 &&
          dims[0]! > 0 &&
          dims.every((d) => d === dims[0]);
        const norms = res.vectors.map(
          (v) => Math.round(l2Norm(v) * 1000) / 1000,
        );
        const allNonZeroNorm =
          norms.length === 3 &&
          norms.every((n) => n > 0.01 && Number.isFinite(n));
        const orderPreserved =
          res.indices.length === 3 &&
          res.indices[0] === 0 &&
          res.indices[1] === 1 &&
          res.indices[2] === 2;

        const simClose = uniformDims
          ? cosineSimilarity(res.vectors[0]!, res.vectors[1]!)
          : 0;
        const simFar = uniformDims
          ? cosineSimilarity(res.vectors[0]!, res.vectors[2]!)
          : 0;
        const semanticMarginOk = uniformDims && simClose > simFar;

        const assertions: AssertionResult[] = [
          {
            id: "embeddings_http_ok",
            ruleId: "LC-EMB-001",
            name: "Embeddings endpoint returned HTTP 200 with 3 vectors",
            passed: res.ok && res.vectors.length === 3,
            severity: "critical",
            formula: "status == 200 && vectors.length == 3",
            threshold: "3 vectors",
            observedValue: res.vectors.length,
            expected: "HTTP 200 + 3 vectors",
            actual: `HTTP ${res.statusCode}, vectors=${res.vectors.length}`,
            message:
              res.ok && res.vectors.length === 3
                ? `Received 3 embeddings in ${Math.round(res.latencyMs)}ms`
                : `Embeddings failed (HTTP ${res.statusCode}, count=${res.vectors.length})`,
          },
          {
            id: "embeddings_dimensions_and_norm",
            ruleId: "LC-EMB-001",
            name: "Uniform non-zero vector dimensionality & valid L2 norms",
            passed: uniformDims && allNonZeroNorm && orderPreserved,
            severity: "critical",
            formula:
              "all(dim == dim[0] > 0) && all(L2 > 0) && indices == [0,1,2]",
            threshold: "uniform dim > 0",
            observedValue: dims.join(","),
            expected: "3 equal-dimension non-zero vectors in [0,1,2] order",
            actual: `dims=[${dims.join(",")}], norms=[${norms.join(",")}], idx=[${res.indices.join(",")}]`,
            message:
              uniformDims && allNonZeroNorm && orderPreserved
                ? `Verified dim=${dims[0]}, L2 norms=[${norms.join(", ")}], order=[0,1,2]`
                : `Corrupt embedding batch: dims=[${dims.join(",")}], norms=[${norms.join(",")}], indices=[${res.indices.join(",")}]`,
          },
          {
            id: "embeddings_semantic_margin",
            ruleId: "LC-EMB-001",
            name: "Semantic similarity margin: cos(near-synonyms) > cos(unrelated)",
            passed: semanticMarginOk,
            severity: "error",
            formula: "cos(v0, v1) > cos(v0, v2)",
            threshold: "simClose > simFar",
            observedValue: `${simClose} vs ${simFar}`,
            expected: "cos(TS, TS-verify) > cos(TS, smoothie)",
            actual: `simClose=${simClose}, simFar=${simFar}`,
            message: semanticMarginOk
              ? `Semantic ordering preserved (simClose=${simClose} > simFar=${simFar})`
              : `Semantic vectors failed similarity margin (simClose=${simClose} <= simFar=${simFar})`,
          },
        ];

        return {
          status: deriveStatusFromAssertions(assertions),
          ruleId: "LC-EMB-001",
          assertions,
          usage: res.usage,
          metrics: {
            dimensions: dims[0] ?? 0,
            norms,
            simClose,
            simFar,
            latencyMs: Math.round(res.latencyMs),
          },
        };
      },
    },
  ];
}
