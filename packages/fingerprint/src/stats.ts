import type { CellDistribution } from "@llmcheck/spec";
import type { TokenLogprobEntry } from "@llmcheck/protocols";

export interface SeededRng {
  next(): number;
  int(min: number, max: number): number;
  pick<T>(items: readonly T[]): T;
  shuffle<T>(items: readonly T[]): T[];
}

/**
 * Deterministic Mulberry32 PRNG for reproducible bootstrap, permutation tests,
 * high-entropy corpus generation, and parameterized capability benchmarks.
 */
export function createSeededRng(seed: number): SeededRng {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  const int = (min: number, max: number): number => {
    if (max <= min) return min;
    return min + Math.floor(next() * (max - min + 1));
  };
  const pick = <T>(items: readonly T[]): T => {
    if (items.length === 0) {
      throw new Error("Cannot pick from an empty array");
    }
    return items[Math.floor(next() * items.length)]!;
  };
  const shuffle = <T>(items: readonly T[]): T[] => {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(next() * (i + 1));
      const tmp = out[i]!;
      out[i] = out[j]!;
      out[j] = tmp;
    }
    return out;
  };
  return { next, int, pick, shuffle };
}

function positiveFinite(v: number | undefined): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

export function round4(n: number): number {
  const r = Math.round(n * 10_000) / 10_000;
  return r === 0 ? 0 : r;
}

/**
 * Exact Wilson score 95% confidence interval for binomial pass rate p = passed / total.
 */
export function wilsonCi95(passed: number, total: number): [number, number] {
  if (!Number.isFinite(total) || total <= 0) return [0, 0];
  const safePassed = Number.isFinite(passed) ? passed : 0;
  const z = 1.959964;
  const p = Math.max(0, Math.min(1, safePassed / total));
  const denom = 1 + (z * z) / total;
  const center = (p + (z * z) / (2 * total)) / denom;
  const margin =
    (z * Math.sqrt((p * (1 - p) + (z * z) / (4 * total)) / total)) / denom;
  return [
    round4(Math.max(0, center - margin)),
    round4(Math.min(1, center + margin)),
  ];
}

export function normalizeDistribution(
  dist: CellDistribution,
): CellDistribution {
  let sum = 0;
  for (const v of Object.values(dist)) {
    sum += positiveFinite(v);
  }
  if (sum <= 0) return {};
  const out: CellDistribution = {};
  for (const [k, v] of Object.entries(dist)) {
    const pv = positiveFinite(v);
    if (pv > 0) out[k] = pv / sum;
  }
  return out;
}

/**
 * Base-2 Shannon entropy H_2(P) = -sum p_i log2(p_i) in bits.
 */
export function shannonEntropy(dist: CellDistribution): number {
  const norm = normalizeDistribution(dist);
  let h = 0;
  for (const p of Object.values(norm)) {
    if (p > 0) h -= p * Math.log2(p);
  }
  return round4(Math.max(0, h));
}

/**
 * Computes base-2 Jensen-Shannon Divergence in [0, 1].
 * 0 = identical distributions; 1 = completely disjoint supports.
 */
export function jensenShannonDivergence(
  p: CellDistribution,
  q: CellDistribution,
): number {
  const keys = new Set([...Object.keys(p), ...Object.keys(q)]);
  if (keys.size === 0) return 0;

  let pSum = 0;
  let qSum = 0;
  for (const k of keys) {
    pSum += positiveFinite(p[k]);
    qSum += positiveFinite(q[k]);
  }
  if (pSum <= 0 && qSum <= 0) return 0;
  if (pSum <= 0 || qSum <= 0) return 1;

  let klPm = 0;
  let klQm = 0;
  for (const k of keys) {
    const pk = positiveFinite(p[k]) / pSum;
    const qk = positiveFinite(q[k]) / qSum;
    const mk = 0.5 * (pk + qk);
    if (pk > 0 && mk > 0) klPm += pk * Math.log2(pk / mk);
    if (qk > 0 && mk > 0) klQm += qk * Math.log2(qk / mk);
  }
  const jsd = 0.5 * (klPm + klQm);
  return Math.max(0, Math.min(1, round4(jsd)));
}

/**
 * Dirichlet/Jeffreys-smoothed JSD between empirical counts and a reference
 * distribution, preventing small-sample zero-count bias.
 */
