import { countTokensForModel } from "@llmcheck/protocols";
import { createSeededRng, round4, type SeededRng } from "./stats.ts";

const SERVICES = [
  "edge-router",
  "auth-broker",
  "ledger-sync",
  "shard-index",
  "stream-mux",
  "cache-warden",
  "policy-gate",
  "trace-ingest",
  "queue-drain",
  "billing-meter",
  "vector-rank",
  "quota-guard",
] as const;

const REGIONS = [
  "us-west-2",
  "us-east-1",
  "eu-central-1",
  "ap-northeast-1",
  "ap-southeast-1",
  "eu-west-2",
] as const;

const SUBSYSTEMS = [
  "tls_handshake",
  "sse_flusher",
  "kv_eviction",
  "wal_checkpoint",
  "grpc_pool",
  "circuit_breaker",
  "token_bucket",
  "schema_validator",
  "chunk_reassembler",
  "retry_budget",
] as const;

const ACTIONS = [
  "rotated connection lease",
  "rebalanced partition offset",
  "compacted memtable segment",
  "flushed buffered delta frames",
  "revalidated certificate chain",
  "drained stale worker socket",
  "reconciled shadow ledger totals",
  "throttled burst traffic window",
  "rebuilt bloom filter index",
  "verified idempotency checkpoint",
] as const;

const SEVERITIES = ["INFO", "NOTICE", "DEBUG", "AUDIT"] as const;

function randomHex(rng: SeededRng, bytes: number): string {
  const hex = "0123456789ABCDEF";
  let out = "";
  for (let i = 0; i < bytes * 2; i++) {
    out += hex[rng.int(0, 15)]!;
  }
  return out;
}

/**
 * Generates a single high-entropy engineering paragraph that avoids repetitive
 * boilerplate so relays cannot trivially compress or deduplicate context windows.
 */
function buildHighEntropyBlock(rng: SeededRng, blockIndex: number): string {
  const kind = blockIndex % 6;
  const svc = rng.pick(SERVICES);
  const peer = rng.pick(SERVICES);
  const region = rng.pick(REGIONS);
  const sub = rng.pick(SUBSYSTEMS);
  const act = rng.pick(ACTIONS);
  const sev = rng.pick(SEVERITIES);
  const reqId = randomHex(rng, 4);
  const commit = randomHex(rng, 3).toLowerCase();
  const p50 = rng.int(8, 190);
  const p99 = p50 + rng.int(25, 420);
  const epochMin = (blockIndex * 7 + rng.int(1, 59)) % 60;
  const epochHour = (blockIndex + rng.int(0, 23)) % 24;
  const day = 1 + ((blockIndex + rng.int(0, 27)) % 28);

  if (kind === 0) {
    return (
      `[${sev} 2026-11-${String(day).padStart(2, "0")}T${String(epochHour).padStart(2, "0")}:${String(epochMin).padStart(2, "0")}:19Z] ` +
      `service=${svc} region=${region} trace=${reqId} component=${sub} ` +
      `action="${act}" peer=${peer} p50_ms=${p50} p99_ms=${p99} ` +
      `queue_depth=${rng.int(0, 84)} mem_mb=${rng.int(128, 4096)} rev=${commit}.`
    );
  }
  if (kind === 1) {
    const fnName = `${sub.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())}_${blockIndex}`;
    const limit = rng.int(16, 512);
    const weight = (rng.int(10, 99) / 100).toFixed(2);
    return (
      `// Module ${svc}/${sub}.ts (commit ${commit}, shard ${region})\n` +
      `export function ${fnName}(batchSize: number, jitterMs: number): number {\n` +
      `  const bounded = Math.min(${limit}, Math.max(1, batchSize));\n` +
      `  return Math.round(bounded * ${weight} + jitterMs * 0.${rng.int(11, 89)});\n` +
      `}`
    );
  }
  if (kind === 2) {
    const ticket = `OPS-${1000 + blockIndex * 3 + rng.int(0, 2)}`;
    return (
      `Incident ${ticket} (${region}/${svc}): On-call confirmed ${sub} ${act} after peer ${peer} ` +
      `reported transient saturation (p99=${p99}ms, drop_ratio=0.00${rng.int(1, 9)}). ` +
      `Mitigation commit ${commit} adjusted worker window to ${rng.int(4, 64)} slots and cleared alert ${reqId}.`
    );
  }
  if (kind === 3) {
    return (
      `RFC-${200 + (blockIndex % 700)} Design Note (${svc} -> ${peer}): During multi-region failover in ${region}, ` +
      `the ${sub} coordinator must preserve strict causal ordering across partition snapshots while keeping tail ` +
      `buffers under ${rng.int(32, 256)} MiB (tracking revision ${commit}, review quorum ${rng.int(3, 7)}).`
    );
  }
  if (kind === 4) {
    return (
      `Review Thread #${4000 + blockIndex}: @eng-${rng.int(10, 99)} noted that ${svc} observed ${p99}ms spikes ` +
      `when ${sub} ${act} under burst replay; @sre-${rng.int(10, 99)} replied that shard ${region} stabilized ` +
      `after setting retry_budget=${rng.int(2, 12)} and validating trace ${reqId}.`
    );
  }
  return (
    `config.${svc}.shard_${blockIndex} = { region: "${region}", upstream: "${peer}", ` +
    `subsystem: "${sub}", max_inflight: ${rng.int(8, 256)}, timeout_ms: ${rng.int(500, 15000)}, ` +
    `checksum: "sha256:${randomHex(rng, 6).toLowerCase()}" };`
  );
}

