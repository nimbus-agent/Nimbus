# Reviews you receive — design

Phase 8.5 (Contextual Surfaces), slice 3. Roadmap row: **Reviews you receive** (`docs/roadmap.md`, Phase 8.5).

## Intent

When the owner opens their own pull request or merge request in the editor, the editor shows what reviewers said. That means verdicts, line comments and the conversation thread, read from the local index with no search and no live call to the forge.

Today the index cannot answer this:

- GitHub records only reviews the owner *wrote*. Its events feed is the owner's own activity (`connectors/github-sync.ts`, `upsertReview`), so it sees "PRs I reviewed" and never "who reviewed my PRs".
- GitLab and Bitbucket index no review notes or comments at all.
- `index.queryItems` cannot filter by parent.

This slice makes received reviews part of the index. They become searchable, they feed Ask and the people graph, and one read returns them for a given pull request.

## Goals

- For each of the owner's **open, authored** pull or merge requests, index three things on GitHub, GitLab and Bitbucket:
  - **verdicts**: approved, changes requested, commented, with the review summary;
  - **line comments**: attached to a file and line;
  - **conversation comments**: the general PR thread.
- Each review and comment item records its parent pull request in a new indexed column, `item.parent_item_id`.
- One IPC read, `items.reviews`, returns the indexed reviews and comments for a pull request id, which comes from `items.resolve`.
- Read-only against the forge.

## Non-goals

- Pull requests the owner did not author, and closed or merged ones. Their reviews stay indexed once fetched, but they stop refreshing when the pull request leaves the open set.
- Thread *resolved* state. GitHub exposes it only over GraphQL; REST is used here. A line comment whose code has moved is still indexed, with its line absent.
- Graph edges for comments, and for GitLab verdicts. GitHub and Bitbucket verdicts feed the existing `reviewed` edge; `review_comment` gets no graph handler, and GitLab verdicts get no edge (see Item shapes). `syncReviewGraph` is not changed: it carries a do-not-fix warning and also serves `regraph`.
- A change to the pre-review brief. `prreview/prreview-notes.ts` reads every GitHub `review` row for a repo's pull requests, and today all of them are the owner's own. It gains an author filter (`author_id` = the owner) so `prreview.run` keeps its current input and no reviewer text enters that model prompt by this slice. *(Builder's call: preserve existing behaviour; widening the brief is its own decision.)*
- Backfilling `parent_item_id` on rows written before this slice. Only new writes set it.
- The editor surface itself, which lives in the nimbus-vscode repo, and the typed client method, which needs a separate `@nimbus-dev/client` release.

## Anti-goals

This slice fails, even if it works, if any of the following happens:

- It writes anything to a forge: posting a reply, resolving a thread or approving.
- It calls a model during sync.
- It makes unbounded API calls, i.e. per-PR fetches outside the existing rate limiter, with no cap per pass, or on the 60-second sync cadence.
- It serves reviewer text to a connection kind that cannot read the owner's other indexed views.
- It leaves comments that were deleted upstream in the index indefinitely.

## Approaches considered

The owner picked approach 1.

1. **Index items with a parent column** (chosen). Reviews and comments are ordinary items. A schema migration adds a nullable, indexed `parent_item_id`, and the read is one indexed lookup.
   - Gains: comments are searchable, reach Ask and feed the graph.
   - Costs: a migration and more rows in search.
2. **Index items, with the parent kept in metadata.** No migration.
   - Rejected: the read is an unindexed JSON scan that slows as the index grows, and the parent link stays an unenforced convention.
3. **A separate `pr_review` table.** Search stays untouched.
   - Rejected: comments become invisible to search and Ask, and a second store needs its own retention, erasure and audit handling.

The owner also chose to index all three comment kinds (option "C"), rather than verdicts only or verdicts plus line comments.

## Design

### Schema (V113)

- **Column.** `ALTER TABLE item ADD COLUMN parent_item_id TEXT NULL`, plus `CREATE INDEX idx_item_parent ON item(parent_item_id) WHERE parent_item_id IS NOT NULL`. The step lives in a new `index/<name>-v113-sql.ts` registered in `index/migrations/runner.ts`, and `CURRENT_SCHEMA_VERSION` becomes 113.
- **Plain column.** It is not a foreign key; `item` is not an FK parent anywhere today.
- **Upsert.** `upsertIndexedItem` (`index/item-store.ts`) gains an optional `parentItemId`. It is written on insert. On conflict-update a write that carries no parent keeps the stored one (`COALESCE(excluded.parent_item_id, item.parent_item_id)`), so the GitHub events feed re-upserting an owner-written review never clears a parent the review pass set.
- **Owner-written reviews.** The events feed's `upsertReview` also sets the parent (the pull request's item id, computed from `repo` and the PR number), so a review the owner wrote on someone else's pull request is linked too. *(Builder's call.)*
- **Deleting a parent.** `deleteItemByPrimaryKey` deletes the children of the deleted item through the same function, so each child's graph entities, history and FTS row go the same way the parent's do. *(Builder's call: an explicit delete, not a SQL trigger, so the existing per-item cleanup runs.)*
- **Erasure.** `deleteAllItemsForService` already removes every row of the service, so no change is needed there.

### Item shapes

Both new shapes are written per service, with that service's own external-id scheme.

**Verdicts: `type: "review"`.** This is the existing type.

- On GitHub a fetched review keeps the existing id `"{repo}#{pr}#review-{reviewId}"`, so a review the owner wrote and also fetched here stays one row.
- `authorId` is the reviewer.
- `metadata` is `{ repo, pr_number, review_id, state }`, where `state` is normalised to `approved | changes_requested | commented | dismissed`.
- `parent_item_id` is the pull request's item id.
- The existing `reviewed` graph edge (`syncReviewGraph`) does not assume the author is the owner, so GitHub and Bitbucket verdicts produce a correct "reviewer reviewed PR" edge. It builds the PR key as `repo#n`, which is wrong for GitLab merge requests (`path!iid`, `connectors/_lib/gitlab/events.ts:82`). GitLab verdicts and comments therefore carry `mr_iid` instead of `pr_number` in metadata, so `syncReviewGraph` skips them rather than writing an edge to a made-up entity.
- **GitLab and Bitbucket verdicts are reviewer states, not review events.** They have no review id and no body. There is one row per reviewer per pull request:
  - external id `"{path}!{iid}#reviewer-{userId}"` on GitLab, `"{repo}#{id}#reviewer-{uuid}"` on Bitbucket;
  - GitLab state comes from `GET …/merge_requests/:iid/reviewers` (`approved`, `requested_changes` → `changes_requested`, `reviewed` → `commented`; `unreviewed` is skipped). Bitbucket state comes from `participants` (`approved`, `changes_requested`; a participant with neither is skipped);
  - `modifiedAt` is the forge's timestamp where it gives one (Bitbucket `participated_on`). On GitLab it is the time the pass first saw the current state, kept unchanged until the state changes, so a verdict is never restamped by every pass (`standup-queries.ts` reads a `review` row's `modified_at` as when it was given);
  - a reviewer who withdraws or is removed drops out of the response and is removed by reconciliation; a state change updates the row.

