/**
 * Pure zero-I/O HuggingFace `tokenizer.json` engine supporting:
 * - Normalizer pipelines (NFC/NFD/NFKC/NFKD, Lowercase, Strip, Prepend, Replace, Sequence)
 * - Pre-tokenizer pipelines (Sequence, Split, Digits, ByteLevel, Metaspace, Whitespace, Punctuation)
 * - Priority `added_tokens` (special tokens split verbatim before pre-tokenization)
 * - Byte-Level & standard BPE models (DeepSeek, Qwen, Llama 3/4, Mistral/Tekken, GLM, Kimi)
 * - Unigram / SentencePiece models via exact Viterbi DP (Gemma, Gemini SP, Llama 2, Mistral v0.1)
 */
export interface HfNormalizerSpec {
  readonly type: string;
  readonly normalizers?: readonly HfNormalizerSpec[];
  readonly prepend?: string;
  readonly pattern?: { readonly String?: string; readonly Regex?: string };
  readonly content?: string;
  readonly strip_left?: boolean;
  readonly strip_right?: boolean;
}

export interface HfPreTokenizerSpec {
  readonly type: string;
  readonly pretokenizers?: readonly HfPreTokenizerSpec[];
  readonly pattern?: { readonly String?: string; readonly Regex?: string };
  readonly behavior?:
    | "Removed"
    | "Isolated"
    | "MergedWithPrevious"
    | "MergedWithNext"
    | "Contiguous";
  readonly invert?: boolean;
  readonly individual_digits?: boolean;
  readonly add_prefix_space?: boolean;
  readonly use_regex?: boolean;
  readonly replacement?: string;
  readonly prepend_scheme?: "always" | "first" | "never";
}

