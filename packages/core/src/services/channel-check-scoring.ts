import { effectiveInputTokens } from "@llmcheck/protocols";
import {
  CURSOR_PROTOCOL,
  RunPlanInputSchema,
  type ChannelCheckInput,
  type ChannelConnection,
  type ChannelRecommendation,
  type CheckSample,
  type ProtocolCheckBreakdown,
  type ProtocolId,
  type RunDetail,
  type RunPlanInput,
} from "@llmcheck/spec";

export function channelPlan(
  input: ChannelCheckInput,
  connection: ChannelConnection,
  model: string,
): RunPlanInput {
  if (input.testSetId || input.testSetName) {
    return RunPlanInputSchema.parse({
      ...connection,
      models: [model],
      ...(input.testSetId ? { testSetId: input.testSetId } : {}),
      ...(input.testSetName ? { testSetName: input.testSetName } : {}),
      ...(input.protocols.length > 0 ? { protocols: input.protocols } : {}),
      ...(input.agents.length > 0 ? { drivers: input.agents } : {}),
      budget: {
        maxUsd: input.maxUsd,
      },
    });
  }

  const basic = input.level !== "agent";
  const agent = input.agents.length > 0;
  const tools = basic && input.level !== "quick";
  const includeCache = basic && Boolean(input.includePromptCache);
  const thinkingModes =
    input.level === "thorough"
      ? ["default", "enabled", "disabled"]
      : ["default"];
  const protocols = [
    ...new Set([
      ...(basic ? input.protocols : []),
      ...input.agents.map((id) => CURSOR_PROTOCOL[id]),
    ]),
  ];
  const scenarios = basic
    ? {
        timeoutMs: 65000,
        tools: tools
          ? [
              {
                name: "lookup",
                description: "Retrieve a receipt for this order.",
                parameters: {
                  type: "object",
                  properties: { order: { type: "string" } },
                  required: ["order"],
                  additionalProperties: false,
                },
              },
            ]
          : [],
        cases: [
          {
            id: "answer",
            useTools: false,
            protocols: input.protocols,
            thinkingModes,
            streams: tools ? [false, true] : [false],
            prompt: "What is 47 + 19? Return only the decimal integer.",
            expectedText: "66",
          },
          ...(tools
            ? [
                {
                  id: "lookup",
                  protocols: input.protocols,
                  thinkingModes,
                  streams: [true],
                  prompt:
                    "Call lookup once with order B47. Reply with only the exact receipt returned by the tool.",
                  calls: [
                    {
                      name: "lookup",
                      arguments: { order: "B47" },
                      output: '{"receipt":"OK{{receipt}}"}',
                    },
                  ],
                  expectedText: "OK{{receipt}}",
                },
              ]
            : []),
        ],
      }
    : undefined;

  return RunPlanInputSchema.parse({
    ...connection,
    models: [model],
    protocols,
    drivers: [...(basic ? ["raw"] : []), ...input.agents],
    suites: [
      ...(basic ? ["scenario"] : []),
      ...(includeCache ? ["usage"] : []),
      ...(agent ? ["long-task"] : []),
    ],
    scenarios,
    thinking: { highEffort: "medium", budgetTokens: 1024 },
    modelParams: { maxTokens: 2048 },
    longTask: agent
      ? { templates: input.tasks, steps: input.steps, stepTimeoutMs: 65000 }
      : undefined,
    concurrency: 1,
    flakeRetries: 0,
    traceMode: "compact",
    qualityGate: { maxFailedCases: 0 },
    budget: {
      maxUsd: input.maxUsd,
    },
  });
}

function mean(values: readonly (number | undefined)[]): number | undefined {
  const valid = values.filter(
    (x): x is number => x !== undefined && Number.isFinite(x),
  );
  return valid.length
    ? valid.reduce((a, b) => a + b, 0) / valid.length
    : undefined;
}

function sumInt(values: readonly (number | undefined)[]): number | undefined {
  const valid = values.filter(
    (x): x is number => x !== undefined && Number.isFinite(x) && x > 0,
  );
  return valid.length
    ? Math.round(valid.reduce((a, b) => a + b, 0))
    : undefined;
}

function extractLongTaskName(caseId: string): string {
  return (caseId.split("@")[0] ?? caseId).split(".")[3] ?? "";
}

