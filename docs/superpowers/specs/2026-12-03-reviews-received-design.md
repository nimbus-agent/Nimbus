# Reviews you receive — design

Phase 8.5 (Contextual Surfaces), slice 3. Roadmap row: **Reviews you receive** (`docs/roadmap.md`, Phase 8.5).

## Intent

When the owner opens one of their own pull requests or merge requests in the editor, the editor shows what reviewers said: verdicts, line comments and the conversation thread. It reads them from the local index, with no search and no live call to the forge.

Today the index cannot answer this:

- **GitHub** records only reviews the owner *wrote*. Its events feed is the owner's own activity (`connectors/github-sync.ts`, `upsertReview`), so it captures "PRs I reviewed", never "who reviewed my PRs".
- **GitLab and Bitbucket** index no review notes or comments at all.
- **`index.queryItems`** cannot filter by parent.

This slice puts received reviews in the index. That makes them searchable, puts them in front of Ask and the people graph, and lets one read return them for a given pull request.

## Goals

- For each of the owner's **open, authored** pull or merge requests, index:
  - **verdicts** (approved, changes requested, commented, with the review summary where the forge has one);
  - **line comments**, attached to a file and line;
  - **conversation comments**, the general PR thread.

  This covers GitHub, GitLab and Bitbucket.
- Each review or comment item records its parent pull request in a new indexed column, `item.parent_item_id`.
- One IPC read, `items.reviews`, returns the indexed reviews and comments for a pull request id taken from `items.resolve`.
- Read-only against the forge.
- **Fix a latent bug while here.** A review row's URL is the PR's URL plus a fragment, and `resolve_key` drops the fragment. So every review row today shares its PR's `resolve_key`, and `items.resolve` by URL answers "ambiguous" for any PR the owner reviewed. Child rows get no `resolve_key`, and the migration clears it on existing `review` rows.

## Non-goals

- **Other pull requests.** Pull requests the owner did not author are out, and so are closed or merged ones. Reviews already indexed stay, but stop refreshing once the pull request leaves the open set.
- **Thread resolved state.** GitHub exposes it only over GraphQL, and this slice uses REST.
- **Graph edges for comments and for GitLab and Bitbucket verdicts.** GitHub verdicts still feed the existing `reviewed` edge. `syncReviewGraph` is not changed: it carries a do-not-fix warning and also serves `regraph`.
- **Changing what the pre-review brief reads.** `prreview/prreview-notes.ts` reads every GitHub `review` row for a repo's pull requests, and today all of them are the owner's own. It gains an owner filter so `prreview.run` (deterministic, no model) keeps quoting only the owner's past reviews. It fails closed: when the owner's person id cannot be resolved, it returns no notes.
- **Backfilling `parent_item_id`** on rows written before this slice.
- **The editor surface** (it lives in nimbus-vscode) **and the typed client method** (that needs a separate `@nimbus-dev/client` release).

## Anti-goals

The slice fails, even if it otherwise works, if it:

- writes anything to a forge: posting a reply, resolving a thread or approving;
- calls a model during sync;
- makes API calls that can stall the sync scheduler or starve `items.fetch` (see Budget below);
- serves `items.reviews` to a connection kind that cannot read the owner's other indexed views;
- keeps comments deleted upstream in the index indefinitely when a full fetch of their pull request succeeds;
- breaks an existing reader of `review` rows: `items.resolve`, the pre-review brief, standup, the negotiate lanes or the graph.

## Approaches considered

The owner picked approach 1, and chose to index all three comment kinds ("C") rather than verdicts only, or verdicts plus line comments.

1. **Index items with a parent column (chosen).** Reviews and comments are ordinary items. A migration adds a nullable, indexed `parent_item_id`, and the read is one indexed lookup.
   - Gains: comments are searchable, reach Ask and feed the graph.
   - Costs: a migration and more rows in search.
2. **Index items, with the parent kept in metadata.** No migration, but the read becomes an unindexed JSON scan that slows as the index grows, and the parent link stays a convention.
3. **A separate `pr_review` table.** Search stays untouched, but comments become invisible to search and Ask, and a second store needs its own retention, erasure and audit handling.

## Design

### Schema (V113)

- **The migration.** `parent_item_id TEXT NULL` is added to `item`, with `CREATE INDEX idx_item_parent ON item(parent_item_id) WHERE parent_item_id IS NOT NULL`.
  - It is an `ADD COLUMN` step, so it lives in `index/migrations/column-steps.ts` behind its `PRAGMA table_info(item)` probe, as earlier column adds do: migration tests rewind `user_version` and re-run steps.
  - `runner.ts` may not grow, so the registration follows the same file's pattern.
  - `CURRENT_SCHEMA_VERSION` becomes 113.
  - The same step clears `resolve_key` on existing `type = 'review'` rows (see Goals).
