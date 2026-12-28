# A cursor on `index.queryItems` — design

Phase 8.5 (Contextual Surfaces), slice 7. Roadmap row: **Smaller reads for the editor** (`docs/roadmap.md`, Phase 8.5), its third sub-item, "a cursor on `index.queryItems`".

## Summary

The editor wants to page through indexed items, for example in its Index sidebar, without re-reading from the top and without missing rows. Today `index.queryItems` returns one page, newest `modified_at` first, capped at 1000 rows, with no way to ask for the next one. Its order is not even total: rows that share a `modified_at` come back in whatever order the query plan yields.

This slice gives the plain path of `index.queryItems` a keyset cursor:

- the order becomes total, `modified_at DESC, id DESC`, for every caller of the shared item-list builder;
- a new optional param `cursor: { modifiedAt, indexPrimaryKey }` returns the rows strictly after that position, through one bound row-value predicate, `(modified_at, id) < (?, ?)`;
- the plain-path result gains `hasMore` and `nextCursor`, `null` on the last page; `items` and `meta` keep their exact shape and limits.

A cursor does not compose with `at` or with the two negation predicates, and is refused alongside them with `-32602`. No migration: the existing indexes serve the editor's read, which was measured. The audience is unchanged. The handler moves out of `ipc/diagnostics-rpc.ts`, which is at its file-size baseline.

## Owner rulings (binding)

- All five sub-items of "Smaller reads for the editor" ship (2026-12-04). One PR per slice.
- The audience does not change unless a spec argues for it under its stated bounds. This one does not change it.
- The typed client methods ship separately, in one `@nimbus-dev/client` release after all the gateway slices.

## Background, with evidence

Paths are relative to `packages/gateway/src/` unless they start with `packages/` or `docs/`.

### The method today

- **Dispatch.** `tryDispatchDiagnosticsRpc` (`ipc/server/dispatchers/platform-rpcs.ts:239`) claims `index.queryItems`; `assertDiagnosticsRpcAccess` (`:62`) answers `-32603` when the gateway has no local index or no data dir. `dispatchDiagnosticsRpc` routes it to `rpcIndexQueryItems` (`ipc/diagnostics-rpc.ts:997`, defined at `:730`). There is no kind check anywhere on this path.
- **Params** (`parseQueryItemsParams`, `ipc/diagnostics-rpc.ts:547`). Parsing is lenient except where a wrong guess would answer a different question:
  - `limit`: a finite number is floored and clamped to 1..1000; anything else means 50 (`:551-555`). Never refused.
  - `services`, `types`: the string members of an array; anything else is `[]` (`stringArrayParam`, `:505`).
  - `sinceMs`, `untilMs`: a finite number floored, else silently absent (`optFiniteInt`, `:500`). An inclusive window on `modified_at`.
  - `notTouching`: a present value that is not a non-empty string is `-32602` (`:567-572`). `noDownstreamIncident`: a present non-boolean is `-32602` (`:583-588`). Both together are `-32602` (`:596-601`).
  - `explain`: `true` or off.
  - `at`: parsed by `parseQueryAt` (`:514`); a bad or future time is `-32602`.
  - Unknown keys are ignored. `null` counts as absent throughout.
- **What `at` refuses today.** `parseQueryAt` refuses `at` alongside `notTouching` or `noDownstreamIncident` ("they answer from the current graph", `:530-535`) and alongside a *present* `sinceMs` or `untilMs` of any type ("at does not compose with sinceMs or untilMs", `:536-538`, presence taken from the raw request at `:603-607`). It composes with `services`, `types`, `limit` and `explain`. `index.querySql` refuses `at` outright (`:806-811`).
- **Three answer paths** (`rpcIndexQueryItems`, `:730-798`):
  - **point in time** (`pointInTimeQueryItems`, `:691`): the admit clause from `buildAtClause` is ANDed into the list statement; the result is `{ items, meta: { limit, total }, gaps: { excludedUnplaceable }, asOf: { atMs, zone, historyStartMs, disclosure } }`, plus `explain`. Each call also counts every unplaceable row of the whole filter (`limit -1`, `:701-708`);
  - **negation** (`notTouching` or `noDownstreamIncident`): `runNotTouchingQuery` / `runNoDownstreamIncidentQuery` (`index/negation-query.ts`) probe their substrate, then list through the same builder with an `idInSql` restriction. The result is a refusal object, or `{ items, meta, gaps, explain? }` (`negationResult`, `:627`);
  - **plain**: `LocalIndex.listItems(baseParams)` (`index/local-index.ts:880`), answered as `{ items, meta: { limit, total: items.length } }`, plus `explain: { sql, params }` when asked (`:783-797`).
