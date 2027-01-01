import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RelayAuditEngine } from "@llmcheck/core";
import { ALPHA_NUM, forAllAsync } from "@llmcheck/spec/testing";
import { createLLMCheckServer } from "../src/app.ts";

test("Editing channel metadata preserves stored credentials, per-protocol settings and URL", async () => {
  const dir = mkdtempSync(join(tmpdir(), "target-patch-"));
  const engine = new RelayAuditEngine({
    storeOptions: { dataDir: dir, dbPath: ":memory:" },
  });
  const server = createLLMCheckServer({ engine, enableScheduler: false });
  try {
    await forAllAsync({ seed: 0x74, trials: 12 }, async (rng, i) => {
      const secret = rng.string(ALPHA_NUM, 12, 24);
      const { id } = engine.upsertTarget({
        name: "relay-" + i,
        baseUrl: "https://example.test/v1?token=" + secret,
        apiKeyRef: i % 2 ? "env:LLMCHECK_TEST" : "sk-" + secret,
        protocols: ["openai-chat", "anthropic-messages"],
        authOverrides: {
          "openai-chat": "bearer",
          "anthropic-messages": "x-api-key",
        },
        headers: { "x-api-key": secret },
        queryParams: { token: secret, "api-version": "2025-06-01" },
        defaultModel: "original",
      });
      const before = engine.store.getTargetById(id)!;
      const update = (patch: unknown) =>
        server.app.request("/api/targets/" + id, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(patch),
        });
      const notes = rng.string(ALPHA_NUM, 1, 30);
      const result = await update({
        expectedUpdatedAt: before.updatedAt,
        notes,
      });
      expect(result.status).toBe(200);
      expect(await result.text()).not.toContain(secret);
      const after = engine.store.getTargetById(id)!;
      expect(after.updatedAt > before.updatedAt).toBe(true);
      expect(after).toEqual({ ...before, notes, updatedAt: after.updatedAt });
      const baseUrl = "https://new.example.test";
      for (const invalid of [
        { notes },
        { expectedUpdatedAt: after.updatedAt },
        { expectedUpdatedAt: after.updatedAt, baseUrl },
        { expectedUpdatedAt: after.updatedAt, apiKeyRef: "env:LLMCHECK_TEST" },
        { expectedUpdatedAt: after.updatedAt, apiKeyRef: "   " },
        { expectedUpdatedAt: after.updatedAt, name: "different" },
      ]) {
        expect((await update(invalid)).status).toBe(400);
        expect(engine.store.getTargetById(id)).toEqual(after);
      }
      expect(
        (
          await update({
            expectedUpdatedAt: after.updatedAt,
            baseUrl,
            apiKeyRef: "sk-replacement",
            defaultModel: null,
          })
        ).status,
      ).toBe(200);
      const moved = engine.store.getTargetById(id)!;
      expect(moved.apiKeyRef).not.toBe(before.apiKeyRef);
      expect(moved.headers).toEqual({});
      expect(moved.queryParams).toEqual({});
      expect(moved.defaultModel).toBeUndefined();

      // An editor still showing the original URL must not rotate the key on the new host.
      const stale = await update({
        expectedUpdatedAt: after.updatedAt,
        apiKeyRef: "sk-for-original-host",
      });
      expect(stale.status).toBe(409);
      expect(await stale.json()).toMatchObject({
        error: { code: "TARGET_CONFLICT" },
      });
      expect(engine.store.getTargetById(id)).toEqual(moved);
      engine.deleteTarget(id);
      expect(
        (await update({ expectedUpdatedAt: moved.updatedAt, notes })).status,
      ).toBe(404);
    });
  } finally {
    await server.close();
    await engine.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
