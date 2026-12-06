import type { Database } from "bun:sqlite";

import { asRecord } from "../connectors/unknown-record.ts";
import {
  annotateStateAt,
  buildAtClause,
  buildAtGapClause,
  earliestHistoryMs,
  pointInTimeDisclosure,
} from "../index/item-history-at.ts";
import { buildItemListSql, type ItemListQueryParams } from "../index/item-list-query.ts";
import type { IndexedItem, LocalIndex } from "../index/local-index.ts";
import type { NegationExplain } from "../index/negation-predicates.ts";
import {
  type NegationOutcome,
  runNoDownstreamIncidentQuery,
  runNotTouchingQuery,
} from "../index/negation-query.ts";
import { mediaSourceBytes } from "../multimodal/media-source-registry.ts";
import { type AtTimeError, parseAtParam } from "../util/point-in-time-parse.ts";
import { gatewayZone } from "../util/zoned-time.ts";
import { DiagnosticsRpcError } from "./diagnostics-rpc-error.ts";

// `QueryExplain` / `MissingSubstrateRefusal` / `missingSubstrateRefusal` / `toPositionalSubquery`
// used to be defined here, byte-identical to a second copy in `ipc/people-rpc.ts`. Hoisted into
// `index/negation-predicates.ts` (Task 4 fix round 1) as `NegationExplain` /
// `MissingSubstrateRefusal` / `missingSubstrateRefusal` / `toPositionalSubquery` — see that
// module's doc comments — and imported below rather than redefined, so the two IPC files cannot
// drift again the way this pair already had (the identical duplication was itself Minor-1 review
// feedback). `QueryExplain` stays as a local type ALIAS only so every existing reference in this
// file reads the same as before.
type QueryExplain = NegationExplain;

/** The keyset position of the last row of a page: `modified_at` and the index primary key (`item.id`). */
export type QueryItemsCursor = {
  readonly modifiedAt: number;
  readonly indexPrimaryKey: string;
};

interface QueryItemsRequest {
  readonly sinceMs: number | undefined;
  readonly untilMs: number | undefined;
  readonly limit: number;
  readonly services: string[];
  readonly types: string[];
  readonly notTouching: string | undefined;
  readonly noDownstreamIncident: boolean;
  readonly explain: boolean;
  /** `--at` (Phase 10 IC1): the parsed instant, or undefined when the request is not point-in-time. */
  readonly atMs: number | undefined;
  /** The keyset position to resume after, or undefined for the first page. */
  readonly cursor: QueryItemsCursor | undefined;
}

/** A finite number floored to an int, or `undefined` for anything else. */
function optFiniteInt(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : undefined;
}

/** The string members of an array param; `[]` for a non-array. */
function stringArrayParam(v: unknown): string[] {
  return Array.isArray(v) ? (v as unknown[]).filter((x): x is string => typeof x === "string") : [];
}

/** `cursor` of `index.queryItems`: undefined/null is the first page; anything else must be exactly the two keys. */
export function parseQueryCursor(raw: unknown): QueryItemsCursor | undefined {
  if (raw === undefined || raw === null) return undefined;
  const rec = asRecord(raw);
  if (rec !== undefined && Object.keys(rec).length === 2) {
    const modifiedAt = rec["modifiedAt"];
    const key = rec["indexPrimaryKey"];
    if (
      typeof modifiedAt === "number" &&
      Number.isFinite(modifiedAt) &&
      typeof key === "string" &&
      key.length > 0
    ) {
      return { modifiedAt, indexPrimaryKey: key };
    }
  }
  throw new DiagnosticsRpcError(-32602, "cursor must be { modifiedAt, indexPrimaryKey }");
}

/** A cursor pages the plain listing only: the negation predicates answer from the current graph in one read. */
export function assertCursorComposes(
  hasCursor: boolean,
  notTouching: string | undefined,
  noDownstreamIncident: boolean,
): void {
  if (hasCursor && (notTouching !== undefined || noDownstreamIncident)) {
    throw new DiagnosticsRpcError(
      -32602,
      "cursor does not compose with notTouching or noDownstreamIncident",
    );
  }
}

