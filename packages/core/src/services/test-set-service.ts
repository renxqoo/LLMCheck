import {
  CaseColumnMappingSchema,
  LLMCheckError,
  TestSetCaseSchema,
  TestSetCreateInputSchema,
  TestSetDefinitionSchema,
  TestSetImportInputSchema,
  TestSetUpdateInputSchema,
  type TestSetCase,
  type TestSetCreateInput,
  type TestSetImportInput,
  type TestSetRecord,
  type TestSetSummary,
  type TestSetUpdateInput,
} from "@llmcheck/spec";
import type { ListTestSetsFilter, RelayStore } from "../storage/interfaces.ts";
import {
  BUILTIN_TEST_SET_TEMPLATES,
  findBuiltinTestSetTemplate,
} from "./test-set-templates.ts";

export interface TestSetValidationReport {
  readonly valid: boolean;
  readonly issues: Array<{ path: string; message: string }>;
  readonly warnings: string[];
  readonly stats: {
    readonly enabledProbes: number;
    readonly caseCount: number;
    readonly ruleCount: number;
    readonly hasAiReview: boolean;
    readonly hasSandboxCheck: boolean;
  };
}

export function summarizeTestSet(record: TestSetRecord): TestSetSummary {
  const def = record.definition;
  const probeCount = def.probes.filter((p) => p.enabled !== false).length;
  const caseCount = def.cases.length;
  const ruleCount =
    (def.standard?.rules.length ?? 0) +
    def.cases.reduce((acc, c) => acc + c.rules.length, 0);
  const hasAiReview = def.cases.some((c) =>
    Boolean(c.aiReview && c.aiReview.enabled !== false),
  );
  return {
    id: record.id,
    name: record.name,
    title: record.title,
    description: record.description,
    tags: record.tags,
    version: record.version,
    defaultConcurrency: def.defaults.concurrency,
    probeCount,
    caseCount,
    ruleCount,
    hasAiReview,
    ...(record.isTemplate ? { isTemplate: true } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function parseCsvRows(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.some((cell) => cell.trim() !== "")) {
        rows.push(row);
      }
      row = [];
    } else {
      field += ch;
    }
  }
  row.push(field);
  if (row.some((cell) => cell.trim() !== "")) {
    rows.push(row);
  }
  if (rows.length < 2) return [];
  const headers = rows[0]!.map((h) => h.trim());
  const records: Record<string, string>[] = [];
  for (let r = 1; r < rows.length; r++) {
    const vals = rows[r]!;
    const obj: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      const key = headers[c];
      if (key) obj[key] = (vals[c] ?? "").trim();
    }
    records.push(obj);
  }
  return records;
}

function sanitizeCaseId(raw: string, fallbackIndex: number): string {
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  return cleaned || `case_${fallbackIndex + 1}`;
}

function mapRawRowToCase(
  row: Record<string, unknown>,
  index: number,
  mapping: ReturnType<typeof CaseColumnMappingSchema.parse>,
  existingIds: Set<string>,
): TestSetCase {
  const promptVal = String(
    row[mapping.prompt] ?? row.prompt ?? row.input ?? "",
  ).trim();
  if (!promptVal) {
    throw new LLMCheckError(
      "VALIDATION_ERROR",
      `Imported row #${index + 1} is missing non-empty "${mapping.prompt}" value`,
    );
  }
  const baseId = sanitizeCaseId(
    String(row[mapping.id] ?? row.id ?? `case_${index + 1}`),
    index,
  );
  let id = baseId;
  let suffix = 2;
  while (existingIds.has(id)) {
    id = `${baseId.slice(0, 42)}_${suffix++}`;
  }
  existingIds.add(id);

  const titleRaw = String(row[mapping.title] ?? row.title ?? "").trim();
  const systemRaw = String(row[mapping.system] ?? row.system ?? "").trim();
  const expectedRaw = String(
    row[mapping.expectedText] ?? row.expectedText ?? row.expected ?? "",
  ).trim();
  const rubricRaw = String(row[mapping.rubric] ?? row.rubric ?? "").trim();
  const tagsRaw = row[mapping.tags] ?? row.tags;
  const tags = Array.isArray(tagsRaw)
    ? tagsRaw
        .map((t) => String(t).trim())
        .filter(Boolean)
        .slice(0, 16)
    : typeof tagsRaw === "string" && tagsRaw.trim()
      ? tagsRaw
          .split(/[;,|]/)
          .map((t) => t.trim())
          .filter(Boolean)
          .slice(0, 16)
      : [];

  return TestSetCaseSchema.parse({
    id,
    ...(titleRaw ? { title: titleRaw } : {}),
    ...(systemRaw ? { system: systemRaw } : {}),
    prompt: promptVal,
    ...(expectedRaw ? { expectedText: expectedRaw } : {}),
    ...(tags.length > 0 ? { tags } : {}),
    useTools: false,
    ...(rubricRaw
      ? {
          aiReview: {
            enabled: true,
            rubric: rubricRaw,
            judge: { mode: "self" as const },
          },
        }
      : {}),
  });
}

