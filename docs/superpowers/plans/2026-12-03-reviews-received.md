# Reviews you receive — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Index the verdicts, line comments and conversation comments left on the owner's open pull requests on GitHub, GitLab and Bitbucket, each linked to its pull request. One owner-only IPC read, `items.reviews`, returns them.

**Architecture:**

- **Schema.** V113 adds a nullable, indexed `item.parent_item_id`.
- **Item types.** Reviews and comments are ordinary items of three types: `review` (GitHub review events, existing), `reviewer_state` (GitLab and Bitbucket verdicts, new) and `review_comment` (new). Child rows carry no `resolve_key`.
- **The review pass.** Each connector gains a review pass that runs once per snapshot interval. It is budgeted with `tryAcquire`, isolated from the main sync, and reconciles deletions.
- **The read.** `items.reviews` is an owner read under I63.

**Tech Stack:** Bun, TypeScript (strict), bun:sqlite, `bun test`, Biome.

**Spec:** `docs/superpowers/specs/2026-12-03-reviews-received-design.md`. The spec is the authority. Every task reads the spec section it names before starting.

## Global Constraints

**Item types and shapes.** Spec "Item types" is authoritative.

- **`review`** keeps its existing id scheme `"{repo}#{pr}#review-{reviewId}"`, its keys `{ repo, pr_number, review_id, state }` and GitHub's raw `state` casing. It adds `author_name`. `PENDING` reviews are never written.
- **`reviewer_state`** metadata is `{ repo, number, reviewer_id, state, author_name }`. It uses `number`, never `pr_number`.
- **`review_comment`** metadata is `{ repo, number, comment_id, kind, path?, line?, in_reply_to?, review_id?, author_name }`, where `kind` is `"inline"` or `"conversation"`.

**The parent link.**

- Every review or comment row carries `parentItemId`, the pull request's item id (`itemPrimaryKey(service, prExternalId)`). That holds whether the review pass wrote it or GitHub's events feed did (`upsertReview`).
- A row with a parent is written with `resolve_key = NULL`.
- Listing and deleting children is always scoped to the syncable's own service.

**Upsert.** On conflict, `parent_item_id = COALESCE(excluded.parent_item_id, item.parent_item_id)`.

**Budget.**

- The review pass calls `await ctx.rateLimiter.tryAcquire(service)`, which returns `Promise<boolean>`. It never calls `acquire`.
- Caps are 20 pull requests, 5 pages per endpoint per pull request, and 60 requests per pass. These are constants.
- When the pass runs out of tokens or hits a cap, it stops, and the next interval resumes.
- **Isolation:** an error inside the pass ends the pass only, never the main sync tick.
- **Paging:** a `next` link is followed only when it shares the connector's origin, using `redirect: "manual"`.

**Reconciliation.** A pull request's children are deleted only after every fetch for that pull request completes untruncated.

**Cadence.**

- `[briefing] snapshot_interval_minutes` (default 15) drives the pass.
- Each connector's cursor carries `reviewsAt`.
- The due check is the existing `snapshotDue(lastAttemptMs: number | null, nowMs, intervalMs)` in `connectors/_lib/work-snapshot-run.ts`. It is already shared, and GitHub already imports it.
- `assemble-sync-registrations.ts` passes the interval to GitHub only. Tasks 4 and 5 pass it to GitLab and Bitbucket as well.

**`items.reviews`.**

- Params are `{ id }`.
- Served only to owner read kinds (`isOwnerReadKind`: `cli`, `ui`, `editor`). Any other kind gets `-32000 ERR_ITEMS_REVIEWS_FORBIDDEN_CLIENT`, raised before any query.
- Caps: 100 reviews, and the newest 500 comments returned oldest first, with `truncated` set.
- States are normalised on output to `approved` / `changes_requested` / `commented` / `dismissed`.

**Read-only.** Every new forge call is a `GET`. No model is called during sync.

**Triple rule.** I63's wiring, its `docs/SECURITY-INVARIANTS.md` statement and its test change in the same commit.

**File-size baselines** (`docs/structure-audit/file-size-baseline.json`) are never raised.

- A shrunk baselined file has its baseline lowered to its exact count.
- An unbaselined file fails at 500 lines.
- Several files this plan touches have **no headroom**. A task that adds lines to one first moves code out of it, in the same commit: the extraction is behaviour-neutral and leaves its tests unchanged. The files:

