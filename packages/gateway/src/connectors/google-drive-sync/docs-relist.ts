// The re-list of documents that have no text yet after the index depth was raised to include it.

import { itemPrimaryKey } from "../../index/item-key.ts";
import type { SyncContext } from "../../sync/types.ts";
import { LIST_PAGE_SIZE, listFilesPage } from "./api.ts";
import { type DriveFile, SERVICE_ID } from "./base.ts";
import type { DriveDocsRelist, IndexDepth } from "./cursor.ts";
import { type DriveWriteDeps, GOOGLE_DOC_MIME, writeDriveFile } from "./file-rows.ts";

/**
 * Re-list pages per `sync()` call. The export budget alone does not bound the re-list: a page of Docs
 * whose text is already current spends nothing, so a large Drive would otherwise be listed end to
 * end inside one call.
 */
export const DOCS_RELIST_PAGES_PER_SYNC = 5;
const DOCS_RELIST_QUERY = `mimeType = '${GOOGLE_DOC_MIME}' and trashed = false`;

/**
 * Whether a Doc the re-list found is one this connector would have indexed anyway: already in the
 * index (as a `file` row from before Docs had text, or a `doc` row), or modified inside the initial
 * sync window. The re-list exists to rewrite rows, not to widen what Drive indexes, so a Doc older
 * than the window that was never indexed stays out.
 */
function inDocsRelistScope(ctx: SyncContext, f: DriveFile, sinceMs: number): boolean {
  const id = f.id;
  if (id === undefined || id === "") {
    return false;
  }
  if (ctx.itemExists(itemPrimaryKey(SERVICE_ID, id))) {
    return true;
  }
  const modifiedMs = f.modifiedTime === undefined ? Number.NaN : Date.parse(f.modifiedTime);
  return Number.isFinite(modifiedMs) && modifiedMs > sinceMs;
}

/**
 * Advances the one-time Docs re-list. It never starts a page the export budget cannot finish: the
 * only resume point Drive gives is the NEXT page's token, so a page abandoned halfway would lose
 * its remaining Docs. A transient export failure inside the re-list is not re-armed (a Doc that
 * keeps failing would otherwise re-list the whole Drive on every sync); that Doc gets its text on
 * its next edit, on a depth change, or when the cursor is cleared.
 */
export async function runDocsRelist(
  deps: DriveWriteDeps,
  listToken: string | null,
  sinceMs: number,
): Promise<{ docs: DriveDocsRelist; itemsUpserted: number; bytes: number }> {
  const { ctx } = deps;
  let token = listToken;
  let itemsUpserted = 0;
  let bytes = 0;
  const rearmBefore = deps.budget.rearm;
  for (
    let page = 0;
    page < DOCS_RELIST_PAGES_PER_SYNC && deps.budget.left >= LIST_PAGE_SIZE;
    page += 1
  ) {
    const pageToken = token ?? undefined;
    const { data, bytes: pageBytes } = await listFilesPage(
      ctx,
      deps.accessToken,
      DOCS_RELIST_QUERY,
      pageToken,
    ); // each page's token comes from the previous page's response
    bytes += pageBytes;
    for (const f of data.files ?? []) {
      if (inDocsRelistScope(ctx, f, sinceMs) && (await writeDriveFile(deps, f))) {
        // sequential by design - each write draws on the shared doc-export budget
        itemsUpserted += 1;
      }
    }
    const next = data.nextPageToken;
    if (next === undefined || next === "") {
      deps.budget.rearm = rearmBefore;
      return { docs: { doneAt: ctx.depth }, itemsUpserted, bytes };
    }
    token = next;
  }
  deps.budget.rearm = rearmBefore;
  return { docs: { listToken: token }, itemsUpserted, bytes };
}

/** The re-list's state once a changes page is applied: restarted by a re-arm or a depth change. */
export function docsRelistAfterPage(
  docs: DriveDocsRelist | undefined,
  rearm: boolean,
  depth: IndexDepth,
): DriveDocsRelist {
  if (rearm || docs === undefined) {
    return { listToken: null };
  }
  if ("doneAt" in docs) {
    return docs.doneAt === depth ? docs : { listToken: null };
  }
  return docs;
}
