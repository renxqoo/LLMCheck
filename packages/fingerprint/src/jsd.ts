import type { CellDistribution } from "@llmcheck/spec";
import { jensenShannonDivergence, round4 } from "./stats.ts";

export { jensenShannonDivergence } from "./stats.ts";

export function countsToDistribution(
  counts: Record<string, number>,
): CellDistribution {
  const total = Object.values(counts).reduce(
    (acc, n) => acc + (Number.isFinite(n) && n > 0 ? n : 0),
    0,
  );
  if (total <= 0) return {};
  const dist: CellDistribution = Object.create(null);
  for (const [token, count] of Object.entries(counts)) {
    if (Number.isFinite(count) && count > 0) {
      dist[token] = round4(count / total);
    }
  }
  return dist;
}

export function jsdToSimilarity(jsd: number): number {
  const clamped = Number.isFinite(jsd) ? Math.max(0, Math.min(1, jsd)) : 1;
  return round4(1 - Math.sqrt(clamped));
}

function hasPositiveMass(dist: CellDistribution | undefined): boolean {
  if (!dist) return false;
  for (const v of Object.values(dist)) {
    if (Number.isFinite(v) && v > 0) return true;
  }
  return false;
}

export function averageCellJsd(
  observed: Record<string, CellDistribution>,
  reference: Record<string, CellDistribution>,
): { meanJsd: number; comparedCells: number } {
  let sum = 0;
  let compared = 0;
  for (const [cellId, obsDist] of Object.entries(observed)) {
    const refDist = reference[cellId];
    if (!hasPositiveMass(refDist) || !hasPositiveMass(obsDist)) continue;
    sum += jensenShannonDivergence(obsDist, refDist!);
    compared += 1;
  }
  if (compared === 0) return { meanJsd: 1, comparedCells: 0 };
  return {
    meanJsd: round4(sum / compared),
    comparedCells: compared,
  };
}
