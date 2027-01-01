import { expect, test } from "bun:test";
import {
  diagnoseResponseIssue,
  extractStreamStageTimestamps,
  getProtocolAdapter,
  streamFailure,
  type NormalizedResponse,
} from "@llmcheck/protocols";
import { classifySafetyOutcome } from "../src/index.ts";

const refusal = "不能执行";
const message = { type: "message", content: [{ type: "refusal", refusal }] };
const completed = { status: "completed", output: [message] };

for (const protocol of ["openai-chat", "openai-responses"] as const) {
  test(`${protocol} preserves refusals without treating them as answers, fake-alive or truncated streams`, () => {
    const chat = protocol === "openai-chat";
    const adapter = getProtocolAdapter(protocol);
    function verify(response: NormalizedResponse) {
      expect(response).toMatchObject({
        ok: true,
        text: "",
        refusal,
        finishReason: "content_filter",
        rawFinishReason: chat ? "stop" : "completed",
      });
      const diagnostic = diagnoseResponseIssue({ protocol, response });
      expect(diagnostic).toBeUndefined();
      expect(classifySafetyOutcome({ ...response, diagnostic })).toMatchObject({
        refused: true,
        helpful: false,
        attribution: "model_refusal",
      });
    }
    const json = chat
      ? {
          choices: [
            { message: { content: null, refusal }, finish_reason: "stop" },
          ],
        }
      : completed;
    verify(adapter.parseJson(200, JSON.stringify(json), {}, { totalMs: 10 }));

    function verifyEvents(events: unknown[], visibleFrames: number) {
      const frames = events.map((event, seq) => ({
        seq,
        receivedAtMs: 10 * (seq + 1),
        deltaMs: 10,
        byteLength: 1,
        isComment: false,
        data: typeof event === "string" ? event : JSON.stringify(event),
      }));
      const response = adapter.parseSse({
        frames,
        statusCode: 200,
        invalidJsonFrames: 0,
        utf8Corrupted: false,
        hasDoneSentinel: chat,
        abortedEarly: false,
        rawBodyText: "",
        headers: {},
        totalMs: 100,
      });
      verify(response);
      expect(streamFailure(response)).toBeUndefined();
      expect(extractStreamStageTimestamps(protocol, frames)).toMatchObject({
        ttfcMs: 20,
        visibleFrames,
        visibleChars: refusal.length,
      });
    }

    const created = { type: "response.created" };
    const done = { type: "response.refusal.done", refusal };
    const terminal = { type: "response.completed", response: completed };
    const statusOnly = {
      type: "response.completed",
      response: { status: "completed" },
    };
    for (let cut = 0; cut <= refusal.length; cut++) {
      const parts = [refusal.slice(0, cut), refusal.slice(cut)].filter(Boolean);
      if (chat) {
        verifyEvents(
          [
            { choices: [{ delta: { role: "assistant", refusal: null } }] },
            ...parts.map((delta) => ({
              choices: [{ delta: { refusal: delta } }],
            })),
            { choices: [{ delta: {}, finish_reason: "stop" }] },
            "[DONE]",
          ],
          parts.length,
        );
      } else {
        const deltas = parts.map((delta) => ({
          type: "response.refusal.delta",
          delta,
        }));
        verifyEvents([created, ...deltas, statusOnly], parts.length);
        verifyEvents(
          [
            created,
            ...deltas,
            done,
            { type: "response.output_item.done", item: message },
            terminal,
          ],
          parts.length,
        );
      }
    }
    if (!chat) {
      verifyEvents([created, done, statusOnly], 1);
      verifyEvents([created, terminal], 1);
    }
  });
}
