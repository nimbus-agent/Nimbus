/** The rows still to recover, counted per service, and which services a run re-syncs. */

import type { Database } from "bun:sqlite";
import { REBODY_META_TARGETS, type RebodyMetaTarget } from "./eligibility.ts";
import { IndexRebodyRpcError, type RebodyParams } from "./params.ts";

/**
 * The dry-run report AND the "remaining" figure reported after a real run:
 * always the whole-index grouping, never scoped to the request's own
 * `service`/`type` filters — those filters pick which connector(s) get
 * re-synced, not which rows get counted in the summary.
 */
export function computePendingByService(db: Database): Record<string, number> {
  const rows = db
    .query(`SELECT service, COUNT(*) AS pending FROM item WHERE body_complete = 0 GROUP BY service`)
    .all() as Array<{ service: string; pending: number }>;
  const out: Record<string, number> = {};
  for (const row of rows) {
    out[row.service] = row.pending;
  }
  return out;
}

/**
 * Pending incomplete-body counts grouped by `service:type`, used to compute `cannotImprove` at
 * item-type granularity while keeping the public `pending` summary grouped by service.
 */
export function computePendingByType(db: Database): Record<string, number> {
  const rows = db
    .query(
      `SELECT service, type, COUNT(*) AS pending FROM item WHERE body_complete = 0 GROUP BY service, type`,
    )
    .all() as Array<{ service: string; type: string; pending: number }>;
  const out: Record<string, number> = {};
  for (const row of rows) {
    out[`${row.service}:${row.type}`] = row.pending;
  }
  return out;
}

function metaTargetClause(t: RebodyMetaTarget): { sql: string; params: Array<string | number> } {
  return t.type === undefined
    ? {
        sql: `(service = ? AND COALESCE(json_extract(metadata, '$.meta_v'), 0) < ?)`,
        params: [t.service, t.requiredMetaVersion],
      }
    : {
        sql: `(service = ? AND type = ? AND COALESCE(json_extract(metadata, '$.meta_v'), 0) < ?)`,
        params: [t.service, t.type, t.requiredMetaVersion],
      };
}

/**
 * The SECOND recovery reason, counted SEPARATELY rather than folded into
 * `computePendingByService`: rows below a registered `REBODY_META_TARGETS` entry.
 * One query per service with that service's clauses OR-joined, so a row two
 * targets both match is counted ONCE.
 *
 * The two counts are deliberately not summed. `pending` has meant
 * "body_complete = 0" since V48 and still does — silently widening it to also
 * include metadata staleness would make every historical reading of that
 * number wrong, and the caller could no longer tell which kind of depth is
 * missing. A row can be counted in BOTH maps (incomplete body AND stale
 * metadata); they are separate questions, not a partition.
 */
export function computePendingMetaByService(
  db: Database,
  targets: readonly RebodyMetaTarget[] = REBODY_META_TARGETS,
): Record<string, number> {
  const byService = new Map<string, RebodyMetaTarget[]>();
  for (const t of targets) {
    const list = byService.get(t.service) ?? [];
    list.push(t);
    byService.set(t.service, list);
  }
  const out: Record<string, number> = {};
  for (const [service, list] of byService) {
    const clauses = list.map(metaTargetClause);
    const row = db
      .query(`SELECT COUNT(*) AS pending FROM item WHERE ${clauses.map((c) => c.sql).join(" OR ")}`)
      .get(...clauses.flatMap((c) => c.params)) as { pending: number } | undefined;
    const pending = row?.pending ?? 0;
    if (pending > 0) {
      out[service] = pending;
    }
  }
  return out;
}

/**
 * A row is recoverable when its body is incomplete OR it is below a registered metadata target.
 * Bound parameters only — never interpolation (I9); the interpolated text is fixed clause shapes.
 */
export function buildTargetServicesSql(p: RebodyParams): {
  sql: string;
  params: Array<string | number>;
} {
  const clauses = REBODY_META_TARGETS.map(metaTargetClause);
  const params: Array<string | number> = clauses.flatMap((c) => c.params);
  let sql = `SELECT DISTINCT service FROM item WHERE (body_complete = 0 OR ${clauses.map((c) => c.sql).join(" OR ")})`;
  if (p.type !== undefined) {
    sql += ` AND type = ?`;
    params.push(p.type);
  }
  sql += ` ORDER BY service`;
  return { sql, params };
}

/**
 * An explicit `service` is validated against the SAME eligibility query used
 * for auto-detection — never trusted blind. Eligibility has TWO reasons since
 * the ticket-depth change: an incomplete body, OR a metadata version below
 * what `REBODY_META_TARGETS` requires (type-scoped where a target names a type). "Nothing to
 * recover" below therefore means "nothing to recover BY BODY OR BY METADATA
 * VERSION", not bodies alone. Two failure modes this closes, both real
 * API-quota spend for zero benefit if left silent:
 *
 *   - A typo'd or unknown `service` would otherwise reach `clearSchedulerCursor`
 *     + `forceSync` in `runRebody` for a connector that was never going to
 *     recover anything (there is nothing pending for it).
 *   - `type` alongside `service` would otherwise be silently ignored — a
 *     caller sending `{ service: "jira", type: "issue" }` when `jira`'s only
 *     pending rows are some OTHER type got a full `jira` re-walk with no
 *     signal that `type` had no effect.
 *
 * Both are rejected with -32602 rather than silently proceeding or silently
 * returning nothing, matching the round-1 precedent set for `limit`/`dryRun`:
 * a malformed/nonsensical input to a command that spends the user's own API
 * quota is a hard error, not a best-effort guess.
 */
export function resolveTargetServices(p: RebodyParams, db: Database): string[] {
  if (p.service !== undefined) {
    const { sql, params } = buildTargetServicesSql(p);
    const rows = db.query(sql).all(...params) as Array<{ service: string }>;
    if (!rows.some((r) => r.service === p.service)) {
      throw new IndexRebodyRpcError(
        -32602,
        p.type === undefined
          ? `params.service "${p.service}" has no recoverable rows (no incomplete body, and no metadata below the required version); refusing to spend API quota on a service with nothing to recover`
          : `params.service "${p.service}" has no recoverable rows of type "${p.type}" (no incomplete body, and no metadata below the required version); refusing to spend API quota on a service/type combination with nothing to recover`,
      );
    }
    return [p.service];
  }
  const { sql, params } = buildTargetServicesSql(p);
  const rows = db.query(sql).all(...params) as Array<{ service: string }>;
  const all = rows.map((r) => r.service);
  return p.limit === undefined ? all : all.slice(0, p.limit);
}
