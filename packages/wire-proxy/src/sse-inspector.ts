import type { WireSseFrame, WireSseStats } from "@llmcheck/spec";
import { extractCompactUsageJson } from "./exchange-builder.ts";
import { redactSecretsInText } from "./redaction.ts";

export interface SseInspectorOptions {
  readonly startedAtMs: number;
  readonly maxStoredFrames?: number;
  readonly maxFrameDataChars?: number;
  readonly uncapped?: boolean;
  readonly redact?: boolean;
  readonly stallThresholdMs?: number;
  readonly knownSecrets?: readonly string[];
}

export interface SseInspectionResult {
  readonly stats: WireSseStats;
  readonly frames: WireSseFrame[];
  readonly lastFrameAtMs?: number;
  readonly maxItlMs?: number;
  readonly avgItlMs?: number;
  readonly p50ItlMs?: number;
  readonly p95ItlMs?: number;
  readonly assembledText: string;
}

const COMPACT_MAX_ASSEMBLED_CHARS = 1_000_000;

/**
 * Byte-level incremental SSE parser and validator.
 * Chunk-partition invariant: splitting a byte stream at any boundary (including mid-UTF-8
 * codepoints or between `\r` and `\n`) yields the exact same parsed SSE events.
 */
export class SseStreamInspector {
  private readonly decoder = new TextDecoder("utf-8", { fatal: false });
  private readonly startedAtMs: number;
  private readonly maxStoredFrames: number;
  private readonly maxFrameDataChars: number;
  private readonly maxAssembledChars: number;
  private readonly redact: boolean;
  private readonly stallThresholdMs: number;
  private readonly knownSecrets: readonly string[];

  private lineBuffer = "";
  private currentEvent: string | undefined;
  private currentId: string | undefined;
  private currentDataLines: string[] = [];
  private currentByteLen = 0;

  private frames: WireSseFrame[] = [];
  private readonly usageFrameSeqs = new Set<number>();
  private frameSeq = 0;
  private commentCount = 0;
  private hasDoneSentinel = false;
  private utf8ReplacementCount = 0;
  private previousBytes = 0;
  private invalidJsonFrames = 0;
  private lastFrameAtMs: number | undefined;
  private itlSamples: number[] = [];
  private assembledChunks: string[] = [];
  private assembledChars = 0;

  constructor(options: SseInspectorOptions) {
    this.startedAtMs = options.startedAtMs;
    this.maxStoredFrames = options.uncapped
      ? Number.POSITIVE_INFINITY
      : (options.maxStoredFrames ?? 500);
    this.maxFrameDataChars = options.uncapped
      ? Number.POSITIVE_INFINITY
      : (options.maxFrameDataChars ?? 4096);
    this.maxAssembledChars = options.uncapped
      ? Number.POSITIVE_INFINITY
      : COMPACT_MAX_ASSEMBLED_CHARS;
    this.redact = options.redact ?? true;
    this.stallThresholdMs = options.stallThresholdMs ?? 2000;
    this.knownSecrets = options.knownSecrets ?? [];
  }

  pushChunk(chunk: Uint8Array, nowMs: number = performance.now()): void {
    // A model may quote U+FFFD verbatim. Exclude its valid wire encoding
    // from the decoder replacement count, even when split across chunks.
    for (const byte of chunk) {
      if (byte === 0xbd && this.previousBytes === 0xefbf) {
        this.utf8ReplacementCount -= 1;
      }
      this.previousBytes = ((this.previousBytes << 8) | byte) & 0xffff;
    }
    const decoded = this.decoder.decode(chunk, { stream: true });
    if (decoded.length === 0) return;
    this.countUtf8Replacements(decoded);
    this.appendAssembled(decoded);
    this.lineBuffer += decoded;
    this.drainBuffer(nowMs, false);
  }