- **`meta.total` is the page length**, not a count of matching rows (`:788`). There is no `truncated`, `hasMore` or `offset` field, and no OFFSET param.
- **The SQL** (`buildItemListSql`, `index/item-list-query.ts:45-97`). Filters `service IN (...)`, `type = ?` or `type IN (...)`, `id IN (...)`, `id IN (<subquery>)`, `modified_at >= ?`, `modified_at <= ?`, then the `at` clause last; every value bound (I9). It ends `ORDER BY modified_at DESC LIMIT ?` (`:94`): no tiebreak and no OFFSET.
- **The row on the wire** (`rowToItem`, `index/local-index.ts:191-206`, and `listItems`): `id` is the bare `external_id` (not unique across services), `indexPrimaryKey` is `item.id` (`service:external_id`, the primary key), and `modifiedAt` is always set from `modified_at`.
- **Who else uses the builder.** `federation/query-gate.ts:144` (I17's federated answer; it passes only declared services, types and a limit), `ipc/clip-rpc.ts:109` (`clip.list`), `ipc/http-server/data-reads.ts:55` (`GET /v1/items`), `perf/surfaces/bench-query-latency.ts:23`, and the negation and point-in-time paths above. `federation/_lib/gate-commons.ts:4` forbids importing it from the shared gate code.

### Callers

| Caller | What it sends | What it reads | Effect of this slice |
|---|---|---|---|
| CLI `nimbus query` (`packages/cli/src/commands/query.ts:239`) | `services`, `types`, `sinceMs`, `limit`, the negations, `explain`, `at` | `--json` on the plain path prints `items` only; negation and `at` results print whole | none: it sends no cursor; tie order becomes deterministic |
| CLI `nimbus media allow-remote` (`packages/cli/src/commands/media-grants/candidates.ts:67`) | `services`, `types`, `sinceMs`, `limit` | `items` | none |
| MCP tools `findPrsNotTouching`, `findDeploymentsWithoutIncident` (`packages/cli/src/mcp/adapter/index-tools.ts:178`, `:196`) | a negation, `limit` ≤ 50 | the whole result | none: negation results are unchanged |
| `@nimbus-dev/client` 0.23.1 (latest on npm; nimbus-vscode pins 0.20.0, same code) `queryItems` | exactly `services`, `types`, `sinceMs`, `untilMs`, `limit` (`dist/nimbus-client.js:326-335`) | `validateQueryItems` (`dist/validate.js:188-221`) builds a new object from `items` and `meta.limit` / `meta.total`; other keys are dropped | none: the new keys are dropped; it cannot send a cursor until a release adds one |
| nimbus-vscode Index sidebar (`src/extension.ts:980`) | `{ limit: 100 }`, no filter | `items` | none; a later release pages with the cursor |
| Desktop | not callable: `index.queryItems` is not in Tauri `ALLOWED_METHODS` (`packages/ui/src-tauri/src/gateway_bridge.rs:83`) | — | none |

### Audience and reach

- **Local:** every connection kind, declared or not. No kind gate on the path above.
- **LAN: not reachable.** `checkLanMethodAllowed` (`ipc/lan-rpc.ts:338-349`) admits it: the `index` namespace is default-allow for reads and only named write-class `index.*` methods are in `FORBIDDEN_OVER_LAN`. But the LAN server answers a request with `this.opts.onMessage` (`ipc/lan-server.ts:371-372`), and the one `onMessage` the gateway wires (`federation/federation-server.ts:139-177`) calls `dispatchFederationRpc` only, whose method map holds `federation.*` methods; anything else is `ERR_METHOD_NOT_ALLOWED` (`:176-177`). A paired peer therefore cannot call `index.queryItems`. Two docs say otherwise: `.claude/commands/nimbus-ipc.md` ("Read methods are available to LAN peers") and the roadmap's *Reviews you receive* row ("readable by a paired LAN peer through the LAN-allowed `index.*` reads"). This slice corrects both sentences (see Docs to update).
- **Renderer (I7):** not in `ALLOWED_METHODS`.
- **HTTP:** `GET /v1/items` shares the builder but is its own route (I13); it gains no cursor here.

### Sort keys and indexes

- `item` (`index/unified-item-v3-sql.ts:16-31`): `id TEXT PRIMARY KEY`, `modified_at INTEGER NOT NULL`. The table has an implicit rowid; its single-column indexes `idx_item_service`, `idx_item_type`, `idx_item_modified_at` (`:33-35`) carry the rowid, not `id`. V74 added `idx_item_service_type_modified ON item(service, type, modified_at, id)` (`index/source-catchup-v74-sql.ts:25-26`).
- `(modified_at, id)` is a total order: `id` is the primary key, compared BINARY.
- **`modified_at` moves.** The item upsert is `INSERT ... ON CONFLICT(id) DO UPDATE SET ... modified_at = excluded.modified_at` (`index/item-store.ts:134-153`): a re-synced item keeps its rowid and its `id`, and takes the connector's new `modified_at`, usually later and occasionally earlier. For five tracked pairs, `gitlab:pr`, `bitbucket:pr`, `sentry:error_issue` and the two data-quality test types among them, it is not the provider's change clock (`tracks: false`, `index/item-history-keys.ts`).
- **Ties are common.** Many providers stamp whole seconds, and a backfill writes many rows at once.
- **Statistics exist in production.** The gateway runs `PRAGMA optimize` on open (`db/writable-pragmas.ts:58-65`), so the measurements below were taken after `ANALYZE`.

### The query plans

Measured with bun:sqlite (SQLite 3.54.1) on the real schema (`LocalIndex.ensureSchema` on an in-memory database), `ANALYZE` run, `LIMIT 101`. Two synthetic tables: A, 200,000 items over 8 services and 8 types, 5 per second; B, 300,000 items with a skewed service mix (`rare` 0.1%, `mid` 10%, `bulk` the rest), 2 types, 50 per second.

| Filter (table A) | Today | With `, id DESC` | With the cursor `(modified_at, id) < (?, ?)` |
|---|---|---|---|
| none | `SCAN ... idx_item_modified_at`, 0.14 ms | same, `TEMP B-TREE FOR LAST TERM`, 0.11 ms | `SEARCH ... idx_item_modified_at (modified_at<?)`, last-term sort, 0.13 ms |
| a time window | `SEARCH ... idx_item_modified_at (modified_at>? AND modified_at<?)`, 0.06 ms | last-term sort, 0.11 ms | same, 0.10 ms |
| one service and one type | `SEARCH ... idx_item_service_type_modified (service=? AND type=?)`, 0.08 ms | same, no sort, 0.06 ms | `... (service=? AND type=? AND (modified_at,id)<(?,?))`, 0.06 ms |
| several services, or several types, plus the other | `idx_item_service_type_modified` + `TEMP B-TREE FOR ORDER BY`, 0.1 ms | same | same, 0.11 ms |
| one service only | `idx_item_service` + `TEMP B-TREE FOR ORDER BY`, 10.7 ms | same, 10.3 ms | `idx_item_modified_at (modified_at<?)`, last-term sort, 0.2 ms |
| one type only | `idx_item_type` + `TEMP B-TREE FOR ORDER BY`, 9.8 ms | same | as one service, 0.23 ms |

The expanded form `(modified_at < ? OR (modified_at = ? AND id < ?))`, which `audit.toolCalls` uses (`db/tool-call-log.ts:136-138`), planned as `MULTI-INDEX OR` plus a full `TEMP B-TREE FOR ORDER BY` with no filter: **39.7 ms against 0.13 ms** for the row-value form. With a window and a service, 7.6 ms against 0.29 ms.

Paging every row of table B, 100 per page, matched a single full `ORDER BY modified_at DESC, id DESC` read exactly (no row missed or repeated) for each filter:

| Filter (table B) | Rows | Pages | First page | Slowest page | Slowest page's plan |
|---|---|---|---|---|---|
| none | 300,000 | 3,000 | 0.15 ms | 4.0 ms | `idx_item_modified_at (modified_at<?)` |
| `mid` + `pr` | 9,900 | 99 | 0.10 ms | 0.26 ms | `idx_item_service_type_modified`, seeking on the row value |
| `rare` (0.1%) | 300 | 3 | 0.46 ms | 10.2 ms | `idx_item_modified_at (modified_at<?)`, walking past other services |
| `mid` (10%) | 29,700 | 297 | 15.1 ms | 14.5 ms | `idx_item_service` + full sort |
| type `pr` (33%) | 100,000 | 1,000 | 43.8 ms | 44.7 ms | `idx_item_type` + full sort |

Without `ANALYZE` the plans differ only in that the single-service and single-type cases keep the full sort on every page; the results are still exact.

What this shows:

- **The tiebreak costs nothing measurable.** Where a single-column index serves the order, SQLite sorts only within each group of equal `modified_at` (`LAST TERM`), and still stops at the limit.
- **The row-value predicate is the one to use**, and V74's composite index seeks on it directly.
- **Per-page cost stays bounded, with no new sort shape.** Unfiltered pages stay in the low single-digit milliseconds (0.15 ms on the first page, 4.0 ms on the slowest page of 300,000 rows; a rare service walks past other services up to 10.2 ms), and the one expensive shape, a single service or a single type with no other filter, already sorts every matching row on every call today; paging repeats that cost per page rather than adding a new one.

### File-size baselines (`docs/structure-audit/file-size-baseline.json`)

- `ipc/diagnostics-rpc.ts`: 1058, **at baseline**. It cannot grow.
- `ipc/diagnostics-rpc.test.ts`: 2371, **at baseline**.
- `index/local-index.ts`: 1082, **at baseline**. This slice does not need to touch it: `listItems` passes its params through.
- `index/item-list-query.ts` (128) and `index/item-list-query.test.ts` (142) are not baselined; the 500-line cap leaves room.

## Design

### Params

One new optional param on `index.queryItems`. Every existing param keeps its parsing and its defaults.

- `cursor: { modifiedAt: number, indexPrimaryKey: string }`: return only rows strictly after this position in the order `modified_at DESC, id DESC`. Absent or `null`: start from the newest row.

The two keys are exactly the wire item's field names, so the cursor after an item is `{ modifiedAt: item.modifiedAt, indexPrimaryKey: item.indexPrimaryKey }`; `nextCursor` is that, built by the gateway. *(Builder's call: `indexPrimaryKey` rather than the `id` that `audit.toolCalls` and `audit.consentHistory` use, because a wire item's `id` is the bare external id, which is not unique across services. A client that built a cursor from `item.id` would page wrongly and silently; with these names it cannot confuse the two.)*

### Validation

All failures are `-32602`. A present cursor is checked before any query.

- `cursor` must be a plain object with exactly the keys `modifiedAt` and `indexPrimaryKey`. Any other type (an array, a string), a missing key or an extra key: `"cursor must be { modifiedAt, indexPrimaryKey }"`.
- `modifiedAt` must be a finite number. Not "a safe integer": `nextCursor` echoes the stored value verbatim, and the gateway cannot prove that no writer ever stored a fraction, so an integer check could leave a client unable to page past one row.
- `indexPrimaryKey` must be a non-empty string. It is not checked against the index: a cursor is a position, not a reference, so a cursor whose row has since been deleted is still valid.
- `cursor` with `at`: refused in `parseQueryAt`, beside its existing checks: `"at does not compose with cursor (a point-in-time read is not paged)"`. Presence is raw, like the window check: a malformed cursor alongside `at` is still a cursor.
- `cursor` with `notTouching` or `noDownstreamIncident`: `"cursor does not compose with notTouching or noDownstreamIncident"`.
- `limit` is unchanged: clamped to 1..1000, default 50, never refused. The first page of a paged read is a call without a cursor, so one limit rule must serve both.
- Unknown top-level keys stay ignored, as today. Adding an unknown-key check would refuse callers that work today.

### SQL

`ItemListQueryParams` (`index/item-list-query.ts`) gains `after?: { readonly modifiedAt: number; readonly id: string }`, and `buildItemListSql` changes in two places:

```sql
SELECT id, service, type, external_id, title, body_preview, url, canonical_url,
       modified_at, author_id, metadata, synced_at, pinned
  FROM item
 WHERE <the existing filters, unchanged>
   AND (modified_at, id) < (?, ?)        -- only when `after` is set; before the `at` clause
 ORDER BY modified_at DESC, id DESC      -- the tiebreak, for every caller
 LIMIT ?
```

- **Both values are bound** (I9). The predicate is appended after the window filters and before the `at` clause, so the documented "`at` is the last conjunct" order holds (it never meets a cursor anyway).
- **The tiebreak applies to every caller of the builder**, not only to the paged call. A paged read's first page is a call with no cursor, so it must already be in the cursor's order; and one builder with two orders would be a trap for the next caller. The other callers (`GET /v1/items`, untagged `clip.list`, the federated answer, the negation and point-in-time paths, the benchmark) see only the order among rows of equal `modified_at` become defined; the cost is measured above as nil. None of them sets `after`; `federation/query-gate.ts` passes three named keys, so no peer value can reach it.
- **Fetch `limit + 1`.** The plain path asks `listItems` for one row more than `limit`, sets `hasMore` from whether it came back, and drops it, as `audit.toolCalls` does (`db/tool-call-log.ts:163-164`).

### The cursor

- **Structured, not opaque.** It matches the house shape (`audit.toolCalls`' `{ calledAt, id }`, `audit.consentHistory`'s `{ id }`). Opacity would hide nothing: both values are already in the item the client holds.
- **A position, not a snapshot.** Each page is a fresh read of the current index. What a pass can miss or see twice, exactly (a "pass" being one walk from a no-cursor call to `nextCursor: null`):
  - with fixed filters across pages, a row present for the whole pass that matches those filters throughout and whose `(modified_at, id)` does not change appears **exactly once**;
  - a row inserted, or moved by an update, to a position the pass has already passed (newer than the cursor) is **missed** by this pass;
  - a row inserted, or moved, to a position not yet reached is **seen** on a later page;
  - a row already returned whose `modified_at` moves *later* is **not returned again**; one whose `modified_at` moves *earlier* than the cursor is **returned twice**;
  - a deleted row disappears; nothing says it was there. The cursor stays valid when its own row is deleted.
- **Not bound to the filters.** A client that changes `services`, `types` or the window between pages gets the new filter's rows below that position, without an error. The same holds for consent history.
- **End of results.** `nextCursor: null` and `hasMore: false`. An empty page has `nextCursor: null`.
- **Page size.** The existing 1..1000 clamp. A page is at most 1000 rows, as today.

### Why `at` and the negations are not paged

- **`at`.** A point-in-time read promises one instant. Paged, each page is read against the index as it is at that page's call, so the pages would join into no single view, while each carried an `asOf` disclosure and a `gaps.excludedUnplaceable` count computed afresh over the whole filter (`:701-708`). That count is a scan with correlated subqueries per row, so paging would repeat its whole cost on every page. No caller pages a point-in-time read: the CLI's `--at` prints one page. Refusing is the honest answer, and lifting it later is additive.
- **The negations.** Each call re-runs its substrate probe and recounts its whole-set gaps, so a long pass could turn from rows into a refusal halfway through, and every page would repeat the counts. Their callers, the CLI and the two MCP tools (limit ≤ 50), do not page.

### The result

The plain path only:

```ts
{
  items: IndexedItem[];                       // unchanged: at most `limit` rows, in the new total order
  meta: { limit: number; total: number };     // unchanged: `total` is still this page's length
  hasMore: boolean;                           // new: a row exists past this page, at the time of the read
  nextCursor: { modifiedAt: number; indexPrimaryKey: string } | null;  // new: the last item's position when hasMore, else null
  explain?: { sql: string; params: Array<string | number> };          // unchanged, when asked
}
```

The point-in-time and negation results are unchanged and carry neither key.

### Compatibility

A call with no cursor returns what it returns today, with three differences, each recorded under Stated bounds:

1. **Two new top-level keys**, `hasMore` and `nextCursor`. The published client (0.20.0 through 0.23.1) rebuilds the result from `items` and `meta` and drops them. The CLI's plain path prints `items` only; its negation and point-in-time output does not change. One in-repo caller does read it whole: `nimbus query --explain --json` (`packages/cli/src/commands/query.ts:277-283`) prints `{...r}`, so `hasMore` and `nextCursor` now appear there; the change is additive only.
2. **The order among rows of equal `modified_at`** becomes `id DESC`, where today it is whatever the plan yields (the rowid order of `idx_item_modified_at`, or a temporary B-tree's). When such a tie straddles the limit, which of the tied rows the page keeps can change. The order between different timestamps, the filters, the limit and every item's content are unchanged.
3. **`explain`** on the plain path shows the tiebreak in `sql`, and `limit + 1` in `params`: it reports what ran.

An **older gateway** ignores an unknown `cursor` and answers the first page again, with no `nextCursor` key. The typed client must therefore treat a plain-path result without `nextCursor` as "this gateway does not page" and stop, rather than loop. This goes in the client release's notes; the gateway cannot fix it for gateways already shipped.

### Where the code lives

- **`index/item-list-query.ts`**: the `after` param, the predicate and the tiebreak.
- **`ipc/query-items-rpc.ts` (new)**: the whole `index.queryItems` handler moves out of `ipc/diagnostics-rpc.ts` unchanged: `QueryItemsRequest`, `optFiniteInt`, `stringArrayParam`, `parseQueryAt`, `parseQueryItemsParams`, `negationResult`, `withMediaSourceSize(s)`, `timeWindow`, `pointInTimeQueryItems` and `rpcIndexQueryItems` (`:476-798`), plus the new cursor parser and paging. About 330 lines move and about 60 are added, under the 500-line cap.
  - **No import cycle.** The new module cannot import from `ipc/diagnostics-rpc.ts`, which imports it. It takes `(params, index: LocalIndex)`; the `index.queryItems` arm resolves `requireLocalIndex(ctx)` first and passes the index in. `DiagnosticsRpcError` moves to a leaf module, `ipc/diagnostics-rpc-error.ts`, re-exported from `ipc/diagnostics-rpc.ts`, so `platform-rpcs.ts`'s import does not change. Resolving the index before the params are parsed changes no outcome: `assertDiagnosticsRpcAccess` already answers `-32603` before dispatch when there is no index.
  - `ipc/diagnostics-rpc.ts` shrinks by about 320 lines, and its baseline is lowered to the exact new count.
- **Tests**: the new cases go in new files (`ipc/query-items-rpc.test.ts`, `index/item-list-paging.test.ts`). The existing tests that assert the plain result keep passing as written (they read `items` and `meta`); `index/item-list-query.test.ts:75`'s pinned `ORDER BY modified_at DESC LIMIT ?` is updated in place. `ipc/diagnostics-rpc.test.ts` does not grow.
- **Not touched:** `index/local-index.ts`, `federation/query-gate.ts`, `ipc/http-server/data-reads.ts`, `ipc/clip-rpc.ts`, the CLI, the MCP adapter, `ipc/lan-rpc.ts`, Tauri `ALLOWED_METHODS`, the I13 route list, the schema.

### Invariants

- **I9.** The cursor's two values are bound parameters; the predicate text is fixed. No statement change.
- **I17.** The federated answer's SQL gains only the tiebreak. `gate-commons.ts` still does not import the builder, and the gate never sets `after`. No statement change.
- **I5, I7.** Unchanged: the method stays LAN-admitted but unreachable, and off the renderer allowlist.
- **Point in time.** `at` keeps every refusal it has and gains one (`cursor`). `docs/architecture.md`'s list of what `at` refuses gains it.

No new invariant, no static rule and no triple-rule change: the slice narrows an existing read into pages and adds no trust boundary.

### Migration

None. The editor's Index sidebar calls with no filter, which `idx_item_modified_at` serves at every page depth (4 ms at worst on 300,000 rows). One service with one type is served by V74's composite index, seeking on the row value. The slow shape, one service or one type alone, costs what its first page already costs today. An index on `(type, modified_at, id)` or `(service, modified_at, id)` would remove that, and is left for a client that pages by one filter.

## Alternatives rejected

- **An `offset` param.** A write between pages shifts every later row: inserts above the offset repeat rows, deletes skip them. Its cost also grows with the offset, since SQLite reads and discards every skipped row. There is no OFFSET today, so nothing has to be deprecated.
- **An opaque, encoded cursor.** Inconsistent with both house cursors, harder to debug, and it would hide values the client already holds.
- **`rowid` as the tiebreak.** The single-column indexes already end in the rowid, so it would skip even the last-term sort. But the rowid is not on the wire, and SQLite's `VACUUM` may renumber the rowids of a table without an `INTEGER PRIMARY KEY`, which `item` is. `id` is the item's public identity.
- **A cursor on `modified_at` alone.** It drops or repeats every row tied with the cursor's timestamp, and ties are common.
- **The expanded `OR` predicate** that `audit.toolCalls` uses. Measured above: `MULTI-INDEX OR` and a full sort, up to 300 times slower than the row-value form on the same index.
- **Ordering by `synced_at`.** It would let a pass follow rows the sync rewrites, but it is not the order `index.queryItems` has, and a full re-sync rewrites it for every row.
- **A snapshot across pages** (a read transaction held between calls, or a server-side list of ids). A held read transaction pins the WAL and stops checkpoints for as long as a client takes to page; a stored id list needs per-connection state, expiry and a size cap. Out of proportion for a sidebar.
- **The tiebreak only on paged calls.** The first page has no cursor, so it would be in a different order from the pages after it, and rows tied at its last timestamp could be skipped or repeated.
- **Paging `at` and the negations too.** See "Why `at` and the negations are not paged". Refusing now and composing later is additive; the reverse would break callers.
- **Refusing an out-of-range `limit` when a cursor is present**, as `audit.consentHistory` does. The first page carries no cursor, so a paged read would then have two limit rules.
- **A new index.** Not needed for the editor's read; see Migration.

## Stated bounds

- **A pass is not a snapshot.** Each page reads the index as it is then. A row whose `modified_at` moves newer than the cursor, into the part already read, is **missed by that pass**; one that moves older than the cursor after it was returned can be **returned twice**; a row inserted above the cursor is missed and one inserted below it is seen. With fixed filters across pages, a row unchanged and matching those filters for the whole pass appears exactly once.
- **There is no reliable catch-up.** `modified_at` is the connector's time, not the gateway's (for `gitlab:pr`, `bitbucket:pr` and three other pairs not even the provider's change clock), so `sinceMs = <when the pass began>` does not find the rows written during it. A client that must see them starts a new pass from the top.
- **Deletions are silent.** A deleted row disappears from later pages; nothing reports it.
- **The cursor is not bound to the filters**, and is not checked against the index: it is a position.
- **`at`, `notTouching` and `noDownstreamIncident` are not paged.** A cursor alongside any of them is `-32602`, and their results carry no `nextCursor`.
- **Tie order changes for every caller of `buildItemListSql`**: `index.queryItems` (all three paths), `GET /v1/items`, untagged `clip.list` (tagged `clip.list` uses separate SQL ordered only by `modified_at`) and the federated answer. Only the order among rows of equal `modified_at` changes, to `id DESC`, and with it which tied rows a limit keeps.
- **`meta.total` is still the page length**, not a count of matching rows. There is no total count.
- **Per-page cost with one service or one type alone.** Such a page sorts every matching row, as the same call does today: about 45 ms per page for 100,000 rows of one type, so walking all of them costs about 45 s of gateway time at 100 per page, or 4.5 s at 1000. A rare service can instead walk `idx_item_modified_at` past other services' rows (10 ms per page measured, bounded by the table size).
- **Audience unchanged.** Every local connection kind, declared or not, including `mcp`, as today. A cursor makes walking the whole index easier, but reads nothing that windowed calls on `untilMs` could not already read. Not reachable over LAN (the LAN server dispatches federation methods only), not renderer-callable, no HTTP cursor.
- **An older gateway ignores `cursor`** and returns the first page again; a client tells it apart by the missing `nextCursor`.
- **`explain` on the plain path** shows the tiebreak and `limit + 1`.
- **Not in this slice:** a cursor flag for `nimbus query`, a cursor on `GET /v1/items` or on the MCP tools, and the typed client method, which ships separately in `nimbus-client`.

## Testing

`index/item-list-paging.test.ts` (new), over a real schema (`LocalIndex.ensureSchema`):

- The order is `modified_at DESC, id DESC` with and without filters, including rows tied on `modified_at` across services.
- Paging with every filter shape (none, one service, several services, one type, several types, service and type, a window, a window with a service), with heavy ties and limits of 1, 7 and 100, concatenates to exactly the full ordered read: no row missed, none repeated.
- A cursor sitting inside a group of tied rows returns the rest of the group, then older rows.
- A cursor whose row was deleted still returns the rows after its position.
- `after` composes with `sinceMs` / `untilMs`, and its values are bound: `sql` contains `(modified_at, id) < (?, ?)` and no literal value.
- Query plans: no filter and a window use `idx_item_modified_at`; one service with one type uses `idx_item_service_type_modified` with the row value in its `SEARCH` and no `TEMP B-TREE FOR ORDER BY`; no plan for those shapes contains a `MULTI-INDEX OR`.

`ipc/query-items-rpc.test.ts` (new):

- A plain call without a cursor returns `items`, `meta: { limit, total }`, `hasMore` and `nextCursor`. Its items equal those of a full read, in order. `meta` is exactly as before, the default limit is 50 and the clamp 1..1000.
- Paging by passing `nextCursor` back walks every row once; the last page has `hasMore: false` and `nextCursor: null`; an empty result has `nextCursor: null`; `nextCursor` equals the last item's `{ modifiedAt, indexPrimaryKey }`.
- A page of exactly `limit` rows with nothing after it has `hasMore: false`.
- A row inserted above the cursor between pages is not returned; one inserted below it is. A row whose `modified_at` is moved later between pages is not returned again. These pin the stated bounds.
- `cursor: null` is the first page.
- `-32602`: a non-object cursor (string, number, array), a missing key, an extra key, a non-finite or non-number `modifiedAt`, an empty or non-string `indexPrimaryKey`. A cursor with `at` (also a malformed cursor with `at`), with `notTouching`, or with `noDownstreamIncident`.
- A `modifiedAt` with a fraction round-trips: a row stored with one is paged past.
- The point-in-time and negation results have no `hasMore` or `nextCursor` key.
- `explain` with a cursor shows the predicate, the tiebreak and `limit + 1`.
- The `index.queryItems` arm still answers `-32603` with no local index.

Existing suites:

- `index/item-list-query.test.ts:75`'s pinned `ORDER BY` updated in place.
- The existing `index.queryItems` tests in `ipc/diagnostics-rpc.test.ts`, `ipc/diagnostics-rpc.edges.test.ts`, `ipc/diagnostics-rpc-at.test.ts`, `ipc/people-rpc.test.ts` and the point-in-time acceptance test pass unchanged, importing from the new module only where they imported handler internals.
- The I17 federation tests, `clip.list` and `GET /v1/items` tests pass unchanged.
- `lan-rpc.test.ts` gains no pin: the method is admitted by the allowlist exactly as before.

## Docs to update

- `docs/roadmap.md`: the "a cursor on `index.queryItems`" sub-item struck through with its shipped line and stated bounds; the Phase 8.5 status line. In the *Reviews you receive* row, "readable by a paired LAN peer through the LAN-allowed `index.*` reads" is corrected: the allowlist admits those reads, but the LAN server dispatches only federation methods.
- `docs/architecture.md`: the point-in-time paragraph ("The three commands") adds `cursor` to what `at` refuses; a short section under Phase 8.5 with the cursor, the order and the stated bounds.
- `.claude/commands/nimbus-ipc.md`: the `index.queryItems` row names `cursor`, `hasMore` and `nextCursor`. The section's opening sentence ("Read methods are available to LAN peers") is corrected the same way as the roadmap.
- `packages/docs/src/content/docs/query-and-http.mdx`: `GET /v1/items` keeps the shared builder's order, now `modified_at DESC, id DESC`, and has no cursor.
- `docs/CHANGELOG.md`: the entry, naming the tie-order change for every caller of the builder.
- `docs/structure-audit/file-size-baseline.json`: `ipc/diagnostics-rpc.ts` lowered to its new count.
- Not touched: `docs/SECURITY-INVARIANTS.md` (no statement changes), `docs/cli-reference.md` (`nimbus query` behaves the same), `docs/schema-reference.md` (no migration).

## Open questions

None. Calls made without the owner, each recorded above with its reason: the tiebreak applies to every caller of the builder; the cursor names `indexPrimaryKey`, not `id`; `at` and the negations are refused alongside a cursor, not composed; `limit` keeps its clamp; no migration.
