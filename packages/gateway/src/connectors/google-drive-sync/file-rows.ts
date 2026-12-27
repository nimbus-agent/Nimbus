// How a Drive file, or a change to one, is written to the index, document text included.

import { BODY_MAX_PROSE } from "../../index/body-caps.ts";
import { itemPrimaryKey } from "../../index/item-key.ts";
import { type SyncContext, UnauthenticatedError } from "../../sync/types.ts";
import { fetchGoogleText, GoogleHttpError } from "../google-sync-shared.ts";
import type { DriveChange } from "./api.ts";
import type { DriveFile, DriveFileOwner } from "./base.ts";

// Declared here too: the index-lane census resolves a service name within one file only.
const SERVICE_ID = "google_drive";

const FOLDER_MIME = "application/vnd.google-apps.folder";
export const GOOGLE_DOC_MIME = "application/vnd.google-apps.document";
/**
 * Docs exported per `sync()` call. A list or changes page holds at most 100 files, so this binds
 * only when a changes page and the one-time re-list share a call; the re-list never starts a page
 * it cannot finish within what is left (see `runDocsRelist`).
 */
export const DOC_EXPORTS_PER_SYNC = 200;

function resolveDriveOwnerAuthorId(
  ctx: SyncContext,
  owners: DriveFileOwner[] | undefined,
): string | null {
  if (!Array.isArray(owners) || owners.length === 0) {
    return null;
  }
  const o = owners[0];
  if (o === undefined) {
    return null;
  }
  const email =
    typeof o.emailAddress === "string" && o.emailAddress !== "" ? o.emailAddress : undefined;
  const ownerName =
    typeof o.displayName === "string" && o.displayName !== "" ? o.displayName : undefined;
  if (email === undefined) {
    return null;
  }
  return ctx.resolvePerson({
    canonicalEmail: email,
    displayName: ownerName ?? email,
  });
}

/** What one `sync()` call may still spend on Doc exports, and what it spent. */
type DocExportBudget = {
  left: number;
  bytes: number;
  /**
   * A Doc in this call was written WITHOUT text for a reason a later re-list can fix (the budget ran
   * out, or the export failed transiently). The caller re-arms the re-list.
   */
  rearm: boolean;
};

export function newDocExportBudget(): DocExportBudget {
  return { left: DOC_EXPORTS_PER_SYNC, bytes: 0, rearm: false };
}

type DocText =
  | { outcome: "complete" | "capped"; text: string }
  | { outcome: "errored"; transient: boolean }
  | { outcome: "skipped" };

