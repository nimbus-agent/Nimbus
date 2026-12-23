import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { plantForTest, unplantForTest } from "../honeytoken/testing/planted.test-helpers.ts";
import { upsertIndexedItem } from "../index/item-store.ts";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { findCandidates } from "./media-discovery.ts";
import { createGrant, revokeGrant } from "./media-grant-store.ts";
import { UNDERSTANDING_VERSION } from "./media-types.ts";
import { writeUnderstanding } from "./understanding-item.ts";

let db: Database;

function addMedia(path: string, type = "media_av", modifiedAt = 1000): void {
  upsertIndexedItem(db, {
    service: "filesystem",
    type,
    externalId: path,
    title: path.split("/").pop() ?? path,
    bodyPreview: "",
    modifiedAt,
    syncedAt: modifiedAt,
    metadata: { path, sizeBytes: 10, mediaKind: type === "media_av" ? "av" : "image" },
  });
}

beforeEach(() => {
  db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
});

describe("findCandidates", () => {
  test("returns media items that have no understanding yet", () => {
    addMedia("/m/a.mp4");
    addMedia("/m/b.mp4");
    expect(findCandidates(db, { limit: 10 })).toHaveLength(2);
  });

  test("excludes an item already understood at the CURRENT version", () => {
    addMedia("/m/a.mp4");
    const [c] = findCandidates(db, { limit: 10 });
    if (c === undefined) throw new Error("expected a candidate");
    writeUnderstanding(
      db,
      c,
      { text: "t", model: "m", isLocal: true },
      2000,
      undefined,
      "original",
    );
    expect(findCandidates(db, { limit: 10 })).toHaveLength(0);
  });

  test("RE-INCLUDES an item understood at an older version", () => {
    addMedia("/m/a.mp4");
    const [c] = findCandidates(db, { limit: 10 });
    if (c === undefined) throw new Error("expected a candidate");
    writeUnderstanding(
      db,
      c,
      { text: "t", model: "m", isLocal: true },
      2000,
      undefined,
      "original",
    );
    db.run(
      "UPDATE item SET metadata = json_set(metadata, '$.understandingVersion', 0) WHERE type = 'video_understanding'",
    );
    expect(findCandidates(db, { limit: 10 })).toHaveLength(1);
  });

  // fix round 1: pins the v1 -> v2 boundary specifically, not just "some older version". A row
  // written by the PREVIOUS release carries `understandingVersion: 1` (PR 1's own value, never
  // 0) -- the v0 test above proves the mechanism re-offers SOME older version, but a bound
  // hardcoded to the literal `1` in the SQL would still pass that test while silently never
  // re-offering a real v1 row again.
  test("RE-INCLUDES an item understood at version 1 — the value a PR 1 row actually carries", () => {
    addMedia("/m/a.mp4");
    const [c] = findCandidates(db, { limit: 10 });
    if (c === undefined) throw new Error("expected a candidate");
    writeUnderstanding(
      db,
      c,
      { text: "t", model: "m", isLocal: true },
      2000,
      undefined,
      "original",
    );
    db.run(
      "UPDATE item SET metadata = json_set(metadata, '$.understandingVersion', 1) WHERE type = 'video_understanding'",
    );
    expect(findCandidates(db, { limit: 10 })).toHaveLength(1);
  });

  test("ignores non-media item types", () => {
    upsertIndexedItem(db, {
      service: "slack",
      type: "message",
      externalId: "m1",
      title: "hi",
      bodyPreview: "hi",
      modifiedAt: 1,
      syncedAt: 1,
    });
    expect(findCandidates(db, { limit: 10 })).toHaveLength(0);
  });

  test("resolves modality and carries the path from metadata", () => {
    addMedia("/m/a.mp4");
    addMedia("/m/b.png", "media_image");
    const byTitle = new Map(findCandidates(db, { limit: 10 }).map((c) => [c.title, c]));
    expect(byTitle.get("a.mp4")?.modality).toBe("av");
    expect(byTitle.get("b.png")?.modality).toBe("image");
    expect(byTitle.get("a.mp4")?.sourcePath).toBe("/m/a.mp4");
    expect(byTitle.get("a.mp4")?.sourceBytes).toBe(10);
  });

  test("honours the limit", () => {
    addMedia("/m/a.mp4");
    addMedia("/m/b.mp4");
    addMedia("/m/c.mp4");
    expect(findCandidates(db, { limit: 2 })).toHaveLength(2);
  });

  test("filters by modality", () => {
    addMedia("/m/a.mp4");
    addMedia("/m/b.png", "media_image");
    expect(findCandidates(db, { limit: 10, modality: "image" })).toHaveLength(1);
  });

  test("filters by sinceMs on modified_at", () => {
    addMedia("/m/old.mp4", "media_av", 1000);
    addMedia("/m/new.mp4", "media_av", 5000);
    const found = findCandidates(db, { limit: 10, sinceMs: 3000 });
    expect(found.map((c) => c.title)).toEqual(["new.mp4"]);
  });

  test("resumes after a cursor item id", () => {
    addMedia("/m/a.mp4");
    addMedia("/m/b.mp4");
    const all = findCandidates(db, { limit: 10 });
    const first = all[0];
    if (first === undefined) throw new Error("expected candidates");
    const rest = findCandidates(db, { limit: 10, afterItemId: first.itemId });
    expect(rest.some((c) => c.itemId === first.itemId)).toBe(false);
  });

  test("modality filter does not under-fill the page when other-modality items sort first", () => {
    // Images sort before the video by id, so a SQL LIMIT applied before a JS modality filter
    // would consume the whole page on images and return nothing.
    addMedia("/m/a.png", "media_image");
    addMedia("/m/b.png", "media_image");
    addMedia("/m/c.mp4", "media_av");
    const found = findCandidates(db, { limit: 2, modality: "av" });
    expect(found.map((c) => c.title)).toEqual(["c.mp4"]);
  });
});

