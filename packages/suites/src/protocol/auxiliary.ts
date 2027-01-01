import type { AssertionResult, ProtocolId } from "@llmcheck/spec";
import {
  callBatchesListProbe,
  callFilesLifecycle,
  callModeration,
  callRerank,
} from "@llmcheck/protocols";
import { probeSignal } from "../helpers/raw-client.ts";
import {
  deriveStatusFromAssertions,
  type SuiteCaseDefinition,
} from "../types.ts";

/**
 * Auxiliary OpenAI-compatible API surface probes (/v1/moderations, /v1/rerank,
 * /v1/files upload->get->delete lifecycle, and /v1/batches list).
 */
export function buildAuxiliaryEndpointsCase(params: {
  protocol: ProtocolId;
  model: string;
}): SuiteCaseDefinition {
  return {
    suiteId: "protocol",
    caseId: "protocol.auxiliary_endpoints",
    title:
      "[auxiliary] Auxiliary API endpoints (/v1/moderations, /v1/rerank, /v1/files, /v1/batches)",
    protocol: params.protocol,
    driver: "raw",
    model: params.model,
    estimatedTokens: 100,
    run: async (ctx) => {
      const opts = ctx.plan.protocolOptions;
      const mod = await callModeration({
        baseUrl: ctx.proxyBaseUrl,
        apiKey: ctx.apiKey,
        model: opts?.moderationModel,
        input: "LLMCheck API gateway health verification message.",
        authScheme: ctx.authScheme,
        signal: probeSignal(ctx),
      });

      const rerank = await callRerank({
        baseUrl: ctx.proxyBaseUrl,
        apiKey: ctx.apiKey,
        model: opts?.rerankModel,
        query: "TypeScript static type checker",
        documents: [
          "Tropical mango smoothie recipe with coconut milk",
          "TypeScript compiler static type checking for JavaScript",
          "Weather forecast for mountain hiking trails",
        ],
        authScheme: ctx.authScheme,
        signal: probeSignal(ctx),
      });
      const rerankTopRelevant =
        rerank.ok &&
        rerank.results.length > 0 &&
        rerank.results
          .slice()
          .sort((a, b) => b.relevanceScore - a.relevanceScore)[0]?.index === 1;

      const files = await callFilesLifecycle({
        baseUrl: ctx.proxyBaseUrl,
        apiKey: ctx.apiKey,
        authScheme: ctx.authScheme,
        signal: probeSignal(ctx),
      });

      const batches = await callBatchesListProbe({
        baseUrl: ctx.proxyBaseUrl,
        apiKey: ctx.apiKey,
        authScheme: ctx.authScheme,
        signal: probeSignal(ctx),
      });

      const assertions: AssertionResult[] = [
        {
          id: "aux_moderations",
          ruleId: "LC-AUX-001",
          name: "Moderation endpoint (/v1/moderations) returns valid flagged & categories schema",
          passed: mod.ok && mod.flagged === false,
          severity: mod.statusCode >= 500 ? "error" : "warning",
          expected: "HTTP 200 with flagged=false and categories object",
          actual: `HTTP ${mod.statusCode}, flagged=${String(mod.flagged)}, categories=${mod.hasCategories}`,
          message:
            mod.ok && mod.flagged === false
              ? `Moderations verified in ${Math.round(mod.latencyMs)}ms`
              : `Moderations returned HTTP ${mod.statusCode} (flagged=${String(mod.flagged)})`,
        },
        {
          id: "aux_rerank",
          ruleId: "LC-AUX-001",
          name: "Rerank endpoint (/v1/rerank) ranks semantically relevant document first",
          passed: rerankTopRelevant,
          severity: rerank.statusCode >= 500 ? "error" : "warning",
          expected: "HTTP 200 with document index 1 ranked highest",
          actual: `HTTP ${rerank.statusCode}, results=${JSON.stringify(rerank.results.slice(0, 3))}`,
          message: rerankTopRelevant
            ? `Rerank verified in ${Math.round(rerank.latencyMs)}ms`
            : `Rerank returned HTTP ${rerank.statusCode} (${rerank.results.length} results)`,
        },
        {
          id: "aux_files_lifecycle",
          ruleId: "LC-AUX-001",
          name: "Files API (/v1/files) upload -> retrieve -> delete lifecycle succeeds",
          passed: files.ok,
          severity:
            files.uploadStatus >= 500 ||
            (files.retrieveStatus ?? 0) >= 500 ||
            (files.deleteStatus ?? 0) >= 500
              ? "error"
              : "warning",
          expected: "upload 2xx + retrieve 2xx + delete 2xx",
          actual: `upload=${files.uploadStatus}, get=${files.retrieveStatus ?? "n/a"}, del=${files.deleteStatus ?? "n/a"}`,
          message: files.ok
            ? `Files API lifecycle verified (${files.fileId}) in ${Math.round(files.latencyMs)}ms`
            : `Files API lifecycle incomplete (upload=${files.uploadStatus}, get=${files.retrieveStatus ?? "n/a"}, del=${files.deleteStatus ?? "n/a"})`,
        },
        {
          id: "aux_batches_list",
          ruleId: "LC-AUX-001",
          name: "Batch API (/v1/batches) list endpoint reachable with valid schema",
          passed: batches.ok,
          severity: batches.statusCode >= 500 ? "error" : "warning",
          expected: "HTTP 200 with data array",
          actual: `HTTP ${batches.statusCode}, count=${batches.count}`,
          message: batches.ok
            ? `Batch API list verified (${batches.count} item(s)) in ${Math.round(batches.latencyMs)}ms`
            : `Batch API list returned HTTP ${batches.statusCode}`,
        },
      ];

      return {
        status: deriveStatusFromAssertions(assertions),
        ruleId: "LC-AUX-001",
        assertions,
        metrics: {
          moderationStatus: mod.statusCode,
          rerankStatus: rerank.statusCode,
          rerankTopRelevant,
          filesUploadStatus: files.uploadStatus,
          filesDeleteStatus: files.deleteStatus,
          batchesStatus: batches.statusCode,
        },
      };
    },
  };
}