export function smoothedJsd(
  observedCounts: Record<string, number>,
  referenceDist: CellDistribution,
  alpha = 0.5,
): number {
  let totalCount = 0;
  const activeKeys = new Set<string>();
  for (const [k, v] of Object.entries(observedCounts)) {
    const pv = positiveFinite(v);
    if (pv > 0) {
      totalCount += pv;
      activeKeys.add(k);
    }
  }
  const refNorm = normalizeDistribution(referenceDist);
  for (const k of Object.keys(refNorm)) activeKeys.add(k);

  if (totalCount <= 0 && Object.keys(refNorm).length === 0) return 0;
  if (totalCount <= 0 || Object.keys(refNorm).length === 0) return 1;

  const smoothAlpha =
    typeof alpha === "number" && Number.isFinite(alpha)
      ? Math.max(0, alpha)
      : 0.5;
  const kSize = activeKeys.size;
  const pSmoothed: CellDistribution = {};
  const qSmoothed: CellDistribution = {};
  const refEps = smoothAlpha / Math.max(totalCount, 1);

  for (const k of activeKeys) {
    const c = positiveFinite(observedCounts[k]);
    pSmoothed[k] = (c + smoothAlpha) / (totalCount + smoothAlpha * kSize);
    qSmoothed[k] = (positiveFinite(refNorm[k]) + refEps) / (1 + refEps * kSize);
  }
  return jensenShannonDivergence(pSmoothed, qSmoothed);
}

/**
 * Exact theoretical upper bound of `smoothedJsd` for two completely disjoint
 * distributions at sample size `n` over `kSize` active symbols with Dirichlet
 * smoothing `alpha`. Approaches `1.0` asymptotically as `n -> ∞`; used to keep
 * small-sample JSD thresholds and SPRT hypotheses scale-consistent.
 */
export function smoothedJsdCeiling(
  sampleCount: number,
  activeKeyCount: number,
  alpha = 0.5,
): number {
  const n = Math.max(1, positiveFinite(sampleCount));
  const k = Math.max(2, Math.floor(positiveFinite(activeKeyCount)));
  const a =
    typeof alpha === "number" && Number.isFinite(alpha)
      ? Math.max(0, alpha)
      : 0.5;
  const denom = n + a * k;
  const pHi = (n + a) / denom;
  const pLo = a / denom;
  const m = 0.5 * (pHi + pLo);
  let ceiling = 0;
  if (pHi > 0 && m > 0) ceiling += pHi * Math.log2(pHi / m);
  if (pLo > 0 && m > 0) ceiling += pLo * Math.log2(pLo / m);
  return Math.max(0.1, Math.min(1, round4(ceiling)));
}

/**
 * Smoothed symmetric KL divergence 0.5 * (KL(P||Q) + KL(Q||P)) in bits.
 */
export function symmetricKlDivergence(
  p: CellDistribution,
  q: CellDistribution,
  epsilon = 1e-6,
): number {
  const eps = Math.max(
    1e-12,
    typeof epsilon === "number" && Number.isFinite(epsilon) ? epsilon : 1e-6,
  );
  const pn = normalizeDistribution(p);
  const qn = normalizeDistribution(q);
  const pEmpty = Object.keys(pn).length === 0;
  const qEmpty = Object.keys(qn).length === 0;
  if (pEmpty && qEmpty) return 0;
  if (pEmpty || qEmpty) {
    return round4(-Math.log2(eps));
  }

  const keys = new Set([...Object.keys(pn), ...Object.keys(qn)]);
  const denom = 1 + eps * keys.size;
  let klPQ = 0;
  let klQP = 0;
  for (const k of keys) {
    const pk = (positiveFinite(pn[k]) + eps) / denom;
    const qk = (positiveFinite(qn[k]) + eps) / denom;
    klPQ += pk * Math.log2(pk / qk);
    klQP += qk * Math.log2(qk / pk);
  }
  return round4(Math.max(0, 0.5 * (klPQ + klQP)));
}

/**
 * Extracts normalized token probability distribution, top-1 vs top-2 margin,
 * and Shannon entropy from a single TokenLogprobEntry (natural log probabilities).
 */
