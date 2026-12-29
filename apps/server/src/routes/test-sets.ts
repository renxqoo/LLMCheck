import { Hono } from "hono";
import type { RelayAuditEngine } from "@llmcheck/core";
import {
  LLMCheckError,
  METRIC_CATALOG,
  TestSetCreateInputSchema,
  TestSetImportInputSchema,
  TestSetUpdateInputSchema,
} from "@llmcheck/spec";
import {
  MAX_LARGE_JSON_BODY_BYTES,
  parseJsonObject,
} from "../middleware/json-body.ts";

export interface TestSetRoutesDeps {
  readonly engine: RelayAuditEngine;
}

export function createTestSetRoutes(deps: TestSetRoutesDeps): Hono {
  const { engine } = deps;
  const routes = new Hono();

  routes.get("/metrics-catalog", (c) => {
    return c.json({ metrics: METRIC_CATALOG });
  });

  routes.get("/", (c) => {
    const tag = c.req.query("tag") || undefined;
    const q = c.req.query("q") || undefined;
    const includeTemplates = c.req.query("includeTemplates") !== "0";
    const full = c.req.query("full") === "1";
    if (full) {
      const testSets = engine.listTestSets({ tag, q, includeTemplates });
      return c.json({ testSets });
    }
    const testSets = engine.listTestSetSummaries({ tag, q, includeTemplates });
    return c.json({ testSets });
  });

  routes.post("/validate", async (c) => {
    const body = await parseJsonObject(c, {
      maxBytes: MAX_LARGE_JSON_BODY_BYTES,
    });
    const report = engine.validateTestSet(body);
    return c.json({ validation: report });
  });

  routes.post("/import", async (c) => {
    const body = TestSetImportInputSchema.parse(
      await parseJsonObject(c, { maxBytes: MAX_LARGE_JSON_BODY_BYTES }),
    );
    const result = engine.importTestSet(body);
    return c.json(
      {
        testSet: result.record,
        importedCasesCount: result.importedCasesCount,
        created: result.created,
      },
      result.created ? 201 : 200,
    );
  });

  routes.get("/:idOrName", (c) => {
    const idOrName = c.req.param("idOrName");
    const testSet = engine.getTestSet(idOrName);
    if (!testSet) {
      throw new LLMCheckError("NOT_FOUND", `TestSet "${idOrName}" not found`);
    }
    return c.json({ testSet });
  });

  routes.post("/", async (c) => {
    const body = TestSetCreateInputSchema.parse(
      await parseJsonObject(c, { maxBytes: MAX_LARGE_JSON_BODY_BYTES }),
    );
    const testSet = engine.createTestSet(body);
    return c.json({ testSet }, 201);
  });

  routes.put("/:idOrName", async (c) => {
    const idOrName = c.req.param("idOrName");
    const body = TestSetUpdateInputSchema.parse(
      await parseJsonObject(c, { maxBytes: MAX_LARGE_JSON_BODY_BYTES }),
    );
    const testSet = engine.updateTestSet(idOrName, body);
    return c.json({ testSet });
  });

  routes.delete("/:idOrName", (c) => {
    const idOrName = c.req.param("idOrName");
    const deleted = engine.deleteTestSet(idOrName);
    if (!deleted) {
      throw new LLMCheckError("NOT_FOUND", `TestSet "${idOrName}" not found`);
    }
    return c.json({ deleted: true, idOrName });
  });

  routes.post("/:idOrName/clone", async (c) => {
    const idOrName = c.req.param("idOrName");
    let body: Record<string, unknown>;
    try {
      body = await parseJsonObject(c);
    } catch {
      body = {};
    }
    const name = typeof body.name === "string" ? body.name : undefined;
    const title = typeof body.title === "string" ? body.title : undefined;
    const testSet = engine.cloneTestSet(idOrName, { name, title });
    return c.json({ testSet }, 201);
  });

  routes.get("/:idOrName/export", (c) => {
    const idOrName = c.req.param("idOrName");
    const format = c.req.query("format") === "json" ? "json" : "yaml";
    const exported = engine.exportTestSet(idOrName, format);
    return new Response(exported.content, {
      status: 200,
      headers: {
        "content-type": exported.contentType,
        "content-disposition": `attachment; filename="${exported.filename}"`,
        "x-content-type-options": "nosniff",
      },
    });
  });

  return routes;
}
