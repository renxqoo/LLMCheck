export type RequestBodyRewriter = (
  bytes: Uint8Array<ArrayBuffer>,
  url: string,
) => Uint8Array<ArrayBuffer> | Response;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function outputLimitConflictResponse(): Response {
  return Response.json(
    {
      error: {
        code: "output_limit_conflict",
        message:
          "Output ceiling conflicts with the protocol or thinking budget",
      },
    },
    { status: 400 },
  );
}

/**
 * Transitional helper that caps output tokens on known LLM JSON endpoints.
 * Used automatically when a route specifies `maxOutputTokens` without an
 * explicit `rewriteRequestBody` hook.
 */
export function createMaxOutputTokensRewriter(
  limit: number,
): RequestBodyRewriter {
  return (
    bytes: Uint8Array<ArrayBuffer>,
    url: string,
  ): Uint8Array<ArrayBuffer> | Response => {
    if (!Number.isSafeInteger(limit) || limit < 1 || !bytes.length) {
      return bytes;
    }
    const path = new URL(url).pathname;
    const isChat = path.endsWith("/chat/completions");
    const isMessages = path.endsWith("/messages");
    const isResponses = path.endsWith("/responses");
    const isGemini = /:(?:streamGenerateContent|generateContent)$/.test(path);
    if (!isChat && !isMessages && !isResponses && !isGemini) return bytes;

    try {
      const parsed: unknown = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      );
      if (!isPlainRecord(parsed)) return bytes;

      let target: Record<string, unknown> = parsed;
      if (isGemini) {
        if ("generationConfig" in parsed && "generation_config" in parsed) {
          return outputLimitConflictResponse();
        }
        const rawTarget =
          parsed.generation_config ?? (parsed.generationConfig ??= {});
        if (!isPlainRecord(rawTarget)) return outputLimitConflictResponse();
        target = rawTarget;
        if ("max_output_tokens" in target && "maxOutputTokens" in target) {
          return outputLimitConflictResponse();
        }
      }

      if (
        isChat &&
        "max_completion_tokens" in parsed &&
        "max_tokens" in parsed
      ) {
        return outputLimitConflictResponse();
      }

      const field = isGemini
        ? "max_output_tokens" in target
          ? "max_output_tokens"
          : "maxOutputTokens"
        : isResponses
          ? "max_output_tokens"
          : isChat && "max_completion_tokens" in parsed
            ? "max_completion_tokens"
            : "max_tokens";

      const existing = target[field];
      if (
        existing !== undefined &&
        (typeof existing !== "number" ||
          !Number.isSafeInteger(existing) ||
          existing <= 0)
      ) {
        return outputLimitConflictResponse();
      }

      const cap = Math.min(existing ?? limit, limit);
      if (isResponses && cap < 16) return outputLimitConflictResponse();

      if (
        isMessages &&
        isPlainRecord(parsed.thinking) &&
        parsed.thinking.type === "enabled"
      ) {
        if (cap <= 1024) return outputLimitConflictResponse();
        const budget = parsed.thinking.budget_tokens;
        if (
          typeof budget !== "number" ||
          !Number.isSafeInteger(budget) ||
          budget < 1024
        ) {
          return outputLimitConflictResponse();
        }
        parsed.thinking.budget_tokens = Math.min(budget, cap - 1);
      }

      target[field] = cap;
      return new TextEncoder().encode(JSON.stringify(parsed));
    } catch {
      // Preserve invalid payloads for negative protocol tests.
      return bytes;
    }
  };
}

export interface ResolvedBodyRewriter {
  readonly rewriter: RequestBodyRewriter;
  readonly jsonPostOnly: boolean;
}

export function resolveRequestBodyRewriter(route: {
  readonly rewriteRequestBody?: RequestBodyRewriter;
  readonly maxOutputTokens?: number;
}): ResolvedBodyRewriter | undefined {
  if (route.rewriteRequestBody) {
    return { rewriter: route.rewriteRequestBody, jsonPostOnly: false };
  }
  if (route.maxOutputTokens !== undefined) {
    return {
      rewriter: createMaxOutputTokensRewriter(route.maxOutputTokens),
      jsonPostOnly: true,
    };
  }
  return undefined;
}
