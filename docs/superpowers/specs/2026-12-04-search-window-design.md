# A time window on `index.searchRanked` — design

Phase 8.5 (Contextual Surfaces), slice 6. Roadmap row: **Smaller reads for the editor** (`docs/roadmap.md`, Phase 8.5), its fourth sub-item, "a `sinceMs` / `untilMs` window on `index.searchRanked`".

## Intent

The editor wants to rank only recent items: "what changed this week near this file". Today `index.searchRanked` ranks the whole index, and a client that wants one week has two bad options. It can filter the ranked page itself, which returns too few results, because the page was cut to `limit` before the old items were dropped. Or it can call `index.queryItems` with a window, which has no ranking at all.

This slice adds an optional, inclusive `sinceMs` / `untilMs` window on `item.modified_at` to `index.searchRanked`. The window is applied inside every retrieval statement, before every keyword cut, the fusion and the final slice (the vector arm's KNN `k` is the one cut it cannot precede; see Goals). It narrows an existing read: the same audience gets a subset of what it can already read, so it adds no new audience and no new data.

## Owner rulings (binding)

- All five sub-items of "Smaller reads for the editor" ship (2026-12-04). This one needs no further policy ruling: it narrows an existing read.

## What the code says

These findings shaped the design.

- **The method.** `index.searchRanked` is a `server.ts` switch arm that calls `rpcIndexSearchRanked` (`ipc/server/inline-handlers.ts`). The handler checks the index exists, requires an object, reads `semantic` and `contextChunks` (`searchRankedOptions`), checks embedding readiness (`assertSemanticSearchReady`, `-32021` while the model warms), builds the query (`buildSearchRankedQuery` in `ipc/server/index-search-ranked.ts`) and calls `LocalIndex.searchRankedAsync`. The result is the bare `RankedIndexItem[]`, or `{ items, retrieval, notes[, asOf] }` with `envelope: true`.
- **Its params today:** `name`, `service`, `itemType`, `limit` (clamped to 1..500, default 20), `semantic` (default true), `contextChunks` (clamped to 0..8, default 2), `envelope`, and `at` (Phase 10 IC1, which requires `envelope: true`). Parsing is lenient (clamps and defaults) except for `at`, where a present but unusable value is `-32602`. Unknown keys are ignored.
- **Its audience.** No kind gate: every local connection kind is served. LAN: `checkLanMethodAllowed` admits it (the `index.*` namespace is default-allow for reads; `lan-rpc.test.ts` pins it), but the LAN server's `onMessage` dispatches federation methods only (`federation/federation-server.ts`), so no paired peer reaches it today. Renderer: not in the Tauri `ALLOWED_METHODS` (I7). HTTP: no route serves it. **This slice changes none of these.**
- **The ranking pipeline.** `searchRankedAsync` takes one of two paths.
  - **Hybrid** (a `name`, `semantic` not false, an embedding runtime, schema V6 or later, sqlite-vec loaded): `hybridSearch` (`search/hybrid.ts`) runs two arms and fuses them with reciprocal rank fusion.
    - The **BM25 arm**, `loadBm25Hits` (`search/hybrid-internal.ts`): one FTS5 statement, `WHERE item_fts MATCH ? <filters> ORDER BY rank LIMIT min(500, limit × 15)`.
    - The **vector arm**, `runVectorSearch` → `vectorSearchChunksDual` (`search/dual-search.ts`) → `vectorSearchChunks` (`search/vec-store.ts`), once per embedding table (384 and 1536): a `vec0` KNN subquery `WHERE embedding MATCH ? AND k = ?` is the outer loop, `CROSS JOIN`ed to `embedding_chunk` and `item`, with the filters after the join. `k` is `vectorCandidateLimit(limit, …)`: `min(500, limit × 25)` chunks, or 500 under `at`.
    - **Fusion** (`scoreHybridItems`) unions the item ids both arms returned, scores them, re-reads a vector-only item's row by id, dedupes by canonical URL and slices to `limit`. It admits no id that an arm did not return.
  - **Keyword only** (no runtime, `semantic: false`, no vectors yet, or no `name`): `LocalIndex.searchRanked`. With a `name`, one FTS5 statement `ORDER BY rank LIMIT 500`; without, a browse `ORDER BY i.modified_at DESC LIMIT 500`. Both take their filters from the private static `LocalIndex.searchFiltersAndParams`, then score, sort, dedupe and slice to `limit`.
- **`searchRankedWithRetrieval` is not a gateway method.** It is a `@nimbus-dev/client` method (0.23.1) that calls `index.searchRanked` with `envelope: true`. Both client methods build their wire params in one function, `rankedSearchWireParams`, which forwards six named fields and nothing else. A window reaches the gateway from nimbus-vscode only after a client release adds two fields there.
- **A dormant lower bound already exists.** `HybridSearchOptions.since`, `DualSearchOptions.since` and `VectorSearchChunkOptions.since` filter `i.modified_at >= ?` in both hybrid arms (only when `since > 0`; this slice drops that guard, see The hybrid path). No production caller sets them; only tests do (`hybrid-internal.test.ts`, `dual-search.test.ts`, `vec-store.test.ts`, `vec-store-join-order.test.ts`). The keyword-only path has no equivalent.
- **`--at` is already applied the way this slice needs.** `buildAtClause` is spliced as the last conjunct of the keyword statements, the BM25 statement and the vector statement, so "RRF, recency and service priority see only admitted items" (`docs/architecture.md`, Item history and point-in-time queries). Its one stated limit is the vector arm: `vec0` fixes its top-k before the clause applies, so `at` asks for the maximum `k` (500).
- **Which timestamps exist.** `item` (V3, `index/unified-item-v3-sql.ts`) has `modified_at INTEGER NOT NULL` and `synced_at INTEGER NOT NULL`, and no `created_at` or `indexed_at` column.
  - `modified_at` is the item's time as its connector sets it. For most types it is the provider's own change clock (`updated_at`, a file's mtime). For some it is not: `item-history-keys.ts` marks `gitlab:pr` and `bitbucket:pr` `modifiedAtTracksChange: false`.
  - `synced_at` is when this gateway last wrote the row. A full re-sync or `index rebody` moves it for every item, so a window on it would mean "rows the gateway rewrote this week", not "what changed this week".
- **Other windowed reads.**
  - `index.queryItems` takes `sinceMs` / `untilMs` as an **inclusive window on `modified_at`** (`index/item-list-query.ts`), and refuses `at` alongside either with `-32602`, "at does not compose with sinceMs or untilMs", because "`modified_at` after T means something else" (`parseQueryAt`, `ipc/diagnostics-rpc.ts`). Its own parse of the bounds is lenient (`optFiniteInt`: a string is silently dropped).
  - `audit.listByDoor` and `audit.proveByProposer` use `windowOf` (`ipc/audit-rpc.ts`, module-private): non-negative integers, inclusive, `untilMs < sinceMs` is `-32602`. It throws `AuditRpcError`.
  - `egress.list` names its window `since` / `until` (`optInt`, `ipc/egress-rpc.ts`).
  - The agents briefs share `optionalSinceMs` (`ipc/agents-rpc/params-common.ts`), which has a 90-day cap and no upper bound.
  - **There is no shared window validator.** Each RPC module carries its own, with its own error class.
- **Indexes.** `idx_item_modified_at` (V3) exists and no later step drops it. Measured with bun:sqlite on a synthetic 200,000-item index (one item per minute, 20 services, `ANALYZE` run):

  | Statement | Plan | Time |
  | --- | --- | --- |
  | browse, no window, `LIMIT 500` | `SCAN i USING INDEX idx_item_modified_at` | 0.2 ms |
  | browse, last week | `SEARCH i USING INDEX idx_item_modified_at (modified_at>? AND modified_at<?)` | 0.2 ms |
  | browse, a week four months ago | same | 0.2 ms |
  | browse, one service, last week | same | 1.3 ms |
  | FTS, one common term, no window | `SCAN item_fts VIRTUAL TABLE` then `item` by rowid | 18.6 ms |
  | FTS, same term, last week | same | 24.4 ms |

  The FTS statement already reads every match to sort by `rank`, so the window adds one integer comparison per matched row; an index cannot help an `ORDER BY rank`. The vector arm joins at most 500 KNN rows to `item` by primary key, window or not.
- **Invariants.** `docs/SECURITY-INVARIANTS.md` does not mention `searchRanked`. I5's anti-pattern paragraph names the `index.*` namespace as LAN-allowed for reads. I11 governs what reaches a model (`wrapToolOutput`), and the in-process `searchLocalIndex` agent tool is untouched here. I9 requires bound parameters.

## Goals

- `index.searchRanked` accepts optional `sinceMs` and `untilMs`, an inclusive window on `item.modified_at`, with strict validation.
- The window is applied inside every retrieval statement (the keyword-only FTS and browse statements, the hybrid BM25 statement and the vector statement).
- The cuts that can count only in-window items do: the keyword-only `LIMIT 500`, the hybrid BM25 `LIMIT min(500, limit × 15)`, the fusion and the final slice to `limit`.
- The vector arm's cut cannot. `vec0` fixes its top `k` inside `MATCH`, before the window applies, so every one of its candidates can lie outside the window. Under a window the arm asks for the maximum `k` (500) and keeps the candidates inside it; its recall bound is stated (see Stated bounds).
- Without a window, every result is exactly what it is today.
- No new index and no migration.

## Non-goals

- A window on `synced_at`, or a choice of column. *(Builder's call: one column, `modified_at`, the same as `index.queryItems`; see Approaches.)*
- The window on any other method or tool: the CLI's `nimbus search`, the MCP search tools, the agent's `searchLocalIndex` tool, briefs, `run-ask`. `IndexSearchQuery` gains the two fields, so a later caller costs one line. *(Builder's call: YAGNI; the roadmap names `index.searchRanked` only, and the editor is the consumer.)*
- Echoing the window in the result, or a disclosure note about it. The caller chose the window, and every returned item carries `modifiedAt`.
- An exact vector arm under a window (a filtered KNN). See Stated bounds and Approaches.
- Changing the leniency of the existing params (`limit`, `contextChunks`, unknown keys).
- Lifting `windowOf` into a shared module. *(Builder's call: it throws `AuditRpcError`, lives in a file the open consent-history PR #2313 is rewriting, and a two-call parser here is smaller than the shared seam.)*
- The typed client fields, which ship in a `@nimbus-dev/client` release (`rankedSearchWireParams`), and the editor surface in nimbus-vscode.

## Anti-goals

This slice fails, even if it works, if any of the following happens:

- The window is applied after a cut it could precede (after a keyword `LIMIT`, after fusion, or in TypeScript after the page is sliced), so a windowed query returns fewer results than the window holds. The vector arm's KNN `k` is the one cut the window cannot precede, because `vec0` fixes it inside `MATCH`; that arm's shortfall is a stated bound, not this failure.
- A call without `sinceMs` and `untilMs` returns anything different from today, in any path.
- A present but malformed bound is ignored and the query answers for all time.
- A bound reaches SQL other than as a bound parameter (I9).
- The audience changes: a kind gate, a LAN entry, a renderer entry or an HTTP route.
- A migration or a new index is added.

## Approaches considered

**The timestamp column.**

1. **`item.modified_at`** (chosen). It is the item's own time, the connector's change clock for most types, and it is what `index.queryItems` already windows on. Recency scoring (`recencyScore`) and the browse order already read it, and `idx_item_modified_at` serves it.
2. **`item.synced_at`.** Rejected: it is when the gateway last wrote the row. A full re-sync, a reindex or `index rebody` moves it for every item, so "this week" would return the whole index the week after a re-sync.
3. **`created_at` / `indexed_at`.** Rejected: `item` has neither column. A creation time exists only in some types' metadata (`opened_at_ms`), not as a column.

**Where the filter applies.**

1. **Inside each retrieval statement, as `at` is** (chosen). A conjunct beside the service and type filters in the keyword-only statements, the BM25 statement and the vector statement.
2. **After ranking, on the page.** Rejected: the page was cut to `limit` first, so a window over a busy index would return nothing or few results (the anti-goal).
3. **In fusion only.** Rejected: both arms have already cut their candidate lists by then.

**The vector arm.**

1. **Over-fetch to the maximum `k` (500), then filter after the join** (chosen), the `at` precedent. `vectorCandidateLimit` asks for 500 when a window is present.
2. **A `modified_at` metadata column on the `vec0` tables** (sqlite-vec 0.1.6 can filter metadata columns inside the KNN). Rejected: it rebuilds both vector tables, every item write would have to keep the copy in step with `item.modified_at` without re-embedding, and it is a migration for a read the slice says needs none.
3. **An exact scan over the in-window chunks** (distance computed for every chunk of every in-window item). Rejected for this slice: its cost grows with the window, it is a second vector path to keep equal to the first, and nothing shows the bound below bites yet. It is the follow-up if the editor reports thin vector results for narrow windows.

**Composition with `at`.**

1. **Refuse `at` with `sinceMs` or `untilMs`** (chosen), as `index.queryItems` does. `at` admits items by their state at T; `modified_at` is the item's time now, so a window "before T" would read the current row's clock against a historical question.
2. **Compose them.** Rejected: an item modified after T is still admitted by `at` when its tracked state can be placed, so the two filters would answer a question neither states.

**Validation.**

1. **Strict** (chosen): a present bound that is not a non-negative safe integer, or `untilMs < sinceMs`, is `-32602`. Answering for all time when the caller asked for one week is the failure `at`'s comment already names.
2. **Lenient, as `index.queryItems`' `optFiniteInt`.** Rejected: a string `sinceMs` would be dropped and the whole index ranked.

## Design

### The params

Two new optional params on `index.searchRanked`. Absent, `undefined` or `null` (JSON-RPC habit, as `parseQueryAt` treats it) means no bound.

- `sinceMs`: a non-negative safe integer (`Number.isSafeInteger(v) && v >= 0`), milliseconds since the epoch. Rows with `modified_at >= sinceMs`.
- `untilMs`: the same; rows with `modified_at <= untilMs`.
- Both inclusive, matching `index.queryItems` and `windowOf`. `sinceMs === untilMs` is a valid one-millisecond window.

Refusals, each `-32602` with the method name first, like the existing `at` errors:

- `index.searchRanked: sinceMs must be a non-negative integer` (and the same for `untilMs`): a negative, fractional, non-number or unsafe value.
- `index.searchRanked: untilMs must be >= sinceMs`.
- `index.searchRanked: at does not compose with sinceMs or untilMs`: `at` present together with either bound, judged on raw presence (a non-null value of any type counts, as in `parseQueryAt`), so a malformed bound cannot turn into an `at`-only query.

A future `untilMs` is accepted (it bounds nothing). A future `sinceMs` is accepted and matches nothing. No cap on the window's length.

### The parser: `ipc/server/index-search-ranked.ts`

- A new `parseSearchWindow(rec)` returns `{ sinceMs?: number; untilMs?: number }` (absent keys, never `undefined` values: `exactOptionalPropertyTypes`). One small `optionalBound(rec, key)` helper per bound; the ordering check after.
- `buildSearchRankedQuery(rec)` calls it and sets `query.sinceMs` / `query.untilMs` when present. `applyPointInTime` refuses `at` alongside a present bound before parsing `at`'s value further than presence.
- **Validation before readiness.** In `rpcIndexSearchRanked` (`inline-handlers.ts`), `buildSearchRankedQuery(rec)` moves above `assertSemanticSearchReady`, so a malformed request is `-32602` whatever the model's state. This is a swap of two lines: `inline-handlers.ts` is at its file-size baseline (512) and does not grow. The one observable change: a malformed `at` sent while the embedding model is warming is now `-32602`, not `-32021`. *(Builder's call.)*

### The query type: `index/search-filters.ts` (new)

`LocalIndex` is at its file-size baseline (1082). The private static `searchFiltersAndParams` and the `IndexSearchQuery` type move unchanged into a new `index/search-filters.ts`; `local-index.ts` imports the function and re-exports the type (`export type { IndexSearchQuery } from "./search-filters.ts"`), so no importer changes and no import cycle is created. `local-index.ts` shrinks and its baseline is lowered to the exact new count.

`IndexSearchQuery` gains:

```ts
/**
 * An inclusive window on `item.modified_at` (Phase 8.5). Applied inside every arm's statement,
 * before every keyword cut, like `atMs` (the vector arm's KNN `k` is fixed before it). Never set together with `atMs` (the handler refuses it).
 */
sinceMs?: number;
untilMs?: number;
```

`searchFiltersAndParams(query, at)` appends `i.modified_at >= ?` when `sinceMs` is set and `i.modified_at <= ?` when `untilMs` is set, after the type filter and before the `at` clause, binding both. That one function feeds the keyword-only FTS statement, the browse statement and `pointInTimeFacts`, so the keyword-only path is covered by one change.

### The hybrid path

- **`HybridSearchOptions`, `DualSearchOptions`, `VectorSearchChunkOptions`** gain `until?: number`, beside the existing `since`.
- **`buildHybridSearchOptions`** (`index/hybrid-search-options.ts`) maps `query.sinceMs` to `opts.since` and `query.untilMs` to `opts.until`. *(Builder's call: reuse the dormant `since` rather than add a parallel `sinceMs`.)* Its old `> 0` guard is gone: every arm, and `vectorCandidateLimit`, now tests `since !== undefined`, so a supplied `sinceMs`, 0 included, is a lower bound in every arm, as it already was on the keyword-only path. The guard was not harmless: a filesystem item stores `Math.floor(st.mtimeMs)` with no lower bound, so a pre-1970 mtime is negative, and `sinceMs: 0` excluded it on the keyword-only path but kept it on both hybrid arms. No in-process caller sets `since` (the RPC's `sinceMs`, through `buildHybridSearchOptions`, is the only producer), so no caller relied on 0 meaning "no bound".
- **`loadBm25Hits`** appends `AND i.modified_at <= ?` for `until`, right after the existing `since` term and before `at`. The filter is in the `WHERE`, so the `LIMIT min(500, limit × 15)` cap counts in-window matches only.
- **`buildVectorChunkQuery`** appends `AND i.modified_at <= ?` for `until` right after `since`, before the channel and `at` terms, so `at`'s params stay last (the existing `vec-store-at.test.ts` pin). The KNN stays the outer loop (`CROSS JOIN` unchanged).
- **`runVectorSearch`** passes `until` through, and **`vectorCandidateLimit(limit, { pointInTime, windowed })`** returns 500 when either is true. `windowed` is `since !== undefined || until !== undefined`, so `sinceMs: 0` counts as a window and gets the full 500.
- **`searchOneTable`** (`dual-search.ts`) forwards `until` like `since`.
- **Fusion is unchanged.** It only scores ids the two arms returned, so it never sees an out-of-window item.

### The result

Unchanged. The same bare array, or the same envelope with `envelope: true`. No echo of the window and no new note.

### Audience and reach

Unchanged: every local kind; admitted by `checkLanMethodAllowed` but unreachable from a LAN peer (the LAN server dispatches federation methods only); not renderer-callable; no HTTP route.

### Invariants

No invariant statement changes, and none gains or loses a method. A window is a narrowing filter over a read whose audience is unchanged: the same callers get a subset of the same rows.

- **I5.** Unchanged. `index.searchRanked` stays inside the read default of the `index.*` namespace; `lan-rpc.test.ts` already pins that.
- **I7.** Unchanged. `index.searchRanked` is not in `ALLOWED_METHODS`, and the count is unchanged.
- **I9.** Both bounds are bound parameters in every statement.
- **I11.** Unchanged. The in-process agent tool does not read a window, and the result reaches no model through this method.

No new invariant, no static rule, no `security-invariants/` test change.

### Schema

None. `idx_item_modified_at` (V3) serves the browse path; the FTS and vector statements are driven by `MATCH` and KNN, which no index on `modified_at` changes. **No V115**, so this slice has no ordering dependency on #2313 (V114): it touches neither `CURRENT_SCHEMA_VERSION` nor the migration runner.

### Surfaces to update

- `ipc/server/index-search-ranked.ts`: the window parser, the `at` refusal.
- `ipc/server/inline-handlers.ts`: the two-line swap.
- `index/search-filters.ts` (new), `index/local-index.ts` (import, re-export, shrink), `index/hybrid-search-options.ts`.
- `search/hybrid-types.ts`, `search/hybrid-internal.ts`, `search/dual-search.ts`, `search/vec-store.ts`.
- `docs/structure-audit/file-size-baseline.json`: `local-index.ts` lowered.
- `.claude/commands/nimbus-ipc.md`: the `index.searchRanked` row names its params, the window among them.
- `docs/architecture.md`: a short Phase 8.5 section, and one sentence in Item history and point-in-time queries ("`index.searchRanked` refuses `at` alongside a window").
- `docs/roadmap.md`: the sub-item ticked; the Phase 8.5 status line and table row.
- `docs/CHANGELOG.md`: the entry.
- Not touched: `server.ts`, `lan-rpc.ts`, Tauri `ALLOWED_METHODS`, `docs/SECURITY-INVARIANTS.md`, the migration runner, `CLAUDE.md` / `GEMINI.md` (no schema or invariant count changes).

## Stated bounds

- **The window is on `modified_at`, the item's time as its connector sets it.** For most types that is the provider's change clock. For some it is not (`gitlab:pr` and `bitbucket:pr`, whose `modified_at` does not track every change), so an item changed inside the window can fall outside it, and the reverse. An item whose connector writes `0` for an unknown time falls outside any window with `sinceMs > 0`. A filesystem item with a pre-1970 mtime has a negative `modified_at` and falls outside any window with a `sinceMs`, 0 included, on every path.
- **The vector arm's recall is bounded under a window**, as under `at`. `vec0` fixes its top `k` before the window applies, so whenever a window is set (`sinceMs`, 0 included, or `untilMs`) the arm asks for the maximum, 500 chunks per embedding table, and keeps those inside the window. A query whose nearest 500 chunks all lie outside the window gets no vector hits. Without a window the arm asks for `min(500, limit × 25)` and filters nothing. If relevance is independent of time, about `500 × p` of those chunks fall inside a window holding a share `p` of the corpus's chunks: about 5 for a week of a two-year index. The keyword arm is exact. For the default `limit` of 20, `k` is already 500 today, so the window changes `k` only when `limit` is below 20.
- **The keyword arms are exact within their existing caps.** The window is applied before `LIMIT` (500 for the keyword-only path, `min(500, limit × 15)` for the hybrid BM25 arm), so each cap counts in-window matches.
- **No disclosure of the window.** The envelope's `retrieval` and `notes` say nothing about it; the caller set it.
- **`at` and a window are refused together.**
- **No windowed CLI, MCP or agent search.** Only the IPC method takes it.
- **nimbus-vscode cannot send the window yet.** The published client's `rankedSearchWireParams` forwards six named fields; the typed fields ship separately, in `nimbus-client`.

## Tests the plan must carry

- **Params.** `sinceMs` alone, `untilMs` alone, both, equal bounds and `null` bounds are accepted. `-32602` for a negative, fractional, string, boolean and unsafe (`2 ** 53`) bound, and for `untilMs < sinceMs`. `at` with `sinceMs`, with `untilMs`, and with a malformed `sinceMs` (`"1"`) is `-32602` "at does not compose", with `envelope: true`. A malformed bound is `-32602` even while the embedding model is warming.
- **No window, no change.** For each path (keyword-only FTS, browse, hybrid BM25 arm, vector arm), the same fixture returns the same items in the same order with and without absent bounds.
- **Before top-k, keyword-only.** A fixture with more than 500 out-of-window matches that outrank the in-window ones: the windowed query still returns the in-window items, `limit` of them where the window holds that many. A post-filter would return none.
- **Before top-k, hybrid BM25 arm.** The same shape against the `min(500, limit × 15)` cap.
- **Inclusive bounds.** Items at exactly `sinceMs` and exactly `untilMs` are returned; one millisecond outside is not.
- **Browse.** No `name`, with a window: only in-window items, newest first; `EXPLAIN QUERY PLAN` of the browse statement with a window names `idx_item_modified_at` and no `TEMP B-TREE`.
- **Vector arm** (skipped where sqlite-vec does not load, as `vec-store-at.test.ts` does): `buildVectorChunkQuery` with `until` puts `AND i.modified_at <= ?` after the `since` term and before `at`, with `at`'s params still last and `CROSS JOIN` intact; with a real vector table, out-of-window chunks are never returned; `vectorCandidateLimit` is 500 for a windowed query at `limit` 1 and 10, `sinceMs: 0` included, and unchanged unwindowed.
- **`sinceMs: 0` is a bound everywhere.** An item at a negative `modified_at` is excluded by the keyword-only path, the hybrid BM25 arm and the vector arm alike.
- **Fusion.** A vector-only hit outside the window never appears in `hybridSearch`'s result.
- **End to end through the handler.** `rpcIndexSearchRanked` with a real `LocalIndex`: a window narrows the bare array, and the envelope, with `items`, `retrieval` and `notes` keys unchanged.
- **`local-index.ts` shrinks** and the import graph gains no cycle (`audit:file-size`, and the boundary audit in `preflight:fast`).

## Left to the builder

- Exact helper names in `index-search-ranked.ts` and `search-filters.ts`.
- Which new test files hold which cases, within the file-size rules.
