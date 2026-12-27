// Stored open pull requests and issues that no event closed: the feed is the owner's own activity, about a
// day of it, so what somebody else merges or closes is never in it. Asked about again, a few each tick.

import { RateLimitError, type SyncContext, UnauthenticatedError } from "../../sync/types.ts";
import { isNotShownStatus, readGithubRecord } from "../github-record-read.ts";
import { issueDetailUrl, pullDetailUrl } from "../github-rest-support.ts";
import { numberField } from "../unknown-record.ts";
import { upsertFromIssue } from "./issue-row.ts";
import { upsertPr } from "./pr-row.ts";
import type { RecordRetryLater } from "./record-retry.ts";
import { type GithubBase, SERVICE_ID } from "./row-basics.ts";
import { noteRecordNotShown } from "./row-patch.ts";
import type { OpenRecheckCandidate } from "./stored-rows.ts";

export const MAX_OPEN_RECHECKS_PER_TICK = 5;

async function recheckOne(
  ctx: SyncContext,
  pat: string,
  base: GithubBase,
  c: OpenRecheckCandidate,
  retry: RecordRetryLater,
): Promise<void> {
  const now = Date.now();
  const urlOf = c.type === "pr" ? pullDetailUrl : issueDetailUrl;
  let answer: Awaited<ReturnType<typeof readGithubRecord>>;
  try {
    const url = urlOf(base.restRoot, c.repoFull, c.num);
    answer = await readGithubRecord(ctx, { url, pat, label: "open-item recheck" });
  } catch (err) {
    if (err instanceof RateLimitError || err instanceof UnauthenticatedError) throw err;
    retry.failed(base.webOrigin, c.externalId, now);
    return;
  }
  const { rec, status } = answer;
  if (rec === undefined && !isNotShownStatus(status)) {
    retry.failed(base.webOrigin, c.externalId, now);
    return;
  }
  if (rec === undefined) {
    noteRecordNotShown(ctx, c.externalId, now);
    return;
  }
  const num = numberField(rec, "number");
  if (num === undefined || (c.type === "pr" && num !== c.num)) {
    retry.failed(base.webOrigin, c.externalId, now); // not a record of this kind: no answer at all
  } else if (c.type === "pr") {
    upsertPr(ctx, c.repoFull, rec, now);
  } else if (num !== c.num || rec["pull_request"] !== undefined) {
    noteRecordNotShown(ctx, c.externalId, now); // a transferred issue answers with its new number
  } else {
    upsertFromIssue(ctx, c.repoFull, rec, now, true);
  }
}

/**
 * At most `MAX_OPEN_RECHECKS_PER_TICK` requests, each only if the shared limiter has a token to spare. A rate
 * limit ends the pass, not the tick (the limiter is already penalised); a 401 is thrown.
 */
export async function runOpenRecheckPass(
  ctx: SyncContext,
  pat: string,
  base: GithubBase,
  retry: RecordRetryLater,
): Promise<void> {
  const now = Date.now();
  const candidates = ctx.githubOpenRecheckCandidates(MAX_OPEN_RECHECKS_PER_TICK, base.webOrigin, {
    nowMs: now,
    skip: retry.waiting(base.webOrigin, now),
  });
  try {
    for (const c of candidates) {
      if (!(await ctx.rateLimiter.tryAcquire(SERVICE_ID))) return;
      await recheckOne(ctx, pat, base, c, retry);
    }
  } catch (err) {
    if (err instanceof UnauthenticatedError) throw err;
    ctx.logger.warn(
      { service: SERVICE_ID, err: String(err) },
      "open-item recheck stopped early (non-fatal)",
    );
  }
}
