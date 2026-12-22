/** Stage one of the pass: find new candidate terms in what changed, then catch up on history. */

import type { Database } from "bun:sqlite";
import {
  CATCHUP_SCAN_SQL,
  type CatchupCursor,
  type CatchupSummary,
  catchupTypes,
  reconcileCatchupRows,
  runCatchup,
  SCAN_COLUMNS,
} from "../../sources/source-catchup.ts";
import { sourceTypesFor } from "../../sources/source-kinds.ts";
import { type SourceMapping, sourceFilterSql } from "../../sources/source-mapping.ts";
import { reconcilePass } from "../glossary-reconcile.ts";
import {
  computeTermStats,
  getTerm,
  readPassState,
  upsertCandidate,
  writePassState,
} from "../glossary-store.ts";
import type { GlossarySets } from "../glossary-types.ts";
import { glossarySets, sweepProjections, syncTermProjection } from "../glossary-visibility.ts";
import { mineTerms } from "../term-mining.ts";
import { scoreTerm } from "../term-scoring.ts";
import type { GlossaryPassOptions } from "./pass-types.ts";

const SCAN_BATCH_LIMIT = 5000;

/**
 * Catch-up batches per pass. The glossary's delta scan is a single batch (it has no drain loop),
 * so catch-up gets its own small budget rather than sharing one; a type still behind the main
 * cursor when it runs out resumes from its own cursor next pass.
 */
export const GLOSSARY_CATCHUP_BATCHES = 4;

const BUILTIN_GLOSSARY_TYPES: ReadonlySet<string> = new Set(sourceTypesFor("glossary"));

type ScanRow = {
  id: string;
  service: string;
  type: string;
  title: string;
  body: string | null;
  body_complete: number;
  modified_at: number;
};

/**
 * The delta scan, resumed from a COMPOSITE `(modified_at, id)` cursor.
 *
 * A plain `modified_at > watermark` cursor loses rows whenever a tie group is
 * larger than what `LIMIT` returns: `ORDER BY modified_at` picks an arbitrary
 * subset of the rows sharing the boundary timestamp, the watermark advances to
 * that timestamp, and the rest are no longer `>` it — permanently invisible to
 * the glossary. Bulk imports stamping one job-level timestamp across thousands
 * of items make that ordinary rather than exotic. Ordering and comparing by
 * `(modified_at, id)` makes the cursor total, so a truncated batch resumes
 * exactly where it stopped.
 */
function scanDelta(db: Database, cursor: CatchupCursor, mapping: SourceMapping): ScanRow[] {
  const { sql: sourceFilter, params: sourceKeys } = sourceFilterSql(
    mapping.typesFor("glossary"),
    "i",
  );
  return db
    .query(
      `SELECT ${SCAN_COLUMNS}
       FROM item i
       WHERE ${sourceFilter}
         AND (i.modified_at > ? OR (i.modified_at = ? AND i.id > ?))
       ORDER BY i.modified_at ASC, i.id ASC
       LIMIT ?`,
    )
    .all(
      ...sourceKeys,
      cursor.watermarkMs,
      cursor.watermarkMs,
      cursor.watermarkId,
      SCAN_BATCH_LIMIT,
    ) as ScanRow[];
}

/** One catch-up batch of ONE type, up to and including the run-start main cursor. */
function scanCatchup(
  db: Database,
  serviceType: string,
  after: CatchupCursor,
  upTo: CatchupCursor,
  limit: number,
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
      limit,
    ) as ScanRow[];
}

/**
 * A read-only candidate COUNT over the FULL glossary-source domain since
 * `sinceMs` — not the incremental delta `scanDelta` drains for mining. This
 * backs the brief's honesty count: "N source(s) considered, M truncated" (see
 * `agents/glossary.ts`), where "truncated" means `body_complete = 0` — either
 * a connector that has not declared a full body yet, or one that did but the
 * source exceeded its type's cap.
 *
 * Projects a SQL aggregate rather than materialising rows: the caller only
 * ever needs the two counts, and a row-returning query would pull every
 * matching item's full `body` (up to 16 KiB each, unbounded) across the
 * `AgentCoordinator` JSON-stringify boundary just to discard it —
 * particularly costly here since `agents/glossary.ts` calls this
 * unconditionally on every invocation, list mode and single-term lookup
 * alike. Uses the SAME `sourceFilterSql(mapping.typesFor("glossary"), "i")` predicate as
 * `scanDelta` so the counted population always matches the mined population — that
 * equivalence is what makes the reported number honest, so do not inline or
 * re-derive it. The mapping is required, so a caller cannot silently count an excluded type.
 */
