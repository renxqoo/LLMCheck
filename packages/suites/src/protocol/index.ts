import type { DriverId, ProtocolId } from "@llmcheck/spec";
import type { SuiteCaseDefinition } from "../types.ts";
import { buildBasicConnectivityCase } from "./connectivity.ts";
import {
  buildNativeAdvancedFeaturesCase,
  buildParamsAndToolControlsCase,
} from "./params.ts";
import { buildStreamAbortCase, buildStreamingCase } from "./streaming.ts";
import {
  buildStructuredOutputCase,
  buildStructuredOutputDeepCase,
} from "./structured-output.ts";
import {
  buildBuiltInToolsCase,
  buildParallelToolsCase,
  buildToolErrorAndLargePayloadCase,
} from "./tools.ts";

export { buildAuxiliaryEndpointsCase } from "./auxiliary.ts";
export { buildSdkDeepCompatCase } from "./sdk-compat.ts";

export function buildProtocolSuiteCases(params: {
  protocol: ProtocolId;
  driver: DriverId;
  model: string;
  smokeOnly: boolean;
  testBuiltInTools?: boolean;
}): SuiteCaseDefinition[] {
  const { protocol, driver, model, smokeOnly } = params;
  const cases: SuiteCaseDefinition[] = [
    buildBasicConnectivityCase({ protocol, driver, model }),
    buildStreamingCase({ protocol, model }),
  ];

  if (smokeOnly) return cases;

  cases.push(
    buildParallelToolsCase({ protocol, model }),
    buildStructuredOutputCase({ protocol, model }),
    buildStreamAbortCase({ protocol, model }),
    buildParamsAndToolControlsCase({ protocol, model }),
  );

  if (params.testBuiltInTools !== false) {
    cases.push(buildBuiltInToolsCase({ protocol, model }));
  }

  cases.push(
    buildStructuredOutputDeepCase({ protocol, model }),
    buildToolErrorAndLargePayloadCase({ protocol, model }),
    buildNativeAdvancedFeaturesCase({ protocol, model }),
  );

  return cases;
}
