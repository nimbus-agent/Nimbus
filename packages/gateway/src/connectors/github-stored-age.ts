// Whether what GitHub just sent is older than what is stored. Shared by the feed, the searches and the bot pass.

import type { SyncContext } from "../sync/types.ts";
import { stringField } from "./unknown-record.ts";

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
  const stored = ctx.storedGithubItem(externalId);
  return stored !== null && !hasMadeUpDate(stored) && updatedMs < stored.modifiedAt;
}
