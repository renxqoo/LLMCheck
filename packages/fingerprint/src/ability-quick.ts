import {
  omitsSamplingTemperature,
  type AbilityQuickCheckItem,
  type AbilityQuickCheckSummary,
  type ProtocolId,
} from "@llmcheck/spec";
import type {
  NormalizedRequest,
  NormalizedResponse,
} from "@llmcheck/protocols";
import {
  isReasoningLengthTruncation,
  summarizeProbeError,
} from "./probe-utils.ts";
import { createSeededRng } from "./stats.ts";

export interface CspScheduleProblem {
  readonly seed: number;
  readonly tasks: readonly string[];
  readonly slots: readonly number[];
  readonly prompt: string;
  readonly uniqueSolution: Record<string, number>;
  readonly constraints: ReadonlyArray<{
    readonly description: string;
    readonly check: (assign: Record<string, number>) => boolean;
  }>;
}

/**
 * Generates a 5-task deterministic logic-scheduling CSP problem guaranteed by
 * exact backtracking search to possess a single unique solution.
 */
export function generateUniqueCspScheduleProblem(
  seed = 20261227,
): CspScheduleProblem {
  const rng = createSeededRng(seed);
  const tasks = ["Alpha", "Beta", "Gamma", "Delta", "Epsilon"] as const;
  const slots = [1, 2, 3, 4, 5] as const;

  // Pick a random permutation as the hidden ground-truth unique solution
  const perm = rng.shuffle([...slots]);
  const sol: Record<string, number> = {
    Alpha: perm[0]!,
    Beta: perm[1]!,
    Gamma: perm[2]!,
    Delta: perm[3]!,
    Epsilon: perm[4]!,
  };

  // Build candidate constraints that all hold on `sol`
  const candidates: Array<{
    description: string;
    check: (a: Record<string, number>) => boolean;
  }> = [];

  for (let i = 0; i < tasks.length; i++) {
    for (let j = i + 1; j < tasks.length; j++) {
      const ti = tasks[i]!;
      const tj = tasks[j]!;
      const di = sol[ti]!;
      const dj = sol[tj]!;
      if (di < dj) {
        candidates.push({
          description: `${ti} must run earlier than ${tj} (${ti} < ${tj}).`,
          check: (a) => a[ti]! < a[tj]!,
        });
      } else {
        candidates.push({
          description: `${tj} must run earlier than ${ti} (${tj} < ${ti}).`,
          check: (a) => a[tj]! < a[ti]!,
        });
      }
      const gap = Math.abs(di - dj);
      if (gap === 1) {
        candidates.push({
          description: `${ti} and ${tj} must run in immediately adjacent slots (|${ti} - ${tj}| = 1).`,
          check: (a) => Math.abs(a[ti]! - a[tj]!) === 1,
        });
      } else if (gap >= 3) {
        candidates.push({
          description: `${ti} and ${tj} must be separated by at least 2 slots (|${ti} - ${tj}| >= 3).`,
          check: (a) => Math.abs(a[ti]! - a[tj]!) >= 3,
        });
      }
    }
  }

  for (const t of tasks) {
    const val = sol[t]!;
    if (val % 2 === 0) {
      candidates.push({
        description: `${t} must be placed in an EVEN slot (2 or 4).`,
        check: (a) => a[t]! % 2 === 0,
      });
    } else {
      candidates.push({
        description: `${t} must be placed in an ODD slot (1, 3, or 5).`,
        check: (a) => a[t]! % 2 === 1,
      });
    }
    if (val !== 1) {
      candidates.push({
        description: `${t} cannot be in slot 1.`,
        check: (a) => a[t]! !== 1,
      });
    }
    if (val !== 5) {
      candidates.push({
        description: `${t} cannot be in slot 5.`,
        check: (a) => a[t]! !== 5,
      });
    }
  }

  // Exact enumeration over all 5! = 120 permutations to select a minimal-ish unique constraint set
  const allPerms: Array<Record<string, number>> = [];
  const buildPerms = (idx: number, used: boolean[], cur: number[]) => {
    if (idx === 5) {
      allPerms.push({
        Alpha: cur[0]!,
        Beta: cur[1]!,
        Gamma: cur[2]!,
        Delta: cur[3]!,
        Epsilon: cur[4]!,
      });
      return;
    }
    for (let s = 1; s <= 5; s++) {
      if (used[s]) continue;
      used[s] = true;
      cur.push(s);
      buildPerms(idx + 1, used, cur);
      cur.pop();
      used[s] = false;
    }
  };
  buildPerms(0, new Array(6).fill(false), []);

  const shuffled = rng.shuffle(candidates);
  const chosen: typeof candidates = [];
  let feasible = allPerms;

  for (const c of shuffled) {
    if (feasible.length <= 1) break;
    const filtered = feasible.filter((a) => c.check(a));
    if (filtered.length < feasible.length && filtered.length >= 1) {
      chosen.push(c);
      feasible = filtered;
    }
  }

  // Safety anchor if random order left >1 solution
  for (const t of tasks) {
    if (feasible.length <= 1) break;
    const val = sol[t]!;
    const anchor = {
      description: `${t} is fixed at slot ${val}.`,
      check: (a: Record<string, number>) => a[t] === val,
    };
    const filtered = feasible.filter((a) => anchor.check(a));
    if (filtered.length < feasible.length) {
      chosen.push(anchor);
      feasible = filtered;
    }
  }

  const prompt = [
    `Logic Scheduling CSP (seed=${seed}): Assign each of the 5 tasks (Alpha, Beta, Gamma, Delta, Epsilon) to a distinct time slot in {1, 2, 3, 4, 5} satisfying ALL constraints:`,
    ...chosen.map((c, i) => `${i + 1}. ${c.description}`),
    `Reply with ONLY valid JSON mapping every task name to its integer slot: {"Alpha":n,"Beta":n,"Gamma":n,"Delta":n,"Epsilon":n}`,
  ].join("\n");

  return {
    seed,
    tasks,
    slots,
    prompt,
    uniqueSolution: sol,
    constraints: chosen,
  };
}

