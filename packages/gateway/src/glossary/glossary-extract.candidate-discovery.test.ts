import { expect, test } from "bun:test";
import { type LayerKind, mergeLayerDocs, parseLayerDoc } from "../config/layered-merge.ts";
import { dbRun } from "../db/write.ts";
import { itemPrimaryKey } from "../index/item-key.ts";
import { upsertIndexedItem } from "../index/item-store.ts";
import { JOINED_LATER_TYPES, sourceTypesFor } from "../sources/source-kinds.ts";
import {
  BUILTIN_SOURCE_MAPPING,
  resolveSourceMapping,
  type SourceMapping,
} from "../sources/source-mapping.ts";
import { loadGlossaryCandidates, rebuildGlossary, runGlossaryPass } from "./glossary-extract.ts";
import { getTerm, readPassState, writePassState } from "./glossary-store.ts";
import {
  OPTS,
  PASS_OPTS,
  setupGlossaryExtractTests,
} from "./testing/glossary-extract.test-helpers.ts";

const scene = setupGlossaryExtractTests();

// The brief's honesty count: `loadGlossaryCandidates` scans the FULL
// glossary-source domain since `sinceMs` (not the incremental delta
// `scanDelta` drains for mining) and reports how many of those sources are
// indexed with a truncated body (`body_complete = 0`).
test("loadGlossaryCandidates reports how many source bodies were truncated", () => {
  upsertIndexedItem(scene.db, {
    service: "slack",
    type: "message",
    externalId: "complete",
    title: "t1",
    body: "the CDR pipeline runs nightly",
    modifiedAt: 2,
    syncedAt: 1,
  });
  upsertIndexedItem(scene.db, {
    service: "slack",
    type: "message",
    externalId: "truncated",
    title: "t2",
    bodyPreview: "the CDR pipeline failed last night",
    modifiedAt: 1,
    syncedAt: 1,
  });

  const loaded = loadGlossaryCandidates(scene.db, { sinceMs: 0, mapping: BUILTIN_SOURCE_MAPPING });
  expect(loaded.total).toBe(2);
  expect(loaded.truncatedSources).toBe(1);
});

// The aggregate query must agree with a hand-counted mixed fixture: 2
// complete, 1 truncated, 1 out of window (excluded from both counts).
test("the SQL aggregate matches a hand-counted mixed fixture of complete and truncated sources", () => {
  upsertIndexedItem(scene.db, {
    service: "slack",
    type: "message",
    externalId: "complete-1",
    title: "t1",
    body: "the CDR pipeline runs nightly",
    modifiedAt: 10,
    syncedAt: 1,
  });
  upsertIndexedItem(scene.db, {
    service: "slack",
    type: "message",
    externalId: "complete-2",
    title: "t2",
    body: "the CDR pipeline is monitored",
    modifiedAt: 20,
    syncedAt: 1,
  });
  upsertIndexedItem(scene.db, {
    service: "slack",
    type: "message",
    externalId: "truncated-1",
    title: "t3",
    bodyPreview: "the CDR pipeline failed last night",
    modifiedAt: 30,
    syncedAt: 1,
  });
  // Out of window — must not be counted in either total or truncatedSources.
  upsertIndexedItem(scene.db, {
    service: "slack",
    type: "message",
    externalId: "old-truncated",
    title: "t4",
    bodyPreview: "the CDR pipeline was renamed long ago",
    modifiedAt: 5,
    syncedAt: 1,
  });

  const loaded = loadGlossaryCandidates(scene.db, { sinceMs: 10, mapping: BUILTIN_SOURCE_MAPPING });
  expect(loaded.total).toBe(3);
  expect(loaded.truncatedSources).toBe(1);
});

test("an item outside the glossary source-type allowlist is not a candidate", () => {
  upsertIndexedItem(scene.db, {
    service: "wiz",
    type: "issue",
    externalId: "finding",
    title: "t1",
    bodyPreview: "the CDR pipeline is fine",
    modifiedAt: 1,
    syncedAt: 1,
  });
  const loaded = loadGlossaryCandidates(scene.db, { sinceMs: 0, mapping: BUILTIN_SOURCE_MAPPING });
  expect(loaded.total).toBe(0);
});

