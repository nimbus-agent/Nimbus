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

- Every review or comment row written by the review pass carries `parentItemId`, the pull request's item id (`itemPrimaryKey(service, prExternalId)`).
- A row with a parent is written with `resolve_key = NULL`.

**Upsert.** On conflict, `parent_item_id = COALESCE(excluded.parent_item_id, item.parent_item_id)`.

**Budget.**

- The review pass calls `ctx.rateLimiter.tryAcquire(service)` and never `acquire`.
- Caps are 20 pull requests, 5 pages per endpoint per pull request, and 60 requests per pass. These are constants.
- When the pass runs out of tokens or hits a cap, it stops, and the next interval resumes.
- **Isolation:** an error inside the pass ends the pass only, never the main sync tick.
- **Paging:** every `next` link is followed only when it shares the connector's origin.

**Reconciliation.** A pull request's children are deleted only after every fetch for that pull request completes untruncated.

**Cadence.**

- `[briefing] snapshot_interval_minutes` (default 15) drives the pass.
- Each connector's cursor carries `reviewsAt`.
- The due check is one shared helper in `connectors/_lib`.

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
- `index/migrations/runner.ts` may not grow.

**Cross-platform.** Nothing may depend on paths or newlines; source pins normalise `\r\n`.

**Gates**, run from the worktree root:

- `cd packages/gateway && bun test <paths>`;
- `bun run typecheck`;
- `bun run preflight:fast` (expected output `preflight PASSED`);
- `cd packages/gateway && bun test src/security-invariants/`, which `preflight:fast` does not run.

**Never run whole-repo `bun test`.**

## Review Focus

1. **`items.resolve` by URL.** For a pull request with more than 5 indexed children, it must still find the pull request, not answer "ambiguous" or truncate. Pinned in Task 1.
2. **A rate-limited forge.** It must not stall the scheduler or starve `items.fetch`. The pass stops on the first `tryAcquire` miss. Pinned in Task 2, and in each connector task.
3. **A truncated or failed fetch.** It must not delete indexed comments. Pinned in Task 2, and in each connector task.
4. **The pre-review brief.** It must not quote a reviewer's text, and must quote nothing when the owner's person id is unknown. Pinned in Task 3.
5. **Standup and negotiate lanes.** They must not see `reviewer_state` or `review_comment` rows, and existing `review` rows must keep their raw `state` casing. Pinned in Tasks 3 and 4.

---

### Task 1: Schema V113, the parent link, and the `resolve_key` fix

**Spec:** Design → Schema (V113); Goals (the latent bug); the body-cap paragraph.

**Files:**

- Create: the V113 column step (in `packages/gateway/src/index/migrations/column-steps.ts`, following its `PRAGMA table_info` pattern) and `index/migrations/runner-v113.test.ts`.
- Modify:
  - `index/item-store.ts`: `parentItemId`, `COALESCE`, `resolve_key` for a child, the delete cascade.
  - `index/local-index.ts`: `CURRENT_SCHEMA_VERSION` = 113.
  - `index/body-caps.ts` and `embedding/routing.ts`: put `review` and `review_comment` on the prose-heavy cap.
  - `docs/schema-reference.md`: a V113 section.
  - Every schema-version surface `bun run audit:status-drift` names, including the `CLAUDE.md` / `GEMINI.md` "schema V…" line.

**Interfaces:**

- Produces:
  - `upsertIndexedItem(db, row & { parentItemId?: string }, …)` and `upsertIndexedItemForSync` pass-through;
  - `deleteItemByPrimaryKey` deleting direct children, one level, skipping a self-parented row;
  - `listChildItemIds(db, parentId: string, types: readonly string[]): string[]` in `index/item-store.ts`, ordered by `modified_at`.

Steps:

- [ ] **Step 1: Write the failing tests.**
  - **`runner-v113.test.ts`:**
    - a fresh DB at 113 has `item.parent_item_id` and `idx_item_parent`;
    - rewinding `user_version` to 112 and re-running is a no-op;
    - an existing `type='review'` row with a `resolve_key` has it cleared by the step.
  - **In `index/item-store.test.ts`, or a new sibling file if that one is at its baseline:**
    - `"a child keeps its parent when re-upserted without one"`;
    - `"a row with a parent has no resolve_key"`;
    - `"deleting a pr deletes its children with their FTS and graph rows"`;
    - `"a self-parented row is not followed"`;
    - `"grandchildren are not deleted"`.
  - **`index/resolve-by-url` test:** `"items.resolve by URL finds a pr with 6 review and comment children"`. Its URLs share the pull request's URL plus fragments such as `#pullrequestreview-1`, `#discussion_r2` and `#issuecomment-3`.
  - **Body cap:** `bodyCapForItemType("review_comment")` is greater than 512.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement** per the Interfaces block and spec Schema.
