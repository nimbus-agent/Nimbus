import { expect, test } from "bun:test";
import { BUILTIN_SOURCE_MAPPING } from "../sources/source-mapping.ts";
import {
  applyStats,
  countByStatus,
  demoteTerm,
  findBySynonym,
  getTerm,
  listConsolidated,
  markVetoed,
  recordAttempt,
  retryCooldownMs,
  selectPendingBatch,
  selectStaleForRecheck,
} from "./glossary-store.ts";
import { glossarySets } from "./glossary-visibility.ts";
import {
  BUILTIN_SETS,
  QUEUE,
  setupGlossaryStoreTests,
} from "./testing/glossary-store.test-helpers.ts";

const own = setupGlossaryStoreTests();
const { seedCandidate, consolidate } = own;

test("markVetoed is sticky and keeps the row out of the pending batch", () => {
  seedCandidate("cdr");
  markVetoed(own.db, "cdr", 2000);
  expect(getTerm(own.db, "cdr")?.status).toBe("vetoed");
  expect(selectPendingBatch(own.db, 10, QUEUE, BUILTIN_SETS)).toHaveLength(0);
});

test("selectPendingBatch orders by score descending and honours the limit", () => {
  seedCandidate("low", 1);
  seedCandidate("high", 9);
  seedCandidate("mid", 5);
  expect(selectPendingBatch(own.db, 2, QUEUE, BUILTIN_SETS).map((t) => t.termKey)).toEqual([
    "high",
    "mid",
  ]);
});

test("a freshly-attempted term is withheld while its backoff is active", () => {
  seedCandidate("high", 9);
  seedCandidate("low", 1);
  recordAttempt(own.db, "high", 10_000);
  const batch = selectPendingBatch(
    own.db,
    10,
    {
      nowMs: 10_500,
      retryBaseCooldownMs: 1000,
      minDocFreq: 0,
    },
    BUILTIN_SETS,
  );
  expect(batch.map((t) => t.termKey)).toEqual(["low"]);
});

test("a term returns to the queue once its backoff expires", () => {
  seedCandidate("high", 9);
  recordAttempt(own.db, "high", 10_000);
  const batch = selectPendingBatch(
    own.db,
    10,
    {
      nowMs: 12_000,
      retryBaseCooldownMs: 1000,
      minDocFreq: 0,
    },
    BUILTIN_SETS,
  );
  expect(batch.map((t) => t.termKey)).toEqual(["high"]);
});

test("backoff grows with repeated failures", () => {
  seedCandidate("high", 9);
  recordAttempt(own.db, "high", 0);
  recordAttempt(own.db, "high", 0);
  recordAttempt(own.db, "high", 0);
  // attempts=3 -> base * 2^2 = 4000 ms
  expect(
    selectPendingBatch(
      own.db,
      10,
      { nowMs: 3000, retryBaseCooldownMs: 1000, minDocFreq: 0 },
      BUILTIN_SETS,
    ),
  ).toHaveLength(0);
  expect(
    selectPendingBatch(
      own.db,
      10,
      { nowMs: 5000, retryBaseCooldownMs: 1000, minDocFreq: 0 },
      BUILTIN_SETS,
    ),
  ).toHaveLength(1);
});

test("selectPendingBatch excludes a term demoted below the floor", () => {
  seedCandidate("cdr"); // docFreq 3, above the floor
  seedCandidate("slo"); // docFreq 3, above the floor
  // Simulate what `reconcilePass` does to a term whose sources vanished:
  // demote to pending and zero out its statistics/score.
  demoteTerm(own.db, "cdr", 3000);
  applyStats(
    own.db,
    "cdr",
    {
      docFreq: 1,
      serviceSpread: 1,
      firstSeenAt: 1,
      lastSeenAt: 2,
      topSources: [],
      contributingTypes: [],
    },
    0,
    3000,
  );

  const batch = selectPendingBatch(
    own.db,
    10,
    {
      nowMs: 10_000,
      retryBaseCooldownMs: 1000,
      minDocFreq: 3,
    },
    BUILTIN_SETS,
  );
  expect(batch.map((t) => t.termKey)).toEqual(["slo"]);
  expect(getTerm(own.db, "cdr")?.status).toBe("pending");
});

test("retryCooldownMs caps at 24 hours", () => {
  expect(retryCooldownMs(50, 1000)).toBe(24 * 60 * 60 * 1000);
  expect(retryCooldownMs(0, 1000)).toBe(0);
});

test("selectStaleForRecheck returns consolidated rows oldest-verified first", () => {
  seedCandidate("a");
  seedCandidate("b");
  consolidate("a", 5000);
  consolidate("b", 5000);
  applyStats(
    own.db,
    "b",
    {
      docFreq: 3,
      serviceSpread: 1,
      firstSeenAt: 1,
      lastSeenAt: 2,
      topSources: [],
      contributingTypes: [],
    },
    1,
    9000,
  );
  expect(selectStaleForRecheck(own.db, 1, 20_000)[0]?.termKey).toBe("a");
});

test("selectStaleForRecheck skips terms verified after the cutoff", () => {
  seedCandidate("a");
  consolidate("a", 5000);
  expect(selectStaleForRecheck(own.db, 10, 4000)).toHaveLength(0);
  expect(selectStaleForRecheck(own.db, 10, 6000)).toHaveLength(1);
});

test("findBySynonym resolves the canonical term", () => {
  seedCandidate("cdr");
  consolidate("cdr", 2000, ["change data record"]);
  const sets = glossarySets(own.db, BUILTIN_SOURCE_MAPPING);
  expect(findBySynonym(own.db, "change data record", sets)?.termKey).toBe("cdr");
  expect(findBySynonym(own.db, "nope", sets)).toBeNull();
});

test("demoteTerm returns a consolidated row to pending and clears its definition", () => {
  seedCandidate("cdr");
  consolidate("cdr");
  demoteTerm(own.db, "cdr", 3000);
  const t = getTerm(own.db, "cdr");
  expect(t?.status).toBe("pending");
  expect(t?.definition).toBeNull();
});

test("countByStatus reports totals", () => {
  seedCandidate("a");
  seedCandidate("b");
  consolidate("a");
  markVetoed(own.db, "b", 2000);
  const c = countByStatus(own.db, glossarySets(own.db, BUILTIN_SOURCE_MAPPING));
  expect(c.total).toBe(1);
  expect(c.vetoed).toBe(1);
});

test("listConsolidated is ranked by score", () => {
  seedCandidate("low", 1);
  seedCandidate("high", 9);
  consolidate("low");
  consolidate("high");
  expect(listConsolidated(own.db, 10)[0]?.termKey).toBe("high");
});
