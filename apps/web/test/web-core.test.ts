import { SseDecoder, classifyRunOutcome } from "@llmcheck/spec";
import { afterEach, describe, expect, test } from "bun:test";
import type { CaseResult, ErrorDiagnostic, RunEvent } from "@llmcheck/spec";
import {
  RunStatusSchema,
  AttributionOwnerSchema,
  ErrorCategorySchema,
  FailureStageSchema,
} from "@llmcheck/spec";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CasesDiagnosticsTab } from "../src/features/runs/CasesDiagnosticsTab.tsx";
import { ErrorDiagnosticCard } from "../src/shared/ui/index.ts";
import {
  ALL_ERROR_CATEGORIES,
  ATTRIBUTION_OWNER_META,
  buildIncidentTicketText,
  extractDiagnosticContextChips,
  FAILURE_STAGE_PIPELINE,
  localizeDiagnosticRemediation,
  localizeDiagnosticWhy,
  parseUpstreamErrorBody,
} from "../src/shared/utils/errorDiagnostics.ts";
import { localizeFingerprintLayerSummary } from "../src/shared/i18n/index.tsx";
import {
  ApiError,
  api,
  authHeaders,
  getToken,
  parseSseErrorData,
  reqJson,
  setToken,
  subscribeRunEvents,
} from "../src/api/index.ts";
import {
  buildObservedMetricGroups,
  formatObservedMetricValue,
} from "../src/features/runs/evaluationMetricsHelper.ts";
import {
  CONTEXT_DEPTHS,
  CONTEXT_PROFILE_LABELS,
  getContextDepths,
} from "../src/shared/constants/context-depths.ts";
import {
  dedupeAssertionMessage,
  detectInitialLocale,
  formatDateTime,
  formatDurationCompact,
  formatProtocolCompact,
  formatStatus,
  I18nProvider,
  LOCALE_STORAGE_KEY,
  useI18n,
} from "../src/shared/i18n/index.tsx";
import {
  classifyRunFilterBucket,
  formatFriendlyCaseTitle,
} from "../src/features/runs/runDiagnosisHelper.ts";
import {
  classifyTimelineCategory,
  describeTimelineEvent,
} from "../src/features/runs/TrajectoriesTimelineTab.tsx";
import {
  classifyModelFamily,
  getMetricTermMeta,
  toneForStatus,
} from "../src/shared/ui/index.ts";
import { toggleItem } from "../src/shared/utils/collections.ts";
import { toErrorMessage } from "../src/shared/utils/errors.ts";
import {
  buildRunConnection,
  handleRunLaunchError,
} from "../src/shared/utils/runConnection.ts";
import { formatHashRoute, parseHashRoute } from "../src/shared/utils/router.ts";
import {
  buildRunPayload,
  createInitialWorkbenchState,
} from "../src/features/workbench/buildRunPayload.ts";

const originalFetch = globalThis.fetch;
const originalSessionStorage = globalThis.sessionStorage;
const originalLocalStorage = globalThis.localStorage;
const originalNavigator = globalThis.navigator;