function mergeProtocolBreakdowns(
  samples: readonly CheckSample[],
): ProtocolCheckBreakdown[] | undefined {
  const byProto = new Map<ProtocolId, ProtocolCheckBreakdown[]>();
  for (const s of samples) {
    for (const row of s.protocolBreakdown ?? []) {
      const list = byProto.get(row.protocol) ?? [];
      list.push(row);
      byProto.set(row.protocol, list);
    }
  }
  if (byProto.size === 0) return undefined;
  return [...byProto.entries()].map(([protocol, rows]) => ({
    protocol,
    passed: rows.reduce((acc, r) => acc + r.passed, 0),
    total: rows.reduce((acc, r) => acc + r.total, 0),
    ttftMs: mean(rows.map((r) => r.ttftMs)),
    tps: mean(rows.map((r) => r.tps)),
    latencyMs: mean(rows.map((r) => r.latencyMs)),
    cacheReadTokens: sumInt(rows.map((r) => r.cacheReadTokens)),
    cacheHitRatePct: mean(rows.map((r) => r.cacheHitRatePct)),
  }));
}

export function recordCheck(sample: CheckSample, run: RunDetail): void {
  const bad = run.cases.find((c) => c.status !== "passed");
  const badReason = bad
    ? [
        bad.protocol,
        bad.driver,
        bad.diagnostics[0]?.category ??
          bad.assertions.find((a) => !a.passed)?.message ??
          bad.status,
      ].join(" · ")
    : undefined;
  const badReasonCode = bad
    ? (bad.diagnostics[0]?.category ?? `CASE_${bad.status.toUpperCase()}`)
    : undefined;

  const metrics = run.cases.filter((c) => c.status === "passed");
  const incomplete =
    run.status !== "completed" || run.cases.length !== sample.total;
  sample.state = run.status;
  sample.passed = run.casePassed;
  sample.failures = run.caseFailed;
  sample.warnings = run.caseWarned;
  sample.usd = run.estimatedCostUsd;
  if (run.evaluation) {
    sample.verdict = run.evaluation.verdict;
    sample.verdictLabel = run.evaluation.verdictLabel;
    sample.customScore = run.evaluation.customScore;
    const failedRules = run.evaluation.ruleResults
      .filter((r) => r.status === "fail")
      .map((r) => r.message);
    if (failedRules.length > 0) {
      sample.ruleFailures = failedRules;
    }
  }
  sample.reason = incomplete
    ? `未完整执行 · ${run.status}`
    : run.evaluation?.verdict === "fail"
      ? (sample.ruleFailures?.[0] ?? run.evaluation.summary)
      : (badReason ?? (!run.gatePassed ? "未通过质量门禁" : undefined));
  sample.reasonCode = incomplete
    ? `INCOMPLETE_${run.status.toUpperCase()}`
    : run.evaluation?.verdict === "fail"
      ? "TESTSET_STANDARD_FAILED"
      : (badReasonCode ??
        (!run.gatePassed
          ? (run.gateFailureCodes?.[0] ?? "QUALITY_GATE_FAILED")
          : undefined));
  sample.latencyMs = mean(metrics.map((c) => c.durationMs));
  sample.ttftMs = mean(metrics.map((c) => c.ttftMs ?? c.waterfall?.ttftMs));
  sample.tps =
    mean(metrics.map((c) => c.waterfall?.decodeTps ?? c.tps)) ??
    mean(metrics.map((c) => c.waterfall?.e2eTps));

  // KV / Prompt Cache metrics across all executed cases in the run
  let totalEffIn = 0;
  let totalCacheRead = 0;
  let verifiedCacheRead = 0;
  let totalCacheWrite = 0;
  const speedups: number[] = [];
  for (const c of run.cases) {
    const fakeCache = Boolean(
      c.usageAudit?.anomalies?.some((a) => /fake|fabricated.*cache/i.test(a)),
    );
    if (c.usage) {
      const read = Math.max(0, c.usage.cacheReadInputTokens ?? 0);
      totalEffIn += effectiveInputTokens(c.usage, c.protocol);
      totalCacheRead += read;
      if (!fakeCache) {
        verifiedCacheRead += read;
      }
      totalCacheWrite += Math.max(0, c.usage.cacheCreationInputTokens ?? 0);
    }
    if (
      !fakeCache &&
      c.usageAudit?.cacheReadObserved !== false &&
      c.usageAudit?.cacheSpeedupRatio &&
      c.usageAudit.cacheSpeedupRatio > 0
    ) {
      speedups.push(c.usageAudit.cacheSpeedupRatio);
    }
  }
  sample.cacheReadTokens = totalCacheRead > 0 ? totalCacheRead : undefined;
  sample.cacheCreationTokens =
    totalCacheWrite > 0 ? totalCacheWrite : undefined;
  sample.cacheHitRatePct =
    verifiedCacheRead > 0 && totalEffIn > 0
      ? Math.min(100, Math.round((verifiedCacheRead / totalEffIn) * 1000) / 10)
      : totalCacheRead > 0 && totalEffIn > 0
        ? 0
        : undefined;
  sample.cacheSpeedupRatio = mean(speedups);

  // Per-protocol breakdown so multi-protocol checks expose protocol-level gaps
  const protoGroups = new Map<ProtocolId, typeof run.cases>();
  for (const c of run.cases) {
    const list = protoGroups.get(c.protocol) ?? [];
    list.push(c);
    protoGroups.set(c.protocol, list);
  }
  if (protoGroups.size > 0) {
    sample.protocolBreakdown = [...protoGroups.entries()].map(
      ([protocol, list]) => {
        const passedList = list.filter((c) => c.status === "passed");
        let pEffIn = 0;
        let pCacheRead = 0;
        let pVerifiedCacheRead = 0;
        for (const c of list) {
          const pFakeCache = Boolean(
            c.usageAudit?.anomalies?.some((a) =>
              /fake|fabricated.*cache/i.test(a),
            ),
          );
          if (c.usage) {
            const read = Math.max(0, c.usage.cacheReadInputTokens ?? 0);
            pEffIn += effectiveInputTokens(c.usage, c.protocol);
            pCacheRead += read;
            if (!pFakeCache) {
              pVerifiedCacheRead += read;
            }
          }
        }
        return {
          protocol,
          passed: passedList.length,
          total: list.length,
          ttftMs: mean(passedList.map((c) => c.ttftMs ?? c.waterfall?.ttftMs)),
          tps:
            mean(passedList.map((c) => c.waterfall?.decodeTps ?? c.tps)) ??
            mean(passedList.map((c) => c.waterfall?.e2eTps)),
          latencyMs: mean(passedList.map((c) => c.durationMs)),
          cacheReadTokens: pCacheRead > 0 ? pCacheRead : undefined,
          cacheHitRatePct:
            pVerifiedCacheRead > 0 && pEffIn > 0
              ? Math.min(
                  100,
                  Math.round((pVerifiedCacheRead / pEffIn) * 1000) / 10,
                )
              : pCacheRead > 0 && pEffIn > 0
                ? 0
                : undefined,
        };
      },
    );
  }

  sample.agents = run.cases
    .filter((c) => c.suiteId === "long-task")
    .map((c) => {
      const targetSteps =
        typeof c.metrics.targetSteps === "number" &&
        Number.isFinite(c.metrics.targetSteps)
          ? c.metrics.targetSteps
          : (run.config.longTask?.steps ?? 0);
      return {
        task: extractLongTaskName(c.caseId),
        driver: c.driver,
        steps: Number(c.metrics.stepsExecuted ?? 0),
        target: targetSteps,
        passed: c.status === "passed",
      };
    });
}

