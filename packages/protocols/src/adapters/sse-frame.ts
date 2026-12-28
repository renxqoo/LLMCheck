import { parseJsonObject } from "../json.ts";

const failureEvents = new Set([
  "error",
  "response.error",
  "response.cancelled",
  "response.canceled",
]);

export function readSseFrame(
  frame: { event?: string; data: string; isComment: boolean },
  violations: string[],
) {
  if (frame.isComment) return {};
  const text = frame.data.trim();
  const payload = text && text !== "[DONE]" ? parseJsonObject(text) : null;
  if (
    failureEvents.has(frame.event ?? "") ||
    (typeof payload?.type === "string" && failureEvents.has(payload.type)) ||
    payload?.error ||
    (frame.event === "response.failed" &&
      (!payload || (payload.type && payload.type !== "response.failed")))
  ) {
    violations.push("Received an error event in SSE stream");
    return {
      error: payload?.error || payload || { message: text || "SSE error" },
    };
  }
  return { payload };
}