export function logprobsToDistribution(
  entry: TokenLogprobEntry,
  normalizeToken: (t: string) => string = (t) => t.trim().toLowerCase(),
): { dist: CellDistribution; topMargin: number; entropy: number } {
  const rawList =
    entry.topLogprobs && entry.topLogprobs.length > 0
      ? entry.topLogprobs
      : [{ token: entry.token, logprob: entry.logprob }];

  const weights: Record<string, number> = Object.create(null);
  let total = 0;
  for (const item of rawList) {
    // Reject corrupted positive logprobs (> 0) instead of clamping to prob = 1
    if (!Number.isFinite(item.logprob) || item.logprob > 1e-4) continue;
    const prob = Math.exp(Math.min(0, item.logprob));
    if (prob <= 0) continue;
    const key = normalizeToken(item.token) || "__ws__";
    weights[key] = (weights[key] ?? 0) + prob;
    total += prob;
  }
  if (total <= 0) {
    return { dist: {}, topMargin: 0, entropy: 0 };
  }

  const dist: CellDistribution = {};
  const sortedProbs: number[] = [];
  for (const [k, w] of Object.entries(weights)) {
    const p = w / total;
    dist[k] = round4(p);
    sortedProbs.push(p);
  }
  sortedProbs.sort((a, b) => b - a);
  const top1 = sortedProbs[0] ?? 0;
  const top2 = sortedProbs[1] ?? 0;

  return {
    dist,
    topMargin: round4(Math.max(0, top1 - top2)),
    entropy: shannonEntropy(dist),
  };
}

/**
 * Exact Ordinary Least Squares (OLS) linear regression y = slope * x + intercept.
 */
export function computeLinearRegression(
  points: ReadonlyArray<{ x: number; y: number }>,
): { slope: number; intercept: number; r2: number } | undefined {
  const clean = points.filter(
    (p) => Number.isFinite(p.x) && Number.isFinite(p.y),
  );
  if (clean.length < 2) return undefined;
  const n = clean.length;
  const meanX = clean.reduce((s, p) => s + p.x, 0) / n;
  const meanY = clean.reduce((s, p) => s + p.y, 0) / n;
  let ssXX = 0;
  let ssXY = 0;
  let ssYY = 0;
  for (const p of clean) {
    const dx = p.x - meanX;
    const dy = p.y - meanY;
    ssXX += dx * dx;
    ssXY += dx * dy;
    ssYY += dy * dy;
  }
  if (ssXX <= 0) return undefined;
  const slope = ssXY / ssXX;
  const intercept = meanY - slope * meanX;
  const r2 = ssYY === 0 ? 0 : (ssXY * ssXY) / (ssXX * ssYY);
  return {
    slope: round4(slope),
    intercept: round4(intercept),
    r2: round4(Math.max(0, Math.min(1, r2))),
  };
}

/**
 * Cosine similarity between two equal-length numeric vectors in [-1, 1].
 */
export function cosineSimilarityVec(
  a: readonly number[],
  b: readonly number[],
): number {
  const n = Math.min(a.length, b.length);
  if (n === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i++) {
    const x = Number.isFinite(a[i]) ? a[i]! : 0;
    const y = Number.isFinite(b[i]) ? b[i]! : 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na <= 0 || nb <= 0) return 0;
  return round4(
    Math.max(-1, Math.min(1, dot / (Math.sqrt(na) * Math.sqrt(nb)))),
  );
}

/**
 * Mean relative L1 distance between observed and reference vectors.
 */
export function relativeL1Distance(
  observed: readonly number[],
  reference: readonly number[],
): number {
  const n = Math.min(observed.length, reference.length);
  if (n === 0) return 1;
  let diffSum = 0;
  for (let i = 0; i < n; i++) {
    const refVal = Math.max(1, Math.abs(reference[i]!));
    diffSum += Math.abs(observed[i]! - reference[i]!) / refVal;
  }
  return round4(diffSum / n);
}

function tokensToCounts(tokens: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = Object.create(null);
  for (const t of tokens) {
    counts[t] = (counts[t] ?? 0) + 1;
  }
  return counts;
}

/**
 * Non-parametric percentile Bootstrap 95% confidence interval for smoothed JSD.
 */