describe("findCandidates — service filter", () => {
  test("restricts to the requested service", () => {
    addMedia("/m/a.mp4");
    upsertIndexedItem(db, {
      service: "onedrive",
      type: "media_av",
      externalId: "cloud-1",
      title: "cloud.mp4",
      bodyPreview: "",
      modifiedAt: 1000,
      syncedAt: 1000,
      metadata: { path: "/cloud/cloud.mp4", sizeBytes: 10 },
    });
    // "onedrive:media_av" is not in the registry, so it never resolves a modality and would be
    // filtered out downstream anyway — the point here is the SQL-level service predicate itself,
    // exercised against the registered "filesystem" service.
    const found = findCandidates(db, { limit: 10, service: "filesystem" });
    expect(found.map((c) => c.title)).toEqual(["a.mp4"]);
    expect(found.every((c) => c.service === "filesystem")).toBe(true);
  });

  test("with no service filter, candidates from every service are eligible", () => {
    addMedia("/m/a.mp4");
    const found = findCandidates(db, { limit: 10 });
    expect(found).toHaveLength(1);
  });
});

describe("findCandidates — metadata edge cases", () => {
  test("treats a NULL metadata column as an empty object, not a crash", () => {
    addMedia("/m/a.mp4");
    db.run("UPDATE item SET metadata = NULL WHERE type = 'media_av'");
    const [c] = findCandidates(db, { limit: 10 });
    if (c === undefined) throw new Error("expected a candidate");
    expect(c.sourcePath).toBeNull();
    expect(c.sourceBytes).toBeNull();
  });

  // Every shape a `metadata` column can take that is NOT an object carrying a usable `path`. The
  // required outcome is one and the same — the candidate still exists, its `sourcePath` is null —
  // so these are one table rather than five copies of one body. Each row is still its own `test`,
  // so a regression names the shape that broke rather than "metadata edge cases".
  const NO_USABLE_PATH_CASES: ReadonlyArray<{ what: string; sql: string }> = [
    { what: "an empty-string metadata column", sql: "''" },
    { what: "malformed JSON", sql: "'{not json'" },
    { what: "a JSON array", sql: "'[1,2,3]'" },
    { what: "a JSON primitive", sql: "'5'" },
    { what: "an empty-string path", sql: "json_set(metadata, '$.path', '')" },
  ];

  for (const { what, sql } of NO_USABLE_PATH_CASES) {
    test(`reports a null sourcePath for ${what}`, () => {
      addMedia("/m/a.mp4");
      db.run(`UPDATE item SET metadata = ${sql} WHERE type = 'media_av'`);
      const [c] = findCandidates(db, { limit: 10 });
      if (c === undefined) throw new Error("expected a candidate");
      expect(c.sourcePath).toBeNull();
    });
  }

  test("treats a missing sizeBytes key as null, not zero", () => {
    upsertIndexedItem(db, {
      service: "filesystem",
      type: "media_av",
      externalId: "/m/no-size.mp4",
      title: "no-size.mp4",
      bodyPreview: "",
      modifiedAt: 1000,
      syncedAt: 1000,
      metadata: { path: "/m/no-size.mp4" },
    });
    const [c] = findCandidates(db, { limit: 10 });
    if (c === undefined) throw new Error("expected a candidate");
    expect(c.sourceBytes).toBeNull();
  });

  test("treats a non-numeric sizeBytes as null", () => {
    addMedia("/m/a.mp4");
    db.run(
      "UPDATE item SET metadata = json_set(metadata, '$.sizeBytes', 'huge') WHERE type = 'media_av'",
    );
    const [c] = findCandidates(db, { limit: 10 });
    if (c === undefined) throw new Error("expected a candidate");
    expect(c.sourceBytes).toBeNull();
  });
});

