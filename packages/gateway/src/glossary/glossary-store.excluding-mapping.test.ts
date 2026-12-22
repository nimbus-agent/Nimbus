import { describe, expect, test } from "bun:test";
import { type LayerKind, mergeLayerDocs, parseLayerDoc } from "../config/layered-merge.ts";
import { dbRun } from "../db/write.ts";
import { sourceTypesFor } from "../sources/source-kinds.ts";
import { BUILTIN_SOURCE_MAPPING, resolveSourceMapping } from "../sources/source-mapping.ts";
import {
  applyStats,
  computeTermStats,
  countByStatus,
  countSnippetSourced,
  effectiveView,
  getTerm,
  hasEffectiveOccurrence,
  listConsolidated,
  listVisibleConsolidated,
  markVetoed,
  selectPendingBatch,
  selectSnippetUpgradeBatch,
  upsertAgentTerm,
  upsertManualTerm,
} from "./glossary-store.ts";
import type { GlossaryTerm } from "./glossary-types.ts";
import { glossarySets } from "./glossary-visibility.ts";
import { QUEUE, setupGlossaryStoreTests } from "./testing/glossary-store.test-helpers.ts";

const own = setupGlossaryStoreTests();
const { seedItem, seedCandidate, consolidate } = own;

// ---------------------------------------------------------------------------
// Effective-mapping visibility of the model queues (role packs P2, spec § 7)
// ---------------------------------------------------------------------------