  finish(
    options: { abortedByClient?: boolean; abortedMidStream?: boolean } = {},
  ): SseInspectionResult {
    const tail = this.decoder.decode();
    if (tail.length > 0) {
      this.countUtf8Replacements(tail);
      this.appendAssembled(tail);
      this.lineBuffer += tail;
    }
    this.drainBuffer(performance.now(), true);

    const sortedItl = [...this.itlSamples].sort((a, b) => a - b);
    const pct = (p: number): number | undefined => {
      if (sortedItl.length === 0) return undefined;
      const idx = Math.min(
        sortedItl.length - 1,
        Math.max(0, Math.ceil((p / 100) * sortedItl.length) - 1),
      );
      return Math.round(sortedItl[idx]! * 100) / 100;
    };
    const maxItlMs =
      sortedItl.length > 0
        ? Math.round(sortedItl[sortedItl.length - 1]! * 100) / 100
        : undefined;
    const avgItlMs =
      sortedItl.length > 0
        ? Math.round(
            (sortedItl.reduce((acc, v) => acc + v, 0) / sortedItl.length) * 100,
          ) / 100
        : undefined;
    const p50ItlMs = pct(50);
    const p95ItlMs = pct(95);
    let stallCount = 0;
    let totalStallMs = 0;
    for (const d of sortedItl) {
      if (d >= this.stallThresholdMs) {
        stallCount += 1;
        totalStallMs += d;
      }
    }

    return {
      stats: {
        isEventStream: true,
        frameCount: this.frameSeq,
        commentCount: this.commentCount,
        hasDoneSentinel: this.hasDoneSentinel,
        utf8ReplacementCount: this.utf8ReplacementCount,
        invalidJsonFrames: this.invalidJsonFrames,
        stallCount,
        totalStallMs: Math.round(totalStallMs * 100) / 100,
        abortedByClient: Boolean(options.abortedByClient),
        abortedMidStream: Boolean(options.abortedMidStream),
      },
      frames: this.frames,
      lastFrameAtMs:
        this.lastFrameAtMs !== undefined
          ? Math.round(
              Math.max(0, this.lastFrameAtMs - this.startedAtMs) * 100,
            ) / 100
          : undefined,
      maxItlMs,
      avgItlMs,
      p50ItlMs,
      p95ItlMs,
      assembledText: this.assembledChunks.join(""),
    };
  }

  private appendAssembled(text: string): void {
    if (this.assembledChars >= this.maxAssembledChars) return;
    const remaining = this.maxAssembledChars - this.assembledChars;
    const slice = text.length > remaining ? text.slice(0, remaining) : text;
    this.assembledChunks.push(slice);
    this.assembledChars += slice.length;
  }

