import { itemPrimaryKey } from "../../../index/item-key.ts";
import { reviewCommentExternalId } from "../../../index/review-comment-id.ts";
import type { SyncContext } from "../../../sync/types.ts";
import { asRecord, numberField, stringField } from "../../unknown-record.ts";
import { gitlabMrExternalId } from "./events.ts";

/**
 * GitLab's `reviewer_state` and `review_comment` rows (Phase 8.5 slice 3, "Reviews you receive"), written
 * by the review pass (`review-pass.ts`). Every row carries its merge request as `parentItemId`, so it is
 * written with no `resolve_key` and never competes with its merge request in `items.resolve`.
 *
 * `reviewer_state` metadata uses `number`, never `pr_number`: `syncReviewGraph` builds `repo#n` keys, wrong
 * for GitLab's `path!iid`, and must never see these rows.
 */

const SERVICE_ID = "gitlab";

export type GitlabMr = { readonly path: string; readonly iid: number };

export function gitlabMrItemId(mr: GitlabMr): string {
  return itemPrimaryKey(SERVICE_ID, gitlabMrExternalId(mr.path, mr.iid));
}

export function gitlabReviewerExternalId(mr: GitlabMr, userId: number): string {
  return `${gitlabMrExternalId(mr.path, mr.iid)}#reviewer-${String(userId)}`;
}

export function gitlabCommentExternalId(mr: GitlabMr, noteId: number): string {
  return reviewCommentExternalId(gitlabMrExternalId(mr.path, mr.iid), noteId);
}

/** The normalised verdict of a `/reviewers` `review_state`; `unreviewed`, `review_started` and unknowns have none. */
export function gitlabReviewerVerdict(raw: string | undefined): string | undefined {
  switch (raw) {
    case "approved":
      return "approved";
    case "requested_changes":
      return "changes_requested";
    case "reviewed":
      return "commented";
    default:
      return undefined;
  }
}

type Who = {
  readonly id: number | undefined;
  readonly authorId: string | null;
  readonly name?: string;
};

/** The person behind a GitLab `user` / `author` object, resolved the way the events feed resolves its actors. */
function whoIs(ctx: SyncContext, raw: unknown): Who {
  const user = asRecord(raw);
  if (user === undefined) return { id: undefined, authorId: null };
  const username = stringField(user, "username");
  const display = stringField(user, "name");
  const name = display !== undefined && display !== "" ? display : username;
  const authorId =
    username === undefined || username === ""
      ? null
      : ctx.resolvePerson({ gitlabLogin: username, displayName: name ?? username });
  return {
    id: numberField(user, "id"),
    authorId,
    ...(name === undefined || name === "" ? {} : { name }),
  };
}

function mrUrl(webOrigin: string, mr: GitlabMr): string {
  return `${webOrigin}/${mr.path}/-/merge_requests/${String(mr.iid)}`;
}

/**
 * One `/reviewers` entry as a `reviewer_state` row. A reviewer's state is current, not an event, so the row's
 * `modifiedAt` is when the pass first saw this state: the stored value is kept while the state is unchanged.
 * Returns the external id written, or undefined for an entry with no user id or no verdict yet.
 */
export function upsertReviewerState(
  ctx: SyncContext,
  mr: GitlabMr,
  webOrigin: string,
  entry: Record<string, unknown>,
  now: number,
): string | undefined {
  const who = whoIs(ctx, entry["user"]);
  // GitLab documents `state`; the design names `review_state`. Either is read.
  const state = gitlabReviewerVerdict(
    stringField(entry, "review_state") ?? stringField(entry, "state"),
  );
  if (who.id === undefined || state === undefined) return undefined;
  const externalId = gitlabReviewerExternalId(mr, who.id);
  const id = itemPrimaryKey(SERVICE_ID, externalId);
  let storedState: unknown;
  try {
    storedState = asRecord(JSON.parse(ctx.itemMetadata(id) ?? "null") as unknown)?.["state"];
  } catch {
    storedState = undefined;
  }
  const modifiedAt = storedState === state ? (ctx.bodyFetchState(id)?.modifiedAt ?? now) : now;
  const url = mrUrl(webOrigin, mr);
  ctx.upsertItem({
    service: SERVICE_ID,
    type: "reviewer_state",
    externalId,
    title: `Review state on ${mr.path}!${String(mr.iid)}`,
    body: "",
    url,
    canonicalUrl: url,
    modifiedAt,
    authorId: who.authorId,
    metadata: {
      repo: mr.path,
      number: mr.iid,
      reviewer_id: who.id,
      state,
      ...(who.name === undefined ? {} : { author_name: who.name }),
    },
    parentItemId: gitlabMrItemId(mr),
    pinned: false,
    syncedAt: now,
  });
  return externalId;
}

