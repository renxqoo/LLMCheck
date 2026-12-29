import { channelChecksApi } from "./channelChecks.ts";
import { authHeaders, getToken, setToken } from "./client.ts";
import { detectorApi } from "./detector.ts";
import { monitorsApi } from "./monitors.ts";
import { runsApi } from "./runs.ts";
import { subscribeRunEvents } from "./sse.ts";
import { systemApi } from "./system.ts";
import { targetsApi } from "./targets.ts";
import { testSetsApi } from "./testSets.ts";

export {
  ApiError,
  authHeaders,
  getToken,
  reqJson,
  setToken,
} from "./client.ts";
export {
  parseSseErrorData,
  parseSseFrameBlock,
  subscribeRunEvents,
  type SseErrorPayload,
  type SseFrame,
  type SubscribeRunEventsOptions,
} from "./sse.ts";
export {
  systemApi,
  type DriverAvailability,
  type DriverStatusItem,
  type HealthResponse,
} from "./system.ts";
export { targetsApi } from "./targets.ts";
export { testSetsApi, type TestSetValidationResponse } from "./testSets.ts";
export { runsApi } from "./runs.ts";
export {
  detectorApi,
  type DetectorCheckRequest,
  type DetectorEnrollResponse,
  type DetectorSyncRequest,
  type DetectorSyncResponse,
} from "./detector.ts";
export { channelChecksApi, type ChannelCheckSummary } from "./channelChecks.ts";
export { monitorsApi } from "./monitors.ts";

export const api = {
  getToken,
  setToken,
  authHeaders,
  ...systemApi,
  ...channelChecksApi,
  ...targetsApi,
  ...testSetsApi,
  ...runsApi,
  ...detectorApi,
  ...monitorsApi,
  subscribeRunEvents,
};
