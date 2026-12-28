import type { AssertionResult, ProtocolId } from "@llmcheck/spec";
import {
  createSeededRng,
  generateUniqueCspScheduleProblem,
  gradeCspScheduleAnswer,
  runCompanionAbilityQuickCheck,
  wilsonCi95,
} from "@llmcheck/fingerprint";
import { extractLastJsonObject } from "../helpers/json-extract.ts";
import { createUsageTracker, sendRaw } from "../helpers/raw-client.ts";
import {
  deriveStatusFromAssertions,
  type SuiteCaseDefinition,
} from "../types.ts";

/**
 * Exact Dijkstra solver on small directed graphs with non-negative weights.
 */
function solveShortestPath(
  nodeCount: number,
  edges: ReadonlyArray<{ from: number; to: number; weight: number }>,
  start: number,
  target: number,
): number {
  const dist = Array<number>(nodeCount).fill(Number.POSITIVE_INFINITY);
  const visited = Array<boolean>(nodeCount).fill(false);
  dist[start] = 0;

  for (let iter = 0; iter < nodeCount; iter++) {
    let u = -1;
    let best = Number.POSITIVE_INFINITY;
    for (let i = 0; i < nodeCount; i++) {
      if (!visited[i] && dist[i]! < best) {
        best = dist[i]!;
        u = i;
      }
    }
    if (u < 0 || u === target) break;
    visited[u] = true;
    for (const e of edges) {
      if (e.from === u && dist[u]! + e.weight < dist[e.to]!) {
        dist[e.to] = dist[u]! + e.weight;
      }
    }
  }
  return dist[target]!;
}

export function buildReasoningCase(
  protocol: ProtocolId,
  model: string,
): SuiteCaseDefinition {
  return {
    suiteId: "capability",
    caseId: `capability.${protocol}.reasoning`,
    title: `[${protocol}] Multi-step formal reasoning (weighted DAG shortest path & FSM trace)`,
    protocol,
    driver: "raw",
    model,
    estimatedTokens: 1200,
    run: async (ctx) => {
      const seed = ctx.plan.capability?.seed ?? (Date.now() ^ 0x22334455) >>> 0;
      const rng = createSeededRng(seed);

      // 1. Dynamic 5-node DAG with exact Dijkstra shortest path
      const edges = [
        { from: 0, to: 1, weight: rng.int(3, 14) },
        { from: 0, to: 2, weight: rng.int(4, 16) },
        { from: 1, to: 2, weight: rng.int(1, 7) },
        { from: 1, to: 3, weight: rng.int(6, 18) },
        { from: 2, to: 3, weight: rng.int(2, 9) },
        { from: 2, to: 4, weight: rng.int(10, 24) },
        { from: 3, to: 4, weight: rng.int(2, 11) },
      ];
      const exactShortest = solveShortestPath(5, edges, 0, 4);

      // 2. Dynamic 4-step deterministic state machine
      const initState = rng.int(10, 35);
      const add1 = rng.int(5, 19);
      const mul2 = rng.int(2, 4);
      const sub3 = rng.int(3, 15);
      const mod4 = rng.int(17, 43);
      const exactFsm =
        ((((initState + add1) * mul2 - sub3) % mod4) + mod4) % mod4;

      const graphDesc = edges
        .map((e) => `N${e.from} -> N${e.to} (cost ${e.weight})`)
        .join(", ");

      const prompt =
        `Solve both exact problems:\n` +
        `Problem A (Shortest Path): Directed weighted graph edges: ${graphDesc}. Find the minimum total cost from N0 to N4.\n` +
        `Problem B (State Machine): Start with x = ${initState}. Apply sequentially: (1) x = x + ${add1}; (2) x = x * ${mul2}; (3) x = x - ${sub3}; (4) x = x mod ${mod4} (non-negative remainder).\n` +
        `Reply with ONLY valid JSON: {"shortestPath": <integer>, "fsmResult": <integer>}`;

      const resp = await sendRaw(
        ctx,
        {
          messages: [{ role: "user", content: prompt }],
          maxTokens: ctx.plan.modelParams?.maxTokens ?? 1024,
          temperature: 0,
        },
        { timeoutMs: 45_000 },
      );

      const parsed = resp.ok ? extractLastJsonObject(resp.text) : null;
      const gotShortest =
        typeof parsed?.shortestPath === "number"
          ? parsed.shortestPath
          : Number.NaN;
      const gotFsm =
        typeof parsed?.fsmResult === "number" ? parsed.fsmResult : Number.NaN;
      const shortestOk =
        Number.isInteger(gotShortest) && gotShortest === exactShortest;
      const fsmOk = Number.isInteger(gotFsm) && gotFsm === exactFsm;
      const accuracy = (Number(shortestOk) + Number(fsmOk)) / 2;

      const assertions: AssertionResult[] = [
        {
          id: "reasoning_dag_shortest_path",
          ruleId: "LC-CAP-002",
          name: "Exact weighted DAG shortest path solved",
          passed: resp.ok && shortestOk,
          severity: "error",
          expected: String(exactShortest),
          actual: String(
            Number.isFinite(gotShortest) ? gotShortest : resp.text.slice(0, 60),
          ),
          message: shortestOk
            ? `Exact shortest path cost ${exactShortest} matched`
            : `Expected ${exactShortest}, observed ${gotShortest}`,
        },
        {
          id: "reasoning_fsm_trace",
          ruleId: "LC-CAP-002",
          name: "Exact 4-step deterministic FSM trace solved",
          passed: resp.ok && fsmOk,
          severity: "error",
          expected: String(exactFsm),
          actual: String(
            Number.isFinite(gotFsm) ? gotFsm : resp.text.slice(0, 60),
          ),
          message: fsmOk
            ? `Exact FSM final state ${exactFsm} matched`
            : `Expected ${exactFsm}, observed ${gotFsm}`,
        },
      ];

      return {
        status: deriveStatusFromAssertions(assertions),
        ruleId: "LC-CAP-002",
        assertions,
        usage: resp.usage,
        metrics: {
          seed,
          exactShortest,
          gotShortest,
          exactFsm,
          gotFsm,
          reasoningAccuracy: accuracy,
        },
      };
    },
  };
}