export function bootstrapJsdCi(
  sampleTokens: readonly string[],
  refDist: CellDistribution,
  opts?: { iterations?: number; alpha?: number; seed?: number },
): { pointEstimate: number; ciLow: number; ciHigh: number } {
  const alpha = opts?.alpha ?? 0.5;
  const pointEstimate = smoothedJsd(
    tokensToCounts(sampleTokens),
    refDist,
    alpha,
  );
  if (sampleTokens.length < 2) {
    return { pointEstimate, ciLow: pointEstimate, ciHigh: pointEstimate };
  }
  const iterations = Math.max(20, opts?.iterations ?? 200);
  const rng = createSeededRng(opts?.seed ?? 0x517cc1b7);
  const scores: number[] = [];
  const n = sampleTokens.length;

  for (let b = 0; b < iterations; b++) {
    const counts: Record<string, number> = Object.create(null);
    for (let i = 0; i < n; i++) {
      const tok = sampleTokens[Math.floor(rng.next() * n)]!;
      counts[tok] = (counts[tok] ?? 0) + 1;
    }
    scores.push(smoothedJsd(counts, refDist, alpha));
  }
  scores.sort((a, b) => a - b);
  const lowIdx = Math.floor(0.025 * (scores.length - 1));
  const highIdx = Math.ceil(0.975 * (scores.length - 1));
  return {
    pointEstimate,
    ciLow: scores[lowIdx]!,
    ciHigh: scores[highIdx]!,
  };
}

/**
 * Two-sample Monte Carlo permutation test on JSD between sample sequence A and B.
 * Returns exact finite-sample p-value in (0, 1].
 */
export function permutationTestJsd(
  samplesA: readonly string[],
  samplesB: readonly string[],
  opts?: { permutations?: number; seed?: number },
): { observedJsd: number; pValue: number } {
  if (samplesA.length === 0 || samplesB.length === 0) {
    return { observedJsd: 0, pValue: 1 };
  }
  const distFromCounts = (counts: Record<string, number>): CellDistribution => {
    const total = Object.values(counts).reduce((s, v) => s + v, 0);
    const out: CellDistribution = {};
    for (const [k, v] of Object.entries(counts)) out[k] = v / total;
    return out;
  };
  const observedJsd = jensenShannonDivergence(
    distFromCounts(tokensToCounts(samplesA)),
    distFromCounts(tokensToCounts(samplesB)),
  );
  const permutations = Math.max(20, opts?.permutations ?? 300);
  const rng = createSeededRng(opts?.seed ?? 0x9e3779b9);
  const pooled = [...samplesA, ...samplesB];
  const nA = samplesA.length;

  let geCount = 0;
  for (let i = 0; i < permutations; i++) {
    const perm = rng.shuffle(pooled);
    const dPerm = jensenShannonDivergence(
      distFromCounts(tokensToCounts(perm.slice(0, nA))),
      distFromCounts(tokensToCounts(perm.slice(nA))),
    );
    if (dPerm >= observedJsd - 1e-9) {
      geCount += 1;
    }
  }

  return {
    observedJsd,
    pValue: round4((1 + geCount) / (1 + permutations)),
  };
}

/**
 * Wald Sequential Probability Ratio Test (SPRT) over empirical JSD observations.
 * Models JSD under H0 (same model, mean mu0) vs H1 (different model, mean mu1)
 * with per-sample standard deviation `sigma` (default `0.28`, effective SE = sigma / sqrt(n)).
 */
export function evaluateSprt(params: {
  observedJsd: number;
  sampleCount: number;
  h0Mean?: number;
  h1Mean?: number;
  sigma?: number;
  alpha?: number;
  beta?: number;
}): {
  decision: "accept_same" | "reject_different" | "continue";
  logLikelihoodRatio: number;
  upperBound: number;
  lowerBound: number;
} {
  const mu0 = Number.isFinite(params.h0Mean) ? params.h0Mean! : 0.12;
  const mu1 = Number.isFinite(params.h1Mean) ? params.h1Mean! : 0.45;
  const sigma = Math.max(
    0.05,
    Number.isFinite(params.sigma) ? params.sigma! : 0.28,
  );
  const alpha = Math.max(
    1e-4,
    Math.min(0.49, Number.isFinite(params.alpha) ? params.alpha! : 0.05),
  );
  const beta = Math.max(
    1e-4,
    Math.min(0.49, Number.isFinite(params.beta) ? params.beta! : 0.05),
  );
  const upperBound = Math.log((1 - beta) / alpha);
  const lowerBound = Math.log(beta / (1 - alpha));

  if (
    !Number.isFinite(params.observedJsd) ||
    !Number.isFinite(params.sampleCount) ||
    params.sampleCount <= 0
  ) {
    return {
      decision: "continue",
      logLikelihoodRatio: 0,
      upperBound: round4(upperBound),
      lowerBound: round4(lowerBound),
    };
  }

  const n = Math.max(1, params.sampleCount);

  // Gaussian log-likelihood ratio for sample mean observedJsd over n samples
  const llr =
    (n * (mu1 - mu0) * (params.observedJsd - 0.5 * (mu0 + mu1))) /
    (sigma * sigma);

  const decision =
    llr >= upperBound
      ? "reject_different"
      : llr <= lowerBound
        ? "accept_same"
        : "continue";

  return {
    decision,
    logLikelihoodRatio: round4(llr),
    upperBound: round4(upperBound),
    lowerBound: round4(lowerBound),
  };
}

