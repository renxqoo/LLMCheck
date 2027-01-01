import {
  isCursorTemplate,
  type CaseResult,
  type ProtocolId,
} from "@llmcheck/spec";

const AGENT_LABELS: Record<string, string> = {
  "pi-agent": "Pi",
  "claude-agent-sdk": "Claude",
  "codex-sdk": "Codex",
};

export interface CompatibilityTable {
  readonly title: string;
  readonly note: string;
  readonly headers: string[];
  readonly rows: string[][];
}

function rowName(c: CaseResult): string | undefined {
  const parts = c.caseId.split("@")[0]?.split(".");
  if (c.suiteId === "long-task" && isCursorTemplate(parts?.[3])) {
    return `${AGENT_LABELS[c.driver] ?? c.driver} · ${parts?.[3]}`;
  }
  if (c.suiteId !== "scenario" || !parts?.[3]) return undefined;
  const { caseBaseId, stream, thinkingMode } = c.metrics;
  const scenario = caseBaseId ?? parts[3].replaceAll("~", ".");
  const mode =
    typeof stream === "boolean" ? (stream ? "stream" : "json") : parts[4];
  const thinking =
    thinkingMode ??
    (parts[5] === "enabled" || parts[5] === "disabled" ? parts[5] : "default");
  return [scenario, c.driver, mode, thinking].join(" · ");
}

function countResults(cases: readonly CaseResult[]): string {
  if (!cases.length) return "—";
  const warnings = cases.filter((c) => c.status === "warning").length;
  const passed = cases.filter(
    (c) => c.status === "passed" || c.status === "flaky",
  ).length;
  return (
    `${passed}/${cases.length}` +
    (warnings ? ` (${warnings} warning${warnings === 1 ? "" : "s"})` : "")
  );
}

export function compatibilityTables(
  cases: readonly CaseResult[],
  protocols: readonly ProtocolId[],
): CompatibilityTable[] {
  const groups = new Map<string, CaseResult[]>();
  const models = new Map<string, CaseResult[]>();
  for (const c of cases) {
    const key = rowName(c);
    if (!key) continue;
    const list = groups.get(key) ?? [];
    list.push(c);
    groups.set(key, list);
    const perModel = models.get(c.model) ?? [];
    perModel.push(c);
    models.set(c.model, perModel);
  }
  if (!groups.size) return [];

  const tasks = Array.from(groups, ([label, items]) => [
    label,
    ...protocols.map((p) =>
      countResults(items.filter((c) => c.protocol === p)),
    ),
  ]);
  const agents = [
    ...new Set(
      cases
        .filter((c) => c.suiteId === "long-task" && rowName(c))
        .map((c) => c.driver),
    ),
  ];

  const byModel = Array.from(models, ([model, items]) => {
    const passed = items.filter(
      (c) => c.status === "passed" || c.status === "flaky",
    ).length;
    const warnings = items.filter((c) => c.status === "warning").length;
    const failures = items.filter(
      (c) => c.status === "failed" || c.status === "error",
    ).length;
    const row = [
      model,
      String(passed),
      String(warnings),
      String(failures),
      String(items.length - passed - warnings - failures),
    ];
    for (const driver of agents) {
      const chains = items.filter(
        (c) => c.driver === driver && rowName(c) && c.suiteId === "long-task",
      );
      row.push(
        chains
          .map((c) => {
            const { stepsExecuted, targetSteps } = c.metrics ?? {};
            const taskSlug = c.caseId.split("@")[0]?.split(".")[3] ?? "";
            return (
              `${taskSlug} ` +
              (typeof stepsExecuted === "number" &&
              typeof targetSteps === "number"
                ? `${stepsExecuted}/${targetSteps} ${c.status}`
                : c.status)
            );
          })
          .join(", ") || "—",
      );
    }
    return row;
  });

  return [
    {
      title: "Protocol and agent results",
      note: "Passed / total. Warnings are counted separately. Missing reasoning usage cannot confirm that thinking was disabled.",
      headers: ["Task", ...protocols],
      rows: tasks,
    },
    {
      title: "Results by model",
      note: "Scenario and multi-step agent cases only. Other includes skipped and flaky cases.",
      headers: [
        "Model",
        "Passed",
        "Warnings",
        "Failed",
        "Other",
        ...agents.map((d) => `${AGENT_LABELS[d] ?? d} steps and result`),
      ],
      rows: byModel,
    },
  ];
}
