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
