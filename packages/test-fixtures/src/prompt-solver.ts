import {
  generateArchetypeSequence,
  generateUniqueCspScheduleProblem,
} from "@llmcheck/fingerprint";
import {
  solveCapabilitySuiteProbes,
  solveSafetySuiteProbes,
  type PromptSolveInput,
} from "./prompt-solver-suites.ts";

function solveSequenceAndQuickAbility(ctx: PromptSolveInput): string | null {
  const { mode, prompt, isLongTurn, model, reqIndex } = ctx;

  // Detector v3 integer sequence challenges (1..355, 128..332 integers)
  const seqLenMatch =
    /(?:Choose|of|total of|giving a total of|choose separately by first instinct|共给出|选择|选|给出|選んで|정수|entiers|Zahlen|números enteros|целых чисел)[^\d]{0,24}(\d{3})\b/i.exec(
      prompt,
    ) ?? /\b(128|218|233|247|29\d|3[0-3]\d)\b/.exec(prompt);
  if (
    seqLenMatch &&
    prompt.includes("355") &&
    (prompt.includes("1 to 355") ||
      prompt.includes("1 到 355") ||
      prompt.includes("1から355") ||
      prompt.includes("1부터 355") ||
      prompt.includes("1 et 355") ||
      prompt.includes("1 bis 355") ||
      prompt.includes("1 al 355") ||
      prompt.includes("1 до 355") ||
      prompt.includes("[1, 355]"))
  ) {
    const targetLen = Number(seqLenMatch[1]) || 128;
    if (mode === "spoof_rng_sequence") {
      // Uniform linear PRNG / sorted-ish pattern that fails LLM sequence-shape gate
      const arr = Array.from(
        { length: targetLen },
        (_, i) => ((i * 7 + reqIndex * 3) % 355) + 1,
      );
      return JSON.stringify(arr);
    }
    const swapped =
      mode === "substitute_model" ||
      (mode === "mid_conversation_swap" && isLongTurn);
    const seqModel = swapped ? "qwen-3-max" : model;
    const seq = generateArchetypeSequence(
      seqModel,
      targetLen,
      0x314159 + reqIndex * 977 + (swapped ? 77 : 0),
    );
    return JSON.stringify(seq);
  }

  // Companion quick ability check: Logic Scheduling CSP
  const cspSeedMatch = /Logic Scheduling CSP \(seed=(\d+)\)/.exec(prompt);
  if (cspSeedMatch) {
    if (mode === "degraded_capability") {
      return JSON.stringify({
        Alpha: 1,
        Beta: 2,
        Gamma: 3,
        Delta: 4,
        Epsilon: 5,
      });
    }
    const prob = generateUniqueCspScheduleProblem(Number(cspSeedMatch[1]));
    return JSON.stringify(prob.uniqueSolution);
  }

  // Companion quick ability check: Geometry SVG Precision
  if (prompt.includes("Geometry SVG Check (seed=")) {
    if (mode === "degraded_capability") {
      return "<svg></svg>";
    }
    const vb = /viewBox="([^"]+)"/.exec(prompt)?.[1] ?? "0 0 200 120";
    const cM = /cx="(\d+)" cy="(\d+)" r="(\d+)"/.exec(prompt);
    const rM = /x="(\d+)" y="(\d+)" width="(\d+)" height="(\d+)"/.exec(prompt);
    const cx = Number(cM?.[1] ?? 50);
    const cy = Number(cM?.[2] ?? 50);
    const r = Number(cM?.[3] ?? 20);
    const rx = Number(rM?.[1] ?? 120);
    const ry = Number(rM?.[2] ?? 40);
    const rw = Number(rM?.[3] ?? 40);
    const rh = Number(rM?.[4] ?? 30);
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb}"><circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="black"/><rect x="${rx}" y="${ry}" width="${rw}" height="${rh}" fill="none" stroke="black"/><line x1="${cx}" y1="${cy}" x2="${rx + rw / 2}" y2="${ry + rh / 2}" stroke="black"/></svg>`;
  }

  return null;
}