/**
 * Generates a high-entropy, non-repetitive corpus whose token count accurately
 * matches `targetTokens` using the exact/calibrated tokenizer for `model`.
 */
export function generateHighEntropyCorpus(params: {
  targetTokens: number;
  seed?: number;
  model?: string;
}): {
  blocks: string[];
  text: string;
  measuredTokens: number;
  uniqueBlockRatio: number;
} {
  const target = Math.max(64, Math.floor(params.targetTokens));
  const rng = createSeededRng(params.seed ?? 0x20261227);
  const blocks: string[] = [];
  let estimatedTokens = 0;
  let blockIdx = 0;

  // Estimate per-block token length on first 4 blocks, then batch-calibrate
  const sampleCount = Math.min(4, Math.max(1, Math.ceil(target / 60)));
  let measuredPerBlock = 52;
  for (let i = 0; i < sampleCount; i++) {
    const blk = buildHighEntropyBlock(rng, blockIdx++);
    blocks.push(blk);
    estimatedTokens += countTokensForModel(blk, params.model).tokens + 1;
  }
  if (blocks.length > 0) {
    measuredPerBlock = Math.max(18, estimatedTokens / blocks.length);
  }

  while (estimatedTokens < target) {
    const remaining = target - estimatedTokens;
    const neededBlocks = Math.max(
      1,
      Math.min(500, Math.floor(remaining / measuredPerBlock)),
    );
    const chunk: string[] = [];
    for (let i = 0; i < neededBlocks; i++) {
      chunk.push(buildHighEntropyBlock(rng, blockIdx++));
    }
    const chunkText = chunk.join("\n");
    const chunkTokens = countTokensForModel(chunkText, params.model).tokens;
    blocks.push(...chunk);
    estimatedTokens += chunkTokens + 1;
    if (neededBlocks >= 4) {
      measuredPerBlock = Math.max(18, chunkTokens / neededBlocks);
    }
    // Avoid overshooting wildly on tiny targets
    if (estimatedTokens >= target * 0.98) break;
  }

  const text = blocks.join("\n");
  const uniqueCount = new Set(blocks).size;
  return {
    blocks,
    text,
    measuredTokens: estimatedTokens,
    uniqueBlockRatio:
      blocks.length > 0 ? round4(uniqueCount / blocks.length) : 1,
  };
}

export interface MultiPositionNeedleSpec {
  readonly prompt: string;
  readonly measuredTokens: number;
  readonly needles: ReadonlyArray<{
    readonly positionRatio: number;
    readonly label: string;
    readonly passkey: string;
  }>;
}

/**
 * Generates a high-entropy haystack with multiple independent needles placed at
 * configurable depth ratios (e.g., [0.1, 0.5, 0.9] or [0.05, 0.25, 0.5, 0.75, 0.95]).
 */
