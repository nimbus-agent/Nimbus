// What the stored row says about a record GitHub just sent: whether it is of the same instance, whether it is
// newer, and when the record was last read by itself. Shared by every writer of a GitHub row.

import type { SyncContext } from "../sync/types.ts";
import type { StoredGithubItem } from "./github-sync/stored-rows.ts";
import { numberField, stringField } from "./unknown-record.ts";

function originOf(url: string | null | undefined): string | null {
  return typeof url === "string" && URL.canParse(url) ? new URL(url).origin : null;
}

/**
 * The stored row, unless its link is on another GitHub instance than `url`. A row id holds no host, so an
 * index that has held two instances can have the other one's `owner/repo#7` under it: that row says nothing
 * about this record, which replaces it whole. A row or a record without a link is taken as the same.
 */
export function storedOfInstance(
  ctx: Pick<SyncContext, "storedGithubItem">,
  externalId: string,
  url: string | null | undefined,
): StoredGithubItem | null {
  const stored = ctx.storedGithubItem(externalId);
  const there = originOf(stored?.url);
  const here = originOf(url);
  return there !== null && here !== null && there !== here ? null : stored;
}

/**
 * `record_read_at_ms`, the open-row recheck's clock: when the record was last read by itself, or first
 * stored. The feed and the searches write a row again and again, so `synced_at` cannot be that clock.
 */
export function recordReadAtMs(
  stored: StoredGithubItem | null,
  now: number,
  readByItself: boolean,
): number {
  if (readByItself || stored === null) return now;
  return numberField(stored.metadata, "record_read_at_ms") ?? stored.syncedAt;
}

/**
 * Whether a stored row's date is the time of the sync that wrote it: the payload carried none. Such a date
 * says nothing about GitHub, so nothing may be called older than it.
 */
export function hasMadeUpDate(row: {
  readonly modifiedAt: number;
  readonly syncedAt: number;
}): boolean {
  return row.modifiedAt === row.syncedAt;
}

/**
 * Whether a whole record from the feed or a search is OLDER than what is stored. The feed is served whole
 * on every change, and the search index can lag behind a merge by minutes, so both can carry an earlier
 * state of a row. A record without `updated_at` is never called old.
 */
export function isOlderThanStored(
  ctx: Pick<SyncContext, "storedGithubItem">,
  externalId: string,
  record: Record<string, unknown>,
): boolean {
  const updatedMs = Date.parse(stringField(record, "updated_at") ?? "");
  if (!Number.isFinite(updatedMs)) return false;
  const stored = storedOfInstance(ctx, externalId, stringField(record, "html_url"));
  return stored !== null && !hasMadeUpDate(stored) && updatedMs < stored.modifiedAt;
}
