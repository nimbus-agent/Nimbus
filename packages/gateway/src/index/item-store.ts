import type { Database } from "bun:sqlite";
import type { NimbusItem } from "@nimbus-dev/sdk";
import { eraseAccessReviewForService } from "../access/store.ts";
import { dbRun } from "../db/write.ts";
import { isEmbeddingExcludedType } from "../embedding/embedding-exclusions.ts";
import { deleteCostLinesBySource } from "../finops/cost-line-store.ts";
import { type ResolveServiceId, syncGraphFromIndexedItem } from "../graph/graph-populator.ts";
import { deleteGraphEntitiesForItemKeys } from "../graph/relationship-graph.ts";
import {
  deleteGuardRowsForItems,
  deleteItemGuardRows,
  markGuardStaleAndRepair,
  refreshItemFingerprints,
} from "../guard/fingerprints.ts";
import { withoutHoneytokens } from "../honeytoken/item-redact.ts";
import {
  deleteSecurityFindingsForItems,
  deleteSecurityFindingsForService,
  syncSecurityFindingFromItem,
} from "../security/findings/finding-store.ts";
import { deleteRepoFilesForProvider } from "../servicecatalog/repo-file-store.ts";
import { eraseSupplyChainForService } from "../supplychain/store.ts";
import type { SyncContext } from "../sync/types.ts";
import { canonicalizeUrl } from "../util/url-canonical.ts";
import { BODY_MAX_DEFAULT, BODY_PREVIEW_MAX, bodyCapForItemType, clampBody } from "./body-caps.ts";
import { RAW_META_MAX_BYTES } from "./constants.ts";
import {
  deleteDepsWatchMarkersForItems,
  deleteDepsWatchMarkersForService,
} from "./deps-watch-marker-delete.ts";
import { listDirectChildIds } from "./item-children.ts";
import {
  deleteItemHistoryForService,
  readItemHistoryBefore,
  recordItemDeleteHistory,
  recordItemUpsertHistory,
} from "./item-history.ts";
import { itemPrimaryKey } from "./item-key.ts";
import { runTrackedItemWrite } from "./item-write-tracking.ts";
import { deleteSchemaHistoryForService } from "./schema-history.ts";

export { itemPrimaryKey } from "./item-key.ts";

export type IndexedItemRow = {
  id: string;
  service: string;
  type: string;
  external_id: string;
  title: string;
  body: string | null;
  body_preview: string | null;
  body_complete: number;
  url: string | null;
  canonical_url: string | null;
  modified_at: number;
  author_id: string | null;
  metadata: string | null;
  synced_at: number;
  pinned: number;
};

export function itemExternalIdFromInput(service: string, idOrExternal: string): string {
  const prefix = `${service}:`;
  if (idOrExternal.startsWith(prefix)) {
    return idOrExternal.slice(prefix.length);
  }
  return idOrExternal;
}

/**
 * A caller supplies EITHER a legacy `bodyPreview` (clamped to 512, never
 * claims completeness) OR a declared-full `body` (clamped to the type's cap).
 * Supplying both is a type error: they would be two sources of truth for one
 * column pair.
 *
 * Do NOT relax this to `{ bodyPreview?: string; body?: string }` with a runtime
 * check. The union was probed under `tsc --strict` against every real call
 * shape — plain literal, object spread, the `{ ...row, url }` re-spread in
 * `upsertNimbusItemIntoItemTable`, the `Parameters<typeof upsertIndexedItem>[1]`
 * wrapper, and a `string | undefined` value — and all compile clean, while
 * supplying both fields fails with TS2345. Relaxing it would trade a
 * compile-time guarantee for a runtime one and gain nothing.
 *
 * `bodyTruncated` rides the `body` arm only. It lets a connector say "I
 * fetched a body, and I know it is not all of it" — the one thing the
 * length-vs-cap test cannot express, because such a body is usually well
 * under the cap. It is deliberately unavailable on the `bodyPreview` arm,
 * which never claims completeness in the first place.
 */
export type IndexedItemBodyInput =
  | { bodyPreview?: string; body?: undefined; bodyTruncated?: undefined }
  | { body: string; bodyPreview?: undefined; bodyTruncated?: boolean };

