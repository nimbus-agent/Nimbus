import { itemPrimaryKey } from "../../../index/item-key.ts";
import { plainTextFromHtml } from "../../../string/html-plain-text.ts";
import type { SyncContext } from "../../../sync/types.ts";
import { buildPrMetadata, canonicalEpochMs, normalizeBitbucketPrState } from "../../pr-meta.ts";
import { asRecord, numberField, stringField } from "../../unknown-record.ts";

/**
 * Bitbucket's `pr` row write, shared by the periodic sync (`bitbucket-sync.ts`) and the review pass
 * (`review-pass.ts`). Moved out of `bitbucket-sync.ts`, which is at its size baseline.
 */

const SERVICE_ID = "bitbucket";

function htmlHref(rec: Record<string, unknown>): string | null {
  const links = asRecord(rec["links"]);
  if (links === undefined) {
    return null;
  }
  const html = asRecord(links["html"]);
  if (html === undefined) {
    return null;
  }
  return stringField(html, "href") ?? null;
}

export function normalizeBitbucketUserUuid(raw: string): string {
  return raw
    .replaceAll(/^\{|\}$/g, "")
    .trim()
    .toLowerCase();
}

/**
 * The `<repoFull>#<id>` external-id shape shared by `upsertFromPullRequest` and `fetchOne`. Both
 * MUST derive this from the same source — the API response's own `id` field — so the id
 * `fetchOne` returns can never diverge from the id the row was actually written under (e.g. a
 * caller URL's `/pull-requests/007` vs. the API's normalized `id: 7`).
 */
export function bitbucketPrExternalId(repoFull: string, id: number): string {
  return `${repoFull}#${String(id)}`;
}

function prSourceBranch(pr: Record<string, unknown>): string | undefined {
  const branch = asRecord(asRecord(pr["source"])?.["branch"]);
  return branch === undefined ? undefined : stringField(branch, "name");
}

/**
 * The full `pr` metadata for one Bitbucket pull request. Bitbucket's PR resource carries no merge
 * timestamp (`updated_on` is the last change of any kind, not the merge), so `merged_at` is never
 * written and readers disclose Bitbucket where they need it (PR A2).
 */
export function bitbucketPrMetadata(
  repoFull: string,
  pr: Record<string, unknown>,
  authorDisplayName: string | undefined,
): Record<string, unknown> {
  const rawState = stringField(pr, "state");
  return buildPrMetadata(
    { id: numberField(pr, "id"), author: authorDisplayName },
    {
      state: normalizeBitbucketPrState(rawState),
      stateRaw: rawState,
      openedAtMs: canonicalEpochMs(stringField(pr, "created_on")),
      repo: repoFull,
      number: numberField(pr, "id"),
      branch: prSourceBranch(pr),
    },
  );
}

/**
 * The upsert replaces the whole metadata object, so a response with no `source.branch` would erase
 * the branch already indexed. Carry it forward, as GitLab's rows do.
 */
// lane-census: scope=pr service=bitbucket
export function withStoredBranch(
  ctx: SyncContext,
  externalId: string,
  meta: Record<string, unknown>,
): Record<string, unknown> {
  if (meta["branch"] !== undefined) {
    return meta;
  }
  const json = ctx.itemMetadata(itemPrimaryKey(SERVICE_ID, externalId));
  if (json === null) {
    return meta;
  }
  let stored: unknown;
  try {
    stored = JSON.parse(json) as unknown;
  } catch {
    return meta;
  }
  const branch = asRecord(stored)?.["branch"];
  return typeof branch === "string" && branch !== "" ? { ...meta, branch } : meta;
}

export function upsertFromPullRequest(
  ctx: SyncContext,
  repoFull: string,
  pr: Record<string, unknown>,
  now: number,
  /**
   * The exact, unencoded browser URL a caller is fetching-one-by, when there is one. Used
   * VERBATIM for both `url` and `canonicalUrl` in place of the API's own `links.html.href` —
   * mirrors `_lib/gitlab/events.ts`'s `GitlabEventUpsertFields.webUrl` exactly.
   *
   * MUST be sourced from the CALLER's own URL, never from anything the API response says: the
   * response's `links.html.href` can legitimately differ from the caller's URL after a repo
   * rename, or be absent entirely, either of which would otherwise leave `resolve_key` wrong or
   * NULL. The periodic sync has no caller URL, so `webUrl` stays undefined there and its rows
   * are byte-identical to before this fix.
   */
  webUrl?: string,
): boolean {
  const id = numberField(pr, "id");
  if (id === undefined) {
    return false;
  }
  const title = stringField(pr, "title") ?? `PR #${String(id)}`;
  const desc = stringField(pr, "description") ?? "";
  const updatedOn = stringField(pr, "updated_on");
  const modified = updatedOn === undefined ? now : Date.parse(updatedOn);
  const url = webUrl ?? htmlHref(pr);
  const author = asRecord(pr["author"]);
  const displayName = author === undefined ? undefined : stringField(author, "display_name");
  const uuidRaw = author === undefined ? undefined : stringField(author, "uuid");
  const bbUuid =
    uuidRaw !== undefined && uuidRaw !== "" ? normalizeBitbucketUserUuid(uuidRaw) : undefined;
  const authorId =
    bbUuid !== undefined && bbUuid !== ""
      ? ctx.resolvePerson({
          bitbucketUuid: bbUuid,
          displayName: displayName ?? bbUuid,
        })
      : null;
  const externalId = bitbucketPrExternalId(repoFull, id);
  const meta = withStoredBranch(ctx, externalId, bitbucketPrMetadata(repoFull, pr, displayName));
  ctx.upsertItem({
    service: SERVICE_ID,
    type: "pr",
    externalId,
    title: title.length > 512 ? title.slice(0, 512) : title,
    body: plainTextFromHtml(desc),
    url,
    canonicalUrl: url,
    modifiedAt: Number.isFinite(modified) ? modified : now,
    authorId,
    metadata: meta,
    pinned: false,
    syncedAt: now,
  });
  return true;
}