function assess(
  samples: readonly CheckSample[],
  rounds: number,
): ChannelRecommendation {
  const { channel, model } = samples[0]!;
  const passed = samples.reduce((sum, s) => sum + s.passed, 0);
  const total = samples.reduce((sum, s) => sum + s.total, 0);
  const hasCustomEval = samples.some((s) => s.verdict !== undefined);
  const avgCustomScore = mean(samples.map((s) => s.customScore));
  const mergedRuleFailures = Array.from(
    new Set(samples.flatMap((s) => s.ruleFailures ?? [])),
  );
  const evalVerdict = hasCustomEval
    ? samples.some((s) => s.verdict === "fail")
      ? "fail"
      : samples.some((s) => s.verdict === "warn")
        ? "warn"
        : "pass"
    : undefined;
  const evalLabel =
    samples.find((s) => s.verdict === evalVerdict)?.verdictLabel ??
    samples.find((s) => s.verdictLabel)?.verdictLabel;

  const result: ChannelRecommendation = {
    channel,
    model,
    passed,
    total,
    rounds: samples.filter((s) => s.state === "completed").length,
    latencyMs: mean(samples.map((s) => s.latencyMs)),
    ttftMs: mean(samples.map((s) => s.ttftMs)),
    tps: mean(samples.map((s) => s.tps)),
    usd: samples.reduce((sum, s) => sum + s.usd, 0),
    cacheReadTokens: sumInt(samples.map((s) => s.cacheReadTokens)),
    cacheCreationTokens: sumInt(samples.map((s) => s.cacheCreationTokens)),
    cacheHitRatePct: mean(samples.map((s) => s.cacheHitRatePct)),
    cacheSpeedupRatio: mean(samples.map((s) => s.cacheSpeedupRatio)),
    protocolBreakdown: mergeProtocolBreakdowns(samples),
    ...(evalVerdict ? { evaluationVerdict: evalVerdict } : {}),
    ...(evalLabel ? { verdictLabel: evalLabel } : {}),
    ...(avgCustomScore !== undefined ? { customScore: avgCustomScore } : {}),
    ...(mergedRuleFailures.length > 0
      ? { ruleFailures: mergedRuleFailures.slice(0, 6) }
      : {}),
    verdict: "hold",
    reason: "没有通过的用例",
    reasonCode: "NO_PASSED_CASES",
  };
  const issueSample = samples.find((s) => s.reason);
  const issue = issueSample?.reason;
  const issueCode = issueSample?.reasonCode;

  if (samples.some((s) => s.state === "pending" || s.state === "running")) {
    return {
      ...result,
      verdict: "pending",
      reason: "等待本组完成",
      reasonCode: "GROUP_PENDING",
    };
  }
  if (hasCustomEval) {
    if (result.rounds !== rounds || evalVerdict === "fail") {
      return {
        ...result,
        verdict: "hold",
        reason: issue ?? evalLabel ?? "未达到测试集标准",
        reasonCode: issueCode ?? "TESTSET_STANDARD_FAILED",
      };
    }
    if (evalVerdict === "warn") {
      return {
        ...result,
        verdict: "limited",
        reason: evalLabel
          ? `${evalLabel} (${avgCustomScore ?? 0}/100)`
          : "达到测试集警告级标准",
        reasonCode: "TESTSET_STANDARD_WARN",
      };
    }
    if (rounds < 3) {
      return {
        ...result,
        verdict: "sample",
        reason: `${evalLabel ?? "达标"} (${avgCustomScore ?? 100}/100) · 主备推荐建议 >= 3 轮`,
        reasonCode: "INSUFFICIENT_ROUNDS",
      };
    }
    return {
      ...result,
      verdict: "backup",
      reason: `${evalLabel ?? "全部轮次达标"} (${avgCustomScore ?? 100}/100)`,
      reasonCode: "ALL_ROUNDS_PASSED",
    };
  }
  if (
    result.rounds !== rounds ||
    !total ||
    !passed ||
    samples.some((s) => s.agents.some((a) => !a.passed || a.steps !== a.target))
  ) {
    return {
      ...result,
      reason: issue ?? "执行不完整或 Agent 未完成",
      reasonCode: issueCode ?? "INCOMPLETE_OR_AGENT_FAILED",
    };
  }
  if (
    issue ||
    passed !== total ||
    samples.some((s) => s.failures || s.warnings)
  ) {
    return {
      ...result,
      verdict: "limited",
      reason: issue ?? "存在失败、警告或跳过",
      reasonCode: issueCode ?? "PARTIAL_OR_WARNING",
    };
  }
  if (rounds < 3) {
    return {
      ...result,
      verdict: "sample",
      reason: "当前样本全部通过，主备建议至少需要 3 轮",
      reasonCode: "INSUFFICIENT_ROUNDS",
    };
  }
  return {
    ...result,
    verdict: "backup",
    reason: "全部轮次通过",
    reasonCode: "ALL_ROUNDS_PASSED",
  };
}

