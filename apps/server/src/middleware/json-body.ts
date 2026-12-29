import type { Context } from "hono";
import { LLMCheckError } from "@llmcheck/spec";

export const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;
export const MAX_LARGE_JSON_BODY_BYTES = 12 * 1024 * 1024;

async function readStreamTextWithByteLimit(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<string> {
  if (!body) {
    return "";
  }

  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = body.getReader();
  } catch {
    throw new LLMCheckError(
      "VALIDATION_ERROR",
      "Failed to read JSON request body",
    );
  }

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader
          .cancel("Request body size limit exceeded")
          .catch(() => undefined);
        throw new LLMCheckError(
          "VALIDATION_ERROR",
          `Request body exceeds ${maxBytes} byte limit`,
        );
      }
      chunks.push(value);
    }
  } catch (err) {
    if (err instanceof LLMCheckError) {
      throw err;
    }
    throw new LLMCheckError(
      "VALIDATION_ERROR",
      "Failed to read JSON request body",
    );
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Stream may already be released after cancel
    }
  }

  if (chunks.length === 0) {
    return "";
  }
  if (chunks.length === 1) {
    return new TextDecoder("utf-8").decode(chunks[0]);
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(merged);
}

export async function parseJsonObject(
  c: Context,
  opts?: { readonly maxBytes?: number },
): Promise<Record<string, unknown>> {
  const maxBytes = opts?.maxBytes ?? MAX_JSON_BODY_BYTES;
  const ct = (c.req.header("content-type") ?? "").toLowerCase();
  const mime = ct.split(";")[0]?.trim() ?? "";
  if (mime !== "application/json") {
    throw new LLMCheckError(
      "VALIDATION_ERROR",
      "Content-Type must be application/json",
    );
  }

  const rawCl = c.req.header("content-length");
  if (rawCl !== undefined) {
    const cl = Number(rawCl);
    if (Number.isFinite(cl) && cl > maxBytes) {
      throw new LLMCheckError(
        "VALIDATION_ERROR",
        `Request body exceeds ${maxBytes} byte limit`,
      );
    }
  }

  const rawText = await readStreamTextWithByteLimit(c.req.raw.body, maxBytes);

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new LLMCheckError("VALIDATION_ERROR", "Malformed JSON request body");
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new LLMCheckError(
      "VALIDATION_ERROR",
      "Request body must be a JSON object",
    );
  }

  return parsed as Record<string, unknown>;
}
