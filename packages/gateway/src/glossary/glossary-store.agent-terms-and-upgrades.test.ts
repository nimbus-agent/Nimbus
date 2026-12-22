import { describe, expect, test } from "bun:test";
import { dbRun } from "../db/write.ts";
import { sourceTypesFor } from "../sources/source-kinds.ts";
import {
  type AgentTermUpsert,
  clearGlossary,
  computeTermStats,
  deleteAgentTerm,
  demoteTerm,
  getTerm,
  listAllKeys,
  markConsolidated,
  markVetoed,
  readPassState,
  selectSnippetUpgradeBatch,
  termOwnership,
  upsertAgentTerm,
  upsertCandidate,
  upsertManualTerm,
  writePassState,
} from "./glossary-store.ts";
import { BUILTIN_SETS, setupGlossaryStoreTests } from "./testing/glossary-store.test-helpers.ts";

const own = setupGlossaryStoreTests();
const { seedItem, seedCandidate, consolidate } = own;

describe("agent terms (capture sink)", () => {
  const agent = (captureId: string, definition = "agent def"): AgentTermUpsert => ({
    termKey: "wal",
    displayTerm: "WAL",
    definition,
    synonyms: ["write-ahead log"],
    captureId,
    stats: computeTermStats(own.db, "wal", sourceTypesFor("glossary")),
    score: 0,
    nowMs: 10,
  });

  test("upsertAgentTerm inserts a consolidated 'agent' row owned by the capture", () => {
    expect(upsertAgentTerm(own.db, agent("cap_1"))).toBe(true);
    expect(termOwnership(own.db, "wal")).toEqual({
      status: "consolidated",
      definitionSource: "agent",
      captureId: "cap_1",
    });
    expect(getTerm(own.db, "wal")?.definition).toBe("agent def");
  });

  test("a mentioned term keeps its evidence window", () => {
    seedItem({ externalId: "w1", title: "t", body: "the wal is flushed", modifiedAt: 500 });
    expect(upsertAgentTerm(own.db, agent("cap_1"))).toBe(true);
    expect(getTerm(own.db, "wal")?.firstSeenAt).toBe(500);
    expect(getTerm(own.db, "wal")?.docFreq).toBe(1);
  });

  test("an unmentioned term is stamped with nowMs for first/last seen", () => {
    expect(upsertAgentTerm(own.db, agent("cap_1"))).toBe(true);
    expect(getTerm(own.db, "wal")?.firstSeenAt).toBe(10);
    expect(getTerm(own.db, "wal")?.lastSeenAt).toBe(10);
  });

  test("takes over an llm/snippet row, and an earlier agent row (ownership moves)", () => {
    seedCandidate("wal", 1);
    consolidate("wal", 5, []);
    expect(upsertAgentTerm(own.db, agent("cap_1"))).toBe(true);
    expect(upsertAgentTerm(own.db, agent("cap_2", "newer"))).toBe(true);
    expect(termOwnership(own.db, "wal")?.captureId).toBe("cap_2");
    expect(getTerm(own.db, "wal")?.definition).toBe("newer");
  });

  test("takes over a model-vetoed row: the owner's explicit accept outranks the classifier", () => {
    seedCandidate("wal", 1);
    markVetoed(own.db, "wal", 3);
    expect(termOwnership(own.db, "wal")?.status).toBe("vetoed"); // positive control
    expect(upsertAgentTerm(own.db, agent("cap_1"))).toBe(true);
    expect(termOwnership(own.db, "wal")).toEqual({
      status: "consolidated",
      definitionSource: "agent",
      captureId: "cap_1",
    });
  });

  test("never takes over a manual row", () => {
    seedCandidate("wal", 1);
    upsertManualTerm(own.db, {
      termKey: "wal",
      displayTerm: "WAL",
      definition: "mine",
      synonyms: [],
      nearMisses: [],
      stats: computeTermStats(own.db, "wal", sourceTypesFor("glossary")),
      score: 0,
      nowMs: 4,
    });
    expect(upsertAgentTerm(own.db, agent("cap_1"))).toBe(false);
    expect(getTerm(own.db, "wal")?.definition).toBe("mine");
  });

  test("termOwnership is null for an unknown key", () => {
    expect(termOwnership(own.db, "nope")).toBeNull();
  });

  test("deleteAgentTerm deletes only while the capture owns the row", () => {
    upsertAgentTerm(own.db, agent("cap_1"));
    upsertAgentTerm(own.db, agent("cap_2"));
    expect(deleteAgentTerm(own.db, "wal", "cap_1")).toBe(false);
    expect(deleteAgentTerm(own.db, "wal", "cap_2")).toBe(true);
    expect(getTerm(own.db, "wal")).toBeNull();
  });

  test("a mined sighting refreshes stats but keeps the agent display_term and definition", () => {
    upsertAgentTerm(own.db, agent("cap_1"));
    upsertCandidate(own.db, {
      key: "wal",
      surface: "Wal",
      form: "acronym",
      stats: {
        docFreq: 9,
        serviceSpread: 1,
        firstSeenAt: 1,
        lastSeenAt: 2,
        topSources: [],
        contributingTypes: [],
      },
      score: 9,
      nowMs: 11,
    });
    const t = getTerm(own.db, "wal");
    expect(t?.displayTerm).toBe("WAL");
    expect(t?.definitionSource).toBe("agent");
    expect(t?.definition).toBe("agent def");
    expect(t?.docFreq).toBe(9);
  });

  test("markConsolidated / markVetoed / demoteTerm leave an agent row untouched", () => {
    upsertAgentTerm(own.db, agent("cap_1"));
    markConsolidated(own.db, {
      termKey: "wal",
      definition: "llm",
      definitionSource: "llm",
      definitionLocal: false,
      synonyms: [],
      nearMisses: [],
      nowMs: 20,
    });
    markVetoed(own.db, "wal", 21);
    demoteTerm(own.db, "wal", 22);
    expect(termOwnership(own.db, "wal")).toEqual({
      status: "consolidated",
      definitionSource: "agent",
      captureId: "cap_1",
    });
    expect(getTerm(own.db, "wal")?.definition).toBe("agent def");
  });

  test("clearGlossary (--rebuild) keeps agent rows but still resets the watermark", () => {
    upsertAgentTerm(own.db, agent("cap_1"));
    seedCandidate("other", 1);
    writePassState(own.db, {
      watermarkMs: 50,
      watermarkId: "x",
      lastPassAt: 1,
      lastPassNew: 0,
      scannedItems: 1,
    });
    clearGlossary(own.db);
    expect(listAllKeys(own.db)).toEqual(["wal"]);
    expect(readPassState(own.db).watermarkMs).toBe(0);
    expect(own.db.query("SELECT COUNT(*) AS n FROM glossary_pass_state").get()).toEqual({ n: 0 });
  });
});

