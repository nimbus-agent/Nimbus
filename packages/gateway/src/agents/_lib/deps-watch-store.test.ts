import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import {
  deleteDepsWatchMarkersForItems,
  deleteDepsWatchMarkersForService,
} from "../../index/deps-watch-marker-delete.ts";
import { itemPrimaryKey, upsertIndexedItem } from "../../index/item-store.ts";
import { freshDb, NOW, pr } from "./__fixtures__/deps-seed.ts";
import {
  compareAlertedDepsPrs,
  DEPS_WATCH_SUMMARY_MAX_BYTES,
  type DepsWatchMarkerWrite,
  type DepsWatchSummary,
  depsWatchMarkersEmpty,
  listAlertedOpenDepsPrs,
  parseDepsWatchSummary,
  readDepsWatchMarkers,
  serializeDepsWatchSummary,
  upsertDepsWatchMarker,
  upsertDepsWatchMarkers,
} from "./deps-watch-store.ts";

const SUMMARY: DepsWatchSummary = {
  packages: ["lodash", "react"],
  factors: [
    { id: "jump", value: 1, evidence: "major version jump" },
    { id: "incidents", value: 1, evidence: "an incident followed a past bump" },
  ],
};

const id = (ext: string): string => itemPrimaryKey("github", ext);

function marker(over: Partial<DepsWatchMarkerWrite> & { itemId: string }): DepsWatchMarkerWrite {
  return {
    toKey: "lodash\t4.17.21",
    evaluatedAtMs: NOW,
    score: 0.8,
    alerted: true,
    firstRun: false,
    summary: SUMMARY,
    ...over,
  };
}

function rawSummary(db: Database, itemId: string): string | null {
  const r = db
    .query("SELECT summary_json FROM deps_watch_marker WHERE item_id = ?")
    .get(itemId) as {
    summary_json: string | null;
  };
  return r.summary_json;
}

describe("deps-watch marker store: read, write, empty", () => {
  test("an empty table reads as empty; a written marker reads back whole", () => {
    const db = freshDb();
    expect(depsWatchMarkersEmpty(db)).toBe(true);
    expect(readDepsWatchMarkers(db, [])).toEqual(new Map());
    upsertDepsWatchMarker(db, marker({ itemId: "a", firstRun: true }));
    expect(depsWatchMarkersEmpty(db)).toBe(false);
    expect(readDepsWatchMarkers(db, ["a", "missing"]).get("a")).toEqual({
      itemId: "a",
      toKey: "lodash\t4.17.21",
      evaluatedAtMs: NOW,
      score: 0.8,
      alerted: true,
      firstRun: true,
      summary: SUMMARY,
    });
  });

  test("an upsert replaces the marker; a summary is stored for an alerted marker only", () => {
    const db = freshDb();
    upsertDepsWatchMarker(db, marker({ itemId: "a" }));
    upsertDepsWatchMarker(db, marker({ itemId: "a", toKey: "k2", score: 0.2, alerted: false }));
    const m = readDepsWatchMarkers(db, ["a"]).get("a");
    expect(m?.toKey).toBe("k2");
    expect(m?.alerted).toBe(false);
    expect(m?.summary).toBeNull();
    expect(rawSummary(db, "a")).toBeNull();
    upsertDepsWatchMarker(db, marker({ itemId: "b", score: null, alerted: false, summary: null }));
    expect(readDepsWatchMarkers(db, ["b"]).get("b")?.score).toBeNull();
    upsertDepsWatchMarker(db, marker({ itemId: "c", summary: null }));
    expect(rawSummary(db, "c")).toBeNull();
  });

  test("a batch upsert writes every marker, and reads cross the chunk size", () => {
    const db = freshDb();
    upsertDepsWatchMarkers(db, []);
    expect(depsWatchMarkersEmpty(db)).toBe(true);
    const ids = Array.from({ length: 450 }, (_, i) => `m${String(i)}`);
    upsertDepsWatchMarkers(
      db,
      ids.map((itemId) => marker({ itemId })),
    );
    expect(readDepsWatchMarkers(db, ids).size).toBe(450);
    deleteDepsWatchMarkersForItems(db, ids.slice(0, 420));
    expect(readDepsWatchMarkers(db, ids).size).toBe(30);
  });

  test("deleteDepsWatchMarkersForService deletes through the service's item rows", () => {
    const db = freshDb();
    pr(db, { id: "p1" });
    upsertDepsWatchMarker(db, marker({ itemId: id("p1") }));
    upsertDepsWatchMarker(db, marker({ itemId: "orphan" }));
    deleteDepsWatchMarkersForService(db, "github");
    expect([...readDepsWatchMarkers(db, [id("p1"), "orphan"]).keys()]).toEqual(["orphan"]);
  });
});

