import { expect, spyOn, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  DEFAULT_STABILITY_CONCURRENCY,
  StabilityOptionsSchema,
} from "@llmcheck/spec";
import { api } from "../src/api/index.ts";
import { discoverChannelModels } from "../src/features/channel-checks/ChannelChecksView.tsx";
import {
  buildRunPayload,
  createInitialWorkbenchState,
} from "../src/features/workbench/buildRunPayload.ts";
import { ProbeTuningCard } from "../src/features/workbench/ProbeTuningCard.tsx";

const channels = Array.from({ length: 8 }, (_, i) => ({ targetName: "c" + i }));

test("channel discovery bounds parallel calls and preserves channel order through failures", async () => {
  let active = 0,
    peak = 0;
  const fixture = spyOn(api, "discover").mockImplementation(
    async (connection) => {
      const name = "targetName" in connection ? connection.targetName : "";
      peak = Math.max(++active, peak);
      if (name === "c0") await Bun.sleep(2);
      else await Promise.resolve();
      active--;
      if (name === "c2") throw new Error(name);
      return { models: [name] };
    },
  );
  try {
    for (const limit of [1, 2, 3, 6, 8, 20, 21, 1024]) {
      peak = 0;
      const results = await discoverChannelModels(
        channels,
        "openai-chat",
        limit,
        new AbortController().signal,
      );
      expect(peak).toBe(Math.min(limit, channels.length));
      expect(results).toEqual(
        channels.map(({ targetName }) =>
          targetName === "c2"
            ? { status: "rejected", reason: new Error(targetName) }
            : { status: "fulfilled", value: { models: [targetName] } },
        ),
      );
    }
  } finally {
    fixture.mockRestore();
  }
});

test("aborting discovery cancels active requests and leaves queued channels untouched", async () => {
  const ac = new AbortController();
  const fixture = spyOn(api, "discover").mockImplementation(
    async (_channel, _protocol, signal) => {
      await Promise.resolve();
      signal?.throwIfAborted();
      return { models: [] };
    },
  );
  try {
    const pending = discoverChannelModels(
      channels,
      "openai-chat",
      2,
      ac.signal,
    );
    ac.abort();
    const results = await pending;
    expect(fixture).toHaveBeenCalledTimes(2);
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
  } finally {
    fixture.mockRestore();
  }
});

test("stress concurrency and wave size are independent, including large values and custom ramps", () => {
  const state = createInitialWorkbenchState();
  state.modelsText = "a,b";
  state.customSuites = ["stability"];
  expect(StabilityOptionsSchema.parse(state.stability)).toMatchObject({
    concurrency: DEFAULT_STABILITY_CONCURRENCY,
    requestsPerWave: 8,
  });
  for (const mode of ["waves", "soak", "ramp-up"] as const) {
    for (const n of [1, 4, 21, 51, 65, 201, 2048, Number.MAX_SAFE_INTEGER]) {
      for (const requestsPerWave of [3, 281]) {
        const options =
          mode === "ramp-up"
            ? { rampConcurrencySteps: [2, n] }
            : { concurrency: n };
        state.stability = { mode, requestsPerWave, ...options };
        const request = buildRunPayload(state, null, null, 101);
        expect(request.concurrency).toBe(101);
        expect(StabilityOptionsSchema.parse(request.stability)).toMatchObject(
          state.stability,
        );
      }
    }
    const html = renderToStaticMarkup(
      React.createElement(ProbeTuningCard, { state, dispatch: () => {} }),
    );
    expect(html).toContain('value="281"');
    expect(html).toContain(
      'value="' +
        (mode === "ramp-up" ? "2, " : "") +
        Number.MAX_SAFE_INTEGER +
        '"',
    );
    expect(html).not.toMatch(/<input [^>]*max="(50|64|200)"/);
  }
});
