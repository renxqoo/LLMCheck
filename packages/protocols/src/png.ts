export const PNG_SIGNATURE = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(
    8 + data.length,
    crc32(out.subarray(4, 8 + data.length)),
    false,
  );
  return out;
}

/**
 * Verifies PNG signature, per-chunk CRC-32 integrity, presence of at least one
 * non-empty IDAT pixel chunk, and a clean terminal 0-byte IEND chunk at EOF.
 */
export function hasCompletePngChunks(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PNG_SIGNATURE.length + 12) return false;
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return false;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let hasPixels = false;
  for (let start = 8; start + 12 <= bytes.byteLength;) {
    const size = view.getUint32(start, false);
    if (size > bytes.byteLength - start - 12) return false;
    const end = start + 8 + size;
    if (crc32(bytes.subarray(start + 4, end)) !== view.getUint32(end, false)) {
      return false;
    }
    const type = String.fromCharCode(
      bytes[start + 4]!,
      bytes[start + 5]!,
      bytes[start + 6]!,
      bytes[start + 7]!,
    );
    if (type === "IDAT" && size > 0) hasPixels = true;
    if (type === "IEND") {
      return hasPixels && size === 0 && end + 4 === bytes.byteLength;
    }
    start = end + 4;
  }
  return false;
}
