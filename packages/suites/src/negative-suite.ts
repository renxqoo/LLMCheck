import type {
  AssertionResult,
  ErrorDiagnostic,
  ProtocolId,
} from "@llmcheck/spec";
import { matchesClaimedModelName } from "@llmcheck/fingerprint";
import {
  callModelsList,
  diagnoseResponseIssue,
  executeRawProtocolPayload,
  parseRateLimitHeaders,
  type NormalizedResponse,
} from "@llmcheck/protocols";
import { probeSignal, sendRaw } from "./helpers/raw-client.ts";
import {
  deriveStatusFromAssertions,
  type SuiteCaseDefinition,
} from "./types.ts";

export function buildNegativeSuiteCases(params: {
  protocol: ProtocolId;
  model: string;
}): SuiteCaseDefinition[] {
  const { protocol, model } = params;
  return [
    {
      suiteId: "negative",
      caseId: `negative.${protocol}.error_semantics`,
      title: `[${protocol}] Negative error semantics (401 auth / 404 model / 400 param)`,
      protocol,
      driver: "raw",
      model,
      estimatedTokens: 60,
      run: async (ctx) => {
        // 1. Deliberately invalid API key -> expect 401/403 (never 200 or 5xx)
        const badKeyResp = await sendRaw(
          ctx,
          {
            messages: [{ role: "user", content: "ping" }],
            maxTokens: 16,
          },
          {
            apiKey: "sk-llmcheck-invalid-key-000",
            timeoutMs: 20_000,
            recordUsage: false,
          },
        );

        // 2. Deliberately nonexistent model -> expect 400/404 (never 200 or 5xx)
        const badModelResp = await sendRaw(
          ctx,
          {
            model: "llmcheck-nonexistent-model-404",
            messages: [{ role: "user", content: "ping" }],
            maxTokens: 16,
          },
          { timeoutMs: 20_000, recordUsage: false },
        );

        // 3. Invalid temperature parameter (99) -> expect 400/422 (warn if silently clamped with 200, error if 5xx)
        const badParamResp = await sendRaw(
          ctx,
          {
            messages: [{ role: "user", content: "ping" }],
            maxTokens: 16,
            temperature: 99,
          },
          { timeoutMs: 20_000, recordUsage: false },
        );

        const badKeyValid =
          badKeyResp.statusCode === 401 || badKeyResp.statusCode === 403;
        const badModelValid =
          badModelResp.statusCode === 400 || badModelResp.statusCode === 404;
        const badParamValid =
          badParamResp.statusCode === 400 || badParamResp.statusCode === 422;

        const diagnostics: ErrorDiagnostic[] = [];
        if (!badKeyValid && badKeyResp.diagnostic) {
          diagnostics.push(badKeyResp.diagnostic);
        }
        if (!badModelValid && badModelResp.diagnostic) {
          diagnostics.push(badModelResp.diagnostic);
        }
        if (!badParamValid && badParamResp.diagnostic) {
          diagnostics.push(badParamResp.diagnostic);
        }

        const assertions: AssertionResult[] = [
          {
            id: "invalid_key_401",
            ruleId: "LC-NEG-001",
            name: "Invalid API key rejected with HTTP 401/403",
            passed: badKeyValid,
            severity: "error",
            formula: "status in {401, 403}",
            threshold: "401 or 403",
            observedValue: badKeyResp.statusCode,
            expected: "HTTP 401 or 403",
            actual: `HTTP ${badKeyResp.statusCode}`,
            message: badKeyValid
              ? `Invalid key properly rejected with HTTP ${badKeyResp.statusCode}`
              : `Invalid key returned unexpected HTTP ${badKeyResp.statusCode} instead of 401/403`,
          },
          {
            id: "unknown_model_404",
            ruleId: "LC-NEG-001",
            name: "Unknown model ID rejected with HTTP 400/404 (not 200 or 5xx)",
            passed: badModelValid,
            severity: "error",
            formula: "status in {400, 404}",
            threshold: "400 or 404",
            observedValue: badModelResp.statusCode,
            expected: "HTTP 400 or 404",
            actual: `HTTP ${badModelResp.statusCode}`,
            message: badModelValid
              ? `Nonexistent model cleanly rejected with HTTP ${badModelResp.statusCode}`
              : `Nonexistent model returned HTTP ${badModelResp.statusCode} (breaks SDK error routing)`,
          },
          {
            id: "invalid_param_400",
            ruleId: "LC-NEG-001",
            name: "Out-of-range temperature=99 rejected with HTTP 400/422",
            passed: badParamValid,
            severity: badParamResp.statusCode >= 500 ? "error" : "warning",
            formula: "status in {400, 422}",
            threshold: "400 or 422",
            observedValue: badParamResp.statusCode,
            expected: "HTTP 400 or 422",
            actual: `HTTP ${badParamResp.statusCode}`,
            message: badParamValid
              ? `Invalid temperature rejected with HTTP ${badParamResp.statusCode}`
              : badParamResp.statusCode >= 500
                ? `Invalid temperature crashed relay with HTTP ${badParamResp.statusCode}`
                : `Relay silently accepted/clamped temperature=99 (HTTP ${badParamResp.statusCode})`,
          },
        ];

        return {
          status: deriveStatusFromAssertions(assertions),
          ruleId: "LC-NEG-001",
          assertions,
          diagnostics,
          metrics: {
            invalidKeyStatus: badKeyResp.statusCode,
            unknownModelStatus: badModelResp.statusCode,
            invalidParamStatus: badParamResp.statusCode,
          },
        };
      },
    },
    {
      suiteId: "negative",
      caseId: `negative.${protocol}.models_catalog`,
      title: `[${protocol}] Models catalog (/v1/models) reachability & consistency`,
      protocol,
      driver: "raw",
      model,
      estimatedTokens: 0,
      run: async (ctx) => {
        const res = await callModelsList({
          baseUrl: ctx.proxyBaseUrl,
          apiKey: ctx.apiKey,
          protocol: ctx.protocol,
          authScheme: ctx.authScheme,
          signal: probeSignal(ctx),
        });

        const advertised = res.modelIds.some((id) =>
          matchesClaimedModelName(id, ctx.model),
        );

        const assertions: AssertionResult[] = [
          {
            id: "models_endpoint_ok",
            ruleId: "LC-NEG-002",
            name: "Models catalog endpoint reachable and returns valid JSON list",
            passed: res.ok && res.modelIds.length > 0,
            severity: "warning",
            formula: "status == 200 && modelIds.length > 0",
            threshold: ">= 1 model",
            observedValue: res.modelIds.length,
            expected: "HTTP 200 with non-empty model list",
            actual: `HTTP ${res.statusCode}, count=${res.modelIds.length}`,
            message:
              res.ok && res.modelIds.length > 0
                ? `Catalog returned ${res.modelIds.length} model(s) in ${Math.round(res.latencyMs)}ms`
                : `Catalog endpoint returned HTTP ${res.statusCode} with ${res.modelIds.length} model(s)`,
          },
          {
            id: "claimed_model_listed",
            ruleId: "LC-NEG-002",
            name: `Target model "${ctx.model}" is advertised in models catalog`,
            passed: advertised,
            severity: "warning",
            expected: `"${ctx.model}" in catalog`,
            actual: advertised
              ? "present"
              : `missing (sample: ${res.modelIds.slice(0, 5).join(", ") || "empty"})`,
            message: advertised
              ? `Model "${ctx.model}" found in catalog`
              : `Model "${ctx.model}" not listed in catalog (IDE/SDK discovery may hide it)`,
          },
        ];

        return {
          status: deriveStatusFromAssertions(assertions),
          ruleId: "LC-NEG-002",
          assertions,
          metrics: {
            statusCode: res.statusCode,
            modelCount: res.modelIds.length,
            advertised,
            latencyMs: Math.round(res.latencyMs),
          },
        };
      },
    },
    {
      suiteId: "negative",
      caseId: `negative.${protocol}.boundary_and_recovery`,
      title: `[${protocol}] Boundary errors (malformed JSON / empty messages / oversized max_tokens) & keepalive/429 hygiene`,
      protocol,
      driver: "raw",
      model,
      estimatedTokens: 120,
      run: async (ctx) => {
        // 1. Deliberately malformed JSON body -> must return 400/422 (never 200 or 5xx)
        const malformedResp = await executeRawProtocolPayload(
          ctx.proxyBaseUrl,
          ctx.apiKey,
          {
            protocol: ctx.protocol,
            model: ctx.model,
            authScheme: ctx.authScheme,
            messages: [{ role: "user", content: "ping" }],
          },
          '{"model": "broken", "messages": [',
          { signal: ctx.signal, timeoutMs: ctx.timeoutMs ?? 20_000 },
        );

        // 2. Empty messages/input/contents -> must return 400/422 (never 200 or 5xx)
        const emptyMsgResp = await sendRaw(
          ctx,
          { messages: [], maxTokens: 16 },
          { timeoutMs: 20_000, recordUsage: false },
        );

        // 3. Impossible max_tokens (99_999_999) -> expect 400/413/422 (warn if silently clamped with 200; fail if 5xx or 200 error-wrap)
        const oversizedMaxResp = await sendRaw(
          ctx,
          {
            messages: [{ role: "user", content: "Say OK" }],
            maxTokens: 99_999_999,
          },
          { timeoutMs: 20_000, recordUsage: false },
        );

        // 4. Keepalive SSE tolerance & 429 Retry-After header hygiene probe
        const keepaliveResp = await sendRaw(
          ctx,
          {
            messages: [
              {
                role: "user",
                content:
                  "Keepalive hygiene probe: reply with ONLY the token KEEPALIVE_OK.",
              },
            ],
            maxTokens: 64,
            stream: true,
          },
          { timeoutMs: 30_000 },
        );

        const sleepAbortable = (ms: number, signal: AbortSignal) =>
          new Promise<void>((resolve) => {
            if (signal.aborted) {
              resolve();
              return;
            }
            const onAbort = () => {
              clearTimeout(t);
              resolve();
            };
            const t = setTimeout(() => {
              signal.removeEventListener("abort", onAbort);
              resolve();
            }, ms);
            signal.addEventListener("abort", onAbort, { once: true });
          });

        const isCleanSseStream = (resp: NormalizedResponse) =>
          resp.ok &&
          Boolean(
            resp.streamValidation?.isEventStream &&
            resp.streamValidation.stateTransitionsValid &&
            resp.streamValidation.hasEndMarker &&
            resp.streamValidation.frameCount > 0 &&
            resp.streamValidation.invalidJsonFrames === 0,
          );

        let retryRecovered: boolean | undefined;
        let rateLimitHeadersPresent: boolean | undefined;
        if (keepaliveResp.statusCode === 429) {
          const rl = parseRateLimitHeaders(keepaliveResp.headers);
          rateLimitHeadersPresent = Boolean(
            rl?.retryAfterSec !== undefined ||
            rl?.remainingRequests !== undefined ||
            rl?.remainingTokens !== undefined,
          );
          if ((rl?.retryAfterSec ?? 0) <= 2 && !ctx.signal.aborted) {
            await sleepAbortable(
              Math.max(50, (rl?.retryAfterSec ?? 0.2) * 1000),
              ctx.signal,
            );
            if (!ctx.signal.aborted) {
              const retryResp = await sendRaw(
                ctx,
                {
                  messages: [
                    {
                      role: "user",
                      content: "Reply with ONLY the token KEEPALIVE_OK.",
                    },
                  ],
                  maxTokens: ctx.plan.modelParams?.maxTokens ?? 128,
                  stream: true,
                },
                { timeoutMs: 30_000 },
              );
              retryRecovered = isCleanSseStream(retryResp);
            }
          }
        }

        const malformedValid =
          malformedResp.statusCode === 400 || malformedResp.statusCode === 422;
        const emptyMsgValid =
          emptyMsgResp.statusCode === 400 || emptyMsgResp.statusCode === 422;
        const oversizedValid =
          oversizedMaxResp.statusCode === 400 ||
          oversizedMaxResp.statusCode === 413 ||
          oversizedMaxResp.statusCode === 422;
        const oversizedCrashed =
          oversizedMaxResp.statusCode >= 500 ||
          Boolean(
            oversizedMaxResp.statusCode >= 200 &&
            oversizedMaxResp.statusCode < 300 &&
            oversizedMaxResp.errorBody,
          );
        const keepaliveOk = isCleanSseStream(keepaliveResp);

        const diagnostics: ErrorDiagnostic[] = [];
        if (!malformedValid) {
          const d = diagnoseResponseIssue({
            protocol: ctx.protocol,
            response: {
              protocol: ctx.protocol,
              statusCode: malformedResp.statusCode,
              ok: malformedResp.ok,
              text: "",
              toolCalls: [],
              usage: {},
              rawBodyText: malformedResp.rawBodyText,
              headers: malformedResp.headers,
              totalMs: malformedResp.totalMs,
              aborted: false,
            },
          });
          if (d) diagnostics.push(d);
        }
        if (!emptyMsgValid && emptyMsgResp.diagnostic)
          diagnostics.push(emptyMsgResp.diagnostic);
        if (oversizedCrashed && oversizedMaxResp.diagnostic)
          diagnostics.push(oversizedMaxResp.diagnostic);
        if (!keepaliveOk && keepaliveResp.diagnostic)
          diagnostics.push(keepaliveResp.diagnostic);

        const assertions: AssertionResult[] = [
          {
            id: "malformed_json_400",
            ruleId: "LC-NEG-003",
            name: "Malformed JSON request body rejected with HTTP 400/422",
            passed: malformedValid,
            severity: malformedResp.statusCode >= 500 ? "critical" : "error",
            formula: "status in {400, 422}",
            threshold: "400 or 422",
            observedValue: malformedResp.statusCode,
            expected: "HTTP 400 or 422",
            actual: `HTTP ${malformedResp.statusCode}`,
            message: malformedValid
              ? `Malformed JSON cleanly rejected with HTTP ${malformedResp.statusCode}`
              : `Malformed JSON returned unexpected HTTP ${malformedResp.statusCode}`,
          },
          {
            id: "empty_messages_400",
            ruleId: "LC-NEG-003",
            name: "Empty messages/input array rejected with HTTP 400/422",
            passed: emptyMsgValid,
            severity: "error",
            formula: "status in {400, 422}",
            threshold: "400 or 422",
            observedValue: emptyMsgResp.statusCode,
            expected: "HTTP 400 or 422",
            actual: `HTTP ${emptyMsgResp.statusCode}`,
            message: emptyMsgValid
              ? `Empty messages array cleanly rejected with HTTP ${emptyMsgResp.statusCode}`
              : `Empty messages array returned HTTP ${emptyMsgResp.statusCode} instead of 400/422`,
          },
          {
            id: "oversized_max_tokens_boundary",
            ruleId: "LC-NEG-003",
            name: "Impossible max_tokens (99,999,999) rejected with 400/413/422 without 5xx crash",
            passed: oversizedValid,
            severity: oversizedCrashed ? "error" : "warning",
            formula: "status in {400, 413, 422}",
            threshold: "400, 413, or 422",
            observedValue: oversizedMaxResp.statusCode,
            expected: "HTTP 400/413/422",
            actual: `HTTP ${oversizedMaxResp.statusCode}`,
            message: oversizedValid
              ? `Oversized max_tokens cleanly rejected with HTTP ${oversizedMaxResp.statusCode}`
              : oversizedCrashed
                ? `Oversized max_tokens crashed relay with HTTP ${oversizedMaxResp.statusCode}`
                : `Relay silently clamped max_tokens=99,999,999 (HTTP ${oversizedMaxResp.statusCode})`,
          },
          {
            id: "keepalive_and_rate_limit_hygiene",
            ruleId: "LC-NEG-003",
            name:
              keepaliveResp.statusCode === 429
                ? "HTTP 429 preserves Retry-After/rate-limit headers & recovers on retry"
                : "Streaming SSE tolerates keepalive comments with 0 invalid JSON frames",
            passed:
              keepaliveResp.statusCode === 429
                ? Boolean(rateLimitHeadersPresent && retryRecovered !== false)
                : keepaliveOk,
            severity: "warning",
            expected:
              keepaliveResp.statusCode === 429
                ? "Retry-After header + successful retry"
                : "valid SSE stream with 0 invalid JSON frames",
            actual:
              keepaliveResp.statusCode === 429
                ? `HTTP 429, headersPresent=${String(rateLimitHeadersPresent)}, retryRecovered=${String(retryRecovered)}`
                : `HTTP ${keepaliveResp.statusCode}, invalidJson=${keepaliveResp.streamValidation?.invalidJsonFrames ?? "n/a"}`,
            message:
              keepaliveResp.statusCode === 429
                ? `Rate-limit check: headersPresent=${String(rateLimitHeadersPresent)}, retryRecovered=${String(retryRecovered)}`
                : keepaliveOk
                  ? "SSE stream handled keepalive comments and frames cleanly"
                  : `Keepalive stream check failed (HTTP ${keepaliveResp.statusCode})`,
          },
        ];

        return {
          status: deriveStatusFromAssertions(assertions),
          ruleId: "LC-NEG-003",
          assertions,
          diagnostics,
          metrics: {
            malformedJsonStatus: malformedResp.statusCode,
            emptyMessagesStatus: emptyMsgResp.statusCode,
            oversizedMaxTokensStatus: oversizedMaxResp.statusCode,
            keepaliveStatus: keepaliveResp.statusCode,
            rateLimitHeadersPresent,
            retryRecovered,
          },
        };
      },
    },
  ];
}
