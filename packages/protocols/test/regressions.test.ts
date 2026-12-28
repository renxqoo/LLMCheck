import { describe, expect, test } from "bun:test";
import { HfBpeTokenizer, validateVideoBytes } from "../src/index.ts";

function makeMp4Box(type: string, payload: Uint8Array): Uint8Array {
  const size = 8 + payload.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  view.setUint32(0, size, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  return out;
}

function makeExtendedMp4Box(type: string, payload: Uint8Array): Uint8Array {
  const size = 16 + payload.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  view.setUint32(0, 1, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  view.setBigUint64(8, BigInt(size), false);
  out.set(payload, 16);
  return out;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

const FTYP_PAYLOAD = new Uint8Array([
  0x69,
  0x73,
  0x6f,
  0x6d, // isom
  0x00,
  0x00,
  0x02,
  0x00,
  0x69,
  0x73,
  0x6f,
  0x6d,
  0x6d,
  0x70,
  0x34,
  0x31,
]);

describe("@llmcheck/protocols regressions (MP4 moov box traversal & Metaspace regex escaping)", () => {
  test("validateVideoBytes rejects MP4 whose only 'moov' bytes appear inside mdat payload", async () => {
    const ftyp = makeMp4Box("ftyp", FTYP_PAYLOAD);
    const fakeMdatPayload = new Uint8Array(48);
    // Embed literal ASCII "moov" inside compressed mdat payload (not a top-level box)
    fakeMdatPayload.set([0x6d, 0x6f, 0x6f, 0x76], 12);
    const mdat = makeMp4Box("mdat", fakeMdatPayload);
    const malformedMp4 = concatBytes(ftyp, mdat);

    const res = await validateVideoBytes(malformedMp4);
    expect(res.format).toBe("mp4");
    expect(res.hasMoovAtom).toBe(false);
    expect(res.valid).toBe(false);
  });

  test("validateVideoBytes accepts valid ftyp+moov+mdat, 64-bit extended size box, and size===0 trailing box", async () => {
    const ftyp = makeMp4Box("ftyp", FTYP_PAYLOAD);
    const moov = makeMp4Box("moov", new Uint8Array(8));
    const mdat = makeMp4Box("mdat", new Uint8Array(32));

    // Standard ftyp + moov + mdat
    const standard = concatBytes(ftyp, moov, mdat);
    const stdRes = await validateVideoBytes(standard);
    expect(stdRes.valid).toBe(true);
    expect(stdRes.hasMoovAtom).toBe(true);

    // 64-bit extended size mdat preceding top-level moov
    const extMdat = makeExtendedMp4Box("mdat", new Uint8Array(24));
    const withExtMdat = concatBytes(ftyp, extMdat, moov);
    const extRes = await validateVideoBytes(withExtMdat);
    expect(extRes.valid).toBe(true);
    expect(extRes.hasMoovAtom).toBe(true);

    // 64-bit extended size moov box itself
    const extMoov = makeExtendedMp4Box("moov", new Uint8Array(8));
    const withExtMoov = concatBytes(ftyp, extMoov, mdat);
    const extMoovRes = await validateVideoBytes(withExtMoov);
    expect(extMoovRes.valid).toBe(true);
    expect(extMoovRes.hasMoovAtom).toBe(true);

    // size === 0 trailing moov box (extends to EOF)
    const zeroSizeMoov = new Uint8Array(16);
    // size bytes [0..3] stay 0
    zeroSizeMoov.set([0x6d, 0x6f, 0x6f, 0x76], 4);
    const withZeroSizeMoov = concatBytes(ftyp, zeroSizeMoov);
    const zeroRes = await validateVideoBytes(withZeroSizeMoov);
    expect(zeroRes.valid).toBe(true);
    expect(zeroRes.hasMoovAtom).toBe(true);

    // Truncated box header claiming size beyond EOF before moov must not accept forged moov
    const oversizedMdat = new Uint8Array(40);
    new DataView(oversizedMdat.buffer).setUint32(0, 9999, false);
    oversizedMdat.set([0x6d, 0x64, 0x61, 0x74], 4); // mdat
    oversizedMdat.set([0x00, 0x00, 0x00, 0x10, 0x6d, 0x6f, 0x6f, 0x76], 16);
    const truncated = concatBytes(ftyp, oversizedMdat);
    const truncRes = await validateVideoBytes(truncated);
    expect(truncRes.hasMoovAtom).toBe(false);
    expect(truncRes.valid).toBe(false);
  });

  test("HfBpeTokenizer Metaspace escapes regex metacharacters like '.', '$', and '+'", () => {
    const makeMetaspaceTokenizer = (replacement: string) =>
      new HfBpeTokenizer(`metaspace-${replacement}`, {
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
            [`${replacement}hello`, -1.0],
            [`${replacement}world`, -1.2],
          ],
        },
      });

    // '.' would match every character if unescaped, breaking ".hello" into single chars
    const dotTok = makeMetaspaceTokenizer(".");
    expect(dotTok.encode("hello world")).toEqual([2, 3]);

    // '$' is end-of-string anchor if unescaped
    const dollarTok = makeMetaspaceTokenizer("$");
    expect(dollarTok.encode("hello world")).toEqual([2, 3]);

    // '+' throws SyntaxError: Invalid regular expression if unescaped
    const plusTok = makeMetaspaceTokenizer("+");
    expect(plusTok.encode("hello world")).toEqual([2, 3]);
  });
});