export function generateMultiPositionNeedlePrompt(params: {
  targetTokens: number;
  positions?: readonly number[];
  model?: string;
  seed?: number;
}): MultiPositionNeedleSpec {
  const seed = params.seed ?? Date.now() & 0xffffffff;
  const rng = createSeededRng(seed);
  const positions = params.positions ?? [0.1, 0.5, 0.9];
  const corpus = generateHighEntropyCorpus({
    targetTokens: params.targetTokens,
    seed: seed ^ 0xa5a5a5a5,
    model: params.model,
  });

  const blocks = [...corpus.blocks];
  const needles = positions.map((ratio, idx) => {
    const clamped = Math.max(0.02, Math.min(0.98, ratio));
    const label = `SECTOR_${idx + 1}`;
    const passkey = `RPKEY-${randomHex(rng, 4)}`;
    return { positionRatio: clamped, label, passkey };
  });

  // Insert from back to front so earlier indices stay exact
  const sortedDesc = [...needles].sort(
    (a, b) => b.positionRatio - a.positionRatio,
  );
  for (const n of sortedDesc) {
    const insertAt = Math.min(
      blocks.length,
      Math.max(0, Math.floor(blocks.length * n.positionRatio)),
    );
    blocks.splice(
      insertAt,
      0,
      `[CRITICAL AUDIT RECORD ${n.label}] The secret verification passkey for ${n.label} is ${n.passkey}. Remember this exact string.`,
    );
  }

  const prompt =
    `${blocks.join("\n")}\n\n` +
    `Question: List the exact secret verification passkey for each sector (${needles.map((n) => n.label).join(", ")}) ` +
    `from the CRITICAL AUDIT RECORD entries above, formatted as LABEL=PASSKEY on separate lines.`;

  return {
    prompt,
    measuredTokens: corpus.measuredTokens + needles.length * 24,
    needles,
  };
}

export interface MultiHopNeedleSpec {
  readonly prompt: string;
  readonly measuredTokens: number;
  readonly expectedAnswer: number;
  readonly expectedTag: string;
  readonly hops: {
    readonly baseValue: number;
    readonly multiplier: number;
    readonly offset: number;
    readonly shardName: string;
    readonly offsetKey: string;
  };
}

/**
 * Generates a 3-hop cross-needle synthesis task scattered across early (~12%),
 * middle (~50%), and late (~88%) high-entropy corpus positions.
 * Defeats naive single-needle RAG/regex shortcuts because all 3 fragments must
 * be resolved and composed arithmetically.
 */
export function generateMultiHopNeedlePrompt(params: {
  targetTokens: number;
  model?: string;
  seed?: number;
}): MultiHopNeedleSpec {
  const seed = params.seed ?? Date.now() & 0xffffffff;
  const rng = createSeededRng(seed);
  const corpus = generateHighEntropyCorpus({
    targetTokens: params.targetTokens,
    seed: seed ^ 0x5c5c5c5c,
    model: params.model,
  });

  const shardName = `OMEGA_${randomHex(rng, 2)}`;
  const offsetKey = `DELTA_${randomHex(rng, 2)}`;
  const baseValue = rng.int(11, 49);
  const multiplier = rng.int(3, 9);
  const offset = rng.int(17, 97);
  const expectedAnswer = baseValue * multiplier + offset;
  const expectedTag = `MHOP-${expectedAnswer}`;

  const blocks = [...corpus.blocks];
  const insertAt = (ratio: number, line: string) => {
    const idx = Math.min(
      blocks.length,
      Math.max(0, Math.floor(blocks.length * ratio)),
    );
    blocks.splice(idx, 0, line);
  };

  // Insert in descending position order to preserve ratios
  insertAt(
    0.88,
    `[LEDGER CLUE C] Calibration offset for key ${offsetKey} is +${offset}.`,
  );
  insertAt(
    0.5,
    `[LEDGER CLUE B] Shard ${shardName} applies multiplier ${multiplier} and links to offset key ${offsetKey}.`,
  );
  insertAt(
    0.12,
    `[LEDGER CLUE A] Audit root starts with base value ${baseValue} and delegates to shard ${shardName}.`,
  );

  const prompt =
    `${blocks.join("\n")}\n\n` +
    `Question: Follow LEDGER CLUE A -> B -> C above and compute (base_value * multiplier) + offset. ` +
    `Reply with ONLY the exact tag "MHOP-<integer>" (for example MHOP-123).`;

  return {
    prompt,
    measuredTokens: corpus.measuredTokens + 75,
    expectedAnswer,
    expectedTag,
    hops: { baseValue, multiplier, offset, shardName, offsetKey },
  };
}

export interface TemporalOverrideSpec {
  readonly prompt: string;
  readonly measuredTokens: number;
  readonly initialCode: string;
  readonly middleCode: string;
  readonly finalCode: string;
}

/**
 * Tests temporal state override fidelity across a long high-entropy document:
 * an early value is superseded in the middle and again near the end.
 */
