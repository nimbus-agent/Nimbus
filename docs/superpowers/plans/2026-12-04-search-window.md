# A time window on `index.searchRanked` — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the editor rank only recent items. `index.searchRanked` gains optional `sinceMs` / `untilMs`, an inclusive window on `item.modified_at`, applied inside every retrieval statement. The keyword caps, the fusion and the final slice count only in-window items; the vector arm's cut cannot, because `vec0` fixes its top `k` before the window applies, so all of its candidates can lie outside the window, and under a window it asks for the maximum `k` (500). Without a window, nothing changes. No migration, no audience change, no invariant change.

**Architecture:**

- **The keyword-only path.** `LocalIndex.searchFiltersAndParams` and the `IndexSearchQuery` type move unchanged into a new `index/search-filters.ts` (so the at-baseline `local-index.ts` shrinks), and the filter builder gains the two bounds. That one function feeds the FTS statement, the browse statement and `pointInTimeFacts`.
- **The hybrid path.** The dormant `since` option of the BM25 and vector arms gains an `until` partner. `buildHybridSearchOptions` maps the query's window onto them, and `vectorCandidateLimit` asks for the maximum `k` (500) under a window, as it does under `at`.
- **The wire.** `index.searchRanked` parses the two bounds strictly (`-32602` for a malformed one, for `untilMs < sinceMs`, and for either alongside `at`), and validates params before the embedding-readiness check.

**Tech Stack:** Bun, TypeScript (strict), bun:sqlite, sqlite-vec, `bun test`, Biome.

**Spec:** `docs/superpowers/specs/2026-12-04-search-window-design.md`. The spec is the authority. Every task reads the spec section it names before starting.

## Global Constraints

**The window.**

- Two optional params, `sinceMs` and `untilMs`, each a non-negative safe integer (`Number.isSafeInteger(v) && v >= 0`). Absent, `undefined` or `null` means no bound.
- Inclusive on `item.modified_at`: `i.modified_at >= ?` and `i.modified_at <= ?`. Never `synced_at`.
- `-32602`, each message starting with the method name, `index.searchRanked`, then a colon:
  - `sinceMs must be a non-negative integer` / `untilMs must be a non-negative integer`;
  - `untilMs must be >= sinceMs`;
  - `at does not compose with sinceMs or untilMs`, judged on raw presence (any non-null value of either key), checked before `at`'s value is parsed.
- Every bound is a bound parameter (I9). No string interpolation of a number into SQL, not even for display.

**Before top-k, everywhere.** The window is a conjunct in the `WHERE` of:

- the keyword-only FTS statement and the browse statement (through `searchFiltersAndParams`);
- the hybrid BM25 statement (`loadBm25Hits`);
- the vector statement (`buildVectorChunkQuery`), after the `CROSS JOIN item i` and before the channel and `at` terms.

Never a filter over a sliced page, a `LIMIT`ed list or the fused result. Fusion is not changed.

**No window, no change.** With both bounds absent, every statement's SQL text and params are byte-for-byte what they are today, and `vectorCandidateLimit` returns what it returns today.

