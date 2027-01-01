import { Hono } from "hono";
import { eventStream } from "./event-stream.ts";
import { z } from "zod";
import { exportRunReport, type RelayAuditEngine } from "@llmcheck/core";
import {
  LLMCheckError,
  ReportExportFormatSchema,
  RunRequestSchema,
  RunStatusSchema,
} from "@llmcheck/spec";
import { parseJsonObject } from "../middleware/json-body.ts";

export interface RunRoutesDeps {
  readonly engine: RelayAuditEngine;
  readonly allowRemoteEnvRefs: boolean;
}

export function parseNonNegativeSeq(
  raw: string | undefined,
): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "" || !/^\d+$/.test(trimmed)) {
    return undefined;
  }
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

export function createRunRoutes(deps: RunRoutesDeps): Hono {
  const { engine, allowRemoteEnvRefs } = deps;
  const routes = new Hono();

  // Dry-run Plan
  routes.post("/runs/plan", async (c) => {
    const rawBody = await parseJsonObject(c);
    const body = RunRequestSchema.parse(rawBody);
    const plan = await engine.plan(body);
    return c.json({ plan });
  });

  // Launch Async Audit Run (202 Accepted) with Idempotency-Key pass-through
  routes.post("/runs", async (c) => {
    const rawBody = await parseJsonObject(c);
    const idemHeader = c.req.header("idempotency-key");
    const parsed = RunRequestSchema.parse({
      ...rawBody,
      ...(idemHeader && !rawBody.idempotencyKey
        ? { idempotencyKey: idemHeader }
        : {}),
    });
    const handle = await engine.startRun(parsed, {
      allowEnvRefs: allowRemoteEnvRefs,
    });
    const detail = engine.getRun(handle.runId);
    const status = detail?.status ?? "running";
    return c.json({ runId: handle.runId, status }, 202);
  });

  routes.get("/runs", (c) => {
    const targetName = c.req.query("target") || undefined;
    const model = c.req.query("model") || undefined;
    const rawStatus = c.req.query("status");
    const status = rawStatus ? RunStatusSchema.parse(rawStatus) : undefined;
    const rawLimit = c.req.query("limit");
    const parsedLimit = rawLimit !== undefined ? Number(rawLimit) : 50;
    const limit = Number.isFinite(parsedLimit) ? parsedLimit : 50;
    const rawOffset = c.req.query("offset");
    const parsedOffset = rawOffset !== undefined ? Number(rawOffset) : 0;
    const offset =
      Number.isFinite(parsedOffset) && parsedOffset >= 0 ? parsedOffset : 0;
    return c.json({
      runs: engine.listRuns({ targetName, model, status, limit, offset }),
    });
  });

  routes.get("/runs/:id", (c) => {
    const detail = engine.getRun(c.req.param("id"));
    if (!detail) {
      throw new LLMCheckError("RUN_NOT_FOUND", "Run not found");
    }
    return c.json({ run: detail });
  });

  routes.post("/runs/:id/cancel", async (c) => {
    const summary = await engine.cancelRun(
      c.req.param("id"),
      "Cancelled via API",
    );
    return c.json({ run: summary });
  });

  routes.post("/runs/:id/rerun", async (c) => {
    const { failedOnly } = z
      .strictObject({ failedOnly: z.boolean() })
      .parse(await parseJsonObject(c));
    const { runId } = await engine.rerun(
      c.req.param("id"),
      failedOnly,
      allowRemoteEnvRefs,
    );
    return c.json(
      { runId, status: engine.getRun(runId)?.status ?? "running" },
      202,
    );
  });

  // Live SSE Event Stream with Last-Event-ID resumption & clean disconnect teardown
  routes.get("/runs/:id/events", (c) => {
    const runId = c.req.param("id");
    const lastEventId =
      parseNonNegativeSeq(c.req.header("last-event-id")) ??
      parseNonNegativeSeq(c.req.query("after")) ??
      0;
    const active = engine.getActiveRun(runId);
    return eventStream(c, async (stream, signal) => {
      if (!active && !engine.getRun(runId)) {
        await stream.writeSSE({
          event: "error",
          data: JSON.stringify({
            code: "RUN_NOT_FOUND",
            message: `Run ${runId} not found`,
          }),
        });
        return;
      }
      const events = active
        ? active.subscribeFrom(lastEventId, signal)
        : engine.getRunEvents(runId, lastEventId);
      for await (const ev of events) {
        if (signal.aborted) break;
        await stream.writeSSE({
          id: String(ev.seq),
          event: ev.type,
          data: JSON.stringify(ev),
        });
      }
    });
  });

  // Redacted Wire Captures (path traversal guarded in SqliteStore)
  routes.get("/runs/:id/wires", (c) => {
    const runId = c.req.param("id");
    const caseId = c.req.query("caseId") || undefined;
    const wires = engine.getWireExchanges(runId, caseId);
    return c.json({ wires });
  });

  routes.get("/runs/:id/wires/:wireId", (c) => {
    const wire = engine.getWireExchangeById(
      c.req.param("id"),
      c.req.param("wireId"),
    );
    if (!wire) {
      throw new LLMCheckError("RUN_NOT_FOUND", "Wire exchange not found");
    }
    return c.json({ wire });
  });

  routes.get("/runs/:id/wires/:wireId/curl", (c) => {
    const runId = c.req.param("id");
    const wireId = c.req.param("wireId");
    const curl = engine.getWireCurl(runId, wireId);
    return c.json({ wireId, curl });
  });

  // Persistent Timeline & Long-Task Agent Trajectory / Sandbox File Diffs
  routes.get("/runs/:id/timeline", (c) => {
    const runId = c.req.param("id");
    const afterSeq = parseNonNegativeSeq(c.req.query("after")) ?? 0;
    return c.json({ events: engine.getRunEvents(runId, afterSeq) });
  });

  routes.get("/runs/:id/artifacts", (c) => {
    const runId = c.req.param("id");
    return c.json({ artifacts: engine.listCaseArtifacts(runId) });
  });

  routes.get("/runs/:id/artifacts/:caseId", (c) => {
    const artifact = engine.getCaseArtifact(
      c.req.param("id"),
      c.req.param("caseId"),
    );
    if (!artifact) {
      throw new LLMCheckError("RUN_NOT_FOUND", "Case artifact not found");
    }
    return c.json({ artifact });
  });

  // Report Export (json | md | html | junit)
  routes.get("/runs/:id/export", (c) => {
    const detail = engine.getRun(c.req.param("id"));
    if (!detail) {
      throw new LLMCheckError("RUN_NOT_FOUND", "Run not found");
    }
    const rawFmt = c.req.query("format") ?? "md";
    const fmtResult = ReportExportFormatSchema.safeParse(rawFmt);
    if (!fmtResult.success) {
      throw new LLMCheckError(
        "VALIDATION_ERROR",
        `Unsupported export format "${rawFmt}". Expected one of: ${ReportExportFormatSchema.options.join(", ")}`,
      );
    }
    const fmt = fmtResult.data;
    const rawLocale = c.req.query("locale");
    const locale = rawLocale?.toLowerCase().startsWith("zh") ? "zh" : "en";
    const ext = fmt === "junit" ? "xml" : fmt;
    const exported = exportRunReport(engine, detail, fmt, locale);
    const headers: Record<string, string> = {
      "content-type": exported.contentType,
      "content-disposition": `attachment; filename="llmcheck-${detail.id}.${ext}"`,
      "x-content-type-options": "nosniff",
    };
    if (fmt === "html") {
      // Isolate standalone forensic HTML bundles from API origin & sessionStorage
      headers["content-security-policy"] =
        "sandbox allow-scripts allow-modals; default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'";
    }
    return new Response(exported.content, { status: 200, headers });
  });

  // Run Diff
  routes.get("/diff", (c) => {
    const a = c.req.query("a");
    const b = c.req.query("b");
    if (!a || !b) {
      throw new LLMCheckError(
        "VALIDATION_ERROR",
        "Query parameters 'a' and 'b' are required",
      );
    }
    return c.json({ diff: engine.diffRuns(a, b) });
  });

  return routes;
}
