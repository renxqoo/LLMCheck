import type { ChannelCheckInput, ChannelReport } from "@llmcheck/spec";
import { reqJson } from "./client.ts";

export type ChannelCheckSummary = Pick<
  ChannelReport,
  "id" | "status" | "createdAt" | "level" | "testSetName"
>;

export const channelChecksApi = {
  checkPlan: (input: ChannelCheckInput, signal?: AbortSignal) =>
    reqJson<{ runs: number; cases: number; budget: number }>(
      "/api/channel-checks/plan",
      {
        method: "POST",
        body: JSON.stringify(input),
        ...(signal ? { signal } : {}),
      },
    ),

  checkStart: (input: ChannelCheckInput, signal?: AbortSignal) =>
    reqJson<ChannelReport>("/api/channel-checks", {
      method: "POST",
      body: JSON.stringify(input),
      ...(signal ? { signal } : {}),
    }),

  checkList: (signal?: AbortSignal) =>
    reqJson<{ checks: ChannelCheckSummary[] }>(
      "/api/channel-checks",
      signal ? { signal } : undefined,
    ),

  checkGet: (id: string, signal?: AbortSignal) =>
    reqJson<ChannelReport>(
      `/api/channel-checks/${encodeURIComponent(id)}`,
      signal ? { signal } : undefined,
    ),

  checkCancel: (id: string, signal?: AbortSignal) =>
    reqJson<ChannelReport>(
      `/api/channel-checks/${encodeURIComponent(id)}/cancel`,
      {
        method: "POST",
        ...(signal ? { signal } : {}),
      },
    ),
};
