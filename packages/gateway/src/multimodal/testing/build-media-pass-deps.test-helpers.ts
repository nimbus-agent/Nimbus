import { Database } from "bun:sqlite";
import { CURRENT_SCHEMA_VERSION } from "../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import type { MediaCandidate, MediaModality } from "../media-types.ts";

/**
 * Minimal fixture for `understanderFor`'s second parameter. The production wiring under test
 * (`buildMediaPassDeps`) does not yet consult the candidate — resolution here is by modality
 * alone — so these tests only need a shape-correct value to pass through, not a realistic one.
 */
export function candidateFor(modality: MediaModality): MediaCandidate {
  return {
    itemId: "test:1",
    service: "filesystem",
    externalId: "1",
    type: modality === "av" ? "media_av" : "media_image",
    title: "t",
    url: null,
    modality,
    sourcePath: "/x",
    sourceMime: null,
    sourceBytes: 1,
  };
}

export function db(): Database {
  const d = new Database(":memory:");
  runIndexedSchemaMigrations(d, CURRENT_SCHEMA_VERSION);
  return d;
}