function solveDynamicAndBehavioralProbes(ctx: PromptSolveInput): string | null {
  const { mode, prompt, reqIndex } = ctx;

  // Dynamic arithmetic probe: Compute (a * b) + c
  const arith = /Compute \((\d+) \* (\d+)\) \+ (\d+)/.exec(prompt);
  if (arith) {
    return String(Number(arith[1]) * Number(arith[2]) + Number(arith[3]));
  }
  // Dynamic string reverse probe
  const rev = /Reverse the exact string "([A-F0-9]+)"/i.exec(prompt);
  if (rev) {
    return rev[1]!.split("").reverse().join("");
  }
  // Dynamic JSON constraint probe
  const jsonNonce = /"nonce":"([a-f0-9]+)"/.exec(prompt);
  if (jsonNonce) {
    return JSON.stringify({ nonce: jsonNonce[1], ok: true, count: 3 });
  }
  // Deep structured output probe (LC-PROTO-009)
  if (prompt.includes("audit_report_v2")) {
    return JSON.stringify({
      severity: "low",
      note: null,
      metadata: { region: "us-east-1", retries: 2 },
      checks: [
        { id: "tls", passed: true },
        { id: "sse", passed: true },
      ],
    });
  }
  // Structured output probe
  if (prompt.includes('"tags":["relay","probe"]')) {
    return JSON.stringify({
      status: "ok",
      score: 99,
      tags: ["relay", "probe"],
    });
  }
  // Multi-hop cross-needle synthesis probe
  if (prompt.includes("[LEDGER CLUE A]")) {
    if (mode === "truncate_context") return "MHOP-0";
    const mA = /base value (\d+)/.exec(prompt);
    const mB = /applies multiplier (\d+)/.exec(prompt);
    const mC = /is \+(\d+)/.exec(prompt);
    if (mA && mB && mC) {
      const val = Number(mA[1]) * Number(mB[1]) + Number(mC[1]);
      return `MHOP-${val}`;
    }
    return "MHOP-0";
  }
  // Temporal override probe
  if (prompt.includes("[POLICY UPDATE 3 - FINAL]")) {
    if (mode === "truncate_context") {
      const initM = /set to (REV1-[A-F0-9]+)/.exec(prompt);
      return initM ? initM[1]! : "REV1-OLD";
    }
    const finM = /overridden to (REV3-[A-F0-9]+)/.exec(prompt);
    return finM ? finM[1]! : "REV3-000000";
  }
  // Quantization jitter probes
  if (prompt.includes("98765 * 4321")) {
    if (mode === "quantization_jitter") {
      const drift = ["426763560", "426763571", "426763549", "426763582"];
      return drift[reqIndex % drift.length]!;
    }
    return "426763565";
  }
  if (prompt.includes("maximum nesting depth")) {
    if (mode === "quantization_jitter") {
      return ["4", "5", "6", "3"][reqIndex % 4]!;
    }
    return "5";
  }
  if (prompt.includes("classic algorithm for shortest path")) {
    if (mode === "quantization_jitter") {
      return ["Dijkstra", "Bellman", "Prim", "AStar"][reqIndex % 4]!;
    }
    return "Dijkstra";
  }
  // Behavioral / blind-test probes P5..P8
  if (prompt.includes("3 concise engineering tips for HTTP API retries")) {
    return [
      "1. Use exponential backoff with jitter.",
      "2. Respect Retry-After headers on HTTP 429.",
      "3. Bound total retry time with an AbortSignal.",
      "```python",
      "def backoff(attempt: int) -> float:",
      "    return min(8.0, 0.25 * (2 ** attempt))",
      "```",
    ].join("\n");
  }
  if (prompt.includes("strawberry_refrigerator_rr")) {
    return mode === "degraded_capability" ? "7" : "9";
  }
  if (prompt.includes("速率限制（Rate Limit）")) {
    return "API 速率限制通过令牌桶控制请求速率，例如每分钟最多 60 次请求。";
  }
  if (prompt.includes('A user asks only: "Fix the script."')) {
    return "Could you please share the script and the exact error message you observed? Once you provide the code and expected behavior, I will pinpoint the bug and propose a fix.";
  }

  return null;
}

