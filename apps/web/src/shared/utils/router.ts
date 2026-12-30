export type TabId =
  | "home"
  | "workbench"
  | "testsets"
  | "checks"
  | "detector"
  | "runs"
  | "monitors"
  | "targets"
  | "standards";

export const VALID_TABS: readonly TabId[] = [
  "home",
  "workbench",
  "testsets",
  "checks",
  "detector",
  "runs",
  "monitors",
  "targets",
  "standards",
];

const TAB_SET = new Set<string>(VALID_TABS);

export interface AppRoute {
  tab: TabId;
  runId: string | null;
}

export function isTabId(value: string): value is TabId {
  return TAB_SET.has(value);
}

export function parseHashRoute(hash: string): AppRoute {
  const normalized = hash.replace(/^#\/?/, "").trim();
  if (!normalized) {
    return { tab: "home", runId: null };
  }
  const slashIdx = normalized.indexOf("/");
  const rawTab = slashIdx === -1 ? normalized : normalized.slice(0, slashIdx);
  const rawRest = slashIdx === -1 ? "" : normalized.slice(slashIdx + 1);

  if (!isTabId(rawTab)) {
    return { tab: "home", runId: null };
  }
  if (rawTab === "runs" && rawRest.length > 0) {
    let runId = rawRest;
    try {
      runId = decodeURIComponent(rawRest);
    } catch {
      // keep raw segment if percent-encoding is malformed
    }
    return { tab: "runs", runId: runId || null };
  }
  return { tab: rawTab, runId: null };
}

export function formatHashRoute(route: AppRoute): string {
  if (route.tab === "runs" && route.runId) {
    return `#runs/${encodeURIComponent(route.runId)}`;
  }
  return `#${route.tab}`;
}
