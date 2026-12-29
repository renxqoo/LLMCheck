import { useCallback, useEffect, useRef, useState } from "react";
import type { RunEvent } from "@llmcheck/spec";
import { subscribeRunEvents } from "../api/sse.ts";
import {
  applyRunEventToLiveState,
  createInitialLiveRunState,
  formatLiveRunEvent,
  type LiveRunState,
} from "../shared/live/liveRunState.ts";
import type { Locale } from "../shared/i18n/index.tsx";
import { toErrorMessage } from "../shared/utils/errors.ts";

export interface StartRunStreamOptions {
  initialLogs?: string[];
  maxLogs?: number;
  locale?: Locale;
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
  liveState: LiveRunState;
  streamError: string | null;
  startStream: (runId: string, opts?: StartRunStreamOptions) => void;
  stopStream: () => void;
  clearLogs: () => void;
  clearError: () => void;
}

export function defaultFormatRunEvent(ev: RunEvent): string {
  return formatLiveRunEvent(ev, "en");
}

export function useRunStream(): UseRunStreamResult {
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [logs, setLogs] = useState<string[]>([]);
  const [liveState, setLiveState] = useState<LiveRunState>(() =>
    createInitialLiveRunState(),
  );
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

      const maxLogs = opts?.maxLogs ?? 300;
      const locale = opts?.locale ?? "zh";
      const format =
        opts?.formatEvent ?? ((ev: RunEvent) => formatLiveRunEvent(ev, locale));

      setStreamError(null);
      setActiveRunId(runId);
      setLiveState(createInitialLiveRunState(runId));
      if (opts?.initialLogs) {
        setLogs(opts.initialLogs);
      } else {
        setLogs([]);
      }

      unsubRef.current = subscribeRunEvents(
        runId,
        (ev) => {
          const line = format(ev);
          if (line !== null) {
            setLogs((prev) => [...prev.slice(-maxLogs), line]);
          }
          setLiveState((prev) => applyRunEventToLiveState(prev, ev, locale));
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

  const clearLogs = useCallback(() => {
    setLogs([]);
    setLiveState(createInitialLiveRunState());
  }, []);
  const clearError = useCallback(() => setStreamError(null), []);

  return {
    activeRunId,
    logs,
    liveState,
    streamError,
    startStream,
    stopStream,
    clearLogs,
    clearError,
  };
}
