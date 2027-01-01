import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { forAll, forAllAsync } from "@llmcheck/spec/testing";
import {
  mkdtempSync,
  readFileSync,
  renameSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  AiJudgeRefSchema,
  CaseResultSchema,
  CaseStatusSchema,
  type CaseStatus,
  TestSetStandardSchema,
  LLMCheckError,
  RunRequestSchema,
  TestSetDefinitionSchema,
} from "@llmcheck/spec";
import {
  checkSandboxCodePolicy,
  evaluateDeclarativeRule,
  isSubsetMatch,
  runSandboxCheck,
} from "@llmcheck/suites";
import {
  BUILTIN_TEST_SET_TEMPLATES,
  ChannelCheckService,
  RelayAuditEngine,
  createLLMCheckRuntime,
  emptyScorecard,
  evaluateTestSetStandard,
  exportRunReport,
} from "../src/index.ts";
import { FaultyRelayMockServer } from "@llmcheck/test-fixtures";

function withTempEngine<T>(
  fn: (engine: RelayAuditEngine, dir: string) => Promise<T>,
  engineOpts?: { allowCustomSandbox?: boolean },
): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "llmcheck-testset-"));
  const engine = new RelayAuditEngine({
    storeOptions: { dataDir: dir, dbPath: join(dir, "state.db") },
    ...engineOpts,
  });
  return fn(engine, dir).finally(async () => {
    await engine.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
}

describe("Custom TestSets, Unified Rule Engine, Matrix, AI Review & Sandbox", () => {
  test("a test set identifier must resolve to one record before deletion", async () => {
    await withTempEngine(async (engine) => {
      const a = engine.cloneTestSet("tpl-cache-ttft-bar", { name: "first" });
      const b = engine.cloneTestSet(a.id, { name: "second" });
      // A pre-existing database may contain a name equal to another row's ID.
      const db = new Database(engine.store.dbPath);
      try {
        db.query("UPDATE test_sets SET name = ? WHERE id = ?").run(a.id, b.id);
      } finally {
        db.close();
      }
      expect(() => engine.deleteTestSet(a.id)).toThrow(/ambiguous/i);
      expect(
        engine
          .listTestSets()
          .map((t) => t.id)
          .sort(),
      ).toEqual([a.id, b.id].sort());
      expect(engine.deleteTestSet(b.id)).toBe(true);
      expect(engine.getTestSet(a.name)?.id).toBe(a.id);
      forAll({ seed: 0x341, trials: 12 }, (rng, n) => {
        const row = engine.cloneTestSet(a.id, { name: "row-" + n });
        expect(() => engine.updateTestSet(row.id, { name: a.id })).toThrow(
          LLMCheckError,
        );
        expect(() => engine.createTestSet({ ...row, name: a.id })).toThrow(
          LLMCheckError,
        );
        const key = rng.pick([row.name, row.id]);
        expect(engine.deleteTestSet(key)).toBe(true);
        expect(engine.deleteTestSet(key)).toBe(false);
        expect(engine.listTestSets().map((t) => t.id)).toEqual([a.id]);
      });
    });
  });

  test("a custom matrix covers every model or rejects the entire plan above 1000 cases", async () => {
    await withTempEngine(async (engine) => {
      await forAllAsync({ seed: 0x342, trials: 10 }, async (rng, n) => {
        const modelCount = n === 0 ? 6 : n === 1 ? 5 : rng.int(3, 9);
        const models = rng.shuffle(
          Array.from({ length: modelCount }, (_, i) => "m" + i),
        );
        const count = n < 2 ? 200 : rng.int(110, 200);
        const cases = Array.from({ length: count }, (_, i) => ({
          id: "c" + i,
          prompt: "ping",
        }));
        const input = RunRequestSchema.parse({ models, testSet: { cases } });
        if (modelCount * count > 1000) {
          await expect(engine.plan(input)).rejects.toThrow(/1000/);
        } else {
          const plan = await engine.plan(input);
          expect(plan.caseCount).toBe(modelCount * count);
          for (const model of models) {
            expect(plan.cases.filter((c) => c.model === model)).toHaveLength(
              count,
            );
          }
        }
      });
    });
  });

  test("merged default and case matrices never truncate individual variants", async () => {
    await withTempEngine(async (engine) => {
      for (const count of [3, 4, 5, 6]) {
        const definition = {
          defaults: { matrix: { temperatures: [0, 0.25, 0.5, 0.75, 1, 1.25] } },
          cases: [
            {
              id: "a",
              prompt: "ping",
              matrix: { maxTokens: [10, 20, 30, 40, 50, 60].slice(0, count) },
            },
          ],
        };
        const validation = engine.validateTestSet(definition);
        expect(validation.valid).toBe(count * 6 <= 24);
        if (validation.valid) {
          const plan = await engine.plan(
            RunRequestSchema.parse({ models: ["m"], testSet: definition }),
          );
          expect(plan.caseCount).toBe(count * 6);
        } else {
          expect(validation.issues.some((i) => i.message.includes("24"))).toBe(
            true,
          );
        }
      }
    });
  });

  test("drift monitors require a matching fingerprint probe even after a test set edit", async () => {
    await withTempEngine(async (engine) => {
      engine.upsertTarget({
        name: "relay",
        baseUrl: "http://127.0.0.1:1",
        apiKeyRef: "fixture",
        protocols: ["openai-chat"],
      });
      const definition = (probe: object) =>
        TestSetDefinitionSchema.parse({
          cases: [{ id: "c", prompt: "ping" }],
          probes: [{ id: "fp", suite: "fingerprint", ...probe }],
        });
      const set = engine.createTestSet({
        name: "drift-set",
        title: "drift",
        description: "",
        tags: [],
        definition: definition({}),
      });
      const input = {
        name: "drift",
        targetName: "relay",
        model: "gpt-5",
        mode: "full-blood-drift",
        protocol: "openai-chat",
        intervalSec: 60,
        preset: "smoke",
        enabled: true,
        testSetName: set.name,
        webhooks: [],
        consecutiveFailureThreshold: 1,
      } as const;
      const monitor = engine.createMonitor({ ...input, webhooks: [] });
      for (const override of [
        { enabled: false },
        { protocols: ["gemini-generate"] },
        { includeCases: ["no-match"] },
      ]) {
        engine.updateTestSet(set.id, { definition: definition(override) });
        expect(() =>
          engine.createMonitor({ ...input, webhooks: [], name: "invalid" }),
        ).toThrow(/fingerprint/i);
        const tick = await engine.runMonitorTick(monitor.id);
        expect(tick?.available).toBe(false);
        expect(tick?.errorCode).toMatch(/fingerprint/i);
        expect(engine.listRuns()).toHaveLength(0);
      }
    });
  });

  test("1. CRUD, versioning, template cloning, validation & secret isolation", async () => {
    await withTempEngine(async (engine) => {
      // Built-in templates are exposed when includeTemplates=true and are read-only
      const withTpls = engine.listTestSetSummaries({ includeTemplates: true });
      expect(withTpls.length).toBeGreaterThanOrEqual(4);
      expect(
        withTpls.some((t) => t.name === "tpl-cache-ttft-bar" && t.isTemplate),
      ).toBe(true);

      expect(() =>
        engine.updateTestSet("tpl-cache-ttft-bar", { title: "Modified" }),
      ).toThrow(LLMCheckError);

      // Clone template into editable TestSet
      const cloned = engine.cloneTestSet("tpl-cache-ttft-bar", {
        name: "my-cache-bar",
        title: "My Production Cache Bar",
      });
      expect(cloned.version).toBe(1);
      expect(cloned.isTemplate).toBeUndefined();
      expect(cloned.definition.probes.length).toBe(2);

      // Update increments version
      const updated = engine.updateTestSet("my-cache-bar", {
        tags: ["prod", "cache"],
      });
      expect(updated.version).toBe(2);
      expect(updated.tags).toEqual(["prod", "cache"]);

      // Secret isolation: raw apiKey/baseUrl rejected on judge ref
      const badJudge = TestSetDefinitionSchema.safeParse({
        defaults: {
          judge: {
            mode: "target",
            targetName: "judge-a",
            model: "gpt-5",
            apiKey: "sk-forbidden-secret",
          },
        },
        cases: [{ id: "q1", prompt: "hi", useTools: false }],
      });
      expect(badJudge.success).toBe(false);

      // aiReview without case judge or defaults.judge is rejected
      const missingJudge = TestSetDefinitionSchema.safeParse({
        cases: [
          {
            id: "q1",
            prompt: "hi",
            useTools: false,
            aiReview: { enabled: true, rubric: "Score 0-100" },
          },
        ],
      });
      expect(missingJudge.success).toBe(false);

      // Validation surfaces missing judge targets & baselines as warnings
      const report = engine.validateTestSet({
        defaults: {
          judge: {
            mode: "target",
            targetName: "uncreated-judge",
            model: "gpt-5",
          },
        },
        cases: [
          {
            id: "q1",
            prompt: "hello",
            useTools: false,
            aiReview: { enabled: true, rubric: "Grade clarity" },
          },
        ],
        standard: {
          baselineName: "missing-gold-baseline",
          rules: [],
        },
      });
      expect(report.valid).toBe(true);
      expect(report.warnings.length).toBe(2);

      // Export & Delete
      const yamlOut = engine.exportTestSet("my-cache-bar", "yaml");
      expect(yamlOut.content).toContain("my-cache-bar");
      expect(engine.deleteTestSet("my-cache-bar")).toBe(true);
      expect(engine.getTestSet("my-cache-bar")).toBeNull();
    });
  });

  test("2. Import YAML, JSON, JSONL & CSV (create + append + quoted CSV)", async () => {
    await withTempEngine(async (engine) => {
      const yamlDoc = `
name: imported-bar
title: Imported Bar
tags: [ci]
definition:
  cases:
    - id: ping
      prompt: Reply PONG
      useTools: false
      expectedText: PONG
`;
      const resYaml = engine.importTestSet({
        format: "yaml",
        content: yamlDoc,
        overwrite: false,
      });
      expect(resYaml.created).toBe(true);
      expect(resYaml.record.name).toBe("imported-bar");
      expect(resYaml.importedCasesCount).toBe(1);

      // Duplicate without overwrite throws conflict
      expect(() =>
        engine.importTestSet({
          format: "yaml",
          content: yamlDoc,
          overwrite: false,
        }),
      ).toThrow(LLMCheckError);

      // Append JSONL cases into existing TestSet
      const jsonl = [
        JSON.stringify({
          id: "math-1",
          prompt: "Compute 6*7",
          expected: "42",
          tags: "math,easy",
        }),
        JSON.stringify({
          id: "ping",
          prompt: "Duplicate id auto-disambiguates",
          expected: "OK",
        }),
      ].join("\n");
      const resJsonl = engine.importTestSet({
        format: "jsonl",
        content: jsonl,
        targetTestSet: "imported-bar",
        overwrite: false,
      });
      expect(resJsonl.created).toBe(false);
      expect(resJsonl.importedCasesCount).toBe(2);
      expect(resJsonl.record.definition.cases.length).toBe(3);
      expect(resJsonl.record.definition.cases.map((c) => c.id)).toEqual([
        "ping",
        "math-1",
        "ping_2",
      ]);

      // Import CSV with quoted comma values into new TestSet
      const csv = [
        "id,title,prompt,expected,tags",
        'c1,"Quote, Title","Say ""hello, world""",hello,"a;b"',
      ].join("\n");
      const resCsv = engine.importTestSet({
        format: "csv",
        content: csv,
        name: "csv-dataset",
        title: "CSV Dataset",
        overwrite: false,
      });
      expect(resCsv.created).toBe(true);
      expect(resCsv.record.definition.cases[0]?.prompt).toBe(
        'Say "hello, world"',
      );
      expect(resCsv.record.definition.cases[0]?.tags).toEqual(["a", "b"]);
    });
  });

  test("3. Fine-grained probe filter + parameter matrix + unified rules + immutable snapshot + MD/JUnit export", async () => {
    const mock = new FaultyRelayMockServer("healthy");
    const { baseUrl: mockBaseUrl } = await mock.start();
    try {
      await withTempEngine(async (engine) => {
        const ts = engine.createTestSet({
          name: "fine-grained-matrix",
          title: "Cache + Stream + Matrix Bar",
          description:
            "Tests probe filtering, parameter matrix, and summary rules",
          tags: ["prod"],
          definition: {
            defaults: {
              protocols: ["openai-chat"],
              crossProtocolMatrix: false,
              drivers: ["raw"],
              concurrency: 2,
              flakeRetries: 0,
              traceMode: "compact",
              budget: { maxUsd: 2.0, maxTokens: 300_000, timeoutMs: 120_000 },
              modelParams: { maxTokens: 256 },
              caseTimeoutMs: 30_000,
            },
            probes: [
              {
                id: "only-cache",
                label: "Prompt Cache Only",
                suite: "usage",
                enabled: true,
                includeRules: ["LC-USAGE-002"],
                required: true,
                weight: 40,
                tags: ["cache"],
              },
              {
                id: "only-stream",
                label: "SSE Stream Only",
                suite: "protocol",
                enabled: true,
                includeRules: ["LC-STREAM-002"],
                required: true,
                weight: 30,
                tags: ["stream"],
              },
            ],
            tools: [],
            cases: [
              {
                id: "compare-matrix",
                title: "Multi-Param Compare Case",
                tags: ["matrix"],
                required: false,
                weight: 30,
                thinkingModes: ["default"],
                useTools: false,
                system: "Be concise.",
                prompt: "Reply with PONG",
                streams: [false],
                toolChoice: "auto",
                calls: [],
                matrix: {
                  streams: [false, true],
                  temperatures: [0, 0.4],
                },
                rules: [
                  {
                    id: "c-non-empty",
                    field: "output.length",
                    op: ">",
                    target: 0,
                    caseSensitive: true,
                    severity: "hard_fail",
                    missingPolicy: "fail",
                    weight: 1,
                  },
                ],
              },
            ],
            standard: {
              baseRubric: "relay-production",
              verdictPolicy: {
                mode: "all_hard_and_score",
                passScore: 80,
                warnScore: 60,
                minPassRatio: 0.8,
                failOnRequiredCaseFailed: true,
                labels: {
                  pass: "达标（主用）",
                  warn: "备选",
                  fail: "拦截",
                },
              },
              rules: [
                {
                  id: "r-pass-rate",
                  label: "Pass rate >= 80%",
                  field: "cases.passRate",
                  op: ">=",
                  target: 80,
                  caseSensitive: true,
                  severity: "hard_fail",
                  missingPolicy: "fail",
                  weight: 50,
                },
                {
                  id: "r-ttft",
                  label: "P95 TTFT <= 5000ms",
                  field: "ttft.p95Ms",
                  op: "<=",
                  target: 5000,
                  caseSensitive: true,
                  severity: "hard_fail",
                  missingPolicy: "fail",
                  weight: 50,
                },
              ],
            },
          },
        });

        const handle = await engine.startRun(
          RunRequestSchema.parse({
            baseUrl: mockBaseUrl,
            apiKey: "sk-local-test-key",
            models: ["gpt-5"],
            testSetName: ts.name,
          }),
        );
        const summary = await handle.done;
        expect(summary.status).toBe("completed");
        expect(summary.testSetName).toBe("fine-grained-matrix");
        expect(summary.testSetVersion).toBe(1);
        expect(summary.evaluation?.verdict).toBe("pass");
        expect(summary.evaluation?.verdictLabel).toBe("达标（主用）");
        expect(summary.evaluation?.customScore).toBe(100);
        expect(summary.gatePassed).toBe(true);

        const detail = engine.getRun(summary.id)!;
        // Exactly 1 cache probe + 1 streaming probe + 4 matrix variants = 6 cases!
        expect(detail.cases.length).toBe(6);
        expect(
          detail.cases
            .filter((c) => c.suiteId === "usage")
            .map((c) => c.caseId),
        ).toEqual(["usage.openai-chat.prompt_cache"]);
        expect(
          detail.cases
            .filter((c) => c.suiteId === "protocol")
            .map((c) => c.caseId),
        ).toEqual(["protocol.openai-chat.streaming"]);
        expect(
          detail.cases.filter((c) => c.suiteId === "scenario").length,
        ).toBe(4);

        // Delete TestSet afterwards — historical RunDetail & snapshot remain intact!
        expect(engine.deleteTestSet(ts.id)).toBe(true);
        const reloaded = engine.getRun(summary.id)!;
        expect(reloaded.evaluation?.verdictLabel).toBe("达标（主用）");
        expect(reloaded.config.testSetSnapshot?.name).toBe(
          "fine-grained-matrix",
        );

        // Exports include custom evaluation rules
        const md = exportRunReport(engine, reloaded, "md", "zh").content;
        expect(md).toContain("自定义测试集判定规则明细");
        expect(md).toContain("达标（主用）");
        const junit = exportRunReport(engine, reloaded, "junit").content;
        expect(junit).toContain('classname="testset.rule.cases.passRate"');
      });
    } finally {
      await mock.stop();
    }
  });

  test("4. Attached AI Review (separate judge target + cost isolation) & Sandbox Script + Security Guard", async () => {
    const candidateServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return Response.json({
          id: "chatcmpl-cand",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content:
                  "```ts\nexport function doubleVal(n: number): number { return n * 2; }\n```",
              },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 18, total_tokens: 38 },
        });
      },
    });

    const judgeSecret = "sk-ultra-secret-judge-key-998877";
    let judgeSawAuth = "";
    const judgeServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        judgeSawAuth = req.headers.get("authorization") ?? "";
        return Response.json({
          id: "chatcmpl-judge",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: JSON.stringify({
                  score: 92,
                  passed: true,
                  reason: "Exact, clean TypeScript implementation.",
                }),
              },
              finish_reason: "stop",
            },
          ],
          usage: {
            prompt_tokens: 80,
            completion_tokens: 24,
            total_tokens: 104,
          },
        });
      },
    });

    try {
      await withTempEngine(
        async (engine) => {
          engine.upsertTarget({
            name: "saved-judge",
            baseUrl: judgeServer.url.origin,
            apiKeyRef: judgeSecret,
            protocols: ["openai-chat"],
            defaultModel: "gpt-5",
          });

          engine.createTestSet({
            name: "ai-and-sandbox-bar",
            title: "AI Review + Sandbox Bar",
            description:
              "Combines AI judge + sandbox code verification + unified rules",
            tags: ["coding"],
            definition: {
              defaults: {
                protocols: ["openai-chat"],
                crossProtocolMatrix: false,
                drivers: ["raw"],
                concurrency: 1,
                flakeRetries: 0,
                traceMode: "compact",
                budget: { maxUsd: 1.0, maxTokens: 100_000, timeoutMs: 60_000 },
                judge: {
                  mode: "target",
                  targetName: "saved-judge",
                  model: "gpt-5",
                  protocol: "openai-chat",
                  temperature: 0,
                  maxTokens: 256,
                },
                caseTimeoutMs: 30_000,
              },
              probes: [],
              tools: [],
              cases: [
                {
                  id: "double-fn",
                  title: "Export doubleVal",
                  tags: ["algo"],
                  required: true,
                  weight: 100,
                  thinkingModes: ["default"],
                  useTools: false,
                  prompt: "Export doubleVal(n)",
                  streams: [false],
                  toolChoice: "auto",
                  calls: [],
                  aiReview: {
                    enabled: true,
                    rubric: "Check correctness and TypeScript types (0-100)",
                    scale: "0-100",
                    passScore: 85,
                    includePrompt: true,
                    onError: "fail",
                    timeoutMs: 15_000,
                  },
                  sandboxCheck: {
                    enabled: true,
                    language: "typescript",
                    extractMode: "code_block",
                    testSource:
                      "assertEqual(doubleVal(21), 42); assertEqual(doubleVal(0), 0);",
                    timeoutMs: 5000,
                  },
                  rules: [
                    {
                      id: "c-ai",
                      field: "ai.score",
                      op: ">=",
                      target: 85,
                      caseSensitive: true,
                      severity: "hard_fail",
                      missingPolicy: "fail",
                      weight: 1,
                    },
                    {
                      id: "c-sb",
                      field: "script.passed",
                      op: "==",
                      target: true,
                      caseSensitive: true,
                      severity: "hard_fail",
                      missingPolicy: "fail",
                      weight: 1,
                    },
                  ],
                },
              ],
              standard: {
                baseRubric: "relay-production",
                verdictPolicy: {
                  mode: "all_hard_and_score",
                  passScore: 85,
                  warnScore: 70,
                  minPassRatio: 0.9,
                  failOnRequiredCaseFailed: true,
                  labels: { pass: "PASS", warn: "WARN", fail: "FAIL" },
                },
                rules: [
                  {
                    id: "r-ai-avg",
                    label: "AI Score >= 85",
                    field: "ai.avgScore",
                    op: ">=",
                    target: 85,
                    caseSensitive: true,
                    severity: "hard_fail",
                    missingPolicy: "fail",
                    weight: 100,
                  },
                ],
              },
            },
          });

          const handle = await engine.startRun(
            RunRequestSchema.parse({
              baseUrl: candidateServer.url.origin,
              apiKey: "sk-cand-key",
              models: ["gpt-5"],
              testSetName: "ai-and-sandbox-bar",
            }),
          );
          const summary = await handle.done;
          expect(summary.status).toBe("completed");
          expect(summary.evaluation?.verdict).toBe("pass");
          expect(summary.evaluation?.metrics["ai.avgScore"]).toBe(92);
          expect(summary.economics?.judgeCostUsd).toBeGreaterThan(0);
          expect(judgeSawAuth).toBe(`Bearer ${judgeSecret}`);

          // Judge secret is never leaked in persisted RunDetail or wires
          const detail = engine.getRun(summary.id)!;
          expect(JSON.stringify(detail)).not.toContain(judgeSecret);
          const wires = engine.getWireExchanges(summary.id);
          expect(JSON.stringify(wires)).not.toContain(judgeSecret);
        },
        { allowCustomSandbox: true },
      );

      // Verify custom sandbox is cleanly blocked by default (opt-in required)
      await withTempEngine(async (engine) => {
        engine.createTestSet({
          name: "sandbox-blocked-bar",
          title: "Sandbox Blocked",
          description: "",
          tags: [],
          definition: {
            defaults: {
              protocols: ["openai-chat"],
              crossProtocolMatrix: false,
              drivers: ["raw"],
              concurrency: 1,
              flakeRetries: 0,
              traceMode: "compact",
              caseTimeoutMs: 15_000,
            },
            probes: [],
            tools: [],
            cases: [
              {
                id: "sb-1",
                tags: [],
                required: true,
                weight: 1,
                thinkingModes: ["default"],
                useTools: false,
                prompt: "code",
                streams: [false],
                toolChoice: "auto",
                calls: [],
                sandboxCheck: {
                  enabled: true,
                  language: "typescript",
                  extractMode: "code_block",
                  testSource: "assertEqual(doubleVal(2), 4);",
                  timeoutMs: 3000,
                },
                rules: [],
              },
            ],
          },
        });
        const handle = await engine.startRun(
          RunRequestSchema.parse({
            baseUrl: candidateServer.url.origin,
            apiKey: "sk-cand-key",
            models: ["gpt-5"],
            testSetName: "sandbox-blocked-bar",
          }),
        );
        const summary = await handle.done;
        expect(summary.caseFailed).toBe(1);
        expect(summary.evaluation?.verdict).toBe("fail");
      });
    } finally {
      await candidateServer.stop(true);
      await judgeServer.stop(true);
    }
  });

  test("5. Baseline regression comparison + ChannelCheck + Monitor custom TestSet integration", async () => {
    // Pure unit verification of baseline regression logic (both directions)
    const ttftRegressed = evaluateDeclarativeRule(
      {
        id: "b-ttft",
        field: "ttft.p95Ms",
        op: "<=",
        target: 3000,
        caseSensitive: true,
        baselineCompare: { mode: "ratio", maxRegression: 0.2 },
        severity: "hard_fail",
        missingPolicy: "fail",
        weight: 10,
      },
      1500,
      { baselineValue: 1000 }, // +50% slower > +20% limit!
    );
    expect(ttftRegressed.status).toBe("fail");
    expect(ttftRegressed.baselineDelta).toBe(500);
    expect(ttftRegressed.baselineRegressionRatio).toBe(0.5);

    const cacheOk = evaluateDeclarativeRule(
      {
        id: "b-cache",
        field: "cache.hitRatePct",
        op: ">=",
        target: 50,
        caseSensitive: true,
        baselineCompare: { mode: "delta", maxRegression: 5 },
        severity: "hard_fail",
        missingPolicy: "fail",
        weight: 10,
      },
      78,
      { baselineValue: 80 }, // only -2pp <= 5pp limit
    );
    expect(cacheOk.status).toBe("pass");

    // End-to-end ChannelCheck + Monitor with custom TestSet
    const goodServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return Response.json({
          id: "ok-1",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: '{"status":"healthy"}' },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 6, total_tokens: 16 },
        });
      },
    });
    const badServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return Response.json({
          id: "bad-1",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: '{"status":"degraded"}' },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 6, total_tokens: 16 },
        });
      },
    });

    try {
      await withTempEngine(async (engine) => {
        engine.upsertTarget({
          name: "chan-good",
          baseUrl: goodServer.url.origin,
          apiKeyRef: "sk-good",
          protocols: ["openai-chat"],
        });
        engine.upsertTarget({
          name: "chan-bad",
          baseUrl: badServer.url.origin,
          apiKeyRef: "sk-bad",
          protocols: ["openai-chat"],
        });

        engine.createTestSet({
          name: "channel-json-bar",
          title: "Channel JSON Health Bar",
          description: "",
          tags: ["channel"],
          definition: {
            defaults: {
              protocols: ["openai-chat"],
              crossProtocolMatrix: false,
              drivers: ["raw"],
              concurrency: 1,
              flakeRetries: 0,
              traceMode: "compact",
              caseTimeoutMs: 15_000,
            },
            probes: [],
            tools: [],
            cases: [
              {
                id: "health-json",
                tags: ["core"],
                required: true,
                weight: 100,
                thinkingModes: ["default"],
                useTools: false,
                prompt: "Return health JSON",
                streams: [false],
                toolChoice: "auto",
                calls: [],
                rules: [
                  {
                    id: "c-status",
                    field: "output.json",
                    op: "json_path_eq",
                    jsonPath: "$.status",
                    target: "healthy",
                    caseSensitive: true,
                    severity: "hard_fail",
                    missingPolicy: "fail",
                    weight: 1,
                  },
                ],
              },
            ],
            standard: {
              baseRubric: "relay-production",
              verdictPolicy: {
                mode: "all_hard_and_score",
                passScore: 90,
                warnScore: 70,
                minPassRatio: 1,
                failOnRequiredCaseFailed: true,
                labels: {
                  pass: "渠道达标",
                  warn: "渠道告警",
                  fail: "渠道拦截",
                },
              },
              rules: [
                {
                  id: "r-pass",
                  field: "cases.passRate",
                  op: "==",
                  target: 100,
                  caseSensitive: true,
                  severity: "hard_fail",
                  missingPolicy: "fail",
                  weight: 100,
                },
              ],
            },
          },
        });

        // ChannelCheck using custom TestSet across both channels
        const checks = new ChannelCheckService(engine);
        const started = await checks.start({
          connections: [
            { targetName: "chan-good" },
            { targetName: "chan-bad" },
          ],
          models: ["gpt-5"],
          protocols: [],
          level: "quick",
          agents: [],
          tasks: ["cursor-chain"],
          steps: 1,
          rounds: 1,
          maxUsd: 1,
          testSetName: "channel-json-bar",
        });
        let report = checks.report(started.id);
        for (let i = 0; i < 60 && report.status === "running"; i++) {
          await Bun.sleep(25);
          report = checks.report(started.id);
        }
        expect(report.status).toBe("completed");
        expect(report.testSetName).toBe("channel-json-bar");
        const goodRank = report.rankings.find(
          (r) => r.channel === "chan-good",
        )!;
        const badRank = report.rankings.find((r) => r.channel === "chan-bad")!;
        expect(goodRank.evaluationVerdict).toBe("pass");
        expect(goodRank.verdictLabel).toBe("渠道达标");
        expect(goodRank.customScore).toBe(100);
        expect(badRank.evaluationVerdict).toBe("fail");
        expect(badRank.verdict).toBe("hold");
        expect(badRank.customScore).toBe(0);
        await checks.close();

        // Monitor bound to custom TestSet fails availability when custom standard fails
        const mon = engine.createMonitor({
          name: "mon-custom-bar",
          targetName: "chan-bad",
          model: "gpt-5",
          protocol: "openai-chat",
          intervalSec: 60,
          preset: "smoke",
          testSetName: "channel-json-bar",
          enabled: true,
          webhooks: [],
          consecutiveFailureThreshold: 1,
        });
        expect(mon.testSetName).toBe("channel-json-bar");
        const tick = await engine.runMonitorTick(mon.id);
        expect(tick).not.toBeNull();
        expect(tick!.available).toBe(false);
        expect(tick!.score).toBe(0);
        expect(tick!.errorCode).toBe("TESTSET_STANDARD_FAILED");
      });
    } finally {
      await goodServer.stop(true);
      await badServer.stop(true);
    }
  });

  test("6. Security & rule-engine regressions: MCP file I/O blocked, sandbox AST/escape guards, warn/info missingPolicy, strict numbers & reserved names", async () => {
    // 6a. Sandbox policy blocks comment-hidden imports, Unicode escapes, computed concat, and brace breakout
    expect(
      checkSandboxCodePolicy('/* hi */ import fs from "fs";'),
    ).not.toBeNull();
    expect(checkSandboxCodePolicy('const x = \\u0065val("1");')).not.toBeNull();
    expect(
      checkSandboxCodePolicy('const f = ""["con" + "structor"];'),
    ).not.toBeNull();
    const breakout = await runSandboxCheck({
      responseText: "export function ok() { return 1; }",
      config: {
        enabled: true,
        language: "typescript",
        extractMode: "raw",
        testSource: 'assert(true); }\nimport "fs";\nfunction x() {',
        timeoutMs: 2000,
      },
      allowCustomSandbox: true,
    });
    expect(breakout.passed).toBe(false);
    expect(breakout.blockedByPolicy).toBe(true);

    // 6b. warn/info missingPolicy never escalates to hard fail; failed info stays "info", not "pass"; strict number rejects "" / false
    const warnMissing = evaluateDeclarativeRule(
      {
        id: "w-miss",
        field: "cache.speedupRatio",
        op: ">=",
        target: 1.2,
        caseSensitive: true,
        severity: "warn",
        missingPolicy: "fail",
        weight: 10,
      },
      undefined,
    );
    expect(warnMissing.status).toBe("warn");

    const infoFailed = evaluateDeclarativeRule(
      {
        id: "i-fail",
        field: "ttft.p95Ms",
        op: "<=",
        target: 100,
        caseSensitive: true,
        severity: "info",
        missingPolicy: "skip",
        weight: 10,
      },
      500,
    );
    expect(infoFailed.status).toBe("info");
    expect(infoFailed.passed).toBe(false);

    const strictNum = evaluateDeclarativeRule(
      {
        id: "num-empty",
        field: "output.text",
        op: "<=",
        target: 10,
        caseSensitive: true,
        severity: "hard_fail",
        missingPolicy: "fail",
        weight: 1,
      },
      "",
    );
    expect(strictNum.passed).toBe(false);
    expect(strictNum.status).toBe("fail");

    // 6c. Shared MCP runtime (allowLocalFiles=false) blocks file read/write; reserved TestSet names rejected
    await withTempEngine(async (engine) => {
      const runtime = createLLMCheckRuntime(engine);
      const exportFileRes = await runtime.invoke({
        tool: "testset.export",
        input: {
          idOrName: "tpl-cache-ttft-bar",
          out: "/tmp/should-not-write.yaml",
        },
      });
      expect(exportFileRes.ok).toBe(false);

      const importFileRes = await runtime.invoke({
        tool: "testset.import",
        input: { file: "/etc/hosts" },
      });
      expect(importFileRes.ok).toBe(false);

      expect(() =>
        engine.createTestSet({
          name: "metrics-catalog",
          title: "Reserved",
          description: "",
          tags: [],
          definition: {
            defaults: {
              protocols: ["openai-chat"],
              crossProtocolMatrix: false,
              drivers: ["raw"],
              concurrency: 1,
              flakeRetries: 0,
              traceMode: "compact",
              caseTimeoutMs: 10_000,
            },
            probes: [],
            tools: [],
            cases: [
              {
                id: "q1",
                tags: [],
                required: false,
                weight: 1,
                thinkingModes: ["default"],
                useTools: false,
                prompt: "hi",
                streams: [false],
                toolChoice: "auto",
                calls: [],
                rules: [],
              },
            ],
          },
        }),
      ).toThrow(LLMCheckError);
    });
  });

  test("7. Review regressions: examples import, clone reserved names, ReDoS vs safe regexes, sandbox valid indexing, aiReview fail, toolChoice required, prompt-cache 3-turn rate, Anthropic thinking cap, pre-parsed plan inheritance & HTML eval", async () => {
    // 7a. Sandbox allows legitimate TS indexing while still blocking concatenated keys
    expect(
      checkSandboxCodePolicy(
        'export function f(xs: string[]) { return Object.keys(xs).sort()[0] ?? "0123"[0]; }',
      ),
    ).toBeNull();
    expect(
      checkSandboxCodePolicy(
        'export function f(s: string) { // returns fn()[0]\n return s.split(",")[1]; }',
      ),
    ).toBeNull();
    expect(
      checkSandboxCodePolicy('const x = ""["con" + "structor"];'),
    ).not.toBeNull();

    // 7b. ReDoS guard catches nested quantifiers & overlapping alternations (including json_schema pattern)
    //     WITHOUT over-restricting normal regexes
    for (const unsafe of [
      "(a+)+$",
      "(a|aa)+$",
      "(a{1,})+$",
      "((a+))+$",
      "(.*a){25}",
      "(\\w|\\d)+$",
    ]) {
      const res = evaluateDeclarativeRule(
        {
          id: "unsafe-re",
          field: "output.text",
          op: "regex",
          target: unsafe,
          caseSensitive: true,
          severity: "hard_fail",
          missingPolicy: "fail",
          weight: 1,
        },
        "a".repeat(30) + "!",
      );
      expect(res.passed).toBe(false);
      expect(res.message).toContain("catastrophic");
    }
    const unsafeSchemaRes = evaluateDeclarativeRule(
      {
        id: "unsafe-schema",
        field: "output.json",
        op: "json_schema",
        target: { type: "string", pattern: "(a+)+$" },
        caseSensitive: true,
        severity: "hard_fail",
        missingPolicy: "fail",
        weight: 1,
      },
      JSON.stringify("a".repeat(30) + "!"),
    );
    expect(unsafeSchemaRes.passed).toBe(false);
    expect(unsafeSchemaRes.message).toContain("catastrophic");

    for (const [safeRe, sample] of [
      ["^(yes|no)$", "yes"],
      ["(foo|bar)+", "foobar"],
      ["[a-z]+(\\s+[a-z]+)*", "hello world test"],
      ["(?:,\\s*\\d+)+", ", 1, 2, 3"],
      ["^(\\d+\\.)+\\d+$", "1.2.34"],
    ] as const) {
      const okRes = evaluateDeclarativeRule(
        {
          id: "safe-re",
          field: "output.text",
          op: "regex",
          target: safeRe,
          caseSensitive: true,
          severity: "hard_fail",
          missingPolicy: "fail",
          weight: 1,
        },
        sample,
      );
      expect(okRes.passed).toBe(true);
    }

    // 7c. isSubsetMatch ignores Object.prototype keys
    expect(isSubsetMatch({ a: 1 }, { a: 1 })).toBe(true);
    expect(
      isSubsetMatch({ a: 1 }, { toString: Object.prototype.toString }),
    ).toBe(false);

    // 7d. AiJudgeRefSchema permits mode="target" without explicit model (falls back to target defaultModel / candidate)
    expect(
      AiJudgeRefSchema.safeParse({ mode: "target", targetName: "judge-a" })
        .success,
    ).toBe(true);

    // 7e. all_hard_pass with 0 summary rules fails when cases fail and passes when cases pass
    const compareTpl = BUILTIN_TEST_SET_TEMPLATES.find(
      (t) => t.name === "tpl-param-matrix-compare",
    )!;
    const makeEvalCase = (status: "passed" | "failed") => ({
      id: `c_${status}`,
      runId: "r1",
      seq: 1,
      suiteId: "scenario" as const,
      caseId: "scenario.openai-chat.raw.reasoning-compare.json",
      title: "Compare",
      protocol: "openai-chat" as const,
      driver: "raw" as const,
      model: "gpt-5",
      status,
      severity: status === "failed" ? ("error" as const) : ("info" as const),
      attempts: 1,
      durationMs: 10,
      assertions: [],
      diagnostics: [],
      metrics: {},
      wireIds: [],
      createdAt: new Date().toISOString(),
    });
    const dummyScorecard = {
      overall: 0,
      grade: "F" as const,
      stability: {
        score: 0,
        testedCount: 1,
        passedCount: 0,
        highlights: [],
      },
      protocolCompliance: {
        score: 0,
        testedCount: 0,
        passedCount: 0,
        highlights: [],
      },
      billingIntegrity: {
        score: 0,
        testedCount: 0,
        passedCount: 0,
        highlights: [],
      },
      modelAuthenticity: {
        score: 0,
        testedCount: 0,
        passedCount: 0,
        highlights: [],
      },
    };
    const emptySummaryMetrics = {
      economics: {
        totalEstimatedCostUsd: 0,
        targetCostUsd: 0,
        validOutputTokens: 0,
      },
      errorBreakdown: {},
    };
    const failedEval = evaluateTestSetStandard({
      snapshot: {
        id: compareTpl.id,
        name: compareTpl.name,
        title: compareTpl.title,
        version: compareTpl.version,
        definition: compareTpl.definition,
      },
      cases: [makeEvalCase("failed")],
      summaryMetrics: emptySummaryMetrics,
      scorecard: dummyScorecard,
      fingerprintReports: [],
    });
    expect(failedEval.verdict).toBe("fail");

    const passedEval = evaluateTestSetStandard({
      snapshot: {
        id: compareTpl.id,
        name: compareTpl.name,
        title: compareTpl.title,
        version: compareTpl.version,
        definition: compareTpl.definition,
      },
      cases: [makeEvalCase("passed")],
      summaryMetrics: emptySummaryMetrics,
      scorecard: { ...dummyScorecard, overall: 100, grade: "A" },
      fingerprintReports: [],
    });
    expect(passedEval.verdict).toBe("pass");

    // 7f. Engine regressions: examples/custom-testset-bar.yaml import, clone reserved names,
    //     pre-parsed RunPlanInput inheritance, aiReview without explicit rule, toolChoice=required,
    //     missingPolicy="warn" on hard_fail case rule, prompt-cache 3-turn hitRatePct >= 40,
    //     non-adaptive Anthropic thinking in tpl-param-matrix-compare, and standalone HTML evaluation rendering
    const seenToolChoices: unknown[] = [];
    let cacheTurn = 0;
    const mockSrv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => {
        const url = new URL(req.url);
        const body = (await req.json()) as Record<string, unknown>;
        if (url.pathname.endsWith("/messages")) {
          // Anthropic Messages mock: verify thinking budget is not 400-clamped
          const thinking = body.thinking as
            { type?: string; budget_tokens?: number } | undefined;
          const maxTok = Number(body.max_tokens ?? 0);
          if (thinking?.type === "enabled" && maxTok <= 1024) {
            return Response.json(
              { error: { message: "max_tokens must exceed budget_tokens" } },
              { status: 400 },
            );
          }
          if (body.stream) {
            const sse = [
              `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_1", model: body.model, usage: { input_tokens: 10, cache_read_input_tokens: 0 } } })}`,
              `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}`,
              `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "SQLite vs Postgres bullets" } })}`,
              `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}`,
              `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 12 } })}`,
              `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}`,
            ].join("\n\n");
            return new Response(`${sse}\n\n`, {
              headers: { "content-type": "text/event-stream" },
            });
          }
          return Response.json({
            id: "msg_1",
            type: "message",
            role: "assistant",
            model: body.model,
            content: [{ type: "text", text: "SQLite vs Postgres bullets" }],
            stop_reason: "end_turn",
            usage: { input_tokens: 20, output_tokens: 12 },
          });
        }

        // OpenAI Chat mock
        const msgs =
          (body.messages as Array<{ role: string; content: string }>) ?? [];
        const sys = msgs.find((m) => m.role === "system")?.content ?? "";
        const user =
          msgs.filter((m) => m.role === "user").at(-1)?.content ?? "";

        // AI judge call
        if (sys.includes("impartial LLM evaluation judge")) {
          return Response.json({
            id: "chatcmpl_judge",
            object: "chat.completion",
            model: body.model,
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: JSON.stringify({
                    score: 15,
                    passed: false,
                    reason: "Incorrect answer",
                  }),
                },
                finish_reason: "stop",
              },
            ],
            usage: {
              prompt_tokens: 50,
              completion_tokens: 20,
              total_tokens: 70,
            },
          });
        }

        // Tool-calling scenario with toolChoice="required"
        if (Array.isArray(body.tools) && body.tools.length > 0) {
          seenToolChoices.push(body.tool_choice);
          const hasToolResult = msgs.some((m) => m.role === "tool");
          if (!hasToolResult) {
            return Response.json({
              id: "chatcmpl_tool_1",
              object: "chat.completion",
              model: body.model,
              choices: [
                {
                  index: 0,
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "call_req_1",
                        type: "function",
                        function: {
                          name: "lookup",
                          arguments: JSON.stringify({ key: "k1" }),
                        },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
              usage: {
                prompt_tokens: 25,
                completion_tokens: 10,
                total_tokens: 35,
              },
            });
          }
          // Compliant model: if tool_choice is still "required" on final turn, emit another tool call!
          if (body.tool_choice === "required") {
            return Response.json({
              id: "chatcmpl_tool_loop",
              object: "chat.completion",
              model: body.model,
              choices: [
                {
                  index: 0,
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "call_req_2",
                        type: "function",
                        function: {
                          name: "lookup",
                          arguments: JSON.stringify({ key: "k1" }),
                        },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
              usage: {
                prompt_tokens: 30,
                completion_tokens: 10,
                total_tokens: 40,
              },
            });
          }
          return Response.json({
            id: "chatcmpl_tool_final",
            object: "chat.completion",
            model: body.model,
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "FINAL_42" },
                finish_reason: "stop",
              },
            ],
            usage: {
              prompt_tokens: 35,
              completion_tokens: 8,
              total_tokens: 43,
            },
          });
        }

        // Prompt-cache 3-turn SSE mock (100% cache hit on turns 2 and 3)
        if (sys.includes("SYSTEM SPECIFICATION ARCHIVE")) {
          cacheTurn += 1;
          const cachedTokens = cacheTurn === 1 ? 0 : 2000;
          if (cacheTurn === 1) await Bun.sleep(40);
          else await Bun.sleep(5);
          const sse = [
            `data: ${JSON.stringify({ id: `chatcmpl_c${cacheTurn}`, object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta: { content: "S9" }, finish_reason: null }] })}`,
            `data: ${JSON.stringify({ id: `chatcmpl_c${cacheTurn}`, object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 2100, completion_tokens: 4, total_tokens: 2104, prompt_tokens_details: { cached_tokens: cachedTokens } } })}`,
            "data: [DONE]",
          ].join("\n\n");
          return new Response(`${sse}\n\n`, {
            headers: { "content-type": "text/event-stream" },
          });
        }

        // Default JSON reply
        return Response.json({
          id: "chatcmpl_def",
          object: "chat.completion",
          model: body.model,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: `Reply to: ${user}` },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
        });
      },
    });

    try {
      await withTempEngine(async (engine) => {
        const mockBase = `http://127.0.0.1:${mockSrv.port}/v1`;

        // Import examples/custom-testset-bar.yaml cleanly
        const exampleYaml = readFileSync(
          resolve(import.meta.dir, "../../../examples/custom-testset-bar.yaml"),
          "utf8",
        );
        const importedExample = engine.importTestSet({
          format: "yaml",
          name: "example-bar",
          content: exampleYaml,
          overwrite: false,
        });
        expect(importedExample.created).toBe(true);
        expect(importedExample.record.definition.probes.length).toBe(3);
        expect(importedExample.record.definition.cases.length).toBe(1);

        // clone() rejects reserved names & handles blank name safely
        expect(() =>
          engine.cloneTestSet("tpl-cache-ttft-bar", {
            name: "metrics-catalog",
          }),
        ).toThrow(LLMCheckError);
        const blankClone = engine.cloneTestSet("tpl-cache-ttft-bar", {
          name: "   ",
        });
        expect(blankClone.name).toBe("custom-testset");

        // Pre-parsed RunRequestSchema.parse({ ..., testSetName }) preserves TestSet defaults
        const preParsed = RunRequestSchema.parse({
          baseUrl: mockBase,
          apiKey: "sk-test-1234",
          models: ["claude-opus-4-6"],
          testSetName: "tpl-cache-ttft-bar",
        });
        const planned = await engine.plan(preParsed);
        expect(planned.caseCount).toBe(4); // 2 protocols x 2 probes from tpl-cache-ttft-bar

        // 1. aiReview without explicit ai.* rule fails case when judge scores 15/100;
        // 2. toolChoice: "required" switches to "none" on final turn and passes;
        // 3. missingPolicy: "warn" on hard_fail case rule yields "warning" (not "failed");
        // 4. 3-turn prompt-cache hits >= 40% cache.hitRatePct!
        const handle = await engine.startRun({
          baseUrl: mockBase,
          apiKey: "sk-test-1234",
          models: ["gpt-5"],
          testSet: {
            defaults: {
              protocols: ["openai-chat"],
              drivers: ["raw"],
              concurrency: 1,
              flakeRetries: 0,
              traceMode: "compact",
              caseTimeoutMs: 15_000,
              judge: { mode: "self" },
            },
            probes: [
              {
                id: "cache-3turn",
                suite: "usage",
                includeRules: ["LC-USAGE-002"],
                required: false,
                weight: 10,
                tags: [],
              },
            ],
            tools: [
              {
                name: "lookup",
                description: "Look up key",
                parameters: {
                  type: "object",
                  properties: { key: { type: "string" } },
                  required: ["key"],
                },
              },
            ],
            cases: [
              {
                id: "ai-no-explicit-rule",
                tags: [],
                required: false,
                weight: 1,
                thinkingModes: ["default"],
                useTools: false,
                prompt: "What is 2+2?",
                streams: [false],
                toolChoice: "auto",
                calls: [],
                rules: [],
                aiReview: {
                  enabled: true,
                  rubric: "Check math correctness",
                  scale: "0-100",
                  passScore: 80,
                  includePrompt: true,
                  onError: "warn",
                  timeoutMs: 10_000,
                },
              },
              {
                id: "tool-required-final",
                tags: [],
                required: false,
                weight: 1,
                thinkingModes: ["default"],
                useTools: true,
                prompt: "Look up k1 then answer FINAL_42",
                expectedText: "FINAL_42",
                streams: [false],
                toolChoice: "required",
                calls: [
                  {
                    name: "lookup",
                    arguments: { key: "k1" },
                    output: "42",
                  },
                ],
                rules: [],
              },
              {
                id: "warn-missing-metric",
                tags: [],
                required: false,
                weight: 1,
                thinkingModes: ["default"],
                useTools: false,
                prompt: "Say hello",
                streams: [false],
                toolChoice: "auto",
                calls: [],
                rules: [
                  {
                    id: "r-tps-missing",
                    field: "decodeTps",
                    op: ">=",
                    target: 20,
                    caseSensitive: true,
                    severity: "hard_fail",
                    missingPolicy: "warn",
                    weight: 1,
                  },
                ],
              },
            ],
            standard: {
              baseRubric: "relay-production",
              verdictPolicy: {
                mode: "all_hard_and_score",
                passScore: 80,
                warnScore: 60,
                minPassRatio: 0.8,
                failOnRequiredCaseFailed: false,
                labels: { pass: "Pass", warn: "Warn", fail: "Fail" },
              },
              rules: [
                {
                  id: "r-cache-bar",
                  label: "Cache Hit >= 40%",
                  field: "cache.hitRatePct",
                  op: ">=",
                  target: 40,
                  scope: { probeId: "cache-3turn" },
                  caseSensitive: true,
                  severity: "hard_fail",
                  missingPolicy: "fail",
                  weight: 100,
                },
              ],
            },
          },
        });

        const summary = await handle.done;
        const detail = engine.getRun(summary.id)!;

        const aiCase = detail.cases.find((c) =>
          c.caseId.includes("ai-no-explicit-rule"),
        )!;
        expect(aiCase.status).toBe("failed");
        expect(aiCase.metrics.compareOnly).toBe(false);

        const toolCase = detail.cases.find((c) =>
          c.caseId.includes("tool-required-final"),
        )!;
        expect(toolCase.status).toBe("passed");
        expect(seenToolChoices).toEqual(["required", "none"]);

        const warnCase = detail.cases.find((c) =>
          c.caseId.includes("warn-missing-metric"),
        )!;
        expect(warnCase.status).toBe("warning");

        const cacheRule = detail.evaluation?.ruleResults.find(
          (r) => r.ruleId === "r-cache-bar",
        );
        expect(cacheRule).toBeDefined();
        expect(cacheRule?.status).toBe("pass");
        expect(Number(cacheRule?.observedValue)).toBeGreaterThanOrEqual(60);

        // Standalone HTML export renders detail.evaluation
        const exportedHtml = exportRunReport(engine, detail, "html");
        expect(exportedHtml.content).toContain("Custom TestSet Evaluation");

        // Non-adaptive Anthropic model in tpl-param-matrix-compare does NOT hit synthetic HTTP 400
        const anthropicHandle = await engine.startRun({
          baseUrl: `http://127.0.0.1:${mockSrv.port}`,
          apiKey: "sk-ant-test-1234",
          models: ["claude-sonnet-4-5"],
          protocols: ["anthropic-messages"],
          testSetName: "tpl-param-matrix-compare",
        });
        const anthropicSummary = await anthropicHandle.done;
        expect(anthropicSummary.caseFailed).toBe(0);
        expect(anthropicSummary.evaluation?.verdict).toBe("pass");
      });
    } finally {
      await mockSrv.stop(true);
    }
  });
});

