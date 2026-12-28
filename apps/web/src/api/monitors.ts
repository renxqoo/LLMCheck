import type {
  MonitorCreateInput,
  MonitorHeatmap,
  MonitorHeatmapRange,
  MonitorRecord,
  MonitorTick,
} from "@llmcheck/spec";
import { reqJson } from "./client.ts";

export const monitorsApi = {
  listMonitors: (signal?: AbortSignal) =>
    reqJson<{ monitors: MonitorRecord[] }>(
      "/api/monitors",
      signal ? { signal } : undefined,
    ),

  addMonitor: (
    input: MonitorCreateInput,
    unique = false,
    signal?: AbortSignal,
  ) =>
    reqJson<{ monitor: MonitorRecord }>(
      unique ? "/api/monitors?unique=true" : "/api/monitors",
      {
        method: "POST",
        body: JSON.stringify(input),
        ...(signal ? { signal } : {}),
      },
    ),

  deleteMonitor: (id: string, signal?: AbortSignal) =>
    reqJson<{ removed: boolean }>(`/api/monitors/${encodeURIComponent(id)}`, {
      method: "DELETE",
      ...(signal ? { signal } : {}),
    }),

  tickMonitor: (id: string, signal?: AbortSignal) =>
    reqJson<{ tick: MonitorTick }>(
      `/api/monitors/${encodeURIComponent(id)}/tick`,
      {
        method: "POST",
        ...(signal ? { signal } : {}),
      },
    ),

  heatmap: (id: string, range: MonitorHeatmapRange, signal?: AbortSignal) =>
    reqJson<{ heatmap: MonitorHeatmap }>(
      `/api/monitors/${encodeURIComponent(id)}/heatmap?range=${encodeURIComponent(range)}`,
      signal ? { signal } : undefined,
    ),
};