describe("queues under an excluding mapping", () => {
  const mappingOf = (kind: LayerKind, body: string) =>
    resolveSourceMapping({
      doc: mergeLayerDocs([
        parseLayerDoc(
          { kind, id: kind, path: `/virtual/${kind}.toml` },
          `[sources]
${body}
`,
        ),
      ]),
    });
  const NO_SLACK = mappingOf("base", 'exclude = ["slack:message"]');

  function seedBacked(key: string, service: string, type: string, score: number): void {
    for (let i = 0; i < 3; i++) {
      seedItem({
        externalId: `${key}-${String(i)}`,
        service,
        type,
        title: `about ${key.toUpperCase()}`,
        body: `the ${key.toUpperCase()} thing`,
        modifiedAt: 100 + i,
      });
    }
    seedCandidate(key, score);
  }

  /** Counts FTS queries issued through `db.query` while `run` executes. */
  function ftsQueriesDuring(run: () => void): number {
    const original = own.db.query.bind(own.db);
    let n = 0;
    const spy = (sql: string) => {
      if (sql.includes("item_fts")) n++;
      return original(sql);
    };
    (own.db as unknown as { query: typeof spy }).query = spy;
    try {
      run();
    } finally {
      (own.db as unknown as { query: typeof original }).query = original;
    }
    return n;
  }

  test("exclude keeps a Slack-only pending term out of the model batch", () => {
    seedBacked("cdr", "slack", "message", 9);
    seedBacked("wal", "jira", "issue", 1);
    const sets = glossarySets(own.db, NO_SLACK);
    expect(sets.fast).toBe(false);

    expect(selectPendingBatch(own.db, 10, QUEUE, sets).map((t) => t.termKey)).toEqual(["wal"]);
    const kept = own.db
      .query("SELECT status, attempts FROM glossary_term WHERE term_key = 'cdr'")
      .get() as { status: string; attempts: number };
    expect(kept).toEqual({ status: "pending", attempts: 0 });
    // The built-in mapping still selects it.
    expect(
      selectPendingBatch(own.db, 10, QUEUE, glossarySets(own.db, BUILTIN_SOURCE_MAPPING)).map(
        (t) => t.termKey,
      ),
    ).toEqual(["cdr", "wal"]);
  });

  test("an excluded snippet term is skipped by the upgrade queue, not the manual one", () => {
    seedBacked("cdr", "slack", "message", 9);
    dbRun(
      own.db,
      "UPDATE glossary_term SET status = 'consolidated', definition = 'd', definition_source = 'snippet' WHERE term_key = 'cdr'",
      [],
    );
    seedBacked("lsn", "slack", "message", 5);
    dbRun(
      own.db,
      "UPDATE glossary_term SET definition_source = 'manual' WHERE term_key = 'lsn'",
      [],
    );
    const sets = glossarySets(own.db, NO_SLACK);
    const opts = { nowMs: 10_000, retryBaseCooldownMs: 1000 };
    expect(selectSnippetUpgradeBatch(own.db, 10, opts, sets)).toEqual([]);
    expect(selectPendingBatch(own.db, 10, QUEUE, sets).map((t) => t.termKey)).toEqual(["lsn"]);
  });

  test("the slow path still fills the limit past hidden rows", () => {
    seedBacked("aaa", "slack", "message", 9);
    seedBacked("bbb", "slack", "message", 8);
    seedBacked("ccc", "jira", "issue", 2);
    seedBacked("ddd", "jira", "issue", 1);
    const sets = glossarySets(own.db, NO_SLACK);
    expect(selectPendingBatch(own.db, 2, QUEUE, sets).map((t) => t.termKey)).toEqual([
      "ccc",
      "ddd",
    ]);
  });

  // More hidden rows than one over-fetch window (limit × 4) ranked ahead of the only visible one:
  // a fixed window would return nothing for as long as the exclusion lasts, since a hidden row is
  // never attempted and so never moves in the queue's order.
  test("the pending queue pages past more hidden rows than one window", () => {
    for (let i = 0; i < 6; i++) seedBacked(`hid${String(i)}`, "slack", "message", 50 - i);
    seedBacked("vis", "jira", "issue", 1);
    const sets = glossarySets(own.db, NO_SLACK);
    expect(selectPendingBatch(own.db, 1, QUEUE, sets).map((t) => t.termKey)).toEqual(["vis"]);
    const untouched = own.db
      .query("SELECT COUNT(*) AS n FROM glossary_term WHERE status = 'pending' AND attempts = 0")
      .get() as { n: number };
    expect(untouched.n).toBe(7);
  });

  test("the snippet upgrade queue pages past more hidden rows than one window", () => {
    for (let i = 0; i < 6; i++) seedBacked(`hid${String(i)}`, "slack", "message", 50 - i);
    seedBacked("vis", "jira", "issue", 1);
    dbRun(
      own.db,
      "UPDATE glossary_term SET status = 'consolidated', definition = 'd', definition_source = 'snippet', last_attempt_at = CASE WHEN term_key = 'vis' THEN 500 ELSE 0 END",
      [],
    );
    const sets = glossarySets(own.db, NO_SLACK);
    const opts = { nowMs: 10_000, retryBaseCooldownMs: 1000 };
    expect(selectSnippetUpgradeBatch(own.db, 1, opts, sets).map((t) => t.termKey)).toEqual(["vis"]);
  });

  test("fast path issues no FTS existence check", () => {
    seedBacked("cdr", "slack", "message", 9);
    const fast = glossarySets(own.db, BUILTIN_SOURCE_MAPPING);
    expect(fast.fast).toBe(true);
    expect(
      ftsQueriesDuring(() => {
        selectPendingBatch(own.db, 10, QUEUE, fast);
        selectSnippetUpgradeBatch(own.db, 10, { nowMs: 10_000, retryBaseCooldownMs: 1000 }, fast);
      }),
    ).toBe(0);
    // Positive control: the same spy does see the slow path's check.
    expect(
      ftsQueriesDuring(() => {
        selectPendingBatch(own.db, 10, QUEUE, glossarySets(own.db, NO_SLACK));
      }),
    ).toBeGreaterThan(0);
  });

  test("hasEffectiveOccurrence matches only the effective set", () => {
    seedBacked("cdr", "slack", "message", 9);
    expect(hasEffectiveOccurrence(own.db, "cdr", ["slack:message"])).toBe(true);
    expect(hasEffectiveOccurrence(own.db, "cdr", ["jira:issue"])).toBe(false);
    expect(hasEffectiveOccurrence(own.db, "cdr", [])).toBe(false);
    expect(hasEffectiveOccurrence(own.db, 'we"ird^(term)', ["slack:message"])).toBe(false);
  });
});

