import type { MediaGateDeps, Understander } from "../media-gate.ts";
import type { MediaCandidate, MediaSource } from "../media-types.ts";

export const IMAGE_CANDIDATE: MediaCandidate = {
  itemId: "onedrive:img-1",
  service: "onedrive",
  externalId: "img-1",
  type: "media_image",
  title: "a.png",
  url: null,
  modality: "image",
  sourcePath: null,
  sourceMime: "image/png",
  sourceBytes: 10,
};
export const IMAGE_SOURCE: MediaSource = {
  kind: "bytes",
  bytes: new Uint8Array([1]),
  mime: "image/png",
};

export function understander(over: Partial<Understander> = {}): Understander {
  return {
    isLocal: true,
    model: "whisper-base",
    isAvailable: async () => true,
    understand: async () => ({ text: "transcript text" }),
    ...over,
  };
}

export function gateDeps(over: Partial<MediaGateDeps> = {}): MediaGateDeps {
  return {
    enabled: true,
    capabilityDisabled: false,
    understanderFor: () => understander(),
    gpu: { acquire: async () => () => undefined, touch: () => undefined },
    ...over,
  };
}

export function imageCandidate(over: Partial<MediaCandidate> = {}): MediaCandidate {
  return { ...IMAGE_CANDIDATE, ...over };
}

export function imageSource(): MediaSource {
  return IMAGE_SOURCE;
}