describe("summary_json", () => {
  test("parses back only a whole summary; anything else reads as null", () => {
    expect(parseDepsWatchSummary(null)).toBeNull();
    for (const bad of [
      "not json",
      "[]",
      "null",
      "1",
      '{"packages":[]}',
      '{"factors":[]}',
      '{"packages":[1],"factors":[]}',
      '{"packages":[],"factors":[1]}',
      '{"packages":[],"factors":[[]]}',
      '{"packages":[],"factors":[{"id":"nope","value":1,"evidence":"e"}]}',
      '{"packages":[],"factors":[{"id":"jump","value":"1","evidence":"e"}]}',
      '{"packages":[],"factors":[{"id":"jump","value":1,"evidence":2}]}',
      '{"packages":[],"factors":[{"id":7,"value":1,"evidence":"e"}]}',
    ]) {
      expect(parseDepsWatchSummary(bad), bad).toBeNull();
    }
    expect(
      parseDepsWatchSummary(
        '{"packages":["a"],"factors":[{"id":"ci","value":null,"evidence":"e"}]}',
      ),
    ).toEqual({ packages: ["a"], factors: [{ id: "ci", value: null, evidence: "e" }] });
  });

  test("a non-finite factor value does not parse", () => {
    // JSON cannot carry Infinity, so build the case through a value JSON.parse returns as a number.
    expect(
      parseDepsWatchSummary('{"packages":[],"factors":[{"id":"ci","value":1e999,"evidence":"e"}]}'),
    ).toBeNull();
  });

  test("is capped at 4 KiB by dropping packages from the end, and at most 5 packages are kept", () => {
    // 214 three-byte characters per package with all six factors' evidence can pass 4 KiB; wider still here.
    const wide = "\u4e00".repeat(400);
    const s: DepsWatchSummary = {
      packages: [wide, `${wide}b`, `${wide}c`, `${wide}d`, `${wide}e`, "f"],
      factors: SUMMARY.factors,
    };
    const json = serializeDepsWatchSummary(s);
    expect(new TextEncoder().encode(json).length).toBeLessThanOrEqual(DEPS_WATCH_SUMMARY_MAX_BYTES);
    const back = parseDepsWatchSummary(json);
    expect(back?.packages[0]).toBe(wide);
    expect(back?.packages.length).toBeLessThan(5);
    expect(back?.factors).toEqual(SUMMARY.factors);
    expect(
      parseDepsWatchSummary(
        serializeDepsWatchSummary({ ...s, packages: ["a", "b", "c", "d", "e", "f"] }),
      )?.packages,
    ).toEqual(["a", "b", "c", "d", "e"]);
  });

  test("a summary whose factors alone exceed the cap is stored with no package", () => {
    const factors = Array.from({ length: 40 }, () => ({
      id: "jump" as const,
      value: 1,
      evidence: "x".repeat(120),
    }));
    expect(
      parseDepsWatchSummary(serializeDepsWatchSummary({ packages: ["a"], factors }))?.packages,
    ).toEqual([]);
  });
});

