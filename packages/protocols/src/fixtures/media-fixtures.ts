import { deflateSync } from "node:zlib";
import { makePngChunk, PNG_SIGNATURE } from "../png.ts";

// 5x7 crisp bitmap font for digits & uppercase letters (used in Vision anti-downscale probe)
const BITMAP_FONT: Record<string, readonly string[]> = {
  "0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
  "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  "2": ["01110", "10001", "00001", "00110", "01000", "10000", "11111"],
  "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  "6": ["01110", "10000", "11110", "10001", "10001", "10001", "01110"],
  "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  "9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
  A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  B: ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
  C: ["01110", "10001", "10000", "10000", "10000", "10001", "01110"],
  D: ["11100", "10010", "10001", "10001", "10001", "10010", "11100"],
  E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  F: ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
  K: ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
  R: ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  X: ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
};

function encodePng(
  width: number,
  height: number,
  colorType: number,
  rawScanlines: Uint8Array,
): Uint8Array {
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType;
  const idat = new Uint8Array(deflateSync(rawScanlines));
  const parts = [
    PNG_SIGNATURE,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", idat),
    makePngChunk("IEND", new Uint8Array(0)),
  ];
  const out = new Uint8Array(parts.reduce((acc, p) => acc + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

/**
 * Generates a real, standards-compliant 16x16 RGBA PNG fixture in memory.
 */
export function createTestPngBytes(width = 16, height = 16): Uint8Array {
  const stride = 1 + width * 4;
  const raw = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0; // filter none
    for (let x = 0; x < width; x++) {
      const idx = y * stride + 1 + x * 4;
      raw[idx] = (x * 16) & 0xff;
      raw[idx + 1] = (y * 16) & 0xff;
      raw[idx + 2] = 200;
      raw[idx + 3] = 255;
    }
  }
  return encodePng(width, height, 6, raw);
}

/**
 * Generates a crisp high-resolution PNG (default 512x512 grayscale) with a small fine-detail
 * code drawn in the bottom-right corner to detect relays silently downscaling Vision inputs.
 */
export function createAntiDownscalePng(code: string, size = 512): Uint8Array {
  const stride = 1 + size;
  const raw = new Uint8Array(stride * size);
  raw.fill(255); // white canvas
  for (let y = 0; y < size; y++) raw[y * stride] = 0; // PNG filter type 0

  const scale = 3; // 15x21 px glyphs — crisp at native res, blurred if downscaled to thumbnail
  const startX = size - code.length * (6 * scale) - 20;
  const startY = size - 7 * scale - 20;

  for (let ci = 0; ci < code.length; ci++) {
    const ch = code[ci]!.toUpperCase();
    const glyph = BITMAP_FONT[ch] ?? BITMAP_FONT["0"]!;
    for (let gy = 0; gy < glyph.length; gy++) {
      const row = glyph[gy]!;
      for (let gx = 0; gx < row.length; gx++) {
        if (row[gx] !== "1") continue;
        for (let sy = 0; sy < scale; sy++) {
          for (let sx = 0; sx < scale; sx++) {
            const px = startX + ci * (6 * scale) + gx * scale + sx;
            const py = startY + gy * scale + sy;
            if (px >= 0 && px < size && py >= 0 && py < size) {
              raw[py * stride + 1 + px] = 0; // black pixel
            }
          }
        }
      }
    }
  }

  return encodePng(size, size, 0, raw);
}

/**
 * Generates a real 16kHz 16-bit mono PCM WAV with a 440Hz sine tone.
 */
export function createTestWavBytes(
  durationMs = 400,
  sampleRate = 16000,
): Uint8Array {
  const numSamples = Math.max(
    160,
    Math.floor((sampleRate * durationMs) / 1000),
  );
  const dataBytes = numSamples * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const out = new Uint8Array(buffer);

  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) out[off + i] = s.charCodeAt(i);
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true); // PCM
  view.setUint16(20, 1, true); // linear PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, dataBytes, true);

  for (let i = 0; i < numSamples; i++) {
    const sample = Math.round(
      Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 12000,
    );
    view.setInt16(44 + i * 2, sample, true);
  }
  return out;
}

/**
 * Generates a minimal valid MP4 container header (ftyp + moov + mdat) for mock/testing fixtures.
 */
export function createTestMp4Bytes(): Uint8Array {
  const ftyp = new Uint8Array([
    0x00,
    0x00,
    0x00,
    0x18,
    0x66,
    0x74,
    0x79,
    0x70, // ftyp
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
  const moov = new Uint8Array([
    0x00, 0x00, 0x00, 0x10, 0x6d, 0x6f, 0x6f, 0x76, 0, 0, 0, 0, 0, 0, 0, 0,
  ]);
  const mdat = new Uint8Array(128);
  mdat[3] = 128;
  mdat[4] = 0x6d;
  mdat[5] = 0x64;
  mdat[6] = 0x61;
  mdat[7] = 0x74;
  const out = new Uint8Array(ftyp.length + moov.length + mdat.length);
  out.set(ftyp, 0);
  out.set(moov, ftyp.length);
  out.set(mdat, ftyp.length + moov.length);
  return out;
}

/**
 * Generates a minimal, standards-compliant PDF 1.4 document in memory containing a crisp
 * verification token string so relays and multimodal models can be audited for PDF document input.
 */
export function createTestPdfBytes(code = "PDF-K7X9"): Uint8Array {
  const safeCode = code.replace(/[^\x20-\x7e]/g, "").replace(/[()\\]/g, "");
  const streamText = `BT /F1 18 Tf 72 720 Td (LLMCheck Document Verification Token: ${safeCode}) Tj ET`;
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
    `4 0 obj\n<< /Length ${Buffer.byteLength(streamText, "ascii")} >>\nstream\n${streamText}\nendstream\nendobj\n`,
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, "ascii"));
    pdf += obj;
  }
  const xrefOffset = Buffer.byteLength(pdf, "ascii");
  pdf += `xref\n0 ${offsets.length}\n`;
  pdf += "0000000000 65535 f \n";
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]!).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
}
