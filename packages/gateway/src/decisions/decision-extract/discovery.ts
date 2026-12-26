/** Stage one of the pass: find candidate decisions in what changed, then catch up on history. */

import type { Database } from "bun:sqlite";
import { dbTransaction } from "../../db/write.ts";
import {
  CATCHUP_SCAN_SQL,
  type CatchupCursor,
  catchupTypes,
  reconcileCatchupRows,
  runCatchup,
  SCAN_COLUMNS,
} from "../../sources/source-catchup.ts";
import { sourceTypesFor } from "../../sources/source-kinds.ts";
import { type SourceMapping, sourceFilterSql } from "../../sources/source-mapping.ts";
import { decisionRowId, mineableText, mineCues } from "../cue-mining.ts";
import { computePriority } from "../decision-confidence.ts";
import { readPassState, upsertCandidate, writePassState } from "../decision-store.ts";
import type { DecisionPassOptions } from "./pass-types.ts";

export const SCAN_BATCH_LIMIT = 5000;

/**
 * Safety bound on the discovery drain. A pass keeps scanning until a batch
 * comes back short, so on a healthy index this is never reached — it exists
 * only so a pathological case (a `modified_at`/`id` cursor that somehow fails
 * to advance, a table growing faster than it is scanned) terminates instead of
 * spinning. Hitting it is NOT silently treated as completion: the pass reports
 * `discoveryComplete: false` and the CLI says so, because "the rebuild covered
 * a prefix of your index" and "the rebuild finished" are different facts.
 */
export const MAX_DISCOVERY_BATCHES = 1000;

type ScanRow = {
  id: string;
  service: string;
  type: string;
  title: string;
  body: string | null;
  body_complete: number;
  modified_at: number;
};

const BUILTIN_DECISION_TYPES: ReadonlySet<string> = new Set(sourceTypesFor("decisions"));

function scanDelta(
  db: Database,
  cursor: CatchupCursor,
  batchLimit: number,
  mapping: SourceMapping,
): ScanRow[] {
  const { sql, params } = sourceFilterSql(mapping.typesFor("decisions"), "i");
  return db
    .query(
      `SELECT ${SCAN_COLUMNS}
         FROM item i
        WHERE ${sql}
          AND (i.modified_at > ? OR (i.modified_at = ? AND i.id > ?))
        ORDER BY i.modified_at ASC, i.id ASC
        LIMIT ?`,
    )
    .all(
      ...params,
      cursor.watermarkMs,
      cursor.watermarkMs,
      cursor.watermarkId,
      batchLimit,
    ) as ScanRow[];
}

function scanCatchup(
  db: Database,
  serviceType: string,
  after: CatchupCursor,
  upTo: CatchupCursor,
  batchLimit: number,
): ScanRow[] {
  const colon = serviceType.indexOf(":");
  return db
    .query(CATCHUP_SCAN_SQL)
    .all(
      serviceType.slice(0, colon),
      serviceType.slice(colon + 1),
      after.watermarkMs,
      after.watermarkId,
      upTo.watermarkMs,
      upTo.watermarkId,
      batchLimit,
    ) as ScanRow[];
}

/**
 * A read-only candidate COUNT over the FULL decision-source domain within a
 * window — not the incremental delta `scanDelta` drains for mining. This
 * backs the brief's honesty count: "N source(s) considered, M truncated"
 * (see `agents/decisions.ts`), where "truncated" means `body_complete = 0` —
 * either a connector that has not declared a full body yet, or one that did
 * but the source exceeded its type's cap.
 *
 * Projects a SQL aggregate rather than materialising rows: the caller only
 * ever needs the two counts, and a row-returning query would pull every
 * matching item's full `body` (up to 16 KiB each, unbounded — unlike
 * `scanDelta`, there is no `LIMIT` here) across the `AgentCoordinator`
 * JSON-stringify boundary just to discard it. Uses the SAME
 * `sourceFilterSql(mapping.typesFor("decisions"))` predicate as `scanDelta` so
 * the counted population always matches the mined population — that
 * equivalence is what makes the reported number honest, so do not inline or
 * re-derive it. The mapping is required (the read path passes the
 * effective one), so a caller cannot silently count an excluded type.
 */