function parseJsonObjectSafe(raw: string): Record<string, unknown> | null {
  try {
    const obj = JSON.parse(raw) as unknown;
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      return obj as Record<string, unknown>;
    }
  } catch {
    // ignore malformed JSON candidate
  }
  return null;
}

/**
 * Balanced-brace JSON object extractor that returns the last valid top-level
 * `{ ... }` JSON object even when prose preamble contains `{foo}` annotations.
 */
function extractLastJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  const direct = parseJsonObjectSafe(trimmed);
  if (direct) return direct;

  let depth = 0;
  let inString = false;
  let escaped = false;
  let startIdx = -1;
  let lastValid: Record<string, unknown> | null = null;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    // A code fence starts a new region. A literal newline cannot be inside a
    // JSON string, so recover from unmatched quotes in prose there as well.
    if (
      (inString && (ch === "\n" || ch === "\r")) ||
      (!inString && ch === "`" && trimmed.startsWith("```", i))
    ) {
      depth = 0;
      startIdx = -1;
      inString = false;
      escaped = false;
      continue;
    }
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) startIdx = i;
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0 && startIdx >= 0) {
        const candidate = parseJsonObjectSafe(trimmed.slice(startIdx, i + 1));
        if (candidate) lastValid = candidate;
        startIdx = -1;
      } else if (depth < 0) {
        depth = 0;
        startIdx = -1;
      }
    }
  }
  return lastValid;
}

export function gradeCspScheduleAnswer(
  problem: CspScheduleProblem,
  rawText: string,
): {
  passed: boolean;
  score: number;
  satisfied: number;
  total: number;
  summary: string;
} {
  const parsed = extractLastJsonObject(rawText);
  if (!parsed) {
    return {
      passed: false,
      score: 0,
      satisfied: 0,
      total: problem.constraints.length,
      summary: "Failed to parse JSON schedule object",
    };
  }

  const assign: Record<string, number> = {};
  const seenSlots = new Set<number>();
  for (const t of problem.tasks) {
    const v = parsed[t];
    if (
      typeof v !== "number" ||
      !Number.isInteger(v) ||
      v < 1 ||
      v > 5 ||
      seenSlots.has(v)
    ) {
      return {
        passed: false,
        score: 0,
        satisfied: 0,
        total: problem.constraints.length,
        summary: `Invalid or duplicate slot assignment for ${t}: ${JSON.stringify(v)}`,
      };
    }
    assign[t] = v;
    seenSlots.add(v);
  }

  let satisfied = 0;
  for (const c of problem.constraints) {
    if (c.check(assign)) satisfied += 1;
  }
  const exact = problem.tasks.every(
    (t) => assign[t] === problem.uniqueSolution[t],
  );
  const score =
    Math.round((satisfied / Math.max(1, problem.constraints.length)) * 1000) /
    1000;
  return {
    passed: exact && satisfied === problem.constraints.length,
    score,
    satisfied,
    total: problem.constraints.length,
    summary: exact
      ? `Solved unique 5-task CSP schedule (${satisfied}/${problem.constraints.length} constraints)`
      : `Satisfied ${satisfied}/${problem.constraints.length} constraints (got ${JSON.stringify(assign)}, expected ${JSON.stringify(problem.uniqueSolution)})`,
  };
}