/** Seeds a Drive image plus its derived understanding row at the CURRENT version. */
function seedUnderstoodImage(db: Database, opts: { readonly isLocal: boolean }): string {
  upsertIndexedItem(db, {
    service: "google_drive",
    type: "file",
    externalId: "img-1",
    title: "img-1",
    bodyPreview: "",
    modifiedAt: 1000,
    syncedAt: 1000,
    metadata: { mimeType: "image/png" },
  });
  const itemId = db
    .query<{ id: string }, []>("SELECT id FROM item WHERE external_id = 'img-1'")
    .get()?.id as string;
  upsertIndexedItem(db, {
    service: "nimbus",
    type: "image_understanding",
    externalId: `${itemId}:understanding`,
    title: "Caption — img-1",
    bodyPreview: "a caption",
    modifiedAt: 1000,
    syncedAt: 1000,
    metadata: {
      derivedFrom: itemId,
      understandingVersion: UNDERSTANDING_VERSION,
      isLocal: opts.isLocal,
      model: opts.isLocal ? "qwen2.5vl:7b" : "gpt-5",
    },
  });
  return itemId;
}

describe("grant-driven re-offer (§ 19.1)", () => {
  /** The defect this whole task exists to close. */
  test("re-offers a LOCALLY-understood item once an active grant names the configured vendor", () => {
    const itemId = seedUnderstoodImage(db, { isLocal: true });
    expect(findCandidates(db, { limit: 10 })).toHaveLength(0);

    createGrant(db, { itemId, modality: "image", modelVendor: "openai", nowMs: 1000 });
    expect(findCandidates(db, { limit: 10, remoteVendor: "openai" }).map((c) => c.itemId)).toEqual([
      itemId,
    ]);
  });

  /**
   * The bound vendor is the CONFIGURED one. With `remote_vlm` unset the clause is omitted
   * entirely, so an unconfigured install re-offers ZERO items and the query costs what it costs
   * today. A grant for a vendor the user no longer runs is inert, not a standing re-offer.
   */
  test("re-offers NOTHING when no remote vendor is configured", () => {
    const itemId = seedUnderstoodImage(db, { isLocal: true });
    createGrant(db, { itemId, modality: "image", modelVendor: "openai", nowMs: 1000 });
    expect(findCandidates(db, { limit: 10 })).toHaveLength(0);
  });

  test("a grant for a DIFFERENT vendor than the configured one does not re-offer", () => {
    const itemId = seedUnderstoodImage(db, { isLocal: true });
    createGrant(db, { itemId, modality: "image", modelVendor: "anthropic", nowMs: 1000 });
    expect(findCandidates(db, { limit: 10, remoteVendor: "openai" })).toHaveLength(0);
  });

  /**
   * Without the isLocal clause an item understood REMOTELY is re-offered on every subsequent pass
   * and re-sent to the vendor each time — a consent surface that bills the user forever off one
   * approval. This clause is what makes the upgrade one-directional.
   */
  test("does NOT re-offer an item already understood REMOTELY", () => {
    const itemId = seedUnderstoodImage(db, { isLocal: false });
    createGrant(db, { itemId, modality: "image", modelVendor: "openai", nowMs: 1000 });
    expect(findCandidates(db, { limit: 10, remoteVendor: "openai" })).toHaveLength(0);
  });

  test("a REVOKED grant does not re-offer", () => {
    const itemId = seedUnderstoodImage(db, { isLocal: true });
    createGrant(db, { itemId, modality: "image", modelVendor: "openai", nowMs: 1000 });
    revokeGrant(db, { itemId, nowMs: 2000 });
    expect(findCandidates(db, { limit: 10, remoteVendor: "openai" })).toHaveLength(0);
  });

  /**
   * `json_extract` RAISES on malformed JSON in SQLite, and the existing version predicate already
   * guards with COALESCE. A derived row whose metadata does not round-trip must not blow up the
   * whole discovery query.
   */
  test("survives a derived row with unparseable metadata", () => {
    const itemId = seedUnderstoodImage(db, { isLocal: true });
    db.run("UPDATE item SET metadata = '{not json' WHERE service='nimbus'");
    createGrant(db, { itemId, modality: "image", modelVendor: "openai", nowMs: 1000 });
    expect(() => findCandidates(db, { limit: 10, remoteVendor: "openai" })).not.toThrow();
  });
});

test("a file with a planted decoy in its path is understood once, not on every pass (I69)", () => {
  const { github } = plantForTest();
  try {
    addMedia(`/m/${github}.mp4`);
    addMedia("/m/z.mp4");
    const [c] = findCandidates(db, { limit: 10 });
    if (c === undefined) throw new Error("expected a candidate");
    writeUnderstanding(
      db,
      c,
      { text: "t", model: "m", isLocal: true },
      2000,
      undefined,
      "original",
    );
    expect(findCandidates(db, { limit: 10 }).map((x) => x.title)).toEqual(["z.mp4"]);
    db.run(
      "UPDATE item SET metadata = json_set(metadata, '$.understandingVersion', 0) WHERE type = 'video_understanding'",
    );
    expect(findCandidates(db, { limit: 10, service: "filesystem" })).toHaveLength(2);
  } finally {
    unplantForTest();
  }
});