async function exportDocText(
  ctx: SyncContext,
  accessToken: string,
  fileId: string,
  budget: DocExportBudget,
): Promise<DocText> {
  if (budget.left <= 0) {
    return { outcome: "skipped" };
  }
  budget.left -= 1;
  const url = new URL(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/export`,
  );
  url.searchParams.set("mimeType", "text/plain");
  try {
    const { text, bytes } = await fetchGoogleText(ctx, accessToken, url.toString(), "Google Drive");
    budget.bytes += bytes;
    return { outcome: text.length > BODY_MAX_PROSE ? "capped" : "complete", text };
  } catch (err) {
    if (err instanceof UnauthenticatedError) {
      throw err;
    }
    // A 403 (export-size limit, export not allowed) or 404 will not change on a retry; a quota
    // answer (`RateLimitError`) or a 5xx may. Either way ONE Doc's export never fails the sync.
    const status = err instanceof GoogleHttpError ? err.status : 0;
    const transient = status === 0 || status >= 500;
    ctx.logger.warn({ fileId, status }, "google drive: doc export failed; indexed without text");
    return { outcome: "errored", transient };
  }
}

export type DriveWriteDeps = {
  ctx: SyncContext;
  accessToken: string;
  budget: DocExportBudget;
  now: number;
};

function isCurrentDoc(ctx: SyncContext, id: string, modifiedAt: number): boolean {
  const prior = ctx.bodyFetchState(itemPrimaryKey(SERVICE_ID, id));
  return (
    prior !== null && prior.bodyFetch !== null && prior.hasBody && prior.modifiedAt === modifiedAt
  );
}

/** The file's modified time in ms, or `now` when it has none or it does not parse. */
function driveModifiedAt(f: DriveFile, now: number): number {
  const ms = f.modifiedTime === undefined ? now : Date.parse(f.modifiedTime);
  return Number.isFinite(ms) ? ms : now;
}

/** The description (else the name), cut to 512 characters. */
function driveBodyPreview(description: string, name: string): string {
  const base = description === "" ? name : description;
  return base.length > 512 ? base.slice(0, 512) : base;
}

/**
 * Writes one Drive file. Returns false when nothing was written: a missing id or name, a trashed
 * file (deleted instead), or a Doc whose stored text is already this revision's.
 */
export async function writeDriveFile(deps: DriveWriteDeps, f: DriveFile): Promise<boolean> {
  const { ctx, now } = deps;
  const id = f.id;
  const name = f.name;
  if (id === undefined || id === "" || name === undefined) {
    return false;
  }
  if (f.trashed === true) {
    ctx.deleteItem(SERVICE_ID, id);
    return false;
  }
  const mime = f.mimeType ?? "";
  const safeModified = driveModifiedAt(f, now);
  const bodyPreview = driveBodyPreview(f.description ?? "", name);
  // `service` and `type` stay on each write's own literal: the index-lane census reads a writer as
  // an object literal carrying both (scripts/structure-audit/lane-census/writer-emissions.ts).
  const base = {
    externalId: id,
    title: name,
    url: f.webViewLink ?? null,
    canonicalUrl: f.webViewLink ?? null,
    modifiedAt: safeModified,
    pinned: false,
    syncedAt: now,
  };
  if (mime !== GOOGLE_DOC_MIME) {
    ctx.upsertItem({
      ...base,
      service: SERVICE_ID,
      type: mime === FOLDER_MIME ? "folder" : "file",
      bodyPreview,
      authorId: resolveDriveOwnerAuthorId(ctx, f.owners),
      metadata: { mimeType: mime, size: f.size },
    });
    return true;
  }
  // A Doc. The item id is service + Drive id, never the type, so this upsert re-types the `file`
  // row an older sync wrote for the same Doc, in place.
  if (isCurrentDoc(ctx, id, safeModified)) {
    return false;
  }
  // Nothing would be stored at metadata_only (the depth chokepoint drops the body), so fetch nothing.
  const fetched: DocText =
    ctx.depth === "metadata_only"
      ? { outcome: "skipped" }
      : await exportDocText(ctx, deps.accessToken, id, deps.budget);
  if (
    (fetched.outcome === "skipped" && ctx.depth !== "metadata_only") ||
    (fetched.outcome === "errored" && fetched.transient)
  ) {
    deps.budget.rearm = true;
  }
  const metadata: Record<string, unknown> = { mimeType: mime, size: f.size };
  // The verdict is recorded only at `full`: a `summary` body is cut to 512 characters, and a
  // verdict there would stop the Doc being exported again once the owner deepens to `full`.
  if ((fetched.outcome === "complete" || fetched.outcome === "capped") && ctx.depth === "full") {
    metadata["bodyFetch"] = fetched.outcome;
  }
  const bodyInput =
    fetched.outcome === "complete" || fetched.outcome === "capped"
      ? { body: fetched.text, bodyTruncated: fetched.outcome === "capped" }
      : { bodyPreview };
  ctx.upsertItem({
    ...base,
    service: SERVICE_ID,
    type: "doc",
    ...bodyInput,
    authorId: resolveDriveOwnerAuthorId(ctx, f.owners),
    metadata,
  });
  return true;
}

async function applyChange(
  deps: DriveWriteDeps,
  ch: DriveChange,
): Promise<"upsert" | "delete" | "skip"> {
  const { ctx } = deps;
  if (ch["removed"] === true) {
    const fid = typeof ch["fileId"] === "string" ? ch["fileId"] : "";
    if (fid !== "") {
      ctx.deleteItem(SERVICE_ID, fid);
      return "delete";
    }
    return "skip";
  }
  const file = ch["file"];
  if (file === undefined) {
    return "skip";
  }
  const id = file.id;
  if (id === undefined || id === "") {
    return "skip";
  }
  if (file.trashed === true) {
    ctx.deleteItem(SERVICE_ID, id);
    return "delete";
  }
  return (await writeDriveFile(deps, file)) ? "upsert" : "skip";
}

export async function countAppliedDriveChanges(
  deps: DriveWriteDeps,
  changes: DriveChange[],
): Promise<{ itemsUpserted: number; itemsDeleted: number }> {
  let itemsUpserted = 0;
  let itemsDeleted = 0;
  for (const ch of changes) {
    const r = await applyChange(deps, ch); // sequential by design - each change draws on the shared doc-export budget and the pass stops on the first throw
    if (r === "upsert") {
      itemsUpserted += 1;
    } else if (r === "delete") {
      itemsDeleted += 1;
    }
  }
  return { itemsUpserted, itemsDeleted };
}
