// Writes that change only part of a stored GitHub row: what a trimmed feed event says for certain, and
// that GitHub did not show a record. Everything the row held before is written back with it.

import type { SyncContext } from "../../sync/types.ts";
import { githubPrExternalId, isGithubRepoFull } from "../_lib/github/ids.ts";
import { hasMadeUpDate, storedOfInstance } from "../github-stored-age.ts";
import { canonicalEpochMs, PR_META_VERSION } from "../pr-meta.ts";
import { asRecord, numberField, stringField } from "../unknown-record.ts";
import { NOT_SHOWN_RETRY_MS, type StoredGithubItem } from "./stored-rows.ts";

const SERVICE_ID = "github";

type Meta = Record<string, unknown>;

function without(meta: Meta, ...keys: readonly string[]): Meta {
  return Object.fromEntries(Object.entries(meta).filter(([k]) => !keys.includes(k)));
}

function writeBack(
  ctx: SyncContext,
  externalId: string,
  stored: StoredGithubItem,
  change: { metadata: Meta; modifiedAt: number; url?: string | null },
  now: number,
): void {
  ctx.upsertItem({
    service: SERVICE_ID,
    type: stored.type,
    externalId,
    title: stored.title,
    body: stored.body,
    bodyTruncated: !stored.bodyComplete,
    url: change.url ?? stored.url,
    canonicalUrl: change.url ?? stored.canonicalUrl,
    modifiedAt: change.modifiedAt,
    authorId: stored.authorId,
    metadata: change.metadata,
    pinned: stored.pinned,
    syncedAt: now,
  });
}

export type FeedEventFacts = {
  /** The event's `payload.action`; undefined for a review event, whose action is about the review. */
  readonly action: string | undefined;
  readonly createdAt: string | undefined;
  /** The instance the feed came from; null writes no link. */
  readonly webOrigin: string | null;
};

/** Whether a feed payload's pull request is the trimmed form: a number and API links, no facts. */
export function isTrimmedPr(pr: Meta): boolean {
  return stringField(pr, "title") === undefined && stringField(pr, "state") === undefined;
}

/**
 * The state or draft flag `action` establishes, on top of `meta`; the same object when it says nothing new.
 * A merged pull request stays merged. `closed` does not say whether it was merged (an older server may use
 * it for a merge), so `merged` goes. `state_raw` was the word of an older answer, so it goes with the state.
 */
function withAction(meta: Meta, action: string | undefined, atMs: number): Meta {
  if (action === "converted_to_draft" || action === "ready_for_review") {
    const draft = action === "converted_to_draft";
    // lane-census: scope=pr service=github
    return meta["draft"] === draft ? meta : { ...meta, draft };
  }
  // lane-census: scope=pr service=github
  const state = meta["state"];
  if (state === "merged") return meta;
  const base = without(meta, "state_raw", "merged", "merged_at");
  if (action === "merged") return { ...base, state: "merged", merged: true, merged_at: atMs };
  if (action === "closed") {
    return state === "closed" ? meta : { ...base, state: "closed" };
  }
  if (action === "opened" || action === "reopened") {
    return state === "open" ? meta : { ...base, state: "open", merged: false };
  }
  return meta;
}

/** Whether this event was already heard, or the stored record already includes it. */
function alreadyKnown(stored: StoredGithubItem, facts: FeedEventFacts, atMs: number): boolean {
  const seen = numberField(stored.metadata, "event_seen_ms");
  if (!hasMadeUpDate(stored)) {
    if (atMs < stored.modifiedAt) return true;
    // A state change moves the row's date to its own second: another event of that second is still heard.
    if (atMs === stored.modifiedAt && atMs !== seen) return true;
  }
  if (seen === undefined || atMs > seen) return false;
  // lane-census: scope=pr service=github
  const stillDue = stored.metadata["detail_due"] === true;
  if (atMs < seen || !stillDue) return true;
  return withAction(stored.metadata, facts.action, atMs) === stored.metadata;
}

function branchOf(pr: Meta): string | undefined {
  const head = asRecord(pr["head"]);
  return head === undefined ? undefined : stringField(head, "ref");
}

/**
 * Applies a trimmed pull request event (B92). It never erases a stored fact: it adds what the action says,
 * and `detail_due`, so the record is read once. `event_seen_ms` is GitHub's own clock: the feed is served
 * whole on every change, and an event already heard writes nothing and asks for nothing.
 */
export function applyTrimmedPrEvent(
  ctx: SyncContext,
  repoFull: string,
  pr: Meta,
  facts: FeedEventFacts,
  now: number,
): boolean {
  const num = numberField(pr, "number");
  const atMs = canonicalEpochMs(facts.createdAt);
  if (num === undefined || atMs === undefined || !isGithubRepoFull(repoFull)) return false;
  const externalId = githubPrExternalId(repoFull, num);
  const link =
    facts.webOrigin === null ? null : `${facts.webOrigin}/${repoFull}/pull/${String(num)}`;
  const branch = branchOf(pr);
  const stored = storedOfInstance(ctx, externalId, link);
  if (stored !== null && alreadyKnown(stored, facts, atMs)) return false;
  const before: Meta = stored?.metadata ?? {
    draft: false,
    repo: repoFull,
    number: num,
    meta_v: PR_META_VERSION,
  };
  const said = withAction(before, facts.action, atMs);
  const metadata: Meta = {
    ...(branch === undefined ? {} : { branch }),
    ...without(said, "not_found_at_ms", "not_shown"),
    event_seen_ms: atMs,
    detail_due: true,
  };
  const base: StoredGithubItem = stored ?? {
    type: "pr",
    title: `PR #${String(num)}`,
    body: "",
    bodyComplete: false,
    url: null,
    canonicalUrl: null,
    modifiedAt: atMs,
    syncedAt: now,
    authorId: null,
    pinned: false,
    metadata: before,
  };
  const moves = said !== before || hasMadeUpDate(base);
  const url = base.url === null || base.url === "" ? link : undefined;
  writeBack(
    ctx,
    externalId,
    base,
    { metadata, modifiedAt: moves ? atMs : base.modifiedAt, ...(url === undefined ? {} : { url }) },
    now,
  );
  return true;
}

/**
 * GitHub answered that the record is not there, or not shown to this token. The first answer is only noted.
 * The same answer a day later ends the row's open state: `unknown`, which claims neither open, closed nor
 * merged. Nothing is deleted: a token that lost access gets the same answer. An event that mentions the
 * record, or a whole record, clears both marks.
 */
export function noteRecordNotShown(ctx: SyncContext, externalId: string, now: number): void {
  const stored = ctx.storedGithubItem(externalId);
  if (stored === null) return;
  const first = numberField(stored.metadata, "not_found_at_ms");
  const again = first !== undefined && now - first >= NOT_SHOWN_RETRY_MS;
  let metadata: Meta = { ...stored.metadata, not_found_at_ms: now, record_read_at_ms: now };
  if (again) {
    metadata = { ...without(metadata, "detail_due"), not_shown: true };
    // lane-census: scope=pr,issue service=github
    const state = metadata["state"];
    if (state === undefined || state === "open") {
      metadata = { ...without(metadata, "merged", "state_raw"), state: "unknown" };
    }
  }
  // A made-up date stays recognisable: it keeps equalling the sync time.
  const modifiedAt = hasMadeUpDate(stored) ? now : stored.modifiedAt;
  writeBack(ctx, externalId, stored, { metadata, modifiedAt }, now);
}