**Comments: `type: "review_comment"`.** This type is new.

- `authorId` is the commenter, and the body is the comment text.
- `metadata` is `{ repo, pr_number, comment_id, kind: "inline" | "conversation", path?, line?, in_reply_to?, review_id? }`.
- `parent_item_id` is the pull request's item id.
- External ids: `"{repo}#{pr}#comment-{id}"` on GitHub. GitLab and Bitbucket use their own note or comment id the same way.

**Per-forge sources.**

| Forge | Verdicts | Line comments | Conversation |
| --- | --- | --- | --- |
| GitHub (REST) | `GET /repos/{r}/pulls/{n}/reviews` | `GET /repos/{r}/pulls/{n}/comments` | `GET /repos/{r}/issues/{n}/comments` |
| GitLab | `GET /projects/:id/merge_requests/:iid/reviewers` (`state`) | `GET …/merge_requests/:iid/notes`, notes with a `position` | the same notes without a `position`; `system: true` notes skipped |
| Bitbucket | the pull request's `participants` (`approved`, `state`) | `GET …/pullrequests/{id}/comments`, comments with `inline` | the same comments without `inline`; deleted comments skipped |

Every list endpoint is paged up to a per-PR cap (below).

### Which pull requests, and when

**"My open pull requests":**

- **GitHub:** the existing `authored_open` snapshot search (`is:open is:pr author:@me`).
- **GitLab:** `GET /merge_requests?scope=created_by_me&state=opened`.
- **Bitbucket:** `GET /pullrequests/{selected_user}?state=OPEN`, using the owner's account from `GET /user`, cached in the cursor.