export function loadDecisionCandidates(
  db: Database,
  opts: { sinceMs: number; mapping: SourceMapping },
): { total: number; truncatedSources: number } {
  const types = opts.mapping.typesFor("decisions");
  const { sql, params } = sourceFilterSql(types, "i");
  const row = db
    .query(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(CASE WHEN i.body_complete = 0 THEN 1 ELSE 0 END), 0) AS truncated
         FROM item i
        WHERE ${sql} AND i.modified_at >= ?`,
    )
    .get(...params, opts.sinceMs) as { total: number; truncated: number } | null;
  return { total: row?.total ?? 0, truncatedSources: row?.truncated ?? 0 };
}

/** Normalises a caller-supplied positive-integer bound; see `passBudget`. */
function boundOr(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const n = Math.trunc(value);
  return n >= 1 ? n : fallback;
}

function scanText(r: ScanRow): string {
  return mineableText(r.title, r.body);
}

/**
 * Mines rows into `pending` candidates. No transaction and no cursor: the delta path and the
 * catch-up path each wrap this together with THEIR OWN cursor write.
 */
function mineRows(db: Database, rows: readonly ScanRow[], opts: DecisionPassOptions): number {
  let found = 0;
  for (const r of rows) {
    const serviceType = `${r.service}:${r.type}`;
    for (const hit of mineCues(scanText(r))) {
      upsertCandidate(db, {
        id: decisionRowId(r.id, hit.normalized),
        sourceItemId: r.id,
        cueTier: hit.tier,
        cueText: hit.cueText,
        priority: computePriority({ tier: hit.tier, serviceType, mapping: opts.mapping }),
        decidedAt: r.modified_at,
        nowMs: opts.nowMs,
      });
      found++;
    }
  }
  return found;
}

/** Mines one delta batch and commits it with the advanced MAIN watermark. */
function commitBatch(
  db: Database,
  rows: readonly ScanRow[],
  last: ScanRow,
  opts: DecisionPassOptions,
  running: { scanned: number; discovered: number; scannedItemsBefore: number },
): number {
  let batchDiscovered = 0;
  dbTransaction(db, () => {
    batchDiscovered = mineRows(db, rows, opts);
    writePassState(db, {
      watermarkMs: last.modified_at,
      watermarkId: last.id,
      lastPassAt: opts.nowMs,
      lastPassNew: running.discovered + batchDiscovered,
      scannedItems: running.scannedItemsBefore + running.scanned + rows.length,
    });
  });
  return batchDiscovered;
}

/**
 * Catch-up, before the delta scan: reconcile the per-type rows, then drain every effective type
 * still behind the run-start main cursor. It shares the run's batch budget and NEVER writes
 * `decision_pass_state` — its cursors are older than the main one by construction, so writing one
 * there would rewind the main watermark and re-scan the index.
 */
function catchupPhase(
  db: Database,
  opts: DecisionPassOptions,
  mainCursor: CatchupCursor,
  batchLimit: number,
  maxBatches: number,
) {
  const effective = opts.mapping.typesFor("decisions");
  reconcileCatchupRows(db, "decisions", effective, BUILTIN_DECISION_TYPES, mainCursor);
  const mappingAt = opts.mappingAt ?? (() => opts.mapping);
  return runCatchup(db, catchupTypes(db, "decisions", effective), {
    pass: "decisions",
    batchLimit,
    maxBatches,
    isEffective: (serviceType) => mappingAt().typesFor("decisions").includes(serviceType),
    scan: (serviceType, after, limit) => scanCatchup(db, serviceType, after, mainCursor, limit),
    mine: (rows) => mineRows(db, rows, opts),
  });
}

/**
 * Phase A — discover. Pure SQL + regex, committed before any model call, and
 * the watermark advances HERE. Candidates are durable `pending` rows the moment
 * this returns, so an interrupted Phase B costs one in-flight call rather than
 * a full re-scan.
 *
 * Discovery DRAINS. A single `scanDelta` call caps at `SCAN_BATCH_LIMIT`, so a
 * one-shot phase meant `--rebuild` — which clears the watermark and runs one
 * pass — covered only the oldest 5000 source items on a larger index and
 * reported success anyway. Each batch commits before the next is fetched, so an
 * interrupted drain resumes from the persisted watermark rather than restarting.
 * The loop ends when a batch comes back short of the limit (the common case, and
 * one query on a small index, exactly as before) or on the `MAX_DISCOVERY_BATCHES`
 * bound, which is reported as `discoveryComplete: false`.
 */
export function discoverPhase(
  db: Database,
  opts: DecisionPassOptions,
): { scanned: number; discovered: number; discoveryComplete: boolean } {
  const initial = readPassState(db);
  const batchLimit = boundOr(opts.scanBatchLimit, SCAN_BATCH_LIMIT);
  const maxBatches = boundOr(opts.maxDiscoveryBatches, MAX_DISCOVERY_BATCHES);

  let cursor = { watermarkMs: initial.watermarkMs, watermarkId: initial.watermarkId };
  const catchup = catchupPhase(db, opts, cursor, batchLimit, maxBatches);
  const running = {
    scanned: catchup.scanned,
    discovered: catchup.discovered,
    scannedItemsBefore: initial.scannedItems,
  };
  let deltaComplete = false;
  let deltaScanned = 0;

  for (let batch = catchup.batches; batch < maxBatches; batch++) {
    const rows = scanDelta(db, cursor, batchLimit, opts.mapping);
    const last = rows.at(-1);
    if (last === undefined) {
      deltaComplete = true;
      break;
    }
    running.discovered += commitBatch(db, rows, last, opts, running);
    running.scanned += rows.length;
    deltaScanned += rows.length;
    cursor = { watermarkMs: last.modified_at, watermarkId: last.id };
    if (rows.length < batchLimit) {
      deltaComplete = true;
      break;
    }
  }

  if (deltaScanned === 0) {
    // The delta was empty, but the PASS still ran. Recording only inside the
    // non-empty branch left `last_pass_at` null forever on an unchanged index,
    // so `agents/decisions.ts` kept telling a user who had just run
    // `nimbus decisions --refresh` to run `nimbus decisions --refresh`.
    // The watermark and `scanned_items` are carried through UNCHANGED — a pass
    // that scanned nothing must not move a cursor it never read past.
    // What catch-up found and read still counts as this pass's work.
    writePassState(db, {
      ...initial,
      lastPassAt: opts.nowMs,
      lastPassNew: running.discovered,
      scannedItems: initial.scannedItems + running.scanned,
    });
  }

  return {
    scanned: running.scanned,
    discovered: running.discovered,
    discoveryComplete: catchup.complete && deltaComplete,
  };
}
