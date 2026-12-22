import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CloudBytesDeps } from "../cloud-bytes.ts";
import type { ByteUrl } from "../cloud-renditions.ts";
import type { MediaCandidate } from "../media-types.ts";

const BASE: MediaCandidate = {
  itemId: "google_drive:1AbC",
  service: "google_drive",
  externalId: "1AbC",
  type: "media_image",
  title: "a.png",
  url: null,
  modality: "image",
  sourcePath: null,
  sourceMime: "image/png",
  sourceBytes: 10,
};

export const imageCandidate: MediaCandidate = BASE;

export const avCandidate: MediaCandidate = {
  ...BASE,
  itemId: "google_drive:1Vid",
  externalId: "1Vid",
  type: "media_av",
  modality: "av",
  sourceMime: "video/mp4",
};

export const providerUrl: ByteUrl = {
  kind: "provider",
  url: "https://example.test/i.jpg",
  bearer: false,
};

export function fakeDeps(overrides: Partial<CloudBytesDeps> = {}): CloudBytesDeps {
  return {
    scratchDir: mkdtempSync(join(tmpdir(), "nimbus-cloud-bytes-")),
    maxBytes: 1_000_000_000,
    remainingBudget: 1_000_000_000,
    bearerFor: async () => "test-token",
    appendEgress: () => ({ rowHash: "h" }),
    fetchFn: async () => new Response("AB"),
    sleep: async () => undefined,
    ...overrides,
  };
}

/**
 * A `ReadableStream` that yields `parts` one at a time, tracking which indexes were actually
 * pulled. A ZERO high-water mark is load-bearing: Bun's default queuing strategy pulls the first
 * chunk EAGERLY at construction, before any reader ever attaches, which would make `pulledIndexes`
 * lie about whether a chunk was genuinely consumed by a real `read()` call (see the sibling
 * comment below, on the declared-length test, for the same trap in its single-chunk form).
 *
 * Distinct from a single big string body (used by several tests below): a string body arrives as
 * ONE chunk in Bun, which cannot distinguish "checked once at the end" from "checked per chunk".
 * This fixture makes that distinction observable — and, because `content-length` is never set on
 * a streamed body built this way, it also can't accidentally be satisfied by the content-length
 * PRE-check instead of the per-chunk streaming check it exists to exercise.
 */
export function chunkedStream(parts: readonly string[]): {
  readonly stream: ReadableStream<Uint8Array>;
  readonly pulledIndexes: number[];
} {
  const pulledIndexes: number[] = [];
  let i = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (i >= parts.length) {
          controller.close();
          return;
        }
        pulledIndexes.push(i);
        controller.enqueue(new TextEncoder().encode(parts[i]));
        i += 1;
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark: 0 }),
  );
  return { stream, pulledIndexes };
}