describe("listAlertedOpenDepsPrs (the briefing's read)", () => {
  function seed(db: Database): void {
    pr(db, { id: "p1", repo: "acme/pay", number: 3, title: "Bump a" });
    pr(db, { id: "p2", repo: "acme/pay", number: 1, title: "Bump b" });
    pr(db, { id: "p3", repo: "acme/api", number: 9, title: "Bump c" });
    pr(db, { id: "closed", state: "closed" });
    pr(db, { id: "merged", state: "merged" });
    pr(db, { id: "quiet" });
    upsertDepsWatchMarker(db, marker({ itemId: id("p1"), score: 0.7, evaluatedAtMs: NOW - 10 }));
    upsertDepsWatchMarker(db, marker({ itemId: id("p2"), score: 0.7, evaluatedAtMs: NOW }));
    upsertDepsWatchMarker(
      db,
      marker({ itemId: id("p3"), score: 0.9, evaluatedAtMs: NOW, firstRun: true }),
    );
    upsertDepsWatchMarker(db, marker({ itemId: id("closed") }));
    upsertDepsWatchMarker(db, marker({ itemId: id("merged") }));
    upsertDepsWatchMarker(db, marker({ itemId: id("quiet"), score: 0.3, alerted: false }));
    // A marker whose item is gone is not listed.
    upsertDepsWatchMarker(db, marker({ itemId: "github:gone" }));
  }

  test("every alerted open PR with no cutoff, highest score first, ties by repo then number", () => {
    const db = freshDb();
    seed(db);
    const rows = listAlertedOpenDepsPrs(db, null);
    expect(rows.map((r) => r.itemId)).toEqual([id("p3"), id("p2"), id("p1")]);
    expect(rows[0]).toEqual({
      itemId: id("p3"),
      score: 0.9,
      evaluatedAtMs: NOW,
      summary: SUMMARY,
      repo: "acme/api",
      number: 9,
      title: "Bump c",
      url: "https://github.com/acme/api/pull/9",
    });
  });

  test("only markers evaluated at or after the cutoff (inclusive: shown twice, never lost)", () => {
    const db = freshDb();
    seed(db);
    expect(listAlertedOpenDepsPrs(db, NOW - 11).map((r) => r.itemId)).toEqual([
      id("p3"),
      id("p2"),
      id("p1"),
    ]);
    // A marker stamped in the cutoff's own millisecond is still listed.
    expect(listAlertedOpenDepsPrs(db, NOW - 10).map((r) => r.itemId)).toEqual([
      id("p3"),
      id("p2"),
      id("p1"),
    ]);
    expect(listAlertedOpenDepsPrs(db, NOW - 9).map((r) => r.itemId)).toEqual([id("p3"), id("p2")]);
    expect(listAlertedOpenDepsPrs(db, NOW).map((r) => r.itemId)).toEqual([id("p3"), id("p2")]);
    expect(listAlertedOpenDepsPrs(db, NOW + 1)).toEqual([]);
  });

  test("a PR row with no repo or number reads as '' and 0, and a bad summary as null", () => {
    const db = freshDb();
    upsertIndexedItem(db, {
      service: "github",
      type: "pr",
      externalId: "bare",
      title: "t",
      modifiedAt: NOW,
      syncedAt: NOW,
      metadata: { state: "open", number: -1 },
    });
    upsertDepsWatchMarker(db, marker({ itemId: id("bare") }));
    db.run("UPDATE deps_watch_marker SET summary_json = 'x'");
    expect(listAlertedOpenDepsPrs(db, null)).toEqual([
      {
        itemId: id("bare"),
        score: 0.8,
        evaluatedAtMs: NOW,
        summary: null,
        repo: "",
        number: 0,
        title: "t",
        url: null,
      },
    ]);
  });

  test("the order breaks a full tie on the item id", () => {
    const base = {
      score: 0.7,
      evaluatedAtMs: 1,
      summary: null,
      repo: "r",
      number: 1,
      title: "t",
      url: null,
    };
    const a = { ...base, itemId: "a" };
    const b = { ...base, itemId: "b" };
    expect([b, a].sort(compareAlertedDepsPrs).map((r) => r.itemId)).toEqual(["a", "b"]);
  });
});