const RESERVED_TEST_SET_NAMES = new Set([
  "metrics-catalog",
  "validate",
  "import",
]);

export class TestSetService {
  constructor(
    private readonly store: Pick<
      RelayStore,
      | "createTestSet"
      | "updateTestSet"
      | "getTestSet"
      | "getTestSetById"
      | "getTestSetByName"
      | "listTestSets"
      | "deleteTestSet"
      | "getTargetByName"
      | "getBaseline"
    >,
  ) {}

  list(
    filter: ListTestSetsFilter & { includeTemplates?: boolean } = {},
  ): TestSetRecord[] {
    const saved = this.store.listTestSets(filter);
    if (!filter.includeTemplates) return saved;
    let templates = [...BUILTIN_TEST_SET_TEMPLATES];
    if (filter.tag) {
      const needle = filter.tag.toLowerCase();
      templates = templates.filter((t) =>
        t.tags.some((tg) => tg.toLowerCase() === needle),
      );
    }
    if (filter.q) {
      const q = filter.q.trim().toLowerCase();
      templates = templates.filter(
        (t) =>
          t.name.toLowerCase().includes(q) ||
          t.title.toLowerCase().includes(q) ||
          t.description.toLowerCase().includes(q),
      );
    }
    return [...saved, ...templates];
  }

  listSummaries(
    filter: ListTestSetsFilter & { includeTemplates?: boolean } = {},
  ): TestSetSummary[] {
    return this.list(filter).map(summarizeTestSet);
  }

  get(idOrName: string): TestSetRecord | null {
    return (
      this.store.getTestSet(idOrName) ??
      findBuiltinTestSetTemplate(idOrName) ??
      null
    );
  }

  create(rawInput: TestSetCreateInput): TestSetRecord {
    const input = TestSetCreateInputSchema.parse(rawInput);
    if (
      RESERVED_TEST_SET_NAMES.has(input.name) ||
      findBuiltinTestSetTemplate(input.name)
    ) {
      throw new LLMCheckError(
        "TARGET_CONFLICT",
        `Name "${input.name}" is reserved and cannot be used`,
      );
    }
    return this.store.createTestSet(input);
  }

  update(idOrName: string, rawPatch: TestSetUpdateInput): TestSetRecord {
    if (
      findBuiltinTestSetTemplate(idOrName) &&
      !this.store.getTestSet(idOrName)
    ) {
      throw new LLMCheckError(
        "VALIDATION_ERROR",
        `Built-in template "${idOrName}" is read-only; clone it first`,
      );
    }
    const patch = TestSetUpdateInputSchema.parse(rawPatch);
    if (
      patch.name &&
      (RESERVED_TEST_SET_NAMES.has(patch.name) ||
        findBuiltinTestSetTemplate(patch.name))
    ) {
      throw new LLMCheckError(
        "TARGET_CONFLICT",
        `Name "${patch.name}" is reserved and cannot be used`,
      );
    }
    return this.store.updateTestSet(idOrName, patch);
  }

  delete(idOrName: string): boolean {
    if (
      findBuiltinTestSetTemplate(idOrName) &&
      !this.store.getTestSet(idOrName)
    ) {
      throw new LLMCheckError(
        "VALIDATION_ERROR",
        `Built-in template "${idOrName}" cannot be deleted`,
      );
    }
    return this.store.deleteTestSet(idOrName);
  }

