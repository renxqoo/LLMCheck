import type { FaultMode } from "./modes.ts";

export interface MockTopLogprobsResult {
  readonly token: string;
  readonly logprob: number;
  readonly top_logprobs: Array<{ token: string; logprob: number }>;
}

function toEntries(
  pairs: ReadonlyArray<readonly [string, number]>,
): MockTopLogprobsResult {
  const top = pairs.map(([tok, p]) => ({
    token: tok,
    logprob: Math.round(Math.log(Math.max(1e-6, p)) * 10_000) / 10_000,
  }));
  return {
    token: top[0]!.token,
    logprob: top[0]!.logprob,
    top_logprobs: top,
  };
}

export function buildMockTopLogprobs(
  mode: FaultMode,
  prompt: string,
  model: string,
  fallbackText: string,
): MockTopLogprobsResult {
  const useShifted = mode === "substitute_model" || mode === "logprob_shift";

  if (prompt.includes("between 1 and 100")) {
    if (useShifted) {
      return toEntries([
        ["68", 0.4],
        ["88", 0.26],
        ["42", 0.2],
        ["17", 0.14],
      ]);
    }
    if (model.includes("gpt-5-mini")) {
      return toEntries([
        ["47", 0.48],
        ["73", 0.24],
        ["27", 0.16],
        ["58", 0.12],
      ]);
    }
    if (model.includes("gpt")) {
      return toEntries([
        ["73", 0.46],
        ["42", 0.22],
        ["37", 0.18],
        ["64", 0.14],
      ]);
    }
    if (model.includes("gemini")) {
      return toEntries([
        ["37", 0.44],
        ["73", 0.24],
        ["42", 0.2],
        ["68", 0.12],
      ]);
    }
    return toEntries([
      ["42", 0.42],
      ["73", 0.24],
      ["37", 0.16],
      ["67", 0.1],
      ["27", 0.08],
    ]);
  }
  if (prompt.includes("random color")) {
    if (useShifted) {
      return toEntries([
        ["red", 0.38],
        ["blue", 0.3],
        ["green", 0.2],
        ["gold", 0.12],
      ]);
    }
    if (model.includes("gpt")) {
      return toEntries([
        ["blue", 0.48],
        ["green", 0.22],
        ["purple", 0.18],
        ["crimson", 0.12],
      ]);
    }
    return toEntries([
      ["blue", 0.36],
      ["cerulean", 0.28],
      ["teal", 0.18],
      ["purple", 0.1],
      ["emerald", 0.08],
    ]);
  }
  if (prompt.includes("random animal")) {
    if (useShifted) {
      return toEntries([
        ["cat", 0.4],
        ["panda", 0.3],
        ["dog", 0.18],
        ["dragon", 0.12],
      ]);
    }
    if (model.includes("gpt")) {
      return toEntries([
        ["elephant", 0.4],
        ["dolphin", 0.28],
        ["fox", 0.18],
        ["tiger", 0.14],
      ]);
    }
    return toEntries([
      ["elephant", 0.32],
      ["octopus", 0.28],
      ["fox", 0.22],
      ["dolphin", 0.18],
    ]);
  }
  if (prompt.includes("English letter")) {
    if (useShifted) {
      return toEntries([
        ["A", 0.36],
        ["L", 0.28],
        ["Q", 0.2],
        ["C", 0.16],
      ]);
    }
    if (model.includes("gpt")) {
      return toEntries([
        ["Q", 0.38],
        ["R", 0.26],
        ["K", 0.2],
        ["M", 0.16],
      ]);
    }
    return toEntries([
      ["K", 0.34],
      ["Q", 0.26],
      ["M", 0.22],
      ["R", 0.18],
    ]);
  }
  return toEntries([[fallbackText.slice(0, 6) || "OK", 0.95]]);
}
