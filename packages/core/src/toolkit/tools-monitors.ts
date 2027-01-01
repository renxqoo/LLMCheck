import { defineTool, type AnyLocalTool } from "@renxqoo/toolkit";
import { MonitorCreateInputSchema } from "@llmcheck/spec";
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
    input: MonitorCreateInputSchema.pick({
      name: true,
      model: true,
      protocol: true,
      mode: true,
      intervalSec: true,
      concurrency: true,
      preset: true,
      driftAlertThreshold: true,
    }).extend({
      target: MonitorCreateInputSchema.shape.targetName,
      testSet: MonitorCreateInputSchema.shape.testSetName.describe(
        "Optional saved TestSet name",
      ),
    }),
    run: (_ctx, { target, testSet, ...settings }) => {
      const monitor = engine.createMonitor({
        ...settings,
        targetName: target,
        testSetName: testSet,
        enabled: true,
        webhooks: [],
        consecutiveFailureThreshold: 2,
      });
      return { data: { monitor } };
    },
  });

  return [monitorListTool, monitorAddTool] as AnyLocalTool[];
}