  clone(
    sourceIdOrName: string,
    opts?: { name?: string; title?: string },
  ): TestSetRecord {
    const source = this.get(sourceIdOrName);
    if (!source) {
      throw new LLMCheckError(
        "NOT_FOUND",
        `TestSet or template "${sourceIdOrName}" not found`,
      );
    }
    if (opts?.name !== undefined) {
      const explicitName = opts.name.trim();
      if (
        RESERVED_TEST_SET_NAMES.has(explicitName) ||
        findBuiltinTestSetTemplate(explicitName)
      ) {
        throw new LLMCheckError(
          "TARGET_CONFLICT",
          `Name "${explicitName}" is reserved and cannot be used`,
        );
      }
    }
    const rawBase = (opts?.name ?? `${source.name.replace(/^tpl-/, "")}-copy`)
      .trim()
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 56);
    const baseName = rawBase || "custom-testset";
    let candidate = baseName;
    let n = 2;
    while (
      this.store.getTestSetByName(candidate) ||
      findBuiltinTestSetTemplate(candidate) ||
      RESERVED_TEST_SET_NAMES.has(candidate)
    ) {
      candidate = `${baseName.slice(0, 50)}-${n++}`;
    }
    return this.create({
      name: candidate,
      title: opts?.title?.trim() || `${source.title} (Copy)`,
      description: source.description,
      tags: source.tags.filter((t) => t !== "template"),
      definition: structuredClone(source.definition),
    });
  }

  validate(rawCandidate: unknown): TestSetValidationReport {
    const obj =
      rawCandidate && typeof rawCandidate === "object"
        ? (rawCandidate as Record<string, unknown>)
        : {};
    const defCandidate =
      "definition" in obj && obj.definition !== undefined
        ? obj.definition
        : rawCandidate;

    const parsed = TestSetDefinitionSchema.safeParse(defCandidate);
    if (!parsed.success) {
      return {
        valid: false,
        issues: parsed.error.issues.map((iss) => ({
          path: iss.path.join(".") || "$",
          message: iss.message,
        })),
        warnings: [],
        stats: {
          enabledProbes: 0,
          caseCount: 0,
          ruleCount: 0,
          hasAiReview: false,
          hasSandboxCheck: false,
        },
      };
    }

    const def = parsed.data;
    const warnings: string[] = [];

    // Check referenced judge targets exist in store
    const checkJudgeTarget = (
      ref: { mode?: string; targetName?: string } | undefined,
      label: string,
    ) => {
      if (!ref) return;
      const mode = ref.mode ?? (ref.targetName ? "target" : "self");
      if (mode === "target" && ref.targetName) {
        if (!this.store.getTargetByName(ref.targetName)) {
          warnings.push(
            `${label}: judge target "${ref.targetName}" is not yet saved in Targets`,
          );
        }
      }
    };
    checkJudgeTarget(def.defaults.judge, "defaults.judge");
    for (const c of def.cases) {
      if (c.aiReview?.enabled !== false && c.aiReview?.judge) {
        checkJudgeTarget(c.aiReview.judge, `case "${c.id}".aiReview`);
      }
    }

    if (def.standard?.baselineName) {
      if (!this.store.getBaseline(def.standard.baselineName)) {
        warnings.push(
          `standard.baselineName "${def.standard.baselineName}" is not yet saved in Baselines`,
        );
      }
    }

    const enabledProbes = def.probes.filter((p) => p.enabled !== false).length;
    const ruleCount =
      (def.standard?.rules.length ?? 0) +
      def.cases.reduce((acc, c) => acc + c.rules.length, 0);
    const hasAiReview = def.cases.some((c) =>
      Boolean(c.aiReview && c.aiReview.enabled !== false),
    );
    const hasSandboxCheck = def.cases.some((c) =>
      Boolean(c.sandboxCheck && c.sandboxCheck.enabled !== false),
    );

    return {
      valid: true,
      issues: [],
      warnings,
      stats: {
        enabledProbes,
        caseCount: def.cases.length,
        ruleCount,
        hasAiReview,
        hasSandboxCheck,
      },
    };
  }

  export(
    idOrName: string,
    format: "yaml" | "json" = "yaml",
  ): { content: string; contentType: string; filename: string } {
    const record = this.get(idOrName);
    if (!record) {
      throw new LLMCheckError("NOT_FOUND", `TestSet "${idOrName}" not found`);
    }
    const payload = {
      name: record.name,
      title: record.title,
      description: record.description,
      tags: record.tags,
      definition: record.definition,
    };
    if (format === "json") {
      return {
        content: JSON.stringify(payload, null, 2),
        contentType: "application/json; charset=utf-8",
        filename: `${record.name}.testset.json`,
      };
    }
    return {
      content: Bun.YAML.stringify(payload, null, 2),
      contentType: "application/yaml; charset=utf-8",
      filename: `${record.name}.testset.yaml`,
    };
  }

  import(rawInput: TestSetImportInput): {
    record: TestSetRecord;
    importedCasesCount: number;
    created: boolean;
  } {
    const input = TestSetImportInputSchema.parse(rawInput);

    if (input.format === "yaml" || input.format === "json") {
      let parsedObj: unknown;
      try {
        parsedObj =
          input.format === "json"
            ? JSON.parse(input.content)
            : Bun.YAML.parse(input.content);
      } catch (err) {
        throw new LLMCheckError(
          "VALIDATION_ERROR",
          `Failed to parse ${input.format.toUpperCase()}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (
        !parsedObj ||
        typeof parsedObj !== "object" ||
        Array.isArray(parsedObj)
      ) {
        throw new LLMCheckError(
          "VALIDATION_ERROR",
          "Imported TestSet file must contain a top-level object",
        );
      }
      const obj = parsedObj as Record<string, unknown>;
      const isPlainObj = (v: unknown): v is Record<string, unknown> =>
        Boolean(v) && typeof v === "object" && !Array.isArray(v);
      const rawDefinition = isPlainObj(obj.definition)
        ? obj.definition
        : isPlainObj(obj.testSet)
          ? obj.testSet
          : {
              defaults: obj.defaults,
              probes: obj.probes,
              tools: obj.tools,
              cases: obj.cases,
              standard: obj.standard,
            };
      const definition = TestSetDefinitionSchema.parse(rawDefinition);
      const name = String(
        input.name ?? obj.name ?? `imported-${Date.now().toString(36)}`,
      )
        .trim()
        .replace(/[^a-zA-Z0-9._-]+/g, "-")
        .slice(0, 64);
      const title = String(input.title ?? obj.title ?? name).trim();
      const description =
        typeof obj.description === "string" ? obj.description : "";
      const tags = Array.isArray(obj.tags)
        ? obj.tags
            .map((t) => String(t).trim())
            .filter(Boolean)
            .slice(0, 16)
        : [];

      const existing = this.store.getTestSetByName(name);
      if (existing) {
        if (!input.overwrite) {
          throw new LLMCheckError(
            "TARGET_CONFLICT",
            `TestSet "${name}" already exists (pass overwrite: true to update)`,
          );
        }
        const updated = this.store.updateTestSet(existing.id, {
          title,
          description,
          tags,
          definition,
        });
        return {
          record: updated,
          importedCasesCount: definition.cases.length,
          created: false,
        };
      }
      const created = this.create({
        name,
        title,
        description,
        tags,
        definition,
      });
      return {
        record: created,
        importedCasesCount: definition.cases.length,
        created: true,
      };
    }

    // Bulk cases import: JSONL or CSV
    const mapping = CaseColumnMappingSchema.parse(input.columnMapping ?? {});
    const rawRows: Record<string, unknown>[] = [];
    if (input.format === "jsonl") {
      const lines = input.content
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      for (let i = 0; i < lines.length; i++) {
        try {
          const obj = JSON.parse(lines[i]!);
          if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
            throw new Error("Line must be a JSON object");
          }
          rawRows.push(obj as Record<string, unknown>);
        } catch (err) {
          throw new LLMCheckError(
            "VALIDATION_ERROR",
            `Invalid JSONL at line ${i + 1}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    } else {
      rawRows.push(...parseCsvRows(input.content));
    }

    if (rawRows.length === 0) {
      throw new LLMCheckError(
        "VALIDATION_ERROR",
        "No valid case rows found in imported file",
      );
    }

    if (input.targetTestSet) {
      const existing = this.store.getTestSet(input.targetTestSet);
      if (!existing) {
        throw new LLMCheckError(
          "NOT_FOUND",
          `Target TestSet "${input.targetTestSet}" not found`,
        );
      }
      const existingIds = new Set(existing.definition.cases.map((c) => c.id));
      const newCases = rawRows.map((row, idx) =>
        mapRawRowToCase(row, idx, mapping, existingIds),
      );
      const mergedCases = [...existing.definition.cases, ...newCases];
      if (mergedCases.length > 200) {
        throw new LLMCheckError(
          "VALIDATION_ERROR",
          `Total cases (${mergedCases.length}) exceeds maximum of 200 per TestSet`,
        );
      }
      const updated = this.store.updateTestSet(existing.id, {
        definition: { ...existing.definition, cases: mergedCases },
      });
      return {
        record: updated,
        importedCasesCount: newCases.length,
        created: false,
      };
    }

    if (rawRows.length > 200) {
      throw new LLMCheckError(
        "VALIDATION_ERROR",
        `Imported row count (${rawRows.length}) exceeds maximum of 200 cases per TestSet`,
      );
    }
    const existingIds = new Set<string>();
    const newCases = rawRows.map((row, idx) =>
      mapRawRowToCase(row, idx, mapping, existingIds),
    );
    const name = input.name ?? `dataset-${Date.now().toString(36).slice(-6)}`;
    const title = input.title ?? name;
    const definition = TestSetDefinitionSchema.parse({
      cases: newCases,
    });
    const existingByName = this.store.getTestSetByName(name);
    if (existingByName) {
      if (!input.overwrite) {
        throw new LLMCheckError(
          "TARGET_CONFLICT",
          `TestSet "${name}" already exists (pass overwrite: true to replace)`,
        );
      }
      const updated = this.store.updateTestSet(existingByName.id, {
        title,
        description: `Imported ${newCases.length} case(s) from ${input.format.toUpperCase()}`,
        tags: ["imported", input.format],
        definition,
      });
      return {
        record: updated,
        importedCasesCount: newCases.length,
        created: false,
      };
    }
    const created = this.create({
      name,
      title,
      description: `Imported ${newCases.length} case(s) from ${input.format.toUpperCase()}`,
      tags: ["imported", input.format],
      definition,
    });
    return {
      record: created,
      importedCasesCount: newCases.length,
      created: true,
    };
  }
}