test("required probes and cases cannot disappear behind filters, and an empty plan never launches", async () => {
  await withTempEngine(async (engine) => {
    const ok = { id: "valid", prompt: "ping" };
    const mismatch = {
      id: "missing",
      prompt: "no",
      protocols: ["anthropic-messages"],
    };
    const filtered = {
      id: "filtered",
      suite: "protocol",
      includeCases: ["no-such-probe"],
    };
    for (const required of [false, true]) {
      for (const extra of [[], [ok]]) {
        for (const testSet of [
          { cases: [{ ...mismatch, required }, ...extra] },
          { cases: extra, probes: [{ ...filtered, required }] },
        ]) {
          const plan = RunRequestSchema.parse({
            baseUrl: "http://127.0.0.1:1",
            models: ["m"],
            testSet,
          });
          if (!required && extra.length) {
            expect((await engine.plan(plan)).caseCount).toBe(1);
          } else {
            await expect(engine.plan(plan)).rejects.toThrow(LLMCheckError);
            await expect(engine.startRun(plan)).rejects.toThrow(LLMCheckError);
          }
        }
      }
    }
    expect(engine.listRuns()).toHaveLength(0);
  });
});

test("named variants and dotted scenario names stay distinct across model and driver matrices", async () => {
  await withTempEngine(async (engine) => {
    await forAllAsync({ seed: 0x135, trials: 12 }, async (rng) => {
      const name = rng.string("a-b_.", 1, 10);
      const cases = [
        {
          id: "a",
          prompt: "ok",
          matrix: {
            variants: [
              { id: "enabled." + name },
              { id: name, thinkingMode: "enabled" },
            ],
          },
        },
        { id: "b.json", prompt: "ok" },
        { id: "b", prompt: "ok", matrix: { variants: [{ id: "json" }] } },
      ];
      for (const key of ["testSet", "scenarios"]) {
        const input = RunRequestSchema.parse({
          models: ["m/a", "m_a"],
          drivers: ["raw", "openai-sdk"],
          [key]: { cases },
        });
        const ids = (await engine.plan(input)).cases.map((c) => c.caseId);
        expect(new Set(ids).size).toBe(16);
      }
    });
  });
});

