import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ALL_PROTOCOLS,
  TestSetCreateInputSchema,
  type AiJudgeRef,
  type BaselineRecord,
  type CaseSpecCatalogEntry,
  type DriverId,
  type MetricCatalogEntry,
  type ProtocolId,
  type TargetSummary,
  type TestSetImportFormat,
  type TestSetRecord,
  type TestSetSummary,
  type TestSetTool,
  type TraceMode,
} from "@llmcheck/spec";
import {
  api,
  type DriverStatusItem,
  type TestSetValidationResponse,
} from "../../api/index.ts";
import {
  formatProtocolLabel,
  formatSuite,
  useI18n,
} from "../../shared/i18n/index.tsx";
import {
  AlertBanner,
  CopyButton,
  EmptyState,
  Icons,
  LoadingState,
  StatusPill,
} from "../../shared/ui/index.ts";
import { toggleItem } from "../../shared/utils/collections.ts";
import { downloadTextFile } from "../../shared/utils/download.ts";
import { toErrorMessage } from "../../shared/utils/errors.ts";
import { CasesEditorTab } from "./CasesEditorTab.tsx";
import { CsvInput } from "./CsvInput.tsx";
import { ProbeBlocksTab } from "./ProbeBlocksTab.tsx";
import { StandardRulesTab } from "./StandardRulesTab.tsx";
import { TemplatePreviewCard } from "./TemplatePreviewCard.tsx";
import {
  analyzeTestSetReadiness,
  createBlankProbeBlock,
  createBlankTestSetDraft,
  createStarterTestSetDraft,
  getImportSampleContent,
  localizeTemplateMeta,
  slugifyTestSetTitle,
  summarizeTestSetScope,
  toCreateInput,
  type ProbeSuiteId,
  type TestSetDraft,
  type TestSetStarterKind,
} from "./testSetHelpers.ts";

type EditorTab = "cases" | "probes" | "standard" | "settings";

const SAMPLE_TOOL_JSON = JSON.stringify(
  [
    {
      name: "lookup_order",
      description: "Query order status and total amount by order ID.",
      parameters: {
        type: "object",
        properties: { order_id: { type: "string" } },
        required: ["order_id"],
        additionalProperties: false,
      },
      strict: true,
    },
  ],
  null,
  2,
);

export interface TestSetsViewProps {
  testSets: TestSetSummary[];
  targets: TargetSummary[];
  drivers: DriverStatusItem[];
  customSandboxEnabled?: boolean;
  onChanged: () => Promise<void>;
  onRunInWorkbench: (testSetName: string) => void;
}