| File | Lines | Status |
|---|---|---|
| `index/migrations/runner.ts` | 1161 | at baseline |
| `connectors/github-sync.ts` | 1194 | at baseline |
| `connectors/bitbucket-sync.ts` | 728 | at baseline |
| `connectors/_lib/gitlab/events.ts` | 509 | at baseline |
| `src/connectors/github-sync.test.ts` | 918 | at baseline; new GitHub tests go in new files |
| `index/item-store.ts` | 490 | unbaselined; 10 lines to the limit |
| `security-invariants/i63-editor-kind.test.ts` | 493 | unbaselined; new I63 tests go in a new file |

**Cross-platform.** Nothing may depend on paths or newlines; source pins normalise `\r\n`.

**Gates**, run from the worktree root:

- `cd packages/gateway && bun test <paths>`;
- `bun run typecheck`;
- `bun run preflight:fast` (expected output `preflight PASSED`).

`preflight:fast` runs no `bun test` suite at all. So every task also runs:

- `cd packages/gateway && bun test src/security-invariants/`;
- every existing test file next to the code it touches, including the second test tree's `packages/gateway/test/unit/connectors/*-sync.test.ts` harnesses.

**Never run whole-repo `bun test`.**

## Review Focus

1. **`items.resolve` by URL.** For a pull request with more than 5 indexed children, `items.resolve`, the pre-review brief and the `agents.why` / `agents.impact` PR subject must all still find the pull request, not answer "ambiguous" or truncate. Pinned in Task 1.
2. **A rate-limited forge.** It must not stall the scheduler or starve `items.fetch`. The pass stops on the first `tryAcquire` miss. Pinned in Task 2, and in each connector task.
3. **A truncated or failed fetch.** It must not delete indexed comments. Pinned in Task 2, and in each connector task.
4. **The pre-review brief.** It must not quote a reviewer's text, and must quote nothing when the owner's person id is unknown. Pinned in Task 3, both through `prreview.run` and through `POST /v1/prereview`.
5. **Standup and negotiate lanes.** They must not see `reviewer_state` or `review_comment` rows, and existing `review` rows must keep their raw `state` casing. Pinned in Tasks 3 and 4.

---

### Task 1: Schema V113, the parent link, and the `resolve_key` fix

**Spec:** Design → Schema (V113); Goals (the latent bug); the body-cap paragraph.

**Files:**

- **Create:**
  - `index/item-parent-v113-sql.ts`, the step's SQL. `audit:status-drift` requires `CURRENT_SCHEMA_VERSION` to equal the highest `index/*-vNNN-sql.ts`.
  - The column-add step, in `index/migrations/column-steps.ts`. Follow V110's pattern: use `db.prepare(...).finalize()` for the `PRAGMA table_info` probe, because a cached statement after `ALTER` locks the file on Windows.
  - `index/migrations/runner-v113.test.ts`.
  - `index/item-children.ts`, holding the child helpers so `item-store.ts` stays under 500 lines.
- **Extract first:** `runner.ts` is at its baseline. Move at least one existing step-registration block out of it, so registering V113 is net zero or negative there.
- **Modify:**
  - `index/item-store.ts`: `parentItemId`, `COALESCE`, `resolve_key` for a child, and calling the cascade from `deleteItemByPrimaryKey`.
  - `index/local-index.ts`: `CURRENT_SCHEMA_VERSION` = 113.
  - `index/migrations/runner.test.ts`, which pins 112.
  - `embedding/routing.ts`: `PROSE_HEAVY_TYPES` gains `github:review`, `github:review_comment`, `gitlab:review_comment` and `bitbucket:review_comment`. `LONG_BODY_TYPES` in `index/body-caps.ts` is derived from it, so it follows.
  - `embedding/routing.test.ts`, which pins the exact membership.
  - `prreview/prreview-build.test.ts`. A lone `review` row no longer resolves by its PR URL (the bug fix), so its `"not_a_pr"` expectation changes to whatever the fixed resolver answers.
  - `docs/schema-reference.md`: a V113 section.
  - Every surface `bun run audit:status-drift` names: `CLAUDE.md`, `GEMINI.md` and `docs/architecture.md`.

**Interfaces:**