export interface HfTokenizerJson {
  readonly normalizer?: HfNormalizerSpec | null;
  readonly pre_tokenizer?: HfPreTokenizerSpec | null;
  readonly model: {
    readonly type?: string;
    readonly vocab:
      Record<string, number> | ReadonlyArray<readonly [string, number]>;
    readonly merges?: readonly (string | readonly [string, string])[];
    readonly unk_id?: number;
    readonly byte_fallback?: boolean;
  };
  readonly added_tokens?: ReadonlyArray<{
    readonly id: number;
    readonly content: string;
    readonly special?: boolean;
  }>;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildByteToUnicode(): Map<number, string> {
  const bs: number[] = [];
  for (let b = 33; b <= 126; b++) bs.push(b);
  for (let b = 161; b <= 172; b++) bs.push(b);
  for (let b = 174; b <= 255; b++) bs.push(b);
  const cs = [...bs];
  let n = 0;
  for (let b = 0; b < 256; b++) {
    if (!bs.includes(b)) {
      bs.push(b);
      cs.push(256 + n);
      n += 1;
    }
  }
  const map = new Map<number, string>();
  for (let i = 0; i < bs.length; i++) {
    map.set(bs[i]!, String.fromCharCode(cs[i]!));
  }
  return map;
}

const BYTE_TO_UNICODE = buildByteToUnicode();
const UTF8_ENCODER = new TextEncoder();

// General-purpose GPT-4 / Llama3 / Qwen style fallback pre-tokenizer chunking regex
const DEFAULT_PRETOKENIZE_RE =
  /'s|'t|'re|'ve|'m|'ll|'d| ?\p{L}+| ?\p{N}+| ?[^\s\p{L}\p{N}]+|\s+(?!\S)|\s+/gu;

function applyNormalizer(
  text: string,
  spec: HfNormalizerSpec | null | undefined,
): string {
  if (!spec || !text) return text;
  switch (spec.type) {
    case "Sequence":
      return (spec.normalizers ?? []).reduce(
        (acc, child) => applyNormalizer(acc, child),
        text,
      );
    case "NFC":
      return text.normalize("NFC");
    case "NFD":
      return text.normalize("NFD");
    case "NFKC":
      return text.normalize("NFKC");
    case "NFKD":
      return text.normalize("NFKD");
    case "Lowercase":
      return text.toLowerCase();
    case "Strip": {
      let out = text;
      if (spec.strip_left !== false) out = out.replace(/^\s+/, "");
      if (spec.strip_right !== false) out = out.replace(/\s+$/, "");
      return out;
    }
    case "Prepend":
      return spec.prepend ? `${spec.prepend}${text}` : text;
    case "Replace": {
      const replacement = spec.content ?? "";
      if (spec.pattern?.String !== undefined) {
        return text.split(spec.pattern.String).join(replacement);
      }
      if (spec.pattern?.Regex) {
        try {
          return text.replace(
            new RegExp(spec.pattern.Regex, "gu"),
            replacement,
          );
        } catch {
          return text;
        }
      }
      return text;
    }
    default:
      return text;
  }
}

function splitWithRegexBehavior(
  piece: string,
  re: RegExp,
  behavior: HfPreTokenizerSpec["behavior"] = "Isolated",
  invert = false,
): string[] {
  if (!piece) return [];
  const flags = re.flags.includes("g") ? re.flags : `${re.flags}g`;
  const globalRe = new RegExp(re.source, flags);
  const matches = Array.from(piece.matchAll(globalRe));
  if (matches.length === 0) return [piece];

  if (invert) {
    const out: string[] = [];
    for (const m of matches) {
      if (m[0]) out.push(m[0]);
    }
    return out.length > 0 ? out : [piece];
  }

  const chunks: Array<{ text: string; isMatch: boolean }> = [];
  let cursor = 0;
  for (const m of matches) {
    const idx = m.index ?? 0;
    if (idx > cursor) {
      chunks.push({ text: piece.slice(cursor, idx), isMatch: false });
    }
    if (m[0].length > 0) {
      chunks.push({ text: m[0], isMatch: true });
    }
    cursor = idx + m[0].length;
  }
  if (cursor < piece.length) {
    chunks.push({ text: piece.slice(cursor), isMatch: false });
  }

  if (behavior === "Removed") {
    return chunks.filter((c) => !c.isMatch).map((c) => c.text);
  }
  if (behavior === "MergedWithPrevious") {
    const out: string[] = [];
    for (const c of chunks) {
      if (c.isMatch && out.length > 0) {
        out[out.length - 1] = `${out[out.length - 1]}${c.text}`;
      } else {
        out.push(c.text);
      }
    }
    return out;
  }
  if (behavior === "MergedWithNext") {
    const out: string[] = [];
    let pending = "";
    for (const c of chunks) {
      if (c.isMatch) {
        pending += c.text;
      } else {
        out.push(`${pending}${c.text}`);
        pending = "";
      }
    }
    if (pending) out.push(pending);
    return out;
  }
  return chunks.map((c) => c.text);
}

function compileSafeRegex(pattern: string): RegExp | null {
  try {
    // Strip unsupported PCRE/Rust regex inline flags like (?i:...) gracefully
    const cleaned = pattern.replace(/\(\?[imsx-]+:/g, "(?:");
    return new RegExp(cleaned, "gu");
  } catch {
    return null;
  }
}

function applyPreTokenizer(
  pieces: string[],
  spec: HfPreTokenizerSpec | null | undefined,
  hadSplit = false,
): { pieces: string[]; appliedByteLevel: boolean; didSplit: boolean } {
  if (!spec) return { pieces, appliedByteLevel: false, didSplit: hadSplit };
  switch (spec.type) {
    case "Sequence": {
      let cur = pieces;
      let bl = false;
      let splitSeen = hadSplit;
      for (const child of spec.pretokenizers ?? []) {
        const res = applyPreTokenizer(cur, child, splitSeen);
        cur = res.pieces;
        bl = bl || res.appliedByteLevel;
        splitSeen = splitSeen || res.didSplit;
      }
      return { pieces: cur, appliedByteLevel: bl, didSplit: splitSeen };
    }
    case "Split": {
      const out: string[] = [];
      let re: RegExp | null = null;
      if (spec.pattern?.Regex) {
        re = compileSafeRegex(spec.pattern.Regex);
      } else if (spec.pattern?.String) {
        re = new RegExp(escapeRegExp(spec.pattern.String), "gu");
      }
      if (!re) return { pieces, appliedByteLevel: false, didSplit: hadSplit };
      for (const p of pieces) {
        out.push(
          ...splitWithRegexBehavior(
            p,
            re,
            spec.behavior ?? "Isolated",
            Boolean(spec.invert),
          ),
        );
      }
      return {
        pieces: out.filter(Boolean),
        appliedByteLevel: false,
        didSplit: true,
      };
    }
    case "Digits": {
      const re = spec.individual_digits ? /\d/gu : /\d+/gu;
      const out: string[] = [];
      for (const p of pieces) {
        out.push(...splitWithRegexBehavior(p, re, "Isolated", false));
      }
      return {
        pieces: out.filter(Boolean),
        appliedByteLevel: false,
        didSplit: true,
      };
    }
    case "Whitespace":
    case "WhitespaceSplit": {
      const out: string[] = [];
      for (const p of pieces) {
        out.push(...p.split(/\s+/).filter(Boolean));
      }
      return { pieces: out, appliedByteLevel: false, didSplit: true };
    }
    case "Punctuation": {
      const out: string[] = [];
      for (const p of pieces) {
        out.push(...splitWithRegexBehavior(p, /\p{P}/gu, "Isolated", false));
      }
      return {
        pieces: out.filter(Boolean),
        appliedByteLevel: false,
        didSplit: true,
      };
    }
    case "Metaspace": {
      const repl = spec.replacement ?? "\u2581";
      const scheme = spec.prepend_scheme ?? "always";
      const splitRe = repl
        ? new RegExp(`(?=${escapeRegExp(repl)})`, "u")
        : null;
      const out: string[] = [];
      for (let i = 0; i < pieces.length; i++) {
        let p = pieces[i]!.replace(/ /g, repl);
        if (
          repl &&
          (scheme === "always" || (scheme === "first" && i === 0)) &&
          !p.startsWith(repl)
        ) {
          p = `${repl}${p}`;
        }
        // Split at escaped metaspace boundaries keeping leading metaspace on each piece
        const segs = splitRe ? p.split(splitRe).filter(Boolean) : p ? [p] : [];
        out.push(...segs);
      }
      return { pieces: out, appliedByteLevel: false, didSplit: true };
    }
    case "ByteLevel": {
      const prefixed = pieces.map((p, idx) =>
        spec.add_prefix_space && idx === 0 && !p.startsWith(" ") ? ` ${p}` : p,
      );
      if (!hadSplit && spec.use_regex !== false) {
        const splitOut: string[] = [];
        for (const p of prefixed) {
          const matched = p.match(DEFAULT_PRETOKENIZE_RE);
          if (matched) splitOut.push(...matched);
          else if (p) splitOut.push(p);
        }
        return { pieces: splitOut, appliedByteLevel: true, didSplit: true };
      }
      return { pieces: prefixed, appliedByteLevel: true, didSplit: hadSplit };
    }
    default:
      return { pieces, appliedByteLevel: false, didSplit: hadSplit };
  }
}

function splitAddedTokens(
  text: string,
  added: ReadonlyArray<{ content: string; id: number }>,
): Array<{ text: string; specialId?: number }> {
  if (!text || added.length === 0) return [{ text }];
  const escaped = added.map((a) => escapeRegExp(a.content)).join("|");
  if (!escaped) return [{ text }];
  const lookup = new Map(added.map((a) => [a.content, a.id]));
  const re = new RegExp(`(${escaped})`, "g");
  const out: Array<{ text: string; specialId?: number }> = [];
  let cursor = 0;
  for (const m of text.matchAll(re)) {
    const idx = m.index ?? 0;
    if (idx > cursor) out.push({ text: text.slice(cursor, idx) });
    const token = m[0];
    out.push({ text: token, specialId: lookup.get(token) });
    cursor = idx + token.length;
  }
  if (cursor < text.length) out.push({ text: text.slice(cursor) });
  return out;
}

export class HfBpeTokenizer {
  readonly name: string;
  readonly modelType: "bpe" | "unigram";
  private readonly vocab: Map<string, number>;
  private readonly unigramScores: Map<string, number>;
  private readonly maxUnigramPieceLen: number;
  private readonly mergeRanks: Map<string, number>;
  private readonly cache = new Map<string, string[]>();
  private readonly byteLevel: boolean;
  private readonly byteFallback: boolean;
  private readonly unkId: number;
  private readonly normalizer?: HfNormalizerSpec | null;
  private readonly preTokenizer?: HfPreTokenizerSpec | null;
  private readonly addedTokens: Array<{ content: string; id: number }>;

  constructor(
    name: string,
    json: HfTokenizerJson,
    options?: { byteLevel?: boolean },
  ) {
    this.name = name;
    this.normalizer = json?.normalizer;
    this.preTokenizer = json?.pre_tokenizer;
    this.vocab = new Map();
    this.unigramScores = new Map();
    this.mergeRanks = new Map();

    const isUnigram =
      json?.model?.type?.toLowerCase() === "unigram" ||
      Array.isArray(json?.model?.vocab);
    this.modelType = isUnigram ? "unigram" : "bpe";

    let maxLen = 1;
    if (isUnigram && Array.isArray(json?.model?.vocab)) {
      const list = json.model.vocab;
      for (let id = 0; id < list.length; id++) {
        const entry = list[id];
        if (!Array.isArray(entry) || typeof entry[0] !== "string") continue;
        const piece = entry[0];
        const score = typeof entry[1] === "number" ? entry[1] : -10;
        this.vocab.set(piece, id);
        this.unigramScores.set(piece, score);
        if (piece.length > maxLen) maxLen = piece.length;
      }
    } else if (
      json?.model?.vocab &&
      typeof json.model.vocab === "object" &&
      !Array.isArray(json.model.vocab)
    ) {
      for (const [tok, id] of Object.entries(json.model.vocab)) {
        if (typeof id === "number" && Number.isInteger(id) && id >= 0) {
          this.vocab.set(tok, id);
        }
      }
    }
    this.maxUnigramPieceLen = Math.min(64, maxLen);

    const rawMerges = Array.isArray(json?.model?.merges)
      ? json.model.merges
      : [];
    for (let i = 0; i < rawMerges.length; i++) {
      const m = rawMerges[i];
      let key = "";
      if (
        Array.isArray(m) &&
        typeof m[0] === "string" &&
        typeof m[1] === "string"
      ) {
        key = `${m[0]}\u0000${m[1]}`;
      } else if (typeof m === "string") {
        const idx = m.indexOf(" ");
        if (idx > 0) key = `${m.slice(0, idx)}\u0000${m.slice(idx + 1)}`;
      }
      if (key) this.mergeRanks.set(key, i);
    }

    this.addedTokens = (json?.added_tokens ?? [])
      .filter(
        (t) =>
          typeof t.content === "string" &&
          t.content.length > 0 &&
          typeof t.id === "number",
      )
      .sort((a, b) => b.content.length - a.content.length)
      .map((t) => ({ content: t.content, id: t.id }));

    this.byteLevel =
      options?.byteLevel ??
      (!isUnigram && (this.vocab.has("Ġ") || this.vocab.has("Ċ")));
    this.byteFallback = Boolean(json?.model?.byte_fallback);
    this.unkId =
      json?.model?.unk_id ??
      this.vocab.get("<unk>") ??
      this.vocab.get("[UNK]") ??
      this.vocab.get("<|endoftext|>") ??
      0;
  }

  private toByteLevelWord(piece: string): string {
    if (!this.byteLevel) return piece;
    const bytes = UTF8_ENCODER.encode(piece);
    let out = "";
    for (let i = 0; i < bytes.length; i++) {
      out += BYTE_TO_UNICODE.get(bytes[i]!) ?? "";
    }
    return out;
  }

  private encodeUnigramViterbi(piece: string): number[] {
    const n = piece.length;
    if (n === 0) return [];
    const dp = new Array<number>(n + 1).fill(Number.NEGATIVE_INFINITY);
    const back = new Array<number>(n + 1).fill(0);
    const tokId = new Array<number>(n + 1).fill(this.unkId);
    dp[0] = 0;

    for (let i = 0; i < n; i++) {
      if (!Number.isFinite(dp[i]!)) continue;
      let matchedAny = false;
      const limit = Math.min(n, i + this.maxUnigramPieceLen);
      for (let j = i + 1; j <= limit; j++) {
        const sub = piece.slice(i, j);
        const score = this.unigramScores.get(sub);
        if (score !== undefined) {
          matchedAny = true;
          const cand = dp[i]! + score;
          if (cand > dp[j]!) {
            dp[j] = cand;
            back[j] = i;
            tokId[j] = this.vocab.get(sub) ?? this.unkId;
          }
        }
      }
      if (!matchedAny) {
        const ch = piece[i]!;
        const cand = dp[i]! - 25;
        if (cand > dp[i + 1]!) {
          dp[i + 1] = cand;
          back[i + 1] = i;
          tokId[i + 1] = this.vocab.get(ch) ?? this.unkId;
        }
      }
    }

    const ids: number[] = [];
    let cur = n;
    while (cur > 0) {
      const prev = back[cur]!;
      const id = tokId[cur]!;
      if (id === this.unkId && this.byteFallback) {
        const seg = piece.slice(prev, cur);
        const bytes = UTF8_ENCODER.encode(seg);
        // Push in reverse order so the final `ids.reverse()` restores original UTF-8 byte order
        for (let k = bytes.length - 1; k >= 0; k--) {
          const b = bytes[k]!;
          const hexTok = `<0x${b.toString(16).toUpperCase().padStart(2, "0")}>`;
          ids.push(this.vocab.get(hexTok) ?? this.unkId);
        }
      } else {
        ids.push(id);
      }
      cur = prev;
    }
    ids.reverse();
    return ids;
  }

  private bpe(token: string): string[] {
    const hit = this.cache.get(token);
    if (hit) return hit;

    let word = Array.from(token);
    if (word.length <= 1) {
      if (this.cache.size < 20_000) {
        this.cache.set(token, word);
      }
      return word;
    }

    while (word.length > 1) {
      let bestRank = Number.POSITIVE_INFINITY;
      let bestPairA = "";
      let bestPairB = "";
      for (let i = 0; i < word.length - 1; i++) {
        const a = word[i]!;
        const b = word[i + 1]!;
        const rank = this.mergeRanks.get(`${a}\u0000${b}`);
        if (rank !== undefined && rank < bestRank) {
          bestRank = rank;
          bestPairA = a;
          bestPairB = b;
        }
      }
      if (!Number.isFinite(bestRank)) break;

      const next: string[] = [];
      let i = 0;
      while (i < word.length) {
        if (
          i < word.length - 1 &&
          word[i] === bestPairA &&
          word[i + 1] === bestPairB
        ) {
          next.push(bestPairA + bestPairB);
          i += 2;
        } else {
          next.push(word[i]!);
          i += 1;
        }
      }
      word = next;
    }

    if (this.cache.size < 20_000) {
      this.cache.set(token, word);
    }
    return word;
  }

  encode(text: string): number[] {
    if (!text) return [];
    const segments = splitAddedTokens(text, this.addedTokens);
    const ids: number[] = [];

    for (const seg of segments) {
      if (seg.specialId !== undefined) {
        ids.push(seg.specialId);
        continue;
      }
      const normalized = applyNormalizer(seg.text, this.normalizer);
      if (!normalized) continue;

      let pieces: string[];
      if (this.preTokenizer) {
        pieces = applyPreTokenizer([normalized], this.preTokenizer).pieces;
      } else if (this.modelType === "unigram") {
        const replaced = normalized.replace(/ /g, "\u2581");
        pieces = [
          replaced.startsWith("\u2581") ? replaced : `\u2581${replaced}`,
        ];
      } else {
        pieces = normalized.match(DEFAULT_PRETOKENIZE_RE) ?? [normalized];
      }

      if (this.modelType === "unigram") {
        for (const piece of pieces) {
          ids.push(...this.encodeUnigramViterbi(piece));
        }
        continue;
      }

      for (const piece of pieces) {
        const encoded = this.toByteLevelWord(piece);
        // Only slice extreme pathological single tokens (>4096 glyphs) so normal
        // identifiers/prose never break valid cross-boundary BPE merges.
        const chunks: string[] = [];
        if (encoded.length <= 4096) {
          chunks.push(encoded);
        } else {
          const glyphs = Array.from(encoded);
          for (let off = 0; off < glyphs.length; off += 4096) {
            chunks.push(glyphs.slice(off, off + 4096).join(""));
          }
        }
        for (const chunk of chunks) {
          const tokens = this.bpe(chunk);
          for (const tok of tokens) {
            const id = this.vocab.get(tok);
            if (id !== undefined) {
              ids.push(id);
            } else if (this.byteFallback) {
              const bytes = UTF8_ENCODER.encode(tok);
              for (const b of bytes) {
                const hexTok = `<0x${b.toString(16).toUpperCase().padStart(2, "0")}>`;
                ids.push(this.vocab.get(hexTok) ?? this.unkId);
              }
            } else {
              for (const ch of Array.from(tok)) {
                ids.push(this.vocab.get(ch) ?? this.unkId);
              }
            }
          }
        }
      }
    }
    return ids;
  }

  countTokens(text: string): number {
    return this.encode(text).length;
  }
}