test("scenario estimates price the actual output limit of each variant for every turn", async () => {
  await withTempEngine(async (engine) => {
    await forAllAsync({ seed: 0x136, trials: 16 }, async (rng) => {
      const small = rng.int(4, 512),
        big = rng.int(4096, 64000);
      const cases = [
        { id: "a", prompt: "ok", matrix: { maxTokens: [small, big] } },
      ];
      for (const key of ["testSet", "scenarios"]) {
        const plan = await engine.plan(
          RunRequestSchema.parse({ models: ["gpt-4o"], [key]: { cases } }),
        );
        const [a, b] = plan.cases;
        expect(b!.estimatedTokens - a!.estimatedTokens).toBe(big - small);
        expect(b!.estimatedUsd).toBeGreaterThan(a!.estimatedUsd);
      }
    });
  });
});

test("distinct case IDs round-trip as separate artifacts despite long common prefixes and filename punctuation", async () => {
  await withTempEngine(async (engine) => {
    const runId = "run_matrix";
    for (const length of [1, 139, 140, 160]) {
      const base = "x".repeat(length);
      const ids = ["@m", "_m", "::q", "__q", "@n"].map((s) => base + s);
      for (const caseId of ids)
        engine.store.saveCaseArtifact({
          caseId,
          runId,
          model: caseId,
          protocol: "openai-chat",
          template: "scenario",
          driver: "raw",
          turns: [],
          fileDiffs: [],
          objectivePassed: true,
          createdAt: "2026-12-31",
        });
      for (const caseId of ids)
        expect(engine.getCaseArtifact(runId, caseId)?.model).toBe(caseId);
      expect(engine.getCaseArtifact(runId, base + "!m")).toBeNull();
    }
    expect(engine.listCaseArtifacts(runId)).toHaveLength(20);
    // Records imported under other file names are still addressed by identity.
    const dir = join(engine.store.artifactsDir, runId);
    const record = join(dir, readdirSync(dir)[0]!);
    const { caseId } = JSON.parse(readFileSync(record, "utf8"));
    renameSync(record, join(dir, "imported.json"));
    expect(engine.getCaseArtifact(runId, caseId)?.model).toBe(caseId);
    expect(engine.getCaseArtifact(runId, "imported")).toBeNull();
  });
});

