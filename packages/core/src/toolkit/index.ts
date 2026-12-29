import {
  createRuntime,
  type AnyLocalTool,
  type ToolRuntime,
} from "@renxqoo/toolkit";
import type { RelayAuditEngine } from "../engine.ts";
import type { CreateToolkitOptions } from "./shared.ts";
import { createDetectorTools } from "./tools-detector.ts";
import { createFingerprintTools } from "./tools-fingerprint.ts";
import { createMonitorTools } from "./tools-monitors.ts";
import { createRunTools } from "./tools-runs.ts";
import { createSystemTools } from "./tools-system.ts";
import { createTargetTools } from "./tools-targets.ts";
import { createTestSetTools } from "./tools-testsets.ts";

export type { CreateToolkitOptions } from "./shared.ts";
export {
  createDetectorTools,
  createFingerprintTools,
  createMonitorTools,
  createRunTools,
  createSystemTools,
  createTargetTools,
  createTestSetTools,
};

export function createLLMCheckTools(
  engine: RelayAuditEngine,
  options: CreateToolkitOptions = {},
): AnyLocalTool[] {
  return [
    ...createSystemTools(engine),
    ...createTargetTools(engine, options),
    ...createTestSetTools(engine, options),
    ...createRunTools(engine, options),
    ...createDetectorTools(engine, options),
    ...createFingerprintTools(engine, options),
    ...createMonitorTools(engine),
  ];
}

export function createLLMCheckRuntime(
  engine: RelayAuditEngine,
  options: CreateToolkitOptions = {},
): ToolRuntime {
  return createRuntime({
    tools: createLLMCheckTools(engine, options),
  });
}