/**
 * `at` of `index.queryItems`. A present but unusable value is refused (never ignored), and `at` does not
 * compose with the negation predicates (they answer from the current graph) or with `sinceMs`/`untilMs`
 * (`modified_at` after T means something else): refusing is the only honest answer.
 */
function parseQueryAt(
  raw: unknown,
  other: {
    /** True when the REQUEST carried `sinceMs` or `untilMs`, whatever its type: a malformed one is still a window. */
    readonly hasTimeWindow: boolean;
    /** True when the REQUEST carried a `cursor`, whatever its shape: a malformed cursor is still a cursor. */
    readonly hasCursor: boolean;
    readonly notTouching: string | undefined;
    readonly noDownstreamIncident: boolean;
  },
): number | undefined {
  let atMs: number | undefined;
  try {
    atMs = parseAtParam(raw, Date.now(), gatewayZone());
  } catch (e) {
    throw new DiagnosticsRpcError(-32602, (e as AtTimeError).message);
  }
  if (atMs === undefined) return undefined;
  if (other.notTouching !== undefined || other.noDownstreamIncident) {
    throw new DiagnosticsRpcError(
      -32602,
      "at does not compose with notTouching or noDownstreamIncident (they answer from the current graph)",
    );
  }
  if (other.hasTimeWindow) {
    throw new DiagnosticsRpcError(-32602, "at does not compose with sinceMs or untilMs");
  }
  if (other.hasCursor) {
    throw new DiagnosticsRpcError(
      -32602,
      "at does not compose with cursor (a point-in-time read is not paged)",
    );
  }
  return atMs;
}

/** A param the caller actually supplied: `null` counts as absent (JSON-RPC callers spell an omitted optional that way). */
function isPresent(v: unknown): boolean {
  return v !== undefined && v !== null;
}

/**
 * Coerce and VALIDATE `index.queryItems` params. Split out of `rpcIndexQueryItems` for cognitive
 * complexity (S3776) — every guard below is unchanged, including the fail-closed reasoning that
 * is the whole point of this surface.
 */
