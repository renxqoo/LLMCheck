import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { RelayAuditEngine } from "@llmcheck/core";
import type { ChannelReport } from "@llmcheck/spec";
import { createLLMCheckServer } from "../src/app.ts";

async function fixture(
  handler: (req: Request) => Response | Promise<Response>,
  run: (
    post: (path: string, body: unknown) => Promise<Response>,
    get: (id: string) => Promise<ChannelReport>,
    origin: string,
  ) => Promise<void>,
) {
  const dir = mkdtempSync(join(tmpdir(), "rp-channel-"));
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: handler,
  });
  const engine = new RelayAuditEngine({
    storeOptions: { dataDir: dir, dbPath: join(dir, "check.db") },
  });
  const bundle = createLLMCheckServer({ engine, enableScheduler: false });
  try {
    for (const name of ["east", "west"])
      engine.upsertTarget({
        name,
        baseUrl: upstream.url.origin + "/v1",
        apiKeyRef: "private-key-" + name,
        protocols: ["openai-chat"],
      });
    await run(
      async (path, body) =>
        bundle.app.request("/api/" + path, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
      async (id) =>
        (
          await bundle.app.request("/api/channel-checks/" + id)
        ).json() as Promise<ChannelReport>,
      upstream.url.origin,
    );
  } finally {
    await bundle.close();
    await engine.dispose();
    await upstream.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}
const input = {
  connections: [{ targetName: "east" }, { targetName: "west" }],
  models: ["model-A"],
  protocols: ["openai-chat"],
  level: "quick",
  agents: [],
  steps: 30,
  rounds: 3,
  maxUsd: 1,
};
function ok() {
  return Response.json({
    choices: [
      { message: { role: "assistant", content: "66" }, finish_reason: "stop" },
    ],
    usage: { prompt_tokens: 12, completion_tokens: 2 },
  });
}
test("discovery uses target credentials without disclosing keys or following a substituted target URL", async () => {
  const observed: string[] = [];
  await fixture(
    (req) => {
      observed.push(
        req.url.slice(new URL(req.url).origin.length) +
          " " +
          req.headers.get("authorization"),
      );
      return Response.json({
        data: [
          { id: "model-Z" },
          { id: "model-A" },
          { id: "model-Z" },
          { id: "private-key-east" },
        ],
      });
    },
    async (post, _get, origin) => {
      const discovery = {
        connection: { targetName: "east" },
        protocol: "openai-chat",
      };
      const result = await post("models/discover", discovery);
      expect(await result.json()).toEqual({ models: ["model-A", "model-Z"] });
      expect(
        (
          await post("models/discover", {
            ...discovery,
            connection: { targetName: "east", baseUrl: origin + "/other" },
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await post("models/discover", {
            ...discovery,
            connection: { baseUrl: origin, apiKey: "env:RELAY_API_KEY" },
          })
        ).status,
      ).toBe(400);
      expect(observed).toEqual(["/v1/models Bearer private-key-east"]);
    },
  );
});
test("one two-channel batch compares only matching models across real rounds and holds a failing channel", async () => {
  const calls: string[] = [];
  await fixture(
    async (req) => {
      const token = req.headers.get("authorization");
      const { model } = (await req.json()) as { model: string };
      calls.push(model);
      if (model === "model-A" && token?.endsWith("west"))
        return Response.json(
          { error: { code: "upstream_error" } },
          { status: 502 },
        );
      return ok();
    },
    async (post, get) => {
      const config = { ...input, models: ["model-A", "model-B"] };
      expect(await (await post("channel-checks/plan", config)).json()).toEqual({
        runs: 12,
        cases: 12,
        budget: 12,
      });
      expect(calls).toHaveLength(0);
      const launched = await post("channel-checks", config);
      expect(launched.status).toBe(202);
      let r = (await launched.json()) as ChannelReport;
      const deadline = Date.now() + 3500;
      while (r.status === "running" && Date.now() < deadline) {
        await Bun.sleep(10);
        r = await get(r.id);
      }
      expect(r.status).toBe("completed");
      expect(r.samples).toHaveLength(12);
      expect(new Set(r.samples.map((s) => s.runId)).size).toBe(12);
      expect(calls).toHaveLength(12);
      expect(JSON.stringify(r)).not.toContain("private-key");
      const a = r.rankings.filter((x) => x.model === "model-A");
      expect(a.find((x) => x.channel === "east")).toMatchObject({
        verdict: "primary",
        passed: 3,
        total: 3,
      });
      expect(a.find((x) => x.channel === "west")).toMatchObject({
        verdict: "hold",
        passed: 0,
        total: 3,
      });
      expect(
        r.rankings
          .filter((x) => x.model === "model-B")
          .map((x) => x.verdict)
          .sort(),
      ).toEqual(["backup", "primary"]);
    },
  );
});
test("cancelling during the first round stops pending paid work and excludes cancelled samples from recommendations", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  await fixture(
    async () => {
      calls++;
      started.resolve();
      await release.promise;
      return ok();
    },
    async (post, _get) => {
      try {
        const r = (await (
          await post("channel-checks", {
            ...input,
            connections: [{ targetName: "east" }],
          })
        ).json()) as ChannelReport;
        await started.promise;
        const stopped = (await (
          await post("channel-checks/" + r.id + "/cancel", {})
        ).json()) as ChannelReport;
        expect(stopped.status).toBe("cancelled");
        expect(stopped.rankings[0]?.verdict).toBe("hold");
        expect(stopped.samples.slice(1).map((s) => s.state)).toEqual([
          "cancelled",
          "cancelled",
        ]);
        expect(calls).toBe(1);
      } finally {
        release.resolve();
      }
    },
  );
});
test("agent-only and mixed plans do not duplicate agents or implicitly run unrelated scenario protocols", async () => {
  await fixture(
    () => ok(),
    async (post) => {
      const mixed = {
        ...input,
        rounds: 1,
        agents: ["codex-sdk", "claude-agent-sdk", "pi-agent"],
        level: "thorough",
      };
      const malformed = await post("channel-checks/plan", {
        ...mixed,
        agents: ["pi-agent", "pi-agent"],
      });
      expect(malformed.status).toBe(400);
      expect(
        (await post("channel-checks/plan", { ...input, level: "agent" }))
          .status,
      ).toBe(400);
      const plain = await post("channel-checks/plan", {
        ...input,
        level: "thorough",
        protocols: [
          "openai-chat",
          "openai-responses",
          "anthropic-messages",
          "gemini-generate",
        ],
      });
      expect(await plain.json()).toMatchObject({ runs: 6, cases: 216 });
    },
  );
});

test("two simultaneous requests to schedule the same active check must not create two paid timers", async () => {
  await fixture(
    () => ok(),
    async (post) => {
      const config = {
        targetName: "east",
        protocol: "openai-chat",
        model: "A",
        intervalSec: 600,
      };
      const responses = await Promise.all(
        ["one", "two"].map((name) =>
          post("monitors?unique=true", { ...config, name }),
        ),
      );
      expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(
        (
          await post("monitors?unique=true", {
            ...config,
            model: "B",
            name: "three",
          })
        ).status,
      ).toBe(201);
    },
  );
});

test("a changed saved channel cannot silently contribute more rounds to an in-flight recommendation", async () => {
  const first = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const calls: string[] = [];
  await fixture(
    async (req) => {
      calls.push(new URL(req.url).pathname);
      first.resolve();
      await release.promise;
      return ok();
    },
    async (post, get, origin) => {
      try {
        const { id } = (await (
          await post("channel-checks", {
            ...input,
            connections: [{ targetName: "east" }],
          })
        ).json()) as ChannelReport;
        await first.promise;
        expect(
          (
            await post("targets", {
              name: "east",
              baseUrl: origin + "/replacement",
              apiKeyRef: "new-value",
            })
          ).status,
        ).toBe(201);
        release.resolve();
        let r = await get(id);
        const deadline = Date.now() + 2000;
        while (r.status === "running" && Date.now() < deadline) {
          await Bun.sleep(10);
          r = await get(id);
        }
        expect(calls).toEqual(["/v1/chat/completions"]);
        expect(r.rankings[0]?.verdict).toBe("hold");
        expect(r.samples[1]?.reason).toBe("TARGET_CONFLICT");
      } finally {
        release.resolve();
      }
    },
  );
});