describe("selectSnippetUpgradeBatch", () => {
  const OPTS = { nowMs: 1_000_000, retryBaseCooldownMs: 60_000 };

  function seedConsolidated(
    key: string,
    p: { source: "llm" | "snippet"; score: number; attempts?: number; lastAttemptAt?: number },
  ): void {
    dbRun(
      own.db,
      `INSERT INTO glossary_term
         (term_key, display_term, status, definition, definition_source, doc_freq,
          service_spread, score, form, first_seen_at, last_seen_at, attempts,
          last_attempt_at, updated_at)
       VALUES (?, ?, 'consolidated', 'def', ?, 5, 2, ?, 'acronym', 1, 2, ?, ?, 1)`,
      [key, key.toUpperCase(), p.source, p.score, p.attempts ?? 0, p.lastAttemptAt ?? 0],
    );
  }

  test("selects only consolidated snippet-sourced rows", () => {
    seedConsolidated("cdr", { source: "snippet", score: 10 });
    seedConsolidated("slo", { source: "llm", score: 99 });
    dbRun(
      own.db,
      `INSERT INTO glossary_term
         (term_key, display_term, status, doc_freq, service_spread, score, form,
          first_seen_at, last_seen_at, updated_at)
       VALUES ('pend', 'PEND', 'pending', 5, 2, 50, 'acronym', 1, 2, 1)`,
      [],
    );
    // A pending row with definition_source already set to 'snippet' — e.g. a
    // demoted-then-not-yet-reconsolidated term. Without the `status =
    // 'consolidated'` half of the WHERE clause, this row alone would prove
    // nothing wrong: it is the only fixture row that makes that half
    // load-bearing (dropping it, `slo` is still excluded by its 'llm' source
    // and `pend` by its NULL source).
    dbRun(
      own.db,
      `INSERT INTO glossary_term
         (term_key, display_term, status, definition_source, doc_freq, service_spread,
          score, form, first_seen_at, last_seen_at, updated_at)
       VALUES ('pend_snip', 'PEND_SNIP', 'pending', 'snippet', 5, 2, 75, 'acronym', 1, 2, 1)`,
      [],
    );
    expect(selectSnippetUpgradeBatch(own.db, 10, OPTS, BUILTIN_SETS).map((t) => t.termKey)).toEqual(
      ["cdr"],
    );
  });

  // Ordering, not count: a count-only assertion passes under either ordering.
  test("rotates round-robin by last_attempt_at ascending", () => {
    seedConsolidated("recent", { source: "snippet", score: 99, lastAttemptAt: 900_000 });
    seedConsolidated("never", { source: "snippet", score: 1, lastAttemptAt: 0 });
    seedConsolidated("middle", { source: "snippet", score: 50, lastAttemptAt: 400_000 });
    expect(selectSnippetUpgradeBatch(own.db, 10, OPTS, BUILTIN_SETS).map((t) => t.termKey)).toEqual(
      ["never", "middle", "recent"],
    );
  });

  test("withholds a term still inside its exponential backoff", () => {
    // attempts=1 -> cooldown 60_000; last attempt at 999_000 -> due at 1_059_000 > now.
    seedConsolidated("cdr", { source: "snippet", score: 10, attempts: 1, lastAttemptAt: 999_000 });
    expect(selectSnippetUpgradeBatch(own.db, 10, OPTS, BUILTIN_SETS)).toEqual([]);
  });

  test("admits a term whose backoff has elapsed", () => {
    seedConsolidated("cdr", { source: "snippet", score: 10, attempts: 1, lastAttemptAt: 100_000 });
    expect(selectSnippetUpgradeBatch(own.db, 10, OPTS, BUILTIN_SETS).map((t) => t.termKey)).toEqual(
      ["cdr"],
    );
  });

  // SQLite treats LIMIT -1 as UNLIMITED, so a subtraction-derived caller that
  // goes negative would silently select the whole snippet population.
  test("returns nothing for a zero or negative limit", () => {
    seedConsolidated("cdr", { source: "snippet", score: 10 });
    expect(selectSnippetUpgradeBatch(own.db, 0, OPTS, BUILTIN_SETS)).toEqual([]);
    expect(selectSnippetUpgradeBatch(own.db, -1, OPTS, BUILTIN_SETS)).toEqual([]);
  });
});

test("markConsolidated stamps last_attempt_at", () => {
  dbRun(
    own.db,
    `INSERT INTO glossary_term
       (term_key, display_term, status, doc_freq, service_spread, score, form,
        first_seen_at, last_seen_at, updated_at)
     VALUES ('cdr', 'CDR', 'pending', 5, 2, 10, 'acronym', 1, 2, 1)`,
    [],
  );
  markConsolidated(own.db, {
    termKey: "cdr",
    definition: "d",
    definitionSource: "llm",
    definitionLocal: false,
    synonyms: [],
    nearMisses: [],
    nowMs: 777,
  });
  const row = own.db
    .query("SELECT last_attempt_at FROM glossary_term WHERE term_key = 'cdr'")
    .get() as { last_attempt_at: number };
  expect(row.last_attempt_at).toBe(777);
});
