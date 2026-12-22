// The Jira search request: its JQL floor, one page, and the next page token.

import {
  RateLimitError,
  retryAfterDateFromHeader,
  type SyncContext,
  UnauthenticatedError,
} from "../../sync/types.ts";
import { asRecord, basicAuthHeader } from "../atlassian-api-sync-helpers.ts";
import type { JiraVaultCreds } from "./base.ts";
import type { JiraSyncCursorV1 } from "./cursor.ts";

/**
 * `POST /rest/api/3/search/jql` (the enhanced JQL search; the old `/rest/api/3/search` answers
 * 410 Gone). It pages by `nextPageToken`, null on the last page, and has no `startAt` or `total`.
 */
type SearchEnvelope = {
  issues?: ReadonlyArray<Record<string, unknown>>;
  nextPageToken?: string | null;
  isLast?: boolean;
};

/** `historyFloorMs` (epoch ms) as a JQL-comparable `yyyy/MM/dd HH:mm` literal. */
function jqlFloorFromMs(ms: number): string {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const mo = String(d.getUTCMonth() + 1).padStart(2, "0");
  const da = String(d.getUTCDate()).padStart(2, "0");
  const h = String(d.getUTCHours()).padStart(2, "0");
  const mi = String(d.getUTCMinutes()).padStart(2, "0");
  return `${String(y)}/${mo}/${da} ${h}:${mi}`;
}

/**
 * Honors `SyncContext.historyFloorMs` (opt-in, see `sync/types.ts`) on a COLD
 * START only — an existing cursor is always more recent.
 */
export function jiraJqlFromCursor(
  prev: JiraSyncCursorV1 | null,
  initialSyncDepthDays: number,
  historyFloorMs: number | undefined,
): string {
  const hasFloor = prev?.floorJql !== null && prev?.floorJql !== undefined && prev.floorJql !== "";
  let jqlBase: string;
  if (hasFloor) {
    jqlBase = `updated > "${prev.floorJql}"`;
  } else if (historyFloorMs !== undefined && Number.isFinite(historyFloorMs)) {
    jqlBase = `updated >= "${jqlFloorFromMs(historyFloorMs)}"`;
  } else {
    jqlBase = `updated >= -${String(initialSyncDepthDays)}d`;
  }
  return `${jqlBase} ORDER BY updated ASC`;
}

type JiraSearchPage = {
  issues: ReadonlyArray<Record<string, unknown>>;
  /** The token for the next page, or undefined when this page is the last. */
  next: string | undefined;
  text: string;
};

export async function jiraFetchSearchPage(p: {
  ctx: SyncContext;
  creds: JiraVaultCreds;
  jql: string;
  /** Absent for the first page. */
  nextPageToken?: string;
  pageSize: number;
  /** Bounds the request and its body read; the incremental search passes none. */
  signal?: AbortSignal;
}): Promise<JiraSearchPage> {
  const { ctx, creds, jql, nextPageToken, pageSize, signal } = p;
  const body = JSON.stringify({
    jql,
    ...(nextPageToken === undefined ? {} : { nextPageToken }),
    maxResults: pageSize,
    fields: [
      "summary",
      "description",
      "updated",
      "issuetype",
      "status",
      "creator",
      "created",
      "resolutiondate",
      "parent",
      "duedate",
    ],
  });
  const res = await fetch(`${creds.baseUrl}/rest/api/3/search/jql`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Authorization: basicAuthHeader(creds.email, creds.token),
    },
    body,
    ...(signal === undefined ? {} : { signal }),
  });
  const text = await res.text();

  if (res.status === 429) {
    const retryAt = retryAfterDateFromHeader(res.headers.get("retry-after"), 60);
    const ms = Math.max(1000, retryAt.getTime() - Date.now());
    ctx.rateLimiter.penalise("jira", ms);
    throw new RateLimitError(retryAt, "Jira sync: rate limited");
  }
  if (res.status === 401 || res.status === 403) {
    throw new UnauthenticatedError(`Jira sync HTTP ${String(res.status)}: ${text.slice(0, 200)}`);
  }
  if (!res.ok) {
    throw new Error(`Jira sync HTTP ${String(res.status)}: ${text.slice(0, 200)}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new Error("Jira sync: invalid JSON");
  }
  const envelope = asRecord(parsed) as SearchEnvelope | undefined;
  const issues = envelope?.issues;
  if (issues === undefined || !Array.isArray(issues)) {
    throw new Error("Jira sync: missing issues array");
  }
  const token = envelope?.nextPageToken;
  const next =
    envelope?.isLast === true || typeof token !== "string" || token === "" ? undefined : token;
  return { issues, next, text };
}

/**
 * The token to fetch next, or undefined to stop: on an empty page, on the last page, and on a
 * token equal to the one just used, which would otherwise page forever.
 */
export function jiraNextPageToken(
  page: Pick<JiraSearchPage, "issues" | "next">,
  used: string | undefined,
): string | undefined {
  if (page.issues.length === 0 || page.next === used) {
    return undefined;
  }
  return page.next;
}
