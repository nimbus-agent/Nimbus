// How one Jenkins build becomes an indexed `ci_run` row.

import { clampSyncTitle } from "../../sync/pass-cursor-sync-result.ts";
import type { SyncContext } from "../../sync/types.ts";
import { buildCiRunMetadata, normalizeJenkinsResult } from "../ci-run-meta.ts";
import { storedRunIsUnfinished } from "../ci-run-refresh.ts";
import { asRecord, numberField, stringField } from "../unknown-record.ts";

// Declared here too: the index-lane census resolves a service name within one file only.
const SERVICE_ID = "jenkins";

function buildTitle(
  jobFullName: string,
  num: number,
  result: string | undefined,
  building: boolean,
): string {
  let suffix = "";
  if (result !== undefined && result !== "") {
    suffix = ` — ${result}`;
  } else if (building) {
    suffix = " (running)";
  }
  return `${jobFullName} #${String(num)}${suffix}`;
}

/**
 * The `<jobFullName>#<num>` external-id shape shared by `upsertJenkinsBuildRowIfNew` and
 * `fetchOne`. Both MUST derive this from the same source so the id `fetchOne` returns can never
 * diverge from the id the row was actually written under.
 */
export function jenkinsBuildExternalId(jobFullName: string, num: number): string {
  return `${jobFullName}#${String(num)}`;
}

/**
 * The full `ci_run` metadata for one Jenkins build. `workflow_name` is the job's `fullName`
 * VERBATIM, folder slashes included, so DORA/preflight URN matching on `jobName` stays exact.
 * Jenkins supplies no branch, repo or sha; those canonical keys are omitted, and readers that need
 * them disclose Jenkins as "cannot evaluate" (PR A2).
 */
export function jenkinsBuildMetadata(
  jobFullName: string,
  build: Record<string, unknown>,
): Record<string, unknown> {
  const result = stringField(build, "result");
  const building = build["building"] === true;
  const raw: Record<string, unknown> = {
    jobName: jobFullName,
    buildNumber: numberField(build, "number") ?? null,
    result: result ?? null,
    building,
    duration_ms: numberField(build, "duration") ?? null,
  };
  return buildCiRunMetadata(raw, {
    conclusion: normalizeJenkinsResult(result, building),
    conclusionRaw: result,
    workflowName: jobFullName,
  });
}

export function upsertJenkinsBuildRowIfNew(
  ctx: SyncContext,
  job: { fullName: string; url?: string },
  br: unknown,
  lastSeen: number,
  floorMs: number,
  now: number,
  /**
   * The exact, unencoded browser URL a caller is fetching-one-by, when there is one. Used
   * VERBATIM for both `url` and `canonicalUrl`, ahead of BOTH the build response's own `url`
   * field AND `job.url` — mirrors `_lib/gitlab/events.ts`'s `GitlabEventUpsertFields.webUrl`
   * exactly.
   *
   * MUST be sourced from the CALLER's own URL, never from anything remote-supplied: the build
   * response's `url` and `job.url` (built from the Vault-stored `jenkins.base_url`) can both
   * diverge from the URL the caller actually used — a misconfigured `base_url`
   * (`http://localhost:8080/` while the instance is really reached at `https://ci.example.com`)
   * would otherwise write a cleartext-localhost `resolve_key` the caller's real URL can never
   * match. The periodic sync has no caller URL, so `webUrl` stays undefined there and its rows
   * are byte-identical to before this fix.
   */
  webUrl?: string,
): { upserted: boolean; num: number } | null {
  const b = asRecord(br);
  if (b === undefined) {
    return null;
  }
  const num = numberField(b, "number");
  if (num === undefined) {
    return null;
  }
  const externalId = jenkinsBuildExternalId(job.fullName, num);
  if (num <= lastSeen && !storedRunIsUnfinished(ctx.itemMetadata, SERVICE_ID, externalId)) {
    return null;
  }
  const ts = numberField(b, "timestamp");
  const modifiedAt = ts !== undefined && Number.isFinite(ts) ? Math.floor(ts) : now;
  if (modifiedAt < floorMs) {
    return null;
  }
  const result = stringField(b, "result");
  const building = b["building"] === true;
  const url = webUrl ?? stringField(b, "url") ?? job.url ?? null;
  const titleRaw = buildTitle(job.fullName, num, result, building);
  ctx.upsertItem({
    service: SERVICE_ID,
    type: "ci_run",
    externalId,
    title: clampSyncTitle(titleRaw),
    bodyPreview: "",
    url,
    canonicalUrl: url,
    modifiedAt,
    authorId: null,
    metadata: jenkinsBuildMetadata(job.fullName, b),
    pinned: false,
    syncedAt: now,
  });
  return { upserted: true, num };
}
