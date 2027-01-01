import { hasCompletePngChunks, PNG_SIGNATURE } from "../png.ts";

export interface ImageValidationResult {
  valid: boolean;
  format?: "png" | "jpeg" | "webp" | "gif";
  width?: number;
  height?: number;
  byteLength: number;
  payloadEntropy?: number;
  isDegenerate?: boolean;
  reason?: string;
}

export function validateImageBytes(bytes: Uint8Array): ImageValidationResult {
  const len = bytes.byteLength;
  if (len < 24) {
    return {
      valid: false,
      byteLength: len,
      reason: `Image payload too small (${len} bytes)`,
    };
  }
  // PNG
  if (PNG_SIGNATURE.every((byte, i) => bytes[i] === byte)) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (
      view.getUint32(8, false) !== 13 ||
      bytes[12] !== 0x49 ||
      bytes[13] !== 0x48 ||
      bytes[14] !== 0x44 ||
      bytes[15] !== 0x52
    ) {
      return {
        valid: false,
        format: "png",
        byteLength: len,
        reason: "PNG missing valid IHDR chunk header",
      };
    }
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    if (width === 0 || height === 0 || width > 32768 || height > 32768) {
      return {
        valid: false,
        format: "png",
        byteLength: len,
        reason: `Invalid PNG dimensions ${width}x${height}`,
      };
    }
    if (!hasCompletePngChunks(bytes)) {
      return {
        valid: false,
        format: "png",
        byteLength: len,
        reason: "Incomplete or corrupt PNG chunks",
      };
    }
    return { valid: true, format: "png", width, height, byteLength: len };
  }
  // JPEG
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    let offset = 2;
    let width: number | undefined;
    let height: number | undefined;
    while (offset + 3 < len) {
      if (bytes[offset] !== 0xff) break;
      while (offset < len && bytes[offset] === 0xff) offset += 1;
      if (offset >= len) break;
      const marker = bytes[offset]!;
      offset += 1;
      if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
      if (offset + 1 >= len) break;
      const segLen = (bytes[offset]! << 8) | bytes[offset + 1]!;
      if (segLen < 2 || offset + segLen > len) break;
      if (
        (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) &&
        segLen >= 7
      ) {
        height = (bytes[offset + 3]! << 8) | bytes[offset + 4]!;
        width = (bytes[offset + 5]! << 8) | bytes[offset + 6]!;
        break;
      }
      offset += segLen;
    }
    const hasValidDims =
      width !== undefined &&
      height !== undefined &&
      width > 0 &&
      height > 0 &&
      width <= 32768 &&
      height <= 32768;
    const hasEoi = bytes[len - 2] === 0xff && bytes[len - 1] === 0xd9;
    if (!hasValidDims && !hasEoi) {
      return {
        valid: false,
        format: "jpeg",
        byteLength: len,
        reason: "Truncated or invalid JPEG (missing SOF dimensions and EOI)",
      };
    }
    return { valid: true, format: "jpeg", width, height, byteLength: len };
  }
  // WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    const chunkTag = String.fromCharCode(
      bytes[12]!,
      bytes[13]!,
      bytes[14]!,
      bytes[15]!,
    );
    if (chunkTag !== "VP8 " && chunkTag !== "VP8L" && chunkTag !== "VP8X") {
      return {
        valid: false,
        format: "webp",
        byteLength: len,
        reason: `Unrecognized WebP chunk header "${chunkTag}"`,
      };
    }
    return { valid: true, format: "webp", byteLength: len };
  }
  // GIF
  if (
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const width = view.getUint16(6, true);
    const height = view.getUint16(8, true);
    if (width === 0 || height === 0) {
      return {
        valid: false,
        format: "gif",
        byteLength: len,
        reason: `Invalid GIF dimensions ${width}x${height}`,
      };
    }
    return { valid: true, format: "gif", width, height, byteLength: len };
  }
  return {
    valid: false,
    byteLength: len,
    reason: "Unrecognized or corrupted image magic header",
  };
}

/**
 * Computes byte-level Shannon entropy in [0, 8] bits/byte to detect blank,
 * single-color, or degenerate placeholder image payloads.
 */
export function computeByteEntropy(bytes: Uint8Array): number {
  if (bytes.byteLength === 0) return 0;
  const freq = new Uint32Array(256);
  const sampleLimit = Math.min(bytes.byteLength, 65_536);
  for (let i = 0; i < sampleLimit; i++) {
    freq[bytes[i]!]! += 1;
  }
  let h = 0;
  for (let b = 0; b < 256; b++) {
    const c = freq[b]!;
    if (c > 0) {
      const p = c / sampleLimit;
      h -= p * Math.log2(p);
    }
  }
  return Math.round(h * 10_000) / 10_000;
}

export function analyzeImageQuality(bytes: Uint8Array): ImageValidationResult {
  const base = validateImageBytes(bytes);
  if (!base.valid) return base;
  const payloadEntropy = computeByteEntropy(bytes);
  const isDegenerate = bytes.byteLength >= 2048 && payloadEntropy < 1.2;
  return {
    ...base,
    payloadEntropy,
    isDegenerate,
    ...(isDegenerate
      ? {
          reason: `Degenerate low-entropy image payload (${payloadEntropy} bits/byte across ${bytes.byteLength}B)`,
        }
      : {}),
  };
}
