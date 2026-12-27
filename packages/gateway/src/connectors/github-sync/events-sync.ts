// One scheduled tick: the events feed, then the passes that run whether or not it changed.

import { syncPassCursorSuccess } from "../../sync/pass-cursor-sync-result.ts";
import { type SyncContext, type SyncResult, UnauthenticatedError } from "../../sync/types.ts";
import {
  buildGithubEventHeaders,
  throwGithubRateLimitErrorIfApplicable,
} from "../github-rest-support.ts";
import { runGithubSidePasses } from "../github-side-passes.ts";
import { decodeCursor, encodeCursor } from "../github-sync-cursor.ts";
import { fetchSameOriginOnly } from "../same-origin-fetch.ts";
import { asRecord, stringField } from "../unknown-record.ts";
import {
  eventsUrlFor,
  GITHUB_EVENTS_PAGE_SIZE,
  parseGithubEventsPayload,
  processEvent,
} from "./events.ts";
import { runOpenRecheckPass } from "./open-recheck.ts";
import { runPrDetailEnrichmentBestEffort } from "./pr-enrich.ts";
import { RecordRetryLater } from "./record-retry.ts";
import { type GithubBase, SERVICE_ID } from "./row-basics.ts";
import { runSnapshotsAndReviews } from "./snapshots.ts";

async function fetchAuthenticatedLogin(
  ctx: SyncContext,
  pat: string,
  base: GithubBase,
): Promise<string> {
  await ctx.rateLimiter.acquire("github");
  const res = await fetchSameOriginOnly(`${base.restRoot}/user`, {
    headers: {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      Authorization: `Bearer ${pat}`,
    },
  });
  if (res.status === 401) {
    throw new UnauthenticatedError("GitHub /user: unauthorized (401)");
  }
  throwGithubRateLimitErrorIfApplicable(ctx, res, "/user");
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`GitHub /user ${String(res.status)}: ${text.slice(0, 200)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new TypeError("GitHub /user: invalid JSON");
  }
  const rec = asRecord(parsed);
  const login = rec === undefined ? undefined : stringField(rec, "login");
  if (login === undefined || login === "") {
    throw new Error("GitHub /user: response missing login");
  }
  return login;
}

export type GithubTickOptions = {
  readonly snapIntervalMs: number;
  readonly snapTimeoutMs?: number | undefined;
  /** Rows whose record could not be read lately; the syncable keeps one across its ticks. */
  readonly retry?: RecordRetryLater;
};

export async function syncGithubUserEvents(
  ctx: SyncContext,
  cursor: string | null,
  pat: string,
  t0: number,
  base: GithubBase,
  options: GithubTickOptions,
): Promise<SyncResult> {
  const { snapIntervalMs, snapTimeoutMs, retry = new RecordRetryLater() } = options;
  const prev = decodeCursor(cursor);
  let login = prev?.login ?? null;
  let etag = login === null ? null : (prev?.etag ?? null);
  let bytesTransferred = 0;

  if (login === null) {
    login = await fetchAuthenticatedLogin(ctx, pat, base);
    ctx.logger.info({ service: SERVICE_ID, login }, "Resolved GitHub authenticated user login");
    etag = null;
  }

  await ctx.rateLimiter.acquire("github");
  const headers = buildGithubEventHeaders(pat, etag);
  const res = await fetchSameOriginOnly(eventsUrlFor(base.restRoot, login), { headers });
  const text = await res.text();
  bytesTransferred += text.length;

  if (res.status === 304) {
    // I-3: the events feed did not change, but the enrichment backlog is independent of it —
    // run it here too so a quiet account still drains. The cursor/return shape below is
    // otherwise byte-identical to before this fix.
    await runPrDetailEnrichmentBestEffort(ctx, pat, Date.now(), base, retry);
    await runGithubSidePasses(ctx, pat, Date.now(), base);
    const tail304 = await runSnapshotsAndReviews(
      ctx,
      pat,
      base,
      prev,
      snapIntervalMs,
      snapTimeoutMs,
    );
    await runOpenRecheckPass(ctx, pat, base, retry);
    return syncPassCursorSuccess(
      t0,
      bytesTransferred,
      encodeCursor({ etag, login, ...tail304 }),
      0,
    );
  }

  if (res.status === 401) {
    throw new UnauthenticatedError("GitHub events: unauthorized (401)");
  }

  throwGithubRateLimitErrorIfApplicable(ctx, res, "events");

  if (!res.ok) {
    throw new Error(`GitHub events ${String(res.status)}: ${text.slice(0, 200)}`);
  }

  const parsed = parseGithubEventsPayload(text);
  const now = Date.now();
  let upserted = 0;
  // The feed is newest first and is served whole: oldest first here, so the newest fact is the last written.
  for (const item of parsed.toReversed()) {
    const ev = asRecord(item);
    if (ev === undefined) {
      continue;
    }
    if (processEvent(ctx, ev, now, base.webOrigin)) {
      upserted += 1;
    }
  }

  // One request per tick at per_page=100 (no pagination): a full page means the
  // window may have overflowed between syncs, and anything older is unreachable
  // from the events feed. Loss is silent by construction, so record it.
  if (parsed.length >= GITHUB_EVENTS_PAGE_SIZE) {
    ctx.logger.warn(
      { service: SERVICE_ID, events: parsed.length },
      "github events page was full; older events in this window may have been missed",
    );
  }

  // Best-effort detail enrichment for fallback-titled or stats-missing PRs (existing rows + this tick's events).
  await runPrDetailEnrichmentBestEffort(ctx, pat, now, base, retry);
  await runGithubSidePasses(ctx, pat, now, base);

  const tail = await runSnapshotsAndReviews(ctx, pat, base, prev, snapIntervalMs, snapTimeoutMs);
  await runOpenRecheckPass(ctx, pat, base, retry);
  const newEtag = res.headers.get("etag");
  const nextCursor = encodeCursor({ etag: newEtag, login, ...tail });

  return syncPassCursorSuccess(t0, bytesTransferred, nextCursor, upserted);
}