- **A plain column.** It is not a foreign key; `item` is not an FK parent anywhere today.
- **Upsert.** `upsertIndexedItem` (`index/item-store.ts`) gains an optional `parentItemId`.
  - It is written on insert.
  - On conflict-update, a write with no parent keeps the stored one (`COALESCE(excluded.parent_item_id, item.parent_item_id)`). That way the GitHub events feed re-upserting an owner-written review never clears a parent the review pass set.
  - A row with a parent is written with `resolve_key = NULL`.
- **Deleting a parent.** `deleteItemByPrimaryKey` also deletes the direct children of the deleted item through the same function, so each child's graph entities, history and FTS row are cleaned exactly as the parent's are.
  - It goes one level only: a child's own children are not followed.
  - A child whose `parent_item_id` equals its own id is skipped.

  *(Builder's call: an explicit delete, not a trigger, so the existing per-item cleanup runs.)*
- **Erasure.** `deleteAllItemsForService` already removes every row of the service.

### Item types

There are three types. Each existing reader of `review` rows keeps seeing exactly the shape it sees today.

**`review`** (existing) holds GitHub review *events*.

- A fetched review keeps the existing id `"{repo}#{pr}#review-{reviewId}"`, so a review the owner wrote, and also fetched here, stays one row.
- `authorId` is the reviewer.
- `metadata` keeps today's keys, `{ repo, pr_number, review_id, state }`, plus `author_name`.
- **`state` keeps GitHub's raw value**, as `upsertReview` writes it today (`APPROVED`, `CHANGES_REQUESTED`, `COMMENTED`, `DISMISSED`). The pre-review brief upper-cases it, and changing the stored casing would change existing rows. `items.reviews` normalises it on output.
- `PENDING` reviews (unsubmitted drafts, `submitted_at: null`) are skipped.
- `modifiedAt` is `submitted_at`.
- These rows are immutable events, as standup assumes (`agents/_lib/standup-time-basis.ts`). The existing `reviewed` graph edge keeps working: it does not assume the author is the owner.

**`reviewer_state`** (new) holds GitLab and Bitbucket verdicts.

- These are a reviewer's *current state* on a pull request, not review events. They have no review id and no body. They get their own type so no existing `review` reader, standup's immutable-event model included, ever sees a mutable row.
- One row per reviewer per pull request:
  - **External id:** `"{path}!{iid}#reviewer-{userId}"` on GitLab, `"{repo}#{id}#reviewer-{uuid}"` on Bitbucket.
  - **GitLab** reads `review_state` from `GET /projects/:id/merge_requests/:iid/reviewers`. It maps `approved`, `requested_changes` (→ `changes_requested`) and `reviewed` (→ `commented`), and skips `unreviewed` and `review_started`. A server without that endpoint (older self-hosted GitLab) answers 404, and the pass then records no GitLab verdicts for that pull request; comments still flow.
  - **Bitbucket** reads `participants` (`approved`, `state` = `approved` / `changes_requested`) from the pull request *detail*, `GET /repositories/{ws}/{repo}/pullrequests/{id}`. The collection response omits `participants`. A participant with neither value is skipped.
  - **`modifiedAt`:** Bitbucket uses `participated_on`. GitLab uses the time the pass first saw the current state, and keeps it until the state changes.
  - A state change updates the row. A reviewer who withdraws, or is removed, drops out of the response and is removed by reconciliation.
- `metadata` is `{ repo, number, reviewer_id, state, author_name }`. It uses `number`, not `pr_number`, so `syncReviewGraph` (which builds `repo#n` keys, wrong for GitLab's `path!iid`) never sees it.

**`review_comment`** (new) holds line and conversation comments on all three forges.

- `authorId` is the commenter, and the body is the comment text.
- `metadata` is `{ repo, number, comment_id, kind: "inline" | "conversation", path?, line?, in_reply_to?, review_id?, author_name }`.
- `line` falls back to GitHub's `original_line` when `line` is null (an outdated hunk).
- External ids: `"{repo}#{pr}#comment-{id}"` on GitHub. GitLab and Bitbucket follow the same shape with their own note or comment id and pull request key.

**Per-forge sources:**

| Forge | Verdicts | Line comments | Conversation |
| --- | --- | --- | --- |
| GitHub (REST) | `GET /repos/{r}/pulls/{n}/reviews` | `GET /repos/{r}/pulls/{n}/comments` | `GET /repos/{r}/issues/{n}/comments` |
| GitLab v4 | `GET /projects/:id/merge_requests/:iid/reviewers` (`review_state`) | `GET …/merge_requests/:iid/discussions`, notes with a `position` | the same discussions, notes without a `position`; `system: true` notes skipped |
| Bitbucket 2.0 | PR detail `participants` | `GET …/pullrequests/{id}/comments`, comments with `inline` | the same comments without `inline`; `deleted: true` skipped |

GitLab threading comes from `/discussions`: a note's `in_reply_to` is the first note of its discussion. `/notes` is a flat list with no parent references.

**Body cap.** `review` and `review_comment` join the prose-heavy body cap (`embedding/routing.ts` and `index/body-caps.ts`), so a review is not clamped at the 512-character default.

### Which pull requests, and when

**"My open pull requests":**

- **GitHub:** the existing `authored_open` snapshot search (`is:open is:pr author:@me`), which covers the newest 100 hits.
- **GitLab:** `GET /merge_requests?scope=created_by_me&state=opened&order_by=updated_at&sort=desc`. The repo path is taken from `references.full`.
- **Bitbucket:** for each workspace the connector already syncs, `GET /workspaces/{ws}/pullrequests/{selected_user}?state=OPEN&sort=-updated_on`. `selected_user` is the owner's account `uuid` from `GET /user`, cached in the cursor.

**The pull request row.** The pass upserts each open pull request it lists as a `pr` item before fetching its reviews, as GitHub's `authored_open` search already does.

- Without this, an older open pull request would have no row, because GitLab indexes merge requests only from its events feed and Bitbucket only indexes recently updated ones.
- The upsert keeps stored fields that the list payload omits, through the existing `withStoredBranch` (Bitbucket) and `storedPrFields` (GitLab) helpers.

**Cadence.** The pass runs once per snapshot interval: `[briefing] snapshot_interval_minutes`, default 15, range 5–240. *(Builder's call: reuse the existing knob rather than add a setting.)*

- **GitHub** runs it after `runGithubSnapshots`, with its own `reviewsAt` timestamp in the cursor. A rate limit in an earlier snapshot search therefore does not silently skip it for a full interval.
- **GitLab and Bitbucket** have no snapshot pass today. Each gains a `reviewsAt` timestamp in its cursor and a due check equivalent to GitHub's `snapshotDue`. That helper moves to a shared `connectors/_lib` module rather than being copied.

**Budget.**

- **Token use.** The pass never blocks on the rate limiter. Each request uses `ctx.rateLimiter.tryAcquire(service)`, as the background PR-files pass does (`prfiles/pr-file-fetch.ts`). When no token is free, the pass stops and resumes next interval. So it never holds a scheduler worker in an `acquire` sleep, and never starves `items.fetch` (whose acquire times out at 5 s).
- **Caps per pass.** At most **20** open pull requests, most recently updated first. At most **5 pages** per endpoint per pull request. At most **60 requests** in total.
- **Isolation.** The pass is wrapped like `applySnapshot` (`connectors/_lib/work-snapshot-run.ts`): any error, a rate limit included, ends the pass and leaves the main sync tick unharmed. Bitbucket's existing 429 handling, which throws a plain `Error`, is not relied on.
- **Pagination.** Following a `next` page link is pinned to the connector's origin, as GitHub's `fetchSameOriginOnly` does, so a credential never follows an off-origin link.

*(Builder's call: 20 pull requests, 5 pages and 60 requests are constants, not settings.)*

**Reconciliation.** Once every fetch for a pull request completes without truncation, any indexed child of that pull request (`review`, `reviewer_state`, `review_comment`) that was not returned is deleted. A truncated or failed fetch deletes nothing. Listing a pull request's children needs a new sync capability (`SyncCapabilities` has none today), backed by the `parent_item_id` index.

### The read: `items.reviews`

- **Params:** `{ id: string }`, the pull request's item id as `items.resolve` returns it.
  - An unknown key answers -32602.
  - An id that is not an indexed `pr` answers `{ found: false }`.
- **Result:** `{ found: true, pr: { id, service, title, url }, reviews: Entry[], comments: Entry[], truncated: boolean }`.
  - **`reviews`** holds every `review` and `reviewer_state` child: at most 100, oldest first.
  - **`comments`** holds the **newest** 500 `review_comment` children, returned oldest first. `truncated` is true when more exist.
  - **Each `Entry`** carries:
    - `id`;
    - `authorId` (the index's person id);
    - `authorName` (from `metadata.author_name`, written at sync);
    - `state` (verdicts, normalised to `approved` / `changes_requested` / `commented` / `dismissed`);
    - `kind`, `path` and `line` (comments);
    - `inReplyTo`;
    - `body`, `url` and `modifiedAt`.

  *(Builder's call: both a stable id and a readable name, because a client release will freeze this shape.)*
- **Kind gating.** Owner read kinds only (`isOwnerReadKind`: `cli`, `ui`, `editor`). Any other kind is refused with `-32000 ERR_ITEMS_REVIEWS_FORBIDDEN_CLIENT` before any query, matching `items.fetch`'s `ERR_ITEMS_FETCH_FORBIDDEN_CLIENT`.
- **Reach.** `items.*` is already LAN-forbidden (I5), and the method is not added to the renderer allowlist (I7).
- **No side effects.** It reads only the local index. It reaches no model and no forge, and records no egress row.

### Invariants

- **I63** gains `items.reviews` among the served owner reads. Its statement and the I63 test are extended (triple rule).
- **I5** needs no change in code, since `items.*` is namespace-forbidden. Its prose list of `items` methods gains the name, and its test pins the method as refused over LAN.
- **I11 is unchanged.** Reviewer text reaching a model through Ask stays under its `<tool_output>` envelope.
- **No new invariant.** The slice adds third-party text to the index the same way every connector already does (pull request bodies, chat messages, issue comments). It adds no new trust boundary.

### Docs

- `docs/schema-reference.md`: a V113 section.
- The schema version moves on every surface `audit:status-drift` names.
- `.claude/commands/nimbus-ipc.md`: the `items.reviews` row.
- The roadmap row, ticked, with its stated bounds.
- The CHANGELOG entry.

## Stated bounds

- **Refresh scope.**
  - Only open pull requests the owner authored are refreshed. Others keep what was indexed, and it goes stale.
  - GitHub's open set is the newest 100 `author:@me` hits.
  - At most 20 pull requests and 60 requests per pass, once per snapshot interval (15 minutes by default). A new comment can take that long to appear, or longer when the rate limiter has no tokens.
- **Deletions.** These are reconciled only for a pull request whose fetches all completed under the page caps. A busy pull request beyond 5 pages per endpoint, or one closed between passes, keeps comments deleted upstream.
- **What is not recorded.**
  - Thread resolved state.
  - GitLab verdicts on servers without `/reviewers`.
  - Graph edges for comments, GitLab verdicts or Bitbucket verdicts.
  - Graph edges are not retired when a review is deleted upstream; that is the existing `reviewed` edge behaviour.
- **Verdict timing on GitLab** is when Nimbus first saw the verdict, not when it was given.
- **Bot comments.** CI and bot comments in a GitHub conversation are indexed like any other.
- **Rows indexed before V113** have no parent until they are next written.
- **Where reviewer text goes.** Like every other indexed third-party text:
  - it is searchable by Ask, under I11's envelope;
  - it is readable by a paired LAN peer through the LAN-allowed `index.*` reads;
  - it is sent to a remote embedder when the owner configured one (`[embedding] provider = "openai"`).

  It does not enter the pre-review brief.

## Tests the plan must carry

- **The V113 migration:** the column, the index, the rewind/re-run idempotency, and `resolve_key` cleared on existing `review` rows.
- **`items.resolve` by URL** on a pull request that has `review`, `reviewer_state` and `review_comment` children, including more than 5 (`RESOLVE_CANDIDATE_CAP`), still finds the pull request. The same holds for `prreview.run`, `POST /v1/prereview` and `agents.why` / `agents.impact` PR subjects.
- **Upsert and delete:** `COALESCE` keeps the parent. A parent delete removes its children with their FTS, graph and history rows, one level only, and skips a self-parented row.
- **Existing readers unchanged:**
  - the pre-review brief excludes others' reviews, and fails closed without an owner person id;
  - standup and negotiate lanes see no `reviewer_state` or `review_comment` rows.
- **Body cap and embedding routing** for the new types.
- **The pass:** budget stop on `tryAcquire`, error isolation, page caps, the same-origin `next` link, reconciliation (full fetch deletes, truncated or failed fetch keeps), and the PR row upsert keeping stored fields.
- **Per-forge quirks:**
  - GitHub: `PENDING` skipped, `original_line` fallback;
  - GitLab: `review_state` mapping, the `/reviewers` 404, `system` notes, `/discussions` threading, a stable `modifiedAt`;
  - Bitbucket: `participants` read from the detail, `deleted` comments, the workspace-scoped endpoint.
- **`items.reviews`:** the shape, the two caps and `truncated`, state normalisation, and kind gating as an I63 test with an `mcp` refusal and side-effect checks. I5 pins it refused over LAN, and I7 pins it absent from the renderer allowlist.

## Left to the builder

- Exact helper and file names.
- Edge cases in GitLab note classification, such as a note on an outdated diff position.
- Test fixtures, which follow each connector's existing style.
