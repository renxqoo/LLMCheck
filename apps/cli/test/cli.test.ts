import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CliIo } from "@renxqoo/toolkit/cli";
import { RelayAuditEngine } from "@llmcheck/core";
import { FaultyRelayMockServer } from "@llmcheck/test-fixtures";
import {
  TestSetDefinitionSchema,
  RunStatusSchema,
  type RunStatus,
} from "@llmcheck/spec";
import { createLLMCheckCli, deriveCiExitCode } from "../src/app.ts";
import { runInteractiveWizard } from "../src/wizard.ts";
import {
  formatBaselineListHuman,
  formatCatalogHuman,
  formatCurlHuman,
  formatDiffHuman,
  formatDoctorHuman,
  formatFingerprintHuman,
  formatPlanHuman,
  formatRunHuman,
  formatTargetListHuman,
  formatTimelineHuman,
  renderLiveEventLine,
} from "../src/formatters.ts";

function captureIo(): {
  io: CliIo;
  getStdout: () => string;
  getStderr: () => string;
} {
  let out = "";
  let err = "";
  return {
    io: {
      stdout: {
        write: (c: string) => {
          out += c;
        },
        isTTY: false,
      },
      stderr: {
        write: (c: string) => {
          err += c;
        },
        isTTY: false,
      },
      stdin: { isTTY: false, readAll: async () => "" },
    },
    getStdout: () => out,
    getStderr: () => err,
  };
}

