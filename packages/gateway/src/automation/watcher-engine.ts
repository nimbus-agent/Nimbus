import type { Database } from "bun:sqlite";

import { dbTransaction } from "../db/write.ts";
import { highestArrival } from "../index/item-arrival.ts";
import { readIndexedUserVersion } from "../index/migrations/schema-refusal.ts";
import type { WatcherFiredPayload } from "../ipc/gateway-events.ts";
import {
  type GraphPredicate,
  itemMatchesGraphPredicate,
  parseGraphPredicate,
} from "./graph-predicate.ts";
import { type WatcherConditionKind, watcherConditionKind } from "./watcher-condition-kinds.ts";
import {
  insertWatcherEvent,
  listEnabledWatchers,
  recordWatcherFiredItems,
  updateWatcherLastChecked,
  updateWatcherLastFired,
  updateWatcherPlace,
  type WatcherRow,
} from "./watcher-store.ts";

/**
 * The most candidate rows the item query selects for one watcher. The SQL `LIMIT` and the `capped`
 * flag of a `WatcherNotice` both read this one constant (a compile-time number, never user input).
 */
export const WATCHER_CANDIDATE_LIMIT = 5;

/**
 * How old an event may be, by its own time, when it arrives. Longer than a computer is usually off;
 * short enough that a connector signed in to later does not announce its whole history.
 */
export const WATCHER_MAX_EVENT_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * What the engine tells a notice consumer about a fire, and nothing else: counts and ids, never an
 * item title, service, summary or condition body. `name` is the watcher's own name, display text
 * only (whoever creates a watcher chooses it, so it must never be used to decide anything).
 * `capped` means ONLY that the SQL candidate query hit `WATCHER_CANDIDATE_LIMIT`, so `matchCount`
 * is then a lower bound.
 */
export type WatcherNotice = {
  readonly watcherId: string;
  readonly name: string;
  readonly conditionType: string;
  readonly matchCount: number;
  readonly capped: boolean;
  readonly firedAt: number;
};

export type WatcherEvalOptions = {
  graphConditionsEnabled?: boolean;
  /**
   * Structured observation of a fire, for the operational event stream (`watcher.fired`).
   *
   * Deliberately NOT the `notify(title, body)` parameter beside it: that one is human prose for an
   * OS toast. Its `summary` carries an indexed item title, so it must never reach a channel; the
   * outbound lane is `onNotice` below. A throw here is contained and never skips a stamp.
   */
  onFired?: (payload: WatcherFiredPayload) => void;
  /**
   * The outbound ChatOps lane (I23): called once per fired watcher, after its fire is recorded,
   * inside its own `try/catch`, with a `WatcherNotice` that holds no item text. A throw cannot skip
   * the stamp or the loop's later watchers.
   */
  onNotice?: (notice: WatcherNotice) => void;
};

/**
 * Narrows the item query to items whose timeline graph entity names a given affected service.
 *
 * Lives here, not in `watcher-condition-kinds.ts`, precisely because it takes bound parameters:
 * that table's `extraSql` is a constant fragment with none, and a test pins the absence of `?` in
 * it, since the engine's positional binds sit around it. This fragment is still a compile-time
 * constant — the two values are BOUND (I9), never interpolated.
 *
 * `graph_entity.external_id` holds the ITEM PRIMARY KEY (`item.id`) for every entity
 * `graph-populator.ts` writes from an indexed item (`upsertGraphEntity({ externalId: row.id })`),
 * which is why this joins on `item.id` and not `item.external_id`.
 *
 * `json_valid(ge.metadata)` is LOAD-BEARING for the same reason it is on the condition table's own
 * fragments: SQLite's `json_extract` RAISES "malformed JSON" on non-JSON TEXT, and the exception
 * would propagate out of `evaluateOneWatcher` and kill evaluation for EVERY watcher in the loop,
 * not just this one. `graph_entity.metadata` is nullable and written by more than one populator
 * path, so this is a live risk, not a hypothetical.
 */
const AFFECTED_SERVICE_EXISTS_SQL = `AND EXISTS (
           SELECT 1 FROM graph_entity ge
            WHERE ge.type = ?
              AND ge.external_id = item.id
              AND json_valid(ge.metadata)
              AND json_extract(ge.metadata, '$.affectedService') = ?
         )`;