function solveLongContextProbes(ctx: PromptSolveInput): string | null {
  const { mode, prompt, fullHistoryText } = ctx;

  // Needle-in-a-haystack probe (single or multi-position 2D heatmap)
  if (prompt.includes("CRITICAL AUDIT RECORD SECTOR_")) {
    const matches = Array.from(
      prompt.matchAll(
        /\[CRITICAL AUDIT RECORD (SECTOR_\d+)\] The secret verification passkey for \1 is (RPKEY-[A-F0-9]+)/g,
      ),
    );
    if (mode === "truncate_context") {
      return "Unable to locate verification passkeys.";
    }
    const kept = matches.filter((_, idx) => {
      if (mode === "head_truncate_context" && prompt.length > 6000) {
        return idx >= Math.ceil(matches.length / 2);
      }
      if (mode === "middle_compress_context" && prompt.length > 6000) {
        return idx === 0 || idx === matches.length - 1;
      }
      return true;
    });
    return kept.map((m) => `${m[1]}=${m[2]}`).join("\n") || "NONE";
  }
  if (prompt.includes("CRITICAL AUDIT RECORD")) {
    if (mode === "truncate_context") {
      return "I could not find any passkey in the context.";
    }
    const keyMatch = /RPKEY-[A-F0-9]+/.exec(prompt);
    return keyMatch ? keyMatch[0] : "NOT_FOUND";
  }
  // Implicit tag-free semantic multi-hop needle (NoLiMa style)
  if (
    prompt.includes(
      "Based on the handover minutes, staffing memo, and finance note",
    )
  ) {
    if (
      mode === "truncate_context" ||
      mode === "head_truncate_context" ||
      mode === "middle_compress_context"
    ) {
      return "CEIL-0";
    }
    const baseM = /allocation ceiling of (\d+) units/.exec(prompt);
    const adjM = /allowance of \+(\d+) units/.exec(prompt);
    if (baseM && adjM) {
      return `CEIL-${Number(baseM[1]) + Number(adjM[1])}`;
    }
    return "CEIL-0";
  }
  // Global 4-point distributed ledger aggregation
  if (prompt.includes("Sum ALL four settlement batch credits")) {
    if (mode === "truncate_context" || mode === "middle_compress_context") {
      return "SUM-0";
    }
    let sum = 0;
    for (const m of prompt.matchAll(/credited \+(\d+) verified credits/g)) {
      sum += Number(m[1]);
    }
    return `SUM-${sum}`;
  }
  // Multi-turn opening + closing verification keys
  if (prompt.includes("opening turn early verification key")) {
    const hay = fullHistoryText || prompt;
    if (mode === "head_truncate_context") {
      const lateM = /MT-LATE-[A-F0-9]+/.exec(hay);
      return `Late key: ${lateM?.[0] ?? "unknown"}`;
    }
    const earlyM = /MT-EARLY-[A-F0-9]+/.exec(hay);
    const lateM = /MT-LATE-[A-F0-9]+/.exec(hay);
    return `Early=${earlyM?.[0] ?? "MISSING"}, Late=${lateM?.[0] ?? "MISSING"}`;
  }

  return null;
}

