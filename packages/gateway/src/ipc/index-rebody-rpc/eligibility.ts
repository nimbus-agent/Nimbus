/** Which connectors a `rebody` can recover rows for: the metadata-depth targets and the services that store whole bodies. */

import { GIT_COMMIT_META_VERSION } from "../../connectors/git-commit-meta.ts";
import { OUTLOOK_MAIL_META_VERSION } from "../../connectors/outlook-mail-meta.ts";
import { PAGERDUTY_INCIDENT_META_VERSION } from "../../connectors/pagerduty-attribution.ts";
import { PR_EMITTED_KEYS, PR_META_VERSION } from "../../connectors/pr-meta.ts";
import { TICKET_META_VERSION } from "../../connectors/ticket-depth.ts";
import { TRACKERS } from "../../trackers/registry.ts";

export type RebodyMetaTarget = {
  readonly service: string;
  /** Absent = every item type of the service must carry the version. */
  readonly type?: string;
  readonly requiredMetaVersion: number;
};

/**
 * Rows that must carry at least `requiredMetaVersion` in `metadata.meta_v` to count as fully
 * recovered — the SECOND eligibility reason beside `body_complete = 0`. Type-scoped where a service
 * writes several item types and only one carries the contract (`github`/`gitlab` also write
 * `issue` rows, which would otherwise stay eligible forever).
 *
 * A future metadata-depth bump for any item type (`issue`, `incident`, `message`...) adds an entry
 * HERE; it does not add a mechanism or touch the RPC dispatch.
 */
export const REBODY_META_TARGETS: readonly RebodyMetaTarget[] = [
  // The trackers whose old rows a resync can reach (`rebody` in `trackers/registry.ts`).
  ...TRACKERS.filter((t) => t.rebody).map((t) => ({
    service: t.service,
    // A tracker that holds code too writes rows without a version (reviews), which would stay due for ever.
    ...(Object.hasOwn(PR_EMITTED_KEYS, t.service) ? { type: "issue" } : {}),
    requiredMetaVersion: TICKET_META_VERSION,
  })),
  // Incidents indexed before Spec B carry no actor emails. The data was never
  // fetched, so unlike Sentry this is not recoverable from stored rows —
  // it needs a re-fetch.
  { service: "pagerduty", requiredMetaVersion: PAGERDUTY_INCIDENT_META_VERSION },
  // `ci_run` is deliberately NOT listed. The CI syncs fetch only the most recent runs (GitHub
  // Actions `per_page=30` with no paging, Jenkins `{0,25}`), so rebody can never bring an older
  // `ci_run` row to the current `meta_v`: listing it would keep `pendingMeta` non-zero forever and
  // make every no-argument `nimbus index rebody` re-run outbound resyncs for no gain. Old CI rows
  // age out of the DORA/preflight windows on their own.
  { service: "github", type: "pr", requiredMetaVersion: PR_META_VERSION },
  { service: "bitbucket", type: "pr", requiredMetaVersion: PR_META_VERSION },
  { service: "gitlab", type: "pr", requiredMetaVersion: PR_META_VERSION },
  { service: "azure_devops", type: "pr", requiredMetaVersion: PR_META_VERSION },
  { service: "filesystem", type: "git_commit", requiredMetaVersion: GIT_COMMIT_META_VERSION },
  // Outlook mail written before `is_read` (Phase 10 MB1). Type-scoped because `outlook` also writes
  // `event` rows from MB2b on. Satisfiable: `rebody` clears the outlook cursor and the
  // `nimbus-outl3:` reset re-lists the mailbox, re-writing every row with the field (a message the
  // delta never returns again stays pending, the same bound as the ticket targets).
  { service: "outlook", type: "email", requiredMetaVersion: OUTLOOK_MAIL_META_VERSION },
  // Two Phase 10 MB1 depth versions are deliberately NOT listed, for the reason `ci_run` is not:
  // a registered target nothing can satisfy keeps `pendingMeta` non-zero forever and makes every
  // no-argument `nimbus index rebody` re-run an outbound resync for no gain.
  //  - `github` / `issue` (GITHUB_ISSUE_META_VERSION): the only writers of an issue row are the
  //    events feed, which has no issue list (an old row can never be re-walked to the new version),
  //    and the open-work snapshot, which refreshes its own members within one interval. A missing
  //    `due_at_ms` therefore reads as "no due date known".
  //  - `apple` / `event` (EVENT_META_VERSION): `apple-sync.ts` re-fetches the whole CalDAV window on
  //    EVERY pass, so every event in the window reaches the new version within one sync; an event
  //    older than the window can never be re-walked, and `rebody` would clear the apple cursor,
  //    which is the IMAP mail cursor, and re-walk the mailbox for nothing.
  //  - `google_calendar` / `event` and `outlook` / `event` (MB2b: GOOGLE_CALENDAR_EVENT_META_VERSION,
  //    OUTLOOK_EVENT_META_VERSION): each sync re-writes the whole window at every (re)anchor, so a
  //    live event reaches the version within one re-anchor period and an older one can never be
  //    re-walked.
];

