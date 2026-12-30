/** The votes on a pull request as `reviewer_state` rows, one per person who voted. */

import { itemPrimaryKey } from "../../index/item-key.ts";
import type { SyncContext } from "../../sync/types.ts";
import { parseJsonObject } from "../../util/json-object.ts";
import { reconcileChildren } from "../_lib/review-pass.ts";
import { extractRecords, numberField, stringField } from "../unknown-record.ts";
import { personOf } from "./person.ts";
import type { ListedPr } from "./pull-request-row.ts";

// Declared here: the index-lane census resolves a service name within one file only.
const SERVICE_ID = "azure_devops";

type Raw = Record<string, unknown>;

/** 10 approved, 5 approved with suggestions, -5 waits for the author, -10 rejected, 0 no vote. */
function stateOf(reviewer: Raw): string | null {
  const vote = numberField(reviewer, "vote") ?? 0;
  if (vote === 0 || reviewer["isContainer"] === true) return null;
  return vote > 0 ? "approved" : "changes_requested";
}

function sameValues(before: Raw | null, meta: Raw): boolean {
  return before !== null && Object.entries(meta).every(([key, value]) => before[key] === value);
}

/** Writes the votes that changed and removes the ones that are gone; an entry that names no reviewers says nothing. */
export function storeReviews(ctx: SyncContext, raw: Raw, listed: ListedPr, now: number): void {
  if (!Array.isArray(raw["reviewers"])) return;
  const { ado_project_id, repo, number } = listed.meta;
  const parentItemId = itemPrimaryKey(SERVICE_ID, listed.externalId);
  const kept = new Set<string>();
  for (const reviewer of extractRecords(raw, "reviewers")) {
    const reviewerId = stringField(reviewer, "id") ?? "";
    const state = stateOf(reviewer);
    if (reviewerId === "" || state === null) continue;
    const externalId = `${listed.externalId}#reviewer-${reviewerId}`;
    kept.add(externalId);
    const id = itemPrimaryKey(SERVICE_ID, externalId);
    const before = parseJsonObject(ctx.itemMetadata(id));
    const name = stringField(reviewer, "displayName") ?? "";
    const metadata: Raw = {
      ado_project_id,
      repo,
      number,
      reviewer_id: reviewerId,
      state,
      ...(name === "" ? {} : { author_name: name }),
    };
    if (sameValues(before, metadata)) continue;
    const seenAt = before?.["state"] === state ? ctx.bodyFetchState(id)?.modifiedAt : undefined;
    ctx.upsertItem({
      service: SERVICE_ID,
      type: "reviewer_state",
      externalId,
      title: `Review state on ${String(repo)}!${String(number)}`,
      body: "",
      url: listed.url,
      canonicalUrl: listed.url,
      modifiedAt: seenAt ?? now,
      authorId: personOf(ctx, reviewer),
      metadata,
      parentItemId,
      pinned: false,
      syncedAt: now,
    });
  }
  reconcileChildren(ctx, parentItemId, kept, ["reviewer_state"]);
}