export function buildReasoningCspCase(
  protocol: ProtocolId,
  model: string,
): SuiteCaseDefinition {
  return {
    suiteId: "capability",
    caseId: `capability.${protocol}.reasoning_csp`,
    title: `[${protocol}] Unique-solution 5-task Logic Scheduling CSP (flagship discriminator)`,
    protocol,
    driver: "raw",
    model,
    estimatedTokens: 1500,
    run: async (ctx) => {
      const tracker = createUsageTracker(ctx);
      const baseSeed =
        ctx.plan.capability?.seed ?? (Date.now() ^ 0x77aa88bb) >>> 0;
      const trials = Math.max(
        1,
        Math.min(5, ctx.plan.capability?.trialsPerDimension ?? 1),
      );
      let passedTrials = 0;
      let scoreSum = 0;
      let lastSummary = "";

      for (let t = 0; t < trials; t++) {
        if (ctx.signal.aborted) break;
        const prob = generateUniqueCspScheduleProblem(baseSeed + t * 409);
        const resp = await tracker.send(
          {
            messages: [{ role: "user", content: prob.prompt }],
            maxTokens: ctx.plan.modelParams?.maxTokens ?? 1024,
            temperature: 0,
          },
          { timeoutMs: 45_000 },
        );

        if (!resp.ok) {
          lastSummary = `HTTP ${resp.statusCode}`;
          continue;
        }
        const graded = gradeCspScheduleAnswer(prob, resp.text);
        scoreSum += graded.score;
        lastSummary = graded.summary;
        if (graded.passed) passedTrials += 1;
      }

      const passRate = Math.round((passedTrials / trials) * 10_000) / 10_000;
      const meanConstraintScore =
        Math.round((scoreSum / trials) * 10_000) / 10_000;
      const ci95 = wilsonCi95(passedTrials, trials);

      const assertions: AssertionResult[] = [
        {
          id: "csp_unique_schedule",
          ruleId: "LC-CAP-007",
          name: `Solved unique 5-task Logic Scheduling CSP (${passedTrials}/${trials})`,
          passed: passedTrials === trials,
          severity: passedTrials === 0 ? "error" : "warning",
          formula: "passedTrials / trials === 1.0",
          threshold: `${trials}/${trials}`,
          observedValue: `${passedTrials}/${trials}`,
          expected: "Exact unique permutation satisfying 100% constraints",
          actual: lastSummary,
          message: `CSP pass@1=${passRate}, meanConstraintScore=${meanConstraintScore}, Wilson CI95=[${ci95[0]}, ${ci95[1]}]`,
        },
      ];

      return {
        status: deriveStatusFromAssertions(assertions),
        ruleId: "LC-CAP-007",
        assertions,
        usage: tracker.usage(),
        metrics: {
          seed: baseSeed,
          trials,
          passedTrials,
          passRate,
          meanConstraintScore,
          wilsonCi95: ci95,
        },
      };
    },
  };
}

export function buildQuickAbilityCase(
  protocol: ProtocolId,
  model: string,
): SuiteCaseDefinition {
  return {
    suiteId: "capability",
    caseId: `capability.${protocol}.quick_ability`,
    title: `[${protocol}] Companion quick ability check (parallel CSP schedule + SVG geometry precision)`,
    protocol,
    driver: "raw",
    model,
    estimatedTokens: 1800,
    run: async (ctx) => {
      const tracker = createUsageTracker(ctx);
      const quick = await runCompanionAbilityQuickCheck({
        protocol: ctx.protocol,
        model: ctx.model,
        seed: ctx.plan.capability?.seed,
        signal: ctx.signal,
        send: (req) => tracker.send(req, { timeoutMs: 45_000 }),
      });

      const assertions: AssertionResult[] = quick.items.map((item) => ({
        id: item.id,
        ruleId: "LC-CAP-008",
        name: item.title,
        passed: item.passed,
        severity: item.passed ? "info" : "error",
        expected: "100% deterministic constraints passed",
        actual: item.summary,
        message: item.summary,
      }));

      return {
        status: deriveStatusFromAssertions(assertions),
        ruleId: "LC-CAP-008",
        assertions,
        usage: tracker.usage(),
        metrics: {
          overallScore: quick.overallScore,
          passedCount: quick.passedCount,
          totalCount: quick.totalCount,
          items: quick.items,
        },
      };
    },
  };
}
