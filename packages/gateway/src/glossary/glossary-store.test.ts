import { expect, test } from "bun:test";
import { upsertIndexedItem } from "../index/item-store.ts";
import { sourceTypesFor } from "../sources/source-kinds.ts";
import {
  clearGlossary,
  computeTermStats,
  getTerm,
  listAllKeys,
  readPassState,
  writePassState,
} from "./glossary-store.ts";
import { setupGlossaryStoreTests } from "./testing/glossary-store.test-helpers.ts";

const own = setupGlossaryStoreTests();
const { seedItem, seedCandidate, consolidate } = own;

test("computeTermStats counts distinct citing items and services", () => {
  seedItem({ externalId: "a", title: "CDR rollout", body: "the CDR is live", modifiedAt: 100 });
  seedItem({ externalId: "b", title: "more CDR", body: "CDR again", modifiedAt: 300 });
  seedItem({
    externalId: "c",
    service: "jira",
    type: "issue",
    title: "CDR ticket",
    body: "CDR work",
    modifiedAt: 200,
  });
  const s = computeTermStats(own.db, "cdr", sourceTypesFor("glossary"));
  expect(s.docFreq).toBe(3);
  expect(s.serviceSpread).toBe(2);
  expect(s.firstSeenAt).toBe(100);
  expect(s.lastSeenAt).toBe(300);
});

test("computeTermStats ignores an allowlisted type carried by a non-allowlisted service", () => {
  // `issue` is an allowlisted BARE type (linear/jira/github/gitlab), but
  // `wiz:issue` is a cloud-security-posture finding, not team prose. Filtering
  // on the bare type alone would mine it — and, because service_spread is a
  // geometric multiplier in scoreTerm, inflate every term it mentions.
  seedItem({ externalId: "a", title: "CDR rollout", body: "the CDR is live", modifiedAt: 100 });
  seedItem({
    externalId: "w",
    service: "wiz",
    type: "issue",
    title: "CDR exposure",
    body: "CDR bucket is public",
    modifiedAt: 200,
  });
  const s = computeTermStats(own.db, "cdr", sourceTypesFor("glossary"));
  expect(s.docFreq).toBe(1);
  expect(s.serviceSpread).toBe(1);
  expect(s.topSources.map((t) => t.service)).toEqual(["slack"]);
});

test("computeTermStats returns at most five top sources", () => {
  for (let i = 0; i < 8; i++) {
    seedItem({ externalId: `i${String(i)}`, title: "CDR", body: "CDR here", modifiedAt: 100 + i });
  }
  expect(computeTermStats(own.db, "cdr", sourceTypesFor("glossary")).topSources).toHaveLength(5);
});

test("computeTermStats is zero for an absent term", () => {
  expect(computeTermStats(own.db, "nosuchterm", sourceTypesFor("glossary")).docFreq).toBe(0);
});

test("computeTermStats ignores item types outside the source scope", () => {
  upsertIndexedItem(own.db, {
    service: "gmail",
    type: "email",
    externalId: "e1",
    title: "CDR in mail",
    bodyPreview: "CDR private",
    modifiedAt: 100,
    syncedAt: 100,
  });
  expect(computeTermStats(own.db, "cdr", sourceTypesFor("glossary")).docFreq).toBe(0);
});

test("computeTermStats drops to zero after the citing item is deleted", () => {
  seedItem({ externalId: "a", title: "CDR", body: "CDR", modifiedAt: 100 });
  expect(computeTermStats(own.db, "cdr", sourceTypesFor("glossary")).docFreq).toBe(1);
  own.db.run("DELETE FROM item");
  expect(computeTermStats(own.db, "cdr", sourceTypesFor("glossary")).docFreq).toBe(0);
});

test("upsertCandidate inserts pending and getTerm round-trips it", () => {
  seedCandidate("cdr");
  const t = getTerm(own.db, "cdr");
  expect(t?.status).toBe("pending");
  expect(t?.displayTerm).toBe("CDR");
  expect(t?.docFreq).toBe(3);
});