describe("@llmcheck/cli (@renxqoo/toolkit)", () => {
  let tempDir: string;
  let mock: FaultyRelayMockServer;
  let mockUrl: string;
  let engine: RelayAuditEngine;

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "rp-cli-test-"));
    mock = new FaultyRelayMockServer("healthy");
    mockUrl = (await mock.start()).baseUrl;
    engine = new RelayAuditEngine({
      storeOptions: { dataDir: tempDir, dbPath: join(tempDir, "cli.db") },
    });
  });

  afterAll(async () => {
    await engine.dispose();
    mock.stop();
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("executes doctor, target.add, plan, run, and mcp config via @renxqoo/toolkit CLI", async () => {
    const cli = createLLMCheckCli({ engine, streamLiveEvents: false });

    const docIo = captureIo();
    expect(await cli.execute(["doctor", "--json"], docIo.io)).toBe(0);
    const docJson = JSON.parse(docIo.getStdout());
    expect(docJson.data.drivers.length).toBe(8);

    const addIo = captureIo();
    expect(
      await cli.execute(
        [
          "target.add",
          "mock-main",
          "--base-url",
          mockUrl,
          "--api-key",
          "sk-cli-secret-987654321",
          "--protocols",
          "openai-chat,anthropic-messages",
          "--json",
        ],
        addIo.io,
      ),
    ).toBe(0);
    expect(addIo.getStdout()).not.toContain("987654321");

    const planIo = captureIo();
    expect(
      await cli.execute(
        [
          "plan",
          "--target",
          "mock-main",
          "--models",
          "claude-opus-4-6",
          "--preset",
          "smoke",
          "--json",
        ],
        planIo.io,
      ),
    ).toBe(0);
    const planJson = JSON.parse(planIo.getStdout());
    expect(planJson.data.caseCount).toBeGreaterThanOrEqual(2);

    const runIo = captureIo();
    expect(
      await cli.execute(
        [
          "run",
          "--target",
          "mock-main",
          "--models",
          "claude-opus-4-6",
          "--protocols",
          "openai-chat,anthropic-messages",
          "--preset",
          "smoke",
          "--json",
        ],
        runIo.io,
      ),
    ).toBe(0);
    const runJson = JSON.parse(runIo.getStdout());
    expect(runJson.data.summary.status).toBe("completed");
    expect(runJson.data.summary.caseFailed).toBe(0);

    const mcpIo = captureIo();
    expect(await cli.execute(["mcp", "config"], mcpIo.io)).toBe(0);
    expect(mcpIo.getStdout()).toContain("mcpServers");

    // Public catalog, timeline, redacted curl & Golden Baseline commands
    const catIo = captureIo();
    expect(await cli.execute(["catalog", "--json"], catIo.io)).toBe(0);
    const catJson = JSON.parse(catIo.getStdout());
    expect(catJson.data.catalog.length).toBeGreaterThanOrEqual(17);
    expect(catJson.data.rubrics.length).toBe(3);

    const runId = runJson.data.summary.id as string;
    const tlIo = captureIo();
    expect(await cli.execute(["runs.timeline", runId, "--json"], tlIo.io)).toBe(
      0,
    );
    const tlJson = JSON.parse(tlIo.getStdout());
    expect(tlJson.data.events.length).toBeGreaterThan(2);

    const curlIo = captureIo();
    expect(await cli.execute(["runs.curl", runId, "--json"], curlIo.io)).toBe(
      0,
    );
    const curlJson = JSON.parse(curlIo.getStdout());
    expect(curlJson.data.commands.length).toBeGreaterThan(0);
    expect(curlIo.getStdout()).not.toContain("987654321");

    const blSetIo = captureIo();
    expect(
      await cli.execute(
        ["baseline.set", "cli-gold", runId, "--json"],
        blSetIo.io,
      ),
    ).toBe(0);
    const blListIo = captureIo();
    expect(await cli.execute(["baseline.list", "--json"], blListIo.io)).toBe(0);
    expect(blListIo.getStdout()).toContain("cli-gold");
  });

  test("run flags and config files override only supplied TestSet fields, including zero and schema defaults", async () => {
    const cli = createLLMCheckCli({ engine, streamLiveEvents: false });
    const defaults = {
      budget: { maxUsd: 0.05, timeoutMs: 8000, maxTokens: 5000 },
      modelParams: { temperature: 0.2, maxTokens: 90 },
      thinking: {
        enabled: false,
        highEffort: "medium",
        budgetTokens: 1200,
        verifyTamperedSignature: false,
      },
    };
    const set = engine.createTestSet({
      name: "options",
      title: "Options",
      description: "",
      tags: [],
      definition: TestSetDefinitionSchema.parse({
        defaults,
        cases: [{ id: "a", prompt: "Hello", streams: [false] }],
      }),
    });
    for (const [flags, overrides] of [
      [
        [
          "--max-tokens",
          "3000",
          "--temperature",
          "0",
          "--thinking-budget",
          "2048",
        ],
        {
          budget: { maxTokens: 3000 },
          modelParams: { temperature: 0 },
          thinking: { budgetTokens: 2048 },
        },
      ],
      [
        [
          "--max-budget-usd",
          "1",
          "--max-output-tokens",
          "128",
          "--thinking-effort",
          "high",
        ],
        {
          budget: { maxUsd: 1 },
          modelParams: { maxTokens: 128 },
          thinking: { enabled: true, highEffort: "high" },
        },
      ],
    ] as const) {
      const path = join(tempDir, "options.json");
      writeFileSync(
        path,
        JSON.stringify({
          baseUrl: mockUrl,
          apiKey: "sk-local-options",
          models: ["gpt-5"],
          testSetName: set.name,
          ...overrides,
        }),
      );
      for (const args of [
        [
          "run",
          "--base-url",
          mockUrl,
          "--api-key",
          "sk-local-options",
          "--models",
          "gpt-5",
          "--test-set",
          set.name,
          ...flags,
        ],
        ["run.config", path],
      ]) {
        const io = captureIo();
        await cli.execute([...args, "--json"], io.io);
        const { data } = JSON.parse(io.getStdout());
        expect(data?.summary?.status, io.getStderr()).toBe("completed");
        const { config } = engine.getRun(data.summary.id)!;
        for (const key of ["budget", "thinking", "modelParams"] as const)
          expect(config[key]).toMatchObject({
            ...defaults[key],
            ...overrides[key],
          });
      }
    }
  });

  test("run.config --dry-run plans the OpenAI example without starting a run or resolving a key", async () => {
    const cli = createLLMCheckCli({ engine, streamLiveEvents: false });
    const before = engine.listRuns();
    const io = captureIo();
    const code = await cli.execute(
      [
        "run.config",
        join(import.meta.dir, "../../../examples/tool-auto.yaml"),
        "--dry-run",
        "--json",
      ],
      io.io,
    );
    expect(code).toBe(0);
    const { data } = JSON.parse(io.getStdout());
    expect(data.caseCount).toBe(18);
    expect(data.cases).toContainEqual(
      expect.objectContaining({
        caseId:
          "scenario.openai-responses.openai-sdk.lookup.stream@gemini-4-neon",
        driver: "openai-sdk",
      }),
    );
    expect(engine.listRuns()).toEqual(before);
  });

  test("runs declarative YAML config and exports JUnit XML report", async () => {
    const cli = createLLMCheckCli({ engine, streamLiveEvents: false });
    const yamlPath = join(tempDir, "audit.yaml");
    const junitPath = join(tempDir, "report.xml");
    writeFileSync(
      yamlPath,
      [
        `baseUrl: "${mockUrl}"`,
        `apiKey: "sk-yaml-test"`,
        `models:`,
        `  - "claude-opus-4-6"`,
        `protocols:`,
        `  - "openai-chat"`,
        `preset: "smoke"`,
      ].join("\n"),
      "utf8",
    );

    const io = captureIo();
    const code = await cli.execute(
      [
        "run.config",
        yamlPath,
        "--format",
        "junit",
        "--out",
        junitPath,
        "--json",
      ],
      io.io,
    );
    expect(code).toBe(0);
    const xml = readFileSync(junitPath, "utf8");
    expect(xml).toContain("<testsuites");
    expect(xml).toContain("protocol.openai-chat.basic");
  });

  test("returns deterministic non-zero CI exit codes on failed quality gate and supports env: keys in YAML", async () => {
    const cli = createLLMCheckCli({ engine, streamLiveEvents: false });
    process.env.LC_TEST_YAML_KEY = "sk-resolved-from-env-123456";
    mock.setMode("http_200_empty");
    try {
      const yamlPath = join(tempDir, "gate-fail.yaml");
      writeFileSync(
        yamlPath,
        [
          `baseUrl: "${mockUrl}"`,
          `apiKey: "env:LC_TEST_YAML_KEY"`,
          `models: ["claude-opus-4-6"]`,
          `protocols: ["openai-chat"]`,
          `preset: "smoke"`,
          `qualityGate:`,
          `  minOverallScore: 95`,
        ].join("\n"),
        "utf8",
      );
      const io = captureIo();
      const exitCode = await cli.execute(
        ["run.config", yamlPath, "--json"],
        io.io,
      );
      expect(exitCode).toBe(1);
      expect(io.getStdout()).not.toContain("sk-resolved-from-env");
    } finally {
      delete process.env.LC_TEST_YAML_KEY;
      mock.setMode("healthy");
    }
  });

  test("renderLiveEventLine displays ~ icon for flaky cases instead of failure X", () => {
    const line = renderLiveEventLine({
      type: "case.finished",
      seq: 2,
      runId: "run_test",
      timestamp: "2026-12-16T00:00:00.000Z",
      result: {
        id: "case_1",
        runId: "run_test",
        seq: 1,
        suiteId: "protocol",
        caseId: "protocol.openai-chat.streaming",
        title: "streaming",
        protocol: "openai-chat",
        driver: "raw",
        model: "deepseek-flash",
        status: "flaky",
        severity: "warning",
        attempts: 2,
        durationMs: 1200,
        ttftMs: 200,
        assertions: [],
        diagnostics: [],
        metrics: {},
        wireIds: [],
        createdAt: "2026-12-16T00:00:00.000Z",
      },
    });
    expect(line).toContain("  ~ protocol.openai-chat.streaming [FLAKY]");
  });

  const nonSuccessCode: Record<RunStatus, number> = {
    pending: 1,
    running: 1,
    completed: 1,
    cancelled: 1,
    failed: 3,
    budget_exceeded: 3,
    aborted_on_restart: 3,
  };

  test.each(RunStatusSchema.options)(
    "deriveCiExitCode respects status %s regardless of translated gate messages",
    (status) => {
      for (const gatePassed of [true, false]) {
        for (const gateFailures of [
          [],
          ["检测到疑似模型替换"],
          ["Model tampering confirmed"],
          ["No TAMPERING detected", "Score below minimum"],
        ]) {
          const result = { status, gatePassed, gateFailures };
          for (const gateFailureCodes of [
            undefined,
            [],
            ["MIN_OVERALL_SCORE"],
          ]) {
            const code = deriveCiExitCode({ ...result, gateFailureCodes });
            expect(code).toBe(
              status === "completed" && gatePassed ? 0 : nonSuccessCode[status],
            );
          }
          for (const gateFailureCodes of [
            ["TAMPERED_MODEL"],
            ["MIN_OVERALL_SCORE", "TAMPERED_MODEL"],
          ]) {
            expect(deriveCiExitCode({ ...result, gateFailureCodes })).toBe(3);
          }
        }
      }
    },
  );

  test("CLI human formatters safely degrade on malformed inputs without throwing TypeError", () => {
    const formatters = [
      formatDoctorHuman,
      formatRunHuman,
      formatFingerprintHuman,
      formatPlanHuman,
      formatDiffHuman,
      formatTargetListHuman,
      formatCatalogHuman,
      formatTimelineHuman,
      formatCurlHuman,
      formatBaselineListHuman,
    ];
    const invalidInputs: unknown[] = [
      null,
      undefined,
      "invalid",
      42,
      [],
      {},
      { summary: { scorecard: null } },
      { report: 123 },
      { drivers: [null, 123, {}] },
      { events: [null, { type: "case.finished" }] },
    ];

    for (const formatter of formatters) {
      for (const sample of invalidInputs) {
        const output = formatter(sample);
        expect(typeof output).toBe("string");
      }
    }
  });

  test("run --dry-run renders human audit plan instead of run summary fallback", async () => {
    const cli = createLLMCheckCli({ engine, streamLiveEvents: false });
    const io = captureIo();
    io.io.stdout.isTTY = true;
    const code = await cli.execute(
      [
        "run",
        "--target",
        "mock-main",
        "--models",
        "claude-opus-4-6",
        "--protocols",
        "openai-chat",
        "--preset",
        "smoke",
        "--dry-run",
      ],
      io.io,
    );
    expect(code).toBe(0);
    const out = io.getStdout();
    expect(out).toContain("Dry-Run Audit Plan");
    expect(out).toContain("Cases : 2");
    expect(out).not.toContain('"caseCount"');
  });

  test("runInteractiveWizard exits cleanly without blocking when AbortSignal is already aborted", async () => {
    const ac = new AbortController();
    ac.abort(new Error("SIGINT"));
    const exitCode = await runInteractiveWizard(engine, ac.signal);
    expect(exitCode).toBe(130);
  });
});