/**
 * Item types (`service:type`, same convention as `embedding/routing.ts`) whose writer passes
 * `body:` (the declared-full variant of `IndexedItemBodyInput` in `item-store.ts`), including
 * conditional `...bodyInput` spreads whose non-empty branch passes `{ body }`.
 * `bodyComplete` is `declaredFull && raw.length <= cap ? 1 : 0` — so re-fetching via `rebody`
 * can flip `body_complete` to 1 ONLY for an item type listed here.
 *
 * Everything absent from this set defaults to cannot-improve BY DESIGN (an inclusion list gives an
 * over-cautious warning for a newly-added connector rather than a false promise). Keeping the list
 * per item type avoids both failure modes of a service-level list: a service that adds a
 * preview-only item type (`outlook:event`, `jira:alert`) no longer hides those rows forever, and
 * a mixed service (`google_drive:doc` vs `google_drive:file`, `zoom:transcript` vs `zoom:meeting`)
 * is reported accurately without excluding its full-body types.
 *
 * Rows of the service `nimbus` (web clips, saved briefs) are made on this computer. No connector can
 * fetch them again, so none of their types is listed.
 *
 * Drift between this set and the actual writers under `packages/gateway/src` is enforced by the
 * AST check in `packages/gateway/src/ipc/index-rebody-rpc.eligibility.test.ts`.
 */
export const REBODY_IMPROVABLE_TYPES: ReadonlySet<string> = new Set([
  "azure_devops:issue",
  "azure_devops:pr",
  "azure_devops:reviewer_state",
  "bitbucket:pr",
  "bitbucket:review_comment",
  "bitbucket:reviewer_state",
  "confluence:page",
  "discord:message",
  "firehydrant:response_incident",
  "github:issue",
  "github:pr",
  "github:review",
  "github:review_comment",
  "gitlab:review_comment",
  "gitlab:reviewer_state",
  "gmail:email",
  "google_drive:doc",
  "jira:issue",
  "linear:issue",
  "linear:project",
  "monday:issue",
  "notion:page",
  "obsidian:obsidian_note",
  "outlook:email",
  "sentry:error_issue",
  "slack:message",
  "snyk:vulnerability",
  "stackoverflow:answer",
  "teams:message",
  "trivy:finding",
  "zoom:transcript",
  "zotero:note",
]);

/** Services that have at least one improvable item type in `REBODY_IMPROVABLE_TYPES`. */
const IMPROVABLE_SERVICES: ReadonlySet<string> = new Set(
  [...REBODY_IMPROVABLE_TYPES].map((entry) => entry.slice(0, entry.indexOf(":"))),
);

/**
 * Entries in `pendingByType` (keyed by `service:type`) that `rebody` cannot improve, sorted.
 * When a whole service has no improvable item types, the service name alone is returned once
 * (`figma`). When only some of its types cannot be improved, each such `service:type` is returned
 * (`outlook:event`).
 */
export function cannotImproveAmong(pendingByType: Record<string, number>): string[] {
  const out = new Set<string>();
  for (const key of Object.keys(pendingByType)) {
    if (REBODY_IMPROVABLE_TYPES.has(key)) continue;
    const sep = key.indexOf(":");
    const service = sep === -1 ? key : key.slice(0, sep);
    out.add(IMPROVABLE_SERVICES.has(service) ? key : service);
  }
  return [...out].sort((a, b) => a.localeCompare(b));
}