function asRecord(json: string): Record<string, unknown> | undefined {
  try {
    const v = JSON.parse(json) as unknown;
    if (v === null || typeof v !== "object" || Array.isArray(v)) {
      return undefined;
    }
    return v as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** The human-prose `notify(title, body)` lane — distinct from the structured `opts.onFired`. */
type WatcherNotify = (title: string, body: string) => void | Promise<void>;

export function evaluateWatchersAfterSync(
  db: Database,
  syncedServiceId: string,
  nowMs: number,
  notify: WatcherNotify,
  opts: WatcherEvalOptions = {},
): void {
  evaluateEnabledWatchers(db, syncedServiceId, nowMs, notify, opts);
}

export function evaluateWatchersStartupCatchUp(
  db: Database,
  nowMs: number,
  notify: WatcherNotify,
  opts: WatcherEvalOptions = {},
): void {
  evaluateEnabledWatchers(db, undefined, nowMs, notify, opts);
}

/**
 * The loop both entry points run: evaluate every enabled watcher, stamp it checked, and record,
 * announce and stamp each one that fired.
 *
 * `syncedServiceId` is the connector whose sync triggered the pass, or `undefined` for the startup
 * catch-up, which has none. With `undefined`, no watcher is skipped for naming a service other than
 * the one that synced (`resolveWatcherScope`); its `filter.service` still narrows the item query.
 */
function evaluateEnabledWatchers(
  db: Database,
  syncedServiceId: string | undefined,
  nowMs: number,
  notify: WatcherNotify,
  opts: WatcherEvalOptions,
): void {
  if (readIndexedUserVersion(db) < 8) {
    return;
  }

  const graphEnabled = opts.graphConditionsEnabled ?? true;

  for (const w of listEnabledWatchers(db)) {
    const fired = checkOneWatcher(db, w, syncedServiceId, nowMs, graphEnabled);
    if (fired !== null) {
      void notify("Nimbus watcher", `${w.name}: ${fired.summary}`);
      runContained(() =>
        opts.onFired?.({
          watcherId: w.id,
          name: w.name,
          summary: fired.summary,
          firedAt: nowMs,
        }),
      );
      runContained(() =>
        opts.onNotice?.({
          watcherId: w.id,
          name: w.name,
          conditionType: w.condition_type,
          matchCount: fired.matchCount,
          capped: fired.capped,
          firedAt: nowMs,
        }),
      );
    }
  }
}

/**
 * One watcher, in one transaction: what arrived since it last looked, its new place, and for a match
 * the event, the stamp and what it fired for. Nothing is announced in here: an observer must not hold
 * the write lock, and cannot leave a fired watcher unrecorded.
 */
function checkOneWatcher(
  db: Database,
  w: WatcherRow,
  syncedServiceId: string | undefined,
  nowMs: number,
  graphEnabled: boolean,
): WatcherFire | null {
  return dbTransaction(db, (): WatcherFire | null => {
    // Before the candidates are read; the transaction holds the write lock, so none slips between.
    const newest = highestArrival(db);
    const outcome = evaluateOneWatcher(db, w, syncedServiceId, nowMs, graphEnabled);
    updateWatcherLastChecked(db, w.id, nowMs);
    // A watcher that did not look keeps its place: what it was not shown must still be new to it.
    if (outcome === "skipped") return null;
    updateWatcherPlace(db, w.id, newest);
    if (outcome === "no_match") return null;
    insertWatcherEvent(db, w.id, nowMs, outcome.snapshot, JSON.stringify({ ok: true }));
    recordWatcherFiredItems(db, w.id, outcome.items, nowMs - WATCHER_MAX_EVENT_AGE_MS);
    updateWatcherLastFired(db, w.id, nowMs);
    return outcome;
  });
}

/** Runs an observer callback; a throw is dropped so it cannot reach the evaluation loop. */
function runContained(fn: () => void): void {
  try {
    fn();
  } catch {
    // An observer failing must not skip a later watcher.
  }
}

/**
 * Parse a watcher's `filter` and decide whether this evaluation is in scope at
 * all. `null` means "this watcher does not apply" — a malformed condition, a
 * `filter.service` that does not match the connector that just synced, or an
 * `affectedService` this condition kind structurally cannot evaluate.
 *
 * Split out of `evaluateOneWatcher` for cognitive complexity (Sonar S3776,
 * scored 19): the guard chain was most of the score, and it is a coherent
 * question on its own — "does this watcher care about what just happened?"
 *
 * Every arm fails CLOSED, which is the whole point. In particular an
 * `affectedService` on a kind with no timeline entity returns `null` rather than
 * being ignored: ignoring it would silently WIDEN the watcher to every item of
 * its type, the exact opposite of the narrowing the operator asked for.
 *
 * `filter.affectedService` scopes on the service the EVENT IS ABOUT, which
 * `filter.service` structurally cannot — `item.service` is the syncable
 * connector id, so every PagerDuty incident carries `pagerduty` there.
 */
function resolveWatcherScope(
  w: WatcherRow,
  kind: WatcherConditionKind,
  syncedServiceId: string | undefined,
): {
  service: string | undefined;
  affectedService: string | undefined;
  affectedServiceEntityType: string | null;
} | null {
  const cond = asRecord(w.condition_json);
  if (cond === undefined) {
    return null;
  }
  const filter = cond["filter"];
  if (filter === null || typeof filter !== "object" || Array.isArray(filter)) {
    return null;
  }
  const f = filter as Record<string, unknown>;
  const service = typeof f["service"] === "string" ? f["service"] : undefined;
  if (syncedServiceId !== undefined && service !== undefined && service !== syncedServiceId) {
    return null;
  }
  const affectedService =
    typeof f["affectedService"] === "string" ? f["affectedService"] : undefined;
  const affectedServiceEntityType = kind.affectedServiceEntityType;
  if (affectedService !== undefined && affectedServiceEntityType === null) {
    return null;
  }
  return { service, affectedService, affectedServiceEntityType };
}

type WatcherFire = {
  readonly summary: string;
  readonly snapshot: string;
  readonly matchCount: number;
  readonly capped: boolean;
  readonly items: readonly { readonly id: string; readonly modified_at: number }[];
};

/** `skipped`: this sync was not the watcher's to look at. */
function evaluateOneWatcher(
  db: Database,
  w: WatcherRow,
  syncedServiceId: string | undefined,
  nowMs: number,
  graphEnabled: boolean,
): WatcherFire | "skipped" | "no_match" {
  const kind = watcherConditionKind(w.condition_type);
  if (kind === undefined) {
    return "skipped";
  }
  const scope = resolveWatcherScope(w, kind, syncedServiceId);
  if (scope === null) {
    return "skipped";
  }
  const { service, affectedService, affectedServiceEntityType } = scope;

  // CROSS JOIN fixes the order: from what arrived to the items, never over all items of the type.
  const rows = db
    .query(
      `SELECT item.id, title, item.service, item.type, external_id, modified_at
         FROM item_arrival arrived CROSS JOIN item ON item.id = arrived.item_id
       WHERE arrived.type = ?
         AND arrived.seq > ?
         AND modified_at > ?
         AND modified_at >= ?
         AND NOT EXISTS (SELECT 1 FROM watcher_fired_item fired
                          WHERE fired.watcher_id = ? AND fired.item_id = item.id
                            AND fired.modified_at = item.modified_at)
         AND (? IS NULL OR item.service = ?)
         ${kind.extraSql}
         ${affectedService === undefined ? "" : AFFECTED_SERVICE_EXISTS_SQL}
       ORDER BY arrived.seq DESC
       LIMIT ${String(WATCHER_CANDIDATE_LIMIT)}`,
    )
    .all(
      kind.itemType,
      w.arrival_seq,
      w.created_at,
      nowMs - WATCHER_MAX_EVENT_AGE_MS,
      w.id,
      service ?? null,
      service ?? null,
      // Appended, never interleaved: the positional parameters above keep their positions,
      // and this pair is bound only when the fragment that consumes it is present.
      ...(affectedService === undefined
        ? []
        : [affectedServiceEntityType as string, affectedService]),
    ) as Array<{
    id: string;
    title: string;
    service: string;
    type: string;
    external_id: string;
    modified_at: number;
  }>;

  if (rows.length === 0) {
    return "no_match";
  }

  let predicate: GraphPredicate | null = null;
  if (graphEnabled && w.graph_predicate_json !== null && w.graph_predicate_json !== "") {
    const parsed = parseGraphPredicate(w.graph_predicate_json);
    if (!parsed.ok) {
      process.stderr.write(
        `[watcher-engine] watcher ${w.id} (${w.name}): graph_predicate_json parse failed — ${parsed.error}\n`,
      );
      return "no_match";
    }
    predicate = parsed.predicate;
  }

  const pred = predicate;
  const filtered =
    pred === null
      ? rows
      : rows.filter((r) =>
          itemMatchesGraphPredicate({
            db,
            itemEntityType: r.type,
            itemExternalId: r.external_id,
            predicate: pred,
          }),
        );

  const first = filtered[0];
  if (first === undefined) {
    return "no_match";
  }
  const summary = `${first.service}: ${first.title}`;
  const snapshot = JSON.stringify({ matches: filtered, condition: w.condition_json });
  return {
    summary,
    snapshot,
    matchCount: filtered.length,
    capped: rows.length >= WATCHER_CANDIDATE_LIMIT,
    items: filtered,
  };
}