export function TestSetsView({
  testSets,
  targets,
  drivers,
  customSandboxEnabled = false,
  onChanged,
  onRunInWorkbench,
}: TestSetsViewProps) {
  const { locale, t } = useI18n();
  const [query, setQuery] = useState("");
  const [selectedName, setSelectedName] = useState<string | null>(
    testSets[0]?.name ?? null,
  );
  const [selectedRecord, setSelectedRecord] = useState<TestSetRecord | null>(
    null,
  );
  const [draft, setDraft] = useState<TestSetDraft>(() =>
    createBlankTestSetDraft(),
  );
  const [savedSnapshot, setSavedSnapshot] = useState<string>("");
  const [isNew, setIsNew] = useState(false);
  const [slugTouched, setSlugTouched] = useState(false);
  const [showStarterPicker, setShowStarterPicker] = useState(false);
  const [editorTab, setEditorTab] = useState<EditorTab>("cases");
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [sourceOpen, setSourceOpen] = useState(false);
  const [sourceText, setSourceText] = useState("");
  const [sourceError, setSourceError] = useState<string | null>(null);
  const [toolsJsonDraft, setToolsJsonDraft] = useState<string | null>(null);
  const [toolsError, setToolsError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [pendingNav, setPendingNav] = useState<
    { kind: "select"; name: string } | { kind: "new" } | null
  >(null);

  const [catalog, setCatalog] = useState<CaseSpecCatalogEntry[]>([]);
  const [metricsCatalog, setMetricsCatalog] = useState<MetricCatalogEntry[]>(
    [],
  );
  const [baselines, setBaselines] = useState<BaselineRecord[]>([]);
  const [loadingRecord, setLoadingRecord] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveAttempted, setSaveAttempted] = useState(false);
  const [validation, setValidation] = useState<
    TestSetValidationResponse["validation"] | null
  >(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const loadSeqRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  // Import drawer state
  const [importOpen, setImportOpen] = useState(false);
  const [importFormat, setImportFormat] = useState<TestSetImportFormat>("yaml");
  const [importTargetName, setImportTargetName] = useState("");
  const [importOverwrite, setImportOverwrite] = useState(false);
  const [importContent, setImportContent] = useState("");
  const [importing, setImporting] = useState(false);

  const loadAuxData = useCallback(async () => {
    try {
      const [catRes, metricsRes, baseRes] = await Promise.all([
        api.catalog(),
        api.listMetricsCatalog(),
        api.listBaselines(),
      ]);
      setCatalog(catRes.catalog);
      setMetricsCatalog(metricsRes.metrics);
      setBaselines(baseRes.baselines);
    } catch {
      // non-fatal auxiliary fetch
    }
  }, []);

  useEffect(() => {
    void loadAuxData();
  }, [loadAuxData]);

  // Close the "More" dropdown on outside click or Escape
  useEffect(() => {
    if (!moreMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMoreMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMoreMenuOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [moreMenuOpen]);

  const isEditableView =
    !showStarterPicker &&
    (isNew || Boolean(selectedRecord && !selectedRecord.isTemplate));
  const isDirty = useMemo(() => {
    if (!isEditableView) return false;
    return JSON.stringify(draft) !== savedSnapshot;
  }, [draft, savedSnapshot, isEditableView]);

  const loadRecord = useCallback(async (name: string) => {
    loadAbortRef.current?.abort();
    const ac = new AbortController();
    loadAbortRef.current = ac;
    const seq = ++loadSeqRef.current;

    setLoadingRecord(true);
    setError(null);
    setValidation(null);
    setSaveAttempted(false);
    setConfirmDelete(false);
    setPendingNav(null);
    setShowStarterPicker(false);
    setSourceOpen(false);
    setMoreMenuOpen(false);
    setToolsJsonDraft(null);
    setToolsError(null);
    try {
      const { testSet } = await api.getTestSet(name, ac.signal);
      if (seq !== loadSeqRef.current || ac.signal.aborted) return;
      setSelectedRecord(testSet);
      setSelectedName(testSet.name);
      setIsNew(false);
      setSlugTouched(true);
      const nextDraft: TestSetDraft = {
        name: testSet.name,
        title: testSet.title,
        description: testSet.description,
        tags: [...testSet.tags],
        definition: testSet.definition,
      };
      setDraft(nextDraft);
      setSavedSnapshot(JSON.stringify(nextDraft));
      setSourceText(JSON.stringify(nextDraft, null, 2));
      setSourceError(null);
      // Land on the most relevant tab for this TestSet
      if (
        testSet.definition.cases.length === 0 &&
        testSet.definition.probes.length > 0
      ) {
        setEditorTab("probes");
      } else {
        setEditorTab("cases");
      }
    } catch (err) {
      if (ac.signal.aborted || seq !== loadSeqRef.current) return;
      setError(toErrorMessage(err));
    } finally {
      if (seq === loadSeqRef.current) {
        setLoadingRecord(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!selectedName && testSets.length > 0 && !isNew && !showStarterPicker) {
      setSelectedName(testSets[0]!.name);
    }
  }, [testSets, selectedName, isNew, showStarterPicker]);

  useEffect(() => {
    if (
      selectedName &&
      !isNew &&
      !showStarterPicker &&
      selectedRecord?.name !== selectedName
    ) {
      void loadRecord(selectedName);
    }
  }, [
    selectedName,
    isNew,
    showStarterPicker,
    selectedRecord?.name,
    loadRecord,
  ]);

  useEffect(() => {
    return () => {
      loadAbortRef.current?.abort();
    };
  }, []);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return testSets.filter((ts) => {
      if (!q) return true;
      const tplMeta = ts.isTemplate
        ? localizeTemplateMeta(ts.name, ts.title, ts.description, locale)
        : null;
      return (
        ts.name.toLowerCase().includes(q) ||
        ts.title.toLowerCase().includes(q) ||
        (tplMeta &&
          (tplMeta.title.toLowerCase().includes(q) ||
            tplMeta.description.toLowerCase().includes(q))) ||
        ts.tags.some((tag) => tag.toLowerCase().includes(q))
      );
    });
  }, [testSets, query, locale]);

  const allSavedItems = useMemo(
    () => testSets.filter((tItem) => !tItem.isTemplate),
    [testSets],
  );
  const savedItems = filtered.filter((tItem) => !tItem.isTemplate);
  const templateItems = filtered.filter((tItem) => tItem.isTemplate);

  const patchDraft = (updater: (prev: TestSetDraft) => TestSetDraft) => {
    setDraft((prev) => {
      const next = updater(prev);
      setSourceText(JSON.stringify(next, null, 2));
      return next;
    });
    setValidation(null);
  };

  const requestSelectTestSet = (name: string) => {
    if (!showStarterPicker && !isNew && selectedName === name) return;
    if (isDirty) {
      setPendingNav({ kind: "select", name });
      return;
    }
    setPendingNav(null);
    void loadRecord(name);
  };

  const requestCreateNew = () => {
    if (isDirty) {
      setPendingNav({ kind: "new" });
      return;
    }
    setPendingNav(null);
    setConfirmDelete(false);
    setSourceOpen(false);
    setMoreMenuOpen(false);
    setError(null);
    setNotice(null);
    setValidation(null);
    setShowStarterPicker(true);
  };

  const startFromKind = (kind: TestSetStarterKind) => {
    const nextNum = String(allSavedItems.length + 1);
    const blank = createStarterTestSetDraft(kind, nextNum);
    setShowStarterPicker(false);
    setIsNew(true);
    setSlugTouched(false);
    setSelectedRecord(null);
    setSelectedName(null);
    setDraft(blank);
    setSavedSnapshot("");
    setSourceText(JSON.stringify(blank, null, 2));
    setSourceError(null);
    setToolsJsonDraft(null);
    setToolsError(null);
    setValidation(null);
    setSaveAttempted(false);
    setError(null);
    setNotice(null);
    setConfirmDelete(false);
    setEditorTab(kind === "probe_bar" ? "probes" : "cases");
  };

  const confirmDiscardAndProceed = () => {
    const target = pendingNav;
    setPendingNav(null);
    if (!target) return;
    if (target.kind === "new") {
      setShowStarterPicker(true);
      setIsNew(false);
      setSavedSnapshot(JSON.stringify(draft));
    } else {
      void loadRecord(target.name);
    }
  };

  const saveDraftRecord = async (): Promise<TestSetRecord | null> => {
    if (toolsError) {
      setError(
        t(
          `共享工具 JSON 存在语法错误，请修正后再保存：${toolsError}`,
          `Fix invalid Shared Tools JSON before saving: ${toolsError}`,
        ),
      );
      setEditorTab("cases");
      return null;
    }
    const currentBlocking = analyzeTestSetReadiness(draft).filter(
      (i) => i.severity === "error",
    );
    if (currentBlocking.length > 0) {
      setSaveAttempted(true);
      setEditorTab(currentBlocking[0]!.targetTab);
      return null;
    }
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const payload = toCreateInput(draft);
      if (isNew || !selectedRecord) {
        const { testSet } = await api.createTestSet(payload);
        setIsNew(false);
        setSlugTouched(true);
        setSelectedRecord(testSet);
        setSelectedName(testSet.name);
        const synced: TestSetDraft = {
          name: testSet.name,
          title: testSet.title,
          description: testSet.description,
          tags: [...testSet.tags],
          definition: testSet.definition,
        };
        setDraft(synced);
        setSavedSnapshot(JSON.stringify(synced));
        setSourceText(JSON.stringify(synced, null, 2));
        setToolsJsonDraft(null);
        setToolsError(null);
        await onChanged();
        setNotice(
          t(
            `已创建测试集「${testSet.title}」(v${testSet.version})`,
            `Created TestSet "${testSet.title}" (v${testSet.version})`,
          ),
        );
        return testSet;
      } else {
        const { testSet } = await api.updateTestSet(selectedRecord.name, {
          title: payload.title,
          description: payload.description,
          tags: payload.tags,
          definition: payload.definition,
        });
        setSelectedRecord(testSet);
        const synced: TestSetDraft = {
          name: testSet.name,
          title: testSet.title,
          description: testSet.description,
          tags: [...testSet.tags],
          definition: testSet.definition,
        };
        setDraft(synced);
        setSavedSnapshot(JSON.stringify(synced));
        setSourceText(JSON.stringify(synced, null, 2));
        setToolsJsonDraft(null);
        setToolsError(null);
        await onChanged();
        setNotice(
          t(
            `已保存测试集「${testSet.title}」(v${testSet.version})`,
            `Saved TestSet "${testSet.title}" (v${testSet.version})`,
          ),
        );
        return testSet;
      }
    } catch (err) {
      setError(toErrorMessage(err));
      return null;
    } finally {
      setSaving(false);
    }
  };

  const handleSave = async () => {
    await saveDraftRecord();
  };

  const handleSaveAndRun = async () => {
    if (!isNew && selectedRecord && !isDirty) {
      onRunInWorkbench(selectedRecord.name);
      return;
    }
    const saved = await saveDraftRecord();
    if (saved) {
      onRunInWorkbench(saved.name);
    }
  };

  const handleClone = async (sourceName: string) => {
    setError(null);
    setNotice(null);
    setMoreMenuOpen(false);
    try {
      const { testSet } = await api.cloneTestSet(sourceName);
      await onChanged();
      await loadRecord(testSet.name);
      setNotice(
        t(
          `已复制为可编辑测试集「${testSet.title}」`,
          `Created editable copy "${testSet.title}"`,
        ),
      );
    } catch (err) {
      setError(toErrorMessage(err));
    }
  };

  const handleDeleteConfirmed = async (nameToDelete: string) => {
    setError(null);
    setNotice(null);
    setConfirmDelete(false);
    try {
      await api.deleteTestSet(nameToDelete);
      await onChanged();
      if (selectedName === nameToDelete) {
        setSelectedRecord(null);
        setSelectedName(null);
        setSavedSnapshot("");
      }
      setNotice(
        t(`已删除测试集「${nameToDelete}」`, `Deleted "${nameToDelete}"`),
      );
    } catch (err) {
      setError(toErrorMessage(err));
    }
  };

  const handleValidate = async () => {
    setError(null);
    setMoreMenuOpen(false);
    try {
      const res = await api.validateTestSet(draft.definition);
      setValidation(res.validation);
    } catch (err) {
      setError(toErrorMessage(err));
    }
  };

  const handleExport = async (format: "yaml" | "json") => {
    if (!selectedRecord) return;
    setError(null);
    setMoreMenuOpen(false);
    try {
      const content = await api.exportTestSetText(selectedRecord.name, format);
      downloadTextFile(
        content,
        `${selectedRecord.name}.testset.${format}`,
        format === "json" ? "application/json" : "application/yaml",
      );
    } catch (err) {
      setError(toErrorMessage(err));
    }
  };

  const handleImportSubmit = async () => {
    setImporting(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.importTestSet({
        format: importFormat,
        content: importContent,
        overwrite: importOverwrite,
        ...(importFormat === "jsonl" || importFormat === "csv"
          ? importTargetName
            ? { targetTestSet: importTargetName }
            : {}
          : {}),
      });
      await onChanged();
      await loadRecord(res.testSet.name);
      setImportOpen(false);
      setImportContent("");
      setNotice(
        t(
          `导入成功：「${res.testSet.title}」（含 ${res.importedCasesCount} 条用例）`,
          `Imported "${res.testSet.title}" (${res.importedCasesCount} case(s))`,
        ),
      );
    } catch (err) {
      setError(toErrorMessage(err));
    } finally {
      setImporting(false);
    }
  };

  const handleApplySourceJson = () => {
    setSourceError(null);
    try {
      const raw = JSON.parse(sourceText) as unknown;
      const parsed = TestSetCreateInputSchema.safeParse(raw);
      if (!parsed.success) {
        const msg = parsed.error.issues
          .map((i) => `${i.path.join(".") || "$"}: ${i.message}`)
          .join("; ");
        setSourceError(msg);
        return;
      }
      const nextDraft: TestSetDraft = {
        name: parsed.data.name,
        title: parsed.data.title,
        description: parsed.data.description,
        tags: [...parsed.data.tags],
        definition: parsed.data.definition,
      };
      setDraft(nextDraft);
      setSourceText(JSON.stringify(nextDraft, null, 2));
      setToolsJsonDraft(null);
      setToolsError(null);
      setSourceOpen(false);
      setNotice(t("已将 JSON 源码应用到表单", "Applied JSON source to form"));
    } catch (err) {
      setSourceError(toErrorMessage(err));
    }
  };

  const applyToolsJson = (raw: string) => {
    setToolsJsonDraft(raw);
    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        setToolsError(
          t("工具定义必须是 JSON 数组", "Tools must be a JSON array"),
        );
        return;
      }
      setToolsError(null);
      patchDraft((prev) => ({
        ...prev,
        definition: { ...prev.definition, tools: parsed as TestSetTool[] },
      }));
    } catch (err) {
      setToolsError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleQuickAddProbe = (suite: ProbeSuiteId, includeRule?: string) => {
    patchDraft((prev) => {
      const nextBlock = createBlankProbeBlock(
        suite,
        prev.definition.probes.map((p) => p.id),
        includeRule ? [includeRule] : undefined,
      );
      return {
        ...prev,
        definition: {
          ...prev.definition,
          probes: [...prev.definition.probes, nextBlock],
        },
      };
    });
    setNotice(
      t(
        `已自动补充「${formatSuite(suite, locale)}」专业探针`,
        `Added "${formatSuite(suite, locale)}" probe`,
      ),
    );
  };

  const defaults = draft.definition.defaults;
  const effectiveStandard = draft.definition.standard ?? {
    baseRubric: "relay-production" as const,
    verdictPolicy: {
      mode: "all_hard_and_score" as const,
      passScore: 80,
      warnScore: 60,
      minPassRatio: 0.8,
      failOnRequiredCaseFailed: true,
      labels: { pass: "达标", warn: "基本可用", fail: "不达标" },
    },
    rules: [],
  };
  const scopeSummary = summarizeTestSetScope(draft.definition);
  const readinessIssues = useMemo(
    () => (isEditableView ? analyzeTestSetReadiness(draft) : []),
    [draft, isEditableView],
  );
  const blockingIssues = readinessIssues.filter((i) => i.severity === "error");
  const visibleBlockingIssues =
    isNew && !saveAttempted
      ? blockingIssues.filter((i) => !i.id.startsWith("empty-prompt-"))
      : blockingIssues;
  const warningIssues = readinessIssues.filter((i) => i.severity === "warn");

  const activeProbeNames = draft.definition.probes
    .filter((p) => p.enabled !== false)
    .map((p) => formatSuite(p.suite, locale));

  const cliCommand = `bun run cli run --test-set ${draft.name || "my-testset"} --target <target-name> --models <model-id>`;

  return (
    <div className="bento-stack">
      <div className="page-header">
        <div>
          <h1 className="page-title">
            {t("自定义测试集与标准", "Custom TestSets & Standards")}
          </h1>
          <p className="page-subtitle">
            {t(
              "把业务提示词、官方专业探针与验收门槛打包成可复用方案；一次保存，即可用于审计工作台、渠道验收与定时巡检。",
              "Package custom prompts, built-in probes, and pass criteria into reusable suites for Workbench, Channel Checks, and Monitors.",
            )}
          </p>
        </div>
        <div className="header-actions">
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setRailCollapsed((v) => !v)}
          >
            <Icons.PanelLeft size={13} />
            <span>
              {railCollapsed
                ? t("展开方案列表", "Show List")
                : t("专注编辑", "Focus Editor")}
            </span>
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => setImportOpen((v) => !v)}
          >
            <Icons.Upload size={14} />
            <span>{t("导入数据", "Import")}</span>
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={requestCreateNew}
          >
            <Icons.Plus size={14} />
            <span>{t("新建方案", "New Playbook")}</span>
          </button>
        </div>
      </div>

      {error && (
        <AlertBanner variant="err" onDismiss={() => setError(null)}>
          {error}
        </AlertBanner>
      )}
      {notice && (
        <AlertBanner variant="ok" onDismiss={() => setNotice(null)}>
          {notice}
        </AlertBanner>
      )}

      {/* Unsaved Changes Guard Banner */}
      {pendingNav && (
        <section
          className="card card-compact row-between row-wrap gap-sm"
          style={{
            borderColor: "var(--warn-border)",
            background: "var(--warn-bg)",
          }}
        >
          <span className="text-sm" style={{ color: "var(--warn-ink)" }}>
            {t(
              "当前测试集有尚未保存的修改。你可以先保存，或直接放弃修改并切换。",
              "You have unsaved changes. Save first, or discard and switch.",
            )}
          </span>
          <div className="row gap-xs">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={saving || blockingIssues.length > 0}
              onClick={async () => {
                const target = pendingNav;
                const saved = await saveDraftRecord();
                if (!saved) return;
                setPendingNav(null);
                if (target.kind === "new") {
                  setShowStarterPicker(true);
                } else {
                  void loadRecord(target.name);
                }
              }}
            >
              {t("保存并切换", "Save & Switch")}
            </button>
            <button
              type="button"
              className="btn btn-danger btn-sm"
              onClick={confirmDiscardAndProceed}
            >
              {t("放弃修改", "Discard")}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setPendingNav(null)}
            >
              {t("留在这里", "Stay")}
            </button>
          </div>
        </section>
      )}

      {/* Import Drawer */}
      {importOpen && (
        <section className="card bento-stack">
          <div className="row-between row-wrap gap-sm">
            <div>
              <h2 className="card-title">
                {t("导入测试集或批量题库", "Import TestSet or Bulk Cases")}
              </h2>
              <p className="card-desc">
                {t(
                  "支持导入完整 YAML/JSON 测试集配置，或直接从 CSV / JSONL 批量导入业务测试题。",
                  "Import full YAML/JSON TestSet definitions or bulk prompts from CSV / JSONL.",
                )}
              </p>
            </div>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setImportOpen(false)}
            >
              {t("关闭", "Close")}
            </button>
          </div>

          <div className="row-between row-wrap gap-sm">
            <div
              className="segmented"
              role="group"
              aria-label={t("导入格式", "Import format")}
            >
              {(
                [
                  ["yaml", t("YAML 完整配置", "YAML")],
                  ["json", t("JSON 完整配置", "JSON")],
                  ["csv", t("CSV 批量题库", "CSV Cases")],
                  ["jsonl", t("JSONL 批量题库", "JSONL Cases")],
                ] as const
              ).map(([fmt, label]) => (
                <button
                  key={fmt}
                  type="button"
                  className={`segmented-btn ${importFormat === fmt ? "active" : ""}`}
                  onClick={() => setImportFormat(fmt)}
                >
                  {label}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() =>
                setImportContent(getImportSampleContent(importFormat))
              }
            >
              {t("填入格式示例", "Load Example")}
            </button>
          </div>

          {(importFormat === "jsonl" || importFormat === "csv") && (
            <label className="field">
              {t(
                "导入位置（追加到已有测试集，或自动新建）",
                "Destination (append to existing or create new)",
              )}
              <select
                value={importTargetName}
                onChange={(e) => setImportTargetName(e.target.value)}
              >
                <option value="">
                  {t("新建一个测试集", "Create new TestSet")}
                </option>
                {allSavedItems.map((ts) => (
                  <option key={ts.id} value={ts.name}>
                    {ts.title} ({ts.name})
                  </option>
                ))}
              </select>
            </label>
          )}

          <label className="field">
            <div className="row-between row-wrap gap-xs">
              <span>
                {t(
                  "选择本地文件或直接粘贴内容",
                  "Upload file or paste content",
                )}
              </span>
              <input
                type="file"
                accept=".yaml,.yml,.json,.jsonl,.csv,.txt"
                style={{ width: "auto", fontSize: 12 }}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (!file) return;
                  void file.text().then((txt) => setImportContent(txt));
                }}
              />
            </div>
            <textarea
              rows={8}
              className="mono"
              spellCheck={false}
              value={importContent}
              placeholder={getImportSampleContent(importFormat)}
              onChange={(e) => setImportContent(e.target.value)}
            />
          </label>

          <div className="row-between row-wrap gap-sm">
            <label className="row gap-xs text-sm">
              <input
                type="checkbox"
                checked={importOverwrite}
                onChange={(e) => setImportOverwrite(e.target.checked)}
              />
              <span>
                {t(
                  "同名测试集已存在时覆盖更新",
                  "Overwrite existing TestSet with same slug",
                )}
              </span>
            </label>
            <button
              type="button"
              className="btn btn-primary"
              disabled={importing || !importContent.trim()}
              onClick={() => void handleImportSubmit()}
            >
              {importing
                ? t("导入中…", "Importing…")
                : t("确认导入", "Import Now")}
            </button>
          </div>
        </section>
      )}

      <div className={`runs-shell${railCollapsed ? " rail-collapsed" : ""}`}>
        {/* Left Master Rail (Sticky + Zero Truncated Templates) */}
        {!railCollapsed && (
          <aside className="card card-compact ts-rail">
            <div className="input-search-wrap">
              <input
                type="search"
                aria-label={t("搜索测试集", "Search TestSets")}
                placeholder={t(
                  "搜索名称、场景或标签…",
                  "Search name, scene, tag…",
                )}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              <span className="input-search-icon">
                <Icons.Search size={14} />
              </span>
            </div>

            <div className="ts-rail-scroll">
              <div className="stack-xs">
                <div className="section-label mt-0 mb-0">
                  <span>{t("我的测试集", "My TestSets")}</span>
                  <span className="section-hint">{savedItems.length}</span>
                </div>

                {savedItems.length === 0 ? (
                  <div className="inset-tile muted text-xs">
                    {t(
                      "还没有保存的测试集。点击「新建测试集」或从下方场景模板一键复制开始。",
                      "No saved TestSets yet. Click New TestSet or pick a starter template below.",
                    )}
                  </div>
                ) : (
                  <div className="stack-xs">
                    {savedItems.map((ts) => {
                      const active =
                        !showStarterPicker &&
                        !isNew &&
                        selectedName === ts.name;
                      return (
                        <button
                          key={ts.id}
                          type="button"
                          className={`run-list-item${active ? " active" : ""}`}
                          onClick={() => requestSelectTestSet(ts.name)}
                        >
                          <div className="row-between gap-xs">
                            <span className="ts-list-title-wrap">
                              {ts.title}
                            </span>
                            <span className="pill mono text-xs shrink-0">
                              v{ts.version}
                            </span>
                          </div>
                          <div className="muted text-xs">
                            {t(
                              `${ts.caseCount} 题 · ${ts.probeCount} 探针 · ${ts.ruleCount} 规则`,
                              `${ts.caseCount} cases · ${ts.probeCount} probes · ${ts.ruleCount} rules`,
                            )}
                            {active && isDirty && (
                              <span
                                style={{
                                  marginLeft: 6,
                                  color: "var(--warn-ink)",
                                  fontWeight: 600,
                                }}
                              >
                                · {t("未保存", "Unsaved")}
                              </span>
                            )}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="stack-xs">
                <div className="section-label mt-0 mb-0">
                  <span>{t("场景模板库", "Starter Templates")}</span>
                  <span className="section-hint">{templateItems.length}</span>
                </div>
                <div className="stack-xs">
                  {templateItems.map((tpl) => {
                    const meta = localizeTemplateMeta(
                      tpl.name,
                      tpl.title,
                      tpl.description,
                      locale,
                    );
                    const active =
                      !showStarterPicker && !isNew && selectedName === tpl.name;
                    return (
                      <button
                        key={tpl.id}
                        type="button"
                        className={`run-list-item${active ? " active" : ""}`}
                        onClick={() => requestSelectTestSet(tpl.name)}
                      >
                        <div className="row-between gap-xs">
                          <span className="ts-list-title-wrap">
                            {meta.title}
                          </span>
                        </div>
                        <div className="ts-list-desc">{meta.description}</div>
                        <div className="row-between gap-xs text-xs muted">
                          <span>
                            {t(
                              `${tpl.probeCount} 探针 · ${tpl.caseCount} 题 · ${tpl.ruleCount} 规则`,
                              `${tpl.probeCount}P · ${tpl.caseCount}C · ${tpl.ruleCount}R`,
                            )}
                          </span>
                          <span className="pill text-xs">{meta.badge}</span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </aside>
        )}

        {/* Right Workspace: Starter Picker / Template Preview / 4-Tab Studio */}
        <section className="card bento-stack">
          {loadingRecord ? (
            <LoadingState message={t("正在加载测试集…", "Loading TestSet…")} />
          ) : showStarterPicker ? (
            <div className="bento-stack">
              <div className="row-between row-wrap gap-sm">
                <div>
                  <h2 className="card-title">
                    {t(
                      "你想测什么？选一个起点快速开始",
                      "What would you like to evaluate?",
                    )}
                  </h2>
                  <p className="card-desc">
                    {t(
                      "不确定选哪个也没关系——创建后随时可以自由增删测试题、专业探针和达标规则。",
                      "Every starter is completely editable—add or remove cases, probes, and rules anytime.",
                    )}
                  </p>
                </div>
                {selectedRecord && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => setShowStarterPicker(false)}
                  >
                    {t("返回", "Cancel")}
                  </button>
                )}
              </div>

              <div className="starter-grid">
                <button
                  type="button"
                  className="starter-card"
                  onClick={() => startFromKind("custom_prompt")}
                >
                  <div className="row-between gap-sm">
                    <div className="row gap-sm">
                      <span className="starter-card-icon">
                        <Icons.FileText size={16} />
                      </span>
                      <strong>
                        {t("自定义业务测试题", "Custom Prompt Eval")}
                      </strong>
                    </div>
                    <span className="pill">{t("最常用", "Popular")}</span>
                  </div>
                  <div className="muted text-xs" style={{ lineHeight: 1.5 }}>
                    {t(
                      "从 1 道空白业务提问开始，没有隐藏探针和复杂门禁干扰；可按需添加关键词、JSON 格式校验或 AI 裁判打分。",
                      "Start clean with 1 custom prompt and zero surprise gates. Add keyword, JSON, or AI scoring rules as needed.",
                    )}
                  </div>
                  <div className="starter-card-foot">
                    {t(
                      "预置：1 道空白测试题 · 支持随时扩展",
                      "Includes: 1 clean prompt case",
                    )}
                  </div>
                </button>

                <button
                  type="button"
                  className="starter-card"
                  onClick={() => startFromKind("param_matrix")}
                >
                  <div className="row-between gap-sm">
                    <div className="row gap-sm">
                      <span className="starter-card-icon">
                        <Icons.Columns size={16} />
                      </span>
                      <strong>
                        {t("多参数效果并排对比", "Parameter Matrix Compare")}
                      </strong>
                    </div>
                    <span className="pill">{t("调参对比", "Compare")}</span>
                  </div>
                  <div className="muted text-xs" style={{ lineHeight: 1.5 }}>
                    {t(
                      "同一道提示词自动展开不同 Temperature、流式或思考模式组合，报告里直接并排对比回复内容与耗时。",
                      "Automatically expands one prompt across Temperature, stream, and thinking modes for side-by-side comparison.",
                    )}
                  </div>
                  <div className="starter-card-foot">
                    {t(
                      "预置：Temperature (0 vs 0.7) 对比矩阵 · 零拦截",
                      "Includes: Temp 0 vs 0.7 matrix · Compare-only",
                    )}
                  </div>
                </button>

                <button
                  type="button"
                  className="starter-card"
                  onClick={() => startFromKind("probe_bar")}
                >
                  <div className="row-between gap-sm">
                    <div className="row gap-sm">
                      <span className="starter-card-icon">
                        <Icons.ShieldCheck size={16} />
                      </span>
                      <strong>
                        {t("中转站质量专项验收", "Relay Quality Bar")}
                      </strong>
                    </div>
                    <span className="pill">{t("免写题", "No Prompts")}</span>
                  </div>
                  <div className="muted text-xs" style={{ lineHeight: 1.5 }}>
                    {t(
                      "不需要自己写提示词，直接启用官方 Prompt Cache 三轮验真 + SSE 流式首字探针与明确底线，专用于渠道筛查。",
                      "Zero prompt writing—pre-loaded with Prompt Cache + SSE Streaming probes and P95 TTFT / cache hit gates.",
                    )}
                  </div>
                  <div className="starter-card-foot">
                    {t(
                      "预置：2 项核心探针 · 2 条硬性底线",
                      "Includes: 2 core probes · 2 hard gates",
                    )}
                  </div>
                </button>

                <button
                  type="button"
                  className="starter-card"
                  onClick={() => startFromKind("hybrid_standard")}
                >
                  <div className="row-between gap-sm">
                    <div className="row gap-sm">
                      <span className="starter-card-icon">
                        <Icons.Layers size={16} />
                      </span>
                      <strong>
                        {t("团队上线综合标准", "Hybrid Release Standard")}
                      </strong>
                    </div>
                    <span className="pill">{t("全能力", "Complete")}</span>
                  </div>
                  <div className="muted text-xs" style={{ lineHeight: 1.5 }}>
                    {t(
                      "同时结合流式探针、核心业务必过题与首字延迟底线，适合团队沉淀可复用的模型上线验收规范。",
                      "Combines streaming probes, required business cases, and latency thresholds in one team-wide release standard.",
                    )}
                  </div>
                  <div className="starter-card-foot">
                    {t(
                      "预置：1 项流式探针 + 1 道必过题 + 1 条延迟底线",
                      "Includes: 1 probe + 1 required case + 1 gate",
                    )}
                  </div>
                </button>
              </div>

              <div className="inset-tile row-between row-wrap gap-sm text-xs">
                <span className="muted">
                  {t(
                    "已有现成的题库表格或 YAML 配置文件？可以直接批量导入。",
                    "Already have a prompt spreadsheet or YAML spec? Import it directly.",
                  )}
                </span>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => {
                    setShowStarterPicker(false);
                    setImportOpen(true);
                  }}
                >
                  <Icons.Upload size={13} />
                  <span>{t("导入 YAML / CSV / JSONL", "Import File")}</span>
                </button>
              </div>
            </div>
          ) : !isNew && !selectedRecord ? (
            <EmptyState
              icon={<Icons.Layers size={18} />}
              title={t("选择或新建一个测试集", "Select or Create a TestSet")}
              description={t(
                "从左侧挑选已有测试集或场景模板查看，或直接新建属于你的验收标准。",
                "Pick a TestSet or starter template on the left, or create your own standard.",
              )}
              action={
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={requestCreateNew}
                >
                  <Icons.Plus size={14} />
                  <span>{t("新建测试集", "New TestSet")}</span>
                </button>
              }
            />
          ) : !isNew && selectedRecord?.isTemplate ? (
            <TemplatePreviewCard
              record={selectedRecord}
              metricsCatalog={metricsCatalog}
              onClone={() => void handleClone(selectedRecord.name)}
              onRun={() => onRunInWorkbench(selectedRecord.name)}
              onExport={(fmt) => void handleExport(fmt)}
            />
          ) : (
            <>
              {/* Clean Studio Header: Editable Title + Clear Primary Actions + Overflow Expert Menu */}
              <div className="ts-studio-header">
                <div className="ts-title-group">
                  <input
                    type="text"
                    className="ts-title-input"
                    aria-label={t("测试集名称", "TestSet Title")}
                    value={draft.title}
                    placeholder={t("输入测试集名称…", "Enter TestSet title…")}
                    onChange={(e) => {
                      const nextTitle = e.target.value;
                      patchDraft((prev) => ({
                        ...prev,
                        title: nextTitle,
                        ...(isNew && !slugTouched
                          ? {
                              name: slugifyTestSetTitle(
                                nextTitle,
                                prev.name || `custom-${savedItems.length + 1}`,
                              ),
                            }
                          : {}),
                      }));
                    }}
                  />
                  {selectedRecord && (
                    <span className="pill mono text-xs">
                      v{selectedRecord.version}
                    </span>
                  )}
                  {isNew ? (
                    <StatusPill label={t("新草稿", "Draft")} tone="warn" />
                  ) : isDirty ? (
                    <StatusPill
                      label={t("有未保存修改", "Unsaved")}
                      tone="warn"
                    />
                  ) : (
                    <StatusPill label={t("已保存", "Saved")} tone="ok" />
                  )}
                </div>

                <div className="row row-wrap gap-xs">
                  {(isNew || isDirty || saving) && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={saving}
                      onClick={() => void handleSave()}
                    >
                      {saving
                        ? t("保存中…", "Saving…")
                        : t("保存更改", "Save Changes")}
                    </button>
                  )}

                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={saving}
                    onClick={() => void handleSaveAndRun()}
                  >
                    <span>
                      {isNew || isDirty
                        ? t("保存并去运行", "Save & Run")
                        : t("去工作台运行", "Run in Workbench")}
                    </span>
                    <Icons.ArrowRight size={13} />
                  </button>

                  {/* Secondary & Expert Utilities Menu */}
                  <div className="ts-menu-wrap" ref={menuRef}>
                    <button
                      type="button"
                      className="btn btn-sm"
                      aria-haspopup="menu"
                      aria-expanded={moreMenuOpen}
                      aria-label={t("更多操作", "More actions")}
                      onClick={() => setMoreMenuOpen((v) => !v)}
                    >
                      <Icons.MoreHorizontal size={15} />
                      <span>{t("更多", "More")}</span>
                    </button>

                    {moreMenuOpen && (
                      <div className="ts-menu-popover" role="menu">
                        <button
                          type="button"
                          role="menuitem"
                          className="ts-menu-item"
                          onClick={() => void handleValidate()}
                        >
                          <span>
                            {t("服务端深度校验", "Server Validation")}
                          </span>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          className="ts-menu-item"
                          onClick={() => {
                            setSourceOpen((v) => !v);
                            setSourceError(null);
                            setSourceText(JSON.stringify(draft, null, 2));
                            setMoreMenuOpen(false);
                          }}
                        >
                          <span>
                            {sourceOpen
                              ? t("收起 JSON 源码", "Hide JSON Source")
                              : t("查看/编辑 JSON 源码", "Edit JSON Source")}
                          </span>
                        </button>
                        {selectedRecord && !isNew && (
                          <>
                            <button
                              type="button"
                              role="menuitem"
                              className="ts-menu-item"
                              onClick={() =>
                                void handleClone(selectedRecord.name)
                              }
                            >
                              <span>
                                {t("复制为新测试集", "Duplicate TestSet")}
                              </span>
                            </button>
                            <div className="ts-menu-sep" />
                            <button
                              type="button"
                              role="menuitem"
                              className="ts-menu-item"
                              onClick={() => void handleExport("yaml")}
                            >
                              <span>{t("导出 YAML 文件", "Export YAML")}</span>
                            </button>
                            <button
                              type="button"
                              role="menuitem"
                              className="ts-menu-item"
                              onClick={() => void handleExport("json")}
                            >
                              <span>{t("导出 JSON 文件", "Export JSON")}</span>
                            </button>
                            <div className="ts-menu-sep" />
                            <button
                              type="button"
                              role="menuitem"
                              className="ts-menu-item danger"
                              onClick={() => {
                                setMoreMenuOpen(false);
                                setConfirmDelete(true);
                              }}
                            >
                              <span>{t("删除此测试集", "Delete TestSet")}</span>
                            </button>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* Delete Confirmation Strip */}
              {confirmDelete && selectedRecord && !isNew && (
                <div className="ts-readiness-item error">
                  <span>
                    {t(
                      `确认永久删除测试集「${selectedRecord.title}」吗？历史运行报告不会被删除。`,
                      `Permanently delete "${selectedRecord.title}"? Past run reports are preserved.`,
                    )}
                  </span>
                  <div className="row gap-xs">
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      onClick={() =>
                        void handleDeleteConfirmed(selectedRecord.name)
                      }
                    >
                      {t("确认删除", "Confirm Delete")}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => setConfirmDelete(false)}
                    >
                      {t("取消", "Cancel")}
                    </button>
                  </div>
                </div>
              )}

              {/* Clickable 4-Tile Live Blueprint Navigation */}
              <div
                className="ts-blueprint-grid"
                role="tablist"
                aria-label={t("测试集配置分区", "TestSet editor sections")}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={editorTab === "cases"}
                  className={`ts-blueprint-tile ${editorTab === "cases" ? "active" : ""}`}
                  onClick={() => setEditorTab("cases")}
                >
                  <span className="ts-blueprint-k">
                    {t("业务测试题", "Custom Cases")}
                  </span>
                  <span className="ts-blueprint-v">
                    {t(
                      `${scopeSummary.customCases} 题`,
                      `${scopeSummary.customCases}`,
                    )}
                  </span>
                  <span className="ts-blueprint-sub">
                    {scopeSummary.expandedVariants > scopeSummary.customCases
                      ? t(
                          `展开 ${scopeSummary.expandedVariants} 组参数对比`,
                          `${scopeSummary.expandedVariants} matrix variants`,
                        )
                      : scopeSummary.customCases > 0
                        ? t("单组执行", "Standard execution")
                        : t("未添加（仅跑探针）", "None (probes only)")}
                  </span>
                </button>

                <button
                  type="button"
                  role="tab"
                  aria-selected={editorTab === "probes"}
                  className={`ts-blueprint-tile ${editorTab === "probes" ? "active" : ""}`}
                  onClick={() => setEditorTab("probes")}
                >
                  <span className="ts-blueprint-k">
                    {t("官方专业探针", "Built-in Probes")}
                  </span>
                  <span className="ts-blueprint-v">
                    {t(
                      `${scopeSummary.enabledProbes} 项`,
                      `${scopeSummary.enabledProbes}`,
                    )}
                  </span>
                  <span className="ts-blueprint-sub">
                    {activeProbeNames.length > 0
                      ? activeProbeNames.join(" · ")
                      : t("未启用（仅跑自定义题）", "None enabled")}
                  </span>
                </button>

                <button
                  type="button"
                  role="tab"
                  aria-selected={editorTab === "standard"}
                  className={`ts-blueprint-tile ${editorTab === "standard" ? "active" : ""}`}
                  onClick={() => setEditorTab("standard")}
                >
                  <span className="ts-blueprint-k">
                    {t("达标标准", "Verdict Standard")}
                  </span>
                  <span className="ts-blueprint-v">
                    {t(
                      `${scopeSummary.totalRules} 条规则`,
                      `${scopeSummary.totalRules} rules`,
                    )}
                  </span>
                  <span className="ts-blueprint-sub">
                    {(() => {
                      const caseRules =
                        scopeSummary.totalRules - scopeSummary.summaryRules;
                      if (scopeSummary.summaryRules > 0 && caseRules > 0) {
                        return t(
                          `${scopeSummary.summaryRules} 汇总（${scopeSummary.hardSummaryRules} 底线）· ${caseRules} 单题`,
                          `${scopeSummary.summaryRules} summary (${scopeSummary.hardSummaryRules} hard) · ${caseRules} case`,
                        );
                      }
                      if (scopeSummary.hardSummaryRules > 0) {
                        return t(
                          `${scopeSummary.summaryRules} 汇总 · 含 ${scopeSummary.hardSummaryRules} 条硬性底线`,
                          `${scopeSummary.summaryRules} summary · ${scopeSummary.hardSummaryRules} hard gate(s)`,
                        );
                      }
                      if (caseRules > 0) {
                        return t(
                          `${caseRules} 条单题断言规则`,
                          `${caseRules} case-level rule(s)`,
                        );
                      }
                      return t("按用例通过率判定", "By case pass rate");
                    })()}
                  </span>
                </button>

                <button
                  type="button"
                  role="tab"
                  aria-selected={editorTab === "settings"}
                  className={`ts-blueprint-tile ${editorTab === "settings" ? "active" : ""}`}
                  onClick={() => setEditorTab("settings")}
                >
                  <span className="ts-blueprint-k">
                    {t("运行与复用", "Execution & Reuse")}
                  </span>
                  <span className="ts-blueprint-v">
                    ${(defaults.budget?.maxUsd ?? 1.5).toFixed(2)}
                  </span>
                  <span className="ts-blueprint-sub">
                    {defaults.protocols
                      .map((p) => formatProtocolLabel(p, locale))
                      .join(" · ")}
                  </span>
                </button>
              </div>

              {/* Live Blocking Readiness Banner (only shown when action is needed) */}
              {visibleBlockingIssues.length > 0 && (
                <div className="ts-readiness-list">
                  {visibleBlockingIssues.map((issue) => (
                    <div key={issue.id} className="ts-readiness-item error">
                      <span>
                        {locale === "zh" ? issue.messageZh : issue.messageEn}
                      </span>
                      {editorTab !== issue.targetTab && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => setEditorTab(issue.targetTab)}
                        >
                          {t("去完善", "Fix")}
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}

              {/* Server Validation Feedback (triggered via More -> Server Validation) */}
              {validation && (
                <AlertBanner
                  variant={validation.valid ? "ok" : "err"}
                  onDismiss={() => setValidation(null)}
                >
                  {validation.valid
                    ? t(
                        `服务端校验通过：${validation.stats.enabledProbes} 个启用探针 · ${validation.stats.caseCount} 道业务题 · ${validation.stats.ruleCount} 条规则`,
                        `Server validation passed: ${validation.stats.enabledProbes} probes · ${validation.stats.caseCount} cases · ${validation.stats.ruleCount} rules`,
                      )
                    : validation.issues
                        .map((i) => `${i.path}: ${i.message}`)
                        .join("; ")}
                  {validation.warnings.length > 0 && (
                    <div className="mt-xs text-xs">
                      {t("提示：", "Warnings: ")}
                      {validation.warnings.join(" | ")}
                    </div>
                  )}
                </AlertBanner>
              )}

              {/* Collapsible JSON Source Drawer (Expert Escape Hatch) */}
              {sourceOpen && (
                <div className="inset-tile stack-xs">
                  <div className="row-between row-wrap gap-sm">
                    <strong className="text-sm">
                      {t(
                        "完整 JSON 源码编辑（专家模式）",
                        "Raw JSON Source Editor (Expert)",
                      )}
                    </strong>
                    <div className="row gap-xs">
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={handleApplySourceJson}
                      >
                        {t("应用到表单", "Apply to Form")}
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => setSourceOpen(false)}
                      >
                        {t("收起", "Close")}
                      </button>
                    </div>
                  </div>
                  {sourceError && (
                    <div
                      className="text-xs"
                      style={{ color: "var(--err-ink)" }}
                    >
                      {sourceError}
                    </div>
                  )}
                  <textarea
                    rows={16}
                    className="mono"
                    spellCheck={false}
                    value={sourceText}
                    onChange={(e) => {
                      setSourceText(e.target.value);
                      setSourceError(null);
                    }}
                  />
                </div>
              )}

              {/* TAB 1: Custom Cases + Shared Function Calling Tools */}
              {editorTab === "cases" && (
                <div className="stack-md">
                  <CasesEditorTab
                    cases={draft.definition.cases}
                    defaultJudge={defaults.judge}
                    defaultMatrix={defaults.matrix}
                    targets={targets}
                    customSandboxEnabled={customSandboxEnabled}
                    readOnly={false}
                    onChangeCases={(cases) =>
                      patchDraft((prev) => ({
                        ...prev,
                        definition: { ...prev.definition, cases },
                      }))
                    }
                  />

                  <details
                    className="inset-tile"
                    open={draft.definition.tools.length > 0}
                  >
                    <summary
                      className="text-sm fw-medium"
                      style={{ cursor: "pointer", userSelect: "none" }}
                    >
                      {t(
                        `进阶：共享工具定义 · Function Calling Tools（${draft.definition.tools.length} 个）`,
                        `Advanced: Shared Function Calling Tools (${draft.definition.tools.length})`,
                      )}
                    </summary>
                    <div className="stack-xs mt-xs">
                      <div className="row-between row-wrap gap-xs">
                        <span className="muted text-xs">
                          {t(
                            "如果你要测试模型调用函数工具的能力，可在此声明 JSON Schema 工具数组，本测试集所有题目共享。",
                            "Declare JSON Schema tools shared across tool-enabled custom cases in this TestSet.",
                          )}
                        </span>
                        {draft.definition.tools.length === 0 && (
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => applyToolsJson(SAMPLE_TOOL_JSON)}
                          >
                            {t("填入示例工具", "Load Sample Tool")}
                          </button>
                        )}
                      </div>
                      <textarea
                        rows={5}
                        className="mono"
                        spellCheck={false}
                        value={
                          toolsJsonDraft ??
                          JSON.stringify(draft.definition.tools, null, 2)
                        }
                        onChange={(e) => applyToolsJson(e.target.value)}
                      />
                      {toolsError ? (
                        <div
                          className="text-xs"
                          style={{ color: "var(--err-ink)" }}
                        >
                          {toolsError}
                        </div>
                      ) : (
                        <div className="muted text-xs">
                          {t("JSON 格式有效", "Valid JSON array")}
                        </div>
                      )}
                    </div>
                  </details>
                </div>
              )}

              {/* TAB 2: Built-in Probes */}
              {editorTab === "probes" && (
                <ProbeBlocksTab
                  probes={draft.definition.probes}
                  catalog={catalog}
                  drivers={drivers}
                  readOnly={false}
                  onChange={(probes) =>
                    patchDraft((prev) => ({
                      ...prev,
                      definition: { ...prev.definition, probes },
                    }))
                  }
                />
              )}

              {/* TAB 3: Verdict Standard & Summary Rules */}
              {editorTab === "standard" && (
                <StandardRulesTab
                  standard={effectiveStandard}
                  baselines={baselines}
                  metricsCatalog={metricsCatalog}
                  dependencyWarnings={warningIssues}
                  onQuickAddProbe={handleQuickAddProbe}
                  readOnly={false}
                  onChange={(standard) =>
                    patchDraft((prev) => ({
                      ...prev,
                      definition: { ...prev.definition, standard },
                    }))
                  }
                />
              )}

              {/* TAB 4: Execution Defaults, Metadata, Judge & Reuse */}
              {editorTab === "settings" && (
                <div className="stack-md">
                  {/* Card 1: Basic Metadata */}
                  <div className="card card-compact stack-sm">
                    <div className="fw-semibold text-md">
                      {t("基本信息", "General Info")}
                    </div>
                    <div className="field-row mb-0">
                      <label className="field">
                        {t("唯一标识 (Slug)", "Identifier Slug")}
                        <input
                          type="text"
                          className="mono"
                          disabled={!isNew}
                          value={draft.name}
                          onChange={(e) => {
                            setSlugTouched(true);
                            patchDraft((prev) => ({
                              ...prev,
                              name: e.target.value,
                            }));
                          }}
                        />
                      </label>
                      <label className="field">
                        {t("分类标签（逗号分隔）", "Tags (CSV)")}
                        <CsvInput
                          value={draft.tags.join(", ")}
                          placeholder="prod, coding, cache"
                          onCommit={(raw) =>
                            patchDraft((prev) => ({
                              ...prev,
                              tags: raw
                                .split(",")
                                .map((s) => s.trim())
                                .filter(Boolean),
                            }))
                          }
                        />
                      </label>
                    </div>
                    <label className="field">
                      {t("用途说明", "Description")}
                      <textarea
                        rows={2}
                        value={draft.description}
                        placeholder={t(
                          "简要写明这个测试集的验收目的，方便团队成员一眼看懂。",
                          "Briefly describe what this TestSet verifies for teammates.",
                        )}
                        onChange={(e) =>
                          patchDraft((prev) => ({
                            ...prev,
                            description: e.target.value,
                          }))
                        }
                      />
                    </label>
                  </div>

                  {/* Card 2: Execution Environment & Budget Protection */}
                  <div className="card card-compact stack-md">
                    <div>
                      <div className="fw-semibold text-md">
                        {t("运行环境与预算保护", "Execution & Cost Guardrails")}
                      </div>
                      <div className="muted text-xs">
                        {t(
                          "设定默认接口协议、并发速度与费用熔断上限，避免单次测试超支。",
                          "Configure default API protocols, concurrency, and hard USD budget caps.",
                        )}
                      </div>
                    </div>

                    <div className="field-row mb-0">
                      <div>
                        <div className="muted text-xs mb-xs">
                          {t("默认测试协议", "Default Protocols")}
                        </div>
                        <div className="chip-group mb-0">
                          {ALL_PROTOCOLS.map((p) => {
                            const active = defaults.protocols.includes(p);
                            return (
                              <button
                                key={p}
                                type="button"
                                className={`chip ${active ? "selected" : ""}`}
                                onClick={() =>
                                  patchDraft((prev) => ({
                                    ...prev,
                                    definition: {
                                      ...prev.definition,
                                      defaults: {
                                        ...prev.definition.defaults,
                                        protocols: toggleItem(
                                          prev.definition.defaults.protocols,
                                          p,
                                          { min: 1 },
                                        ),
                                      },
                                    },
                                  }))
                                }
                              >
                                {formatProtocolLabel(p, locale)}
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      <div>
                        <div className="muted text-xs mb-xs">
                          {t(
                            "默认执行驱动（raw 为直连 HTTP，其余为真实 Agent SDK）",
                            "Default Drivers (raw = direct HTTP, others = real SDKs)",
                          )}
                        </div>
                        <div className="chip-group mb-0">
                          {drivers.map((d) => {
                            const active = defaults.drivers.includes(
                              d.id as DriverId,
                            );
                            return (
                              <button
                                key={d.id}
                                type="button"
                                disabled={!d.available}
                                className={`chip mono ${active ? "selected" : ""}`}
                                onClick={() =>
                                  patchDraft((prev) => ({
                                    ...prev,
                                    definition: {
                                      ...prev.definition,
                                      defaults: {
                                        ...prev.definition.defaults,
                                        drivers: toggleItem(
                                          prev.definition.defaults.drivers,
                                          d.id as DriverId,
                                          { min: 1 },
                                        ),
                                      },
                                    },
                                  }))
                                }
                              >
                                {d.id}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    </div>

                    <div className="field-row-3 mb-0">
                      <label className="field">
                        {t("默认并发数 (1–20)", "Concurrency (1–20)")}
                        <input
                          type="number"
                          min={1}
                          max={20}
                          value={defaults.concurrency}
                          onChange={(e) =>
                            patchDraft((prev) => ({
                              ...prev,
                              definition: {
                                ...prev.definition,
                                defaults: {
                                  ...prev.definition.defaults,
                                  concurrency: Math.max(
                                    1,
                                    Math.min(20, Number(e.target.value) || 1),
                                  ),
                                },
                              },
                            }))
                          }
                        />
                      </label>
                      <label className="field">
                        {t("单次费用上限 (USD)", "Budget Cap (USD)")}
                        <div className="ts-input-unit-wrap">
                          <input
                            type="number"
                            min={0.01}
                            step={0.25}
                            value={defaults.budget?.maxUsd ?? 1.5}
                            onChange={(e) =>
                              patchDraft((prev) => ({
                                ...prev,
                                definition: {
                                  ...prev.definition,
                                  defaults: {
                                    ...prev.definition.defaults,
                                    budget: {
                                      ...(prev.definition.defaults.budget ?? {
                                        maxTokens: 300_000,
                                        timeoutMs: 300_000,
                                      }),
                                      maxUsd: Math.max(
                                        0.01,
                                        Number(e.target.value) || 1.5,
                                      ),
                                    },
                                  },
                                },
                              }))
                            }
                          />
                          <span className="ts-input-unit-badge">USD</span>
                        </div>
                      </label>
                      <label className="field">
                        {t("默认最大输出 (Max Tokens)", "Default Max Tokens")}
                        <input
                          type="number"
                          min={64}
                          step={256}
                          value={defaults.modelParams?.maxTokens ?? 1536}
                          onChange={(e) =>
                            patchDraft((prev) => ({
                              ...prev,
                              definition: {
                                ...prev.definition,
                                defaults: {
                                  ...prev.definition.defaults,
                                  modelParams: {
                                    ...(prev.definition.defaults.modelParams ??
                                      {}),
                                    maxTokens: Math.max(
                                      16,
                                      Number(e.target.value) || 1536,
                                    ),
                                  },
                                },
                              },
                            }))
                          }
                        />
                      </label>
                    </div>

                    <details>
                      <summary
                        className="muted text-xs"
                        style={{ cursor: "pointer", userSelect: "none" }}
                      >
                        {t(
                          `高级运行参数（抖动重试 ${defaults.flakeRetries} 次 · 抓包级别 ${defaults.traceMode} · 单题超时 ${Math.round((defaults.caseTimeoutMs ?? 60000) / 1000)} 秒）`,
                          `Advanced Execution (Retries: ${defaults.flakeRetries} · Trace: ${defaults.traceMode} · Timeout: ${Math.round((defaults.caseTimeoutMs ?? 60000) / 1000)}s)`,
                        )}
                      </summary>
                      <div className="field-row-3 mt-xs mb-0">
                        <label className="field">
                          {t("抖动失败自动重试 (0–3)", "Flake Retries (0–3)")}
                          <input
                            type="number"
                            min={0}
                            max={3}
                            value={defaults.flakeRetries}
                            onChange={(e) =>
                              patchDraft((prev) => ({
                                ...prev,
                                definition: {
                                  ...prev.definition,
                                  defaults: {
                                    ...prev.definition.defaults,
                                    flakeRetries: Math.max(
                                      0,
                                      Math.min(3, Number(e.target.value) || 0),
                                    ),
                                  },
                                },
                              }))
                            }
                          />
                        </label>
                        <label className="field">
                          {t("抓包留痕级别", "Wire Trace Mode")}
                          <select
                            value={defaults.traceMode}
                            onChange={(e) =>
                              patchDraft((prev) => ({
                                ...prev,
                                definition: {
                                  ...prev.definition,
                                  defaults: {
                                    ...prev.definition.defaults,
                                    traceMode: e.target.value as TraceMode,
                                  },
                                },
                              }))
                            }
                          >
                            <option value="compact">
                              {t("精简抓包 (compact)", "compact")}
                            </option>
                            <option value="full">
                              {t("完整原始包 (full)", "full")}
                            </option>
                          </select>
                        </label>
                        <label className="field">
                          {t(
                            "单题默认超时（毫秒）",
                            "Default Case Timeout (ms)",
                          )}
                          <input
                            type="number"
                            min={5000}
                            step={5000}
                            value={defaults.caseTimeoutMs ?? 60000}
                            onChange={(e) =>
                              patchDraft((prev) => ({
                                ...prev,
                                definition: {
                                  ...prev.definition,
                                  defaults: {
                                    ...prev.definition.defaults,
                                    caseTimeoutMs: Math.max(
                                      5000,
                                      Number(e.target.value) || 60000,
                                    ),
                                  },
                                },
                              }))
                            }
                          />
                        </label>
                      </div>
                    </details>
                  </div>

                  {/* Card 3: Default AI Judge */}
                  <div className="card card-compact stack-sm">
                    <div>
                      <div className="fw-semibold text-md">
                        {t("默认 AI 裁判模型", "Default AI Judge")}
                      </div>
                      <div className="muted text-xs">
                        {t(
                          "开启「AI 裁判打分」的测试题默认继承这里；新手可直接选「被测目标自评」，专业验收建议选独立强模型作为客观裁判。",
                          "Inherited by cases with AI Review enabled. Use Self for quick tests, or a dedicated saved target for unbiased grading.",
                        )}
                      </div>
                    </div>

                    <div className="field-row-3 mb-0">
                      <label className="field">
                        {t("裁判来源", "Judge Source")}
                        <select
                          value={
                            defaults.judge
                              ? (defaults.judge.mode ??
                                  (defaults.judge.targetName
                                    ? "target"
                                    : "self")) === "self"
                                ? "__self__"
                                : (defaults.judge.targetName ?? "")
                              : ""
                          }
                          onChange={(e) => {
                            const v = e.target.value;
                            const nextJudge: AiJudgeRef | undefined =
                              v === ""
                                ? undefined
                                : v === "__self__"
                                  ? {
                                      mode: "self",
                                      temperature: 0,
                                      maxTokens: 512,
                                    }
                                  : {
                                      mode: "target",
                                      targetName: v,
                                      model:
                                        targets.find((tg) => tg.name === v)
                                          ?.defaultModel ??
                                        defaults.judge?.model ??
                                        "gpt-5",
                                      protocol: defaults.judge?.protocol,
                                      temperature: 0,
                                      maxTokens: 512,
                                    };
                            patchDraft((prev) => ({
                              ...prev,
                              definition: {
                                ...prev.definition,
                                defaults: {
                                  ...prev.definition.defaults,
                                  judge: nextJudge,
                                },
                              },
                            }));
                          }}
                        >
                          <option value="">
                            {t("暂不配置默认裁判", "No default judge")}
                          </option>
                          <option value="__self__">
                            {t(
                              "当前被测目标自评 (self)",
                              "Self (audited target)",
                            )}
                          </option>
                          {targets.map((tg) => (
                            <option key={tg.id} value={tg.name}>
                              {t("独立裁判：", "Judge target: ")}
                              {tg.name}
                            </option>
                          ))}
                        </select>
                      </label>
                      {defaults.judge && (
                        <>
                          <label className="field">
                            {t("裁判模型名（留空同被测模型）", "Judge Model")}
                            <input
                              type="text"
                              className="mono"
                              value={defaults.judge.model ?? ""}
                              placeholder="claude-sonnet-4-6"
                              onChange={(e) => {
                                if (!defaults.judge) return;
                                patchDraft((prev) => ({
                                  ...prev,
                                  definition: {
                                    ...prev.definition,
                                    defaults: {
                                      ...prev.definition.defaults,
                                      judge: {
                                        ...prev.definition.defaults.judge!,
                                        model:
                                          e.target.value.trim() || undefined,
                                      },
                                    },
                                  },
                                }));
                              }}
                            />
                          </label>
                          <label className="field">
                            {t("裁判协议", "Judge Protocol")}
                            <select
                              value={defaults.judge.protocol ?? ""}
                              onChange={(e) => {
                                if (!defaults.judge) return;
                                patchDraft((prev) => ({
                                  ...prev,
                                  definition: {
                                    ...prev.definition,
                                    defaults: {
                                      ...prev.definition.defaults,
                                      judge: {
                                        ...prev.definition.defaults.judge!,
                                        protocol: (e.target.value ||
                                          undefined) as ProtocolId | undefined,
                                      },
                                    },
                                  },
                                }));
                              }}
                            >
                              <option value="">{t("自动匹配", "Auto")}</option>
                              {ALL_PROTOCOLS.map((p) => (
                                <option key={p} value={p}>
                                  {formatProtocolLabel(p, locale)}
                                </option>
                              ))}
                            </select>
                          </label>
                        </>
                      )}
                    </div>
                  </div>

                  {/* Card 4: Where to Reuse + CLI Command */}
                  <div className="inset-tile stack-xs">
                    <div className="row-between row-wrap gap-xs">
                      <strong className="text-sm">
                        {t(
                          "一次保存，全场景复用",
                          "Reuse Across Workflows & CI",
                        )}
                      </strong>
                      <div className="row row-wrap gap-xs">
                        <span className="pill text-xs">
                          {t("审计工作台", "Workbench")}
                        </span>
                        <span className="pill text-xs">
                          {t("渠道验收", "Channel Checks")}
                        </span>
                        <span className="pill text-xs">
                          {t("定时巡检 SLA", "Monitors")}
                        </span>
                        <span className="pill text-xs">CLI / CI</span>
                      </div>
                    </div>
                    <div className="ts-cli-box">
                      <span className="nowrap">{cliCommand}</span>
                      <CopyButton
                        text={cliCommand}
                        label={t("复制命令", "Copy")}
                      />
                    </div>
                  </div>
                </div>
              )}
            </>
          )}
        </section>
      </div>

      {isDirty && (
        <div className="sticky-save-bar" role="status">
          <div className="row gap-sm">
            <span className="status-dot warn" aria-hidden="true" />
            <span className="text-sm fw-medium">
              {t("你有尚未保存的方案修改", "You have unsaved playbook changes")}
            </span>
          </div>
          <div className="row gap-xs">
            <button
              type="button"
              className="btn btn-sm"
              style={{
                background: "rgba(255,255,255,0.12)",
                borderColor: "rgba(255,255,255,0.22)",
                color: "#fff",
              }}
              onClick={() => {
                if (selectedRecord) {
                  void loadRecord(selectedRecord.name);
                } else {
                  setShowStarterPicker(true);
                }
              }}
            >
              {t("放弃修改", "Discard")}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              style={{
                background: "#ffffff",
                borderColor: "#ffffff",
                color: "#111318",
                fontWeight: 600,
              }}
              disabled={saving || blockingIssues.length > 0}
              onClick={() => void saveDraftRecord()}
            >
              {saving
                ? t("保存中…", "Saving…")
                : t("保存方案", "Save Playbook")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
