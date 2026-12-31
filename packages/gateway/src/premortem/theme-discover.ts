import type { Database } from "bun:sqlite";

import type { EpicTracker } from "../trackers/epics.ts";
import { EPIC_TRACKERS } from "../trackers/registry.ts";

/**
 * Discover stage: closed epics the pass has not yet mined.
 *
 * Selects an EXPLICIT column list, never `SELECT *`. Bodies run to 16 KiB since
 * V48, and a pass that pulls a whole epic corpus into memory would degrade the
 * interactive gateway — the opposite of why this work was moved off the request
 * path.
 */

export type DiscoveredEpic = {
  itemId: string;
  /** The epic's `external_id`: a Jira key children reference via `parent_key` (`PROJ-1`), or a Linear project UUID. */
  epicKey: string;
  title: string;
  body: string;
  bodyComplete: boolean;
  /** Absent when the source never supplied one — never 0, which would read as 1970. */
  resolvedAtMs?: number;
  modifiedAt: number;
  /** Its `item_arrival.seq`, the place the pass goes on from. */
  arrivalSeq: number;
};

/** The trackers the pass mines: every one with a descriptor. */
const DISCOVER_TRACKERS: readonly EpicTracker[] = EPIC_TRACKERS;

/** Arrival numbers: after `after`, up to and including `upTo`. */
type DiscoverWindow = {
  readonly after: number;
  readonly upTo: number;
  readonly batchSize: number;
};

type DiscoverRow = {
  id: string;
  external_id: string;
  title: string;
  body: string | null;
  body_complete: number;
  metadata: string;
  modified_at: number;
  seq: number;
};

// lane-census: scope=issue,project service=jira,linear,monday,azure_devops
function queryClosedEpics(db: Database, tracker: EpicTracker, opts: DiscoverWindow): DiscoverRow[] {
  return db
    .query(
      `SELECT item.id, external_id, title, body, body_complete, metadata, modified_at, arrived.seq
         FROM item_arrival arrived CROSS JOIN item ON item.id = arrived.item_id
        WHERE arrived.service = ? AND arrived.seq > ? AND arrived.seq <= ?
          AND ${tracker.isEpicSql("item")}
          AND json_valid(metadata)
          AND json_extract(metadata, '$.status_category') IN ('done','canceled')
        ORDER BY arrived.seq ASC
        LIMIT ?`,
    )
    .all(tracker.service, opts.after, opts.upTo, opts.batchSize) as DiscoverRow[];
}

/**
 * Resumes strictly after the item that arrived as number `after`, so an epic that a new connector
 * brings is mined whatever its own time.
 *
 * One statement per tracker (each with its own `LIMIT batchSize` and the same resume predicate),
 * merged by arrival and cut to `batchSize`: each arm's first `batchSize` rows after
 * `after` contain the global first `batchSize`, so the merge is obviously correct.
 */
// lane-census: scope=issue,project service=jira,linear,monday,azure_devops
export function discoverClosedEpics(db: Database, opts: DiscoverWindow): DiscoveredEpic[] {
  const rows = DISCOVER_TRACKERS.flatMap((tracker) => queryClosedEpics(db, tracker, opts))
    .sort((a, b) => a.seq - b.seq)
    .slice(0, opts.batchSize);

  return rows.map((r) => {
    const meta = JSON.parse(r.metadata) as Record<string, unknown>;
    const resolved = meta["resolved_at_ms"];
    return {
      itemId: r.id,
      epicKey: r.external_id,
      title: r.title,
      body: r.body ?? "",
      bodyComplete: r.body_complete === 1,
      // Omit the key entirely when absent — never 0.
      ...(typeof resolved === "number" ? { resolvedAtMs: resolved } : {}),
      modifiedAt: r.modified_at,
      arrivalSeq: r.seq,
    };
  });
}

/**
 * An UPPER BOUND on the closed epics of one tracker the theme pass may not have mined: each
 * arrived at or before the pass's single place (so `--refresh`, which resumes from it,
 * never reaches it) and has no `premortem_theme_evidence` row. An epic that WAS mined and yielded no
 * theme looks identical (the pass writes evidence only for an item an extracted theme cites, and the
 * place advances past every examined batch), so this is never a claim that an epic was
 * skipped. Returns 0 when the pass has never run: nothing was skipped then.
 */
// lane-census: scope=issue,project service=jira,linear,monday,azure_devops
export function mayBeUnminedEpics(db: Database, tracker: EpicTracker): number {
  const state = db
    .query(`SELECT arrival_seq, last_pass_at FROM premortem_pass_state WHERE id = 1`)
    .get() as { arrival_seq: number; last_pass_at: number | null } | null;
  if (state?.last_pass_at == null) {
    return 0;
  }
  const row = db
    .query(
      `SELECT COUNT(*) AS n
         FROM item JOIN item_arrival arrived ON arrived.item_id = item.id
        WHERE ${tracker.isEpicSql("item")}
          AND json_valid(metadata)
          AND json_extract(metadata, '$.status_category') IN ('done','canceled')
          AND arrived.seq <= ?
          AND NOT EXISTS (SELECT 1 FROM premortem_theme_evidence e WHERE e.item_id = item.id)`,
    )
    .get(state.arrival_seq) as { n: number };
  return row.n;
}
