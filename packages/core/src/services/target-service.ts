import { callModelsList } from "@llmcheck/protocols";
import {
  DiscoverySchema,
  LLMCheckError,
  TargetCreateInputSchema,
  TargetUpdateInputSchema,
  type TargetUpdateInput,
  type TargetCreateInput,
  type TargetRecord,
  type TargetSummary,
} from "@llmcheck/spec";
import {
  redactHeaders,
  redactQueryParams,
  redactSecretsInText,
  redactUrl,
} from "@llmcheck/wire-proxy";
import type { RelayStore } from "../storage/interfaces.ts";
import type { ProxySessionManager } from "./proxy-session.ts";

const MODEL_DISCOVERY_TIMEOUT_MS = 15_000;

export interface TargetServiceOptions {
  readonly store: Pick<
    RelayStore,
    "upsertTarget" | "updateTarget" | "listTargets" | "deleteTarget"
  >;
  readonly proxySession: ProxySessionManager;
  readonly allowEnvRefs: boolean;
  readonly onTargetDeleted: () => void;
}

function toTargetSummary(record: TargetRecord): TargetSummary {
  const { apiKeyRef: _omit, ...summary } = record;
  return {
    ...summary,
    baseUrl: redactUrl(summary.baseUrl),
    headers: redactHeaders(summary.headers),
    queryParams: redactQueryParams(summary.queryParams ?? {}),
  };
}

export class TargetService {
  private readonly store: TargetServiceOptions["store"];
  private readonly proxySession: ProxySessionManager;
  private readonly allowEnvRefs: boolean;
  private readonly onTargetDeleted: () => void;

  constructor(options: TargetServiceOptions) {
    this.store = options.store;
    this.proxySession = options.proxySession;
    this.allowEnvRefs = options.allowEnvRefs;
    this.onTargetDeleted = options.onTargetDeleted;
  }

  upsertTarget(
    input: TargetCreateInput,
    opts?: { allowEnvRefs?: boolean },
  ): TargetSummary {
    const parsed = TargetCreateInputSchema.parse(input);
    this.checkKey(parsed.apiKeyRef, opts?.allowEnvRefs);
    return toTargetSummary(this.store.upsertTarget(parsed));
  }

  updateTarget(
    id: string,
    patch: TargetUpdateInput,
    opts?: { allowEnvRefs?: boolean },
  ): TargetSummary {
    const parsed = TargetUpdateInputSchema.parse(patch);
    this.checkKey(parsed.apiKeyRef, opts?.allowEnvRefs);
    return toTargetSummary(this.store.updateTarget(id, parsed));
  }

  private checkKey(key?: string, allowEnv = this.allowEnvRefs) {
    if (key?.startsWith("env:") && !allowEnv) {
      throw new LLMCheckError(
        "VALIDATION_ERROR",
        "env:* API key references are disabled on remote endpoints; pass the raw key (stored AES-256-GCM encrypted) or configure the target locally",
      );
    }
  }

  listTargets(): TargetSummary[] {
    return this.store.listTargets().map(toTargetSummary);
  }

  deleteTarget(idOrName: string): boolean {
    const removed = this.store.deleteTarget(idOrName);
    if (removed) this.onTargetDeleted();
    return removed;
  }

  async discoverModels(
    raw: unknown,
    allowEnvRefs = false,
    signal?: AbortSignal,
  ): Promise<string[]> {
    const { connection, protocol } = DiscoverySchema.parse(raw);
    const deadline = AbortSignal.timeout(MODEL_DISCOVERY_TIMEOUT_MS);
    const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;

    return this.proxySession.withEphemeralRoute(
      {
        runIdPrefix: "catalog",
        caseId: "catalog",
        protocol,
        connection,
        resolveOptions: { allowEnvRefs },
        captureExchanges: false,
        reserveSlot: false,
        signal: combined,
      },
      async ({ proxyBaseUrl, conn, knownSecrets }) => {
        try {
          const result = await callModelsList({
            baseUrl: proxyBaseUrl,
            apiKey: conn.apiKey,
            protocol,
            authScheme: conn.authOverrides[protocol],
            signal: combined,
          });
          if (!result.ok) {
            throw new LLMCheckError(
              "UPSTREAM_ERROR",
              `Model catalog HTTP ${result.statusCode}`,
            );
          }
          const ids = result.modelIds
            .map((id) => id.trim())
            .filter(
              (id) =>
                id.length > 0 &&
                id.length <= 256 &&
                redactSecretsInText(id, knownSecrets) === id,
            );
          if (!ids.length) {
            throw new LLMCheckError(
              "UPSTREAM_ERROR",
              "No usable models in this catalog",
            );
          }
          return [...new Set(ids)].sort();
        } catch (e) {
          if (e instanceof LLMCheckError) throw e;
          throw new LLMCheckError(
            "NETWORK_ERROR",
            combined.aborted
              ? "Catalog lookup stopped or timed out"
              : "Model catalog unavailable",
          );
        }
      },
    );
  }
}