- Produces:
  - `upsertIndexedItem(db, row & { parentItemId?: string }, …)`. `upsertIndexedItemForSync` derives its row type from it, so it forwards the field unchanged.
  - `deleteItemByPrimaryKey`, now deleting direct children: one level only, skipping a self-parented row.
  - In `index/item-children.ts`: `listChildItems(db, service: string, parentId: string, types: readonly string[]): { id: string; externalId: string; type: string }[]`. Ordered by `modified_at`, and always filtered by `service`.

Steps:

- [ ] **Step 1: Write the failing tests.**
  - **`runner-v113.test.ts`:**
    - a fresh DB at 113 has `item.parent_item_id` and `idx_item_parent`;
    - rewinding `user_version` to 112 and re-running is a no-op;
    - an existing `type='review'` row with a `resolve_key` has it cleared by the step.
  - **`item-children.test.ts`:**
    - `listChildItems` never returns another service's row for the same parent id;
    - `"a child keeps its parent when re-upserted without one"`;
    - `"a row with a parent has no resolve_key"`;
    - `"deleting a pr deletes its children with their FTS and graph rows"`;
    - `"a self-parented row is not followed"`;
    - `"grandchildren are not deleted"`.
  - **A new `index/resolve-children.test.ts`.** It uses the real schema (`LocalIndex.ensureSchema`), with rows written through `upsertIndexedItem`; `resolve-by-url.test.ts`'s 8-column fake table cannot see `parent_item_id`. The fixture is a pull request with 6 children (`review`, `reviewer_state`, `review_comment`). Their URLs are the pull request's URL plus fragments: `#pullrequestreview-1`, `#discussion_r2`, `#issuecomment-3`, `#note_4`, `#comment-5`. All of these find the pull request:
    - `resolveItemByUrl`;
    - `buildPrereviewBrief` on that URL;
    - `resolvePrSubject` (`agents/_lib/pr-subject.ts`, behind `agents.why` / `agents.impact`).

    `POST /v1/prereview` on that URL does not answer 409.
  - **Body cap and routing.** Each of these is greater than 512, and `isProseHeavy` agrees:
    - `bodyCapForItemType("github", "review")`;
    - `bodyCapForItemType(s, "review_comment")` for each of the three services.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement**, per the Interfaces block and spec Schema.
- [ ] **Step 4: Run them**, plus:
  - `bun test src/index src/prreview src/embedding src/agents/_lib src/ipc/http-server`;
  - `bun test src/security-invariants/`;
  - `bun run typecheck`;
  - `bun run preflight:fast`.

  Expected: PASS.
- [ ] **Step 5: Commit** `feat(gateway): V113 — an item parent link, and child rows no longer collide with their pull request in items.resolve`.

---

### Task 2: The shared review-pass machinery

**Spec:** Design → Which pull requests, and when (Cadence, Budget, Reconciliation).

**Files:**

- **Create:** `connectors/_lib/review-pass.ts` (under `packages/gateway/src`) and its test. `snapshotDue` is already shared in `connectors/_lib/work-snapshot-run.ts`, so nothing moves.
- **Modify:**
  - `sync/sync-capabilities.ts`: two capabilities bound to the syncable's own `serviceId`:
    - `listChildItems(parentId, types)`;
    - `deleteItemById(id)`, which refuses an id belonging to another service.
  - `sync/sync-capabilities.test.ts`, which pins `SYNC_CAPABILITY_NAMES`.
  - `connector-sync-test-helpers.ts`, the test helper that `Pick`s every capability.

**Interfaces:**

Produces, in `review-pass.ts`:

- `REVIEW_PASS_LIMITS = { prs: 20, pagesPerEndpoint: 5, requests: 60 }`.
- `createReviewBudget(service, rateLimiter): ReviewBudget`. It returns `{ take(): Promise<boolean>; spent: number }`. `take()` awaits `tryAcquire` and counts against `requests`, and returns false when out of tokens or at the cap.
- `fetchPagesSameOrigin(firstUrl, fetchPage, budget, maxPages): Promise<{ items, complete: boolean }>`. `complete` is false on a page cap, a budget stop, or an off-origin `next` link, which is never followed.
- `runReviewPassIsolated(service, logger, fn): Promise<void>`. It catches every error, `RateLimitError` included, logs it, and returns.
- `reconcileChildren(caps, parentId, keptExternalIds: ReadonlySet<string>, types)`. It lists the parent's children through `caps.listChildItems`, and deletes any whose `externalId` is not kept through `caps.deleteItemById`. The caller invokes it only when every fetch for that pull request was complete.