// Guards the hidden-clamp pattern this feature hit twice already (Jira,
// Zoom): a `bodyPreview:` -> `body:` substitution is a no-op if something
// upstream still slices to 512 before mining reads it. This fixture is over
// 512 characters per item, with the term mentioned only AFTER the old cap, so
// discovery can only find it (across 3 documents, meeting `minDocFreq: 3`) by
// reading the full stored body.
test("discovery mines a term mentioned only past the old 512-character mark from the full stored body", async () => {
  const padding = "Filler context about the meeting agenda and attendees. ".repeat(12);
  expect(padding.length).toBeGreaterThan(512);
  for (let i = 0; i < 3; i++) {
    upsertIndexedItem(scene.db, {
      service: "slack",
      type: "message",
      externalId: `long${String(i)}`,
      title: "thread",
      body: `${padding}the CDR pipeline runs nightly`,
      modifiedAt: 1000 + i,
      syncedAt: 1000 + i,
    });
  }
  const out = await runGlossaryPass(scene.db, OPTS);
  expect(out.discovered).toBeGreaterThan(0);
  expect(getTerm(scene.db, "cdr")?.status).toBe("consolidated");
});

// ---------------------------------------------------------------------------
// Source mapping + catch-up (role packs P2, spec §§ 6–7)
// ---------------------------------------------------------------------------

function mappingOf(kind: LayerKind, body: string): SourceMapping {
  const doc = parseLayerDoc(
    { kind, id: kind === "pack" ? "p" : kind, path: `/virtual/${kind}.toml` },
    `[sources]\n${body}\n`,
  );
  return resolveSourceMapping({ doc: mergeLayerDocs([doc]) });
}

const WITH_NOTES = mappingOf("pack", 'map = ["ext_notes:highlight=note"]');
const WITH_NOTES_AND_CLIPS = mappingOf(
  "pack",
  'map = ["ext_notes:highlight=note", "ext_clips:clip=doc"]',
);

function seedAs(service: string, type: string, id: string, text: string, at: number): void {
  upsertIndexedItem(scene.db, {
    service,
    type,
    externalId: id,
    title: text,
    bodyPreview: text,
    modifiedAt: at,
    syncedAt: at,
  });
}

const itemIdOf = (externalId: string): string => itemPrimaryKey("slack", externalId);

/** No consolidation, so a discovered candidate stays observable as `pending`. */
const DISCOVER_ONLY = { ...PASS_OPTS, maxNewTermsPerPass: 0 };

type CatchupRow = {
  service_type: string;
  watermark_ms: number;
  watermark_id: string;
  done: number;
};
function glossaryCatchupRows(): CatchupRow[] {
  return scene.db
    .query(
      "SELECT service_type, watermark_ms, watermark_id, done FROM source_catchup_state WHERE pass = 'glossary' ORDER BY service_type",
    )
    .all() as CatchupRow[];
}

test("a newly mapped type's existing items become glossary candidates", async () => {
  for (let i = 0; i < 3; i++) {
    seedAs("ext_notes", "highlight", `h${String(i)}`, "the CDR pipeline runs nightly", 1000 + i);
  }
  seedAs("slack", "message", "s1", "an unrelated chat message", 9000);

  await runGlossaryPass(scene.db, { ...DISCOVER_ONLY, mapping: BUILTIN_SOURCE_MAPPING });
  expect(getTerm(scene.db, "cdr")).toBeNull();
  expect(readPassState(scene.db).watermarkMs).toBe(9000);

  // The highlights sit BEHIND the main cursor, so only catch-up can reach them.
  const out = await runGlossaryPass(scene.db, {
    ...DISCOVER_ONLY,
    mapping: WITH_NOTES,
    nowMs: 6000,
  });
  const t = getTerm(scene.db, "cdr");
  expect(t?.status).toBe("pending");
  expect(t?.docFreq).toBe(3);
  expect(out.scanned).toBe(3);
  expect(out.discovered).toBeGreaterThan(0);
  expect(readPassState(scene.db).scannedItems).toBe(3);
  expect(glossaryCatchupRows().find((r) => r.service_type === "ext_notes:highlight")?.done).toBe(1);
});

test("built-in types are not re-scanned on upgrade", async () => {
  seedAs("slack", "message", "s1", "first message", 1000);
  seedAs("slack", "message", "s2", "second message", 2000);
  seedAs("slack", "message", "s3", "third message", 3000);
  // What a pre-mapping gateway left behind: the main cursor at s2, no catch-up rows.
  const upgradeCursor = readPassState(scene.db);
  writePassState(scene.db, { ...upgradeCursor, watermarkMs: 2000, watermarkId: itemIdOf("s2") });

  const out = await runGlossaryPass(scene.db, {
    ...DISCOVER_ONLY,
    mapping: BUILTIN_SOURCE_MAPPING,
  });

  const rows = glossaryCatchupRows();
  expect(rows.map((r) => r.service_type)).toEqual(
    // A type that joined later gets its row once items of it are there.
    sourceTypesFor("glossary")
      .filter((t) => !JOINED_LATER_TYPES.has(t))
      .sort(),
  );
  for (const r of rows) {
    expect(r).toMatchObject({ watermark_ms: 2000, watermark_id: itemIdOf("s2"), done: 1 });
  }
  // Exactly what a run on `main` would do: scan only s3, leave the cursor on it.
  expect(out.scanned).toBe(1);
  expect(readPassState(scene.db).watermarkMs).toBe(3000);
  expect(readPassState(scene.db).watermarkId).toBe(itemIdOf("s3"));
});

