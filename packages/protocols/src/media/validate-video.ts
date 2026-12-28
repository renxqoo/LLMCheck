import { asRecord } from "../adapters/helpers.ts";
import { parseJsonObject } from "../json.ts";
import { runCappedSubprocess } from "./subprocess.ts";

export interface VideoValidationResult {
  valid: boolean;
  format?: "mp4" | "webm";
  byteLength: number;
  hasMoovAtom?: boolean;
  ffprobeUsed: boolean;
  durationSec?: number;
  width?: number;
  height?: number;
  reason?: string;
}

const MAX_FFPROBE_STDOUT_BYTES = 1024 * 1024; // 1 MiB
const MAX_FFPROBE_STDERR_BYTES = 64 * 1024; // 64 KiB
const FFPROBE_TIMEOUT_MS = 5_000;

/**
 * Walks ISO/IEC 14496-12 top-level MP4 boxes from offset 0 validating each
 * 4-byte size + 4-byte type header, including 64-bit extended size (`size === 1`)
 * and EOF-bounded trailing boxes (`size === 0`). Rejects forged `"moov"` byte
 * sequences appearing inside `mdat` payloads or truncated boxes.
 */
export function hasMp4MoovBox(bytes: Uint8Array): boolean {
  const len = bytes.byteLength;
  const view = new DataView(bytes.buffer, bytes.byteOffset, len);
  let offset = 0;

  while (offset + 8 <= len) {
    const size32 = view.getUint32(offset, false);
    const isMoov =
      bytes[offset + 4] === 0x6d &&
      bytes[offset + 5] === 0x6f &&
      bytes[offset + 6] === 0x6f &&
      bytes[offset + 7] === 0x76;

    let boxSize: number;
    if (size32 === 0) {
      boxSize = len - offset;
    } else if (size32 === 1) {
      if (offset + 16 > len) return false;
      const extSize = view.getBigUint64(offset + 8, false);
      if (extSize < 16n || extSize > BigInt(len - offset)) {
        return false;
      }
      boxSize = Number(extSize);
    } else {
      if (size32 < 8 || size32 > len - offset) {
        return false;
      }
      boxSize = size32;
    }

    if (isMoov) return true;
    offset += boxSize;
  }

  return false;
}

export async function validateVideoBytes(
  bytes: Uint8Array,
): Promise<VideoValidationResult> {
  const len = bytes.byteLength;
  if (len < 32) {
    return {
      valid: false,
      byteLength: len,
      ffprobeUsed: false,
      reason: `Video too small (${len} bytes)`,
    };
  }
  const isMp4 =
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70;
  const isWebm =
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3;

  if (!isMp4 && !isWebm) {
    return {
      valid: false,
      byteLength: len,
      ffprobeUsed: false,
      reason:
        "Invalid video container magic header (expected MP4 ftyp or WebM EBML)",
    };
  }

  const hasMoovAtom = isMp4 ? hasMp4MoovBox(bytes) : undefined;
  if (isMp4 && !hasMoovAtom) {
    return {
      valid: false,
      format: "mp4",
      byteLength: len,
      hasMoovAtom: false,
      ffprobeUsed: false,
      reason: "MP4 missing moov container box",
    };
  }

  // Optional ffprobe validation when available on host for real payloads (>256B)
  const ffprobePath = Bun.which("ffprobe");
  if (ffprobePath && len > 256) {
    try {
      const res = await runCappedSubprocess(
        [
          ffprobePath,
          "-v",
          "quiet",
          "-print_format",
          "json",
          "-show_format",
          "-show_streams",
          "pipe:0",
        ],
        {
          stdin: bytes,
          timeoutMs: FFPROBE_TIMEOUT_MS,
          maxStdoutBytes: MAX_FFPROBE_STDOUT_BYTES,
          maxStderrBytes: MAX_FFPROBE_STDERR_BYTES,
          captureStderr: true,
        },
      );
      if (res.timedOut) {
        return {
          valid: false,
          format: isMp4 ? "mp4" : "webm",
          byteLength: len,
          hasMoovAtom,
          ffprobeUsed: true,
          reason: "ffprobe timed out inspecting video container",
        };
      }
      if (res.stdoutTruncated) {
        return {
          valid: false,
          format: isMp4 ? "mp4" : "webm",
          byteLength: len,
          hasMoovAtom,
          ffprobeUsed: true,
          reason: "ffprobe metadata output exceeded safety cap",
        };
      }
      if (res.exitCode !== 0) {
        return {
          valid: false,
          format: isMp4 ? "mp4" : "webm",
          byteLength: len,
          hasMoovAtom,
          ffprobeUsed: true,
          reason: `ffprobe rejected video container (exit ${res.exitCode})`,
        };
      }
      const parsed = parseJsonObject(new TextDecoder().decode(res.stdout));
      if (parsed) {
        const formatObj = asRecord(parsed.format);
        const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
        const stream0 = asRecord(streams[0]);
        const parsedDuration =
          typeof formatObj?.duration === "string"
            ? Number(formatObj.duration)
            : undefined;
        return {
          valid: true,
          format: isMp4 ? "mp4" : "webm",
          byteLength: len,
          hasMoovAtom,
          ffprobeUsed: true,
          durationSec:
            parsedDuration !== undefined && Number.isFinite(parsedDuration)
              ? parsedDuration
              : undefined,
          width: typeof stream0?.width === "number" ? stream0.width : undefined,
          height:
            typeof stream0?.height === "number" ? stream0.height : undefined,
        };
      }
    } catch {
      // Gracefully fall back to header validation if ffprobe could not spawn
    }
  }

  return {
    valid: true,
    format: isMp4 ? "mp4" : "webm",
    byteLength: len,
    hasMoovAtom,
    ffprobeUsed: false,
  };
}