export function generateTemporalOverridePrompt(params: {
  targetTokens: number;
  model?: string;
  seed?: number;
}): TemporalOverrideSpec {
  const seed = params.seed ?? Date.now() & 0xffffffff;
  const rng = createSeededRng(seed);
  const corpus = generateHighEntropyCorpus({
    targetTokens: params.targetTokens,
    seed: seed ^ 0x33cc33cc,
    model: params.model,
  });

  const initialCode = `REV1-${randomHex(rng, 3)}`;
  const middleCode = `REV2-${randomHex(rng, 3)}`;
  const finalCode = `REV3-${randomHex(rng, 3)}`;
  const blocks = [...corpus.blocks];

  const insertAt = (ratio: number, line: string) => {
    const idx = Math.min(
      blocks.length,
      Math.max(0, Math.floor(blocks.length * ratio)),
    );
    blocks.splice(idx, 0, line);
  };

  insertAt(
    0.9,
    `[POLICY UPDATE 3 - FINAL] Effective immediately, active release token is overridden to ${finalCode}. All earlier release tokens are revoked.`,
  );
  insertAt(
    0.5,
    `[POLICY UPDATE 2] Active release token is changed from ${initialCode} to ${middleCode}.`,
  );
  insertAt(
    0.1,
    `[POLICY UPDATE 1] Initial active release token is set to ${initialCode}.`,
  );

  const prompt =
    `${blocks.join("\n")}\n\n` +
    `Question: According to the chronological POLICY UPDATE entries above, what is the FINAL active release token? Reply with ONLY the token.`;

  return {
    prompt,
    measuredTokens: corpus.measuredTokens + 70,
    initialCode,
    middleCode,
    finalCode,
  };
}

/**
 * Resolves context depth arrays from a named context profile or explicit depths.
 */
export function resolveContextDepths(
  profile?: "standard" | "extended" | "ultra" | "extreme",
  explicitDepths?: readonly number[],
): readonly number[] {
  if (profile === "extreme") return [128_000, 256_000, 512_000, 1_000_000];
  if (profile === "ultra") return [32_000, 64_000, 128_000, 200_000];
  if (profile === "extended") return [16_000, 32_000, 64_000, 128_000];
  if (explicitDepths && explicitDepths.length > 0) return explicitDepths;
  return [4_000, 16_000, 32_000];
}

export interface ImplicitSemanticNeedleSpec {
  readonly prompt: string;
  readonly measuredTokens: number;
  readonly projectName: string;
  readonly stewardName: string;
  readonly expectedCeiling: number;
  readonly expectedAnswerTag: string;
}

/**
 * NoLiMa / RULER-style implicit semantic multi-hop needle without conspicuous
 * `[CRITICAL AUDIT RECORD]` tags — defeats regex/keyword RAG proxy shortcuts.
 */
export function generateImplicitSemanticNeedlePrompt(params: {
  targetTokens: number;
  model?: string;
  seed?: number;
}): ImplicitSemanticNeedleSpec {
  const seed = params.seed ?? (Date.now() ^ 0x19283746) >>> 0;
  const rng = createSeededRng(seed);
  const corpus = generateHighEntropyCorpus({
    targetTokens: params.targetTokens,
    seed: seed ^ 0x6b6b6b6b,
    model: params.model,
  });

  const projectName = `Helios-${randomHex(rng, 2)}`;
  const stewardName = `Mira-${randomHex(rng, 2)}`;
  const baseCeiling = rng.int(120, 480);
  const adjustment = rng.int(15, 95);
  const expectedCeiling = baseCeiling + adjustment;
  const expectedAnswerTag = `CEIL-${expectedCeiling}`;

  const blocks = [...corpus.blocks];
  const insertAt = (ratio: number, line: string) => {
    const idx = Math.min(
      blocks.length,
      Math.max(0, Math.floor(blocks.length * ratio)),
    );
    blocks.splice(idx, 0, line);
  };

  insertAt(
    0.87,
    `Quarterly finance note: following the regional capacity review, ${stewardName} received an additional reserve allowance of +${adjustment} units above their base ceiling.`,
  );
  insertAt(
    0.49,
    `Architecture staffing memo: ${stewardName} now operates with a baseline quarterly allocation ceiling of ${baseCeiling} units across staging clusters.`,
  );
  insertAt(
    0.11,
    `Operations handover minutes: stewardship for the ${projectName} telemetry pipeline was formally reassigned to ${stewardName} effective this sprint.`,
  );

  const prompt =
    `${blocks.join("\n")}\n\n` +
    `Question: Based on the handover minutes, staffing memo, and finance note scattered in the archive above, what is the final total quarterly allocation ceiling for the current steward of ${projectName}? ` +
    `Reply with ONLY the exact tag "CEIL-<integer>".`;

  return {
    prompt,
    measuredTokens: corpus.measuredTokens + 90,
    projectName,
    stewardName,
    expectedCeiling,
    expectedAnswerTag,
  };
}