function parseQueryItemsParams(params: unknown): QueryItemsRequest {
  const rec = asRecord(params);
  const sinceMs = optFiniteInt(rec?.["sinceMs"]);
  const untilMs = optFiniteInt(rec?.["untilMs"]);
  const limitRaw = rec?.["limit"];
  const limit =
    typeof limitRaw === "number" && Number.isFinite(limitRaw)
      ? Math.min(1000, Math.max(1, Math.floor(limitRaw)))
      : 50;
  const services = stringArrayParam(rec?.["services"]);
  const types = stringArrayParam(rec?.["types"]);
  const rawNotTouching = rec?.["notTouching"];
  // A PRESENT but unusable `notTouching` must NEVER silently fall through to the plain path: that
  // would answer a different question ("every item") than the one asked ("items not touching X"),
  // which is exactly the confident-wrong-answer failure this whole feature exists to prevent.
  // Written as what MAY pass, not what may not, so a new unusable shape is rejected by default:
  // a blank string is reachable from the documented CLI surface (`takeFlag`,
  // cli/src/commands/serve.ts, returns `args[i + 1]` verbatim, so `--not-touching ''` arrives as
  // `""`), and a non-string reaches here only over raw JSON-RPC — a narrower door onto the same
  // failure, closed here because it costs one clause. `null` is treated as ABSENT, not as an
  // error: JSON-RPC callers routinely spell an omitted optional that way.
  if (
    isPresent(rawNotTouching) &&
    (typeof rawNotTouching !== "string" || rawNotTouching.trim() === "")
  ) {
    throw new DiagnosticsRpcError(-32602, "notTouching must be a non-empty glob pattern");
  }
  // TRIMMED, not raw: the guard above already treats surrounding whitespace as insignificant
  // (it rejects `"   "` as blank), and passing the untrimmed value on would contradict that —
  // `" tests/**"` is a perfectly valid GLOB that matches NO path, so every covered PR would come
  // back as "not touching" with neither a gap nor a refusal to signal it. That is the
  // confident-wrong answer this predicate exists to prevent, and the CLI cannot absorb it: the
  // pattern arrives verbatim from `takeFlag`.
  const notTouching = typeof rawNotTouching === "string" ? rawNotTouching.trim() : undefined;
  const rawNoDownstreamIncident = rec?.["noDownstreamIncident"];
  // Same reasoning, same failure: `noDownstreamIncident: "yes"` is a caller ASKING for the
  // negation, and `=== true` alone would hand them every deployment instead. `explain` gets no
  // such check on purpose — it is a debug flag, so falling back to off answers the same question.
  if (isPresent(rawNoDownstreamIncident) && typeof rawNoDownstreamIncident !== "boolean") {
    throw new DiagnosticsRpcError(-32602, "noDownstreamIncident must be a boolean");
  }
  const noDownstreamIncident = rawNoDownstreamIncident === true;
  // The two predicates do not compose (spec § 8), so a request carrying BOTH is rejected rather
  // than answered by whichever one wins a priority rule: silently dropping one hands the caller
  // an answer to a question they did not ask, with nothing in the response saying so — the same
  // failure the present-but-unusable checks above reject. The CLI cannot produce this pair (the
  // `--type` scoping guards are mutually exclusive), but a raw JSON-RPC caller reaches it
  // directly, which is exactly why the check lives here and not only there.
  if (notTouching !== undefined && noDownstreamIncident) {
    throw new DiagnosticsRpcError(
      -32602,
      "notTouching and noDownstreamIncident do not compose — supply exactly one",
    );
  }
  const explain = rec?.["explain"] === true;
  // Raw presence, not the normalised values: `optFiniteInt` turns a string `sinceMs` into `undefined`, which
  // would let `{ at, sinceMs: "1" }` through as an at-only query. `null` counts as absent (JSON-RPC habit).
  const hasTimeWindow = isPresent(rec?.["sinceMs"]) || isPresent(rec?.["untilMs"]);
  const hasCursor = isPresent(rec?.["cursor"]);
  const atMs = parseQueryAt(rec?.["at"], {
    hasTimeWindow,
    hasCursor,
    notTouching,
    noDownstreamIncident,
  });
  assertCursorComposes(hasCursor, notTouching, noDownstreamIncident);

  return {
    sinceMs,
    untilMs,
    limit,
    services,
    types,
    notTouching,
    noDownstreamIncident,
    explain,
    atMs,
    cursor: parseQueryCursor(rec?.["cursor"]),
  };
}

/**
 * Shape a negation outcome into the RPC result. Both predicate branches produced this block
 * verbatim; one definition means they cannot drift into answering in different shapes.
 */
function negationResult<Row, Gaps>(outcome: NegationOutcome<Row, Gaps>, limit: number): unknown {
  if (outcome.kind === "refused") {
    return outcome.refusal;
  }
  return {
    items: outcome.rows,
    meta: { limit, total: outcome.rows.length },
    gaps: outcome.gaps,
    ...(outcome.explain === undefined ? {} : { explain: outcome.explain }),
  };
}

/**
 * Fill `sizeBytes` for a media artifact from the key its connector actually writes.
 *
 * `rowToItem` hydrates `sizeBytes` only from a `size_bytes` metadata key, and no media source
 * writes that key — `filesystem` writes `sizeBytes`, Google Drive and OneDrive write `size` (Drive's
 * as a string) — so every media row reached the wire with its size buried in `rawMeta`, and the
 * `nimbus media allow-remote` consent preview printed "size unknown" for all of them.
 * `mediaSourceBytes` is the table the media pass itself budgets with, so the preview and the pass
 * read one definition. A hydrated `size_bytes` still wins, and a source with no recorded byte count
 * (Google Photos) stays absent rather than estimated.
 */
