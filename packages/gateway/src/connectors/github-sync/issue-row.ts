// How a GitHub issue payload becomes an indexed `issue` row.

import type { SyncContext } from "../../sync/types.ts";
import { resolveGithubActorPersonId } from "../_lib/github/actor.ts";
import { githubIssueDepthMetadata, githubIssueExternalId } from "../github-issue-meta.ts";
import { recordReadAtMs, storedOfInstance } from "../github-stored-age.ts";
import { asRecord, numberField, stringField } from "../unknown-record.ts";
import { modifiedMsFromGithubTimestamps } from "./row-basics.ts";

// Declared here too: the index-lane census resolves a service name within one file only.
const SERVICE_ID = "github";

export function upsertFromIssue(
  ctx: SyncContext,
  repoFull: string,
  issue: Record<string, unknown>,
  now: number,
  /** The issue's own record, not a feed payload or a search hit (they look the same). */
  readByItself = false,
): void {
  const num = numberField(issue, "number");
  if (num === undefined) {
    return;
  }
  const title = stringField(issue, "title") ?? `Issue #${String(num)}`;
  const body = stringField(issue, "body");
  const htmlUrl = stringField(issue, "html_url");
  const modified = modifiedMsFromGithubTimestamps(issue, now);
  const user = asRecord(issue["user"]);
  const login = user === undefined ? undefined : stringField(user, "login");
  const authorId = resolveGithubActorPersonId(ctx.resolvePerson, user);
  const externalId = githubIssueExternalId(repoFull, num);
  const stored = storedOfInstance(ctx, externalId, htmlUrl);
  const meta: Record<string, unknown> = {
    number: num,
    repo: repoFull,
    state: stringField(issue, "state"),
    user: login,
    // meta_v, due_at_ms and milestone (Phase 10 MB1): the due-date depth, same key as Jira and Linear.
    ...githubIssueDepthMetadata(issue),
    record_read_at_ms: recordReadAtMs(stored, now, readByItself),
  };
  ctx.upsertItem({
    service: SERVICE_ID,
    type: "issue",
    externalId,
    title: title.length > 512 ? title.slice(0, 512) : title,
    body: body ?? "",
    url: htmlUrl ?? null,
    canonicalUrl: htmlUrl ?? null,
    modifiedAt: modified,
    authorId,
    metadata: meta,
    pinned: false,
    syncedAt: now,
  });
}
