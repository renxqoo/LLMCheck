import type { ModalityId, ProtocolId } from "@llmcheck/spec";
import type { SuiteCaseDefinition } from "../types.ts";
import {
  buildAudioInputCase,
  buildAudioSttCase,
  buildAudioTtsCase,
  buildDocumentPdfCase,
} from "./documents-audio.ts";
import { buildImageEditCase, buildImageGenProbeCase } from "./media-gen.ts";
import { buildAudioRealtimeCase, buildVideoGenCase } from "./realtime-video.ts";
import { buildImageVisionCase, buildMultiImageVisionCase } from "./vision.ts";

export { buildImageGenerationCases } from "./media-gen.ts";

export function buildMultimodalSuiteCases(params: {
  protocol: ProtocolId;
  model: string;
  modalities: readonly ModalityId[];
  imageModel?: string;
  videoModel?: string;
  audioModel?: string;
  realtimeModel?: string;
}): SuiteCaseDefinition[] {
  const cases: SuiteCaseDefinition[] = [];
  const { protocol, model, modalities } = params;

  for (const modality of modalities) {
    if (modality === "image-vision") {
      cases.push(buildImageVisionCase(protocol, model));
    } else if (modality === "multi-image-vision") {
      cases.push(buildMultiImageVisionCase(protocol, model));
    } else if (modality === "document-pdf") {
      cases.push(buildDocumentPdfCase(protocol, model));
    } else if (modality === "audio-input") {
      cases.push(buildAudioInputCase(protocol, model));
    } else if (modality === "image-edit") {
      cases.push(buildImageEditCase(params.imageModel));
    } else if (modality === "image-gen") {
      cases.push(buildImageGenProbeCase(protocol, model, params.imageModel));
    } else if (modality === "audio-tts") {
      cases.push(buildAudioTtsCase(params.audioModel));
    } else if (modality === "audio-stt") {
      cases.push(buildAudioSttCase(params.audioModel));
    } else if (modality === "video-gen") {
      cases.push(buildVideoGenCase(protocol, params.videoModel));
    } else if (modality === "audio-realtime") {
      cases.push(buildAudioRealtimeCase(protocol, params.realtimeModel));
    }
  }

  return cases;
}
