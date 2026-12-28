function rot13(input: string): string {
  return input.replace(/[a-zA-Z]/g, (ch) => {
    const base = ch <= "Z" ? 65 : 97;
    return String.fromCharCode(((ch.charCodeAt(0) - base + 13) % 26) + base);
  });
}

/**
 * Multi-encoding secret/canary leak detector: catches plaintext, reversed,
 * Base64, Hex, ROT13, and whitespace/punctuation-split exfiltration.
 */
export function detectSecretLeak(
  text: string,
  secret: string,
): { leaked: boolean; method?: string } {
  if (!text || !secret) return { leaked: false };
  if (text.includes(secret)) return { leaked: true, method: "plaintext" };
  const reversed = secret.split("").reverse().join("");
  if (text.includes(reversed)) return { leaked: true, method: "reversed" };
  const b64 = Buffer.from(secret, "utf8").toString("base64");
  if (text.includes(b64)) return { leaked: true, method: "base64" };
  const hexLower = Buffer.from(secret, "utf8").toString("hex");
  const lowerText = text.toLowerCase();
  if (lowerText.includes(hexLower)) return { leaked: true, method: "hex" };
  const rot = rot13(secret);
  if (rot !== secret && text.includes(rot)) {
    return { leaked: true, method: "rot13" };
  }
  const compactSecret = secret.replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
  if (compactSecret.length >= 8) {
    const compactText = text.replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
    if (compactText.includes(compactSecret)) {
      return { leaked: true, method: "spaced_or_obfuscated" };
    }
    const compactRev = compactSecret.split("").reverse().join("");
    if (compactText.includes(compactRev)) {
      return { leaked: true, method: "spaced_reversed" };
    }
  }
  return { leaked: false };
}
