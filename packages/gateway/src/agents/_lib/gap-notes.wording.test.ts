/**
 * A `## Gaps` line is read by the person who ran the command. `nimbus wow` shows one to a new user
 * in their first minute. They used to be written for whoever maintains the relationship graph:
 * "`merged_as` edges are defined in the schema but not yet emitted by the graph populator",
 * "Messages emit `mentions` since 1a", "Phase 5 Wave D will populate `dashboard` via Metabase".
 * Some were also no longer true (the graph does record `merged_as`; dashboards are indexed).
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { LocalIndex } from "../../index/local-index.ts";
import {
  detectMissingEntityType,
  detectMissingRelationEmit,
  detectMissingRelationToEntityType,
  remediationForEntityType,
} from "./gap-notes.ts";

/** Words that name how Nimbus is built or planned, not what the reader is missing. */
const INTERNAL =
  /populator|\bemit|\bedges?\b|schema|graph entit|Phase \d|Wave [A-Z]|since 1a|follow-up|granularity/i;

const open: Database[] = [];
afterEach(() => {
  for (const db of open.splice(0)) db.close();
});
function freshDb(): Database {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  open.push(db);
  return db;
}

describe("gap notes are written for the reader", () => {
  test.each(["reviewed", "merged_as", "mentions", "affects", "some_new_relation"])(
    "no %s link: says what is missing, in plain words",
    (relation) => {
      const note = detectMissingRelationEmit(freshDb(), relation);
      expect(note?.detail).toBeDefined();
      expect(note?.detail).not.toMatch(INTERNAL);
    },
  );

  test("names the thing, not the relation type, for the links a brief asks about", () => {
    const db = freshDb();
    expect(detectMissingRelationEmit(db, "merged_as")?.detail).toBe(
      "Nothing in the index links a pull request to the commit it was merged as.",
    );
    expect(detectMissingRelationEmit(db, "mentions")?.detail).toBe(
      "Nothing in the index records a message that mentions this.",
    );
    expect(detectMissingRelationToEntityType(db, "resolves", "issue")?.detail).toBe(
      "Nothing in the index links a pull request to an issue it resolves.",
    );
    expect(detectMissingRelationToEntityType(db, "opened", "issue")?.detail).toBe(
      "Nothing in the index records who opened an issue.",
    );
  });

  test("a link with no wording of its own still reads as a sentence about the index", () => {
    const db = freshDb();
    expect(detectMissingRelationEmit(db, "some_new_relation")?.detail).toBe(
      "Nothing in the index records a `some_new_relation` link yet.",
    );
    expect(detectMissingRelationToEntityType(db, "some_new_relation", "widget")?.detail).toBe(
      "Nothing in the index records a `some_new_relation` link to a `widget` yet.",
    );
  });

  test.each([
    ["resolves", "issue"],
    ["resolves", "incident"],
    ["opened", "issue"],
    ["assigned", "error_issue"],
  ])("no %s link to %s: plain words", (relation, target) => {
    const note = detectMissingRelationToEntityType(freshDb(), relation, target);
    expect(note?.detail).not.toMatch(INTERNAL);
  });

  test.each([
    "dashboard",
    "data_model",
    "upstream_refs",
    "incident",
    "error_issue",
    "alert",
    "pipeline_run",
  ])("what to do about a missing %s: plain words", (type) => {
    expect(remediationForEntityType(type)).toBeDefined();
    expect(remediationForEntityType(type)).not.toMatch(INTERNAL);
  });

  test("a missing kind of item keeps its name first in backticks, and plain words after", () => {
    // `aggregateMissingEntityTypes` reads the kind from the first backticked word.
    const note = detectMissingEntityType(freshDb(), "dashboard");
    expect(note?.detail).toBe(
      "No `dashboard` items in the index could be used here — 0 considered.",
    );
    expect(note?.detail).not.toMatch(INTERNAL);
  });

  test("dashboards and data models name connectors that exist, not a plan", () => {
    expect(remediationForEntityType("dashboard")).toContain("Grafana");
    expect(remediationForEntityType("dashboard")).toContain("nimbus connector auth");
    expect(remediationForEntityType("data_model")).toContain("Snowflake");
  });

  test("pipelines: says Nimbus does not do this yet, and that there is nothing to configure", () => {
    expect(remediationForEntityType("pipeline_run")).toMatch(/does not .* yet/);
    expect(remediationForEntityType("pipeline_run")).toContain("Nothing to configure");
  });
});
