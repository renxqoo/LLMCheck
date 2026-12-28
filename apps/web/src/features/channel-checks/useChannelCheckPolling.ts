import { useEffect, useRef, useState } from "react";
import type { ChannelReport } from "@llmcheck/spec";
import { ApiError, api, type ChannelCheckSummary } from "../../api/index.ts";
import { useI18n } from "../../shared/i18n/index.tsx";
import { toErrorMessage } from "../../shared/utils/errors.ts";

const INITIAL_POLL_DELAY_MS = 900;
const POLL_INTERVAL_MS = 1800;

export interface UseChannelCheckPollingResult {
  report: ChannelReport | undefined;
  recent: ChannelCheckSummary[];
  setReport: React.Dispatch<React.SetStateAction<ChannelReport | undefined>>;
  setRecent: React.Dispatch<React.SetStateAction<ChannelCheckSummary[]>>;
  active: boolean;
}

export function useChannelCheckPolling(
  onError: (message: string) => void,
): UseChannelCheckPollingResult {
  const { t } = useI18n();
  const [report, setReport] = useState<ChannelReport>();
  const [recent, setRecent] = useState<ChannelCheckSummary[]>([]);

  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const tRef = useRef(t);
  tRef.current = t;

  const currentId = report?.id;
  const active = report?.status === "running";

  useEffect(() => {
    let live = true;
    const ac = new AbortController();
    void api
      .checkList(ac.signal)
      .then(async ({ checks }) => {
        if (!live) return;
        setRecent(checks);
        if (checks[0]) {
          const latest = await api.checkGet(checks[0].id, ac.signal);
          if (live) {
            setReport((prev) => prev ?? latest);
          }
        }
      })
      .catch((err) => {
        if (live && !(err instanceof Error && err.name === "AbortError")) {
          onErrorRef.current(toErrorMessage(err));
        }
      });
    return () => {
      live = false;
      ac.abort();
    };
  }, []);

  useEffect(() => {
    if (!currentId || !active) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const poll = async () => {
      try {
        const next = await api.checkGet(currentId);
        if (!live) return;
        setReport((prev) =>
          prev?.id === next.id && prev.status === "running" ? next : prev,
        );
        if (next.status !== "running") {
          setRecent((prev) =>
            prev.map((c) =>
              c.id === next.id ? { ...c, status: next.status } : c,
            ),
          );
          return;
        }
      } catch (err) {
        if (!live) return;
        if (err instanceof ApiError && err.status === 404) {
          setReport(undefined);
          setRecent((prev) => prev.filter((c) => c.id !== currentId));
          onErrorRef.current(
            tRef.current(
              "该验收批次已过期，单次运行记录仍保留在「运行与取证」中。",
              "Batch expired; individual run records remain available in Runs & Evidence.",
            ),
          );
          return;
        }
        onErrorRef.current(toErrorMessage(err));
      }
      if (live) {
        timer = setTimeout(() => void poll(), POLL_INTERVAL_MS);
      }
    };

    timer = setTimeout(() => void poll(), INITIAL_POLL_DELAY_MS);
    return () => {
      live = false;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    };
  }, [currentId, active]);

  return {
    report,
    recent,
    setReport,
    setRecent,
    active,
  };
}
