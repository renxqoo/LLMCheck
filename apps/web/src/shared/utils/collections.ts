export interface ToggleItemOptions {
  /** Minimum number of items to retain when attempting to remove an existing entry. Defaults to 0. */
  min?: number;
}

export function toggleItem<T>(
  list: readonly T[],
  item: T,
  opts?: ToggleItemOptions,
): T[] {
  const min = opts?.min ?? 0;
  if (list.includes(item)) {
    return list.length > min ? list.filter((x) => x !== item) : [...list];
  }
  return [...list, item];
}

export function parseCsvModels(modelsText: string): string[] {
  return [
    ...new Set(
      modelsText
        .split(/[,，\n]+/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
}

/** Toggle only the visible models, retaining manual entries and hidden selections. */
export function toggleModelGroup(
  selected: readonly string[],
  visible: readonly string[],
): string[] {
  const current = new Set(selected);
  const remove = visible.every((m) => current.has(m));
  for (const model of visible) {
    if (remove) current.delete(model);
    else current.add(model);
  }
  return [...current];
}