Steps:

- [ ] **Step 1: Write the failing tests.**
  - In `review-pass.test.ts`:
    - `"the budget stops at the first tryAcquire miss and never calls acquire"`, using a fake limiter that records calls;
    - `"the budget stops at 60 requests"`;
    - `"paging stops at the page cap and reports incomplete"`;
    - `"an off-origin next link is not followed and reports incomplete"`;
    - `"an error inside the isolated pass is logged and does not throw"`;
    - `"reconcile deletes only children missing from the kept set"`.
  - In `sync-capabilities.test.ts`:
    - the name list includes the two new capabilities;
    - `deleteItemById` refuses another service's id;
    - `listChildItems` returns only the bound service's rows.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them**, plus `bun test src/sync src/connectors/_lib`, `bun test src/security-invariants/`, `bun run typecheck` and `bun run preflight:fast`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(gateway): a budgeted, isolated review pass the forge connectors share`.

---

### Task 3: The GitHub review pass, and the pre-review brief owner filter

**Spec:** Design → Item types (`review`, `review_comment`), Which pull requests (GitHub), Non-goals (the pre-review brief).

**Files:**

- **Extract first:** `connectors/github-sync.ts` is at its baseline. Move `upsertReview` and `processPullRequestReviewPayload` into a new `connectors/_lib/github/reviews.ts`. Then, in that file, give events-feed reviews `author_name` and `parentItemId`.
- **Create:**
  - `connectors/_lib/github/review-pass.ts`, the pass itself;
  - its test file. New GitHub tests go in new files, because `src/connectors/github-sync.test.ts` is at its baseline.
- **Modify:**
  - `connectors/github-sync.ts`: only the `reviewsAt` cursor field and one call after `runGithubSnapshots`, offset by the extraction.
  - `prreview/prreview-notes.ts`: `reviewsFor` gains an `ownerPersonId: string | null` parameter. `null` returns no notes; a value filters on `author_id`.
  - `prreview/prreview-build.ts`: `buildPrereviewBrief` gains the same parameter and passes it through. It stays synchronous.
  - `ipc/prreview-rpc.ts` and `ipc/http-server/prereview-read.ts`: each resolves the owner's person id before calling the builder, using the resolver the gateway already uses for "self".

**Interfaces:**

- Consumes everything from Task 2, and `parentItemId` from Task 1.
- The open set is the `authored_open` snapshot's pull requests: the hits it already upserts.
- Endpoints: `GET /repos/{r}/pulls/{n}/reviews`, `GET /repos/{r}/pulls/{n}/comments` and `GET /repos/{r}/issues/{n}/comments`.

Steps:

- [ ] **Step 1: Write the failing tests.** Follow the existing github-sync fetch-stub style.
  - The pass:
    - `"received reviews are indexed as review rows under their pull request"`: raw state kept, `author_name` set, parent set, no `resolve_key`;
    - `"a PENDING review is skipped"`;
    - `"line comments and conversation comments become review_comment rows"`: `kind`, `path`, `line`, `in_reply_to`;
    - `"an outdated line comment falls back to original_line"`;
    - `"the pass covers at most 20 open pull requests, most recently updated first"`;
    - `"the pass runs at most once per snapshot interval, independent of the snapshot searches' rate limit"`;
    - `"a full fetch reconciles a deleted comment; a truncated fetch keeps it"`;
    - `"a rate-limited pass stops without failing the sync tick"`.
  - The events feed:
    - `"an events-feed review gets author_name and its parent, and keeps resolve_key NULL"`;
    - `"a review the owner wrote, fetched by both the events feed and the pass, stays one row and keeps its parent"`.
  - The pre-review brief:
    - `"prreview notes quote only the owner's reviews"`;
    - `"prreview notes are empty when the owner's person id is unresolved"`;
    - the same two, through `prreview.run` and through `POST /v1/prereview`.
  - Other readers: `"negotiate lanes and standup see no review_comment or reviewer_state rows, and a review row's state keeps its raw casing"`.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them**, plus:
  - `bun test src/connectors src/prreview src/agents src/ipc/prreview-rpc* src/ipc/http-server src/graph`;
  - `bun test test/unit/connectors/github-sync.test.ts`;
  - `bun test src/security-invariants/`;
  - `bun run typecheck`;
  - `bun run preflight:fast`.

  Expected: PASS.
