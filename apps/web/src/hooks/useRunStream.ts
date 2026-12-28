import { useCallback, useEffect, useRef, useState } from "react";
import type { RunEvent } from "@llmcheck/spec";
import { subscribeRunEvents } from "../api/sse.ts";
import { toErrorMessage } from "../shared/utils/errors.ts";

export interface StartRunStreamOptions {
  initialLogs?: string[];
  maxLogs?: number;
  formatEvent?: (ev: RunEvent) => string | null;
  onEvent?: (ev: RunEvent) => void;
  onCompleted?: (
    runId: string,
    ev: Extract<RunEvent, { type: "run.completed" }>,
  ) => void;
  onClose?: () => void;
  onError?: (err: Error) => void;
}

export interface UseRunStreamResult {
  activeRunId: string | null;
  logs: string[];
  streamError: string | null;
  startStream: (runId: string, opts?: StartRunStreamOptions) => void;
  stopStream: () => void;
  clearLogs: () => void;
  clearError: () => void;
}

export function defaultFormatRunEvent(ev: RunEvent): string {
  switch (ev.type) {
    case "case.finished":
      return `[${ev.result.status.toUpperCase()}] ${ev.result.caseId} (${Math.round(ev.result.durationMs)}ms${ev.result.ttftMs ? ` ttft=${Math.round(ev.result.ttftMs)}ms` : ""})`;
    case "step.completed":
      return `  ↳ step ${ev.stepIndex + 1}/${ev.totalSteps}: ${ev.summary}`;
    case "budget.updated":
      return `  $ budget: $${ev.estimatedCostUsd.toFixed(4)} / $${ev.budgetLimitUsd.toFixed(2)} (${ev.totalTokens} tok)`;
    case "run.completed":
      return `■ Completed: ${ev.summary.status.toUpperCase()} — Grade ${ev.summary.scorecard.grade} (${ev.summary.scorecard.overall}/100)`;
    default:
      return ev.type;
  }
}

export function useRunStream(): UseRunStreamResult {
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [logs, setLogs] = useState<string[]>([]);
  const [streamError, setStreamError] = useState<string | null>(null);
  const unsubRef = useRef<(() => void) | null>(null);

  const stopStream = useCallback(() => {
    unsubRef.current?.();
    unsubRef.current = null;
    setActiveRunId(null);
  }, []);

  useEffect(() => {
    return () => {
      unsubRef.current?.();
      unsubRef.current = null;
    };
  }, []);

  const startStream = useCallback(
    (runId: string, opts?: StartRunStreamOptions) => {
      unsubRef.current?.();
      unsubRef.current = null;

      const maxLogs = opts?.maxLogs ?? 200;
      const format = opts?.formatEvent ?? defaultFormatRunEvent;

      setStreamError(null);
      setActiveRunId(runId);
      if (opts?.initialLogs) {
        setLogs(opts.initialLogs);
      }

      unsubRef.current = subscribeRunEvents(
        runId,
        (ev) => {
          const line = format(ev);
          if (line !== null) {
            setLogs((prev) => [...prev.slice(-maxLogs), line]);
          }
          opts?.onEvent?.(ev);
          if (ev.type === "run.completed") {
            setActiveRunId(null);
            unsubRef.current = null;
            opts?.onCompleted?.(runId, ev);
          }
        },
        () => {
          setActiveRunId(null);
          unsubRef.current = null;
          opts?.onClose?.();
        },
        (err) => {
          setStreamError(toErrorMessage(err));
          setActiveRunId(null);
          unsubRef.current = null;
          opts?.onError?.(err);
        },
      );
    },
    [],
  );

  const clearLogs = useCallback(() => setLogs([]), []);
  const clearError = useCallback(() => setStreamError(null), []);

  return {
    activeRunId,
    logs,
    streamError,
    startStream,
    stopStream,
    clearLogs,
    clearError,
  };
}