export function loadGlossaryCandidates(
  db: Database,
  opts: { sinceMs: number; mapping: SourceMapping },
): { total: number; truncatedSources: number } {
  const { sql: sourceFilter, params: sourceKeys } = sourceFilterSql(
    opts.mapping.typesFor("glossary"),
    "i",
  );
  const row = db
    .query(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(CASE WHEN i.body_complete = 0 THEN 1 ELSE 0 END), 0) AS truncated
         FROM item i
        WHERE ${sourceFilter} AND i.modified_at >= ?`,
    )
    .get(...sourceKeys, opts.sinceMs) as { total: number; truncated: number } | null;
  return { total: row?.total ?? 0, truncatedSources: row?.truncated ?? 0 };
}

/**
 * Mines rows into candidates: each distinct term the rows mention is measured over the KNOWN
 * source set, kept if it clears the `minDocFreq` floor, scored and upserted. No transaction and no
 * cursor — the delta path and the catch-up path each own their cursor write. Returns how many
 * candidates were upserted.
 *
 * A key that is already `consolidated` gained occurrences here, so its search copy is re-synced at
 * once: a hidden term whose new item is in an effective type reappears, and a term that just gained
 * a local-only contributor is re-routed (spec § 7.1), instead of waiting for the reconcile cooldown.
 */
function mineCandidates(
  db: Database,
  rows: readonly ScanRow[],
  sets: GlossarySets,
  opts: GlossaryPassOptions,
): number {
  const known = sets.known;
  const seen = new Map<
    string,
    { surface: string; form: ReturnType<typeof mineTerms>[number]["form"] }
  >();
  for (const row of rows) {
    const text = `${row.title}\n${row.body ?? ""}`;
    for (const c of mineTerms(text)) {
      if (!seen.has(c.key)) seen.set(c.key, { surface: c.surface, form: c.form });
    }
  }

  let discovered = 0;
  for (const [key, c] of seen) {
    const stats = computeTermStats(db, key, known);
    if (stats.docFreq < opts.minDocFreq) continue;
    upsertCandidate(db, {
      key,
      surface: c.surface,
      form: c.form,
      stats,
      score: scoreTerm({
        docFreq: stats.docFreq,
        serviceSpread: stats.serviceSpread,
        form: c.form,
      }),
      nowMs: opts.nowMs,
    });
    if (getTerm(db, key)?.status === "consolidated") {
      // `stats` is over `sets.known`, exactly what the sync would recompute.
      syncTermProjection(db, key, sets, opts.nowMs, stats);
    }
    discovered += 1;
  }
  return discovered;
}

/**
 * Reconciles the per-type catch-up rows against this run's mapping, then resolves the sets the
 * whole run uses. It runs BEFORE anything projects, so a type mapped for the first time this run is
 * already known: its occurrences count toward the candidates it yields, and toward the § 7.1
 * routing of every term written this run (an authored one in the pre-pass included). Catch-up
 * NEVER writes `glossary_pass_state`; the main cursor only bounds the rows it opens.
 */
export function prepareSets(db: Database, opts: GlossaryPassOptions): GlossarySets {
  reconcileCatchupRows(
    db,
    "glossary",
    opts.mapping.typesFor("glossary"),
    BUILTIN_GLOSSARY_TYPES,
    readPassState(db),
  );
  return glossarySets(db, opts.mapping);
}

/**
 * Catch-up, before the delta scan: drain every effective type still behind the run-start main
 * cursor, within `GLOSSARY_CATCHUP_BATCHES` (the per-type rows were reconciled by `prepareSets`).
 * It NEVER writes `glossary_pass_state` — its cursors are older than the main one by construction,
 * so writing one there would rewind the main watermark and re-scan the index.
 */
function catchupPhase(
  db: Database,
  opts: GlossaryPassOptions,
  mainCursor: CatchupCursor,
  sets: GlossarySets,
): CatchupSummary {
  const effective = opts.mapping.typesFor("glossary");
  const mappingAt = opts.mappingAt ?? (() => opts.mapping);
  return runCatchup(db, catchupTypes(db, "glossary", effective), {
    pass: "glossary",
    batchLimit: SCAN_BATCH_LIMIT,
    maxBatches: GLOSSARY_CATCHUP_BATCHES,
    isEffective: (serviceType) => mappingAt().typesFor("glossary").includes(serviceType),
    scan: (serviceType, after, limit) => scanCatchup(db, serviceType, after, mainCursor, limit),
    mine: (rows) => mineCandidates(db, rows, sets, opts),
  });
}

/**
 * Phase A — discover. Pure SQL, committed before any LLM call.
 *
 * The watermark advances HERE, not after consolidation: candidates are durable
 * `pending` rows the moment this returns, so an interrupted phase B costs at
 * most one in-flight call rather than a full re-scan.
 */
export function discoverPhase(
  db: Database,
  opts: GlossaryPassOptions,
  sets: GlossarySets,
): { scanned: number; discovered: number; demoted: number } {
  const state = readPassState(db);
  const catchup = catchupPhase(db, opts, state, sets);
  const rows = scanDelta(db, state, opts.mapping);
  const discovered = catchup.discovered + mineCandidates(db, rows, sets, opts);
  const scanned = catchup.scanned + rows.length;

  const reconciled = reconcilePass(db, {
    limit: opts.statsRecheckPerPass,
    minDocFreq: opts.minDocFreq,
    nowMs: opts.nowMs,
    cooldownMs: opts.statsRecheckCooldownMs,
    sets,
  });
  // After reconcile: hide, re-show and re-route search copies for a mapping that changed since the
  // last sweep (a no-op when it did not). No model call — a derived item only.
  sweepProjections(db, sets, opts.nowMs);

  // The cursor advances to the LAST row of the batch, which under
  // `ORDER BY modified_at, id` is the largest `(modified_at, id)` pair scanned.
  // An empty batch leaves the cursor where it was. The watermark comes from the
  // delta scan ALONE; catch-up's counts are this pass's work too, so they are added.
  const last = rows.at(-1);
  writePassState(db, {
    watermarkMs: last?.modified_at ?? state.watermarkMs,
    watermarkId: last?.id ?? state.watermarkId,
    lastPassAt: opts.nowMs,
    lastPassNew: discovered,
    scannedItems: scanned,
  });

  return { scanned, discovered, demoted: reconciled.demoted.length };
}
