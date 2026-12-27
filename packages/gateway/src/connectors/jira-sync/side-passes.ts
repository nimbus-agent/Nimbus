// The passes that ride along with a Jira sync: the open-work snapshot, on-call shifts and alerts.

import type { SyncContext } from "../../sync/types.ts";
import {
  applySnapshot,
  type SnapshotFetch,
  snapshotDue,
  snapshotIntervalMs,
} from "../_lib/work-snapshot-run.ts";
import { asRecord } from "../atlassian-api-sync-helpers.ts";
import {
  JSM_ALERT_REFRESH_INTERVAL_MS,
  type JsmAlertCursorFields,
  runJsmAlerts,
} from "../jsm-alerts.ts";
import { type JsmCursorFields, runJsmOncall } from "../jsm-oncall.ts";
import { ONCALL_REFRESH_INTERVAL_MS } from "../oncall-shift-items.ts";
import { type JiraVaultCreds, SERVICE_ID } from "./base.ts";
import { pickAlertFields, pickOncallFields } from "./cursor.ts";
import { jiraIndexIssueKey } from "./issue-row.ts";
import { jiraFetchSearchPage, jiraNextPageToken } from "./search.ts";

/** The authenticated user's open Jira work, most urgent (earliest due) first. */
export const JIRA_SNAPSHOT_JQL =
  "assignee = currentUser() AND statusCategory != Done ORDER BY duedate ASC";
const JIRA_SNAPSHOT_PAGE_SIZE = 100;
const JIRA_SNAPSHOT_MAX_PAGES = 3;

/**
 * Pages "my open work" (at most 3 x 100) and indexes every member. A failing request throws, which
 * `applySnapshot` turns into a kept snapshot; more than the cap reported is `capped`, not partial.
 */
async function jiraSnapshotAssigned(
  ctx: SyncContext,
  creds: JiraVaultCreds,
  syncTime: number,
  signal: AbortSignal,
): Promise<SnapshotFetch> {
  const keys: string[] = [];
  let token: string | undefined;
  for (let page = 0; page < JIRA_SNAPSHOT_MAX_PAGES; page += 1) {
    await ctx.rateLimiter.acquire("jira");
    const fetched = await jiraFetchSearchPage({
      ctx,
      creds,
      jql: JIRA_SNAPSHOT_JQL,
      ...(token === undefined ? {} : { nextPageToken: token }),
      pageSize: JIRA_SNAPSHOT_PAGE_SIZE,
      signal,
    });
    const { issues } = fetched;
    ctx.writeBatch(() => {
      for (const issue of issues) {
        const row = asRecord(issue);
        if (row === undefined) continue;
        const key = jiraIndexIssueKey({
          ctx,
          issue: row,
          syncTime,
          baseUrl: creds.baseUrl,
          maxUpdatedIso: { value: "" },
        });
        if (key !== undefined) keys.push(key);
      }
    });
    token = jiraNextPageToken(fetched, token);
    if (token === undefined) {
      return { kind: "complete", externalIds: keys, capped: false };
    }
  }
  // The enhanced search reports no total, so a capped snapshot says only that more exist.
  return { kind: "complete", externalIds: keys, capped: true };
}

export type JiraSyncableOptions = {
  ensureJiraMcpRunning: () => Promise<void>;
  /** `[briefing] snapshot_interval_minutes`, read per sync so an edit applies without a restart. */
  snapshotIntervalMinutes?: () => number;
  /** Deadline of one snapshot attempt; absent is `SNAPSHOT_FETCH_TIMEOUT_MS` (tests inject a short one). */
  snapshotTimeoutMs?: number;
};

/** Runs the snapshot when due; returns the cursor's new `snapAt` (an ATTEMPT, so a failing provider retries once per interval). */
export async function jiraSnapshotIfDue(
  ctx: SyncContext,
  creds: JiraVaultCreds,
  prevSnapAt: number | undefined,
  syncTime: number,
  options: JiraSyncableOptions,
): Promise<number | undefined> {
  const now = Date.now();
  const interval = snapshotIntervalMs(options.snapshotIntervalMinutes?.());
  if (!snapshotDue(prevSnapAt ?? null, now, interval, ctx.forced)) return prevSnapAt;
  await applySnapshot(
    ctx,
    SERVICE_ID,
    "assigned",
    (signal) => jiraSnapshotAssigned(ctx, creds, syncTime, signal),
    options.snapshotTimeoutMs,
  );
  return now;
}

/**
 * Runs the JSM Operations on-call refresh when due and returns the cursor's on-call fields. Due = forced
 * by the owner, never attempted (or the clock moved back) or 15 minutes since the last ATTEMPT, and not inside an `ocUntil`
 * backoff. Never throws: the issue sync that already ran must not fail because this step did.
 */
export async function jiraOncallIfDue(
  ctx: SyncContext,
  creds: JiraVaultCreds,
  prev: JsmCursorFields,
): Promise<JsmCursorFields> {
  const now = Date.now();
  // A backoff further out than the 6 h we ever set is a corrupted cursor value and is ignored.
  if (prev.ocUntil !== undefined && prev.ocUntil > now && prev.ocUntil - now <= 6 * 3_600_000) {
    return pickOncallFields(prev);
  }
  if (!snapshotDue(prev.ocAt ?? null, now, ONCALL_REFRESH_INTERVAL_MS, ctx.forced)) {
    return pickOncallFields(prev);
  }
  try {
    return (await runJsmOncall(ctx, creds, prev, now)).fields;
  } catch (err) {
    ctx.logger.warn({ serviceId: SERVICE_ID, err }, "jsm oncall refresh failed");
    return { ...pickOncallFields(prev), ocAt: now };
  }
}

/**
 * Runs the JSM Operations ALERT pass when due and returns the cursor's alert fields (and `cid`/`cidSite` when
 * this pass resolved them). Due = never attempted (or the clock moved back) or 5 minutes since the last
 * ATTEMPT, and not inside an `alUntil` backoff. `prev` carries the cloud id the shift pass just resolved in
 * this same run. Never throws: the issue sync that already ran must not fail because this step did.
 */
export async function jiraAlertsIfDue(
  ctx: SyncContext,
  creds: JiraVaultCreds,
  prev: JsmCursorFields & JsmAlertCursorFields,
): Promise<JsmCursorFields & JsmAlertCursorFields> {
  const now = Date.now();
  const own = pickAlertFields(prev);
  if (prev.alUntil !== undefined && prev.alUntil > now && prev.alUntil - now <= 6 * 3_600_000) {
    return own;
  }
  if (!snapshotDue(prev.alAt ?? null, now, JSM_ALERT_REFRESH_INTERVAL_MS, ctx.forced)) return own;
  try {
    return (await runJsmAlerts(ctx, creds, prev, now)).fields;
  } catch (err) {
    ctx.logger.warn({ serviceId: SERVICE_ID, err }, "jsm alerts refresh failed");
    return { ...own, alAt: now };
  }
}
