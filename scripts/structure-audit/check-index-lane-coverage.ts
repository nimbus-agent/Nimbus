#!/usr/bin/env bun

/**
 * Task 1.6 — census assembly for the index lane-coverage gate (spec B4).
 *
 * Assembles the already-committed Tasks 1.1–1.5 into one census over `packages/gateway/src/**`:
 * every production read predicate on `item.type` / `item.metadata.<key>` (plus the same shape on
 * `graph_entity`/`graph_relation`, carried for visibility only), every production write, and the
 * diff between them — which `item` reads no writer in the scoped corpus satisfies.
 *
 * `collectLaneCensus` is pure (no I/O, no filesystem access) — only `run()` below touches disk.
 *
 * Without `--check` it is a report: it writes `docs/structure-audit/index-lane-census.json` and
 * always exits 0, like `collectDbRunCensus` in `check-nimbus-invariants.ts`. With `--check` it is
 * a READ-ONLY gate: it computes the same census but writes nothing (so a preflight or CI run never
 * dirties the committed artifact), then runs `lane-census/gate.ts` `evaluateLaneGate` over
 * `LANE_EXEMPTIONS` and exits 1 on any violation.
 *
 * How a read is matched against the writers is set out in `lane-census/writer-coverage.ts`.
 */

import type { FileEntry } from "./check-nimbus-invariants.ts";
import { collectLaneCensus } from "./lane-census/census.ts";
import { contractEmissions } from "./lane-census/contract-emissions.ts";
import { LANE_EXEMPTIONS } from "./lane-census/exemptions.ts";
import { evaluateLaneGate } from "./lane-census/gate.ts";
import { auditOutputPath, iterateSourceFiles } from "./lib.ts";

export {
  ANY_SCOPE,
  type CensusOptions,
  collectLaneCensus,
  type LaneCensus,
  type MatchState,
  type ParameterizedRead,
  type UnmatchedReadTriple,
} from "./lane-census/census.ts";
export { isProductionFile } from "./lane-census/census-files.ts";

// -------------------------------------------------------------------------------------------
// CLI entry point — the only part of this file that touches the filesystem.
// -------------------------------------------------------------------------------------------

/**
 * `imap`/`protonmail` write item rows through a generic cross-file mapper whose call sites are
 * plain function calls rather than an inline `{ service: ..., type: ..., metadata: ... }` object
 * literal, so their real writes produce ZERO `WriterEmission` rows in this corpus. If this
 * artifact reports `imap:email` or `protonmail:email` (or any other imap/protonmail lane) as
 * unmatched, that is this corpus blind spot surfacing, not a confirmed dead lane — read it that
 * way, don't silently trust the diff. `__UNRESOLVED__` writer rows carry no such risk: they can
 * never accidentally *match* a read (no real read predicate has the literal value
 * `"__UNRESOLVED__"`), so an unresolved writer can only ever cost a missed dead-lane detection,
 * never a false "covered".
 */
const KNOWN_BLIND_SPOTS: readonly string[] = [
  "imap and protonmail write item rows through a generic cross-file mapper called with plain " +
    "function-call arguments rather than an inline `{ service, type, metadata }` object literal, " +
    "so their real writes produce zero WriterEmission rows here. An `imap:*`/`protonmail:*` entry " +
    "in unmatchedItemReads is this blind spot, not a confirmed dead lane.",
  "Reads are collected only as SQL `json_extract` paths and bracket-indexed JS reads spelled " +
    '`meta["k"]` / `metadata["k"]`. Accessor-helper reads (`stringField(meta, "k")`, ' +
    "`finiteNumberField`, `nonEmptyStringField`, `stringArrayField`, …), dotted reads (`meta.k`) " +
    'and reads on another receiver name (e.g. `stringField(row.metadata, "merge_commit_sha")`) ' +
    "are not in `reads` at all, so a dead key read that way is invisible to this census.",
  "Item types named in code count as reads only in a list called `...TYPES` or given as `types: [...]`, " +
    "outside the writers, and only when at least half of its words are types some writer stores.",
  "Annotation spans are computed over comment- and string-stripped code, but regex literals are " +
    "not stripped: a regex literal containing `//` or an unbalanced `(` inside an annotated " +
    "statement can end or extend that annotation's span at the wrong place.",
];

/**
 * Reconciles a raw `packages/gateway/src/**\/*.ts` (minus `*.test.ts`) SQL-literal count of 483
 * against this artifact's file set, which is `iterateSourceFiles()` scoped to `packages/gateway/src/`
 * and additionally excludes `*-sql.ts` files (`lib.ts`'s `iterateGlob`, a repo-wide convention every
 * other structure-audit script already relies on, not something this file introduced). The
 * difference — 4 literals in exactly 4 `*-sql.ts` files (`index/entity-metadata-v54-sql.ts`,
 * `index/fleet-subjects-v63-sql.ts`, `index/glossary-manual-v46-sql.ts`,
 * `index/unified-item-v3-sql.ts`) — is fully explained and has ZERO effect on this artifact's
 * `reads`/`writes`/`unmatchedItemReads`: three are pure schema DDL (`CREATE TABLE`/`VIEW`/`TRIGGER`)
 * whose only SQL-shaped literal is an internal FTS-sync `SELECT` inside a trigger body, never a
 * production read predicate; the fourth, `entity-metadata-v54-sql.ts`, is a one-time migration
 * `UPDATE graph_entity SET ... WHERE type IN (...)` — a real `type IN (...)` predicate, but scoped
 * to `graph_entity`, which this artifact already excludes from `unmatchedItemReads` by table (see
 * the module doc comment), and it is historical migration SQL, not a live read site, which is
 * precisely what `-sql.ts` exclusion exists to filter out repo-wide.
 */
