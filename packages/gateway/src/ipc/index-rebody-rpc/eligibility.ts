/** Which connectors a `rebody` can recover rows for: the metadata-depth targets and the services that store whole bodies. */

import { GIT_COMMIT_META_VERSION } from "../../connectors/git-commit-meta.ts";
import { OUTLOOK_MAIL_META_VERSION } from "../../connectors/outlook-mail-meta.ts";
import { PAGERDUTY_INCIDENT_META_VERSION } from "../../connectors/pagerduty-attribution.ts";
import { PR_META_VERSION } from "../../connectors/pr-meta.ts";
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
 * Services whose connector passes `body:` (the declared-full variant of
 * `IndexedItemBodyInput` in `item-store.ts`) for EVERY item it writes, today.
 * `bodyComplete` there is `declaredFull && raw.length <= cap ? 1 : 0` —
 * `declaredFull` is `row.body !== undefined` — so re-fetching via `rebody`
 * can flip `body_complete` to 1 ONLY for a service listed here.
 *
 * Everything absent from this set is treated as cannot-improve BY DESIGN.
 * This is the inverse of an earlier version of this constant
 * (`REBODY_CANNOT_IMPROVE_SERVICES`, an exception list of 3 names), which was
 * wrong by construction: as of 2026-08-02, 74 files under
 * `packages/gateway/src/connectors/` call `upsertIndexedItem`/
 * `upsertIndexedItemForSync`, and only the ~13 services listed below (as of
 * 2026-08-04) have been migrated to pass `body:` — every other connector is
 * therefore permanently `body_complete = 0`, which an exception list of 3
 * grossly undercounted. An inclusion list is correct by construction instead: an
 * unknown or newly-added connector defaults to cannot-improve — an
 * over-cautious warning, never a false promise — until it is deliberately
 * added here in the same change that migrates its sync handler.
 *
 * Verify membership with:
 *
 *   grep -rln "body:" packages/gateway/src/connectors/ --include=*.ts | grep -v "\.test\."
 *
 * then read each hit — do NOT trust the grep alone, for four reasons found
 * while building this list:
 *
 *   1. Most connectors build their upsert row via a shared
 *      `<name>-mapping.ts` file. The generic `MappedRow<S, T>` type in
 *      `mapped-row.ts` hardcodes `bodyPreview: string` — every connector
 *      using it (51 of the 68 `*-mapping.ts` files, as of 2026-08-02) is
 *      structurally bodyPreview-only no matter what unrelated `body:` matches
 *      turn up elsewhere in the same file (an HTTP request `body:
 *      JSON.stringify(...)`, a `body: unknown` function parameter, etc.). A
 *      handful of connectors (`snyk-issue-mapping.ts`,
 *      `zoom-transcript-mapping.ts`) define their OWN row type with
 *      `body: string` in place of `bodyPreview: string` — those are the real
 *      migrated ones. Check the row TYPE the mapper returns, not grep noise.
 *   2. Object-shorthand (`{ bodyPreview }`, no colon — e.g.
 *      `dagster-job-mapping.ts`) does not match a plain `"bodyPreview:"` or
 *      `"body:"` grep. Check the row's field LIST, not just colon-suffixed
 *      keys.
 *   3. A service can have MULTIPLE item types with DIFFERENT completeness.
 *      `zoom` migrated `zoom:transcript` (`zoom-transcript-mapping.ts`,
 *      `body:`) but NOT `zoom:meeting` (`zoom-meeting-mapping.ts`,
 *      `bodyPreview:`). The locally-generated `service: "nimbus"` bucket has
 *      migrated `web_clip` (`clips/clip-ingest.ts`) and `research_brief`
 *      (`briefs/brief-save.ts`) but NOT `glossary_term`
 *      (`glossary/glossary-project.ts`, `bodyPreview:`). `rebody`'s pending
 *      map is grouped by SERVICE only (see `computePendingByService`), not by
 *      `(service, type)`, so a mixed service cannot be safely marked
 *      improvable at that granularity — `zoom` and `nimbus` are deliberately
 *      EXCLUDED here (the safe direction) until/unless the pending grouping
 *      is made type-aware.
 *   4. The declared-full field itself can be object-shorthand, which drops it
 *      from the grep's RESULT SET entirely rather than just miscategorizing
 *      it within a hit — the failure mode is silent omission, not a
 *      misleading match. `_lib/gmail/api.ts` (`body,`) and `outlook-sync.ts`
 *      (`{ body }` inside the `bodyInput` ternary) both write a real,
 *      declared-full body and neither contains the literal substring
 *      `"body:"` anywhere in the file — `grep -rln "body:"
 *      packages/gateway/src/connectors/` does not even list them as
 *      candidates. Gmail and Outlook were found and added on 2026-08-04 by
 *      reading the connector, not by trusting an empty grep result.
 *
 * Membership verified 2026-08-04 — every item-writing code path for each of
 * these services passes `body:`:
 *
 *   bitbucket   bitbucket-sync.ts:137        body: plainTextFromHtml(desc)
 *   confluence  confluence-sync.ts:150       body: text (declared-full branch of the bodyInput ternary)
 *   discord     discord-sync.ts:164          body: full
 *   github      github-sync/pr-row.ts,       body: body ?? "" (pr AND issue — both checked)
 *               github-sync/issue-row.ts
 *   gmail       _lib/gmail/api.ts:168        body (declared-full branch of the bodyInput ternary)
 *   jira        jira-sync.ts:268             body: d.bodyPrev
 *   linear      linear-sync.ts:175           body: desc ?? ""
 *   notion      notion-sync.ts:245           body: fetched.text
 *   obsidian    obsidian-sync.ts:78          body: note.body
 *   outlook     outlook-sync.ts:74           body: text (declared-full branch of the bodyInput ternary,
 *                                            mirroring confluence — `body === ""` falls back to
 *                                            `{ bodyPreview: preview }` instead of a hardcoded `""`)
 *   slack       slack-sync.ts:282            body: full
 *   snyk        snyk-issue-mapping.ts:117    body: description
 *   teams       _lib/teams/api.ts:88         body: full
 *
 * (`obsidian` corrected from :75 to :78 on 2026-08-04 — `e07264f9` inserted a
 * three-line comment above `upsertNote` explaining why it now routes through
 * `upsertIndexedItemForSync`, shifting the `body:` line without changing the
 * expression. Re-verifying every row, not just the two being added, is what
 * caught it — a grep alone would not have, since `body: note.body` still
 * matches; only opening the file and counting lines does.
 *
 * `gmail` corrected from :181 — an unrelated `resolvePersonForSync` spread —
 * to :168, and its description from "shorthand; unconditional, not a ternary
 * branch" to "declared-full branch of the bodyInput ternary": the final fix
 * wave introduced the `body === "" ? { bodyPreview: snippet } : { body }`
 * ternary and this citation was never updated to match. `outlook` had drifted
 * the same way, from :74 to a stale :66 (a comment line, not code) — found by
 * re-verifying every row while fixing gmail's, the exact discipline the
 * obsidian correction above already established.)
 *
 * Add an entry only when you migrate a connector's LAST remaining
 * bodyPreview-only item type to pass `body:` — not when only some of its
 * item types are migrated (see `zoom` / `nimbus` above for why a partial
 * migration must NOT be added).
 *
 * `bitbucket` deliberately stays in this set even though `bitbucket:pr` is
 * NOT in `PROSE_HEAVY_TYPES` (bitbucket-sync.ts emits only `type: "pr"`;
 * `PROSE_HEAVY_TYPES` lists `bitbucket:issue`, which nothing emits) and so is
 * capped at `BODY_MAX_DEFAULT` (512), not the 16 KiB prose cap. That caps how
 * MUCH of a long PR description completes, but membership here is about
 * whether `body_complete` can EVER reach 1, not whether every item does: a
 * PR body of <= 512 chars — a large share of real PRs, many with a one-line
 * or empty description — still satisfies `declaredFull && raw.length <= cap`
 * and flips 0 -> 1 on `rebody`. A shorter cap does not disqualify a
 * connector; ZERO declared-full call sites does — the reason Notion and
 * Confluence were excluded until 2026-08-03, and Gmail and Outlook until
 * 2026-08-04. Do not conflate "inert" in the CHANGELOG/roadmap (did not get
 * the 16 KiB prose-cap lift) with "cannot complete" — they are different
 * claims.
 */
export const REBODY_IMPROVABLE_SERVICES: ReadonlySet<string> = new Set([
  "bitbucket",
  "confluence",
  "discord",
  "github",
  "gmail",
  "jira",
  "linear",
  "monday",
  "notion",
  "obsidian",
  "outlook",
  "slack",
  "snyk",
  "teams",
]);

/** Services in `pending` that are NOT in `REBODY_IMPROVABLE_SERVICES`, sorted. */
export function cannotImproveAmong(pending: Record<string, number>): string[] {
  return Object.keys(pending)
    .filter((service) => !REBODY_IMPROVABLE_SERVICES.has(service))
    .sort((a, b) => a.localeCompare(b));
}