**The pull request row.** The pass upserts each open pull request it lists as a `pr` item before fetching its reviews, as GitHub's `authored_open` search already does (`githubSnapshotUpsertHit`). GitLab today indexes merge requests only from its events feed, and Bitbucket only recently updated ones, so without this an older open pull request would have no row: its reviews would point at a missing parent and `items.resolve` could not find it.

**Cadence.** A second pass per connector reuses the `snapshotDue` pattern with the existing snapshot interval: `[briefing] snapshot_interval_minutes`, default 15 minutes, range 5–240. *(Builder's call: reuse the existing knob rather than add a new setting.)*

- GitHub runs it alongside `runGithubSnapshots`.
- GitLab and Bitbucket gain a `reviewsAt` timestamp in their cursors.

**Limits:**

- Each pass covers at most **20** open pull requests, most recently updated first.
- Each pull request gets at most **5 pages** per endpoint.
- Every request goes through `ctx.rateLimiter.acquire(service)`, as `enrichPrDetail` does. A rate limit ends the pass, and the next pass resumes from the most recently updated pull request.

*(Builder's call: 20 PRs and 5 pages. These are constants, not settings.)*

**Reconciling deletions.** After a pull request's three fetches all complete without truncation, any indexed `review` or `review_comment` child of that pull request that was not returned is deleted. That is how upstream deletions leave the index. A truncated or failed fetch deletes nothing.

### The read: `items.reviews`

- **Params:** `{ id: string }`, the pull request's item id as `items.resolve` returns it. An unknown key gets -32602. An id that is not an indexed `pr` answers `{ found: false }`.
- **Result:** `{ found: true, pr: { id, service, title, url }, reviews: Item[], comments: Item[], truncated: boolean }`.
  - Each entry carries `id`, `authorId` (the index's person id), `authorName` (the forge's display name or login, as stored), `state` (for verdicts), `kind`, `path` and `line` (for comments), `inReplyTo`, `body`, `url` and `modifiedAt`. *(Builder's call: both the stable id and a readable name, since a separate client release will freeze this shape.)*
  - Entries are ordered by time.
  - At most 500 children are returned, and `truncated` is set beyond that.
- **Kind gating:** served to owner read kinds (`isOwnerReadKind`: `cli`, `ui`, `editor`); everything else is refused with `-32000 ERR_ITEMS_REVIEWS_FORBIDDEN_CLIENT`, matching `items.fetch`'s `ERR_ITEMS_FETCH_FORBIDDEN_CLIENT`. The check runs before any query. The content is third-party text in the owner's index, and slice 2 gives `editor` exactly the owner's reads.
- **Reach:** `items.*` is already LAN-forbidden (I5). The method is not added to the renderer allowlist.
- **No side effects:** it reads only the local index. It reaches no model and no forge, and records no egress row.

### Invariants

- **I63** gains `items.reviews` among the served owner reads. Its statement and the I63 test are extended, keeping the triple rule.
- **I5** needs no change, since `items.*` is forbidden as a namespace. Its prose list of `items` methods gains the new name.
- Reviewer text reaching a model through Ask stays under **I11** (the `<tool_output>` envelope), unchanged.

No new invariant: the slice introduces no new trust boundary. It extends the indexed-content path and an owner read.

### Docs

- `docs/schema-reference.md` gets a V113 section.
- The schema version moves on every surface `audit:status-drift` names.
- Also updated: `.claude/commands/nimbus-ipc.md` (the `items.reviews` row), the roadmap row ticked with its stated bounds, and the CHANGELOG entry.

## Stated bounds

- Only open pull requests the owner authored are refreshed. Others keep what was indexed and go stale.
- Thread resolved state is not recorded.
- At most 20 pull requests per pass, refreshed every snapshot interval (15 minutes by default), so a new comment can take that long to appear.
- Rows indexed before V113 have no parent until they are next written.
- Comments carry no graph edges, and neither do GitLab verdicts.
- On GitLab a verdict's time is when Nimbus first saw it, not when it was given.
- Reviewer text enters search and Ask (under I11's envelope), but not the pre-review brief.

## Left to the builder

- How the `kind` of a GitLab note is decided at the edges, e.g. a note on an outdated diff position.
- Exact helper and file names.
- How the GitHub review pass shares the snapshot run's rate-limit stop.
- Test fixtures, which follow each connector's existing test style.
