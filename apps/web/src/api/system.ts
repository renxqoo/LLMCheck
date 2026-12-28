import type {
  CaseSpecCatalogEntry,
  ChannelConnection,
  DriverAvailability,
  HealthResponse,
  ProtocolId,
  StandardRubric,
} from "@llmcheck/spec";
import { reqJson } from "./client.ts";

export type { DriverAvailability, HealthResponse };
export type DriverStatusItem = DriverAvailability;

export const systemApi = {
  health: (signal?: AbortSignal) =>
    reqJson<HealthResponse>("/api/health", signal ? { signal } : undefined),

  drivers: (signal?: AbortSignal) =>
    reqJson<{ drivers: DriverAvailability[] }>(
      "/api/drivers",
      signal ? { signal } : undefined,
    ),

  catalog: (signal?: AbortSignal) =>
    reqJson<{ catalog: CaseSpecCatalogEntry[]; rubrics: StandardRubric[] }>(
      "/api/catalog",
      signal ? { signal } : undefined,
    ),

  discover: (
    connection: ChannelConnection,
    protocol: ProtocolId,
    signal?: AbortSignal,
  ) =>
    reqJson<{ models: string[] }>("/api/models/discover", {
      method: "POST",
      body: JSON.stringify({ connection, protocol }),
      ...(signal ? { signal } : {}),
    }),
};