- [ ] **Step 4: Run them** plus `bun test src/index src/prreview src/agents/_lib/pr-subject*`, `bun run typecheck` and `bun run preflight:fast`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(gateway): V113 — an item parent link, and child rows no longer collide with their pull request in items.resolve`.

---

### Task 2: The shared review-pass machinery

**Spec:** Design → Which pull requests, and when (Cadence, Budget, Reconciliation).

**Files:**

- Create:
  - `connectors/_lib/review-pass.ts` (under `packages/gateway/src`) and its test;
  - `connectors/_lib/snapshot-due.ts`: move `snapshotDue` here from `github-sync.ts`, and re-point GitHub's import.
- Modify: `sync/sync-capabilities.ts`, adding a child-listing capability backed by Task 1's `listChildItemIds`.

**Interfaces:**

- Produces, in `review-pass.ts`:
  - `REVIEW_PASS_LIMITS = { prs: 20, pagesPerEndpoint: 5, requests: 60 }`.
  - `createReviewBudget(service, rateLimiter): ReviewBudget`. It returns `{ take(): boolean; spent: number }`. `take()` calls `tryAcquire` and counts against `requests`, and returns false when out of tokens or at the cap.
  - `fetchPagesSameOrigin(firstUrl, fetchPage, budget, maxPages)`. It returns `{ items, complete: boolean }`, where `complete` is false on a page cap, a budget stop, or an off-origin `next` link, which is never followed.
  - `runReviewPassIsolated(service, logger, fn): Promise<void>`. It catches every error, `RateLimitError` included, logs it, and returns.
  - `reconcileChildren(caps, parentId, keptIds: ReadonlySet<string>, types)`. It deletes children not in `keptIds`. The caller invokes it only when every fetch for that pull request was complete.
- Produces, in `snapshot-due.ts`: `snapshotDue(prevMs: number | undefined, nowMs: number, intervalMs: number): boolean`, with unchanged behaviour.

Steps:

- [ ] **Step 1: Write the failing tests** in `review-pass.test.ts`:
  - `"the budget stops at the first tryAcquire miss and never calls acquire"`, using a fake limiter that records calls;
  - `"the budget stops at 60 requests"`;
  - `"paging stops at the page cap and reports incomplete"`;
  - `"an off-origin next link is not followed and reports incomplete"`;
  - `"an error inside the isolated pass is logged and does not throw"`;
  - `"reconcile deletes only children missing from the kept set"`.

  Run the existing `github-sync` tests to confirm the `snapshotDue` move is behaviour-neutral.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them**, plus `bun test src/connectors/github-sync*`, `bun run typecheck` and `bun run preflight:fast`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(gateway): a budgeted, isolated review pass the forge connectors share`.

---

### Task 3: The GitHub review pass, and the pre-review brief owner filter

**Spec:** Design → Item types (`review`, `review_comment`), Which pull requests (GitHub), Non-goals (the pre-review brief).

**Files:**

- Modify:
  - `packages/gateway/src/connectors/github-sync.ts`: run the pass after `runGithubSnapshots` behind `reviewsAt`, and add `author_name` to `upsertReview`'s metadata. If the file is at its size baseline, put the pass in a new `connectors/_lib/github/review-pass.ts`.
  - `prreview/prreview-notes.ts`: add the owner filter, failing closed.
- Create: the pass's test file.

**Interfaces:**

- Consumes everything from Task 2, and `parentItemId` from Task 1.
- The open set is the `authored_open` snapshot's pull requests: the hits it already upserts.
- Endpoints: `GET /repos/{r}/pulls/{n}/reviews`, `GET /repos/{r}/pulls/{n}/comments` and `GET /repos/{r}/issues/{n}/comments`.

Steps:

- [ ] **Step 1: Write the failing tests.** Use the existing github-sync fetch-stub style.
  - `"received reviews are indexed as review rows under their pull request"`: raw state kept, `author_name` set, parent set, no `resolve_key`.
  - `"a PENDING review is skipped"`.
  - `"line comments and conversation comments become review_comment rows"`: `kind`, `path`, `line`, `in_reply_to`.
  - `"an outdated line comment falls back to original_line"`.
  - `"the pass runs at most once per snapshot interval, independent of the snapshot searches' rate limit"`.
  - `"a full fetch reconciles a deleted comment; a truncated fetch keeps it"`.
  - `"a rate-limited pass stops without failing the sync tick"`.
  - `"a review the owner wrote, fetched by both the events feed and the pass, stays one row and keeps its parent"`.
  - Pre-review brief:
    - `"prreview notes quote only the owner's reviews"`;
    - `"prreview notes are empty when the owner's person id is unresolved"`.
  - `"negotiate lanes and standup see no review_comment rows"`.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them**, plus `bun test src/connectors/github-sync* src/prreview src/agents`, `bun run typecheck` and `bun run preflight:fast`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(gateway): index the reviews and comments on the owner's open GitHub pull requests`.

---

### Task 4: The GitLab review pass