test("catch-up never moves the glossary main watermark", async () => {
  seedAs("slack", "message", "s1", "an unrelated chat message", 9000);
  await runGlossaryPass(scene.db, { ...DISCOVER_ONLY, mapping: BUILTIN_SOURCE_MAPPING });
  expect(readPassState(scene.db).watermarkMs).toBe(9000);
  for (let i = 0; i < 3; i++) {
    seedAs("ext_notes", "highlight", `h${String(i)}`, "the CDR pipeline runs nightly", 1000 + i);
    seedAs("ext_clips", "clip", `c${String(i)}`, "the WAL replays on boot", 2000 + i);
  }

  // Observed between catch-up batches too: a rewind there is what a crash would leave behind,
  // even though the end-of-run pass-state write would cover it up.
  const seen: number[] = [];
  const mappingAt = () => {
    seen.push(readPassState(scene.db).watermarkMs);
    return WITH_NOTES_AND_CLIPS;
  };
  await runGlossaryPass(scene.db, {
    ...DISCOVER_ONLY,
    mapping: WITH_NOTES_AND_CLIPS,
    mappingAt,
    nowMs: 6000,
  });
  expect(getTerm(scene.db, "cdr")?.status).toBe("pending");
  expect(getTerm(scene.db, "wal")?.status).toBe("pending");
  expect(seen.length).toBeGreaterThan(1);
  expect(new Set(seen)).toEqual(new Set([9000]));
  expect(readPassState(scene.db).watermarkMs).toBe(9000);
  expect(readPassState(scene.db).watermarkId).toBe(itemIdOf("s1"));
});

test("rebuild clears glossary catch-up cursors", async () => {
  dbRun(
    scene.db,
    "INSERT INTO source_catchup_state (pass, service_type, watermark_ms, watermark_id, done) VALUES ('glossary', 'ext_notes:highlight', 4242, 'mid', 0)",
    [],
  );
  dbRun(
    scene.db,
    "INSERT INTO source_catchup_state (pass, service_type, watermark_ms, watermark_id, done) VALUES ('decisions', 'ext_notes:highlight', 4242, 'mid', 0)",
    [],
  );
  await rebuildGlossary(scene.db, { ...DISCOVER_ONLY, mapping: BUILTIN_SOURCE_MAPPING });
  expect(
    scene.db
      .query(
        "SELECT 1 FROM source_catchup_state WHERE pass = 'glossary' AND service_type = 'ext_notes:highlight'",
      )
      .get(),
  ).toBeNull();
  // The decisions pass's cursors are not the glossary's to clear.
  expect(
    scene.db
      .query(
        "SELECT watermark_ms FROM source_catchup_state WHERE pass = 'decisions' AND service_type = 'ext_notes:highlight'",
      )
      .get(),
  ).toEqual({ watermark_ms: 4242 });
});

test("an excluded source type never supplies the snippet a definition is written from", async () => {
  seedAs("discord", "message", "s1", "CDR is the discord chatter envelope", 3000);
  seedAs("discord", "message", "s2", "The CDR is the other discord chatter envelope", 3001);
  seedAs("jira", "issue", "j1", "Ticket for the CDR rollup in the jira ticket tracker", 1002);

  // Discovered over the whole known set, left pending.
  await runGlossaryPass(scene.db, { ...DISCOVER_ONLY, mapping: BUILTIN_SOURCE_MAPPING });
  expect(getTerm(scene.db, "cdr")?.status).toBe("pending");

  // Discord is now excluded; the term stays visible through Jira. No model, so the definition is a
  // verbatim snippet - which must come from Jira, the only source displayed under it.
  const noDiscord = mappingOf("base", 'exclude = ["discord:message"]');
  await runGlossaryPass(scene.db, { ...OPTS, mapping: noDiscord, nowMs: 6000 });
  const t = getTerm(scene.db, "cdr");
  expect(t?.status).toBe("consolidated");
  expect(t?.definitionSource).toBe("snippet");
  expect(t?.definition).toContain("jira ticket");
  expect(t?.definition).not.toContain("discord");
});