function withMediaSourceSize(item: IndexedItem): IndexedItem {
  if (item.sizeBytes !== undefined || item.rawMeta === undefined) return item;
  const derived = mediaSourceBytes(item.service, item.rawMeta);
  return derived === null ? item : { ...item, sizeBytes: derived };
}

/** `withMediaSourceSize` over a negation outcome's rows, so a predicate never changes the row shape. */
function withMediaSourceSizes<Gaps>(
  outcome: NegationOutcome<IndexedItem, Gaps>,
): NegationOutcome<IndexedItem, Gaps> {
  return outcome.kind === "refused"
    ? outcome
    : { ...outcome, rows: outcome.rows.map(withMediaSourceSize) };
}

/**
 * The optional half of a query's time window. An absent bound is OMITTED from the object rather
 * than passed as `undefined`, which is what the callee's optional properties expect. One
 * definition for all three call sites below, which each built it inline before.
 */
function timeWindow(
  sinceMs: number | undefined,
  untilMs: number | undefined,
): { sinceMs?: number; untilMs?: number } {
  return {
    ...(sinceMs === undefined ? {} : { sinceMs }),
    ...(untilMs === undefined ? {} : { untilMs }),
  };
}

/**
 * `index.queryItems` with `at`: the admit clause is part of the statement, so a later item can never be
 * returned. Items carry `asOf`; `gaps.excludedUnplaceable` is the EXACT count of rows (same service and type
 * filter) the clause classifies as unplaceable; `asOf.disclosure` is the shared deterministic block.
 */
function pointInTimeQueryItems(
  index: LocalIndex,
  req: { atMs: number; limit: number; services: string[]; types: string[]; explain: boolean },
): unknown {
  const db = index.getDatabase();
  const { atMs, limit, services, types } = req;
  const query = { services, types, limit, at: buildAtClause(db, atMs, "item") };
  const rows = index.listItems(query);
  const items = annotateStateAt(db, rows.map(withMediaSourceSize), atMs);
  // limit -1 is "no limit" in SQLite: the count covers every unplaceable row, not one page.
  const gapSql = buildItemListSql({
    services,
    types,
    limit: -1,
    at: buildAtGapClause(db, atMs, "item"),
  });
  const count = db.query(`SELECT count(*) AS n FROM (${gapSql.sql})`).get(...gapSql.vals) as {
    n: number;
  };
  const zone = gatewayZone();
  const historyStartMs = earliestHistoryMs(db, services.length > 0 ? services : undefined);
  const value: Record<string, unknown> = {
    items,
    meta: { limit, total: items.length },
    gaps: { excludedUnplaceable: count.n },
    asOf: {
      atMs,
      zone,
      historyStartMs,
      disclosure: pointInTimeDisclosure({ atMs, zone, historyStartMs, gapCount: count.n }),
    },
  };
  if (req.explain) {
    const built = buildItemListSql(query);
    value["explain"] = { sql: built.sql, params: built.vals } satisfies QueryExplain;
  }
  return value;
}

