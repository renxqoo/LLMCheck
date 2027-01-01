import { expect, test } from "bun:test";
import { ALPHA_LOWER, forAll, forAllAsync } from "@llmcheck/spec/testing";
import { HfBpeTokenizer, validateVideoBytes } from "../src/index.ts";

function box(
  type: string,
  payload: Uint8Array,
  size: "32" | "64" | "eof" = "32",
) {
  const header = Buffer.alloc(size === "64" ? 16 : 8);
  header.write(type, 4, "ascii");
  const length = header.length + payload.length;
  if (size === "64") {
    header.writeUInt32BE(1);
    header.writeBigUInt64BE(BigInt(length), 8);
  } else if (size === "32") {
    header.writeUInt32BE(length);
  }
  return Buffer.concat([header, payload]);
}

const ftyp = box("ftyp", Buffer.from("isom\x00\x00\x02\x00isommp41", "ascii"));

// Small containers exercise the structural check without invoking optional ffprobe.
async function checkMp4(expected: boolean, ...boxes: Buffer[]) {
  const result = await validateVideoBytes(Buffer.concat([ftyp, ...boxes]));
  expect(result).toMatchObject({
    format: "mp4",
    hasMoovAtom: expected,
    valid: expected,
  });
}

test("MP4 accepts a top-level moov and rejects the same bytes inside mdat", async () => {
  await forAllAsync(
    { name: "MP4 box boundaries", seed: 0x2061, trials: 48 },
    async (rng) => {
      const data = rng.bytes(0, 48);
      const tail = rng.bytes(0, 32);
      const moovSize = rng.pick(["32", "64", "eof"] as const);
      const moov = box("moov", rng.bytes(0, 24), moovSize);
      const nested = Buffer.concat([data, moov, tail]);
      for (const size of ["32", "64"] as const) {
        const mdat = box("mdat", data, size);
        await checkMp4(true, mdat, moov);
        if (moovSize !== "eof") await checkMp4(true, moov, mdat);
        await checkMp4(false, box("mdat", nested, size));
      }
      // An EOF-sized mdat consumes even an apparently valid following header.
      await checkMp4(false, box("mdat", data, "eof"), moov);
    },
  );
});

test("MP4 rejects truncated moov headers and payloads or oversized preceding boxes", async () => {
  await forAllAsync(
    { name: "MP4 truncated boxes", seed: 0x2062, trials: 32 },
    async (rng) => {
      const moov = box("moov", rng.bytes(1, 24));
      const missing = rng.int(1, moov.length);
      for (const size of ["32", "64"] as const) {
        const mdat = box("mdat", rng.bytes(0, 24), size);
        await checkMp4(false, mdat, moov.subarray(0, -missing));
        if (size === "64") {
          // Looking only at the low 32 bits would expose the following moov.
          mdat.writeBigUInt64BE((1n << 32n) + BigInt(mdat.length), 8);
        } else {
          mdat.writeUInt32BE(mdat.length + moov.length + rng.int(1, 8192));
        }
        await checkMp4(false, mdat, moov);
      }
    },
  );
});

test("Metaspace treats every regex metacharacter as a literal word boundary", () => {
  forAll({ name: "Metaspace escaping", seed: 0x2063, trials: 24 }, (rng) => {
    const words = Array.from(
      { length: rng.int(2, 8) },
      (_, i) => ALPHA_LOWER[i]! + rng.string(ALPHA_LOWER, 1, 12),
    );
    for (const replacement of ".*+?^${}()|[]\\") {
      const pieces = words.map((word) => replacement + word);
      const tokenizer = new HfBpeTokenizer("metaspace", {
        pre_tokenizer: {
          type: "Metaspace",
          replacement,
          prepend_scheme: "always",
        },
        model: {
          type: "Unigram",
          unk_id: 0,
          vocab: [
            ["<unk>", 0],
            [replacement, -5],
            ...pieces.map((piece) => [piece, -1] as const),
            // A missing boundary would let Viterbi prefer the merged token.
            [pieces[0]! + pieces[1]!, 0],
          ],
        },
      });
      const input = (rng.bool() ? " " : "") + words.join(" ");
      expect(tokenizer.encode(input)).toEqual(words.map((_, i) => i + 2));
    }
  });
});