const SQL_LITERAL_SCOPE_NOTE =
  "A raw scan of packages/gateway/src/**/*.ts (minus *.test.ts) with extractSqlLiterals finds " +
  "483 SQL-shaped literals. This artifact's file set additionally excludes *-sql.ts files (an " +
  "existing, repo-wide iterateSourceFiles() convention, not specific to this gate), which drops " +
  "exactly 4 literals in 4 files: index/entity-metadata-v54-sql.ts, index/fleet-subjects-v63-sql.ts, " +
  "index/glossary-manual-v46-sql.ts, index/unified-item-v3-sql.ts. Three are schema DDL (their only " +
  "SQL-shaped text is an internal FTS-sync SELECT inside a CREATE TRIGGER body); the fourth is a " +
  "one-time graph_entity migration UPDATE, already out of scope by table. None is a live read " +
  "predicate reachable at runtime, so this fully explains the 483-vs-479 gap with zero effect on " +
  "reads/writes/unmatchedItemReads below.";

async function run(): Promise<void> {
  const files: FileEntry[] = [];
  for await (const f of iterateSourceFiles()) {
    if (!f.relPath.startsWith("packages/gateway/src/")) continue;
    files.push({ relPath: f.relPath, contents: f.contents });
  }

  const census = collectLaneCensus(files, { contractEmissions: contractEmissions() });

  const totalUnmatched = census.unmatchedItemReads.filter(
    (r) => r.matchState === "unmatched",
  ).length;
  const totalPartial = census.unmatchedItemReads.filter((r) => r.matchState === "partial").length;

  const outPath = auditOutputPath("index-lane-census.json");
  // No `generatedAt` (or any other run-varying field): every sibling artifact in
  // docs/structure-audit/ is content-stable across repeated runs on an unchanged tree, and git
  // already records who/when a real change landed. A timestamp here would make `audit:lane-census`
  // dirty the working tree on every invocation — the exact kind of artifact noise that trains a
  // reviewer to skim diffs, which is precisely when a real census change goes unnoticed.
  const artifact = {
    knownBlindSpots: KNOWN_BLIND_SPOTS,
    sqlLiteralScopeNote: SQL_LITERAL_SCOPE_NOTE,
    counts: {
      reads: census.reads.length,
      writes: census.writes.length,
      unmatchedItemReads: census.unmatchedItemReads.length,
      // Breakdown of the row above by matchState — total absence vs. some-but-not-all-writers.
      totalAbsence: totalUnmatched,
      partialCoverage: totalPartial,
      ambiguousReadCount: census.ambiguousReadCount,
      parameterizedReads: census.parameterizedReads.length,
      nonItemReads: census.nonItemReads.length,
      unscopedReads: census.unscopedReads.length,
      annotationErrors: census.annotationErrors.length,
    },
    reads: census.reads,
    writes: census.writes,
    unmatchedItemReads: census.unmatchedItemReads,
    ambiguousReadCount: census.ambiguousReadCount,
    parameterizedReads: census.parameterizedReads,
    nonItemReads: census.nonItemReads,
    unscopedReads: census.unscopedReads,
    annotationErrors: census.annotationErrors,
  };
  // `--check` is read-only: a preflight or CI gate run must never dirty the committed artifact.
  const check = process.argv.includes("--check");
  if (!check) await Bun.write(outPath, `${JSON.stringify(artifact, null, 2)}\n`);

  console.log(
    `index-lane census: ${census.reads.length} reads, ${census.writes.length} writes, ` +
      `${census.unmatchedItemReads.length} unmatched item reads ` +
      `(${totalUnmatched} total absence, ${totalPartial} partial coverage), ` +
      `${census.ambiguousReadCount} ambiguous (__ANY__-scoped), ` +
      `${census.parameterizedReads.length} parameterized, ` +
      `${census.nonItemReads.length} non-item JS reads (not gated), ` +
      `${census.unscopedReads.length} unscoped, ${census.annotationErrors.length} annotation errors` +
      (check ? " (--check: artifact not written)" : ` → ${outPath}`),
  );
  if (!check) return;
  const violations = evaluateLaneGate(census, LANE_EXEMPTIONS);
  for (const v of violations) console.log(`${v.file}:${v.line} [${v.kind}] ${v.message}`);
  if (violations.length > 0) {
    console.log(`index-lane census gate: ${violations.length} violation(s)`);
    process.exit(1);
  }
  console.log(`index-lane census gate: ok (${LANE_EXEMPTIONS.length} exemptions)`);
}

if (import.meta.main) await run();
