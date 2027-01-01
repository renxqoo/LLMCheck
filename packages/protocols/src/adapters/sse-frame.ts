import { isProtocolError } from "@llmcheck/spec";
import { asRecord } from "./helpers.ts";
import { parseJsonObject } from "../json.ts";

export function readSseFrame(
  frame: { event?: string; data: string; isComment: boolean },
  violations: string[],
) {
  if (frame.isComment) return {};
  const text = frame.data.trim();
  const payload = text && text !== "[DONE]" ? parseJsonObject(text) : null;
  if (!isProtocolError(payload, frame.event)) return { payload };
  violations.push("Received an error event in SSE stream");
  // Keep the payload so adapters can still collect billed usage on failure.
  return {
    payload,
    error: asRecord(payload?.response)?.error ||
      payload?.error ||
      payload || { message: text || "SSE error" },
  };
}
