import type {
  DetectorBatchRequest,
  SequenceDetectorAnalysis,
} from "@llmcheck/spec";
import { ApiError, authHeaders } from "./client.ts";
import type { DetectorEnrollResponse } from "./detector.ts";
import { parseSseErrorData, readSseFrames } from "./sse.ts";

interface ResultByKind {
  check: { analysis: SequenceDetectorAnalysis };
  enroll: DetectorEnrollResponse;
}

// Do not reconnect this POST. Replaying a batch would pay for the same probes twice.
export async function runDetectorBatch<T extends DetectorBatchRequest>(
  batch: T,
  {
    signal,
    onStart,
    onResult,
  }: {
    signal: AbortSignal;
    onStart: (model: string) => void;
    onResult: (
      model: string,
      result: PromiseSettledResult<ResultByKind[T["kind"]]>,
    ) => void;
  },
) {
  if (signal.aborted) return;
  const pending = new Set(
    batch.models.map((item) =>
      typeof item === "string" ? item : item.modelId,
    ),
  );
  try {
    const response = await fetch("/api/detector/batch", {
      method: "POST",
      headers: authHeaders({
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      }),
      body: JSON.stringify(batch),
      signal,
    });
    if (!response.ok || !response.body) {
      const { message, code } = parseSseErrorData(await response.text());
      throw new ApiError(message, response.status, { code });
    }
    for await (const frame of readSseFrames(response.body)) {
      if (signal.aborted) return;
      const { model, value, status, error } = JSON.parse(frame.data);
      if (!pending.has(model)) continue;
      if (frame.event === "running") {
        onStart(model);
      } else if (frame.event === "result" || frame.event === "failed") {
        if (frame.event === "result" && !value)
          throw new Error("Invalid detector result");
        const result: PromiseSettledResult<ResultByKind[T["kind"]]> =
          frame.event === "result"
            ? { status: "fulfilled", value }
            : {
                status: "rejected",
                reason: new ApiError(error.message, status, {
                  code: error.code,
                  details: error.details,
                }),
              };
        pending.delete(model);
        onResult(model, result);
      }
    }
    if (pending.size)
      throw new Error("Detector stream ended before completion");
  } catch (reason) {
    if (!signal.aborted)
      for (const model of pending)
        onResult(model, { status: "rejected", reason });
  }
}