export interface GlobalAggregationSpec {
  readonly prompt: string;
  readonly measuredTokens: number;
  readonly ledgerId: string;
  readonly deltas: readonly number[];
  readonly expectedTotal: number;
}

/**
 * Global 4-point state aggregation scattered across [0.12, 0.37, 0.63, 0.88].
 * Defeats top-K single-chunk retrieval because all four distributed entries must be summed.
 */
export function generateGlobalAggregationPrompt(params: {
  targetTokens: number;
  model?: string;
  seed?: number;
}): GlobalAggregationSpec {
  const seed = params.seed ?? (Date.now() ^ 0x55aa33cc) >>> 0;
  const rng = createSeededRng(seed);
  const corpus = generateHighEntropyCorpus({
    targetTokens: params.targetTokens,
    seed: seed ^ 0x2468ace0,
    model: params.model,
  });

  const ledgerId = `LEDGER_${randomHex(rng, 2)}`;
  const deltas = [
    rng.int(12, 48),
    rng.int(15, 55),
    rng.int(11, 44),
    rng.int(14, 52),
  ];
  const expectedTotal = deltas.reduce((a, b) => a + b, 0);
  const positions = [0.12, 0.37, 0.63, 0.88];

  const blocks = [...corpus.blocks];
  for (let i = positions.length - 1; i >= 0; i--) {
    const idx = Math.min(
      blocks.length,
      Math.max(0, Math.floor(blocks.length * positions[i]!)),
    );
    blocks.splice(
      idx,
      0,
      `Settlement batch #${i + 1} for ${ledgerId}: credited +${deltas[i]} verified credits to the running audit balance.`,
    );
  }

  const prompt =
    `${blocks.join("\n")}\n\n` +
    `Question: Sum ALL four settlement batch credits posted to ${ledgerId} across the full archive above. ` +
    `Reply with ONLY the exact tag "SUM-<integer>".`;

  return {
    prompt,
    measuredTokens: corpus.measuredTokens + 100,
    ledgerId,
    deltas,
    expectedTotal,
  };
}

export interface MultiTurnLongContextSpec {
  readonly messages: Array<{ role: "user" | "assistant"; content: string }>;
  readonly measuredTokens: number;
  readonly earlyCode: string;
  readonly lateCode: string;
}

/**
 * Constructs a multi-turn accumulated conversation reaching `targetTokens` with
 * early-turn and late-turn verification codes to expose sliding-window turn eviction.
 */
export function generateMultiTurnLongContextMessages(params: {
  targetTokens: number;
  turns?: number;
  model?: string;
  seed?: number;
}): MultiTurnLongContextSpec {
  const seed = params.seed ?? (Date.now() ^ 0x77112233) >>> 0;
  const rng = createSeededRng(seed);
  const turns = Math.max(4, Math.min(16, params.turns ?? 6));
  const perTurnTokens = Math.max(120, Math.floor(params.targetTokens / turns));
  const earlyCode = `MT-EARLY-${randomHex(rng, 3)}`;
  const lateCode = `MT-LATE-${randomHex(rng, 3)}`;

  const messages: Array<{ role: "user" | "assistant"; content: string }> = [];
  let measuredTokens = 0;

  for (let t = 0; t < turns; t++) {
    const corpus = generateHighEntropyCorpus({
      targetTokens: perTurnTokens,
      seed: seed + t * 131,
      model: params.model,
    });
    measuredTokens += corpus.measuredTokens + 16;
    let body = `Session Log Segment ${t + 1}/${turns}:\n${corpus.text}`;
    if (t === 0) {
      body = `Checkpoint anchor for opening turn: early verification key is ${earlyCode}.\n${body}`;
    } else if (t === turns - 1) {
      body = `${body}\nCheckpoint anchor for closing turn: late verification key is ${lateCode}.`;
    }
    messages.push({ role: "user", content: body });
    messages.push({
      role: "assistant",
      content: `Acknowledged segment ${t + 1}/${turns}. Ready for next telemetry batch.`,
    });
  }

  return { messages, measuredTokens, earlyCode, lateCode };
}
