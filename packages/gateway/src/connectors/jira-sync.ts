import { syncPassCursorSuccess } from "../sync/pass-cursor-sync-result.ts";
import { type Syncable, type SyncContext, type SyncResult, syncNoopResult } from "../sync/types.ts";
import { asRecord, stringField } from "./atlassian-api-sync-helpers.ts";
import { type JiraVaultCreds, loadJiraVaultCreds, SERVICE_ID } from "./jira-sync/base.ts";
import { decodeCursor, encodeCursor } from "./jira-sync/cursor.ts";
import { fetchOneIssue } from "./jira-sync/fetch-one.ts";
import { jiraIndexOneIssue } from "./jira-sync/issue-row.ts";
import {
  jiraFetchSearchPage,
  jiraFloorMs,
  jiraJqlFromCursor,
  jiraNextPageToken,
} from "./jira-sync/search.ts";
import {
  type JiraSyncableOptions,
  jiraAlertsIfDue,
  jiraOncallIfDue,
  jiraSnapshotIfDue,
} from "./jira-sync/side-passes.ts";

export {
  JIRA_BROWSE_URL_RE,
  jiraConfiguredBaseUrl,
  jiraFetchOneUrlIsSupported,
  jiraUrlMatchesConfiguredBase,
} from "./jira-sync/fetch-one.ts";
export { JIRA_SNAPSHOT_JQL, type JiraSyncableOptions } from "./jira-sync/side-passes.ts";

function isoToJqlExclusiveFloor(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) {
    return "1970/01/01 00:00";
  }
  d.setUTCSeconds(d.getUTCSeconds() + 1);
  const y = d.getUTCFullYear();
  const mo = String(d.getUTCMonth() + 1).padStart(2, "0");
  const da = String(d.getUTCDate()).padStart(2, "0");
  const h = String(d.getUTCHours()).padStart(2, "0");
  const mi = String(d.getUTCMinutes()).padStart(2, "0");
  return `${String(y)}/${mo}/${da} ${h}:${mi}`;
}

/** True for an issue last updated before the floor: the search reaches further back than it needs to. */
function isBeforeFloor(issue: Record<string, unknown>, floorMs: number | undefined): boolean {
  if (floorMs === undefined) return false;
  const updated = Date.parse(stringField(asRecord(issue["fields"]) ?? {}, "updated") ?? "");
  return updated < floorMs;
}

/** Reads every page of `jql` and indexes each issue; `maxUpdatedIso` is empty when none had an `updated`. A failing request throws. */
async function jiraSyncIssues(
  ctx: SyncContext,
  creds: JiraVaultCreds,
  jql: string,
  syncTime: number,
  floorMs: number | undefined,
): Promise<{ upserted: number; bytesTransferred: number; maxUpdatedIso: string }> {
  const maxUpdatedIso = { value: "" };
  let token: string | undefined;
  let upserted = 0;
  let bytesTransferred = 0;
  do {
    const fetched = await jiraFetchSearchPage({
      ctx,
      creds,
      jql,
      ...(token === undefined ? {} : { nextPageToken: token }),
      pageSize: 50,
    });
    bytesTransferred += fetched.text.length;
    for (const issue of fetched.issues) {
      const row = asRecord(issue);
      if (row === undefined || isBeforeFloor(row, floorMs)) continue;
      const { baseUrl } = creds;
      if (jiraIndexOneIssue({ ctx, issue: row, syncTime, baseUrl, maxUpdatedIso })) upserted += 1;
    }
    token = jiraNextPageToken(fetched, token);
  } while (token !== undefined);
  return { upserted, bytesTransferred, maxUpdatedIso: maxUpdatedIso.value };
}

export function createJiraSyncable(options: JiraSyncableOptions): Syncable {
  const initialSyncDepthDays = 30;
  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: 60 * 1000,
    initialSyncDepthDays,
    fetchOne: fetchOneIssue,
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      await options.ensureJiraMcpRunning();
      const creds = await loadJiraVaultCreds(ctx);
      if (creds === null) {
        return syncNoopResult(cursor, t0);
      }

      const prev = decodeCursor(cursor);

      await ctx.rateLimiter.acquire("jira");

      const syncTime = Date.now();
      const jql = jiraJqlFromCursor(prev, initialSyncDepthDays, ctx.historyFloorMs, syncTime);
      const pass = await jiraSyncIssues(ctx, creds, jql, syncTime, jiraFloorMs(prev));

      const nextFloor =
        pass.maxUpdatedIso === ""
          ? (prev?.floorJql ?? null)
          : isoToJqlExclusiveFloor(pass.maxUpdatedIso);
      const snapAt = await jiraSnapshotIfDue(ctx, creds, prev?.snapAt, syncTime, options);
      const oncall = await jiraOncallIfDue(ctx, creds, prev ?? {});
      // The alert pass reuses a cloud id the shift pass resolved in this run, and owns only its own keys.
      const alerts = await jiraAlertsIfDue(ctx, creds, { ...prev, ...oncall });
      const nextCursor = encodeCursor({
        v: 1,
        floorJql: nextFloor,
        ...(snapAt === undefined ? {} : { snapAt }),
        ...oncall,
        ...alerts,
      });

      return syncPassCursorSuccess(t0, pass.bytesTransferred, nextCursor, pass.upserted);
    },
  };
}
