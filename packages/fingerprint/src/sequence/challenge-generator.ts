import { createHash, randomBytes } from "node:crypto";
import type {
  SequenceChallengeProtocol,
  SequenceChallengeQuestion,
  SequenceChallengeSet,
} from "@llmcheck/spec";
import { ADAPTIVE_128_PROMPT, LANGUAGE_POOL } from "./challenge-templates.ts";

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Deterministic Web Crypto AES-CTR byte stream derived from a 256-bit hex seed.
 * Ensures every challenge set is reproducible from its public seed and verifiable via challengeHash.
 */
async function createAesCtrStream(seedHex: string): Promise<{
  nextUint32(): number;
}> {
  const keyBytes = Uint8Array.from(seedHex.match(/../g) ?? [], (b) =>
    Number.parseInt(b, 16),
  );
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "AES-CTR" },
    false,
    ["encrypt"],
  );
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-CTR", counter: new Uint8Array(16), length: 64 },
      key,
      new Uint8Array(2048),
    ),
  );
  const view = new DataView(encrypted.buffer);
  let offset = 0;

  return {
    nextUint32(): number {
      if (offset + 4 > encrypted.byteLength) {
        offset = 0;
      }
      const value = view.getUint32(offset, true);
      offset += 4;
      return value;
    },
  };
}

function pickFromStream<T>(
  stream: { nextUint32(): number },
  items: readonly T[],
): T {
  const n = items.length;
  const limit = Math.floor(0x1_0000_0000 / n) * n;
  let val = stream.nextUint32();
  while (val >= limit) {
    val = stream.nextUint32();
  }
  return items[val % n]!;
}

/**
 * Generates a reproducible Detector v3 sequence challenge set:
 * - `adaptive128-v2`: 2 standard 128-integer probes + 1 follow-up 128-integer probe (~$0.05)
 * - `multilingual-random-v1`: 3 randomized multilingual probes with distinct lengths in [292, 332]
 */
export async function generateSequenceChallengeSet(options?: {
  protocol?: SequenceChallengeProtocol;
  seed?: string;
}): Promise<SequenceChallengeSet> {
  const protocol: SequenceChallengeProtocol =
    options?.protocol ?? "adaptive128-v2";
  const seed =
    options?.seed && /^[a-f0-9]{64}$/.test(options.seed)
      ? options.seed
      : randomBytes(32).toString("hex");

  const stream = await createAesCtrStream(seed);
  const questions: SequenceChallengeQuestion[] = [];

  if (protocol === "adaptive128-v2") {
    questions.push(
      {
        id: "quick128_r1",
        language: "en",
        expectedCount: 128,
        prompt: ADAPTIVE_128_PROMPT,
      },
      {
        id: "quick128_r2",
        language: "en",
        expectedCount: 128,
        prompt: ADAPTIVE_128_PROMPT,
      },
      {
        id: "followup128_r3",
        language: "en",
        expectedCount: 128,
        prompt: ADAPTIVE_128_PROMPT,
      },
    );
  } else {
    const availableLengths = Array.from({ length: 41 }, (_, i) => 292 + i);
    for (let i = 0; i < 3; i++) {
      const lang = pickFromStream(stream, LANGUAGE_POOL);
      const lenIdx = pickFromStream(
        stream,
        availableLengths.map((_, idx) => idx),
      );
      const expectedCount = availableLengths.splice(lenIdx, 1)[0]!;
      const opening = pickFromStream(stream, lang.openings);
      const action = pickFromStream(stream, lang.actions);
      const ending = pickFromStream(stream, lang.endings);
      const sep = pickFromStream(stream, lang.separators);
      const prompt = [
        opening,
        lang.request(action, expectedCount),
        lang.rules,
        ending,
        sep,
        lang.start,
      ].join(lang.space);
      questions.push({
        id: `ml_r${i + 1}_${lang.code}_${expectedCount}`,
        language: lang.code,
        expectedCount,
        prompt,
      });
    }
  }

  const rulesVersion =
    protocol === "adaptive128-v2"
      ? "adaptive128-20261227"
      : "multilingual-eight-20261227";
  const challengeHash = sha256Hex(
    JSON.stringify({ protocol, rulesVersion, seed, questions }),
  );

  return {
    schema: "llmcheck-seq-challenge-v1",
    protocol,
    seed,
    rulesVersion,
    challengeHash,
    createdAt: new Date().toISOString(),
    questions,
  };
}