function mockFetch(
  handler: (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>,
): typeof fetch {
  return Object.assign(handler, {
    preconnect: () => undefined,
  }) as typeof fetch;
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

function setGlobalStorage(
  prop: "sessionStorage" | "localStorage",
  value: Storage | undefined,
): void {
  Object.defineProperty(globalThis, prop, {
    value,
    configurable: true,
    writable: true,
  });
}

function setGlobalNavigator(value: unknown): void {
  Object.defineProperty(globalThis, "navigator", {
    value,
    configurable: true,
    writable: true,
  });
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  setGlobalStorage("sessionStorage", originalSessionStorage);
  setGlobalStorage("localStorage", originalLocalStorage);
  setGlobalNavigator(originalNavigator);
});

describe("ApiError & reqJson", () => {
  test("ApiError preserves status, code, details, and Error prototype", () => {
    const err = new ApiError("Run not found", 404, {
      code: "RUN_NOT_FOUND",
      details: { runId: "r-1" },
    });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.name).toBe("ApiError");
    expect(err.message).toBe("Run not found");
    expect(err.status).toBe(404);
    expect(err.code).toBe("RUN_NOT_FOUND");
    expect(err.details).toEqual({ runId: "r-1" });
  });

  test("GET, DELETE, and bodyless POST do NOT attach Content-Type: application/json", async () => {
    setGlobalStorage("sessionStorage", createMemoryStorage());
    const calls: { url: string; method?: string; headers: Headers }[] = [];

    globalThis.fetch = mockFetch(async (input, init) => {
      calls.push({
        url: String(input),
        method: init?.method,
        headers: new Headers(init?.headers),
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    await api.health();
    await api.deleteTarget("t-1");
    await api.cancelRun("r-1");

    expect(calls).toHaveLength(3);
    expect(calls[0]!.headers.has("content-type")).toBe(false);
    expect(calls[1]!.headers.has("content-type")).toBe(false);
    expect(calls[2]!.headers.has("content-type")).toBe(false);
  });

  test("POST with JSON body attaches Content-Type: application/json, Authorization, and AbortSignal", async () => {
    setGlobalStorage("sessionStorage", createMemoryStorage());
    setToken("  tok-123  ");
    expect(getToken()).toBe("tok-123");

    let capturedHeaders: Headers | undefined;
    let capturedSignal: AbortSignal | null | undefined;
    globalThis.fetch = mockFetch(async (_input, init) => {
      capturedHeaders = new Headers(init?.headers);
      capturedSignal = init?.signal;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const ac = new AbortController();
    await reqJson("/api/test", {
      method: "POST",
      body: JSON.stringify({ hello: "world" }),
      signal: ac.signal,
    });

    expect(capturedHeaders?.get("content-type")).toBe("application/json");
    expect(capturedHeaders?.get("authorization")).toBe("Bearer tok-123");
    expect(capturedSignal).toBe(ac.signal);

    setToken("   ");
    expect(getToken()).toBe("");
    expect(authHeaders()).toEqual({});
  });

  test("Workbench sends the same selected revisions on estimate and launch", async () => {
    const target = {
      id: "tgt_a",
      name: "saved",
      updatedAt: "2027-01-01T00:00:00.000Z",
      apiKeyPreview: "preview",
    };
    const playbook = { name: "custom", id: "ts_a", version: 3 };
    const calls: Record<string, unknown>[] = [];
    globalThis.fetch = mockFetch(async (_url, init) => {
      calls.push(JSON.parse(String(init?.body)));
      return Response.json({});
    });
    for (const channel of [null, target]) {
      const state = {
        ...createInitialWorkbenchState(channel?.name),
        baseUrl: "https://example.test",
        apiKey: "direct-secret",
      };
      for (const set of [null, playbook]) {
        const payload = buildRunPayload(
          { ...state, testSetName: set?.name ?? "" },
          set,
          channel,
        );
        await api.planRun(payload);
        await api.startRun(payload);
        const preview = calls.shift()!;
        expect(preview.expectedTarget).toEqual(
          channel
            ? { id: channel.id, updatedAt: channel.updatedAt }
            : undefined,
        );
        expect(preview.expectedTestSet).toEqual(
          set ? { id: set.id, version: set.version } : undefined,
        );
        expect(preview).not.toHaveProperty("apiKey");
        expect(calls.shift()).toEqual(
          channel ? preview : { ...preview, apiKey: state.apiKey },
        );
      }
    }
  });

  test("a quick or forensic launch pins only the selected record and refreshes on conflict without retrying", async () => {
    const target = {
      name: "relay",
      id: "tgt_a",
      updatedAt: "2027-01-01T00:00:00.000Z",
      apiKeyPreview: "masked",
    };
    const form = {
      targetName: target.name,
      baseUrl: " https://example.test ",
      apiKey: " direct-key ",
    };
    const calls: unknown[] = [];
    globalThis.fetch = mockFetch(async (_url, init) => {
      calls.push(JSON.parse(String(init?.body)));
      return Response.json(
        {
          error: {
            code: "RUN_CONFLICT",
            message: "The selected channel changed.",
          },
        },
        { status: 409 },
      );
    });
    let refreshes = 0;
    const refresh = () => {
      refreshes++;
    };
    for (const preset of ["smoke", "forensic"] as const) {
      const connection = buildRunConnection(form, target);
      const message = await api
        .startRun({ ...connection, models: ["m"], preset })
        .catch((err) => handleRunLaunchError(err, "en", refresh));
      expect(message).toContain("No run started");
      expect(calls.splice(0)).toEqual([
        {
          targetName: target.name,
          expectedTarget: { id: target.id, updatedAt: target.updatedAt },
          models: ["m"],
          preset,
        },
      ]);
    }
    expect(buildRunConnection({ ...form, targetName: "" }, null)).toEqual({
      baseUrl: "https://example.test",
      apiKey: "direct-key",
    });
    const other = new ApiError("Denied", 403, { code: "FORBIDDEN" });
    expect(handleRunLaunchError(other, "zh", refresh)).toBe("Denied");
    expect(refreshes).toBe(2);
  });

  test("only a launch sends the endpoint key, and re-audits reference a stored run", async () => {
    setGlobalStorage("sessionStorage", createMemoryStorage());
    const calls: { url: string; body: unknown }[] = [];
    globalThis.fetch = mockFetch(async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return Response.json({});
    });
    const body = { baseUrl: "https://example.com", models: ["gpt-5"] };
    for (const key of ["a", "b", "sk-example-key"]) {
      const payload = { ...body, apiKey: key };
      await api.planRun(payload);
      await api.startRun(payload);
      expect(calls.shift()).toEqual({ url: "/api/runs/plan", body });
      expect(calls.shift()).toEqual({ url: "/api/runs", body: payload });
      expect(payload.apiKey).toBe(key);
    }
    for (const failedOnly of [true, false]) {
      await api.rerun("run_demo", failedOnly);
      expect(calls.shift()).toEqual({
        url: "/api/runs/run_demo/rerun",
        body: { failedOnly },
      });
    }
  });

  test("reqJson throws ApiError with parsed server error envelope", async () => {
    globalThis.fetch = mockFetch(async () => {
      return new Response(
        JSON.stringify({
          error: {
            code: "AUTH_REQUIRED",
            message: "Valid Bearer token required",
          },
        }),
        { status: 401 },
      );
    });

    try {
      await reqJson("/api/targets");
      expect.unreachable("Should have thrown ApiError");
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      const apiErr = err as ApiError;
      expect(apiErr.status).toBe(401);
      expect(apiErr.code).toBe("AUTH_REQUIRED");
      expect(apiErr.message).toBe("Valid Bearer token required");
    }
  });
});

describe("SSE parsing & subscribeRunEvents", () => {
  const parseSseFrameBlock = (block: string) =>
    [...new SseDecoder().push(block + "\n\n")].find((f) => !f.isComment) ??
    null;
  test("SSE decoder parses standard events, id, retry, and multiline data", () => {
    const frame = parseSseFrameBlock(
      [
        "id: 42",
        "event: case.finished",
        "retry: 2500",
        "data: line-1",
        "data:  indented-line-2",
      ].join("\n"),
    );
    expect(frame).toMatchObject({
      id: "42",
      event: "case.finished",
      retry: 2500,
      data: "line-1\n indented-line-2",
    });
  });

  test("SSE decoder parses event: error and ignores comments/keepalives", () => {
    expect(parseSseFrameBlock(": keepalive\n")).toBeNull();
    expect(parseSseFrameBlock("")).toBeNull();

    const errFrame = parseSseFrameBlock(
      'event: error\r\ndata: {"code":"RUN_NOT_FOUND","message":"Run r9 not found"}',
    );
    expect(errFrame).toMatchObject({
      event: "error",
      data: '{"code":"RUN_NOT_FOUND","message":"Run r9 not found"}',
    });
    expect(parseSseErrorData(errFrame!.data)).toEqual({
      code: "RUN_NOT_FOUND",
      message: "Run r9 not found",
    });
  });

  test("event delivery survives a clean EOF, replay and arbitrary byte splits", async () => {
    setGlobalStorage("sessionStorage", createMemoryStorage());
    const encode = new TextEncoder();
    for (const token of ["secret-token", ""]) {
      setToken(token);
      for (const sep of ["\n", "\r\n", "\r"]) {
        for (const width of [1, 11, 128]) {
          const attempts: (string | null)[] = [];
          const events: RunEvent[] = [];
          const errors: Error[] = [];
          const frame = (seq: number, type: string) =>
            [
              "id: " + seq,
              "event: " + type,
              "data: " +
                JSON.stringify({
                  seq,
                  type,
                  runId: "r1",
                  targetName: "通道🌐",
                }),
              "",
              "",
            ].join(sep);
          globalThis.fetch = mockFetch(async (_url, init) => {
            attempts.push(new Headers(init?.headers).get("last-event-id"));
            const bytes = encode.encode(
              attempts.length === 1
                ? frame(1, "run.started") + "id: 2" + sep + 'data: {"seq":2'
                : frame(1, "run.started") +
                    frame(2, "run.completed") +
                    frame(3, "run.completed"),
            );
            return new Response(
              new ReadableStream<Uint8Array>({
                start(ctrl) {
                  for (let pos = 0; pos < bytes.length; pos += width) {
                    ctrl.enqueue(bytes.subarray(pos, pos + width));
                  }
                  ctrl.close();
                },
              }),
            );
          });
          await new Promise<void>((resolve) => {
            subscribeRunEvents(
              "r1",
              (ev) => events.push(ev),
              resolve,
              (err) => errors.push(err),
              { maxReconnects: 1, baseDelayMs: 0 },
            );
          });
          expect(attempts).toEqual([null, "1"]);
          expect(errors).toHaveLength(0);
          expect(events.map((ev) => ev.seq)).toEqual([1, 2]);
          expect(events[0]).toMatchObject({ targetName: "通道🌐" });
        }
      }
    }
  });

  test("empty successful streams cannot reset the reconnect limit", async () => {
    setGlobalStorage("sessionStorage", createMemoryStorage());
    setToken("token");
    for (const maxReconnects of [0, 1, 2]) {
      let calls = 0;
      const errors: Error[] = [];
      globalThis.fetch = mockFetch(async () => {
        calls += 1;
        return calls > 4
          ? new Response("Unexpected attempt", { status: 400 })
          : new Response(": keepalive\n\n");
      });
      await new Promise<void>((resolve) => {
        subscribeRunEvents(
          "r1",
          () => expect.unreachable(),
          resolve,
          (err) => errors.push(err),
          { maxReconnects, baseDelayMs: 0 },
        );
      });
      expect(calls).toBe(1 + maxReconnects);
      expect(errors).toHaveLength(1);
    }
  });

  test("run and calibration retries preserve the final HTTP error", async () => {
    for (const subscribe of [subscribeRunEvents, api.subscribeCalibrationJob]) {
      for (const status of [408, 429, 503]) {
        for (const maxReconnects of [0, 1, 2]) {
          let calls = 0;
          const errors: Error[] = [];
          globalThis.fetch = mockFetch(async () => {
            const attempt = ++calls;
            return Response.json(
              {
                error: { code: `CODE_${attempt}`, message: `error ${attempt}` },
              },
              { status: attempt <= maxReconnects ? 500 : status },
            );
          });
          await new Promise<void>((resolve) => {
            subscribe(
              "id",
              () => expect.unreachable(),
              resolve,
              (err) => errors.push(err),
              { maxReconnects, baseDelayMs: 0 },
            );
          });
          expect(calls).toBe(maxReconnects + 1);
          expect(errors).toHaveLength(1);
          expect(errors[0]).toBeInstanceOf(ApiError);
          expect(errors[0]).toMatchObject({
            status,
            code: `CODE_${calls}`,
            message: `error ${calls}`,
          });
        }
      }
    }
  });

  test.each(["", "secret-token"])(
    "subscribeRunEvents handles structured error once with token %s",
    async (token) => {
      setGlobalStorage("sessionStorage", createMemoryStorage());
      setToken(token);

      const encoder = new TextEncoder();
      let fetchCount = 0;
      globalThis.fetch = mockFetch(async () => {
        fetchCount += 1;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                'event: error\ndata: {"code":"RUN_NOT_FOUND","message":"Run r404 not found"}\n\n',
              ),
            );
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      });

      const events: RunEvent[] = [];
      const errors: Error[] = [];
      let closed = false;

      await new Promise<void>((resolve) => {
        subscribeRunEvents(
          "r404",
          (ev) => events.push(ev),
          () => {
            closed = true;
            resolve();
          },
          (err) => errors.push(err),
          { maxReconnects: 3, baseDelayMs: 5 },
        );
      });

      expect(fetchCount).toBe(1);
      expect(closed).toBe(true);
      expect(events).toHaveLength(0);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toBeInstanceOf(ApiError);
      expect((errors[0] as ApiError).code).toBe("RUN_NOT_FOUND");
      expect((errors[0] as ApiError).status).toBe(404);
    },
  );

  test("subscribeRunEvents tracks Last-Event-ID and reconnects on transient drop", async () => {
    setGlobalStorage("sessionStorage", createMemoryStorage());
    setToken("secret-token");

    const encoder = new TextEncoder();
    const sentLastEventIds: (string | null)[] = [];
    let attempt = 0;

    globalThis.fetch = mockFetch(async (_url, init) => {
      attempt += 1;
      sentLastEventIds.push(new Headers(init?.headers).get("last-event-id"));

      if (attempt === 1) {
        let pulled = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            pulled += 1;
            if (pulled === 1) {
              const ev: RunEvent = {
                seq: 7,
                runId: "r-1",
                timestamp: "2026-01-01T00:00:00.000Z",
                type: "run.started",
                totalCases: 1,
                targetName: "demo",
              };
              controller.enqueue(
                encoder.encode(
                  `id: 7\nevent: run.started\ndata: ${JSON.stringify(ev)}\n\n`,
                ),
              );
            } else {
              controller.error(new Error("network reset"));
            }
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const doneEv = {
            seq: 8,
            runId: "r-1",
            timestamp: "2026-01-01T00:00:01.000Z",
            type: "run.completed",
            summary: {
              status: "completed",
              scorecard: { grade: "A", overall: 98 },
            },
          };
          controller.enqueue(
            encoder.encode(
              `id: 8\nevent: run.completed\ndata: ${JSON.stringify(doneEv)}\n\n`,
            ),
          );
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    });

    const events: RunEvent[] = [];
    const errors: Error[] = [];

    await new Promise<void>((resolve) => {
      subscribeRunEvents(
        "r-1",
        (ev) => events.push(ev),
        () => resolve(),
        (err) => errors.push(err),
        { maxReconnects: 3, baseDelayMs: 5, maxDelayMs: 20 },
      );
    });

    expect(attempt).toBe(2);
    expect(sentLastEventIds).toEqual([null, "7"]);
    expect(events.map((e) => e.type)).toEqual(["run.started", "run.completed"]);
    expect(errors).toHaveLength(0);
  });

  test("subscribeRunEvents does not retry permanent 401 and stops cleanly on unsubscribe", async () => {
    setGlobalStorage("sessionStorage", createMemoryStorage());
    setToken("bad-token");

    let fetchCalls = 0;
    globalThis.fetch = mockFetch(async () => {
      fetchCalls += 1;
      return new Response(
        JSON.stringify({
          error: {
            code: "AUTH_REQUIRED",
            message: "Valid Bearer token required",
          },
        }),
        { status: 401 },
      );
    });

    const errors: Error[] = [];
    let closed = false;
    await new Promise<void>((resolve) => {
      subscribeRunEvents(
        "r-auth",
        () => undefined,
        () => {
          closed = true;
          resolve();
        },
        (err) => errors.push(err),
        { maxReconnects: 3, baseDelayMs: 5 },
      );
    });

    expect(fetchCalls).toBe(1);
    expect(closed).toBe(true);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(ApiError);
    expect((errors[0] as ApiError).status).toBe(401);
    expect((errors[0] as ApiError).code).toBe("AUTH_REQUIRED");
    expect(errors[0]!.message).toBe("Valid Bearer token required");

    // Explicit unsubscribe aborts pending fetch without firing onError/onClose
    let aborted = false;
    globalThis.fetch = mockFetch(
      async (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
        }),
    );

    let unsubErrors = 0;
    let unsubCloses = 0;
    const unsub = subscribeRunEvents(
      "r-abort",
      () => undefined,
      () => {
        unsubCloses += 1;
      },
      () => {
        unsubErrors += 1;
      },
    );
    unsub();
    await new Promise((r) => setTimeout(r, 10));
    expect(aborted).toBe(true);
    expect(unsubErrors).toBe(0);
    expect(unsubCloses).toBe(0);
  });
});

describe("i18n locale detection & formatters", () => {
  test("detectInitialLocale respects zh/en navigator.language and localStorage override", () => {
    const storage = createMemoryStorage();
    setGlobalStorage("localStorage", storage);

    setGlobalNavigator({ language: "en-US" });
    expect(detectInitialLocale()).toBe("en");

    setGlobalNavigator({ language: "fr-FR" });
    expect(detectInitialLocale()).toBe("en");

    setGlobalNavigator({ language: "zh-CN" });
    expect(detectInitialLocale()).toBe("zh");

    setGlobalNavigator({ language: "zh-TW" });
    expect(detectInitialLocale()).toBe("zh");

    storage.setItem(LOCALE_STORAGE_KEY, "en");
    expect(detectInitialLocale()).toBe("en");

    setGlobalNavigator({ language: "en-US" });
    storage.setItem(LOCALE_STORAGE_KEY, "zh");
    expect(detectInitialLocale()).toBe("zh");
  });

  test("I18nProvider defaults to en when navigator.language is en-US", () => {
    setGlobalStorage("localStorage", createMemoryStorage());
    setGlobalNavigator({ language: "en-US" });

    function Probe() {
      const { locale } = useI18n();
      return React.createElement("span", null, locale);
    }

    const html = renderToStaticMarkup(
      React.createElement(I18nProvider, null, React.createElement(Probe)),
    );
    expect(html).toBe("<span>en</span>");
  });

  test("formatStatus maps degrading, aborted_on_restart, Detector v3 statuses, and readable English labels", () => {
    expect(formatStatus("degrading", "zh")).toBe("性能下降");
    expect(formatStatus("degrading", "en")).toBe("Degrading");
    expect(formatStatus("degraded", "zh")).toBe("性能下降");
    expect(formatStatus("aborted_on_restart", "zh")).toBe("重启中断");
    expect(formatStatus("aborted_on_restart", "en")).toBe("Aborted on Restart");
    expect(formatStatus("budget_exceeded", "en")).toBe("Budget Exceeded");

    const detectorStatuses = [
      "synced-open",
      "custom-enrolled",
      "builtin-starter",
      "accept_same",
      "reject_different",
      "continue",
      "ranked",
      "partial",
      "not_model",
      "unscorable",
      "out_of_bank",
    ];
    for (const status of detectorStatuses) {
      expect(formatStatus(status, "zh")).not.toBe(status);
      expect(formatStatus(status, "en")).not.toBe(status);
    }
  });

  test("formatDateTime formats valid ISO strings and falls back gracefully on invalid input", () => {
    const iso = "2026-05-15T08:30:00.000Z";
    for (const locale of ["zh", "en"] as const) {
      for (const stamp of [
        iso,
        "2024-02-29T23:59:59Z",
        "2025-12-31T00:00:00Z",
      ]) {
        expect(formatDateTime(stamp, locale, "date")).toBe(
          new Date(stamp).toLocaleDateString(
            locale === "zh" ? "zh-CN" : "en-US",
          ),
        );
      }
    }
    expect(formatDateTime(iso, "zh").length).toBeGreaterThan(0);
    expect(formatDateTime(iso, "en").length).toBeGreaterThan(0);
    expect(formatDateTime("not-a-date", "en")).toBe("not-a-date");
  });

  test("formatProtocolCompact, formatDurationCompact, and dedupeAssertionMessage format table cells cleanly", () => {
    expect(formatProtocolCompact("openai-chat", "zh")).toBe("OpenAI 对话");
    expect(formatProtocolCompact("openai-chat", "en")).toBe("OpenAI Chat");
    expect(formatProtocolCompact("anthropic-messages", "zh")).toBe(
      "Anthropic 消息",
    );
    expect(formatProtocolCompact("custom-proto", "zh")).toBe("custom-proto");

    expect(formatDurationCompact(929.4)).toBe("929ms");
    expect(formatDurationCompact(4996)).toBe("5.00s");
    expect(formatDurationCompact(11619)).toBe("11.62s");
    expect(formatDurationCompact(65400)).toBe("1m 5s");
    expect(formatDurationCompact(Number.NaN)).toBe("—");

    expect(
      dedupeAssertionMessage(
        "output.text json_valid",
        "output.text json_valid: valid JSON string",
      ),
    ).toBe("valid JSON string");
    expect(
      dedupeAssertionMessage("ttftMs <=", "ttftMs <=: 922.44 <= 3000"),
    ).toBe("922.44 <= 3000");
    expect(
      dedupeAssertionMessage("Complete response", "Response completed"),
    ).toBe("Response completed");
    expect(dedupeAssertionMessage("Same text", "Same text")).toBe("");
  });

  test("buildObservedMetricGroups & formatObservedMetricValue localize, group, and annotate metrics cleanly", () => {
    const sampleMetrics: Record<string, number | string | boolean | null> = {
      "scorecard.modelAuthenticity": 22,
      "ttft.avgMs": 549.99,
      "latency.p95Ms": 200760.12,
      "cache.readTokens": 213376,
      "usage.maxOutputDriftRatio": 0.34,
      "ai.totalCostUsd": 0.18573,
      "economics.totalCostUsd": 9.101964,
      "economics.tpsPerUsd": 3.74,
      "custom.vendorMetric": 42,
    };

    const zhGroups = buildObservedMetricGroups(sampleMetrics, "zh");
    expect(zhGroups.map((g) => g.category)).toEqual([
      "latency",
      "cache",
      "ai_review",
      "billing",
      "economics",
      "scorecard",
      "other",
    ]);

    const latencyRows = zhGroups[0]!.rows;
    expect(latencyRows.map((r) => r.key)).toEqual([
      "ttft.avgMs",
      "latency.p95Ms",
    ]);
    expect(latencyRows[0]!.label).toBe("平均首字时间 (TTFT)");
    expect(latencyRows[0]!.value.display).toBe("549.99 ms");
    expect(latencyRows[0]!.directionLabel).toBe("↓ 越低越好");
    expect(latencyRows[1]!.value.display).toBe("200,760.12 ms");
    expect(latencyRows[1]!.value.subtext).toBe("≈ 3m 21s");

    const aiRow = zhGroups.find((g) => g.category === "ai_review")!.rows[0]!;
    expect(aiRow.key).toBe("ai.totalCostUsd");
    expect(aiRow.value.display).toBe("$0.1857");
    expect(aiRow.note).toContain("AI 裁判");

    const billingRow = zhGroups.find((g) => g.category === "billing")!.rows[0]!;
    expect(billingRow.value.display).toBe("34%");
    expect(billingRow.value.subtext).toBe("ratio 0.34");

    const authRow = zhGroups.find((g) => g.category === "scorecard")!.rows[0]!;
    expect(authRow.label).toBe("模型真实性维度分");
    expect(authRow.value.display).toBe("22 / 100");

    const otherRow = zhGroups.find((g) => g.category === "other")!.rows[0]!;
    expect(otherRow.label).toBe("custom.vendorMetric");
    expect(otherRow.note).toBe("自定义或扩展观测指标。");

    const enGroups = buildObservedMetricGroups(sampleMetrics, "en");
    expect(enGroups[0]!.label).toBe("Latency & Streaming");
    expect(enGroups[0]!.rows[0]!.label).toBe("Avg TTFT");
    expect(enGroups[0]!.rows[0]!.directionLabel).toBe("↓ Lower");
    expect(formatObservedMetricValue(true, "bool", "en").display).toBe("Yes");
    expect(formatObservedMetricValue(false, "bool", "zh").display).toBe("否");
  });
});

describe("toneForStatus, CONTEXT_DEPTHS, utils & router", () => {
  test("toneForStatus maps degrading -> warn, aborted_on_restart -> err, and preserves fallbacks", () => {
    expect(toneForStatus("degrading")).toBe("warn");
    expect(toneForStatus("degraded")).toBe("warn");
    expect(toneForStatus("aborted_on_restart")).toBe("err");
    expect(toneForStatus("budget_exceeded")).toBe("err");
    expect(toneForStatus("drifted")).toBe("err");
    expect(toneForStatus("stable")).toBe("ok");
    expect(toneForStatus("synced-open")).toBe("ok");
    expect(toneForStatus("builtin-starter")).toBe("warn");
    expect(toneForStatus("not_model")).toBe("err");
    expect(toneForStatus("unknown_xyz")).toBe("neutral");
  });

  test("CONTEXT_DEPTHS defines valid ascending ladders and getContextDepths returns a fresh copy", () => {
    const profiles = ["standard", "extended", "ultra", "extreme"] as const;
    for (const profile of profiles) {
      const depths = CONTEXT_DEPTHS[profile];
      expect(depths.length).toBeGreaterThanOrEqual(3);
      expect(CONTEXT_PROFILE_LABELS[profile].length).toBeGreaterThan(0);
      for (let i = 0; i < depths.length; i += 1) {
        expect(depths[i]).toBeGreaterThanOrEqual(64);
        expect(depths[i]).toBeLessThanOrEqual(1_000_000);
        if (i > 0) {
          expect(depths[i]!).toBeGreaterThan(depths[i - 1]!);
        }
      }
    }

    const copy = getContextDepths("standard");
    copy.push(999999);
    expect(CONTEXT_DEPTHS.standard).toEqual([2048, 8192, 16384]);
  });

  test("toErrorMessage normalizes Error, string, and unknown values", () => {
    expect(toErrorMessage(new Error("boom"))).toBe("boom");
    expect(toErrorMessage(new ApiError("denied", 403))).toBe("denied");
    expect(toErrorMessage("plain message")).toBe("plain message");
    expect(toErrorMessage(42)).toBe("42");
  });

  test("toggleItem adds, removes, respects min bound, and never mutates input", () => {
    const base = ["a", "b"];
    expect(toggleItem(base, "c")).toEqual(["a", "b", "c"]);
    expect(toggleItem(base, "a")).toEqual(["b"]);
    expect(toggleItem(["a"], "a")).toEqual([]);
    expect(toggleItem(["a"], "a", { min: 1 })).toEqual(["a"]);
    expect(base).toEqual(["a", "b"]);
  });

  test("parseHashRoute and formatHashRoute handle all tabs, run IDs, and fallbacks", () => {
    expect(parseHashRoute("")).toEqual({ tab: "home", runId: null });
    expect(parseHashRoute("#")).toEqual({ tab: "home", runId: null });
    expect(parseHashRoute("#invalid")).toEqual({
      tab: "home",
      runId: null,
    });
    expect(parseHashRoute("#home")).toEqual({ tab: "home", runId: null });
    expect(parseHashRoute("#workbench")).toEqual({
      tab: "workbench",
      runId: null,
    });
    expect(parseHashRoute("#checks")).toEqual({ tab: "checks", runId: null });
    expect(parseHashRoute("#detector")).toEqual({
      tab: "detector",
      runId: null,
    });
    expect(parseHashRoute("#monitors")).toEqual({
      tab: "monitors",
      runId: null,
    });
    expect(parseHashRoute("#targets")).toEqual({ tab: "targets", runId: null });
    expect(parseHashRoute("#standards")).toEqual({
      tab: "standards",
      runId: null,
    });
    expect(parseHashRoute("#runs")).toEqual({ tab: "runs", runId: null });
    expect(parseHashRoute("#runs/run_42")).toEqual({
      tab: "runs",
      runId: "run_42",
    });
    expect(parseHashRoute("#runs/run%2Fspecial")).toEqual({
      tab: "runs",
      runId: "run/special",
    });

    expect(formatHashRoute({ tab: "home", runId: null })).toBe("#home");
    expect(formatHashRoute({ tab: "detector", runId: null })).toBe("#detector");
    expect(formatHashRoute({ tab: "runs", runId: null })).toBe("#runs");
    expect(formatHashRoute({ tab: "runs", runId: "run/special" })).toBe(
      "#runs/run%2Fspecial",
    );
  });

  test("classifyModelFamily, getMetricTermMeta, classifyRunOutcome, and formatFriendlyCaseTitle work cleanly", () => {
    expect(classifyModelFamily("claude-opus-4-6")).toBe("Claude");
    expect(classifyModelFamily("gpt-5.4")).toBe("GPT / OpenAI");
    expect(classifyModelFamily("o3-mini")).toBe("GPT / OpenAI");
    expect(classifyModelFamily("gemini-2.5-pro")).toBe("Gemini");
    expect(classifyModelFamily("deepseek-r1")).toBe("DeepSeek");
    expect(classifyModelFamily("qwen3-coder")).toBe("Qwen");
    expect(classifyModelFamily("custom-model")).toBe("Other");

    expect(getMetricTermMeta("TTFT", "zh").explain.length).toBeGreaterThan(10);
    expect(getMetricTermMeta("FAKE_STREAM", "en").title).toContain("Fake");

    expect(
      formatFriendlyCaseTitle(
        "scenario.gemini-generate.raw.answer.stream",
        "scenario",
        "gemini-generate",
        "zh",
      ),
    ).toContain("流式");
    expect(
      formatFriendlyCaseTitle(
        "long_task.openai-responses.pi-agent.cursor-chain",
        "long-task",
        "openai-responses",
        "zh",
      ),
    ).toContain("游标工具链");

    const baseRun = {
      id: "r1",
      gatePassed: true,
      createdAt: "2026-01-01T00:00:00Z",
      targetName: "demo",
      models: ["gpt-5"],
      protocols: ["openai-chat" as const],
      suites: ["protocol" as const],
      status: "completed" as const,
      caseTotal: 4,
      casePassed: 4,
      caseFailed: 0,
      caseWarned: 0,
      caseFlaky: 0,
      scorecard: {
        overall: 95,
        grade: "A" as const,
        stability: { score: 100, passedCount: 1, testedCount: 1 },
        protocolCompliance: { score: 100, passedCount: 3, testedCount: 3 },
        billingIntegrity: { score: 0, passedCount: 0, testedCount: 0 },
        modelAuthenticity: { score: 0, passedCount: 0, testedCount: 0 },
        modelQuality: { score: 0, passedCount: 0, testedCount: 0 },
        safetyAlignment: { score: 0, passedCount: 0, testedCount: 0 },
      },
    };
    for (const status of RunStatusSchema.options) {
      for (const gatePassed of [true, false]) {
        for (const caseFailed of [0, 1]) {
          const bucket = classifyRunOutcome({
            ...baseRun,
            status,
            gatePassed,
            caseFailed,
          });
          expect(bucket === "passed").toBe(
            status === "completed" && gatePassed && !caseFailed,
          );
          expect(bucket === "active").toBe(
            status === "running" || status === "pending",
          );
        }
      }
    }
    expect(classifyRunOutcome(baseRun)).toBe("passed");
    expect(classifyRunOutcome({ ...baseRun, caseFailed: 1 })).toBe("issue");
    expect(classifyRunOutcome({ ...baseRun, status: "cancelled" })).toBe(
      "cancelled",
    );
    expect(classifyRunFilterBucket({ ...baseRun, status: "running" })).toBe(
      "pending",
    );
    expect(
      classifyRunFilterBucket({
        ...baseRun,
        scorecard: { ...baseRun.scorecard, grade: "N/A" },
      }),
    ).toBe("pending");

    // Timeline visual categorization & descriptions
    expect(classifyTimelineCategory("wire.captured")).toBe("wire");
    expect(classifyTimelineCategory("step.completed")).toBe("step");
    expect(classifyTimelineCategory("budget.updated")).toBe("budget");
    expect(classifyTimelineCategory("case.started")).toBe("case");
    expect(classifyTimelineCategory("run.started")).toBe("lifecycle");

    const wirePres = describeTimelineEvent(
      {
        seq: 26,
        runId: "r1",
        timestamp: "2026-12-30T02:11:37.887Z",
        type: "wire.captured",
        caseId: "fingerprint.openai-responses.five_layer",
        wireId: "wire_abc",
        statusCode: 200,
        ttftMs: 420,
        totalMs: 1250,
      },
      "zh",
    );
    expect(wirePres.category).toBe("wire");
    expect(wirePres.categoryLabel).toBe("网络抓包");
    expect(wirePres.wireId).toBe("wire_abc");
    expect(wirePres.pills.some((p) => p.label === "HTTP 200")).toBe(true);

    const budgetPres = describeTimelineEvent(
      {
        seq: 29,
        runId: "r1",
        timestamp: "2026-12-30T02:11:41.098Z",
        type: "budget.updated",
        estimatedCostUsd: 0.00374,
        budgetLimitUsd: 1,
        totalTokens: 406,
      },
      "zh",
    );
    expect(budgetPres.category).toBe("budget");
    expect(budgetPres.budgetPct).toBeCloseTo(0.374, 2);
  });
});

test("calibration resumes from a fresh snapshot after truncated EOF, accepts all SSE line endings and stops once", async () => {
  for (const nl of ["\n", "\r\n", "\r"]) {
    const seen: string[] = [],
      attempts: (string | null)[] = [];
    const frame = (type: string, status: string) =>
      [
        "event: " + type,
        "data: " +
          JSON.stringify({
            type,
            job: { id: "cal_1", status, modelId: "模型🌍" },
          }),
        "",
        "",
      ].join(nl);
    globalThis.fetch = mockFetch(async (_url, init) => {
      attempts.push(new Headers(init?.headers).get("last-event-id"));
      const data =
        attempts.length === 1
          ? frame("snapshot", "running") +
            frame("cancelled", "cancelled").slice(0, -nl.length)
          : frame("snapshot", "completed") +
            frame("completed", "completed") +
            frame("error", "failed");
      return new Response(
        new ReadableStream({
          start(controller) {
            for (const byte of new TextEncoder().encode(data))
              controller.enqueue(Uint8Array.of(byte));
            controller.close();
          },
        }),
      );
    });
    await new Promise<void>((resolve, reject) =>
      api.subscribeCalibrationJob(
        "cal_1",
        (ev) => seen.push(ev.type + " " + ev.job.modelId),
        resolve,
        reject,
        { baseDelayMs: 0, maxReconnects: 1 },
      ),
    );
    expect(attempts).toEqual([null, null]);
    expect(seen).toEqual([
      "snapshot 模型🌍",
      "snapshot 模型🌍",
      "completed 模型🌍",
    ]);
  }
});

test("calibration retries reset only when completedProbes exceeds every previous count", async () => {
  for (const type of ["snapshot", "progress"]) {
    for (const maxReconnects of [1, 2, 3]) {
      const requests: (string | null)[] = [];
      const errors: Error[] = [];
      // Each group advances on its last available retry. The last group
      // replays the same count (or an older count) until retries run out.
      const limit = 1 + 3 * maxReconnects;
      globalThis.fetch = mockFetch(async (_url, init) => {
        const i = requests.length;
        requests.push(new Headers(init?.headers).get("last-event-id"));
        if (i >= limit)
          return new Response("Too many attempts", { status: 400 });
        const peak = 1 + Math.min(2, Math.floor(i / maxReconnects));
        const count = i % maxReconnects === 1 ? peak - 1 : peak;
        const job = {
          id: "cal_1",
          status: "running",
          completedProbes: count,
          durationMs: 100 * i,
        };
        return new Response(
          `id: 1\nevent: ${type}\ndata: ${JSON.stringify({ type, job })}\n\n`,
        );
      });
      await new Promise<void>((resolve) => {
        api.subscribeCalibrationJob(
          "cal_1",
          () => {},
          resolve,
          (err) => errors.push(err),
          { maxReconnects, baseDelayMs: 0 },
        );
      });
      expect(requests).toEqual(Array(limit).fill(null));
      expect(errors).toHaveLength(1);
      expect(errors[0]?.message).toContain("ended before completion");
    }
  }
});

test("missing calibration jobs terminate immediately with 404 over HTTP or SSE", async () => {
  for (const transport of ["http", "sse"]) {
    let calls = 0;
    const errors: Error[] = [];
    globalThis.fetch = mockFetch(async () => {
      calls++;
      const error = { code: "CALIBRATION_NOT_FOUND", message: "Job missing" };
      return transport === "http"
        ? Response.json({ error }, { status: 404 })
        : new Response(`event: error\ndata: ${JSON.stringify(error)}\n\n`);
    });
    await new Promise<void>((resolve) => {
      api.subscribeCalibrationJob(
        "cal_1",
        () => expect.unreachable(),
        resolve,
        (err) => errors.push(err),
        { maxReconnects: 3, baseDelayMs: 0 },
      );
    });
    expect(calls).toBe(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(ApiError);
    expect(errors[0]).toMatchObject({
      status: 404,
      code: "CALIBRATION_NOT_FOUND",
    });
  }
});

describe("Error Diagnostics Engine & Progressive Forensics UI", () => {
  test("covers 100% of @llmcheck/spec failure stages, error categories, and attribution owners", () => {
    expect(FAILURE_STAGE_PIPELINE.map((s) => s.id)).toEqual(
      FailureStageSchema.options,
    );
    expect(ALL_ERROR_CATEGORIES.map((c) => c.id)).toEqual(
      ErrorCategorySchema.options,
    );
    expect(Object.keys(ATTRIBUTION_OWNER_META).sort()).toEqual(
      [...AttributionOwnerSchema.options].sort(),
    );
  });

  test("parses OpenAI/Anthropic/One-API JSON and Cloudflare HTML upstream error payloads", () => {
    const parsed = parseUpstreamErrorBody({
      bodyPreview: JSON.stringify({
        error: {
          message: "请求无效。请检查模型和请求参数。",
          type: "invalid_request_error",
          param: "tools",
          code: "invalid_request",
        },
        request_id: "a4cdd1be-2cdc-44b4-a293-4b086b06b67c",
      }),
    });
    expect(parsed).toEqual({
      message: "请求无效。请检查模型和请求参数。",
      type: "invalid_request_error",
      param: "tools",
      code: "invalid_request",
      requestId: "a4cdd1be-2cdc-44b4-a293-4b086b06b67c",
      rawPreview: expect.any(String),
    });

    const htmlParsed = parseUpstreamErrorBody({
      bodyPreview:
        "<!DOCTYPE html><html><head><title>Just a moment...</title></head></html>",
    });
    expect(htmlParsed?.isHtml).toBe(true);
    expect(htmlParsed?.message).toBe("Just a moment...");
  });

  test("localizes diagnostics, extracts context chips, generates vendor incident ticket, and renders 3-layer card", () => {
    const diag: ErrorDiagnostic = {
      stage: "http_headers",
      category: "PARAM_INCOMPATIBLE",
      owner: "protocol_translator",
      statusCode: 400,
      why: "HTTP 400: Parameter or schema mismatch rejected by relay/upstream.",
      remediation:
        "Check protocol translation rules for max_tokens, reasoning_effort, tools, and response_format.",
      evidence: {
        vendorHint: "One-API / New-API relay gateway",
        bodyPreview:
          '{"error":{"message":"请求无效。请检查模型和请求参数。","type":"invalid_request_error","code":"invalid_request"},"request_id":"req_123"}',
      },
      linkedWireId: "wire_abc",
      faultFrameSeq: 4,
      reproCurl: "curl -sS https://relay.example.com/v1/chat/completions",
    };

    expect(localizeDiagnosticWhy(diag, "zh")).toContain("返回 HTTP 400");
    expect(localizeDiagnosticRemediation(diag, "zh")).toContain("协议转换");

    const chips = extractDiagnosticContextChips(diag, "zh");
    expect(
      chips.some((c) => c.value === "One-API / New-API relay gateway"),
    ).toBe(true);
    expect(chips.some((c) => c.value === "#4")).toBe(true);

    const sampleCase: CaseResult = {
      id: "c-1",
      runId: "run-1",
      seq: 0,
      ruleId: "LC-PROTO-003",
      suiteId: "protocol",
      caseId: "protocol.openai-chat.parallel_tools",
      title: "Streaming parallel tool calls & JSON integrity",
      protocol: "openai-chat",
      driver: "raw",
      model: "gpt-6-luna",
      status: "failed",
      attempts: 1,
      severity: "error",
      durationMs: 2610,
      diagnostics: [diag],
      assertions: [
        {
          id: "tool_invoked",
          name: "Tool calls emitted",
          passed: false,
          severity: "error",
          expected: ">=1 tool call",
          actual: "0 tool call(s)",
          message: "No tool calls returned",
        },
      ],
      metrics: {},
      wireIds: ["wire_abc"],
      createdAt: "2026-12-30T10:35:29.000Z",
    };

    const ticket = buildIncidentTicketText({
      targetName: "jyzstoken",
      runId: "run-1",
      caseItem: sampleCase,
      diagnostic: diag,
      locale: "zh",
    });
    expect(ticket).toContain("jyzstoken");
    expect(ticket).toContain("req_123");
    expect(ticket).toContain("PARAM_INCOMPATIBLE");
    expect(ticket).toContain("curl -sS");

    setGlobalStorage("localStorage", createMemoryStorage());
    setGlobalNavigator({ language: "zh-CN" });
    const cardHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(ErrorDiagnosticCard, {
          diagnostic: diag,
          caseItem: sampleCase,
          targetName: "jyzstoken",
          runId: "run-1",
          onJumpToWire: () => undefined,
        }),
      ),
    );
    expect(cardHtml).toContain("HTTP 400 · invalid_request");
    expect(cardHtml).toContain("协议转换层");
    expect(cardHtml).toContain("req_123");
    expect(cardHtml).toContain("定位帧 #4");
  });

  test("skipped/timed-out case with error never renders misleading passed badge and localizes fingerprint layers", () => {
    setGlobalStorage("localStorage", createMemoryStorage());
    setGlobalNavigator({ language: "zh-CN" });

    const skippedTimeoutCase: CaseResult = {
      id: "c-skip",
      runId: "run-skip",
      seq: 0,
      ruleId: "LC-FP-001",
      suiteId: "fingerprint",
      caseId: "fingerprint.openai-responses.five_layer",
      title: "Six-engine model authenticity",
      protocol: "openai-responses",
      driver: "raw",
      model: "gpt-6-astra",
      status: "skipped",
      attempts: 1,
      severity: "error",
      durationMs: 300006,
      diagnostics: [],
      assertions: [
        {
          id: "a1",
          name: "Case execution completed",
          passed: true,
          severity: "info",
          message: "Run timed out after 300000ms",
        },
      ],
      metrics: {},
      wireIds: [],
      error: {
        code: "CANCELLED",
        message: "Run timed out after 300000ms",
      },
      createdAt: "2026-12-30T10:11:14.000Z",
    };

    const html = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(CasesDiagnosticsTab, {
          cases: [skippedTimeoutCase],
          onCopyError: () => undefined,
        }),
      ),
    );
    expect(html).not.toContain("1/1 通过");
    expect(html).toContain("中断 · CANCELLED");
    expect(html).toContain("任务超时中断");

    expect(
      localizeFingerprintLayerSummary(
        "CRITICAL: Tampered reasoning signature was accepted with HTTP 200 (relay stripped signature or spoofed backend)",
        "zh",
      ),
    ).toContain("严重异常");
  });
});
