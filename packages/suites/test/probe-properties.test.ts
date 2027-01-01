import { expect, test } from "bun:test";
import {
  ALL_PROTOCOLS,
  LLMCheckError,
  RunPlanInputSchema,
} from "@llmcheck/spec";
import { buildPlannedRun, buildSuiteCases } from "../src/planner.ts";

function planProbe(probe: object, base: object = {}) {
  return buildSuiteCases(
    RunPlanInputSchema.parse({
      models: ["m"],
      ...base,
      testSetSnapshot: {
        name: "probe",
        title: "Probe",
        definition: { probes: [{ id: "p", ...probe }] },
      },
    }),
  );
}

test("image probes require the effective Images API transport and exclusive image-gen modality", () => {
  const imageGeneration = { prompts: ["a", "b"], repeats: 2 };
  for (const protocol of ["openai-chat", "gemini-generate", undefined]) {
    for (const driver of ["openai-sdk", "raw"]) {
      for (const modality of ["image-gen", "audio-tts"]) {
        const plan = () =>
          planProbe(
            {
              suite: "multimodal",
              drivers: [driver],
              // Omitting protocols inherits the entire cross-protocol matrix.
              ...(protocol ? { protocols: [protocol] } : {}),
              options: { multimodal: { imageGeneration } },
            },
            {
              crossProtocolMatrix: true,
              multimodal: { modalities: [modality] },
            },
          );
        if (
          protocol === "openai-chat" &&
          driver === "openai-sdk" &&
          modality === "image-gen"
        ) {
          const cases = plan();
          expect(cases).toHaveLength(4);
          for (const c of cases) expect(c).toMatchObject({ protocol, driver });
        } else {
          expect(plan).toThrow(LLMCheckError);
        }
      }
    }
  }
});

test("cursor probes validate inherited options after applying explicit overrides", () => {
  for (const protocol of ["openai-responses", "openai-chat"]) {
    for (const contextPressureTokens of [undefined, 0, 1]) {
      const plan = () =>
        planProbe(
          {
            suite: "long-task",
            options: {
              longTask: {
                templates: ["cursor-chain"],
                ...(contextPressureTokens === undefined
                  ? {}
                  : { contextPressureTokens }),
              },
            },
          },
          {
            protocols: [protocol],
            drivers: ["codex-sdk"],
            longTask: { contextPressureTokens: 10 },
          },
        );
      if (protocol === "openai-responses" && contextPressureTokens === 0) {
        expect(plan().map((c) => c.caseId)).toEqual([
          "long_task.openai-responses.codex-sdk.cursor-chain",
        ]);
      } else {
        expect(plan).toThrow(LLMCheckError);
      }
    }
  }
});

test("options for other suites cannot impose transport restrictions on a probe", () => {
  const cases = planProbe({
    suite: "usage",
    includeCases: ["reconciliation"],
    options: {
      longTask: { templates: ["cursor-chain"] },
      multimodal: { imageGeneration: { prompts: ["a"] } },
    },
  });
  expect(cases.map((c) => c.caseId)).toEqual([
    "usage.openai-chat.reconciliation",
  ]);
});

test("a resolved playbook cannot replace a scenario request through extraBody", () => {
  for (const extraBody of [
    { model: "other" },
    { stream: true },
    { messages: [] },
  ]) {
    const modelParams = { extraBody };
    const matrix = { variants: [{ id: "v", modelParams }] };
    for (const [run, defaults, item] of [
      [{ modelParams }, {}, {}],
      [{}, { modelParams }, {}],
      [{}, {}, { modelParams }],
      [{}, {}, { matrix }],
      [{}, { matrix }, {}],
    ] as const) {
      const result = RunPlanInputSchema.safeParse({
        models: ["m"],
        ...run,
        testSetSnapshot: {
          name: "s",
          title: "S",
          definition: { defaults, cases: [{ id: "a", prompt: "hi", ...item }] },
        },
      });
      expect(result.success).toBe(false);
      expect(result.error?.issues[0]?.message).toContain("extraBody");
    }
  }
});