- [ ] **Step 5: Commit** `feat(gateway): index the reviews and comments on the owner's open GitHub pull requests`.

---

### Task 4: The GitLab review pass

**Spec:** Design → Item types (`reviewer_state`, `review_comment`), the per-forge table, Which pull requests (GitLab).

**Files:**

- **Extract first:** `connectors/_lib/gitlab/events.ts` is at its baseline. Move its private `storedPrFields` into a new exported `connectors/_lib/gitlab/stored-pr.ts`, so the pass can reuse it. Net lines in `events.ts` must not grow.
- **Create:** `connectors/_lib/gitlab/review-pass.ts` and its test.
- **Modify:**
  - `connectors/gitlab-sync.ts`: the pass call, and accepting the snapshot interval in its options.
  - `connectors/_lib/gitlab/cursor.ts`: the `reviewsAt` field.
  - `assemble-sync-registrations.ts`: pass `snapshotInterval` to `createGitlabSyncable`.

**Interfaces:**

- Endpoints:
  - `GET /merge_requests?scope=created_by_me&state=opened&order_by=updated_at&sort=desc`;
  - `GET /projects/:id/merge_requests/:iid/reviewers`;
  - `GET /projects/:id/merge_requests/:iid/discussions`.
- The repo path comes from `references.full`.
- The pull request row is upserted through `storedPrFields`, so stored fields survive.

Steps:

- [ ] **Step 1: Write the failing tests.**
  - `"open authored MRs are listed by updated_at and upserted as pr rows keeping stored fields"`.
  - `"review_state maps to reviewer_state rows; unreviewed and review_started are skipped"`.
  - `"a reviewer_state row keeps its modifiedAt until the state changes"`.
  - `"a 404 from /reviewers records no verdicts and still indexes comments"`.
  - `"discussion notes become review_comment rows; system notes are skipped; in_reply_to is the discussion's first note"`.
  - `"reviewer_state metadata has number, not pr_number, so syncReviewGraph emits nothing"`.
  - `"reviewer_state and review_comment rows carry author_name"`.
  - `"standup and negotiate lanes see no reviewer_state rows"`.
  - `"the snapshot interval reaches the GitLab syncable"`.
  - The budget, isolation, 20-PR cap and reconciliation cases, as in Task 3.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them**, plus:
  - `bun test src/connectors src/graph src/agents`;
  - `bun test test/unit/connectors/gitlab-sync.test.ts`, if it exists;
  - `bun test src/security-invariants/`;
  - `bun run typecheck`;
  - `bun run preflight:fast`.

  Expected: PASS.
- [ ] **Step 5: Commit** `feat(gateway): index the reviewers and discussions on the owner's open GitLab merge requests`.

---

### Task 5: The Bitbucket review pass

**Spec:** Design → Item types, the per-forge table, Which pull requests (Bitbucket).

**Files:**

- **Extract first:** `connectors/bitbucket-sync.ts` is at its baseline. Move its private `withStoredBranch` helper, and the PR upsert it serves, into a new exported `connectors/_lib/bitbucket/pr-upsert.ts`.
- **Create:** `connectors/_lib/bitbucket/review-pass.ts` and its test.
- **Modify:**
  - `connectors/bitbucket-sync.ts`: the `reviewsAt` and owner `uuid` cursor fields, and one pass call, offset by the extraction.
  - `assemble-sync-registrations.ts`: pass `snapshotInterval` to `createBitbucketSyncable`.

**Interfaces:**

- Endpoints:
  - `GET /user`;
  - `GET /workspaces/{ws}/pullrequests/{uuid}?state=OPEN&sort=-updated_on`, once per distinct workspace. The connector keeps no workspace list of its own, so the workspaces are the `workspace` prefixes of the `workspace/slug` entries in its `pendingRepos` / synced repo list;
  - `GET /repositories/{ws}/{repo}/pullrequests/{id}`, for `participants`;
  - `GET …/pullrequests/{id}/comments`.
- The pull request row is upserted through the extracted `withStoredBranch`.

Steps:

