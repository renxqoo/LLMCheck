import { expect, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TargetSummarySchema } from "@llmcheck/spec";
import { HomeView } from "../src/features/home/HomeView.tsx";

test("Quick Check uses only the saved model selection and one shared budget", () => {
  for (const [defaultModel, selected] of [
    [undefined, []],
    [" ，, ", []],
    ["gemini-4-argon", ["gemini-4-argon"]],
    [" a ，b,a ", ["a", "b"]],
    ["a, b, c，b", ["a", "b", "c"]],
  ] as const) {
    const target = TargetSummarySchema.parse({
      id: "tgt_fixture",
      name: "fixture",
      baseUrl: "https://relay.example.com",
      protocols: ["openai-chat"],
      apiKeyPreview: "masked",
      defaultModel,
      createdAt: "2027-01-01T00:00:00.000Z",
      updatedAt: "2027-01-01T00:00:00.000Z",
    });
    const html = renderToStaticMarkup(
      React.createElement(HomeView, {
        targets: [target],
        runs: [],
        onNavigateTab: () => {},
        onOpenRun: () => {},
        onQuickRunStarted: () => {},
        onRefreshTargets: () => {},
      }),
    );
    const [submit] = html.match(/<button[^>]+type="submit"[^>]*>/g) ?? [];
    expect(submit).toBeDefined();
    expect(submit?.includes("disabled")).toBe(selected.length === 0);
    expect(
      [...html.matchAll(/aria-label="Remove ([^"]+)"/g)].map((m) => m[1]),
    ).toEqual([...selected]);
    if (selected.length > 1)
      expect(html).toContain(
        `${selected.length} models share one $0.30 budget`,
      );
  }
});