test("partial probe options override only supplied fields, including an explicit zero", async () => {
  await withTempEngine(async (engine) => {
    for (const steps of [1, 5, 12]) {
      for (const padding of [undefined, 0, 100]) {
        const plan = await engine.plan(
          RunRequestSchema.parse({
            models: ["m"],
            longTask: {
              templates: ["long-output"],
              contextPressureTokens: 800,
              steps: 7,
            },
            testSet: {
              probes: [
                {
                  id: "one",
                  suite: "long-task",
                  options: {
                    longTask: {
                      steps,
                      ...(padding !== undefined
                        ? { contextPressureTokens: padding }
                        : {}),
                    },
                  },
                },
              ],
            },
          }),
        );
        expect(plan.caseCount).toBe(1);
        expect(plan.cases[0]!.caseId).toContain("long-output");
        expect(plan.estimatedTotalTokens).toBe(
          steps * (1200 + (padding ?? 800)),
        );
      }
    }
  });
});

test("effective Messages thinking limits are validated before planning for every matrix source", async () => {
  await withTempEngine(async (engine) => {
    for (const key of ["testSet", "scenarios"]) {
      for (const budgetTokens of [1024, 2048]) {
        for (const cap of [512, budgetTokens, budgetTokens + 1]) {
          for (const source of ["plan", "case", "variant", "matrix"]) {
            const modelParams = { maxTokens: cap };
            const input = {
              models: ["claude-sonnet-4-5"],
              protocols: ["anthropic-messages"],
              thinking: { budgetTokens },
              modelParams: source === "plan" ? modelParams : undefined,
              [key]: {
                cases: [
                  {
                    id: "think",
                    prompt: "ok",
                    modelParams: source === "case" ? modelParams : undefined,
                    matrix: {
                      variants: [
                        {
                          id: "v",
                          thinkingMode: "enabled",
                          modelParams:
                            source === "variant" ? modelParams : undefined,
                        },
                      ],
                      maxTokens: source === "matrix" ? [cap] : undefined,
                    },
                  },
                ],
              },
            };
            const plan = async () => engine.plan(RunRequestSchema.parse(input));
            if (cap <= budgetTokens)
              await expect(plan()).rejects.toThrow(/thinking budget/);
            else expect((await plan()).caseCount).toBe(1);
          }
        }
      }
    }
    expect(engine.listRuns()).toHaveLength(0);
  });
});

