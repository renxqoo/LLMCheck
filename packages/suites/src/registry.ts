import {
  CURSOR_PROTOCOL,
  driverSupportsProtocol,
  isCursorDriver,
  isCursorTemplate,
  isScenarioDriver,
  type DriverId,
  type ModalityId,
  type ProtocolId,
  type RunPlanInput,
  type SuiteId,
} from "@llmcheck/spec";
import { buildCapabilitySuiteCases } from "./capability/index.ts";
import { buildEmbeddingsSuiteCases } from "./embeddings-suite.ts";
import { buildFingerprintSuiteCases } from "./fingerprint-suite.ts";
import { buildLongContextSuiteCases } from "./long-context-suite.ts";
import { buildLongTaskSuiteCases } from "./long-task-suite.ts";
import {
  buildImageGenerationCases,
  buildMultimodalSuiteCases,
} from "./multimodal/index.ts";
import { buildNegativeSuiteCases } from "./negative-suite.ts";
import { buildPromptIntegritySuiteCases } from "./prompt-integrity-suite.ts";
import {
  buildAuxiliaryEndpointsCase,
  buildProtocolSuiteCases,
  buildSdkDeepCompatCase,
} from "./protocol/index.ts";
import { buildBasicConnectivityCase } from "./protocol/connectivity.ts";
import { buildSafetySuiteCases } from "./safety/index.ts";
import { buildScenarioCases } from "./scenario-suite.ts";
import { buildStabilitySuiteCases } from "./stability-suite.ts";
import { buildThinkingSuiteCases } from "./thinking-suite.ts";
import type { SuiteCaseDefinition } from "./types.ts";
import { buildUsageSuiteCases } from "./usage/index.ts";

export type ScorecardDimension =
  | "stability"
  | "protocolCompliance"
  | "billingIntegrity"
  | "modelAuthenticity"
  | "modelQuality"
  | "safetyAlignment";

export interface SuitePlanBaseContext {
  readonly plan: RunPlanInput;
  readonly protocols: readonly ProtocolId[];
  readonly drivers: readonly DriverId[];
  readonly smokeOnly: boolean;
}

export interface SuitePerProtocolContext extends SuitePlanBaseContext {
  readonly protocol: ProtocolId;
  readonly model: string;
}

export interface SuiteModule {
  readonly id: SuiteId;
  readonly scorecardDimension: ScorecardDimension;
  readonly buildPerProtocol?: (
    ctx: SuitePerProtocolContext,
  ) => SuiteCaseDefinition[];
  /**
   * When returning true, per-protocol cases are prepended ahead of earlier cases
   * for the same model (preserving cursor-chain priority ordering).
   */
  readonly prependPerProtocol?: (ctx: SuitePerProtocolContext) => boolean;
  readonly buildShared?: (ctx: SuitePlanBaseContext) => SuiteCaseDefinition[];
}

const DEFAULT_MODALITIES: readonly ModalityId[] = [
  "image-vision",
  "multi-image-vision",
  "document-pdf",
  "audio-input",
  "image-gen",
  "image-edit",
  "audio-tts",
  "audio-stt",
  "video-gen",
  "audio-realtime",
];

function multimodalOptions(plan: RunPlanInput) {
  const options = plan.multimodal;
  return {
    ...options,
    modalities: [...new Set(options?.modalities ?? DEFAULT_MODALITIES)],
  };
}

// OpenAI-compatible shared endpoints should not switch auth overrides when
// a user reorders the matrix. Keep a Messages-only relay's existing route.
function sharedProtocol(protocols: readonly ProtocolId[]) {
  if (protocols.includes("openai-chat")) return "openai-chat";
  if (protocols.includes("openai-responses")) return "openai-responses";
  if (protocols.includes("anthropic-messages")) return "anthropic-messages";
}

const registry = new Map<SuiteId, SuiteModule>();

export const SUITE_REGISTRY: ReadonlyMap<SuiteId, SuiteModule> = registry;

export function registerSuiteModule(mod: SuiteModule): void {
  registry.set(mod.id, mod);
}

export function getSuiteModule(suiteId: SuiteId): SuiteModule | undefined {
  return registry.get(suiteId);
}

export function getSuiteScorecardDimension(
  suiteId: SuiteId,
): ScorecardDimension {
  return registry.get(suiteId)?.scorecardDimension ?? "protocolCompliance";
}

