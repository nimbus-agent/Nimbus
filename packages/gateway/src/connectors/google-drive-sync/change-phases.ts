// The drain and delta phases, both of which page the change feed.

import type { SyncResult } from "../../sync/types.ts";
import { listChangesPage } from "./api.ts";
import { type DriveDocsRelist, encodeDriveSyncCursor } from "./cursor.ts";
import { docsRelistAfterPage, runDocsRelist } from "./docs-relist.ts";
import { countAppliedDriveChanges, type DriveWriteDeps } from "./file-rows.ts";

const DELTA_PAGE_LIMIT = 10_000;

export async function runDrivePhaseDrain(
  deps: DriveWriteDeps,
  changePage: string,
  startedAt: number,
): Promise<SyncResult> {
  const { data, bytes } = await listChangesPage(deps.ctx, deps.accessToken, changePage);
  const counts = await countAppliedDriveChanges(deps, data.changes ?? []);
  const base = {
    itemsUpserted: counts.itemsUpserted,
    itemsDeleted: counts.itemsDeleted,
    durationMs: Date.now() - startedAt,
    bytesTransferred: bytes + deps.budget.bytes,
  };
  const next = data.nextPageToken;
  if (next !== undefined && next !== "") {
    return {
      ...base,
      cursor: encodeDriveSyncCursor({ v: 1, phase: "drain", changePage: next }),
      hasMore: true,
    };
  }
  const newTok = data.newStartPageToken;
  if (typeof newTok !== "string" || newTok === "") {
    throw new Error("Google Drive sync failed: missing newStartPageToken after drain");
  }
  // No `docs` field: the first delta call runs the re-list, which also picks up any Doc this
  // initial sync had to write without text.
  return {
    ...base,
    cursor: encodeDriveSyncCursor({ v: 1, phase: "delta", pageToken: newTok }),
    hasMore: false,
  };
}

export async function runDrivePhaseDelta(
  deps: DriveWriteDeps,
  v1: { pageToken: string; deltaPage?: number; docs?: DriveDocsRelist },
  startedAt: number,
  sinceMs: number,
): Promise<SyncResult> {
  const currentDeltaPage = (v1.deltaPage ?? 0) + 1;
  if (currentDeltaPage > DELTA_PAGE_LIMIT) {
    throw new Error(
      "Google Drive delta sync exceeded page limit — aborting to prevent infinite loop",
    );
  }
  const { data, bytes } = await listChangesPage(deps.ctx, deps.accessToken, v1.pageToken);
  const counts = await countAppliedDriveChanges(deps, data.changes ?? []);
  const docs = docsRelistAfterPage(v1.docs, deps.budget.rearm, deps.ctx.depth);
  const next = data.nextPageToken;
  if (next !== undefined && next !== "") {
    return {
      itemsUpserted: counts.itemsUpserted,
      itemsDeleted: counts.itemsDeleted,
      durationMs: Date.now() - startedAt,
      bytesTransferred: bytes + deps.budget.bytes,
      cursor: encodeDriveSyncCursor({
        v: 1,
        phase: "delta",
        pageToken: next,
        deltaPage: currentDeltaPage,
        docs,
      }),
      hasMore: true,
    };
  }
  const newTok = data.newStartPageToken;
  if (typeof newTok !== "string" || newTok === "") {
    throw new Error("Google Drive sync failed: missing newStartPageToken");
  }
  // Caught up with the changes feed, so the call's remaining budget goes to the re-list.
  const relist =
    "listToken" in docs
      ? await runDocsRelist(deps, docs.listToken, sinceMs)
      : { docs, itemsUpserted: 0, bytes: 0 };
  return {
    itemsUpserted: counts.itemsUpserted + relist.itemsUpserted,
    itemsDeleted: counts.itemsDeleted,
    durationMs: Date.now() - startedAt,
    bytesTransferred: bytes + relist.bytes + deps.budget.bytes,
    cursor: encodeDriveSyncCursor({ v: 1, phase: "delta", pageToken: newTok, docs: relist.docs }),
    hasMore: "listToken" in relist.docs,
  };
}