**The vector arm.** `vectorCandidateLimit(limit, { pointInTime, windowed })` returns 500 when either is true, else `min(500, limit * 25)`. `windowed` is `opts.since !== undefined || opts.until !== undefined`, so `sinceMs: 0` counts as a window. (As first built, `windowed` and both hybrid arms kept the dormant `since`'s `> 0` guard; PR review found that `sinceMs: 0` then bounded the keyword-only path but neither hybrid arm, which differ for a pre-1970 filesystem mtime, stored negative. No in-process caller sets `since`, so the guard is now `!== undefined` everywhere.)

**`at` stays as it is.** `at` still requires `envelope: true`; its clause, its params-last position in every statement, and its disclosure are unchanged.

**The handler order.** In `rpcIndexSearchRanked`, `buildSearchRankedQuery(rec)` moves above `assertSemanticSearchReady(ctx, options.semantic)`. Two lines swap; `inline-handlers.ts` (512, at baseline) does not grow.

**Unchanged surfaces.** No kind gate, no `lan-rpc.ts` entry, no Tauri `ALLOWED_METHODS` change, no HTTP route, no `server.ts` change, no migration, no `CURRENT_SCHEMA_VERSION` change, no `docs/SECURITY-INVARIANTS.md` change, no `security-invariants/` test change. The result shapes (bare array, envelope) are unchanged.

**No ordering dependency on #2313.** This slice touches no migration. If #2313 (consent history, V114) merges first, the one possible interaction is a new required `ServerCtx` field (`noteUndeclaredAuditRead`): a `ServerCtx` fake written in Task 2 then needs it, and `bun run typecheck:tests` finds it.

**File-size baselines** (`docs/structure-audit/file-size-baseline.json`) are never raised.

- A shrunk baselined file has its baseline lowered to its exact count.
- An unbaselined file fails at 500 lines.
- **No headroom:**
  - `packages/gateway/src/index/local-index.ts` (1082, at baseline). It must shrink: `searchFiltersAndParams` and `IndexSearchQuery` move to `index/search-filters.ts`; lower the baseline exactly;
  - `packages/gateway/src/ipc/server/inline-handlers.ts` (512, at baseline): the two-line swap only;
  - `packages/gateway/src/ipc/server/inline-handlers.test.ts` (1232), `packages/gateway/src/index/local-index.test.ts` (2246), `packages/gateway/src/search/hybrid-internal.test.ts` (883), `packages/gateway/src/search/vec-store.test.ts` (568), `packages/gateway/src/search/vec-store-join-order.test.ts` (516), `packages/gateway/src/ipc/lan-rpc.test.ts` (665): all at baseline; **not touched**. New cases go in new files.
- Headroom (all unbaselined, limit 500), gateway `src/`: `ipc/server/index-search-ranked.ts` 118, `index/hybrid-search-options.ts` 46, `search/hybrid-types.ts` 45, `search/hybrid-internal.ts` 335, `search/dual-search.ts` 43, `search/vec-store.ts` 162, `search/hybrid-at.test.ts` 47, `search/vec-store-at.test.ts` 105, `index/local-index-at.test.ts` 138.

**Types.** `exactOptionalPropertyTypes` is on: an optional field is an absent key, never a key holding `undefined`. Build objects with conditional spreads, as `dual-search.ts` does.

**Cross-platform.** LF line endings in every file. No path or newline assumptions; a source pin normalises `\r\n` before matching.

**Regex and escapes.** After writing any regex or `\r\n` into a file, re-read the file: heredocs have eaten backslashes before.

**Sorting.** In new code, `.toSorted((a, b) => …)` with a comparator; never a comparator-less sort, and no `.sort` inside an expression.

**Coverage.** Per-file floors on CI Linux: 85% lines and 80% branches for every new or touched source file, `index/search-filters.ts`, `ipc/server/index-search-ranked.ts`, `search/hybrid-internal.ts` and `search/vec-store.ts` included. Each refusal arm of the parser, the `null` bound, the `at` refusal and both arms of `windowed` must be exercised.

**Sonar.** Cognitive complexity ≤15 per function (split the parser into one helper per bound); no `NOSONAR`.

**CodeQL.** No host-literal substring or regex checks in tests.

**Gates**, run from the worktree root (`C:/gitrep/Nimbus-wt-search`):

- the tests next to the files the task touches, `cd packages/gateway && bun test <paths>`;
- `cd packages/gateway && bun test src/security-invariants/`, every task, because `preflight:fast` runs no bun test suites;
- `bun run typecheck`, which covers `src/**` only;
- `bun run typecheck:tests`, every task (each touches `test`-side files), which must report **0 new errors**;
- `bun run preflight:fast` (expected output `preflight PASSED`);
- `bunx markdownlint-cli2` on every changed Markdown file.

**Never run whole-repo `bun test`.** The full suite is `bun run test`, in Task 3 only.

## Review Focus

1. **Before top-k.** No path filters after a `LIMIT`, a slice or fusion. The vector arm's KNN `k` is the exception the window cannot precede (`vec0` fixes it inside `MATCH`); it is a stated recall bound. Pinned in Task 1 by fixtures with more out-of-window matches than each cap, which a post-filter would answer with nothing.
2. **No window, no change.** Unwindowed SQL text and params are unchanged in every statement, and `vectorCandidateLimit` is unchanged unwindowed. Pinned in Task 1.
3. **Strict params.** A malformed bound is never ignored; `at` with a window is refused on raw presence. Pinned in Task 2.
4. **`at`'s params stay last** in the vector statement and the BM25 statement. Pinned in Task 1 (the existing `vec-store-at.test.ts` case plus a windowed one).
5. **`local-index.ts` shrinks**, its baseline is lowered exactly, and no import cycle appears. Pinned in Task 1 by `audit:file-size` and `audit:boundaries`.
6. **The audience is unchanged.** No diff in `lan-rpc.ts`, `gateway_bridge.rs`, `server.ts`, the HTTP server or `SECURITY-INVARIANTS.md`. Checked by `git diff --stat` in Task 3.

---

### Task 1: The window in every search arm

**Spec:** What the code says (the ranking pipeline; the dormant lower bound; indexes); Design → The query type; The hybrid path. Stated bounds (the vector arm).

**Files:**

- Create (under `packages/gateway/src`):
  - `index/search-filters.ts`: `IndexSearchQuery` (moved, plus `sinceMs?` / `untilMs?` with the spec's doc comment) and `searchFiltersAndParams(query, at?)` (moved from the private static, plus the two bounds after the type filter and before `at`);
  - `index/local-index-window.test.ts`: the keyword-only and browse cases;
  - `search/hybrid-window.test.ts`: the BM25 arm, the vector arm, fusion and `vectorCandidateLimit` cases.
- Modify:
  - `packages/gateway/src/index/local-index.ts`: delete the static and the type; `import { searchFiltersAndParams } from "./search-filters.ts"`; `export type { IndexSearchQuery } from "./search-filters.ts"`; the two call sites (`searchRanked`, `pointInTimeFacts`) call the module function;
  - `docs/structure-audit/file-size-baseline.json`: lower `local-index.ts` to its exact new count;
  - `packages/gateway/src/index/hybrid-search-options.ts`: the `query` parameter type gains `sinceMs?` / `untilMs?`; map them to `opts.since` / `opts.until` when set;
  - `packages/gateway/src/search/hybrid-types.ts`: `until?: number` on `HybridSearchOptions`;
  - `packages/gateway/src/search/hybrid-internal.ts`: `loadBm25Hits` appends `AND i.modified_at <= ?` for `until` right after the `since` term; `runVectorSearch` forwards `until` and passes `windowed` to `vectorCandidateLimit`; the inline `dualOpts` type gains `until?`;
  - `packages/gateway/src/search/dual-search.ts`: `until?` on `DualSearchOptions`, forwarded by `searchOneTable`;
  - `packages/gateway/src/search/vec-store.ts`: `until?` on `VectorSearchChunkOptions`; `AND i.modified_at <= ?` right after the `since` term;
  - `packages/gateway/src/search/hybrid-at.test.ts`: its four `vectorCandidateLimit` calls pass `windowed: false`, in place.

**Interfaces:**

- Produces `searchFiltersAndParams(query: IndexSearchQuery, at?: AtClause): { filters: string[]; params: Array<string | number>; whereExtra: string }`, behaviour unchanged for a query with no window.
- Produces `IndexSearchQuery.sinceMs?: number` and `IndexSearchQuery.untilMs?: number`, still importable from `index/local-index.ts`.
- Produces `vectorCandidateLimit(limit: number, query: { readonly pointInTime: boolean; readonly windowed: boolean }): number`.
- Produces `until?: number` on `HybridSearchOptions`, `DualSearchOptions` and `VectorSearchChunkOptions`.
- Inert on the wire until Task 2 sets the fields; in-process callers set nothing, so nothing changes for them.

Steps:

- [ ] **Step 1: Write the failing tests.**
  - `index/local-index-window.test.ts`, on a real in-memory index (`LocalIndex.ensureSchema`, items through `upsertIndexedItem` with chosen `modifiedAt`), calling `searchRanked` and `searchRankedAsync` with no embedding runtime:
    - `"with no window the FTS and browse results are unchanged"` (same ids, same order, as a query object without the keys);
    - `"the FTS path applies the window before its 500-row cap"` (600 out-of-window items whose titles match the term more strongly, plus 5 in-window items that match: the windowed query returns the 5);
    - `"the browse path returns only in-window items, newest first"`;
    - `"both bounds are inclusive"` (items at `sinceMs`, at `untilMs`, and one millisecond outside each);
    - `"sinceMs alone and untilMs alone each bound one side"`;
    - `"the windowed browse statement uses idx_item_modified_at and no TEMP B-TREE"` (`EXPLAIN QUERY PLAN` over the statement text with the filters `searchFiltersAndParams` returns);
    - `"searchFiltersAndParams puts the window after the type filter and before the at clause, with its params in the same order"`.
  - `search/hybrid-window.test.ts`:
    - `"loadBm25Hits with since and until returns only in-window matches"`;
    - `"the BM25 arm applies the window before its min(500, limit * 15) cap"` (at `limit` 2, 40 stronger out-of-window matches and 2 in-window ones: both in-window items come back);
    - `"buildVectorChunkQuery with until adds AND i.modified_at <= ? after since and before at, at's params stay last, and the KNN is still the CROSS JOIN outer loop"`;
    - `"without since or until, buildVectorChunkQuery's SQL and params are unchanged"`;
    - `"vectorSearchChunks never returns an out-of-window chunk"` (`test.skipIf(!VEC_AVAILABLE)`, the `vec-store-at.test.ts` fixture);
    - `"hybridSearch never returns a vector-only hit outside the window"` (`skipIf` as above);
    - `"vectorCandidateLimit is 500 when windowed at limit 1 and 10, and unchanged when not"`;
    - `"buildHybridSearchOptions maps sinceMs and untilMs to since and until, and sets neither when absent"`.
- [ ] **Step 2: Run them.** `cd packages/gateway && bun test src/index/local-index-window.test.ts src/search/hybrid-window.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** per the Files and Interfaces blocks. Keep the moved function and type textually unchanged apart from the two new bounds, so the review diff shows a move plus an addition.
- [ ] **Step 4: Run them**, plus:
  - `cd packages/gateway && bun test src/index/ src/search/ src/security-invariants/`;
  - `cd packages/gateway && bun test test/integration/index/point-in-time.acceptance.test.ts test/integration/embedding/search-under-backfill.harness.test.ts`;
  - `bun run audit:file-size` (expected: pass, with `local-index.ts` below 1082);
  - `bun run audit:boundaries`;
  - `bun run typecheck` and `bun run typecheck:tests` (0 new errors);
  - `bun run preflight:fast`.

  Expected: PASS.
- [ ] **Step 5: Commit** `feat(gateway): a modified_at window in every search arm, applied before top-k`.

---

### Task 2: `sinceMs` / `untilMs` on `index.searchRanked`

**Spec:** Design → The params; The parser. Approaches (composition with `at`; validation).

**Files:**

- Create (under `packages/gateway/src`): `ipc/server/index-search-ranked.test.ts` (the pure parser cases, plus the end-to-end cases through `rpcIndexSearchRanked` with its own minimal `ServerCtx` fake, modelled on `makeCtx` in `inline-handlers.test.ts`, which is at baseline and not touched).
- Modify:
  - `packages/gateway/src/ipc/server/index-search-ranked.ts`: `parseSearchWindow(rec)` and one helper per bound; `buildSearchRankedQuery` sets `query.sinceMs` / `query.untilMs` when present; `applyPointInTime` refuses `at` alongside a present bound with `index.searchRanked: at does not compose with sinceMs or untilMs`, before parsing `at`'s value;
  - `packages/gateway/src/ipc/server/inline-handlers.ts`: in `rpcIndexSearchRanked`, `const query = buildSearchRankedQuery(rec);` moves above `assertSemanticSearchReady(ctx, options.semantic);`. No other line changes.

**Interfaces:**

- Consumes `IndexSearchQuery.sinceMs` / `untilMs` (Task 1).
- Produces the wire params `sinceMs?: number | null` and `untilMs?: number | null` on `index.searchRanked`. The result shapes are unchanged.

Steps:

- [ ] **Step 1: Write the failing tests** in `index-search-ranked.test.ts`:
  - `"buildSearchRankedQuery sets sinceMs and untilMs, alone or together, and equal bounds are valid"`;
  - `"absent, undefined and null bounds set no key"` (assert the key is absent, not `undefined`);
  - `"a negative, fractional, string, boolean or unsafe bound is -32602 naming the key"`;
  - `"untilMs below sinceMs is -32602"`;
  - `"at with sinceMs, with untilMs, or with a malformed sinceMs is -32602 at does not compose, with envelope: true"`;
  - `"at with no window still works as before (envelope required)"`;
  - `"a malformed bound is -32602 while the embedding model is warming"` (`embeddingReadiness` returns `warming`; before the swap this was `-32021`);
  - `"a window narrows the bare array end to end"` (a real `LocalIndex`, `rpcIndexSearchRanked`);
  - `"a window narrows the envelope, whose keys are unchanged"` (`items`, `retrieval`, `notes`);
  - `"without a window the handler's answer is unchanged"`.
- [ ] **Step 2: Run them.** `cd packages/gateway && bun test src/ipc/server/index-search-ranked.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** per the Files block. Re-read `index-search-ranked.ts` after writing it if any regex or escape went in.
- [ ] **Step 4: Run them**, plus:
  - `cd packages/gateway && bun test src/ipc/server/ src/ipc/lan-rpc.test.ts src/security-invariants/`;
  - `cd packages/gateway && bun test test/integration/index/point-in-time.acceptance.test.ts`;
  - `bun run audit:file-size` (`inline-handlers.ts` still 512);
  - `bun run typecheck` and `bun run typecheck:tests` (0 new errors);
  - `bun run preflight:fast`.

  Expected: PASS.
- [ ] **Step 5: Commit** `feat(gateway): index.searchRanked takes a sinceMs / untilMs window`.

---

### Task 3: Docs and the full gate

**Spec:** Design → Surfaces to update; Stated bounds.

**Files:**

- Modify:
  - `docs/roadmap.md`: in Phase 8.5's "Smaller reads for the editor" row, strike the sub-item and mark it shipped (✅ 2026-12-04), with what shipped and the spec's stated bounds (the window is on `modified_at`, the connector's clock; the vector arm's recall bound; no CLI, MCP or agent window; the typed client fields ship separately, in `nimbus-client`). The row stays open for its other sub-items. If the consent-history slice has merged first, keep its tick and add this one beside it. Update the Phase 8.5 status line and the phase-table row.
  - `docs/CHANGELOG.md`: a 2026-12-04 entry in the house shape ("no schema change, no new IPC method, no connector, credential or HITL type"): what you can do now, how it works (one filter builder for the keyword-only path, the `since` / `until` pair in both hybrid arms, `k` 500 under a window), stated bounds, and the one behaviour change (a malformed request is `-32602` before the readiness check, so a malformed `at` during warm-up is no longer `-32021`).
  - `docs/architecture.md`:
    - a `### A time window on index.searchRanked (Phase 8.5, 2026-12-04)` section beside "Reviews you receive": the column and why not `synced_at`, where the filter lands in each arm, the vector arm's `k` and its recall bound, the measured plans, the `at` refusal, and the rejected alternatives (post-filter, a `vec0` metadata column, an exact in-window scan);
    - in "Item history and point-in-time queries", "The three commands": `index.searchRanked` refuses `at` alongside `sinceMs` or `untilMs`, as `index.queryItems` does.
  - `.claude/commands/nimbus-ipc.md`: the `index.searchRanked` row lists its params (`name`, `service`, `itemType`, `limit`, `semantic`, `contextChunks`, `envelope`, `at`, `sinceMs`, `untilMs`), with the window inclusive on `modified_at`, applied before ranking, and refused with `at`.

Steps:

- [ ] **Step 1: Write the docs.**
- [ ] **Step 2: Run the gate:**
  - `bun run typecheck` and `bun run typecheck:tests` (0 new errors);
  - `bun run lint`. The only expected output is the 3 pre-existing infos in `service-config-catalog-ref.test.ts`, `auth-flexera.ts` and `codeowners.test.ts`;
  - `bunx markdownlint-cli2` on the changed docs;
  - `bun run audit:status-drift`, `bun run audit:doc-refs` and `bun run audit:file-size`;
  - `git diff --stat origin/main` shows no change to `ipc/lan-rpc.ts`, `ui/src-tauri/`, `ipc/server/server.ts`, the HTTP server, `docs/SECURITY-INVARIANTS.md` or any migration;
  - `bun run preflight:fast`;
  - `cd packages/gateway && bun test src/security-invariants/`;
  - `bun run test`. Compare it against the 10 known Windows failures: 9 toolgen `ERR_TOOLGEN_SANDBOX_DEGRADED` failures, and the `withServerListing` suite-order leak. Report any other failure.
- [ ] **Step 3: Commit** `docs(roadmap): Phase 8.5 search window shipped`.
