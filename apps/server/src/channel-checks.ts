import {
  ChannelCheckService,
  type ChannelCheckEnginePort,
  type ChannelCheckServiceOptions,
} from "@llmcheck/core";

export { ChannelCheckService };

export function createChannelChecks(
  engine: ChannelCheckEnginePort,
  allowEnvRefs: boolean,
  options?: Omit<ChannelCheckServiceOptions, "allowEnvRefs">,
): ChannelCheckService {
  return new ChannelCheckService(engine, {
    ...options,
    allowEnvRefs,
  });
}
