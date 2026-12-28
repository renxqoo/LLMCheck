import { encodeTokensExact } from "./counter.ts";

/**
 * Minimal anchor prompt used to cancel constant protocol/chat-template framing
 * when computing orthogonal tokenizer delta vectors.
 */
export const TOKENIZER_ANCHOR_PROBE = "ok";

/**
 * Legacy 3-probe boundary set preserved as the prefix of `EXTENDED_TOKENIZER_PROBES`
 * for backward compatibility with v1 calibrated profiles.
 */
export const TOKENIZER_BOUNDARY_PROBES: readonly string[] = [
  "        function calculateTotal(items_v2) { return items_v2.reduce((a, b) => a + b.price_usd, 0); }",
  "中文分词边界测试：人工智能中转接口稳定性验证🚀✨🧪 202612159876543210",
  "supercalifragilisticexpialidocious___snake_case_identifier_999999999999",
];

/**
 * 12-dimensional orthogonal tokenizer boundary probe suite whose exact delta counts
 * diverge sharply across o200k_base, cl100k_base, Claude, Gemini SentencePiece,
 * and DeepSeek/Qwen vocabularies.
 */
export const EXTENDED_TOKENIZER_PROBES: readonly string[] = [
  ...TOKENIZER_BOUNDARY_PROBES,
  "550e8400-e29b-41d4-a716-446655440000::deadbeefcafebabe0123456789abcdef",
  "Hello, 世界! こんにちは 안녕하세요 👨‍👩‍👧‍👦🏳️‍🌈",
  "SELECT COALESCE(u.email, 'none') FROM audit_logs AS u WHERE u.latency_ms >= 1234.5678;",
  '{"escaped":"line1\\nline2\\t\\"quoted\\"\\\\slash","arr":[100000,200000,300000]}',
  "Привет мир! مرحبا بالعالم 0xFF00AA55 ∑(i=1..n) √(x²+y²)",
  "pub async fn dispatch<T: Send + Sync>(rx: &mut Receiver<Option<Vec<u8>>>) -> Result<(), Box<dyn Error>>",
  "https://api.relay.example.com/v1/chat/completions?api-version=2025-04-01&trace_id=abc_123_XYZ",
  "U2FsdGVkX1+vupppZksvRf5pq5g5XjFRlipRkwB0K1Y96Qsv2Lm+31cmzaAILwyt",
  "魑魅魍魉饕餮氤氲 0102030405060708091011121314151617181920",
];

/**
 * Computes exact reference anchor-subtracted tokenizer delta vectors for an encoding.
 */
export function computeExactTokenizerDeltaVector(
  encoding: "o200k_base" | "cl100k_base",
  formatPrompt: (probe: string) => string = (s) => `${s}\nReply with OK.`,
  probes: readonly string[] = EXTENDED_TOKENIZER_PROBES,
): number[] {
  const anchorCount = encodeTokensExact(
    formatPrompt(TOKENIZER_ANCHOR_PROBE),
    encoding,
  ).length;
  return probes.map(
    (p) => encodeTokensExact(formatPrompt(p), encoding).length - anchorCount,
  );
}
