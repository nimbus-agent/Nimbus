import { Database } from "bun:sqlite";
import { extractPrMetadataForIndex } from "../../connectors/github-sync.ts";
import { upsertIndexedItem } from "../../index/item-store.ts";
import { LocalIndex } from "../../index/local-index.ts";
import { BUILTIN_SOURCE_MAPPING } from "../../sources/source-mapping.ts";
import type { NegotiateBrief } from "../_lib/negotiate-types.ts";

export function seedPr(
  db: Database,
  num: number,
  authorId: string | null,
  extraMeta: Record<string, unknown> = {},
): void {
  upsertIndexedItem(db, {
    service: "github",
    type: "pr",
    externalId: `acme/app#${String(num)}`,
    title: `PR title ${String(num)}`,
    bodyPreview: "",
    modifiedAt: Date.now(),
    syncedAt: Date.now(),
    authorId,
    // Real mapper output: a merged GitHub PR carries `merged: true` as production writes it.
    metadata: {
      ...extractPrMetadataForIndex("acme/app", {
        number: num,
        state: "closed",
        merged: true,
        merged_at: "2026-01-02T00:00:00Z",
        created_at: "2026-01-01T00:00:00Z",
      }),
      ...extraMeta,
    },
  });
}

/** `resolvePersonForSync` matches on canonical_email, so it must be set. */
export function seedMe(db: Database): string {
  db.run("INSERT INTO person (id, display_name, canonical_email) VALUES (?, ?, ?)", [
    "person:me",
    "Me",
    "jane@example.com",
  ]);
  return "person:me";
}

export function freshDb(): Database {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  return db;
}

export function ctxFor(db: Database, personalSources: string[] = []) {
  return {
    db,
    notify: () => {},
    sessionId: "negotiate-test-1",
    personalSources,
    mapping: BUILTIN_SOURCE_MAPPING,
  };
}

/**
 * A minimal `NegotiateBrief` literal for tests that exercise `renderNegotiate` directly rather
 * than through `runNegotiate` — e.g. a `null` lane, which no real run produces without forcing
 * a failure. `db` is accepted (unused) to match the idiom every other test in this file follows
 * of threading a fresh db through, so a future variant that DOES need to read the db can be
 * added without changing every call site's shape.
 */
export function emptyNegotiateBriefForRender(_db: Database): NegotiateBrief {
  return {
    kind: "negotiate",
    agentVersion: 1,
    generatedAt: 0,
    latencyMs: 0,
    gaps: [],
    query: { sinceMs: 1000 },
    subject: { personId: null, source: "explicit", displayName: null, isOther: true },
    sources: {
      personalDocsConfigured: false,
      personalDocsRecognised: [],
      personalDocsUnrecognised: [],
      personalDocsConfigKey: "[negotiate] personal_sources",
    },
    unavailableEvidence: [],
    authoredPrs: null,
    reviewedPrs: null,
    incidents: null,
    tickets: null,
    ownership: null,
    decisions: { authored: 0, unattributable: 0, evidence: { refs: [], total: 0 } },
    writing: null,
  };
}