export function rankChannels(
  samples: readonly CheckSample[],
  rounds: number,
): ChannelRecommendation[] {
  const groups = new Map<string, Map<string, CheckSample[]>>();
  for (const s of samples) {
    const model = groups.get(s.model) ?? new Map<string, CheckSample[]>();
    const channel = model.get(s.channel) ?? [];
    channel.push(s);
    model.set(s.channel, channel);
    groups.set(s.model, model);
  }

  return [...groups.values()].flatMap((model) => {
    const rows = [...model.values()].map((items) => assess(items, rounds));
    const ready = rows.filter((r) => r.verdict === "backup");
    if (rows.some((r) => r.verdict === "pending")) {
      for (const r of ready) {
        r.verdict = "pending";
        r.reason = "等待其他渠道完成";
        r.reasonCode = "PEER_CHANNELS_PENDING";
      }
    } else if (ready.length) {
      const byCustomScore = ready.every((r) => r.customScore !== undefined);
      const byFirstToken = ready.every((r) => r.ttftMs !== undefined);
      const metric = (r: ChannelRecommendation) =>
        (byFirstToken ? r.ttftMs : r.latencyMs) ?? Infinity;
      ready.sort(
        (a, b) =>
          (byCustomScore ? (b.customScore ?? 0) - (a.customScore ?? 0) : 0) ||
          metric(a) - metric(b) ||
          a.usd - b.usd ||
          a.channel.localeCompare(b.channel),
      );
      const winner = ready[0]!;
      winner.verdict = "primary";
      winner.reason =
        ready.length === 1
          ? byCustomScore
            ? `唯一满足测试集全轮达标的渠道 (${winner.customScore}/100)`
            : "唯一满足全轮通过的渠道"
          : byCustomScore
            ? `全部达标，测试集得分优先 (${winner.customScore}/100)`
            : byFirstToken
              ? "全部通过，平均首字耗时优先"
              : "全部通过，平均用例耗时优先";
      winner.reasonCode =
        ready.length === 1
          ? "SOLE_QUALIFIED_PRIMARY"
          : byCustomScore
            ? "HIGHEST_CUSTOM_SCORE_PRIMARY"
            : byFirstToken
              ? "FASTEST_TTFT_PRIMARY"
              : "FASTEST_LATENCY_PRIMARY";
    }
    return rows;
  });
}