- [ ] **Step 1: Write the failing tests.**
  - `"open authored PRs are listed per workspace by updated_on and upserted keeping the stored branch"`.
  - `"workspaces are derived from the synced repos, each listed once"`.
  - `"participants from the PR detail become reviewer_state rows with participated_on; a participant with no verdict is skipped"`.
  - `"inline and conversation comments become review_comment rows; deleted comments are skipped"`.
  - `"reviewer_state and review_comment rows carry author_name"`.
  - `"the owner uuid is cached in the cursor"`.
  - `"the snapshot interval reaches the Bitbucket syncable"`.
  - The budget, isolation, 20-PR cap and reconciliation cases, as in Task 3.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them**, plus:
  - `bun test src/connectors`;
  - `bun test test/unit/connectors/bitbucket-sync.test.ts`, if it exists;
  - `bun test src/security-invariants/`;
  - `bun run typecheck`;
  - `bun run preflight:fast`.

  Expected: PASS.
- [ ] **Step 5: Commit** `feat(gateway): index the reviewers and comments on the owner's open Bitbucket pull requests`.

---

### Task 6: `items.reviews`, and I63

**Spec:** Design → The read: `items.reviews`; Invariants.

**Files:**

- **Modify:**
  - `packages/gateway/src/ipc/items-rpc.ts` (182 lines, so it has room) and its dispatcher registration;
  - `docs/SECURITY-INVARIANTS.md`: the I63 served reads, and the I5 `items` prose list;
  - `.claude/commands/nimbus-ipc.md`: the `items.reviews` row.
- **Tests:**
  - a new `security-invariants/i63-editor-kind-reviews.test.ts`;
  - the I5 LAN test, pinning `items.reviews` refused;
  - the I7 allowlist test: add `expect(list).not.toMatch(/"items\.reviews"/)`;
  - the RPC's own test file.

**Interfaces:**

- Consumes `listChildItems` (Task 1).
- Produces `items.reviews` `{ id }` →
  - `{ found: false }`, or
  - `{ found: true, pr: { id, service, title, url }, reviews: Entry[], comments: Entry[], truncated: boolean }`.

  `Entry` is as in spec "The read".

Steps:

- [ ] **Step 1: Write the failing tests.**
  - `"items.reviews returns a pr's reviews and comments, oldest first, with normalised state"`: a raw `APPROVED` comes out as `approved`.
  - `"comments are the newest 500, truncated beyond"`.
  - `"reviews cap at 100"`.
  - `"each entry carries authorId, authorName, state, kind, path, line, inReplyTo, body, url and modifiedAt"`.
  - `"an unknown key, a missing id, an empty id and a non-string id are -32602; a non-pr id is found:false"`.
  - I63: `"editor, cli and ui are served items.reviews; mcp and unknown are refused before any query"`. Check the side effect: either the database is never read, or a query spy shows 0 calls.
  - I5: `"items.reviews is refused over LAN"`.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement**, and extend the I63 statement (triple rule).
- [ ] **Step 4: Run them**, plus `cd packages/gateway && bun test src/security-invariants/ src/ipc`, `bun run typecheck` and `bun run preflight:fast`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(gateway): items.reviews — a pull request's reviews and comments for the owner's connections (I63)`.

---

### Task 7: Docs and the full gate

**Files:**

- Modify:
  - `docs/roadmap.md`: tick the Phase 8.5 "Reviews you receive" row, with the spec's stated bounds and "the typed client method ships separately", and update the status line;
  - `docs/CHANGELOG.md`: a 2026-12-03 entry in the house shape;
  - `docs/architecture.md`: only where it describes review indexing or the `item` schema.

Steps:

- [ ] **Step 1: Write the docs.**
- [ ] **Step 2: Run the gate:**
  - `bun run typecheck`;
  - `bun run lint`. The only expected output is the 3 pre-existing infos in `service-config-catalog-ref.test.ts`, `auth-flexera.ts` and `codeowners.test.ts`.
  - `bunx markdownlint-cli2` on the changed docs;
  - `bun run preflight:fast`;
  - `cd packages/gateway && bun test src/security-invariants/`;
  - `bun run test`. Compare it against the known Windows failures: 9 toolgen `ERR_TOOLGEN_SANDBOX_DEGRADED` failures, and the `withServerListing` suite-order leak. Report any other failure.
- [ ] **Step 3: Commit** `docs(roadmap): Phase 8.5 reviews you receive shipped`.