function timeOf(rec: Record<string, unknown>, keys: readonly string[], fallback: number): number {
  for (const k of keys) {
    const t = Date.parse(stringField(rec, k) ?? "");
    if (Number.isFinite(t)) return t;
  }
  return fallback;
}

/** Where a note sits: a line comment (`inline`, with its path and line) when it has a `position`. */
function notePlacement(note: Record<string, unknown>): Record<string, unknown> {
  const position = asRecord(note["position"]);
  if (position === undefined) return { kind: "conversation" };
  const path = stringField(position, "new_path") ?? stringField(position, "old_path");
  const line = numberField(position, "new_line") ?? numberField(position, "old_line");
  return {
    kind: "inline",
    ...(path === undefined ? {} : { path }),
    ...(line === undefined ? {} : { line }),
  };
}

type DiscussionNote = {
  readonly note: Record<string, unknown>;
  readonly noteId: number;
  /** The discussion's first note's id; undefined for that first note itself. */
  readonly inReplyTo: number | undefined;
};

/** Writes one note as a `review_comment` row under its merge request; returns its external id. */
function upsertNote(
  ctx: SyncContext,
  mr: GitlabMr,
  webOrigin: string,
  { note, noteId, inReplyTo }: DiscussionNote,
  now: number,
): string {
  const who = whoIs(ctx, note["author"]);
  const externalId = gitlabCommentExternalId(mr, noteId);
  const url = `${mrUrl(webOrigin, mr)}#note_${String(noteId)}`;
  ctx.upsertItem({
    service: SERVICE_ID,
    type: "review_comment",
    externalId,
    title: `Comment on ${mr.path}!${String(mr.iid)}`,
    body: stringField(note, "body") ?? "",
    url,
    canonicalUrl: url,
    modifiedAt: timeOf(note, ["updated_at", "created_at"], now),
    authorId: who.authorId,
    metadata: {
      repo: mr.path,
      number: mr.iid,
      comment_id: noteId,
      ...notePlacement(note),
      ...(inReplyTo === undefined ? {} : { in_reply_to: inReplyTo }),
      ...(who.name === undefined ? {} : { author_name: who.name }),
    },
    parentItemId: gitlabMrItemId(mr),
    pinned: false,
    syncedAt: now,
  });
  return externalId;
}

/**
 * One `/discussions` entry: its notes as `review_comment` rows. A note with a `position` is a line comment
 * (`inline`), any other a conversation comment; `system` notes (merged, labelled, pushed...) are skipped.
 * Every note after the discussion's first is a reply, and `in_reply_to` is that first note's id. Returns the
 * external ids written.
 */
export function upsertDiscussionNotes(
  ctx: SyncContext,
  mr: GitlabMr,
  webOrigin: string,
  discussion: Record<string, unknown>,
  now: number,
): string[] {
  const notes = Array.isArray(discussion["notes"]) ? (discussion["notes"] as unknown[]) : [];
  const written: string[] = [];
  let firstId: number | undefined;
  for (const raw of notes) {
    const note = asRecord(raw);
    const noteId = note === undefined ? undefined : numberField(note, "id");
    if (note === undefined || noteId === undefined || note["system"] === true) continue;
    const inReplyTo = firstId;
    firstId ??= noteId;
    written.push(upsertNote(ctx, mr, webOrigin, { note, noteId, inReplyTo }, now));
  }
  return written;
}
