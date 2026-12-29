import { defineTool, type AnyLocalTool } from "@renxqoo/toolkit";
import { z } from "zod";
import {
  MonitorModeSchema,
  PresetIdSchema,
  ProtocolIdSchema,
} from "@llmcheck/spec";
import type { RelayAuditEngine } from "../engine.ts";

export function createMonitorTools(engine: RelayAuditEngine): AnyLocalTool[] {
  const monitorListTool = defineTool({
    name: "monitor.list",
    group: "monitor",
    description: "List scheduled relay SLA monitors",
    policy: { mode: "read" },
    run: () => {
      const monitors = engine.listMonitors();
      return { data: { monitors }, meta: { count: monitors.length } };
    },
  });

  const monitorAddTool = defineTool({
    name: "monitor.add",
    group: "monitor",
    description:
      "Create a recurring SLA availability or full-blood drift monitor for a saved target",
    policy: { mode: "write", confirmation: "none" },
    input: z.object({
      name: z.string().min(1),
      target: z.string().min(1),
      model: z.string().min(1),
      protocol: ProtocolIdSchema.default("openai-chat"),
      mode: MonitorModeSchema.default("availability"),
      intervalSec: z.number().int().min(15).max(86_400).default(300),
      preset: PresetIdSchema.default("smoke"),
      testSet: z.string().optional().describe("Optional saved TestSet name/ID"),
      driftAlertThreshold: z.number().min(0).max(100).default(75),
    }),
    run: (_ctx, input) => {
      const monitor = engine.createMonitor({
        name: input.name,
        targetName: input.target,
        model: input.model,
        protocol: input.protocol,
        mode: input.mode,
        intervalSec: input.intervalSec,
        preset: input.preset,
        ...(input.testSet ? { testSetName: input.testSet } : {}),
        enabled: true,
        webhooks: [],
        consecutiveFailureThreshold: 2,
        driftAlertThreshold: input.driftAlertThreshold,
      });
      return { data: { monitor } };
    },
  });

  return [monitorListTool, monitorAddTool] as AnyLocalTool[];
}