/**
 * Exact EWMA + downward CUSUM change-point detector (with upward diagnostic `cusumPos`)
 * for longitudinal "full-blood rate" monitoring. Ignores non-finite elements without
 * poisoning state and reports both historical `driftDetected` and live `currentlyDrifted`.
 */
export function computeEwmaCusum(
  series: readonly number[],
  opts: {
    baselineMean: number;
    baselineStd: number;
    lambda?: number;
    k?: number;
    h?: number;
    outlierClipSigma?: number;
    minSigma?: number;
    maxCusum?: number;
  },
): {
  ewma: number[];
  cusumNeg: number[];
  cusumPos: number[];
  driftDetected: boolean;
  currentlyDrifted: boolean;
  thresholdH: number;
  firstBreachIndex: number | null;
  currentEwma: number;
  currentCusumNeg: number;
} {
  const mu0 = Number.isFinite(opts.baselineMean) ? opts.baselineMean : 0;
  const sigma = Math.max(
    opts.minSigma ?? 1e-6,
    Number.isFinite(opts.baselineStd) ? opts.baselineStd : 1,
  );
  const lambda = Math.max(0.05, Math.min(1, opts.lambda ?? 0.3));
  const allowanceK = (opts.k ?? 0.5) * sigma;
  const thresholdH = (opts.h ?? 4.0) * sigma;
  const clipSigma = opts.outlierClipSigma ?? 6.0;
  const maxCusum =
    opts.maxCusum !== undefined && Number.isFinite(opts.maxCusum)
      ? Math.max(thresholdH, opts.maxCusum)
      : Number.POSITIVE_INFINITY;

  const ewma: number[] = [];
  const cusumNeg: number[] = [];
  const cusumPos: number[] = [];
  let prevEwma = mu0;
  let prevNeg = 0;
  let prevPos = 0;
  let firstBreachIndex: number | null = null;

  for (let i = 0; i < series.length; i++) {
    const raw = series[i]!;
    if (!Number.isFinite(raw)) {
      ewma.push(round4(prevEwma));
      cusumNeg.push(round4(prevNeg));
      cusumPos.push(round4(prevPos));
      continue;
    }
    const x = Math.max(
      mu0 - clipSigma * sigma,
      Math.min(mu0 + clipSigma * sigma, raw),
    );
    const z = lambda * x + (1 - lambda) * prevEwma;
    const sNeg = Math.min(
      maxCusum,
      Math.max(0, prevNeg + (mu0 - x) - allowanceK),
    );
    const sPos = Math.min(
      maxCusum,
      Math.max(0, prevPos + (x - mu0) - allowanceK),
    );

    ewma.push(round4(z));
    cusumNeg.push(round4(sNeg));
    cusumPos.push(round4(sPos));

    if (firstBreachIndex === null && sNeg >= thresholdH) {
      firstBreachIndex = i;
    }

    prevEwma = z;
    prevNeg = sNeg;
    prevPos = sPos;
  }

  const currentCusumNeg = cusumNeg[cusumNeg.length - 1] ?? 0;
  return {
    ewma,
    cusumNeg,
    cusumPos,
    driftDetected: firstBreachIndex !== null,
    // Compare unrounded prevNeg against unrounded thresholdH to stay consistent with firstBreachIndex
    currentlyDrifted: prevNeg >= thresholdH,
    thresholdH: round4(thresholdH),
    firstBreachIndex,
    currentEwma: ewma[ewma.length - 1] ?? round4(mu0),
    currentCusumNeg,
  };
}