test("raw and official SDK order does not change requests or billable work", () => {
  for (const protocol of ALL_PROTOCOLS) {
    const sdk = protocol.startsWith("openai")
      ? "openai-sdk"
      : protocol === "anthropic-messages"
        ? "anthropic-sdk"
        : "gemini-sdk";
    for (const preset of ["smoke", "standard"]) {
      const make = (drivers: string[]) =>
        buildPlannedRun(
          "fixture",
          RunPlanInputSchema.parse({
            models: ["m"],
            protocols: [protocol],
            drivers,
            preset,
            suites: ["protocol"],
          }),
        );
      const plan = make(["raw", sdk]);
      expect(make([sdk, "raw"])).toEqual(plan);
      expect(
        plan.cases
          .filter((c) => c.caseId.endsWith(".sdk_deep"))
          .map((c) => c.driver),
      ).toEqual(preset === "smoke" ? [] : [sdk]);
    }
  }
});

test("multimodal inputs cover every model/protocol, shared services run once per API", () => {
  const models = ["a", "b"];
  for (const imageModel of [undefined, "image-only"]) {
    const plan = (protocols: readonly string[], crossProtocolMatrix = false) =>
      buildSuiteCases(
        RunPlanInputSchema.parse({
          models,
          protocols,
          crossProtocolMatrix,
          suites: ["multimodal"],
          multimodal: {
            imageModel,
            modalities: [
              "image-vision",
              "multi-image-vision",
              "document-pdf",
              "audio-input",
              "image-gen",
              "image-edit",
              "video-gen",
            ],
          },
        }),
      )
        .map((c) => [c.caseId, c.protocol, c.model].join("/"))
        .sort();
    const cases = plan(ALL_PROTOCOLS);
    expect(plan([...ALL_PROTOCOLS].reverse())).toEqual(cases);
    expect(plan(["openai-chat"], true)).toEqual(cases);
    for (const protocol of ALL_PROTOCOLS)
      for (const model of models)
        for (const kind of [
          "image_vision",
          "multi_image_vision",
          "document_pdf",
          "audio_input",
        ])
          expect(cases).toContain(
            `multimodal.${protocol}.${kind}@${model}/${protocol}/${model}`,
          );
    expect(cases.filter((id) => id.includes("image_edit"))).toHaveLength(1);
    expect(cases.filter((id) => id.includes("video_gen"))).toHaveLength(2);
    expect(cases.filter((id) => id.includes("image_gen"))).toEqual([
      ...(imageModel
        ? [`multimodal.gemini-generate.image_gen/gemini-generate/${imageModel}`]
        : models.map(
            (m) =>
              `multimodal.gemini-generate.image_gen@${m}/gemini-generate/${m}`,
          )),
      `multimodal.openai-chat.image_gen/openai-chat/${imageModel ?? "gpt-image-1"}`,
    ]);
  }
});

test("shared endpoint probes use the same protocol when the matrix order changes", () => {
  const shared = (protocols: readonly string[]) =>
    buildSuiteCases(
      RunPlanInputSchema.parse({
        models: ["m"],
        protocols,
        suites: ["protocol", "embeddings", "multimodal"],
        preset: "full",
        multimodal: { modalities: ["image-gen"] },
      }),
    )
      .filter(
        (c) =>
          c.suiteId !== "protocol" ||
          c.caseId === "protocol.auxiliary_endpoints",
      )
      .map((c) => [c.caseId, c.protocol, c.model].join("/"))
      .sort();
  for (let start = 0; start < ALL_PROTOCOLS.length; start++) {
    const protocols = ALL_PROTOCOLS.slice(start);
    expect(shared(protocols.toReversed())).toEqual(shared(protocols));
  }
});
