import { runCappedSubprocess } from "./subprocess.ts";

export interface AudioValidationResult {
  valid: boolean;
  format?: "wav" | "mp3" | "ogg" | "flac" | "m4a";
  byteLength: number;
  sampleRate?: number;
  channels?: number;
  durationMs?: number;
  rms?: number;
  isSilent?: boolean;
  ffmpegUsed?: boolean;
  reason?: string;
}

export function validateAudioBytes(bytes: Uint8Array): AudioValidationResult {
  const len = bytes.byteLength;
  if (len < 16) {
    return {
      valid: false,
      byteLength: len,
      reason: `Audio payload too small (${len} bytes)`,
    };
  }
  // WAV (RIFF...WAVE)
  if (
    len >= 44 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x41 &&
    bytes[10] === 0x56 &&
    bytes[11] === 0x45
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const channels = view.getUint16(22, true);
    const sampleRate = view.getUint32(24, true);
    const bitsPerSample = view.getUint16(34, true);
    const dataSize = Math.max(0, len - 44);
    const byteRate = sampleRate * channels * Math.max(1, bitsPerSample / 8);
    const durationMs =
      byteRate > 0 ? Math.round((dataSize / byteRate) * 1000) : 0;

    let energySum = 0;
    const sampleCount = Math.min(2000, Math.floor(dataSize / 2));
    for (let i = 0; i < sampleCount; i++) {
      const s = view.getInt16(44 + i * 2, true);
      energySum += Math.abs(s);
    }
    const isSilent = sampleCount > 0 && energySum / sampleCount < 1;

    const wavValid = sampleRate >= 8000 && channels >= 1 && dataSize > 0;
    return {
      valid: wavValid,
      format: "wav",
      byteLength: len,
      sampleRate,
      channels,
      durationMs,
      isSilent,
      reason: wavValid
        ? undefined
        : `Invalid WAV metadata (sampleRate=${sampleRate}, channels=${channels}, dataBytes=${dataSize})`,
    };
  }
  // MP3 (ID3 or MPEG frame sync)
  if (
    (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) ||
    (bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0)
  ) {
    return { valid: true, format: "mp3", byteLength: len };
  }
  // OGG
  if (
    bytes[0] === 0x4f &&
    bytes[1] === 0x67 &&
    bytes[2] === 0x67 &&
    bytes[3] === 0x53
  ) {
    return { valid: true, format: "ogg", byteLength: len };
  }
  // FLAC
  if (
    bytes[0] === 0x66 &&
    bytes[1] === 0x4c &&
    bytes[2] === 0x61 &&
    bytes[3] === 0x43
  ) {
    return { valid: true, format: "flac", byteLength: len };
  }
  // M4A/MP4 audio
  if (
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    return { valid: true, format: "m4a", byteLength: len };
  }
  return { valid: false, byteLength: len, reason: "Unrecognized audio header" };
}

/**
 * Decodes compressed audio (MP3/OGG/FLAC/M4A) into 16kHz mono PCM via `ffmpeg`
 * when installed locally to measure real RMS energy and detect silent tracks.
 * Enforces a hard 30s audio cap, 5s process timeout, stderr suppression, and
 * 4MB PCM stdout read cap against decompression bombs.
 */
export async function validateAudioBytesAsync(
  bytes: Uint8Array,
): Promise<AudioValidationResult> {
  const base = validateAudioBytes(bytes);
  if (!base.valid || base.format === "wav") return base;

  const ffmpegBin = Bun.which("ffmpeg");
  if (!ffmpegBin) {
    return { ...base, ffmpegUsed: false };
  }

  const TIMEOUT_MS = 5_000;
  const MAX_PCM_BYTES = 4 * 1024 * 1024;

  try {
    const res = await runCappedSubprocess(
      [
        ffmpegBin,
        "-v",
        "error",
        "-i",
        "pipe:0",
        "-t",
        "30",
        "-f",
        "s16le",
        "-acodec",
        "pcm_s16le",
        "-ac",
        "1",
        "-ar",
        "16000",
        "pipe:1",
      ],
      {
        stdin: bytes,
        timeoutMs: TIMEOUT_MS,
        maxStdoutBytes: MAX_PCM_BYTES,
        captureStderr: false,
      },
    );

    if (res.timedOut) {
      return {
        ...base,
        valid: false,
        ffmpegUsed: true,
        reason: `ffmpeg audio decode timed out after ${TIMEOUT_MS}ms`,
      };
    }
    if (res.exitCode !== 0 || res.stdout.byteLength < 2) {
      return {
        ...base,
        valid: false,
        ffmpegUsed: true,
        reason: `ffmpeg failed to decode ${base.format} audio (exit=${res.exitCode})`,
      };
    }

    const pcmBytes = res.stdout;
    const view = new DataView(
      pcmBytes.buffer,
      pcmBytes.byteOffset,
      pcmBytes.byteLength,
    );
    const totalSamples = Math.floor(pcmBytes.byteLength / 2);
    let sqSum = 0;
    for (let i = 0; i < totalSamples; i++) {
      const sample = view.getInt16(i * 2, true) / 32768;
      sqSum += sample * sample;
    }
    const rms = Math.round(Math.sqrt(sqSum / totalSamples) * 10_000) / 10_000;
    const durationMs = Math.round((totalSamples / 16000) * 1000);
    return {
      ...base,
      sampleRate: 16000,
      channels: 1,
      durationMs,
      rms,
      isSilent: rms < 0.001,
      ffmpegUsed: true,
    };
  } catch {
    return { ...base, ffmpegUsed: false };
  }
}