describe("consolidated reads under an excluding mapping", () => {
  const NO_SLACK = resolveSourceMapping({
    doc: mergeLayerDocs([
      parseLayerDoc(
        { kind: "base", id: "base", path: "/virtual/base.toml" },
        '[sources]\nexclude = ["slack:message"]\n',
      ),
    ]),
  });

  /** A consolidated mined term with `n` occurrences in `service:type`, stored stats fixed. */
  function seedConsolidatedIn(
    key: string,
    service: string,
    type: string,
    score: number,
    n = 1,
  ): void {
    for (let i = 0; i < n; i++) {
      seedItem({
        externalId: `${key}-${service}-${String(i)}`,
        service,
        type,
        title: `about ${key.toUpperCase()}`,
        body: `the ${key.toUpperCase()} thing`,
        modifiedAt: 100 + i,
      });
    }
    seedCandidate(key, score);
    consolidate(key);
  }

  function storedRow(key: string): unknown {
    return own.db.query("SELECT * FROM glossary_term WHERE term_key = ?").get(key);
  }

  test("listConsolidated breaks score ties by term_key", () => {
    seedConsolidatedIn("zzz", "jira", "issue", 5);
    seedConsolidatedIn("aaa", "jira", "issue", 5);
    seedConsolidatedIn("mmm", "jira", "issue", 5);
    expect(listConsolidated(own.db, 10).map((t) => t.termKey)).toEqual(["aaa", "mmm", "zzz"]);
  });

  test("paging with tied scores returns each visible term once", () => {
    for (let i = 0; i < 120; i++) {
      const key = `t${String(i).padStart(3, "0")}x`;
      if (i % 3 === 0) seedConsolidatedIn(key, "slack", "message", 7);
      else seedConsolidatedIn(key, "jira", "issue", 7);
    }
    const sets = glossarySets(own.db, NO_SLACK);
    expect(sets.fast).toBe(false);
    const keys = listVisibleConsolidated(own.db, 60, sets, { recomputeStats: false }).map(
      (t) => t.termKey,
    );
    expect(keys).toHaveLength(60);
    expect(new Set(keys).size).toBe(60);
    for (const k of keys) expect(Number(k.slice(1, 4)) % 3).not.toBe(0);
  });

  test("limit counts visible terms", () => {
    seedConsolidatedIn("hid", "slack", "message", 90);
    seedConsolidatedIn("hie", "slack", "message", 80);
    seedConsolidatedIn("hif", "slack", "message", 70);
    seedConsolidatedIn("vis", "jira", "issue", 2);
    seedConsolidatedIn("vit", "jira", "issue", 1);
    const sets = glossarySets(own.db, NO_SLACK);
    expect(
      listVisibleConsolidated(own.db, 2, sets, { recomputeStats: false }).map((t) => t.termKey),
    ).toEqual(["vis", "vit"]);
  });

  test("the fast path is listConsolidated unchanged", () => {
    seedConsolidatedIn("cdr", "slack", "message", 5);
    const sets = glossarySets(own.db, BUILTIN_SOURCE_MAPPING);
    expect(listVisibleConsolidated(own.db, 10, sets, { recomputeStats: true })).toEqual(
      listConsolidated(own.db, 10),
    );
  });

  test("manual and agent terms are never hidden", () => {
    seedConsolidatedIn("cdr", "slack", "message", 5);
    seedItem({ externalId: "m", title: "the LSN", body: "LSN", modifiedAt: 100 });
    seedItem({ externalId: "a", title: "the WAL", body: "WAL", modifiedAt: 100 });
    upsertManualTerm(own.db, {
      termKey: "lsn",
      displayTerm: "LSN",
      definition: "authored",
      synonyms: [],
      nearMisses: [],
      stats: computeTermStats(own.db, "lsn", sourceTypesFor("glossary")),
      score: 1,
      nowMs: 1000,
    });
    upsertAgentTerm(own.db, {
      termKey: "wal",
      displayTerm: "WAL",
      definition: "accepted",
      synonyms: [],
      captureId: "cap1",
      stats: computeTermStats(own.db, "wal", sourceTypesFor("glossary")),
      score: 1,
      nowMs: 1000,
    });
    const sets = glossarySets(own.db, NO_SLACK);
    expect(
      listVisibleConsolidated(own.db, 10, sets, { recomputeStats: true })
        .map((t) => t.termKey)
        .sort(),
    ).toEqual(["lsn", "wal"]);
    expect(countByStatus(own.db, sets).total).toBe(2);
  });

  test("recomputeStats shows effective stats only and never writes them", () => {
    seedConsolidatedIn("cdr", "slack", "message", 5, 3);
    for (let i = 0; i < 2; i++) {
      seedItem({
        externalId: `cdr-jira-${String(i)}`,
        service: "jira",
        type: "issue",
        title: "the CDR ticket",
        body: "CDR",
        modifiedAt: 500 + i,
      });
    }
    applyStats(own.db, "cdr", computeTermStats(own.db, "cdr", sourceTypesFor("glossary")), 5, 3000);
    const before = storedRow("cdr");
    expect((before as { doc_freq: number }).doc_freq).toBe(5);
    const sets = glossarySets(own.db, NO_SLACK);
    const [shown] = listVisibleConsolidated(own.db, 10, sets, { recomputeStats: true });
    expect(shown?.docFreq).toBe(2);
    expect(shown?.serviceSpread).toBe(1);
    expect(shown?.topSources.every((s) => s.service === "jira")).toBe(true);
    const viewed = effectiveView(own.db, getTerm(own.db, "cdr") as GlossaryTerm, sets);
    expect(viewed.docFreq).toBe(2);
    expect(storedRow("cdr")).toEqual(before);
    // Without recompute, the stored figures pass through.
    expect(listVisibleConsolidated(own.db, 10, sets, { recomputeStats: false })[0]?.docFreq).toBe(
      5,
    );
    // Identity on the fast path.
    const fast = glossarySets(own.db, BUILTIN_SOURCE_MAPPING);
    expect(effectiveView(own.db, getTerm(own.db, "cdr") as GlossaryTerm, fast).docFreq).toBe(5);
  });

  test("countByStatus counts visible consolidated terms; pending and vetoed stay whole-table", () => {
    seedConsolidatedIn("cdr", "slack", "message", 5);
    seedConsolidatedIn("wal", "jira", "issue", 5);
    seedItem({ externalId: "p", title: "the LSN", body: "LSN", modifiedAt: 100 });
    seedCandidate("lsn"); // pending, Slack-only
    seedCandidate("xid");
    markVetoed(own.db, "xid", 3000);
    const slow = countByStatus(own.db, glossarySets(own.db, NO_SLACK));
    expect(slow).toMatchObject({ total: 1, hidden: 1, pending: 1, vetoed: 1 });
    const fast = countByStatus(own.db, glossarySets(own.db, BUILTIN_SOURCE_MAPPING));
    expect(fast).toMatchObject({ total: 2, hidden: 0, pending: 1, vetoed: 1 });
  });

  test("countByStatus's fast path issues no FTS query", () => {
    seedConsolidatedIn("cdr", "slack", "message", 5);
    const fast = glossarySets(own.db, BUILTIN_SOURCE_MAPPING);
    const slow = glossarySets(own.db, NO_SLACK);
    const original = own.db.query.bind(own.db);
    let n = 0;
    const spy = (sql: string) => {
      if (sql.includes("item_fts")) n++;
      return original(sql);
    };
    (own.db as unknown as { query: typeof spy }).query = spy;
    try {
      countByStatus(own.db, fast);
      expect(n).toBe(0);
      countByStatus(own.db, slow);
      expect(n).toBeGreaterThan(0); // positive control
    } finally {
      (own.db as unknown as { query: typeof original }).query = original;
    }
  });

  test("countByStatus over 500 consolidated terms with one type excluded stays under 2 s", () => {
    own.db.transaction(() => {
      for (let i = 0; i < 500; i++) {
        const key = `k${String(i).padStart(3, "0")}q`;
        if (i % 2 === 0) seedConsolidatedIn(key, "slack", "message", 3);
        else seedConsolidatedIn(key, "jira", "issue", 3);
      }
    })();
    const sets = glossarySets(own.db, NO_SLACK);
    const start = performance.now();
    const counts = countByStatus(own.db, sets);
    const elapsed = performance.now() - start;
    expect(counts.total).toBe(250);
    expect(elapsed).toBeLessThan(2000);
  });

  test("countSnippetSourced counts visible snippet terms on the slow path only", () => {
    seedConsolidatedIn("cdr", "slack", "message", 5);
    seedConsolidatedIn("wal", "jira", "issue", 5);
    dbRun(own.db, "UPDATE glossary_term SET definition_source = 'snippet'", []);
    expect(countSnippetSourced(own.db, glossarySets(own.db, NO_SLACK))).toBe(1);
    expect(countSnippetSourced(own.db, glossarySets(own.db, BUILTIN_SOURCE_MAPPING))).toBe(2);
  });

  test("list mode with recomputeStats at limit 50 over 300 terms stays under 2 s", () => {
    own.db.transaction(() => {
      for (let i = 0; i < 300; i++) {
        const key = `r${String(i).padStart(3, "0")}q`;
        if (i % 2 === 0) seedConsolidatedIn(key, "slack", "message", 3);
        else seedConsolidatedIn(key, "jira", "issue", 3);
      }
    })();
    const sets = glossarySets(own.db, NO_SLACK);
    const start = performance.now();
    const rows = listVisibleConsolidated(own.db, 50, sets, { recomputeStats: true });
    const elapsed = performance.now() - start;
    expect(rows).toHaveLength(50);
    expect(elapsed).toBeLessThan(2000);
  });
});
