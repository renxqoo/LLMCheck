import { expect, test } from "bun:test";
import {
  parseGeminiGenerateSse,
  parseOpenAiChatSse,
  streamFailure,
} from "../src/index.ts";

function stream(payloads: unknown[]) {
  return {
    statusCode: 200,
    frames: payloads.map((value) => ({
      data: JSON.stringify(value),
      isComment: false,
    })),
    utf8Corrupted: false,
    invalidJsonFrames: 0,
    hasDoneSentinel: true,
    abortedEarly: false,
    rawBodyText: "",
    headers: {},
    totalMs: 1,
  };
}

const candidate = { index: 0, content: { parts: [{ text: "1341" }] } };
const end = { index: 0, finishReason: "STOP" };
function gemini(...usage: unknown[]) {
  return parseGeminiGenerateSse(
    stream(
      usage.map((usageMetadata, i) => ({
        candidates: [i === usage.length - 1 ? end : candidate],
        usageMetadata,
      })),
    ),
  );
}
const initial = {
  promptTokenCount: 24,
  candidatesTokenCount: 0,
  thoughtsTokenCount: 34,
  totalTokenCount: 58,
};
const final = {
  promptTokenCount: 24,
  candidatesTokenCount: 4,
  thoughtsTokenCount: 549,
  totalTokenCount: 577,
};
test("Gemini a correct last frame cannot hide a decreasing cumulative total", () => {
  const result = gemini(
    initial,
    { ...initial, candidatesTokenCount: 3, totalTokenCount: 27 },
    final,
  );
  expect(result.usage.totalTokens).toBe(577);
  expect(streamFailure(result)).toContain("decreased");
});
test("Gemini totals include reasoning and tool input once and exclude cached input duplicates", () => {
  for (const thoughtsTokenCount of [0, 2, 30]) {
    const bill = {
      promptTokenCount: 24,
      candidatesTokenCount: 4,
      thoughtsTokenCount,
      totalTokenCount: 28 + thoughtsTokenCount,
    };
    expect(streamFailure(gemini(bill))).toBeUndefined();
    expect(
      streamFailure(
        gemini({ ...bill, totalTokenCount: 28 + thoughtsTokenCount + 1 }),
      ),
    ).toContain("total");
    if (thoughtsTokenCount)
      expect(streamFailure(gemini({ ...bill, totalTokenCount: 28 }))).toContain(
        "total",
      );
  }
  const result = gemini(
    {
      promptTokenCount: 24,
      cachedContentTokenCount: 4,
      thoughtsTokenCount: 2,
      toolUsePromptTokenCount: 3,
    },
    { candidatesTokenCount: 4, totalTokenCount: 33 },
  );
  expect(streamFailure(result)).toBeUndefined();
  expect(result.usage).toMatchObject({
    inputTokens: 24,
    outputTokens: 4,
    reasoningTokens: 2,
    cacheReadInputTokens: 4,
    totalTokens: 33,
  });
});
test("Gemini a usage-only trailer is legal but the same candidate cannot end twice", () => {
  const frames = [{ candidates: [candidate] }, { candidates: [end] }];
  const trailer = { usageMetadata: final };
  expect(
    streamFailure(parseGeminiGenerateSse(stream([...frames, trailer]))),
  ).toBeUndefined();
  expect(
    streamFailure(
      parseGeminiGenerateSse(
        stream([...frames, { candidates: [end] }, trailer]),
      ),
    ),
  ).toContain("closed");
});
test("Chat usage before finish fails even with a correct trailer and DONE", () => {
  const usage = {
    prompt_tokens: 23,
    completion_tokens: 29,
    total_tokens: 52,
    completion_tokens_details: { reasoning_tokens: 12 },
  };
  const text = { choices: [{ index: 0, delta: { content: "1341" } }] };
  const finish = { choices: [{ index: 0, finish_reason: "stop", delta: {} }] };
  const valid = [text, finish, { choices: [], usage }];
  expect(streamFailure(parseOpenAiChatSse(stream(valid)))).toBeUndefined();
  expect(
    streamFailure(parseOpenAiChatSse(stream([text, { ...finish, usage }]))),
  ).toBeUndefined();
  const early = {
    choices: [],
    usage: { prompt_tokens: 20, completion_tokens: 0, total_tokens: 20 },
  };
  expect(
    streamFailure(parseOpenAiChatSse(stream([early, ...valid]))),
  ).toContain("before");
  expect(
    streamFailure(
      parseOpenAiChatSse(
        stream([text, { ...finish, usage: { ...usage, total_tokens: 64 } }]),
      ),
    ),
  ).toContain("total");
});

test("Gemini partial usage cannot report less than the known fields then correct the total", () => {
  expect(
    streamFailure(
      gemini(
        { promptTokenCount: 24, thoughtsTokenCount: 2, totalTokenCount: 24 },
        {
          promptTokenCount: 24,
          candidatesTokenCount: 4,
          thoughtsTokenCount: 2,
          totalTokenCount: 30,
        },
      ),
    ),
  ).toContain("total");
});
test("Gemini a late component must reconcile with the retained total at end of stream", () => {
  const start = {
    promptTokenCount: 24,
    candidatesTokenCount: 4,
    totalTokenCount: 28,
  };
  expect(streamFailure(gemini(start, { thoughtsTokenCount: 2 }))).toContain(
    "total",
  );
  expect(
    streamFailure(
      gemini(start, { thoughtsTokenCount: 2 }, { totalTokenCount: 30 }),
    ),
  ).toBeUndefined();
});
test("Chat cannot start a new choice after usage even if a valid trailer follows", () => {
  const choice = (index: number) => ({
    index,
    finish_reason: "stop",
    delta: { content: "OK" },
  });
  const usage = { prompt_tokens: 24, completion_tokens: 4, total_tokens: 28 };
  const lead = { choices: [choice(0)] };
  const next = { choices: [choice(1)] };
  const trailer = { choices: [], usage };
  expect(
    streamFailure(parseOpenAiChatSse(stream([lead, next, trailer]))),
  ).toBeUndefined();
  expect(
    streamFailure(
      parseOpenAiChatSse(stream([{ ...lead, usage }, next, trailer])),
    ),
  ).toContain("before");
});
