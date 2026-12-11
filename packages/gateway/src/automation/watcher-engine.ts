import type { Database } from "bun:sqlite";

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
  updateWatcherLastChecked,
  updateWatcherLastFired,
  type WatcherRow,
} from "./watcher-store.ts";

/**
 * The most candidate rows the item query selects for one watcher. The SQL `LIMIT` and the `capped`
 * flag of a `WatcherNotice` both read this one constant (a compile-time number, never user input).
 */
export const WATCHER_CANDIDATE_LIMIT = 5;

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
   * The outbound ChatOps lane (I23): called once per fired watcher, AFTER `updateWatcherLastFired`,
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
    const fired = evaluateOneWatcher(db, w, syncedServiceId, graphEnabled);
    updateWatcherLastChecked(db, w.id, nowMs);
    if (fired !== null) {
      insertWatcherEvent(db, w.id, nowMs, fired.snapshot, JSON.stringify({ ok: true }));
      void notify("Nimbus watcher", `${w.name}: ${fired.summary}`);
      runContained(() =>
        opts.onFired?.({
          watcherId: w.id,
          name: w.name,
          summary: fired.summary,
          firedAt: nowMs,
        }),
      );
      updateWatcherLastFired(db, w.id, nowMs);
      // After the stamp, so nothing the consumer does can leave this watcher unstamped.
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

/** Runs an observer callback; a throw is dropped so it cannot reach the evaluation loop. */
function runContained(fn: () => void): void {
  try {
    fn();
  } catch {
    // An observer failing must not skip `updateWatcherLastFired` or a later watcher.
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

function evaluateOneWatcher(
  db: Database,
  w: WatcherRow,
  syncedServiceId: string | undefined,
  graphEnabled: boolean,
): { summary: string; snapshot: string; matchCount: number; capped: boolean } | null {
  const kind = watcherConditionKind(w.condition_type);
  if (kind === undefined) {
    return null;
  }
  const scope = resolveWatcherScope(w, kind, syncedServiceId);
  if (scope === null) {
    return null;
  }
  const { service, affectedService, affectedServiceEntityType } = scope;

  const since = w.last_checked_at ?? w.created_at;
  const rows = db
    .query(
      `SELECT id, title, service, type, external_id, modified_at FROM item
       WHERE type = ?
         AND modified_at > ?
         AND (? IS NULL OR service = ?)
         ${kind.extraSql}
         ${affectedService === undefined ? "" : AFFECTED_SERVICE_EXISTS_SQL}
       ORDER BY modified_at DESC
       LIMIT ${String(WATCHER_CANDIDATE_LIMIT)}`,
    )
    .all(
      kind.itemType,
      since,
      service ?? null,
      service ?? null,
      // Appended, never interleaved: the four positional parameters above keep their positions,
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
    return null;
  }

  let predicate: GraphPredicate | null = null;
  if (graphEnabled && w.graph_predicate_json !== null && w.graph_predicate_json !== "") {
    const parsed = parseGraphPredicate(w.graph_predicate_json);
    if (!parsed.ok) {
      process.stderr.write(
        `[watcher-engine] watcher ${w.id} (${w.name}): graph_predicate_json parse failed — ${parsed.error}\n`,
      );
      return null;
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

  if (filtered.length === 0) {
    return null;
  }

  const first = filtered[0];
  if (first === undefined) {
    return null;
  }
  const summary = `${first.service}: ${first.title}`;
  const snapshot = JSON.stringify({ matches: filtered, condition: w.condition_json });
  return {
    summary,
    snapshot,
    matchCount: filtered.length,
    capped: rows.length >= WATCHER_CANDIDATE_LIMIT,
  };
}