/** Returns the id the item is stored under, which I69 may have changed. */
function storeItem(
  db: Database,
  input: {
    service: string;
    type: string;
    externalId: string;
    title: string;
    url?: string | null;
    canonicalUrl?: string | null;
    modifiedAt: number;
    authorId?: string | null;
    metadata?: Record<string, unknown>;
    pinned?: boolean;
    syncedAt: number;
    /** The parent item's id (V113): a review or comment's pull request. Kept when a later write omits it. */
    parentItemId?: string;
  } & IndexedItemBodyInput,
  resolveServiceId?: ResolveServiceId,
): string {
  // I69 first: the preview, the resolve key, the graph, findings and fingerprints are all made from `row`.
  const row = withoutHoneytokens(input);
  const id = itemPrimaryKey(row.service, row.externalId);
  const meta = JSON.stringify(row.metadata ?? {});
  if (Buffer.byteLength(meta, "utf8") > RAW_META_MAX_BYTES) {
    throw new Error(`metadata for item "${id}" exceeds 64 KB limit`);
  }
  const declaredFull = row.body !== undefined;
  const cap = declaredFull ? bodyCapForItemType(row.service, row.type) : BODY_MAX_DEFAULT;
  const raw = row.body ?? row.bodyPreview ?? row.title;
  const body = clampBody(raw, cap);
  const preview = clampBody(body, BODY_PREVIEW_MAX);
  const bodyComplete = declaredFull && raw.length <= cap && row.bodyTruncated !== true ? 1 : 0;
  // The DERIVED resolve key, written HERE rather than in `upsertIndexedItemForSync`, because this
  // is the actual SQL chokepoint for every CONNECTOR item write: `clips/clip-ingest.ts`,
  // `briefs/brief-save.ts`, `glossary/glossary-project.ts` and `upsertNimbusItemIntoItemTable` all
  // call THIS function directly and never touch the sync wrapper, so no connector can forget the
  // key. Deriving it in the wrapper would leave every web clip unresolvable — the one item type
  // whose identity already IS a canonicalized URL.
  //
  // This is NOT the only production writer of `item`: `deployment/annotate.ts` writes its own
  // INSERT (deployment items are not sync'd through a connector) and derives `resolve_key` the
  // same way — `canonicalizeUrl` over the same "canonical over raw" preference — so a deploy
  // annotation resolves identically to a connector-synced item. Keep the two derivations in sync
  // if this shape ever changes.
  //
  // `canonicalizeUrl` is reused unchanged (`externalIdFor` hashes its output, so its rules are
  // clip identity). It does not throw: unparseable input comes back verbatim, which is acceptable
  // for a stored key because the READ side parse-checks before it canonicalizes.
  //
  // A row with a parent (V113) gets no key: its URL is the parent's plus a fragment, which the key drops, so
  // it would collide with its pull request. The SQL repeats this for a stored parent the write omits.
  const resolveSource =
    row.parentItemId === undefined ? (row.canonicalUrl ?? row.url ?? null) : null;
  const resolveKey = resolveSource === null ? null : canonicalizeUrl(resolveSource);
  // Item history (IC1) and the warehouse schema history (V108) are written in the upsert's transaction.
  const historyBefore = readItemHistoryBefore(db, id, row.service, row.type);
  const writeItem = (): void => {
    dbRun(
      db,
      `INSERT INTO item (
      id, service, type, external_id, title, body, body_preview, body_complete,
      url, canonical_url, resolve_key, modified_at, author_id, metadata, synced_at, pinned, parent_item_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      service = excluded.service,
      type = excluded.type,
      external_id = excluded.external_id,
      title = excluded.title,
      body = excluded.body,
      body_preview = excluded.body_preview,
      body_complete = excluded.body_complete,
      url = excluded.url,
      canonical_url = excluded.canonical_url,
      resolve_key = CASE WHEN item.parent_item_id IS NULL THEN excluded.resolve_key END,
      modified_at = excluded.modified_at,
      author_id = excluded.author_id,
      metadata = excluded.metadata,
      synced_at = excluded.synced_at,
      pinned = excluded.pinned,
      parent_item_id = COALESCE(excluded.parent_item_id, item.parent_item_id)`,
      [
        id,
        row.service,
        row.type,
        row.externalId,
        row.title,
        body,
        preview,
        bodyComplete,
        row.url ?? null,
        row.canonicalUrl ?? null,
        resolveKey,
        row.modifiedAt,
        row.authorId ?? null,
        meta,
        row.syncedAt,
        row.pinned === true ? 1 : 0,
        row.parentItemId ?? null,
      ],
    );
  };
  const tracked = { service: row.service, type: row.type, metadata: meta, syncedAt: row.syncedAt };
  const recordHistory =
    historyBefore === undefined
      ? undefined
      : () => recordItemUpsertHistory(db, historyBefore, { id, ...tracked });
  runTrackedItemWrite(db, { ...tracked, writeItem, recordHistory });
  syncGraphFromIndexedItem(
    db,
    {
      id,
      service: row.service,
      type: row.type,
      title: row.title,
      // Deliberately the 512-char preview, not `body`. Widening the graph
      // populator's input is a separate change with its own measurement.
      bodyPreview: preview,
      authorId: row.authorId ?? null,
      metadata: row.metadata ?? {},
    },
    resolveServiceId,
  );
  try {
    syncSecurityFindingFromItem(db, { ...row, metadata: row.metadata ?? {} }, row.syncedAt);
  } catch (err) {
    // A findings failure must not abort the item upsert (and with it the sync batch): the failed write rolls
    // back to the previous finding row, and the next sync that re-sends the item re-projects it.
    process.stderr.write(
      `nimbus: [security-findings] sync failed for ${id}: ${err instanceof Error ? err.message : String(err)}\n`,
    );
  }
  try {
    refreshItemFingerprints(db, id, { ...row, body, bodyPreview: preview });
  } catch (err) {
    // A fingerprint failure must not fail indexing: mark the guard stale so its status says so and the boot rebuild runs.
    process.stderr.write(
      `nimbus: [guard] fingerprinting failed for ${id}: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    markGuardStaleAndRepair(db);
  }
  return id;
}

export type BodyRow = Parameters<typeof storeItem>[1];

export function upsertIndexedItem(
  db: Database,
  input: BodyRow,
  resolveServiceId?: ResolveServiceId,
): void {
  storeItem(db, input, resolveServiceId);
}

/**
 * Coerce a connector's body input to the connector's configured depth.
 *
 * `metadata_only` passes `body: ""` rather than omitting the input, because
 * `upsertIndexedItem` computes `raw = row.body ?? row.bodyPreview ?? row.title`
 * — omission would fall through to the TITLE and store it as the body. The
 * empty string is not nullish, so it wins that chain and both `body` and
 * `body_preview` land empty. `bodyTruncated` keeps `body_complete` at 0 so a
 * suppressed body is never reported as a complete one.
 */
function applyDepth(depth: SyncContext["depth"], row: BodyRow): BodyRow {
  // Suppression is OPT-IN: only the two depths that actually mean "hold text
  // back" touch the row; anything else — including a depth that somehow
  // arrives undefined — passes through unchanged. `SyncContext["depth"]` is
  // required and the scheduler always supplies it, so this is unreachable in
  // production, but the direction matters: routing an unknown depth into the
  // `summary` arm would clamp to 512 characters, which is the opposite of
  // `sync/scheduler.ts` `getDepthForService()`, `connectors/health.ts`'s
  // `sync_state` insert and the V49 backfill, all of which resolve an
  // unspecified depth to `full`. One direction for one unknown input.
  if (depth !== "metadata_only" && depth !== "summary") {
    return row;
  }
  const { body, bodyPreview, bodyTruncated, ...rest } = row as BodyRow & {
    body?: string;
    bodyPreview?: string;
    bodyTruncated?: boolean;
  };
  if (depth === "metadata_only") {
    return { ...rest, body: "", bodyTruncated: true } as BodyRow;
  }
  // summary: force the legacy preview arm, which clamps to 512 and never
  // claims completeness.
  const text = body ?? bodyPreview ?? "";
  return { ...rest, bodyPreview: text } as BodyRow;
}

/**
 * Exactly what the V48/V49 body-depth chokepoint needs, declared standalone rather than as
 * `Pick<SyncContext, ...>`. `SyncContext` is losing its `db` handle to the narrowing (spec §5), so
 * picking from it would make this signature circular on a field that is about to disappear. A
 * `SyncContext` still satisfies this structurally, so every existing caller compiles unchanged.
 */
export interface UpsertSyncDeps {
  db: Database;
  depth: "metadata_only" | "summary" | "full";
  resolveServiceId?: ResolveServiceId;
  scheduleItemEmbedding?: (itemId: string) => void;
}

export function upsertIndexedItemForSync(ctx: UpsertSyncDeps, row: BodyRow): void {
  const id = storeItem(ctx.db, applyDepth(ctx.depth, row), ctx.resolveServiceId);
  // A type in EMBEDDING_EXCLUDED_TYPES (embedding/embedding-exclusions.ts) is never scheduled.
  if (isEmbeddingExcludedType(row.type)) {
    return;
  }
  ctx.scheduleItemEmbedding?.(id);
}

export function upsertNimbusItemIntoItemTable(
  db: Database,
  item: NimbusItem,
  syncedAt: number,
): void {
  const externalId = itemExternalIdFromInput(item.service, item.id);
  const meta: Record<string, unknown> = item.rawMeta === undefined ? {} : { ...item.rawMeta };
  if (item.mimeType !== undefined) {
    meta["mime_type"] = item.mimeType;
  }
  if (item.sizeBytes !== undefined) {
    meta["size_bytes"] = item.sizeBytes;
  }
  if (item.parentId !== undefined) {
    meta["parent_id"] = item.parentId;
  }
  if (item.createdAt !== undefined) {
    meta["created_at"] = item.createdAt;
  }
  const row = {
    service: item.service,
    type: item.itemType,
    externalId,
    title: item.name,
    bodyPreview: item.name,
    modifiedAt: item.modifiedAt ?? item.createdAt ?? 0,
    metadata: meta,
    syncedAt,
  };
  if (item.url === undefined) {
    upsertIndexedItem(db, row);
  } else {
    upsertIndexedItem(db, { ...row, url: item.url });
  }
}

/**
 * Deletes one item and its direct children (V113), each through the same per-item cleanup (graph entities,
 * history, and the FTS row by trigger). One level only: a child's own children stay. Children are scoped to
 * the parent's service, and a self-parented row is not its own child (`index/item-children.ts`).
 */
export function deleteItemByPrimaryKey(
  db: Database,
  primaryKey: string,
  nowMs: number = Date.now(),
): void {
  db.transaction(() => {
    const parent = db.query("SELECT service FROM item WHERE id = ?").get(primaryKey) as {
      service: string;
    } | null;
    const children = parent === null ? [] : listDirectChildIds(db, parent.service, primaryKey);
    for (const childId of children) deleteOneItem(db, childId, nowMs);
    deleteOneItem(db, primaryKey, nowMs);
  })();
}

function deleteOneItem(db: Database, primaryKey: string, nowMs: number): void {
  const row = db
    .query("SELECT id, service, type, metadata FROM item WHERE id = ?")
    .get(primaryKey) as {
    id: string;
    service: string;
    type: string;
    metadata: string | null;
  } | null;
  // One transaction (a savepoint inside a sync's): a failed item delete must not leave a committed `__deleted`
  // row, or the graph entities of an item that still exists.
  db.transaction(() => {
    if (row !== null) {
      deleteGraphEntitiesForItemKeys(db, [row.id]);
      deleteSecurityFindingsForItems(db, [row.id]);
      deleteDepsWatchMarkersForItems(db, [row.id]);
      deleteItemGuardRows(db, row.id);
      // An upstream deletion of a tracked item is part of its history (Phase 10 IC1).
      recordItemDeleteHistory(db, row, nowMs);
    }
    dbRun(db, "DELETE FROM item WHERE id = ?", [primaryKey]);
  })();
}

export function deleteItemByServiceExternal(
  db: Database,
  service: string,
  externalId: string,
): void {
  deleteItemByPrimaryKey(db, itemPrimaryKey(service, externalId));
}

export function deleteAllItemsForService(db: Database, service: string): void {
  const keys = db.query("SELECT id FROM item WHERE service = ?").all(service) as { id: string }[];
  // An owner erasure, not an upstream deletion: the service's change log goes with it (no __deleted rows).
  // The graph entities go in the same transaction, so a failure leaves the items and their entities together.
  db.transaction(() => {
    if (keys.length > 0) {
      deleteGraphEntitiesForItemKeys(
        db,
        keys.map((k) => k.id),
      );
    }
    deleteSecurityFindingsForService(db, service);
    deleteDepsWatchMarkersForService(db, service);
    deleteGuardRowsForItems(
      db,
      keys.map((k) => k.id),
    );
    dbRun(db, "DELETE FROM item WHERE service = ?", [service]);
    deleteItemHistoryForService(db, service);
    deleteSchemaHistoryForService(db, service);
    deleteCostLinesBySource(db, service);
    deleteRepoFilesForProvider(db, service);
    eraseSupplyChainForService(db, service);
    eraseAccessReviewForService(db, service);
  })();
}

export type ItemBodyFetchState = {
  modifiedAt: number;
  bodyFetch: string | null;
  /**
   * `body IS NOT NULL` — NOT "a body was fetched": every upsert stores a non-NULL body (it falls
   * back to the preview or the title), so this is false only where something NULLed the column
   * afterwards. That something is a `metadata_only` reindex, which NULLs `body` but leaves the
   * recorded `bodyFetch` verdict in `metadata`, so a connector that skips on the verdict alone
   * would never re-fetch that body after the owner deepens the connector again.
   */
  hasBody: boolean;
};

/**
 * The two facts a connector needs to decide whether re-fetching an item's body
 * could gain anything: when we last saw it change, and the verdict the
 * connector recorded last time it tried. A `bodyFetch` of `"complete"` or
 * `"capped"` both mean "do not re-fetch"; `null` means never attempted, or
 * attempted and errored — which marks the item retryable in principle, but
 * does not by itself guarantee a retry happens. A sync that folds this item's
 * timestamp into its watermark before attempting the body fetch (Notion:
 * see the errored branch in `connectors/notion-sync.ts`) will normally have
 * already advanced past it by the time the fetch fails, so the item is
 * re-examined only on a later edit or an explicit `nimbus index rebody`.
 */
// lane-census: scope=page,doc service=notion,google_drive
export function selectItemBodyFetchState(db: Database, id: string): ItemBodyFetchState | null {
  const row = db
    .query<{ modified_at: number; body_fetch: string | null; has_body: number }, [string]>(
      `SELECT modified_at, json_extract(metadata, '$.bodyFetch') AS body_fetch,
              (body IS NOT NULL) AS has_body
         FROM item WHERE id = ?`,
    )
    .get(id);
  return row === null
    ? null
    : { modifiedAt: row.modified_at, bodyFetch: row.body_fetch, hasBody: row.has_body === 1 };
}

/**
 * How many indexed items a service holds of one type.
 *
 * Exists so `iac-sync.ts` can stop issuing its own `SELECT COUNT(*)` through a raw `db` handle.
 * The SQL lives here, beside every other statement against `item`, which is the point: a connector
 * that can write arbitrary SQL is a connector that can bypass I9's bound-parameter rule.
 */
export function countIndexedItems(db: Database, service: string, type: string): number {
  const row = db
    .query<{ c: number }, [string, string]>(
      "SELECT COUNT(*) AS c FROM item WHERE service = ? AND type = ?",
    )
    .get(service, type);
  return row?.c ?? 0;
}

/** Whether an item id is present. Replaces a raw `SELECT 1 ... LIMIT 1` in `zoom-sync.ts`. */
export function indexedItemExists(db: Database, itemId: string): boolean {
  const row = db
    .query<{ one: number }, [string]>("SELECT 1 AS one FROM item WHERE id = ? LIMIT 1")
    .get(itemId);
  return row !== null && row !== undefined;
}

/** The raw `metadata` JSON column for one item, or null when absent. Parsing stays with the caller. */
export function selectItemMetadataJson(db: Database, itemId: string): string | null {
  const row = db
    .query<{ metadata: string | null }, [string]>("SELECT metadata FROM item WHERE id = ?")
    .get(itemId);
  return row?.metadata ?? null;
}

// Moved to `./item-metadata-values.ts` (V113, size cap); re-exported for existing importers.
export {
  listDistinctMetadataValues,
  listDistinctMetadataValuesForOrigin,
} from "./item-metadata-values.ts";

// Moved to `./like-pattern.ts` (Phase 8 S1b, size cap); re-exported for existing importers.
export { escapeLikeLiteral, webOriginUrlLikePattern } from "./like-pattern.ts";
