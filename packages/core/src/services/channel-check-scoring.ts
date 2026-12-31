import {
  CURSOR_PROTOCOL,
  effectiveInputTokens,
  isFakeCacheAnomalies,
  roundDigits,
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

function mean(
  values: readonly (number | undefined)[],
  digits = 2,
): number | undefined {
  const valid = values.filter(
    (x): x is number => x !== undefined && Number.isFinite(x),
  );
  return valid.length
    ? roundDigits(valid.reduce((a, b) => a + b, 0) / valid.length, digits)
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

function computeAggregatedCacheHitRatePct(
  rows: ReadonlyArray<{
    readonly effectiveInputTokens?: number;
    readonly verifiedCacheReadTokens?: number;
    readonly cacheReadTokens?: number;
    readonly cacheHitRatePct?: number;
  }>,
): number | undefined {
  const totalEffIn = rows.reduce(
    (sum, r) => sum + Math.max(0, r.effectiveInputTokens ?? 0),
    0,
  );
  const totalVerifiedRead = rows.reduce(
    (sum, r) => sum + Math.max(0, r.verifiedCacheReadTokens ?? 0),
    0,
  );
  const totalReportedRead = rows.reduce(
    (sum, r) => sum + Math.max(0, r.cacheReadTokens ?? 0),
    0,
  );
  if (totalEffIn > 0) {
    if (totalVerifiedRead > 0) {
      return Math.min(
        100,
        roundDigits((totalVerifiedRead / totalEffIn) * 100, 1),
      );
    }
    return totalReportedRead > 0 ? 0 : undefined;
  }
  // Legacy sample fallback (when effectiveInputTokens was not recorded): treat missing
  // rounds as 0% hit when any round reported cache reads so 0-hit rounds are never dropped.
  const anyHit = rows.some(
    (r) =>
      r.cacheHitRatePct !== undefined ||
      (r.cacheReadTokens !== undefined && r.cacheReadTokens > 0),
  );
  if (!anyHit || rows.length === 0) return undefined;
  const sumPct = rows.reduce((sum, r) => sum + (r.cacheHitRatePct ?? 0), 0);
  return Math.min(100, roundDigits(sumPct / rows.length, 1));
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
  return [...byProto.entries()].map(([protocol, rows]) => {
    const effIn = sumInt(rows.map((r) => r.effectiveInputTokens));
    const verifiedRead = sumInt(rows.map((r) => r.verifiedCacheReadTokens));
    return {
      protocol,
      passed: rows.reduce((acc, r) => acc + r.passed, 0),
      total: rows.reduce((acc, r) => acc + r.total, 0),
      ttftMs: mean(rows.map((r) => r.ttftMs)),
      tps: mean(rows.map((r) => r.tps)),
      latencyMs: mean(rows.map((r) => r.latencyMs)),
      cacheReadTokens: sumInt(rows.map((r) => r.cacheReadTokens)),
      ...(verifiedRead !== undefined
        ? { verifiedCacheReadTokens: verifiedRead }
        : {}),
      ...(effIn !== undefined ? { effectiveInputTokens: effIn } : {}),
      cacheHitRatePct: computeAggregatedCacheHitRatePct(rows),
    };
  });
}

function isPassedCaseStatus(status: string): boolean {
  return status === "passed" || status === "flaky";
}

export function recordCheck(sample: CheckSample, run: RunDetail): void {
  const bad = run.cases.find((c) => !isPassedCaseStatus(c.status));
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

  const metrics = run.cases.filter((c) => isPassedCaseStatus(c.status));
  const incomplete =
    run.status !== "completed" || run.cases.length !== sample.total;
  sample.state = run.status;
  sample.passed = run.casePassed + (run.caseFlaky ?? 0);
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
    const fakeCache = isFakeCacheAnomalies(c.usageAudit?.anomalies);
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
  sample.verifiedCacheReadTokens =
    verifiedCacheRead > 0 ? verifiedCacheRead : undefined;
  sample.effectiveInputTokens = totalEffIn > 0 ? totalEffIn : undefined;
  sample.cacheCreationTokens =
    totalCacheWrite > 0 ? totalCacheWrite : undefined;
  sample.cacheHitRatePct =
    verifiedCacheRead > 0 && totalEffIn > 0
      ? Math.min(100, roundDigits((verifiedCacheRead / totalEffIn) * 100, 1))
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
        const passedList = list.filter((c) => isPassedCaseStatus(c.status));
        let pEffIn = 0;
        let pCacheRead = 0;
        let pVerifiedCacheRead = 0;
        for (const c of list) {
          const pFakeCache = isFakeCacheAnomalies(c.usageAudit?.anomalies);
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
          ...(pVerifiedCacheRead > 0
            ? { verifiedCacheReadTokens: pVerifiedCacheRead }
            : {}),
          ...(pEffIn > 0 ? { effectiveInputTokens: pEffIn } : {}),
          cacheHitRatePct:
            pVerifiedCacheRead > 0 && pEffIn > 0
              ? Math.min(
                  100,
                  roundDigits((pVerifiedCacheRead / pEffIn) * 100, 1),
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
        passed: isPassedCaseStatus(c.status),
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
  const avgCustomScore = mean(
    samples.map((s) => s.customScore),
    1,
  );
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
    cacheHitRatePct: computeAggregatedCacheHitRatePct(samples),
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
