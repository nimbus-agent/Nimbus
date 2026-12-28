/**
 * The deps-watch pass (Phase 12 slice 8, rulings W1–W6): after a GitHub sync, every open dependency-bot PR that is new,
 * or whose bumps changed, is scored from the index alone with `nimbus deps update`'s assembler, and one marker per PR
 * records the score and whether it alerted. The morning briefing reads the markers; nothing is scored at delivery.
 *
 * Index only (W3, W4, AC6): no upstream reader is passed (the upstream factor is unknown), the time budget is infinite
 * (nothing live to wait for), and this module has no executor, no network primitive and no import of `chatops/`,
 * `connectors/`, `egress/`, `federation/` or `share/` (D53). It never merges, comments or labels anything.
 *
 * Stated bounds: a marked PR whose `to_key` is unchanged is never scored again, so an incident recorded after the
 * evaluation does not re-alert; `alerted` is decided at evaluation, so a later threshold change does not re-decide it;
 * a first run aborted at shutdown is not resumed as a first run: its markers make the table non-empty, so the PRs it
 * left are evaluated by later passes, at most {@link DEPS_WATCH_PASS_CAP} per pass, with `first_run = 0`.
 */
import type { Database } from "bun:sqlite";

import { assembleDepsUpdateWith } from "./deps-assemble.ts";
import { type DepsReaders, sqlDepsReaders } from "./deps-queries.ts";
import { memoDepsReaders } from "./deps-readers-memo.ts";
import { DEPS_PR_CAP, type DepsBump, type DepsPrAssessment, type DepsPrRow } from "./deps-types.ts";
import {
  DEPS_WATCH_SUMMARY_PACKAGES,
  type DepsWatchMarkerWrite,
  type DepsWatchSummary,
  depsWatchMarkersEmpty,
  upsertDepsWatchMarkers,
} from "./deps-watch-store.ts";

/** PRs evaluated per pass after the first run (W3); the rest wait for the next GitHub sync. */
export const DEPS_WATCH_PASS_CAP = 100;

export interface DepsWatchPassOptions {
  /** `[deps] watch_threshold` (W5): a known score at or above it alerts. */
  readonly threshold: number;
  /** `[security.project_repos]`, loaded per pass, so fixes and the fix relief count as in slice 7. */
  readonly projectRepos: Readonly<Record<string, string>>;
  /** The index read time: every batch is scored as of this instant. */
  readonly nowMs: number;
  /**
   * Read once per batch, just before its markers are written: that batch's `evaluated_at_ms`. A briefing that runs
   * between two batch writes then sits below the later batch's stamp, so its next run still lists that batch.
   * Defaults to `Date.now`.
   */
  readonly clock?: () => number;
  /** Checked before each batch and again before its markers are written: once aborted, the pass writes nothing more. */
  readonly signal?: AbortSignal;
}

export interface DepsWatchPassCounts {
  /** Markers written. */
  readonly evaluated: number;
  /** Markers written with `alerted = 1`. */
  readonly alerted: number;
  /** Selected PRs left for a later pass: past the per-pass cap, not reached, or after an abort. */
  readonly deferred: number;
  /** Whether this pass was the first run (W6). */
  readonly firstRun: boolean;
}

/** `${package}\t${to}` per bump, in bump order, joined by `\n` (W1). */
export function depsWatchToKey(bumps: readonly DepsBump[]): string {
  return bumps.map((b) => `${b.package}\t${b.to}`).join("\n");
}

// W2: open, non-maintenance bot PRs with a non-empty `dependency_bumps` array (an unparsed PR is never selected, so it
// cannot loop), each with its marker's `to_key` (NULL when it has none).
// lane-census: scope=pr service=github
const CANDIDATES_SQL = `SELECT id, (SELECT to_key FROM deps_watch_marker WHERE item_id = item.id) AS to_key FROM item
  WHERE service = 'github' AND type = 'pr' AND json_valid(metadata)
    AND json_extract(metadata, '$.bot_pr') IS NOT NULL AND json_extract(metadata, '$.state') = 'open'
    AND COALESCE(json_extract(metadata, '$.bot_pr_kind'), '') != 'maintenance'
    AND json_type(metadata, '$.dependency_bumps') = 'array'
    AND json_array_length(metadata, '$.dependency_bumps') > 0`;

/** The W2 candidates: item id → the marker's `to_key`, or null when the PR has no marker. */
export function selectDepsWatchCandidates(db: Database): Map<string, string | null> {
  const rows = db.query(CANDIDATES_SQL).all() as { id: string; to_key: string | null }[];
  return new Map(rows.map((r) => [r.id, r.to_key]));
}

/** A PR the assembler can score: a readable repository and number, and at least one readable bump. */
export type DepsWatchRow = DepsPrRow & { readonly bumps: readonly DepsBump[] };

const scorable = (p: DepsPrRow): p is DepsWatchRow =>
  p.repo !== "" && p.number !== 0 && p.bumps !== null && p.bumps.length > 0;

/** The PRs to evaluate, in the open scan's order (newest first): candidates with no marker or a changed `to_key`. */
function selectRows(
  scan: readonly DepsPrRow[],
  candidates: ReadonlyMap<string, string | null>,
): DepsWatchRow[] {
  return scan.filter(
    (p): p is DepsWatchRow =>
      candidates.has(p.itemId) &&
      scorable(p) &&
      candidates.get(p.itemId) !== depsWatchToKey(p.bumps),
  );
}

