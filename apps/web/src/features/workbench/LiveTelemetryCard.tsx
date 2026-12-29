import React from "react";
import type { RunEvent } from "@llmcheck/spec";
import type { Locale } from "../../shared/i18n/index.tsx";
import { LiveExecutionPanel } from "../../shared/live/LiveExecutionPanel.tsx";
import {
  formatLiveRunEvent,
  type LiveRunState,
} from "../../shared/live/liveRunState.ts";

export function formatWorkbenchRunEvent(ev: RunEvent, locale: Locale): string {
  return formatLiveRunEvent(ev, locale);
}

interface LiveTelemetryCardProps {
  activeRunId: string | null;
  liveState: LiveRunState;
  streamError: string | null;
  cancelling?: boolean;
  onCancel?: () => void;
  onOpenReport?: (runId: string) => void;
  onClearLogs: () => void;
  onDismissStreamError: () => void;
  onLaunch?: () => void;
}

export function LiveTelemetryCard({
  activeRunId,
  liveState,
  streamError,
  cancelling,
  onCancel,
  onOpenReport,
  onClearLogs,
  onDismissStreamError,
  onLaunch,
}: LiveTelemetryCardProps) {
  return (
    <LiveExecutionPanel
      state={liveState}
      activeRunId={activeRunId}
      streamError={streamError}
      cancelling={cancelling}
      onCancel={onCancel}
      onOpenReport={onOpenReport}
      onClear={onClearLogs}
      onDismissError={onDismissStreamError}
      onLaunch={onLaunch}
    />
  );
}