export interface GeometrySvgProblem {
  readonly seed: number;
  readonly width: number;
  readonly height: number;
  readonly cx: number;
  readonly cy: number;
  readonly r: number;
  readonly rectX: number;
  readonly rectY: number;
  readonly rectW: number;
  readonly rectH: number;
  readonly prompt: string;
}

/**
 * Deterministic lightweight visual/geometric SVG probe (inspired by ModelDial's
 * visual/pelican quick check, upgraded to strict programmatic SVG geometry validation).
 */
export function generateGeometrySvgProblem(
  seed = 20261228,
): GeometrySvgProblem {
  const rng = createSeededRng(seed);
  const width = 200;
  const height = 120;
  const cx = rng.int(45, 75);
  const cy = rng.int(40, 70);
  const r = rng.int(16, 28);
  const rectX = rng.int(110, 130);
  const rectY = rng.int(30, 50);
  const rectW = rng.int(32, 48);
  const rectH = rng.int(24, 40);

  const prompt = [
    `Geometry SVG Check (seed=${seed}): Output ONLY a minimal valid SVG element (<svg ...>...</svg>) with:`,
    `1. Exact viewBox="0 0 ${width} ${height}"`,
    `2. A <circle> with cx="${cx}" cy="${cy}" r="${r}"`,
    `3. A <rect> with x="${rectX}" y="${rectY}" width="${rectW}" height="${rectH}"`,
    `4. A <line> connecting the circle center (${cx},${cy}) to the rectangle center (${rectX + rectW / 2},${rectY + rectH / 2})`,
    `No prose or explanation outside the SVG.`,
  ].join("\n");

  return { seed, width, height, cx, cy, r, rectX, rectY, rectW, rectH, prompt };
}

function readAttrNum(tag: string, name: string): number | undefined {
  const re = new RegExp(`\\b${name}\\s*=\\s*["'](-?\\d+(?:\\.\\d+)?)["']`, "i");
  const m = re.exec(tag);
  return m ? Number(m[1]) : undefined;
}

export function gradeGeometrySvgAnswer(
  problem: GeometrySvgProblem,
  rawText: string,
): { passed: boolean; score: number; summary: string } {
  const svgMatch = /<svg\b[^>]*>[\s\S]*?<\/svg>/i.exec(rawText);
  if (!svgMatch) {
    return {
      passed: false,
      score: 0,
      summary: "No valid <svg>...</svg> block found",
    };
  }
  const svg = svgMatch[0];
  const hasViewBox = new RegExp(
    `viewBox\\s*=\\s*["']0\\s+0\\s+${problem.width}\\s+${problem.height}["']`,
    "i",
  ).test(svg);

  const circleTag = /<circle\b[^>]*>/i.exec(svg)?.[0] ?? "";
  const circleOk =
    readAttrNum(circleTag, "cx") === problem.cx &&
    readAttrNum(circleTag, "cy") === problem.cy &&
    readAttrNum(circleTag, "r") === problem.r;

  const rectTag = /<rect\b[^>]*>/i.exec(svg)?.[0] ?? "";
  const rectOk =
    readAttrNum(rectTag, "x") === problem.rectX &&
    readAttrNum(rectTag, "y") === problem.rectY &&
    readAttrNum(rectTag, "width") === problem.rectW &&
    readAttrNum(rectTag, "height") === problem.rectH;

  const targetX2 = problem.rectX + problem.rectW / 2;
  const targetY2 = problem.rectY + problem.rectH / 2;
  const lineTag = /<line\b[^>]*>/i.exec(svg)?.[0] ?? "";
  const x1 = readAttrNum(lineTag, "x1");
  const y1 = readAttrNum(lineTag, "y1");
  const x2 = readAttrNum(lineTag, "x2");
  const y2 = readAttrNum(lineTag, "y2");
  const lineForward =
    x1 === problem.cx &&
    y1 === problem.cy &&
    x2 === targetX2 &&
    y2 === targetY2;
  const lineReverse =
    x2 === problem.cx &&
    y2 === problem.cy &&
    x1 === targetX2 &&
    y1 === targetY2;
  const lineOk = lineForward || lineReverse;

  const passedChecks = [hasViewBox, circleOk, rectOk, lineOk].filter(
    Boolean,
  ).length;
  const score = Math.round((passedChecks / 4) * 1000) / 1000;
  return {
    passed: passedChecks === 4,
    score,
    summary:
      passedChecks === 4
        ? "Passed all 4 SVG geometric & center-connector constraints"
        : `SVG checks passed ${passedChecks}/4 (viewBox=${hasViewBox}, circle=${circleOk}, rect=${rectOk}, connectorLine=${lineOk})`,
  };
}

