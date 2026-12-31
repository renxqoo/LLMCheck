import {
  CURSOR_PROTOCOL,
  driverSupportsProtocol,
  isCursorDriver,
  isCursorTemplate,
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

export interface SuitePerModelContext extends SuitePlanBaseContext {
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
  readonly buildPerModel?: (ctx: SuitePerModelContext) => SuiteCaseDefinition[];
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

const SHARED_MODALITIES: ReadonlySet<ModalityId> = new Set([
  "image-edit",
  "audio-tts",
  "audio-stt",
  "video-gen",
  "audio-realtime",
]);

function resolveMultimodalPlanConfig(ctx: SuitePlanBaseContext) {
  const requestedModalities = Array.from(
    new Set(ctx.plan.multimodal?.modalities ?? DEFAULT_MODALITIES),
  );
  const mmProtocol = ctx.protocols[0] ?? "openai-chat";
  const images = ctx.plan.multimodal?.imageGeneration;
  const imageGenIsShared =
    !images &&
    (Boolean(ctx.plan.multimodal?.imageModel) ||
      mmProtocol !== "gemini-generate");
  return { requestedModalities, mmProtocol, images, imageGenIsShared };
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
      const out: SuiteCaseDefinition[] = [];
      const compatibleDrivers = drivers.filter(
        (d) =>
          (d === "raw" ||
            d === "openai-sdk" ||
            d === "anthropic-sdk" ||
            d === "gemini-sdk") &&
          driverSupportsProtocol(d, protocol),
      );
      const primaryDriver = compatibleDrivers[0] ?? "raw";
      out.push(
        ...buildProtocolSuiteCases({
          protocol,
          driver: primaryDriver,
          model,
          smokeOnly,
          testBuiltInTools: plan.protocolOptions?.testBuiltInTools,
        }),
      );
      if (!smokeOnly && primaryDriver !== "raw") {
        out.push(
          buildSdkDeepCompatCase({
            protocol,
            driver: primaryDriver,
            model,
          }),
        );
      }
      // Add explicit SDK compatibility cases for each additional selected Core SDK driver
      for (const extraDriver of compatibleDrivers.slice(1)) {
        const extraBasic = buildProtocolSuiteCases({
          protocol,
          driver: extraDriver,
          model,
          smokeOnly: true,
        })[0];
        if (extraBasic) {
          out.push({
            ...extraBasic,
            caseId: `protocol.${protocol}.${extraDriver}.compat`,
            title: `[${protocol}/${extraDriver}] Official SDK compatibility`,
          });
        }
        if (!smokeOnly) {
          out.push(
            buildSdkDeepCompatCase({
              protocol,
              driver: extraDriver,
              model,
            }),
          );
        }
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
            protocols.find(
              (p) => p === "openai-chat" || p === "openai-responses",
            ) ?? "openai-chat",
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
      const hasOpenAiStyle = protocols.some((p) => p !== "gemini-generate");
      const hasGemini = protocols.includes("gemini-generate");
      if (hasOpenAiStyle || !hasGemini) {
        out.push(
          ...buildEmbeddingsSuiteCases({
            protocol:
              protocols.find((p) => p !== "gemini-generate") ?? "openai-chat",
            embeddingModel: plan.embeddingModel ?? "text-embedding-3-small",
          }),
        );
      }
      if (hasGemini) {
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
    buildPerModel: (ctx) => {
      const { requestedModalities, mmProtocol, images, imageGenIsShared } =
        resolveMultimodalPlanConfig(ctx);
      const out: SuiteCaseDefinition[] = [];
      if (images) out.push(...buildImageGenerationCases(ctx.model, images));
      const perModelModalities = requestedModalities.filter(
        (m) =>
          m === "image-vision" ||
          m === "multi-image-vision" ||
          m === "document-pdf" ||
          m === "audio-input" ||
          (m === "image-gen" && !images && !imageGenIsShared),
      );
      if (perModelModalities.length > 0) {
        out.push(
          ...buildMultimodalSuiteCases({
            protocol: mmProtocol,
            model: ctx.model,
            modalities: perModelModalities,
            imageModel: ctx.plan.multimodal?.imageModel,
            videoModel: ctx.plan.multimodal?.videoModel,
            audioModel: ctx.plan.multimodal?.audioModel,
            realtimeModel: ctx.plan.multimodal?.realtimeModel,
          }),
        );
      }
      return out;
    },
    buildShared: (ctx) => {
      const { requestedModalities, mmProtocol, imageGenIsShared } =
        resolveMultimodalPlanConfig(ctx);
      const out: SuiteCaseDefinition[] = [];
      const sharedModalities = requestedModalities.filter(
        (m) =>
          SHARED_MODALITIES.has(m) || (m === "image-gen" && imageGenIsShared),
      );
      const openAiShared = sharedModalities.filter(
        (m) =>
          !(
            ctx.protocols.length === 1 &&
            ctx.protocols[0] === "gemini-generate" &&
            (m === "video-gen" || m === "audio-realtime")
          ),
      );
      if (openAiShared.length > 0) {
        out.push(
          ...buildMultimodalSuiteCases({
            protocol:
              ctx.protocols.find((p) => p !== "gemini-generate") ?? mmProtocol,
            model: ctx.plan.models[0] ?? "gpt-5",
            modalities: openAiShared,
            imageModel: ctx.plan.multimodal?.imageModel,
            videoModel: ctx.plan.multimodal?.videoModel,
            audioModel: ctx.plan.multimodal?.audioModel,
            realtimeModel: ctx.plan.multimodal?.realtimeModel,
          }),
        );
      }
      if (ctx.protocols.includes("gemini-generate")) {
        const geminiShared = sharedModalities.filter(
          (m) => m === "video-gen" || m === "audio-realtime",
        );
        if (geminiShared.length > 0) {
          out.push(
            ...buildMultimodalSuiteCases({
              protocol: "gemini-generate",
              model: ctx.plan.models[0] ?? "gemini-2.5-flash",
              modalities: geminiShared,
              imageModel: ctx.plan.multimodal?.imageModel,
              videoModel: ctx.plan.multimodal?.videoModel,
              audioModel: ctx.plan.multimodal?.audioModel,
              realtimeModel: ctx.plan.multimodal?.realtimeModel,
            }),
          );
        }
      }
      return out;
    },
  },
];

for (const mod of BUILTIN_SUITE_MODULES) {
  registerSuiteModule(mod);
}