describe("TestSet evaluation regressions", () => {
  const template = BUILTIN_TEST_SET_TEMPLATES.find(
    (t) => t.name === "tpl-param-matrix-compare",
  )!;
  const defaults = {
    summaryMetrics: {
      economics: {
        totalEstimatedCostUsd: 0,
        targetCostUsd: 0,
        validOutputTokens: 0,
      },
      errorBreakdown: {},
    },
    scorecard: emptyScorecard(),
    fingerprintReports: [],
  };
  const makeCase = (status: CaseStatus, seq: number) =>
    CaseResultSchema.parse({
      id: "c" + seq,
      runId: "r1",
      seq,
      suiteId: "scenario",
      caseId: "scenario.openai-chat.raw.reasoning-compare.json." + seq,
      title: "Compare",
      protocol: "openai-chat",
      driver: "raw",
      model: "gpt-5",
      status,
      durationMs: 10,
      createdAt: "2026-12-01T00:00:00.000Z",
    });

  // 832a399, regression 7e. The template has no summary rules.
  test("all_hard_pass takes the worst actionable outcome and needs at least one executed case", () => {
    const outcomes = CaseStatusSchema.options;
    const verdicts = ["fail", "pass", "warn", "fail"] as const;
    const ranks = {
      skipped: 0,
      passed: 1,
      flaky: 2,
      warning: 2,
      failed: 3,
      error: 3,
    };
    for (const states of [
      [],
      ...outcomes.map((a) => [a]),
      ...outcomes.flatMap((a) => outcomes.map((b) => [a, b])),
    ]) {
      const worst = Math.max(0, ...states.map((s) => ranks[s]));
      for (const overall of [0, 100]) {
        const result = evaluateTestSetStandard({
          ...defaults,
          snapshot: template,
          cases: states.map(makeCase),
          scorecard: {
            ...defaults.scorecard,
            overall,
            grade: overall ? "A" : "F",
          },
        });
        expect(result.verdict, states.join(",")).toBe(verdicts[worst]!);
      }
    }
  });

  // 511cc53. Zero is a measured hit rate, an absent speedup is unobserved.
  test("weighted cache warnings earn partial credit only for observed metrics", () => {
    forAll({ seed: 0x511cc53, trials: 32 }, (rng, i) => {
      const passWeight = i === 0 ? 0 : rng.int(1, 100);
      const warnWeight = rng.int(1, 100);
      const passed = {
        id: "ok",
        field: "cases.passedCount",
        op: ">=",
        target: 1,
        weight: passWeight,
      };
      for (const [field, observed, credit] of [
        ["cache.speedupRatio", undefined, 0],
        ["cache.hitRatePct", 0, 60],
      ] as const) {
        const warn = {
          id: "cache",
          field,
          op: ">=",
          target: 1,
          severity: "warn",
          missingPolicy: "warn",
          weight: warnWeight,
        };
        const standard = TestSetStandardSchema.parse({
          verdictPolicy: { mode: "weighted_score" },
          rules: rng.shuffle([passed, warn]),
        });
        const report = evaluateTestSetStandard({
          ...defaults,
          snapshot: {
            ...template,
            definition: { ...template.definition, standard },
          },
          cases: [
            {
              ...makeCase("passed", 1),
              usage: { inputTokens: 100, cacheReadInputTokens: 0 },
            },
          ],
        });
        expect(report.warnings).toBe(1);
        expect(report.metrics[field]).toBe(observed);
        expect(report.customScore).toBe(
          Math.round(
            (100 * passWeight + credit * warnWeight) /
              (passWeight + warnWeight),
          ),
        );
      }
    });
  });
});