  private countUtf8Replacements(text: string): void {
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) === 0xfffd) {
        this.utf8ReplacementCount += 1;
      }
    }
  }

  private sanitizeData(raw: string): string {
    return this.redact ? redactSecretsInText(raw, this.knownSecrets) : raw;
  }

  private drainBuffer(nowMs: number, flushFinal: boolean): void {
    // Hold back a trailing `\r` across chunk boundaries so split `\r\n` never becomes two newlines
    const holdCR = !flushFinal && this.lineBuffer.endsWith("\r");
    const readyText = holdCR ? this.lineBuffer.slice(0, -1) : this.lineBuffer;

    const normalized = readyText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    const lines = normalized.split("\n");
    if (!flushFinal) {
      const trailing = lines.pop() ?? "";
      this.lineBuffer = holdCR ? `${trailing}\r` : trailing;
    } else {
      this.lineBuffer = "";
    }

    for (const line of lines) {
      if (line === "") {
        this.flushEvent(nowMs);
        continue;
      }
      if (line.startsWith(":")) {
        this.commentCount += 1;
        this.recordFrame({
          receivedAtMs: nowMs,
          event: undefined,
          id: undefined,
          data: this.sanitizeData(line.slice(1).trim()),
          isComment: true,
          byteLength: Buffer.byteLength(line, "utf8"),
        });
        continue;
      }
      const colonIdx = line.indexOf(":");
      const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
      let value = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
      if (value.startsWith(" ")) value = value.slice(1);

      this.currentByteLen += Buffer.byteLength(line, "utf8");
      if (field === "event") {
        this.currentEvent = value;
      } else if (field === "id") {
        this.currentId = value;
      } else if (field === "data") {
        this.currentDataLines.push(value);
      }
    }

    if (
      flushFinal &&
      (this.currentDataLines.length > 0 || this.currentEvent !== undefined)
    ) {
      this.flushEvent(nowMs);
    }
  }

  private flushEvent(nowMs: number): void {
    if (this.currentDataLines.length === 0 && this.currentEvent === undefined) {
      return;
    }
    const rawData = this.currentDataLines.join("\n");
    const trimmed = rawData.trim();
    if (trimmed === "[DONE]") {
      this.hasDoneSentinel = true;
    } else if (trimmed.length > 0) {
      try {
        JSON.parse(trimmed);
      } catch {
        this.invalidJsonFrames += 1;
      }
    }

    this.recordFrame({
      receivedAtMs: nowMs,
      event: this.currentEvent,
      id: this.currentId,
      data: this.sanitizeData(rawData),
      rawData,
      isComment: false,
      byteLength: this.currentByteLen || Buffer.byteLength(rawData, "utf8"),
    });

    this.currentEvent = undefined;
    this.currentId = undefined;
    this.currentDataLines = [];
    this.currentByteLen = 0;
  }

  private recordFrame(input: {
    receivedAtMs: number;
    event?: string;
    id?: string;
    data: string;
    rawData?: string;
    isComment: boolean;
    byteLength: number;
  }): void {
    const deltaMs =
      this.lastFrameAtMs !== undefined
        ? Math.max(0, input.receivedAtMs - this.lastFrameAtMs)
        : Math.max(0, input.receivedAtMs - this.startedAtMs);

    if (!input.isComment && this.lastFrameAtMs !== undefined) {
      this.itlSamples.push(deltaMs);
    }
    if (!input.isComment) {
      this.lastFrameAtMs = input.receivedAtMs;
    }

    const seq = this.frameSeq++;
    if (this.maxStoredFrames <= 0) {
      return;
    }

    const oversized = input.data.length > this.maxFrameDataChars;
    const atCapacity = this.frames.length >= this.maxStoredFrames;
    const sourceForUsage = input.rawData ?? input.data;
    const mightHaveUsageObject =
      !input.isComment &&
      /"(?:usage|usageMetadata)"\s*:\s*\{/.test(sourceForUsage);
    const compactUsage = mightHaveUsageObject
      ? extractCompactUsageJson(sourceForUsage, this.maxFrameDataChars, {
          includeType: true,
          redact: (raw) => this.sanitizeData(raw),
        })
      : null;

    const storedData = oversized
      ? (compactUsage ??
        `${input.data.slice(0, this.maxFrameDataChars)}…[truncated]`)
      : input.data;

    const frame: WireSseFrame = {
      seq,
      receivedAtMs:
        Math.round(Math.max(0, input.receivedAtMs - this.startedAtMs) * 100) /
        100,
      deltaMs: Math.round(deltaMs * 100) / 100,
      event: input.event,
      id: input.id,
      data: storedData,
      isComment: input.isComment,
      byteLength: input.byteLength,
    };

    if (!atCapacity) {
      if (compactUsage !== null) {
        this.usageFrameSeqs.add(frame.seq);
      }
      this.frames.push(frame);
    } else if (compactUsage !== null) {
      let evictIdx = -1;
      for (let i = this.frames.length - 1; i >= 0; i--) {
        if (!this.usageFrameSeqs.has(this.frames[i]!.seq)) {
          evictIdx = i;
          break;
        }
      }
      if (evictIdx === -1) evictIdx = this.frames.length - 1;
      const [evicted] = this.frames.splice(evictIdx, 1);
      if (evicted) this.usageFrameSeqs.delete(evicted.seq);
      this.usageFrameSeqs.add(frame.seq);
      this.frames.push(frame);
    }
  }
}
