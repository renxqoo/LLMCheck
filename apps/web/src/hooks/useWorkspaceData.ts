import { useCallback, useEffect, useRef, useState } from "react";
import type {
  DriverAvailability,
  HealthResponse,
  ModelFingerprintProfile,
  RunSummary,
  TargetSummary,
  TestSetSummary,
} from "@llmcheck/spec";
import { api } from "../api/index.ts";
import { toErrorMessage } from "../shared/utils/errors.ts";

export interface UseWorkspaceDataResult {
  health: HealthResponse | null;
  drivers: DriverAvailability[];
  targets: TargetSummary[];
  testSets: TestSetSummary[];
  runs: RunSummary[];
  profiles: ModelFingerprintProfile[];
  loading: boolean;
  error: string | null;
  hasToken: boolean;
  authLocked: boolean;
  setError: (err: string | null) => void;
  applyToken: (token: string) => Promise<void>;
  refreshHealth: () => Promise<HealthResponse | null>;
  refreshDrivers: () => Promise<void>;
  refreshTargets: () => Promise<void>;
  refreshTestSets: () => Promise<void>;
  refreshRuns: () => Promise<void>;
  refreshProfiles: () => Promise<void>;
  refreshAll: () => Promise<void>;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

export function useWorkspaceData(): UseWorkspaceDataResult {
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [drivers, setDrivers] = useState<DriverAvailability[]>([]);
  const [targets, setTargets] = useState<TargetSummary[]>([]);
  const [testSets, setTestSets] = useState<TestSetSummary[]>([]);
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [profiles, setProfiles] = useState<ModelFingerprintProfile[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [hasToken, setHasToken] = useState(() => api.getToken().length > 0);

  const healthRef = useRef<HealthResponse | null>(null);
  const mountedRef = useRef(true);
  const refreshSeqRef = useRef(0);
  const refreshAcRef = useRef<AbortController | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      refreshAcRef.current?.abort();
    };
  }, []);

  const canAccessProtected = useCallback(
    (h: HealthResponse | null): boolean => {
      if (h?.authRequired && api.getToken().length === 0) {
        return false;
      }
      return true;
    },
    [],
  );

  const refreshHealth =
    useCallback(async (): Promise<HealthResponse | null> => {
      try {
        const h = await api.health();
        if (!mountedRef.current) return null;
        healthRef.current = h;
        setHealth(h);
        return h;
      } catch (err) {
        if (mountedRef.current && !isAbortError(err)) {
          setError(toErrorMessage(err));
        }
        return null;
      }
    }, []);

  const refreshDrivers = useCallback(async () => {
    if (!canAccessProtected(healthRef.current)) return;
    try {
      const res = await api.drivers();
      if (mountedRef.current) setDrivers(res.drivers);
    } catch (err) {
      if (mountedRef.current && !isAbortError(err)) {
        setError(toErrorMessage(err));
      }
    }
  }, [canAccessProtected]);

  const refreshTargets = useCallback(async () => {
    if (!canAccessProtected(healthRef.current)) return;
    try {
      const res = await api.listTargets();
      if (mountedRef.current) setTargets(res.targets);
    } catch (err) {
      if (mountedRef.current && !isAbortError(err)) {
        setError(toErrorMessage(err));
      }
    }
  }, [canAccessProtected]);

  const refreshTestSets = useCallback(async () => {
    if (!canAccessProtected(healthRef.current)) return;
    try {
      const res = await api.listTestSets({ includeTemplates: true });
      if (mountedRef.current) setTestSets(res.testSets);
    } catch (err) {
      if (mountedRef.current && !isAbortError(err)) {
        setError(toErrorMessage(err));
      }
    }
  }, [canAccessProtected]);

  const refreshRuns = useCallback(async () => {
    if (!canAccessProtected(healthRef.current)) return;
    try {
      const res = await api.listRuns();
      if (mountedRef.current) setRuns(res.runs);
    } catch (err) {
      if (mountedRef.current && !isAbortError(err)) {
        setError(toErrorMessage(err));
      }
    }
  }, [canAccessProtected]);

  const refreshProfiles = useCallback(async () => {
    if (!canAccessProtected(healthRef.current)) return;
    try {
      const res = await api.listFingerprints();
      if (mountedRef.current) setProfiles(res.profiles);
    } catch (err) {
      if (mountedRef.current && !isAbortError(err)) {
        setError(toErrorMessage(err));
      }
    }
  }, [canAccessProtected]);

  const refreshAll = useCallback(async () => {
    const seq = ++refreshSeqRef.current;
    refreshAcRef.current?.abort();
    const ac = new AbortController();
    refreshAcRef.current = ac;

    setError(null);
    const tokenPresent = api.getToken().length > 0;
    setHasToken(tokenPresent);

    try {
      const h = await api.health(ac.signal);
      if (!mountedRef.current || seq !== refreshSeqRef.current) return;
      healthRef.current = h;
      setHealth(h);

      // Avoid 401 error flash on initial load when Bearer auth is enabled and no token is configured
      if (h.authRequired && !tokenPresent) {
        setDrivers([]);
        setTargets([]);
        setTestSets([]);
        setRuns([]);
        setProfiles([]);
        return;
      }

      const [d, tList, tsList, r, fp] = await Promise.all([
        api.drivers(ac.signal),
        api.listTargets(ac.signal),
        api.listTestSets({ includeTemplates: true }, ac.signal),
        api.listRuns(50, ac.signal),
        api.listFingerprints(ac.signal),
      ]);
      if (!mountedRef.current || seq !== refreshSeqRef.current) return;
      setDrivers(d.drivers);
      setTargets(tList.targets);
      setTestSets(tsList.testSets);
      setRuns(r.runs);
      setProfiles(fp.profiles);
    } catch (err) {
      if (
        mountedRef.current &&
        seq === refreshSeqRef.current &&
        !isAbortError(err)
      ) {
        setError(toErrorMessage(err));
      }
    } finally {
      if (mountedRef.current && seq === refreshSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  const applyToken = useCallback(
    async (nextToken: string) => {
      api.setToken(nextToken);
      setHasToken(api.getToken().length > 0);
      await refreshAll();
    },
    [refreshAll],
  );

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  const authLocked = Boolean(health?.authRequired && !hasToken);

  return {
    health,
    drivers,
    targets,
    testSets,
    runs,
    profiles,
    loading,
    error,
    hasToken,
    authLocked,
    setError,
    applyToken,
    refreshHealth,
    refreshDrivers,
    refreshTargets,
    refreshTestSets,
    refreshRuns,
    refreshProfiles,
    refreshAll,
  };
}
