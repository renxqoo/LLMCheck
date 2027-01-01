import type { MonitorCreateInput } from "@llmcheck/spec";
import { runModelBatch } from "../../shared/utils/modelBatch.ts";
import { toErrorMessage } from "../../shared/utils/errors.ts";

export type MonitorTask = Pick<MonitorCreateInput, "name" | "model">;

function shorten(value: string, max: number): string {
  if (value.length <= max) return value;
  return value.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

export function planMonitors(
  prefix: string,
  models: readonly string[],
): MonitorTask[] {
  if (models.length === 1) return [{ name: prefix, model: models[0]! }];
  const used = new Set<string>();
  return models.map((model) => {
    const separator = " · ";
    const room = 64 - separator.length;
    const base = shorten(
      prefix,
      room - Math.min(Math.floor(room / 2), model.length),
    );
    const label = base + separator + shorten(model, room - base.length);
    let name = label;
    // Distinct gateway IDs can have an identical prefix after truncation.
    for (let i = 2; used.has(name); i++) {
      const suffix = " #" + i;
      name = shorten(label, 64 - suffix.length) + suffix;
    }
    used.add(name);
    return { model, name };
  });
}

export async function createMonitors(
  tasks: readonly MonitorTask[],
  settings: Omit<MonitorCreateInput, "name" | "model">,
  create: (input: MonitorCreateInput) => Promise<unknown>,
  batchConcurrency: number,
) {
  const names = new Map(tasks.map((task) => [task.model, task.name]));
  const errors = new Map<string, string>();
  await runModelBatch(
    [...names.keys()],
    (model) => create({ ...settings, model, name: names.get(model)! }),
    (model, result) => {
      if (result.status === "rejected")
        errors.set(model, toErrorMessage(result.reason));
    },
    { concurrency: batchConcurrency },
  );
  // Preserve both order and the original names across a partial retry.
  return tasks
    .filter((task) => errors.has(task.model))
    .map(({ model, name }) => ({ model, name, error: errors.get(model)! }));
}