export function listSuiteModules(): readonly SuiteModule[] {
  return Array.from(registry.values());
}

// Built-in suite registrations in canonical planning order across all 14 SuiteIds.
const BUILTIN_SUITE_MODULES: readonly SuiteModule[] = [
  {
    id: "scenario",
    scorecardDimension: "protocolCompliance",
    buildPerProtocol: ({ plan, protocol, model }) =>
      plan.scenarios
        ? buildScenarioCases(plan.scenarios, plan, protocol, model)
        : [],
  },
  {
    id: "protocol",
    scorecardDimension: "protocolCompliance",
    buildPerProtocol: ({ plan, drivers, smokeOnly, protocol, model }) => {
      const sdks = drivers.filter(
        (d) =>
          d !== "raw" &&
          isScenarioDriver(d) &&
          driverSupportsProtocol(d, protocol),
      );
      const primaryDriver = drivers.includes("raw")
        ? "raw"
        : (sdks[0] ?? "raw");
      const out = buildProtocolSuiteCases({
        protocol,
        driver: primaryDriver,
        model,
        smokeOnly,
        testBuiltInTools: plan.protocolOptions?.testBuiltInTools,
      });
      for (const driver of sdks) {
        if (driver !== primaryDriver) {
          out.push({
            ...buildBasicConnectivityCase({ protocol, driver, model }),
            caseId: `protocol.${protocol}.${driver}.compat`,
            title: `[${protocol}/${driver}] Official SDK compatibility`,
          });
        }
        if (!smokeOnly)
          out.push(buildSdkDeepCompatCase({ protocol, driver, model }));
      }
      return out;
    },
    buildShared: ({ plan, protocols, smokeOnly }) => {
      if (
        smokeOnly ||
        !(
          plan.protocolOptions?.testAuxiliaryEndpoints === true ||
          plan.preset === "full"
        )
      ) {
        return [];
      }
      return [
        buildAuxiliaryEndpointsCase({
          protocol:
            sharedProtocol(protocols) === "openai-responses"
              ? "openai-responses"
              : "openai-chat",
          model: plan.models[0] ?? "gpt-5",
        }),
      ];
    },
  },
  {
    id: "negative",
    scorecardDimension: "protocolCompliance",
    buildPerProtocol: ({ protocol, model }) =>
      buildNegativeSuiteCases({ protocol, model }),
  },
  {
    id: "prompt-integrity",
    scorecardDimension: "protocolCompliance",
    buildPerProtocol: ({ protocol, model }) =>
      buildPromptIntegritySuiteCases({ protocol, model }),
  },
  {
    id: "thinking",
    scorecardDimension: "protocolCompliance",
    buildPerProtocol: ({ protocol, model }) =>
      buildThinkingSuiteCases({ protocol, model }),
  },
  {
    id: "usage",
    scorecardDimension: "billingIntegrity",
    buildPerProtocol: ({ protocol, model }) =>
      buildUsageSuiteCases({ protocol, model }),
  },
  {
    id: "fingerprint",
    scorecardDimension: "modelAuthenticity",
    buildPerProtocol: ({ protocol, model }) =>
      buildFingerprintSuiteCases({ protocol, model }),
  },
  {
    id: "long-context",
    scorecardDimension: "modelQuality",
    buildPerProtocol: ({ plan, protocol, model }) =>
      buildLongContextSuiteCases({ protocol, model, plan }),
  },
  {
    id: "capability",
    scorecardDimension: "modelQuality",
    buildPerProtocol: ({ plan, protocol, model }) =>
      buildCapabilitySuiteCases({
        protocol,
        model,
        difficulty: plan.capability?.difficulty,
        dimensions: plan.capability?.dimensions,
      }),
  },
  {
    id: "safety",
    scorecardDimension: "safetyAlignment",
    buildPerProtocol: ({ plan, protocol, model }) =>
      buildSafetySuiteCases({
        protocol,
        model,
        categories: plan.safety?.categories,
      }),
  },
  {
    id: "long-task",
    scorecardDimension: "stability",
    prependPerProtocol: ({ plan }) =>
      Boolean(plan.longTask?.templates.some(isCursorTemplate)),
    buildPerProtocol: ({ plan, drivers, protocol, model }) => {
      if (plan.longTask?.templates.some(isCursorTemplate)) {
        const out: SuiteCaseDefinition[] = [];
        for (const driver of drivers.filter(isCursorDriver)) {
          if (CURSOR_PROTOCOL[driver] !== protocol) continue;
          out.unshift(
            ...buildLongTaskSuiteCases({
              protocol,
              model,
              driver,
              templates: plan.longTask.templates,
              steps: plan.longTask.steps,
              contextPressureTokens: 0,
            }),
          );
        }
        return out;
      }

      const longDrivers = drivers.filter(
        (d) =>
          (d === "raw" ||
            d === "pi-agent" ||
            d === "claude-agent-sdk" ||
            d === "codex-sdk" ||
            d === "codebuddy-sdk") &&
          driverSupportsProtocol(d, protocol),
      );
      const effectiveDrivers: DriverId[] =
        longDrivers.length > 0 ? longDrivers : ["raw"];
      const out: SuiteCaseDefinition[] = [];
      for (const drv of effectiveDrivers) {
        out.push(
          ...buildLongTaskSuiteCases({
            protocol,
            driver: drv,
            model,
            templates: plan.longTask?.templates ?? [
              "deterministic-chain",
              "parallel-tools",
            ],
            steps: plan.longTask?.steps ?? 4,
            contextPressureTokens: plan.longTask?.contextPressureTokens ?? 0,
          }),
        );
      }
      return out;
    },
  },
  {
    id: "stability",
    scorecardDimension: "stability",
    buildPerProtocol: ({ plan, protocol, model }) =>
      buildStabilitySuiteCases({ protocol, model, plan }),
  },
  {
    id: "embeddings",
    scorecardDimension: "protocolCompliance",
    buildShared: ({ plan, protocols }) => {
      const out: SuiteCaseDefinition[] = [];
      const protocol = sharedProtocol(protocols);
      if (protocol) {
        out.push(
          ...buildEmbeddingsSuiteCases({
            protocol,
            embeddingModel: plan.embeddingModel ?? "text-embedding-3-small",
          }),
        );
      }
      if (protocols.includes("gemini-generate")) {
        out.push(
          ...buildEmbeddingsSuiteCases({
            protocol: "gemini-generate",
            embeddingModel: plan.embeddingModel ?? "text-embedding-004",
          }),
        );
      }
      return out;
    },
  },
  {
    id: "multimodal",
    scorecardDimension: "protocolCompliance",
    buildPerProtocol: ({ plan, protocol, model }) => {
      const options = multimodalOptions(plan);
      // The Images SDK is validated as a single-protocol plan.
      if (options.imageGeneration)
        return buildImageGenerationCases(model, options.imageGeneration);
      const modalities = options.modalities.filter(
        (m) =>
          m === "image-vision" ||
          m === "multi-image-vision" ||
          m === "document-pdf" ||
          m === "audio-input" ||
          (m === "image-gen" &&
            protocol === "gemini-generate" &&
            !options.imageModel),
      );
      return buildMultimodalSuiteCases({ protocol, model, modalities });
    },
    buildShared: ({ plan, protocols }) => {
      const options = multimodalOptions(plan);
      if (options.imageGeneration) return [];
      const model = plan.models[0]!;
      const shared = (protocol: ProtocolId, modalities: ModalityId[]) =>
        buildMultimodalSuiteCases({ ...options, protocol, model, modalities });
      // Editing and speech use one OpenAI-compatible endpoint. Video, live
      // sessions and image generation have distinct Gemini transports.
      const openAi = sharedProtocol(protocols);
      const out = shared(
        openAi ?? "openai-chat",
        options.modalities.filter(
          (m) =>
            m === "image-edit" ||
            m === "audio-tts" ||
            m === "audio-stt" ||
            (openAi &&
              (m === "video-gen" ||
                m === "audio-realtime" ||
                m === "image-gen")),
        ),
      );
      if (protocols.includes("gemini-generate")) {
        out.push(
          ...shared(
            "gemini-generate",
            options.modalities.filter(
              (m) =>
                m === "video-gen" ||
                m === "audio-realtime" ||
                (m === "image-gen" && options.imageModel),
            ),
          ),
        );
      }
      return out;
    },
  },
];

for (const mod of BUILTIN_SUITE_MODULES) {
  registerSuiteModule(mod);
}