test("upsertCandidate never downgrades a consolidated row", () => {
  seedCandidate("cdr");
  consolidate("cdr");
  seedCandidate("cdr");
  expect(getTerm(own.db, "cdr")?.status).toBe("consolidated");
});

test("a hyphenated term is matched (documented phrase-equivalence)", () => {
  seedItem({
    externalId: "h1",
    title: "caching",
    body: "we use write-behind caching",
    modifiedAt: 100,
  });
  seedItem({ externalId: "h2", title: "caching", body: "write-behind again", modifiedAt: 101 });
  expect(computeTermStats(own.db, "write-behind", sourceTypesFor("glossary")).docFreq).toBe(2);
});

test("hyphenated matching is phrase-equivalent — unhyphenated prose also counts", () => {
  // Asserts ACTUAL FTS5 unicode61 behaviour, not an ideal: `-` is a token
  // separator, so this is a phrase search for `write behind`. Documented in
  // `ftsQuery`. If this ever starts failing, the tokenizer changed.
  seedItem({
    externalId: "h1",
    title: "caching",
    body: "we use write-behind caching",
    modifiedAt: 100,
  });
  seedItem({
    externalId: "h2",
    title: "prose",
    body: "we write behind the scenes",
    modifiedAt: 101,
  });
  expect(computeTermStats(own.db, "write-behind", sourceTypesFor("glossary")).docFreq).toBe(2);
});

test("an underscored term is matched", () => {
  seedItem({ externalId: "u1", title: "keys", body: "set the shard_key first", modifiedAt: 100 });
  expect(computeTermStats(own.db, "shard_key", sourceTypesFor("glossary")).docFreq).toBe(1);
});

test("a term key with FTS-hostile characters degrades to zero, never throws", () => {
  expect(() => computeTermStats(own.db, 'we"ird^(term)', sourceTypesFor("glossary"))).not.toThrow();
});

test("pass state defaults to a zero watermark and round-trips", () => {
  expect(readPassState(own.db).watermarkMs).toBe(0);
  expect(readPassState(own.db).watermarkId).toBe("");
  writePassState(own.db, {
    watermarkMs: 42,
    watermarkId: "slack:m1",
    lastPassAt: 99,
    lastPassNew: 2,
    scannedItems: 7,
  });
  expect(readPassState(own.db).watermarkMs).toBe(42);
  expect(readPassState(own.db).watermarkId).toBe("slack:m1");
  writePassState(own.db, {
    watermarkMs: 50,
    watermarkId: "slack:m9",
    lastPassAt: 100,
    lastPassNew: 1,
    scannedItems: 8,
  });
  expect(readPassState(own.db).watermarkMs).toBe(50);
  expect(readPassState(own.db).watermarkId).toBe("slack:m9");
});

test("listAllKeys and clearGlossary", () => {
  seedCandidate("a");
  seedCandidate("b");
  expect(listAllKeys(own.db).sort()).toEqual(["a", "b"]);
  clearGlossary(own.db);
  expect(listAllKeys(own.db)).toEqual([]);
  expect(readPassState(own.db).watermarkMs).toBe(0);
});

test("computeTermStats with an empty source set is zero and never builds IN ()", () => {
  seedItem({ externalId: "a", title: "CDR rollout", body: "the CDR is live", modifiedAt: 100 });
  const s = computeTermStats(own.db, "cdr", []);
  expect(s.docFreq).toBe(0);
  expect(s.contributingTypes).toEqual([]);
});

test("computeTermStats lists the contributing service:type keys, sorted", () => {
  seedItem({ externalId: "a", title: "CDR rollout", body: "the CDR is live", modifiedAt: 100 });
  seedItem({
    externalId: "c",
    service: "jira",
    type: "issue",
    title: "CDR ticket",
    body: "CDR work",
    modifiedAt: 200,
  });
  const s = computeTermStats(own.db, "cdr", sourceTypesFor("glossary"));
  expect(s.contributingTypes).toEqual(["jira:issue", "slack:message"]);
});