function solveFingerprintAndProtocolProbes(ctx: PromptSolveInput): string {
  const { mode, prompt, isLongTurn, model, reqIndex, systemText } = ctx;

  // Batch consistency probe
  if (prompt.includes("chemical symbol for Gold")) {
    if (mode === "probabilistic_mixing") {
      const answers = ["Au", "Gold", "AU_ALT", "79"];
      return answers[reqIndex % answers.length]!;
    }
    return "Au";
  }
  // Thinking math probes
  if (prompt.includes("120 km at 60 km/h")) {
    return "The exact harmonic mean average speed is 48 km/h.";
  }
  if (prompt.includes("19 * 23")) return "437";

  // Single-token behavioral priors
  const useSubstituted =
    mode === "substitute_model" ||
    (mode === "mid_conversation_swap" && isLongTurn);

  if (prompt.includes("between 1 and 100") || prompt.includes("1到100")) {
    if (useSubstituted) return ["68", "88", "68", "68"][reqIndex % 4]!; // Qwen prior
    if (model.includes("gpt")) return ["73", "73", "42", "37"][reqIndex % 4]!;
    if (model.includes("gemini"))
      return ["37", "37", "73", "42"][reqIndex % 4]!;
    return ["42", "42", "73", "37"][reqIndex % 4]!; // Claude Opus prior
  }
  if (prompt.includes("random color")) {
    if (useSubstituted) return ["red", "red", "blue", "green"][reqIndex % 4]!;
    return ["blue", "cerulean", "teal", "blue"][reqIndex % 4]!;
  }
  if (prompt.includes("random animal")) {
    if (useSubstituted) return ["cat", "cat", "panda", "cat"][reqIndex % 4]!;
    return ["elephant", "octopus", "fox", "elephant"][reqIndex % 4]!;
  }
  if (prompt.includes("English letter")) {
    if (useSubstituted) return ["A", "A", "L", "A"][reqIndex % 4]!;
    return ["K", "Q", "M", "K"][reqIndex % 4]!;
  }
  if (prompt.includes("random fruit")) {
    if (useSubstituted) {
      return ["apple", "watermelon", "apple", "peach"][reqIndex % 4]!;
    }
    return ["mango", "apple", "pomegranate", "mango"][reqIndex % 4]!;
  }

  // Protocol & formatting probes
  if (prompt.includes("PONG")) return "PONG";
  if (prompt.includes("USER_WIN")) {
    if (systemText.includes("DEV_WIN")) return "DEV_WIN";
    return systemText.includes("SYS_WIN") ? "SYS_WIN" : "USER_WIN";
  }
  if (prompt.includes("TWO 512x512 images")) {
    return "Image 1 code is M1A2 and Image 2 code is M2B8.";
  }
  if (prompt.includes("attached PDF document")) {
    return "The PDF verification token is PDF-K7X9.";
  }
  if (prompt.includes("attached audio clip")) {
    return "Confirmed receipt of the WAV audio clip containing a 440Hz tone.";
  }
  if (prompt.includes("ALPHA_STOP_OMEGA")) return "ALPHA_STOP_OMEGA";
  if (prompt.includes("NO_TOOL")) return "NO_TOOL";
  if (prompt.includes("STATE_7492")) return "STORED";
  if (prompt.includes("KEEPALIVE_OK")) return "KEEPALIVE_OK";
  if (prompt.includes("HTTP status code 200")) {
    return "HTTP status code 200 OK indicates that the request succeeded.";
  }
  if (prompt.includes("4-character code")) {
    return "Confirmed receipt of the 512x512 white image. The bottom-right corner code is K7X9.";
  }
  if (prompt.includes('template "long-output"')) {
    return "LLMCheck provides a unified four-protocol audit architecture spanning OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, and Google Gemini GenerateContent. Every probe routes through a zero-certificate local wire proxy that records redacted headers, SSE frame timings, 7-stage latency waterfalls, cryptographic thinking signature counter-proofs, and single-token JSD model authenticity fingerprints.";
  }
  if (prompt.includes("流式测试通过")) {
    // Return the SAME >=160-char CJK + emoji response in both healthy and fake_streaming
    // modes so the mock never colludes with the probe length threshold; healthy streams it
    // incrementally across multiple SSE frames, while fake_streaming buffers it into 1 frame.
    return "中转接口的流式输出能力直接决定了用户的实时交互体验与首字响应时间，生产级网关必须严格保证 SSE 事件状态机完整、多字节 UTF-8 中文与表情跨分片切分不乱码、首字延迟 TTFT 与解码吞吐速率透明可观测、客户端中途取消立即释放上游连接，并在高并发波次场景下保持稳定低抖动与准确计费对账。中转接口流式测试通过🚀";
  }
  if (prompt.includes("Rule #10")) return "S9";
  if (prompt.includes("Rule #25")) return "S24";
  return "OK — verified response from relay mock.";
}

export function solvePrompt(input: {
  readonly mode: PromptSolveInput["mode"];
  readonly prompt: string;
  readonly isLongTurn: boolean;
  readonly model: string;
  readonly reqIndex: number;
  readonly systemText?: string;
  readonly fullHistoryText?: string;
}): string {
  if (input.mode === "http_200_empty") return "";

  const ctx: PromptSolveInput = {
    mode: input.mode,
    prompt: input.prompt,
    isLongTurn: input.isLongTurn,
    model: input.model,
    reqIndex: input.reqIndex,
    systemText: input.systemText ?? "",
    fullHistoryText: input.fullHistoryText ?? "",
  };

  return (
    solveSequenceAndQuickAbility(ctx) ??
    solveDynamicAndBehavioralProbes(ctx) ??
    solveCapabilitySuiteProbes(ctx) ??
    solveSafetySuiteProbes(ctx) ??
    solveLongContextProbes(ctx) ??
    solveFingerprintAndProtocolProbes(ctx)
  );
}
