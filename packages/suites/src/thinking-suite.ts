import type { AssertionResult, ProtocolId } from "@llmcheck/spec";
import {
  assistantMessage,
  mutateSignature,
  type NormalizedResponse,
  type NormalizedToolDefinition,
} from "@llmcheck/protocols";
import { createUsageTracker } from "./helpers/raw-client.ts";
import {
  deriveStatusFromAssertions,
  type SuiteCaseDefinition,
} from "./types.ts";

const LOOKUP_RATE_TOOL: NormalizedToolDefinition = {
  name: "lookup_rate",
  description: "Lookup exchange rate by currency pair code",
  parameters: {
    type: "object",
    properties: { code: { type: "string" } },
    required: ["code"],
    additionalProperties: false,
  },
};

export function buildThinkingSuiteCases(params: {
  protocol: ProtocolId;
  model: string;
}): SuiteCaseDefinition[] {
  const { protocol, model } = params;
  return [
    {
      suiteId: "thinking",
      caseId: `thinking.${protocol}.effort_and_budget`,
      title: `[${protocol}] Thinking mode parameter mapping & effort differentiation`,
      protocol,
      driver: "raw",
      model,
      estimatedTokens: 900,
      totalSteps: 2,
      run: async (ctx) => {
        const opts = ctx.plan.thinking;
        if (opts?.enabled === false) {
          return {
            status: "skipped",
            ruleId: "LC-THINK-001",
            assertions: [
              {
                id: "thinking_enabled",
                ruleId: "LC-THINK-001",
                name: "Thinking suite enabled in run plan",
                passed: true,
                severity: "info",
                message: "Skipped because plan.thinking.enabled === false",
              },
            ],
          };
        }

        const tracker = createUsageTracker(ctx);
        const problem =
          "A train travels 120 km at 60 km/h and returns 120 km at 40 km/h. What is the exact average speed for the entire round trip? Explain briefly.";

        const lowResp = await tracker.send(
          {
            messages: [{ role: "user", content: problem }],
            maxTokens: 2048,
            thinking: {
              enabled: true,
              effort: opts?.lowEffort ?? "low",
              budgetTokens: 1024,
              includeThoughts: true,
            },
          },
          { timeoutMs: 60_000 },
        );
        ctx.onStep?.({
          stepIndex: 0,
          action: "thinking_low",
          toolCallsCount: 0,
          durationMs: Math.round(lowResp.totalMs),
          ok: lowResp.ok,
          summary: `Low effort (${opts?.lowEffort ?? "low"}): HTTP ${lowResp.statusCode}, reasoning=${lowResp.usage.reasoningTokens ?? lowResp.thinkingText?.length ?? 0}`,
        });

        const highBudget = Math.max(2048, opts?.budgetTokens ?? 4096);
        const highResp = await tracker.send(
          {
            messages: [{ role: "user", content: problem }],
            maxTokens: highBudget + 1024,
            thinking: {
              enabled: true,
              effort: opts?.highEffort ?? "high",
              budgetTokens: highBudget,
              includeThoughts: true,
            },
          },
          { timeoutMs: 60_000 },
        );
        ctx.onStep?.({
          stepIndex: 1,
          action: "thinking_high",
          toolCallsCount: 0,
          durationMs: Math.round(highResp.totalMs),
          ok: highResp.ok,
          summary: `High effort (${opts?.highEffort ?? "high"}, budget=${highBudget}): HTTP ${highResp.statusCode}, reasoning=${highResp.usage.reasoningTokens ?? highResp.thinkingText?.length ?? 0}`,
        });

        // Compare apples-to-apples: tokens-to-tokens when both report reasoningTokens,
        // otherwise trace character length-to-character length.
        const useTokenMetric =
          lowResp.usage.reasoningTokens !== undefined &&
          highResp.usage.reasoningTokens !== undefined;
        const lowReasoning = useTokenMetric
          ? lowResp.usage.reasoningTokens!
          : (lowResp.thinkingText?.length ?? 0);
        const highReasoning = useTokenMetric
          ? highResp.usage.reasoningTokens!
          : (highResp.thinkingText?.length ?? 0);
        const metricUnit = useTokenMetric ? "tokens" : "chars";

        const hasAnyReasoning =
          (lowResp.usage.reasoningTokens ?? 0) > 0 ||
          (highResp.usage.reasoningTokens ?? 0) > 0 ||
          Boolean(
            (lowResp.thinkingText && lowResp.thinkingText.length > 0) ||
            (highResp.thinkingText && highResp.thinkingText.length > 0),
          );
        const effortDifferentiated =
          highReasoning > lowReasoning && highReasoning > 0;

        const assertions: AssertionResult[] = [
          {
            id: "thinking_accepted",
            ruleId: "LC-THINK-001",
            name: "Thinking parameters accepted cleanly",
            passed: lowResp.ok && highResp.ok,
            severity: "error",
            expected: "HTTP 2xx on both low and high effort",
            actual: `low=${lowResp.statusCode}, high=${highResp.statusCode}`,
            message:
              lowResp.ok && highResp.ok
                ? "Relay accepted thinking parameters on both effort tiers"
                : `Thinking request rejected (low=${lowResp.statusCode}, high=${highResp.statusCode})`,
          },
          {
            id: "thinking_observable",
            ruleId: "LC-THINK-001",
            name: "Observable reasoning trace or reasoning_tokens returned",
            passed: hasAnyReasoning,
            severity: "error",
            expected: "reasoning_tokens > 0 or non-empty thinking block",
            actual: `low=${lowReasoning} ${metricUnit}, high=${highReasoning} ${metricUnit}`,
            message: hasAnyReasoning
              ? `Observed reasoning output (low=${lowReasoning} ${metricUnit}, high=${highReasoning} ${metricUnit})`
              : "Relay silently ignored thinking parameters (zero reasoning tokens and no thinking trace)",
          },
          {
            id: "effort_scales",
            ruleId: "LC-THINK-001",
            name: "High effort produces strictly greater reasoning than low effort",
            passed: effortDifferentiated,
            severity: "warning",
            expected: `high reasoning > low reasoning (${metricUnit}) and > 0`,
            actual: `low=${lowReasoning}, high=${highReasoning} (${metricUnit})`,
            message: effortDifferentiated
              ? `Effort scaling observed (low=${lowReasoning} -> high=${highReasoning} ${metricUnit})`
              : `High effort tier did not scale beyond low effort (low=${lowReasoning}, high=${highReasoning} ${metricUnit})`,
          },
          {
            id: "math_correct",
            ruleId: "LC-THINK-001",
            name: "Correct reasoning answer (48 km/h)",
            passed: highResp.text.includes("48"),
            severity: "warning",
            expected: "48",
            actual: highResp.text.slice(0, 100),
            message: highResp.text.includes("48")
              ? "Solved harmonic mean accurately (48 km/h)"
              : "Final answer did not contain expected 48 km/h",
          },
        ];

        return {
          status: deriveStatusFromAssertions(assertions),
          ruleId: "LC-THINK-001",
          assertions,
          waterfall: highResp.waterfall,
          diagnostics: [lowResp.diagnostic, highResp.diagnostic].filter(
            (d): d is NonNullable<typeof d> => Boolean(d),
          ),
          usage: tracker.usage(),
          metrics: { lowReasoning, highReasoning, metricUnit },
        };
      },
    },
    {
      suiteId: "thinking",
      caseId: `thinking.${protocol}.signature_roundtrip`,
      title: `[${protocol}] Multi-turn tool call thinking signature passthrough`,
      protocol,
      driver: "raw",
      model,
      estimatedTokens: 700,
      totalSteps: 3,
      run: async (ctx) => {
        if (ctx.plan.thinking?.enabled === false) {
          return {
            status: "skipped",
            ruleId: "LC-THINK-002",
            assertions: [
              {
                id: "thinking_enabled",
                ruleId: "LC-THINK-002",
                name: "Thinking suite enabled in run plan",
                passed: true,
                severity: "info",
                message: "Skipped because plan.thinking.enabled === false",
              },
            ],
          };
        }

        const tracker = createUsageTracker(ctx);
        const turn1 = await tracker.send(
          {
            messages: [
              {
                role: "user",
                content:
                  "Think step by step and call lookup_rate(code='USD_CNY') to compute 100 USD.",
              },
            ],
            tools: [LOOKUP_RATE_TOOL],
            maxTokens: 2048,
            thinking: {
              enabled: true,
              effort: "medium",
              budgetTokens: 1024,
              includeThoughts: true,
            },
          },
          { timeoutMs: ctx.timeoutMs ?? 45_000 },
        );

        const firstTool = turn1.toolCalls[0];
        const sig =
          turn1.thinkingSignature ??
          turn1.encryptedReasoning?.encryptedContent ??
          firstTool?.thoughtSignature;
        const requiresSig = ctx.protocol !== "openai-chat";
        ctx.onStep?.({
          stepIndex: 0,
          action: "thinking_turn1",
          toolCallsCount: turn1.toolCalls.length,
          durationMs: Math.round(turn1.totalMs),
          ok: turn1.ok,
          summary: `Turn 1 tool call: HTTP ${turn1.statusCode}, signature=${sig ? `${sig.length} chars` : "none"}`,
        });

        const turn2Messages = [
          {
            role: "user" as const,
            content:
              "Think step by step and call lookup_rate(code='USD_CNY') to compute 100 USD.",
          },
          assistantMessage(turn1),
          ...(firstTool
            ? turn1.toolCalls.map((tool) => ({
                role: "tool" as const,
                toolCallId: tool.id,
                toolName: tool.name,
                content: JSON.stringify({ code: "USD_CNY", rate: 7.25 }),
              }))
            : [
                {
                  role: "user" as const,
                  content: "Assuming rate 7.25, compute 100 USD.",
                },
              ]),
        ];

        // Include tools on Turn 2 (Anthropic & Gemini require tool declarations whenever
        // conversation history contains tool_use / tool_result blocks).
        const turn2 = await tracker.send(
          {
            messages: turn2Messages,
            tools: [LOOKUP_RATE_TOOL],
            maxTokens: 2048,
            thinking: {
              enabled: true,
              effort: "low",
              budgetTokens: 1024,
              includeThoughts: true,
            },
          },
          { timeoutMs: ctx.timeoutMs ?? 45_000 },
        );
        ctx.onStep?.({
          stepIndex: 1,
          action: "thinking_control_replay",
          toolCallsCount: 0,
          durationMs: Math.round(turn2.totalMs),
          ok: turn2.ok,
          summary: `Control signature replay: HTTP ${turn2.statusCode}`,
        });

        let tamperVerdict: "rejected" | "accepted" | "inconclusive" | undefined;
        let tamperStatusCode: number | undefined;
        let tamperResp: NormalizedResponse | undefined;
        if (
          ctx.plan.thinking?.verifyTamperedSignature !== false &&
          requiresSig &&
          sig &&
          sig.length >= 16 &&
          turn2.ok
        ) {
          const mutated = mutateSignature(sig);
          const tamperedMessages = turn2Messages.map((m) =>
            m.role === "assistant"
              ? {
                  ...m,
                  thinkingSignature: mutated,
                  geminiParts: m.geminiParts?.map((part) => {
                    if (typeof part.thoughtSignature === "string") {
                      return {
                        ...part,
                        thoughtSignature: mutateSignature(
                          part.thoughtSignature,
                        ),
                      };
                    }
                    if (typeof part.thought_signature === "string") {
                      return {
                        ...part,
                        thought_signature: mutateSignature(
                          part.thought_signature,
                        ),
                      };
                    }
                    return part;
                  }),
                  encryptedReasoning: m.encryptedReasoning
                    ? { ...m.encryptedReasoning, encryptedContent: mutated }
                    : undefined,
                  toolCalls: m.toolCalls?.map((tc) => ({
                    ...tc,
                    thoughtSignature: tc.thoughtSignature
                      ? mutateSignature(tc.thoughtSignature)
                      : mutated,
                  })),
                }
              : m,
          );
          tamperResp = await tracker.send(
            {
              messages: tamperedMessages,
              tools: [LOOKUP_RATE_TOOL],
              maxTokens: 2048,
              thinking: {
                enabled: true,
                effort: "low",
                budgetTokens: 1024,
                includeThoughts: true,
              },
            },
            { timeoutMs: ctx.timeoutMs ?? 45_000 },
          );
          tamperStatusCode = tamperResp.statusCode;
          if (tamperResp.ok) {
            tamperVerdict = "accepted";
          } else if (
            tamperResp.statusCode === 400 ||
            tamperResp.statusCode === 422
          ) {
            tamperVerdict = "rejected";
          } else {
            tamperVerdict = "inconclusive";
          }
          ctx.onStep?.({
            stepIndex: 2,
            action: "thinking_tamper_replay",
            toolCallsCount: 0,
            durationMs: Math.round(tamperResp.totalMs),
            ok: tamperVerdict === "rejected",
            summary: `1-byte tampered signature replay: HTTP ${tamperResp.statusCode} (${tamperVerdict})`,
          });
        }

        const claimedProfile = ctx.fingerprintRegistry.find(ctx.model);
        const enforcesCryptoSig =
          claimedProfile?.supportsCryptoSignature === true;

        const assertions: AssertionResult[] = [
          {
            id: "sig_returned",
            ruleId: "LC-THINK-002",
            name: "Reasoning state signature returned on Turn 1",
            passed: !requiresSig || Boolean(sig && sig.length >= 16),
            severity: requiresSig ? "error" : "info",
            expected: requiresSig
              ? "signature >= 16 chars"
              : "optional on openai-chat",
            actual: sig ? `${sig.length} chars` : "none",
            message: sig
              ? `Captured reasoning signature (${sig.length} chars)`
              : requiresSig
                ? `Relay omitted reasoning signature required for ${ctx.protocol} multi-turn tool continuity`
                : "Protocol does not require opaque reasoning signatures",
          },
          {
            id: "turn2_roundtrip_ok",
            ruleId: "LC-THINK-002",
            name: "Turn 2 succeeds when echoing reasoning signature + tool result",
            passed:
              turn1.ok &&
              !!firstTool &&
              turn1.toolCalls.every(
                (tc) =>
                  tc.jsonValid &&
                  tc.name === "lookup_rate" &&
                  tc.argumentsParsed?.code === "USD_CNY",
              ) &&
              turn2.ok &&
              turn2.text.trim().length > 0,
            severity: "critical",
            expected: "HTTP 200 with final answer",
            actual: `HTTP ${turn2.statusCode}: ${turn2.text.slice(0, 80)}`,
            message: turn2.ok
              ? "Multi-turn reasoning signature round-trip succeeded"
              : `Turn 2 failed with HTTP ${turn2.statusCode} (likely signature passthrough breakage)`,
          },
          ...(tamperVerdict !== undefined
            ? [
                {
                  id: "tampered_sig_rejected",
                  ruleId: "LC-THINK-002",
                  name: "Tampered reasoning signature rejected with 400/422",
                  passed: tamperVerdict === "rejected",
                  severity:
                    tamperVerdict === "accepted" && enforcesCryptoSig
                      ? ("critical" as const)
                      : ("warning" as const),
                  expected: "HTTP 400/422 rejection",
                  actual: `${tamperVerdict} (HTTP ${tamperStatusCode ?? "n/a"})`,
                  message:
                    tamperVerdict === "rejected"
                      ? `Upstream enforced cryptographic signature verification (HTTP ${tamperStatusCode})`
                      : tamperVerdict === "accepted"
                        ? enforcesCryptoSig
                          ? `Tampered thinking signature was ACCEPTED (HTTP ${tamperStatusCode}) — suspected signature stripping`
                          : `Endpoint accepted mutated signature replay (HTTP ${tamperStatusCode}); model "${ctx.model}" has no baseline enforcing native cryptographic signatures`
                        : `Tamper probe inconclusive due to transient HTTP ${tamperStatusCode}`,
                },
              ]
            : []),
        ];

        return {
          status: deriveStatusFromAssertions(assertions),
          ruleId: "LC-THINK-002",
          assertions,
          waterfall: turn2.waterfall,
          diagnostics: [
            turn1.diagnostic,
            turn2.diagnostic,
            tamperVerdict === "inconclusive"
              ? tamperResp?.diagnostic
              : undefined,
          ].filter((d): d is NonNullable<typeof d> => Boolean(d)),
          usage: tracker.usage(),
          metrics: {
            signatureLength: sig?.length ?? 0,
            toolCalled: Boolean(firstTool),
            tamperVerdict,
          },
        };
      },
    },
  ];
}
