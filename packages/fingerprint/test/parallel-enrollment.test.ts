import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  enrollModelIntoDetectorBank,
  generateArchetypeSequence,
  getDetectorBankStatus,
} from "../src/index.ts";

test("overlapping enrollments preserve every sample even when different model IDs share a file", async () => {
  // Two IDs map to the same JSONL path. A third request appends to the first ID.
  const ids = ["gateway/m1", "gateway_m1", "gateway/m1"];
  for (const order of [
    [0, 1, 2],
    [1, 2, 0],
    [2, 0, 1],
  ]) {
    const dataDir = mkdtempSync(join(tmpdir(), "bank-append-"));
    try {
      const gates = ids.map(() => Promise.withResolvers<void>());
      const started = ids.map(() => Promise.withResolvers<void>());
      const requests = ids.map((modelId, i) => {
        let count = 0;
        return enrollModelIntoDetectorBank({
          modelId,
          dataDir,
          protocol: "openai-chat",
          family: "custom",
          samples: 3,
          send: async (req) => {
            if (++count === 3) {
              started[i]!.resolve();
              await gates[i]!.promise;
            }
            return {
              protocol: req.protocol,
              ok: true,
              statusCode: 200,
              text: JSON.stringify(
                generateArchetypeSequence(
                  "deepseek-r1",
                  128,
                  0x10101 + 17 * (3 * i + count),
                ),
              ),
              toolCalls: [],
              usage: { inputTokens: 1, outputTokens: 1 },
              rawBodyText: "",
              headers: {},
              totalMs: 5,
              aborted: false,
            };
          },
        });
      });
      await Promise.all(started.map((s) => s.promise));
      for (const i of order) {
        gates[i]!.resolve();
        expect((await requests[i]!).enrolledSamples).toBe(3);
      }
      const status = getDetectorBankStatus(dataDir);
      expect(status.customEnrolledModels.sort()).toEqual([
        "gateway/m1",
        "gateway_m1",
      ]);
      expect(
        Object.fromEntries(
          status.models.map((m) => [m.modelId, m.responseCount]),
        ),
      ).toEqual({ "gateway/m1": 6, gateway_m1: 3 });
    } finally {
      rmSync(dataDir, { force: true, recursive: true });
    }
  }
});