export function rpcIndexQueryItems(params: unknown, index: LocalIndex | undefined): unknown {
  const {
    sinceMs,
    untilMs,
    limit,
    services,
    types,
    notTouching,
    noDownstreamIncident,
    explain,
    atMs,
    cursor,
  } = parseQueryItemsParams(params);
  if (index === undefined) {
    throw new DiagnosticsRpcError(-32603, "Local index is not available");
  }
  if (atMs !== undefined) {
    return pointInTimeQueryItems(index, { atMs, limit, services, types, explain });
  }

  const baseParams = {
    services,
    types,
    limit,
    ...timeWindow(sinceMs, untilMs),
  };

  const db = index.getDatabase();

  // --not-touching / --no-downstream-incident: probe-refuse-count-explain now lives in
  // `index/negation-query.ts`, shared with `people.list`'s `notReviewed` branch and with
  // `nimbus ask`. Only one predicate can be in play here: supplying both is rejected above
  // (spec § 8 — they do not compose), so neither branch can silently win a race with the other.
  if (notTouching !== undefined) {
    const outcome = runNotTouchingQuery(db, index, {
      pathGlob: notTouching,
      ...(services.length > 0 ? { services } : {}),
      // The caller's own `types` filter, reproducing the pre-refactor composed SQL exactly —
      // ANDed with the predicate's own `i.type = 'pr'` restriction, never a replacement for it.
      types,
      ...timeWindow(sinceMs, untilMs),
      limit,
      explain,
    });
    return negationResult(withMediaSourceSizes(outcome), limit);
  }

  // --no-downstream-incident: same probe-first shape, over the `correlates_with` substrate.
  if (noDownstreamIncident) {
    const outcome = runNoDownstreamIncidentQuery(db, index, {
      ...(services.length > 0 ? { services } : {}),
      // Same reasoning as `runNotTouchingQuery`'s call above.
      types,
      ...timeWindow(sinceMs, untilMs),
      limit,
      explain,
    });
    return negationResult(withMediaSourceSizes(outcome), limit);
  }

  // Plain path — no negation predicate requested.
  return plainQueryItems(index, baseParams, cursor, explain);
}

/**
 * The plain listing, one page: reads `limit + 1` rows so `hasMore` is known without a count, and returns
 * `nextCursor` (the last RETURNED row's position) only when more remain. `--explain` works here as on any
 * `query` invocation (spec section 5), and shows the `limit + 1` actually sent.
 */
function plainQueryItems(
  index: LocalIndex,
  base: ItemListQueryParams & { limit: number },
  cursor: QueryItemsCursor | undefined,
  explain: boolean,
): Record<string, unknown> {
  const listed: ItemListQueryParams = {
    ...base,
    limit: base.limit + 1,
    ...(cursor === undefined
      ? {}
      : { after: { modifiedAt: cursor.modifiedAt, id: cursor.indexPrimaryKey } }),
  };
  const fetched = index.listItems(listed);
  const hasMore = fetched.length > base.limit;
  const items = (hasMore ? fetched.slice(0, base.limit) : fetched).map(withMediaSourceSize);
  const last = hasMore ? items.at(-1) : undefined;
  const nextCursor = last === undefined ? null : cursorOf(index.getDatabase(), last);
  const value: Record<string, unknown> = {
    items,
    meta: { limit: base.limit, total: items.length },
    hasMore,
    nextCursor,
  };
  if (explain) {
    const built = buildItemListSql(listed);
    value["explain"] = { sql: built.sql, params: built.vals } satisfies QueryExplain;
  }
  return value;
}

/**
 * A row's keyset position. Rejects missing/non-finite timestamps and non-numeric SQLite storage
 * types (e.g. TEXT `'0x10'`, which `Number()` coerces to `16` even though SQLite sorts TEXT after
 * INTEGER).
 */
function cursorOf(db: Database, row: IndexedItem): QueryItemsCursor {
  if (typeof row.modifiedAt !== "number" || !Number.isFinite(row.modifiedAt)) {
    throw new DiagnosticsRpcError(-32603, "indexed row has no modifiedAt; cannot build a cursor");
  }
  const stored = db
    .query("SELECT typeof(modified_at) AS t FROM item WHERE id = ?")
    .get(row.indexPrimaryKey) as { t?: string } | null;
  if (stored !== null && stored.t !== "integer" && stored.t !== "real") {
    throw new DiagnosticsRpcError(
      -32603,
      "indexed row has non-numeric modifiedAt; cannot build a cursor",
    );
  }
  return { modifiedAt: row.modifiedAt, indexPrimaryKey: row.indexPrimaryKey };
}