/**
 * W1's summary of an alerted PR: the known factors of its highest-scoring bump (ties in bump order), and its packages,
 * that bump's first, then up to 4 other distinct packages in bump order. Null when no bump has a known score.
 */
export function depsWatchSummary(
  pr: DepsPrAssessment,
  bumps: readonly DepsBump[],
): DepsWatchSummary | null {
  let top: DepsPrAssessment["bumps"][number] | undefined;
  let best = -1;
  for (const b of pr.bumps) {
    // Scores are in [0, 1]; `>` keeps the first of equal scores (ties in bump order).
    if (b.risk.score !== null && b.risk.score > best) {
      top = b;
      best = b.risk.score;
    }
  }
  if (top === undefined) return null;
  const packages = [top.bump.package];
  for (const b of bumps) {
    if (packages.length >= DEPS_WATCH_SUMMARY_PACKAGES) break;
    if (!packages.includes(b.package)) packages.push(b.package);
  }
  const factors = top.risk.factors
    .filter((f) => f.value !== null)
    .map((f) => ({ id: f.id, value: f.value, evidence: f.evidence }));
  return { packages, factors };
}

/**
 * One marker per reached PR of an assessed batch (W3, W5): an unreached PR writes none, so it is retried, never stored
 * as unknown; a known score at or above the threshold alerts, an unknown one never does.
 */
export function depsWatchMarkers(
  prs: readonly DepsPrAssessment[],
  rows: ReadonlyMap<string, DepsWatchRow>,
  opts: { readonly threshold: number; readonly evaluatedAtMs: number },
  firstRun: boolean,
): DepsWatchMarkerWrite[] {
  const out: DepsWatchMarkerWrite[] = [];
  for (const pr of prs) {
    const row = rows.get(pr.itemId);
    if (!pr.reached || row === undefined) continue;
    const alerted = pr.score !== null && pr.score >= opts.threshold;
    out.push({
      itemId: pr.itemId,
      toKey: depsWatchToKey(row.bumps),
      evaluatedAtMs: opts.evaluatedAtMs,
      score: pr.score,
      alerted,
      firstRun,
      summary: alerted ? depsWatchSummary(pr, row.bumps) : null,
    });
  }
  return out;
}

/** Score one batch through slice 7's assembler, with readers whose open scan is exactly the batch. */
async function assessBatch(
  readers: DepsReaders,
  batch: readonly DepsPrRow[],
  opts: DepsWatchPassOptions,
): Promise<readonly DepsPrAssessment[]> {
  const result = await assembleDepsUpdateWith(
    { ...readers, openBotPrs: () => ({ rows: batch, truncated: false }) },
    {
      projectRepos: opts.projectRepos,
      nowMs: () => opts.nowMs,
      readAtMs: opts.nowMs,
      deadlineMs: Number.POSITIVE_INFINITY,
    },
  );
  return result.ok ? result.prs : [];
}

/** Read through a call, so the second check after the `await` is not narrowed away by the first. */
const aborted = (signal: AbortSignal | undefined): boolean => signal?.aborted === true;

/**
 * One deps-watch pass (W2–W6). The first run (the marker table empty, PRs to evaluate) evaluates every selected PR
 * (the scan selects from the newest 2000 open bot PRs, on every pass) and marks them `first_run`; every later pass
 * evaluates at most {@link DEPS_WATCH_PASS_CAP}. Never throws for an empty index; a SQLite error propagates to the scheduler.
 */
export async function runDepsWatchPass(
  db: Database,
  opts: DepsWatchPassOptions,
): Promise<DepsWatchPassCounts> {
  const candidates = selectDepsWatchCandidates(db);
  const none: DepsWatchPassCounts = { evaluated: 0, alerted: 0, deferred: 0, firstRun: false };
  if (candidates.size === 0) return none;
  const readers = memoDepsReaders(sqlDepsReaders(db, { projectRepos: opts.projectRepos }));
  const selected = selectRows(readers.openBotPrs().rows, candidates);
  if (selected.length === 0) return none;
  const firstRun = depsWatchMarkersEmpty(db);
  const todo = firstRun ? selected : selected.slice(0, DEPS_WATCH_PASS_CAP);
  const byId = new Map(todo.map((p) => [p.itemId, p]));
  const clock = opts.clock ?? Date.now;
  let evaluated = 0;
  let alerted = 0;
  for (let i = 0; i < todo.length; i += DEPS_PR_CAP) {
    if (aborted(opts.signal)) break;
    const prs = await assessBatch(readers, todo.slice(i, i + DEPS_PR_CAP), opts);
    // An abort while the batch was assessed (shutdown): the database may be closing, so write nothing.
    if (aborted(opts.signal)) break;
    const stamp = { threshold: opts.threshold, evaluatedAtMs: clock() };
    const markers = depsWatchMarkers(prs, byId, stamp, firstRun);
    upsertDepsWatchMarkers(db, markers);
    evaluated += markers.length;
    alerted += markers.filter((m) => m.alerted).length;
  }
  return { evaluated, alerted, deferred: selected.length - evaluated, firstRun };
}