**Spec:** Design → Item types (`reviewer_state`, `review_comment`), the per-forge table, Which pull requests (GitLab).

**Files:**

- Modify: `packages/gateway/src/connectors/gitlab-sync.ts`, adding the `reviewsAt` cursor field and the pass call.
- Create: `connectors/_lib/gitlab/review-pass.ts` and its test.

**Interfaces:**

- Endpoints:
  - `GET /merge_requests?scope=created_by_me&state=opened&order_by=updated_at&sort=desc`;
  - `GET /projects/:id/merge_requests/:iid/reviewers`;
  - `GET /projects/:id/merge_requests/:iid/discussions`.
- The repo path comes from `references.full`.
- The pull request row is upserted through the existing `storedPrFields` path, so stored fields survive.

Steps:

- [ ] **Step 1: Write the failing tests.**
  - `"open authored MRs are listed by updated_at and upserted as pr rows keeping stored fields"`.
  - `"review_state maps to reviewer_state rows; unreviewed and review_started are skipped"`.
  - `"a reviewer_state row keeps its modifiedAt until the state changes"`.
  - `"a 404 from /reviewers records no verdicts and still indexes comments"`.
  - `"discussion notes become review_comment rows; system notes are skipped; in_reply_to is the discussion's first note"`.
  - `"reviewer_state metadata has number, not pr_number, so syncReviewGraph emits nothing"`.
  - `"standup sees no reviewer_state rows"`.
  - The budget, isolation and reconciliation cases, as in Task 3.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them**, plus `bun test src/connectors/gitlab* src/connectors/_lib/gitlab src/graph src/agents`, `bun run typecheck` and `bun run preflight:fast`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(gateway): index the reviewers and discussions on the owner's open GitLab merge requests`.

---

### Task 5: The Bitbucket review pass

**Spec:** Design → Item types, the per-forge table, Which pull requests (Bitbucket).

**Files:**

- Modify: `packages/gateway/src/connectors/bitbucket-sync.ts`. It gets the `reviewsAt` cursor field, the owner `uuid` cached from `GET /user`, and the pass call.
- Create: `connectors/_lib/bitbucket/review-pass.ts`, or a sibling following the file's layout, plus its test.

**Interfaces:**

- Endpoints:
  - `GET /user`;
  - `GET /workspaces/{ws}/pullrequests/{uuid}?state=OPEN&sort=-updated_on`, for each workspace the connector already syncs;
  - `GET /repositories/{ws}/{repo}/pullrequests/{id}`, for `participants`;
  - `GET …/pullrequests/{id}/comments`.
- The pull request row is upserted through the existing `withStoredBranch` path.

Steps:

- [ ] **Step 1: Write the failing tests.**
  - `"open authored PRs are listed per workspace by updated_on and upserted keeping the stored branch"`.
  - `"participants from the PR detail become reviewer_state rows with participated_on; a participant with no verdict is skipped"`.
  - `"inline and conversation comments become review_comment rows; deleted comments are skipped"`.
  - `"the owner uuid is cached in the cursor"`.
  - The budget, isolation and reconciliation cases, as in Task 3.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them**, plus `bun test src/connectors/bitbucket*`, `bun run typecheck` and `bun run preflight:fast`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(gateway): index the reviewers and comments on the owner's open Bitbucket pull requests`.

---

### Task 6: `items.reviews`, and I63

**Spec:** Design → The read: `items.reviews`; Invariants.

**Files:**

- Modify:
  - `packages/gateway/src/ipc/items-rpc.ts` (or a new `ipc/items-reviews-rpc.ts` if it would grow past its limit) and its dispatcher registration;
  - `docs/SECURITY-INVARIANTS.md`: the I63 served reads, and the I5 `items` prose list;
  - `.claude/commands/nimbus-ipc.md`: the `items.reviews` row.
- Tests:
  - `security-invariants/i63-editor-kind*.test.ts`, extended;
  - the I5 LAN test, pinning `items.reviews` refused;
  - the I7 allowlist test, unchanged but asserting its absence;
  - the RPC's own test file.

**Interfaces:**

- Consumes `listChildItemIds` (Task 1).
- Produces `items.reviews` `{ id }` →
  - `{ found: false }`, or
  - `{ found: true, pr: { id, service, title, url }, reviews: Entry[], comments: Entry[], truncated: boolean }`.

  `Entry` is as in spec "The read".

Steps:

- [ ] **Step 1: Write the failing tests.**
  - `"items.reviews returns a pr's reviews and comments, oldest first, with normalised state"`: a raw `APPROVED` comes out as `approved`.
  - `"comments are the newest 500, truncated beyond"`.
  - `"an unknown key is -32602; a non-pr id is found:false"`.
  - I63: `"editor, cli and ui are served items.reviews; mcp and unknown are refused before any query"`. Check the side effect by asserting the database was never read, or a query spy shows 0 calls.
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
