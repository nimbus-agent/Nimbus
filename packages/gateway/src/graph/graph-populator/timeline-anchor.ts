/** When a timeline item opened: the stored anchor a re-sync must not move. */

import type { Database } from "bun:sqlite";
import { specFor } from "../../index/item-history-keys.ts";
import type { TriggerKind } from "./timeline-correlation.ts";
import type { IndexedItemGraphInput } from "./types.ts";

/**
 * The item's `modified_at`, read back from the row written immediately before this populator call.
 * `upsertIndexedItem` inserts and then calls the populator synchronously on the same handle, so the row is
 * always present on the production path. `null` means the caller reached the populator without writing the
 * item (a direct `syncGraphFromIndexedItem` call that skipped the insert, an idiom sibling test files use).
 */
function modifiedAtOfItem(db: Database, itemId: string): number | null {
  const row = db.query("SELECT modified_at FROM item WHERE id = ?").get(itemId) as {
    modified_at: number;
  } | null;
  return row === null ? null : row.modified_at;
}

/**
 * `item.modified_at` for a kind whose correlation needs a real timestamp. Throws rather than defaults: the
 * correlation joins on this value, so a fabricated `Date.now()` would yield a confidently WRONG edge
 * instead of an obvious failure.
 */
export function requireModifiedAt(db: Database, itemId: string): number {
  const at = modifiedAtOfItem(db, itemId);
  if (at === null) {
    throw new Error(
      `occurredAtForItem: no item row for "${itemId}" — the populator was called without ` +
        "writing the item first; the timeline entity would carry a fabricated timestamp.",
    );
  }
  return at;
}

/** The source's own open time, from IC1's `born` definition for this (service, type), or null. */
function bornFromMetadata(row: IndexedItemGraphInput): number | null {
  const born = specFor(row.service, row.type)?.born;
  if (born === undefined || born === null) return null;
  const v = row.metadata[born.key];
  if (born.kind === "ms") return typeof v === "number" && Number.isFinite(v) ? v : null;
  const ms = typeof v === "string" ? Date.parse(v) : Number.NaN;
  return Number.isFinite(ms) ? ms : null;
}

/** An anchor this entity already carries: once set it is stable, which a source with no open time needs. */
function existingAnchor(db: Database, type: TriggerKind, externalId: string): number | null {
  const row = db
    .query("SELECT metadata FROM graph_entity WHERE type = ? AND external_id = ?")
    .get(type, externalId) as { metadata: string | null } | null;
  if (row?.metadata === null || row === null) return null;
  try {
    const at = (JSON.parse(row.metadata) as { occurredAt?: unknown }).occurredAt;
    return typeof at === "number" && Number.isFinite(at) ? at : null;
  } catch {
    return null;
  }
}

/**
 * The open time a trigger anchors on (Phase 10 IC2): the source's real open time (`born`, read from the
 * in-memory metadata, so a malformed stored row never reaches a `json_extract`); else, for a source IC1
 * tracks with no open time (Bigeye, whose `modified_at` moves on every sync), the entity's existing anchor;
 * else `modified_at`. `null`
 * only when there is no item row to read (see `modifiedAtOfItem`).
 */
function anchorForTrigger(
  db: Database,
  row: IndexedItemGraphInput,
  kind: TriggerKind,
): number | null {
  const spec = specFor(row.service, row.type);
  // A source IC1 tracks with NO open time (Bigeye) keeps the first anchor it was given: its `modified_at`
  // is the sync time and moves on every sync. Every other source falls back to `modified_at` directly.
  const stable = spec?.born === null ? existingAnchor(db, kind, row.id) : null;
  return bornFromMetadata(row) ?? stable ?? modifiedAtOfItem(db, row.id);
}

/** A trigger the correlation cannot do without (it pages someone): no anchor is an error. */
export function requireAnchorForTrigger(
  db: Database,
  row: IndexedItemGraphInput,
  kind: "incident" | "alert",
): number {
  return anchorForTrigger(db, row, kind) ?? requireModifiedAt(db, row.id);
}

/**
 * A quiet trigger (an error group, a data-quality test): with no anchor at all the entity is still written,
 * with a null `occurredAt`, and simply correlates with nothing.
 */
export function occurredAtForTrigger(
  db: Database,
  row: IndexedItemGraphInput,
  kind: "error_issue" | "data_quality_test",
): number | null {
  return anchorForTrigger(db, row, kind);
}
