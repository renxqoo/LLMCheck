import { expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { RunDetailSchema } from "@llmcheck/spec";
import {
  emptyScorecard,
  formatReportHtml,
  formatReportMarkdown,
} from "../src/index.ts";

// Execute the self-contained report so assertions inspect the rendered values,
// including the locale switch, instead of the embedded JSON or script source.
function renderViewer(html: string) {
  const elements = new Map<string, { innerHTML: string; style: object }>();
  const document = {
    documentElement: {},
    getElementById(id: string) {
      if (!elements.has(id)) elements.set(id, { innerHTML: "", style: {} });
      return elements.get(id)!;
    },
  };
  const window = {} as { __setLocale: (locale: string) => void };
  runInNewContext(html.match(/<script>([\s\S]+)<\/script>/)![1]!, {
    document,
    window,
  });
  return (locale: string) => {
    window.__setLocale(locale);
    return document.getElementById("sec-exec").innerHTML;
  };
}

test("exported reports label average throughput by its observed interval and preserve absent cache rates", () => {
  const base = RunDetailSchema.parse({
    id: "run-metrics",
    targetName: "relay",
    preset: "smoke",
    models: ["m"],
    protocols: ["openai-chat"],
    suites: ["protocol"],
    config: { models: ["m"] },
    status: "completed",
    budgetLimitUsd: 1,
    estimatedCostUsd: 0,
    totalInputTokens: 0,
    totalOutputTokens: 1,
    caseTotal: 0,
    casePassed: 0,
    caseFailed: 0,
    caseWarned: 0,
    scorecard: emptyScorecard(),
    startedAt: "2026-12-01T00:00:00Z",
    createdAt: "2026-12-01T00:00:00Z",
    cases: [],
  });
  for (const avgDecodeTps of [undefined, 41]) {
    for (const avgE2eTps of [undefined, 17]) {
      for (const cacheHitRatePct of [undefined, 0, 25]) {
        const detail = {
          ...base,
          economics: {
            totalEstimatedCostUsd: 0,
            targetCostUsd: 0,
            validOutputTokens: 1,
            avgDecodeTps,
            avgE2eTps,
            cacheHitRatePct,
          },
        };
        const render = renderViewer(formatReportHtml(detail));
        for (const locale of ["en", "zh"] as const) {
          const md = formatReportMarkdown(detail, locale);
          const html = render(locale);
          const zh = locale === "zh";
          const decode = zh ? "平均解码速度" : "Avg Decode TPS";
          const e2e = zh ? "平均端到端吞吐" : "Avg E2E TPS";
          expect(md).toContain(
            decode + "=" + (avgDecodeTps ? "41 tok/s" : "—"),
          );
          expect(md).toContain(e2e + "=" + (avgE2eTps ? "17 tok/s" : "—"));
          if (avgDecodeTps) expect(html).toContain(decode + " 41 tok/s");
          else if (avgE2eTps) expect(html).toContain(e2e + " 17 tok/s");
          else expect(html).not.toContain("tok/s");
          const rate =
            cacheHitRatePct === undefined
              ? "—"
              : cacheHitRatePct.toFixed(1) + "%";
          expect(md).toContain(
            (zh ? "有效命中率 " : "Effective Hit Rate=") + rate,
          );
          expect(html).toContain(
            (zh ? "KV 缓存命中率" : "KV Cache Hit") +
              '</div><div class="kpi-v">' +
              rate +
              "</div>",
          );
          if (cacheHitRatePct === undefined) {
            expect(html).toContain(zh ? "暂无缓存数据" : "No cache data");
            expect(html).not.toContain("0%");
          } else if (cacheHitRatePct > 0) {
            expect(html).not.toContain(
              zh ? "未检测到缓存命中" : "No cache hits",
            );
          }
        }
      }
    }
  }
});