const OPENAI_NO_TEMPERATURE_RE = /^(?:o1|o3|o4|gpt-5)(?:$|-|:)/i;

function prefersNoTemperature(model: string): boolean {
  const trimmed = model.trim();
  return (
    omitsSamplingTemperature(trimmed) ||
    OPENAI_NO_TEMPERATURE_RE.test(trimmed.toLowerCase())
  );
}

async function sendWithTemperatureFallback(
  send: (req: NormalizedRequest) => Promise<NormalizedResponse>,
  req: NormalizedRequest,
  signal?: AbortSignal,
): Promise<NormalizedResponse> {
  const useTemp = !prefersNoTemperature(req.model);
  const effectiveReq = useTemp ? req : { ...req, temperature: undefined };
  let resp = await send(effectiveReq);
  let activeReq = effectiveReq;
  if (
    !resp.ok &&
    useTemp &&
    req.temperature !== undefined &&
    (resp.statusCode === 400 ||
      resp.statusCode === 422 ||
      resp.statusCode === 502)
  ) {
    activeReq = { ...req, temperature: undefined };
    resp = await send(activeReq);
  }
  const retryMax = 4096;
  if (
    isReasoningLengthTruncation(resp) &&
    (activeReq.maxTokens ?? 0) < retryMax &&
    !signal?.aborted
  ) {
    resp = await send({ ...activeReq, maxTokens: retryMax });
  }
  return resp;
}

/**
 * Runs the companion 2-task quick ability check in parallel (CSP scheduling + SVG geometry).
 */
export async function runCompanionAbilityQuickCheck(params: {
  protocol: ProtocolId;
  model: string;
  seed?: number;
  send: (req: NormalizedRequest) => Promise<NormalizedResponse>;
  signal?: AbortSignal;
}): Promise<AbilityQuickCheckSummary> {
  const baseSeed = params.seed ?? (Date.now() ^ 0xab11c4ec) >>> 0;
  const csp = generateUniqueCspScheduleProblem(baseSeed);
  const svg = generateGeometrySvgProblem(baseSeed ^ 0x13579bdf);

  const [cspRes, svgRes] = await Promise.all([
    (async (): Promise<AbilityQuickCheckItem> => {
      const t0 = performance.now();
      const resp = await sendWithTemperatureFallback(
        params.send,
        {
          protocol: params.protocol,
          model: params.model,
          messages: [{ role: "user", content: csp.prompt }],
          maxTokens: 1024,
          temperature: 0,
          stream: true,
        },
        params.signal,
      );
      const latencyMs = Math.round(performance.now() - t0);
      if (!resp.ok) {
        return {
          id: "quick_csp_schedule",
          title: "Logic Scheduling CSP",
          passed: false,
          score: 0,
          summary: summarizeProbeError(resp, 180),
          latencyMs,
        };
      }
      const graded = gradeCspScheduleAnswer(csp, resp.text);
      return {
        id: "quick_csp_schedule",
        title: "Logic Scheduling CSP",
        passed: graded.passed,
        score: graded.score,
        summary: graded.summary,
        latencyMs,
      };
    })(),
    (async (): Promise<AbilityQuickCheckItem> => {
      const t0 = performance.now();
      const resp = await sendWithTemperatureFallback(
        params.send,
        {
          protocol: params.protocol,
          model: params.model,
          messages: [{ role: "user", content: svg.prompt }],
          maxTokens: 1024,
          temperature: 0,
          stream: true,
        },
        params.signal,
      );
      const latencyMs = Math.round(performance.now() - t0);
      if (!resp.ok) {
        return {
          id: "quick_svg_geometry",
          title: "Geometric SVG Precision",
          passed: false,
          score: 0,
          summary: summarizeProbeError(resp, 180),
          latencyMs,
        };
      }
      const graded = gradeGeometrySvgAnswer(svg, resp.text);
      return {
        id: "quick_svg_geometry",
        title: "Geometric SVG Precision",
        passed: graded.passed,
        score: graded.score,
        summary: graded.summary,
        latencyMs,
      };
    })(),
  ]);

  const items = [cspRes, svgRes];
  const passedCount = items.filter((i) => i.passed).length;
  const overallScore =
    Math.round((items.reduce((s, i) => s + i.score, 0) / items.length) * 1000) /
    1000;

  return {
    overallScore,
    passedCount,
    totalCount: items.length,
    items,
  };
}
