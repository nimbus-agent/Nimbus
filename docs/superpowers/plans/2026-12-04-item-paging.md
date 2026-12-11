# A cursor on `index.queryItems` — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the editor page through indexed items without re-reading from the top and without missing rows. The plain path of `index.queryItems` gains an optional keyset `cursor: { modifiedAt, indexPrimaryKey }` and returns `hasMore` and `nextCursor`; the shared item-list order becomes total, `modified_at DESC, id DESC`, for every caller of the builder. No migration, no audience change, no invariant change.

**Architecture:**

- **The builder.** `buildItemListSql` (`index/item-list-query.ts`) gains an optional `after: { modifiedAt, id }`, emitted as one bound row-value conjunct `(modified_at, id) < (?, ?)` after the window filters and before the `at` clause, and its `ORDER BY` gains the `id DESC` tiebreak for every caller.
- **The move.** The whole `index.queryItems` handler moves, unchanged, out of `ipc/diagnostics-rpc.ts` (at its baseline) into a new `ipc/query-items-rpc.ts`, which takes `(params, index: LocalIndex)`. `DiagnosticsRpcError` moves to a leaf module so the new file does not import `diagnostics-rpc.ts`.
- **The wire.** The new module parses `cursor` strictly, refuses it alongside `at` and the two negations, and on the plain path reads `limit + 1` rows to set `hasMore` and `nextCursor`.

**Tech Stack:** Bun, TypeScript (strict), bun:sqlite (SQLite 3.54.1), `bun test`, Biome.

**Spec:** `docs/superpowers/specs/2026-12-04-item-paging-design.md`. The spec is the authority. Every task reads the spec section it names before starting.

## Global Constraints

**The order.**

- `buildItemListSql` ends `ORDER BY modified_at DESC, id DESC LIMIT ?` for every caller: `index.queryItems` (plain, negation and point-in-time paths), `GET /v1/items`, `clip.list` without a tag, the federated answer (I17), the point-in-time gap count, the `nimbus ask` negation tools (`engine/negation-tools.ts`, through `index/negation-query.ts`) and the benchmark. Only the order among rows of equal `modified_at` changes.
- `id` is `item.id` (`service:external_id`, the primary key), compared BINARY. Never the rowid, never `external_id`.

**The cursor.**

- One new optional param, `cursor: { modifiedAt: number, indexPrimaryKey: string }`. Absent, `undefined` or `null`: the first page.
- The builder's name for it is `after: { readonly modifiedAt: number; readonly id: string }`; the handler maps `indexPrimaryKey` to `id`.
- The predicate is exactly `(modified_at, id) < (?, ?)`, both values bound (I9). Never the expanded `modified_at < ? OR (modified_at = ? AND id < ?)` form (measured: `MULTI-INDEX OR` and a full sort).
- It is appended after `modified_at >= ?` / `modified_at <= ?` and before the `at` clause, so `at` stays the last conjunct.
- `-32602`, exact messages (this handler's messages carry no method prefix, matching its existing ones):
  - `cursor must be { modifiedAt, indexPrimaryKey }`: a present cursor that is not a plain object (string, number, boolean, array), a missing key, an extra key, a `modifiedAt` that is not a finite number, an `indexPrimaryKey` that is not a non-empty string;
  - `at does not compose with cursor (a point-in-time read is not paged)`: raised in `parseQueryAt`, after its two existing checks, on raw presence (any non-null `cursor`, malformed or not);
  - `cursor does not compose with notTouching or noDownstreamIncident`: raw presence of `cursor` with a usable negation.
- Check order in `parseQueryItemsParams`: the existing checks unchanged (so `at` with a cursor reports the `at` message), then the negation composition, then the cursor's shape. All before any query.
- `modifiedAt` is not checked to be an integer (a stored fraction must page). `indexPrimaryKey` is not checked against the index.
- `limit` is unchanged: a finite number floored and clamped to 1..1000, else 50; never refused. Unknown top-level keys stay ignored.

**The result.** The plain path only:

- `{ items, meta: { limit, total }, hasMore, nextCursor }`, plus `explain` when asked. `items` and `meta` keep their exact shape; `meta.total` is still the page length.
- The plain path calls `listItems` with `limit + 1`; `hasMore` is whether that extra row came back, which is dropped.
- `nextCursor` is `{ modifiedAt, indexPrimaryKey }` of the last returned item when `hasMore`, else `null`. An empty page has `null`.
- `explain` reports the statement that ran: the tiebreak, the predicate when a cursor is set, and `limit + 1` as the last param.
- The point-in-time and negation results are unchanged and carry neither `hasMore` nor `nextCursor`.

**Unchanged surfaces.** No kind gate, no `ipc/lan-rpc.ts` change, no Tauri `ALLOWED_METHODS` change, no HTTP route or I13 change, no cursor on `GET /v1/items`, the CLI or the MCP tools, no migration, no `CURRENT_SCHEMA_VERSION` change, no `docs/SECURITY-INVARIANTS.md` change, no `security-invariants/` test change. Not touched: `index/local-index.ts`, `federation/query-gate.ts`, `ipc/http-server/data-reads.ts`, `ipc/clip-rpc.ts`, `packages/cli/`.

**Triple rule.** No invariant changes in this slice, so no triple-rule commit. If an implementer finds one must change, stop: its wiring, its `docs/SECURITY-INVARIANTS.md` statement and its `security-invariants/` test land in one commit, and the spec is amended first.

**Indexes.** The plans rely on `idx_item_modified_at` (`index/unified-item-v3-sql.ts:35`) and V74's `idx_item_service_type_modified ON item(service, type, modified_at, id)` (`index/source-catchup-v74-sql.ts:25-26`). The partial indexes on `item` (`idx_item_parent ... WHERE parent_item_id IS NOT NULL`, `idx_item_ref_branch` / `idx_item_ref_number ... WHERE json_valid(metadata)`) do not matter here: SQLite picks a partial index only when the query has a literal term implying its `WHERE`, the builder binds every value and emits no such term, and none is keyed on `modified_at`. No index is added.

**File-size baselines** (`docs/structure-audit/file-size-baseline.json`) are never raised.

- A shrunk baselined file has its baseline lowered to its exact count (`wc -l`, LF).
- An unbaselined file fails at 500 lines.
- **No headroom:**
  - `packages/gateway/src/ipc/diagnostics-rpc.ts` (1058, at baseline). It must shrink (Task 2); lower the baseline exactly. Expected about 710.
  - `packages/gateway/src/ipc/diagnostics-rpc.test.ts` (2371), `packages/gateway/src/index/local-index.ts` (1082), `packages/gateway/src/ipc/clip-rpc.test.ts` (593), `packages/gateway/src/ipc/http-server.test.ts` (928): at baseline; **not touched**. New cases go in new files or in the unbaselined files named below.
- Headroom (unbaselined, limit 500), `packages/gateway/src/`: `index/item-list-query.ts` 128, `index/item-list-query.test.ts` 142, `federation/query-gate.test.ts` 192, `ipc/clip-rpc.edges.test.ts` 191. New: `ipc/query-items-rpc.ts` (expected about 410), `ipc/diagnostics-rpc-error.ts`, `index/item-list-paging.test.ts`, `ipc/query-items-rpc.test.ts`, `ipc/query-items-rpc.params.test.ts`, `ipc/http-server/items-list-order.test.ts`; each under 500.

**Types.** `exactOptionalPropertyTypes` is on: an optional field is an absent key, never a key holding `undefined`; build objects with conditional spreads, as `timeWindow` does. No `any`; external data is `unknown`.

**Cross-platform.** LF line endings in every file. No path or newline assumptions; a source pin normalises `\r\n` before matching.

**Regex and escapes.** After writing any regex or `\r\n` into a file, re-read the file: heredocs have eaten backslashes in this project before.

**Sorting.** In new code, `.toSorted((a, b) => …)` with a comparator; never a comparator-less `.sort` / `.toSorted`, and no `.sort` inside an expression.

**Coverage.** Per-file floors on CI Linux: 85% lines and 80% branches for every new or touched source file: `index/item-list-query.ts`, `ipc/query-items-rpc.ts`, `ipc/diagnostics-rpc-error.ts`, `ipc/diagnostics-rpc.ts`. Every refusal arm of the cursor parser, the `null` cursor, both arms of `hasMore`, and both arms of `after` in the builder must be exercised.

**Sonar.** Cognitive complexity ≤15 per function. `parseQueryItemsParams` is already dense: the cursor goes in its own helpers (`parseQueryCursor`, `assertCursorComposes`), and the plain path's paging in `plainQueryItems`. No `NOSONAR`.

**LAN wording.** Never claim LAN reach. The LAN admit list (`checkLanMethodAllowed`) admits `index.queryItems`, but the LAN server answers through `onMessage`, and the one the gateway wires (`federation/federation-server.ts:139-177`) dispatches only `federation.*` methods. Write "admitted by the LAN allowlist, but not reachable: the LAN server dispatches only federation methods".

**Commits.** Each ends with the trailer line `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

**Gates**, run from the worktree root (`C:/gitrep/Nimbus-wt-paging`; the shell's cwd may reset, so `cd` into it in every command):

- the tests next to the files the task touches, `cd packages/gateway && bun test <paths>`;
- `cd packages/gateway && bun test src/security-invariants/`, every task, because `preflight:fast` runs no test suites;
- `bun run typecheck`, which covers `src/**` only;
- `bun run typecheck:tests`, every task, which covers `test/**` and must report **0 new errors**. Any fake under `test/` that a type change touches is updated in the same task (this slice changes no `ServerCtx` field; `ItemListQueryParams` gains only an optional key);
- `bun run preflight:fast` (expected last line `preflight PASSED`);
- `bunx markdownlint-cli2` on every changed Markdown file (0 errors);
- `bun run lint`: the only expected output is the 3 pre-existing infos (`service-config-catalog-ref.test.ts`, `auth-flexera.ts`, `codeowners.test.ts`).

**Never run whole-repo `bun test`**: it hangs. The full suite is `bun run test` (about 17 minutes), in Task 4 only. On Windows it has exactly 10 known failures: 9 toolgen tests with `ERR_TOOLGEN_SANDBOX_DEGRADED`, plus the `withServerListing` suite-order leak. Any other failure is reported.

**Sibling slices.** The search-window (#2314) and consent-history branches edit the same Phase 8.5 roadmap row, the top of `docs/CHANGELOG.md`, `.claude/commands/nimbus-ipc.md` and architecture's "The three commands" paragraph. On a rebase, keep both sides: each slice strikes only its own sub-item. This slice touches no migration.

## Review Focus

1. **Paging equals one full read.** For every filter shape and heavy ties, walking the pages concatenates to exactly the full ordered read: no row missed, none repeated. Pinned in Task 1 (builder) and Task 3 (wire).
2. **The row-value predicate, bound.** `(modified_at, id) < (?, ?)` with both values in `vals`, never a literal, never the `OR` form; `at` still last. Pinned in Task 1.
3. **Index use cannot silently regress.** `EXPLAIN QUERY PLAN` pins for the editor's unfiltered read, a window, and one service with one type, with and without a cursor. Pinned in Task 1.
4. **The tie-order change is visible.** Tests pin the new tie order through `GET /v1/items`, `clip.list` and the federated answer, plus the point-in-time and negation paths. Pinned in Task 1.
5. **The move is a move.** Task 2's diff is the handler cut from `diagnostics-rpc.ts` and pasted into `query-items-rpc.ts` with only the `ctx` → `index` substitution; every existing `index.queryItems` test passes unedited; `diagnostics-rpc.ts`'s baseline is lowered exactly; no import cycle (`audit:boundaries`).
6. **Strict params.** A malformed cursor is never ignored; a cursor with `at` or a negation is refused on raw presence. Pinned in Task 3.
7. **The audience is unchanged.** No diff in `lan-rpc.ts`, `gateway_bridge.rs`, `server.ts`, the HTTP server or `SECURITY-INVARIANTS.md`. Checked by `git diff --stat` in Task 4.
8. **No LAN claim.** Docs say the method is LAN-admitted but not LAN-reachable. Checked in Task 4.

---

### Task 1: A total order and a keyset predicate in the item-list builder

**Spec:** Background → Sort keys and indexes; The query plans. Design → SQL. Stated bounds (tie order). Testing → `index/item-list-paging.test.ts`; Existing suites.

**Files:**

- Create (under `packages/gateway/src`):
  - `index/item-list-paging.test.ts`: the order, paging, cursor and plan cases, over a real schema;
  - `ipc/http-server/items-list-order.test.ts`: `GET /v1/items` tie order, calling `tryItemsDataGet` directly with the harness of `ipc/http-server/incident-read.test.ts` (`createMemoryIndexDb()`, `createSeededTokenVault` with a `data`-scoped token, a `Request` carrying `authorization: Bearer <token>`).
- Modify:
  - `packages/gateway/src/index/item-list-query.ts`: `after?: { readonly modifiedAt: number; readonly id: string }` on `ItemListQueryParams`, with a doc comment (a position in `modified_at DESC, id DESC`; rows strictly after it; both values bound; `id` is `item.id`, never `external_id`); in `buildItemListSql`, after the `untilMs` block and before the `at` block, `if (params.after !== undefined) { filters.push("(modified_at, id) < (?, ?)"); vals.push(params.after.modifiedAt, params.after.id); }`; the statement ends `ORDER BY modified_at DESC, id DESC LIMIT ?`. Update the `at` doc comment only if it no longer reads true (it should: `at` is still last);
  - `packages/gateway/src/index/item-list-query.test.ts`: line 75's pin becomes `/FROM item\s+ORDER BY modified_at DESC, id DESC LIMIT \?/`, in place; one new case for `after`'s position and values;
  - `packages/gateway/src/federation/query-gate.test.ts`: one tie-order case;
  - `packages/gateway/src/ipc/clip-rpc.edges.test.ts`: one tie-order case.

**Interfaces:**

- Produces `ItemListQueryParams.after?: { readonly modifiedAt: number; readonly id: string }`.
- Produces the total order `modified_at DESC, id DESC` for every `buildItemListSql` caller. No caller sets `after` yet; Task 3 does, on the plain path only.

Steps:

- [ ] **Step 1: Write the failing tests.**
  - `index/item-list-query.test.ts`:
    - update line 75 as above;
    - `"after appends one bound row-value conjunct after the window and before at"`: `buildItemListSql({ services: ["github"], types: [], sinceMs: 100, untilMs: 900, after: { modifiedAt: 500, id: "github:x" }, at: { sql: "AT_CLAUSE", params: [7] }, limit: 10 })`; `sql` contains `modified_at <= ? AND (modified_at, id) < (?, ?) AND AT_CLAUSE`; `vals` equal `["github", 100, 900, 500, "github:x", 7, 10]`; `sql` contains neither `500` nor `github:x`, nor ` OR `. (Check `AtClause`'s exact field names in `index/item-history-at.ts` before writing the literal.)
  - `index/item-list-paging.test.ts`. Fixture: `createMemoryIndexDb()` (`connectors/connector-sync-test-helpers.ts`), a `LocalIndex` over it, 360 rows inserted with one prepared `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at)`: services `s0`..`s2`, types `t0`..`t2`, `modified_at = 1000 + Math.floor(i / 12)` (12-way ties straddling every service and type), ASCII ids `${service}:e${String(i).padStart(4, "0")}`, inserted in a shuffled order so rowid order is not id order. A helper `expected(rows, filter)` filters in JS and orders with `.toSorted((a, b) => b.m - a.m || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))` (BINARY equals JS code-unit order for ASCII). A helper `walk(index, filter, limit)` calls `index.listItems({ ...filter, limit, after })` from no cursor, setting `after = { modifiedAt: last.modifiedAt, id: last.indexPrimaryKey }`, until a page shorter than `limit`. Cases:
    - `"the order is modified_at DESC, id DESC, with and without filters, across services"`: `listItems({ limit: 1000 })` and `listItems({ services: ["s1"], types: ["t2"], limit: 1000 })` equal `expected(...)` in order, and the first 12 rows of the unfiltered read span all three services;
    - `"paging concatenates to the full read for every filter shape"`: for each filter in none, `{ services: ["s1"] }`, `{ services: ["s0", "s2"] }`, `{ types: ["t1"] }`, `{ types: ["t0", "t2"] }`, `{ services: ["s1"], types: ["t2"] }`, `{ sinceMs: 1005, untilMs: 1020 }`, `{ services: ["s2"], sinceMs: 1005, untilMs: 1020 }`, and each limit in 1, 7, 100: `walk(...)` equals the single read `listItems({ ...filter, limit: 1000 })` id for id (no row missed, none repeated: also assert the walked ids are distinct);
    - `"a cursor inside a tied group returns the rest of the group, then older rows"`: take the 5th row of the group at `modified_at = 1010`; the next page starts with that group's remaining rows in `id DESC`, then the first row at `1009`;
    - `"a cursor whose row was deleted still returns the rows after its position"`: take row k's position, `DELETE FROM item WHERE id = ?` it, page from it: equals `expected` from position k + 1;
    - `"after composes with sinceMs and untilMs and its values are bound"`: `buildItemListSql` with all three has `(modified_at, id) < (?, ?)` and `vals` holding the cursor values; no literal value in `sql`;
    - `"a negation-shaped read (idInSql) and a point-in-time-shaped read are in the same total order"`: `listItems({ idInSql: { sql: "SELECT id FROM item WHERE type = ?", vals: ["t1"] }, limit: 1000 })` equals `expected` for `t1`; the same with `at: { sql: "1 = 1", params: [] }` (the real `buildAtClause` is covered by the existing point-in-time suites);
    - `"the query plans use the expected index"`: run `db.run("ANALYZE")` first (production runs `PRAGMA optimize` on open, `db/writable-pragmas.ts`). For each case, the plan is `db.query("EXPLAIN QUERY PLAN " + built.sql).all(...built.vals)` details joined with `" ; "`, from the real builder's SQL. Measured on SQLite 3.54.1 with the builder's full column list:
      - no filter, no cursor: `SCAN item USING INDEX idx_item_modified_at ; USE TEMP B-TREE FOR LAST TERM OF ORDER BY`;
      - no filter, cursor: `SEARCH item USING INDEX idx_item_modified_at (modified_at<?) ; USE TEMP B-TREE FOR LAST TERM OF ORDER BY`;
      - a window, with and without a cursor: `SEARCH item USING INDEX idx_item_modified_at (modified_at>? AND modified_at<?) ; USE TEMP B-TREE FOR LAST TERM OF ORDER BY`;
      - one service and one type, no cursor: `SEARCH item USING INDEX idx_item_service_type_modified (service=? AND type=?)`, with no `TEMP B-TREE`;
      - one service and one type, cursor: `SEARCH item USING INDEX idx_item_service_type_modified (service=? AND type=? AND (modified_at,id)<(?,?))`, with no `TEMP B-TREE`;
      - no plan above contains `MULTI-INDEX OR` or `TEMP B-TREE FOR ORDER BY` (the full sort).

      Assert with `toBe` on the joined string for the five shapes. If the local SQLite differs, stop and report rather than loosening the pin.
    - `"the plans hold without ANALYZE"`: the same five shapes on a fresh fixture with no `ANALYZE` (measured identical).
  - `federation/query-gate.test.ts`: `"tied modified_at rows come back in id DESC order"`: insert `github:pr3` and `github:pr0` (type `pull_request`, `modified_at` 20, like `github:pr2`); `store.grant("project:zurich", "peerA", "viewer", true)`; `answerFederatedQuery(ctx(autoDeny), { peerId: "peerA", request: { namespace: "project:zurich", purpose: "review" } })` returns ids exactly `["github:pr3", "github:pr2", "github:pr0", "github:pr1"]`, and with `limit: 2` exactly `["github:pr3", "github:pr2"]`.
  - `ipc/clip-rpc.edges.test.ts`: `"clip.list without a tag orders clips tied on capturedAt by id DESC"`: three `ingestClip` calls with `capturedAt: 5000` and distinct URLs; `clip.list {}` returns their ids ordered by `.toSorted((a, b) => (a < b ? 1 : a > b ? -1 : 0))`, and `clip.list { limit: 2 }` the first two of that. (The tagged `clip.list` path has its own SQL and is unchanged; no pin.)
  - `ipc/http-server/items-list-order.test.ts`: `"GET /v1/items orders rows tied on modified_at by id DESC"`: four `upsertIndexedItem` rows, two services, all at one `modifiedAt`; `tryItemsDataGet(new Request(url, { headers }), new URL(url), db, OPTS)` for `/v1/items` returns `data[].id` in `id DESC`; `?limit=2` returns the first two; `?service=<one>` returns that service's two in `id DESC`. A missing token still answers 401 (one assertion, so the file exercises the gate it calls through).
- [ ] **Step 2: Run them.** `cd C:/gitrep/Nimbus-wt-paging/packages/gateway && bun test src/index/item-list-query.test.ts src/index/item-list-paging.test.ts src/federation/query-gate.test.ts src/ipc/clip-rpc.edges.test.ts src/ipc/http-server/items-list-order.test.ts`. Expected: FAIL (the tiebreak and `after` do not exist; the tie-order cases fail or are order-dependent).
- [ ] **Step 3: Implement** per the Files block. Re-read `item-list-query.ts` and `item-list-query.test.ts` after editing (the regex on line 75).
- [ ] **Step 4: Run them**, plus:
  - `cd C:/gitrep/Nimbus-wt-paging/packages/gateway && bun test src/index/ src/federation/ src/ipc/clip-rpc.test.ts src/ipc/clip-rpc.edges.test.ts src/ipc/http-server/ src/ipc/http-server.test.ts src/ipc/diagnostics-rpc.test.ts src/ipc/diagnostics-rpc.edges.test.ts src/ipc/diagnostics-rpc-at.test.ts src/ipc/people-rpc.test.ts src/engine/negation-tools.test.ts src/security-invariants/` (drop `negation-tools.test.ts` if it does not exist; `ls` first);
  - `cd C:/gitrep/Nimbus-wt-paging/packages/gateway && bun test test/integration/index/point-in-time.acceptance.test.ts`;
  - `cd C:/gitrep/Nimbus-wt-paging && bun run typecheck && bun run typecheck:tests` (0 new errors);
  - `cd C:/gitrep/Nimbus-wt-paging && bun run preflight:fast`.

  Expected: PASS.
- [ ] **Step 5: Commit** `feat(gateway): a total order and a keyset predicate in the item-list builder`, body naming the tie-order change for every caller, with the trailer.

---

### Task 2: Move the `index.queryItems` handler into `ipc/query-items-rpc.ts`

**Spec:** Background → File-size baselines. Design → Where the code lives (including "No import cycle").

A pure move. No behaviour changes, no new test cases; the existing suites are the test.

**Files:**

- Create (under `packages/gateway/src`):
  - `ipc/diagnostics-rpc-error.ts`: the `DiagnosticsRpcError` class, moved verbatim;
  - `ipc/query-items-rpc.ts`: moved from `ipc/diagnostics-rpc.ts` lines 476-798, in order: the comment block and `type QueryExplain = NegationExplain`, `QueryItemsRequest`, `optFiniteInt`, `stringArrayParam`, `parseQueryAt`, `parseQueryItemsParams`, `negationResult`, `withMediaSourceSize`, `withMediaSourceSizes`, `timeWindow`, `pointInTimeQueryItems`, `rpcIndexQueryItems`; plus the imports they need (`asRecord`, the five `item-history-at` functions, `buildItemListSql`, `IndexedItem` / `LocalIndex` types, `NegationExplain`, the negation-query trio, `mediaSourceBytes`, `parseAtParam` / `AtTimeError`, `gatewayZone`, `DiagnosticsRpcError` from `./diagnostics-rpc-error.ts`). The only edits:
    - `rpcIndexQueryItems(params: unknown, index: LocalIndex): unknown` is exported and returns the bare value (what was `value` inside `{ kind: "hit", value }`);
    - `negationResult` returns the value, not a `DiagnosticsRpcOutcome`;
    - `pointInTimeQueryItems(index, req)` takes the index and reads `index.getDatabase()`;
    - every `requireLocalIndex(ctx)` becomes `index`, every `requireDb(ctx)` becomes `index.getDatabase()`.
- Modify:
  - `packages/gateway/src/ipc/diagnostics-rpc.ts`: delete the moved block and the class; `import { DiagnosticsRpcError } from "./diagnostics-rpc-error.ts";` and `export { DiagnosticsRpcError } from "./diagnostics-rpc-error.ts";` (so `platform-rpcs.ts`, `dispatchers-coverage.test.ts` and the two diagnostics test files keep their imports); `import { rpcIndexQueryItems } from "./query-items-rpc.ts";`; the arm becomes `case "index.queryItems": return { kind: "hit", value: rpcIndexQueryItems(params, requireLocalIndex(ctx)) };`; delete the imports nothing else uses (`annotateStateAt`, `buildAtClause`, `buildAtGapClause`, `earliestHistoryMs`, `pointInTimeDisclosure`, `buildItemListSql`, `IndexedItem`, `NegationExplain`, the negation-query trio, `mediaSourceBytes`, `parseAtParam` / `AtTimeError`, `gatewayZone`; verified: each is used only in the moved block). `LocalIndex` (type), `LocalIndexClass` and `asRecord` stay;
  - `docs/structure-audit/file-size-baseline.json`: `packages/gateway/src/ipc/diagnostics-rpc.ts` lowered from 1058 to its exact new `wc -l` (expected about 710).

**Interfaces:**

- Produces `rpcIndexQueryItems(params: unknown, index: LocalIndex): unknown` from `ipc/query-items-rpc.ts`.
- Produces `DiagnosticsRpcError` from `ipc/diagnostics-rpc-error.ts`, still re-exported from `ipc/diagnostics-rpc.ts`.
- `ipc/query-items-rpc.ts` must not import `ipc/diagnostics-rpc.ts` (it imports the query module).
- Resolving the index before parsing the params changes no outcome: `assertDiagnosticsRpcAccess` (`ipc/server/dispatchers/platform-rpcs.ts`) already answers `-32603` when there is no local index, and `requireLocalIndex` throws the same `-32603` for a direct `dispatchDiagnosticsRpc` caller.

Steps:

- [ ] **Step 1: Baseline the suites before moving.** `cd C:/gitrep/Nimbus-wt-paging/packages/gateway && bun test src/ipc/diagnostics-rpc.test.ts src/ipc/diagnostics-rpc.edges.test.ts src/ipc/diagnostics-rpc-at.test.ts src/ipc/people-rpc.test.ts src/ipc/server/dispatchers-coverage.test.ts src/ipc/server/dispatchers-chain.test.ts test/integration/index/point-in-time.acceptance.test.ts`. Expected: PASS. Record the pass counts.
- [ ] **Step 2: Move** per the Files block. Cut and paste; do not reformat the moved text beyond what `bun run lint` requires.
- [ ] **Step 3: Run** the Step 1 command again: the same pass counts, no test file edited. Then:
  - `cd C:/gitrep/Nimbus-wt-paging/packages/gateway && bun test src/security-invariants/`;
  - `cd C:/gitrep/Nimbus-wt-paging && wc -l packages/gateway/src/ipc/diagnostics-rpc.ts packages/gateway/src/ipc/query-items-rpc.ts`, set the baseline to the first number, then `bun run audit:file-size` (pass) and `bun run audit:boundaries` (no cycle);
  - `cd C:/gitrep/Nimbus-wt-paging && bun run typecheck && bun run typecheck:tests` (0 new errors);
  - `cd C:/gitrep/Nimbus-wt-paging && bun run preflight:fast`.

  Expected: PASS.
- [ ] **Step 4: Commit** `refactor(gateway): move the index.queryItems handler into ipc/query-items-rpc.ts`, body naming the baseline change (1058 → the exact count), with the trailer.

---

### Task 3: `cursor`, `hasMore` and `nextCursor` on `index.queryItems`

**Spec:** Design → Params; Validation; The cursor; Why `at` and the negations are not paged; The result; Compatibility. Stated bounds. Testing → `ipc/query-items-rpc.test.ts`.

**Files:**

- Create (under `packages/gateway/src`):
  - `ipc/query-items-rpc.test.ts`: the result-shape, paging and stated-bounds cases, calling `rpcIndexQueryItems(params, index)` over `createMemoryIndexDb()` + `new LocalIndex(db)`, plus one case through `dispatchDiagnosticsRpc`;
  - `ipc/query-items-rpc.params.test.ts`: the `-32602` cases.
- Modify (under `packages/gateway/src`) `ipc/query-items-rpc.ts`, created in Task 2:
  - `export type QueryItemsCursor = { readonly modifiedAt: number; readonly indexPrimaryKey: string };`
  - `QueryItemsRequest` gains `readonly cursor: QueryItemsCursor | undefined`;
  - `parseQueryCursor(raw: unknown): QueryItemsCursor | undefined`: `undefined` / `null` → `undefined`; else `asRecord(raw)` must be defined, `Object.keys(rec)` must have length 2, `modifiedAt` a number with `Number.isFinite`, `indexPrimaryKey` a string with `length > 0`; any failure throws `DiagnosticsRpcError(-32602, "cursor must be { modifiedAt, indexPrimaryKey }")`;
  - `assertCursorComposes(hasCursor: boolean, notTouching: string | undefined, noDownstreamIncident: boolean): void`: throws `-32602 "cursor does not compose with notTouching or noDownstreamIncident"`;
  - `parseQueryAt`'s `other` gains `readonly hasCursor: boolean` (doc comment: raw presence, a malformed cursor is still a cursor); after the window check, `if (other.hasCursor) throw new DiagnosticsRpcError(-32602, "at does not compose with cursor (a point-in-time read is not paged)")`;
  - `parseQueryItemsParams`: `const hasCursor = rec?.["cursor"] !== undefined && rec["cursor"] !== null;` beside `hasTimeWindow`; pass it to `parseQueryAt`; then `assertCursorComposes(hasCursor, notTouching, noDownstreamIncident)`; then `cursor: parseQueryCursor(rec?.["cursor"])` in the returned request;
  - `plainQueryItems(index, base, cursor, explain): Record<string, unknown>`, replacing the plain-path tail of `rpcIndexQueryItems`: `const listed: ItemListQueryParams = { ...base, limit: base.limit + 1, ...(cursor === undefined ? {} : { after: { modifiedAt: cursor.modifiedAt, id: cursor.indexPrimaryKey } }) };` `const fetched = index.listItems(listed);` `const hasMore = fetched.length > base.limit;` `const items = (hasMore ? fetched.slice(0, base.limit) : fetched).map(withMediaSourceSize);` `const last = hasMore ? items.at(-1) : undefined;` `const nextCursor = last === undefined ? null : { modifiedAt: Number(last.modifiedAt), indexPrimaryKey: last.indexPrimaryKey };` (`rowToItem` always sets `modifiedAt`, `index/local-index.ts:198`; the SDK types it optional). The value is `{ items, meta: { limit: base.limit, total: items.length }, hasMore, nextCursor }`, plus `explain: { sql, params }` from `buildItemListSql(listed)` when asked;
  - the negation and point-in-time branches are untouched (they never receive `after` or `limit + 1`).

**Interfaces:**

- Consumes `ItemListQueryParams.after` (Task 1) and `rpcIndexQueryItems(params, index)` (Task 2).
- Produces the wire param `cursor?: { modifiedAt: number; indexPrimaryKey: string } | null` and, on the plain path only, `hasMore: boolean` and `nextCursor: { modifiedAt: number; indexPrimaryKey: string } | null`.

Steps:

- [ ] **Step 1: Write the failing tests.** Fixture for `query-items-rpc.test.ts`: 250 rows over services `github` / `slack` / `jira` and types `pr` / `message` / `issue`, `modified_at = 1000 + Math.floor(i / 8)`, ids `${service}:x${String(i).padStart(4, "0")}`, inserted in shuffled order; a `walk(params, limit)` helper that calls `rpcIndexQueryItems({ ...params, limit, cursor })`, feeding `nextCursor` back until it is `null`, with a 1000-page guard that fails the test.
  - `"a call without a cursor returns items, meta, hasMore and nextCursor"`: `{}` gives 50 items, `meta` exactly `{ limit: 50, total: 50 }`, `hasMore: true`, `nextCursor` equal to the 50th item's `{ modifiedAt, indexPrimaryKey }`; the items equal the first 50 of one `limit: 1000` read, in order; `Object.keys(value).toSorted((a, b) => a.localeCompare(b))` is exactly `["hasMore", "items", "meta", "nextCursor"]`;
  - `"limit keeps its clamp and default"`: `limit: 5000` → `meta.limit` 1000; `limit: 0` → 1; `limit: "7"` → 50; none refused;
  - `"passing nextCursor back walks every row once"`: for no filter, `{ services: ["slack"] }`, `{ types: ["pr", "issue"] }`, `{ services: ["github"], types: ["pr"] }`, `{ sinceMs: 1005, untilMs: 1025 }` and limits 1, 7, 100: the walked `indexPrimaryKey`s equal one `limit: 1000` read in order, and are distinct; the last page has `hasMore: false` and `nextCursor: null`;
  - `"a page of exactly limit rows with nothing after it has hasMore false"`: a filter matching exactly 8 rows with `limit: 8` → 8 items, `hasMore: false`, `nextCursor: null`;
  - `"an empty result has nextCursor null"`: `{ services: ["nope"] }` → `items: []`, `hasMore: false`, `nextCursor: null`;
  - `"cursor: null is the first page"`: equals the `{}` result;
  - `"a row inserted above the cursor between pages is not returned; one inserted below it is"`: page 1 at `limit: 10`; insert one row newer than the cursor and one older; walking on returns the older, never the newer;
  - `"a row whose modified_at moves later between pages is not returned again"`: page 1; `UPDATE item SET modified_at = 99999 WHERE id = <a page-1 row>`; the rest of the walk does not contain it;
  - `"a row whose modified_at moves earlier than the cursor is returned twice"`: page 1; move a page-1 row to `modified_at = 1` ; the walk returns it again on a later page (pins the stated bound);
  - `"a modifiedAt with a fraction round-trips"`: a row stored with `modified_at = 1500.5` (bound through `db.run`), `limit: 1` from a cursor above it: the row comes back with `modifiedAt: 1500.5`, and its `nextCursor` pages past it to the next row;
  - `"the point-in-time and negation results have no hasMore or nextCursor key"`: `{ at: <a past time the fixture admits> }` (seed as `diagnostics-rpc-at.test.ts` does) and `{ noDownstreamIncident: true }` (substrate refusal or rows, either way): neither has the keys;
  - `"explain shows the predicate, the tiebreak and limit + 1"`: `{ limit: 5, cursor: { modifiedAt: 1010, indexPrimaryKey: "slack:x0081" }, explain: true }` → `explain.sql` contains `(modified_at, id) < (?, ?)` and `ORDER BY modified_at DESC, id DESC LIMIT ?`; `explain.params` ends with `1010, "slack:x0081", 6`; without a cursor, `explain.params` is `[6]` for `limit: 5`;
  - `"the index.queryItems arm still answers -32603 with no local index"`: `dispatchDiagnosticsRpc("index.queryItems", {}, ctx)` with `localIndex` absent throws a `DiagnosticsRpcError` with `rpcCode` -32603.
  - `query-items-rpc.params.test.ts`, each asserting a `DiagnosticsRpcError` with `rpcCode` -32602 and the exact message:
    - `"a non-object cursor is refused"`: `"x"`, `7`, `true`, `[]`, `[1000, "a:b"]`;
    - `"a missing or extra key is refused"`: `{ modifiedAt: 1 }`, `{ indexPrimaryKey: "a:b" }`, `{}`, `{ modifiedAt: 1, indexPrimaryKey: "a:b", id: "b" }`;
    - `"a bad modifiedAt is refused"`: `"1"`, `null`, `Number.NaN`, `Number.POSITIVE_INFINITY`;
    - `"a bad indexPrimaryKey is refused"`: `""`, `7`, `null`;
    - `"a cursor with at is refused with the at message"`: a valid cursor with a valid past `at`, and `cursor: "junk"` with the same `at` → `at does not compose with cursor (a point-in-time read is not paged)`;
    - `"a cursor with notTouching or noDownstreamIncident is refused"`: valid cursor with `notTouching: "tests/*"`, and with `noDownstreamIncident: true` → `cursor does not compose with notTouching or noDownstreamIncident`; a malformed cursor with `noDownstreamIncident: true` gets the same message;
    - `"an absent or null cursor and a null at still answer"`: `{ cursor: null, at: null }` is the first page;
    - `"existing refusals are unchanged"`: `{ at, sinceMs: 1 }` still `at does not compose with sinceMs or untilMs`; `{ notTouching: "" }` still `notTouching must be a non-empty glob pattern`.
- [ ] **Step 2: Run them.** `cd C:/gitrep/Nimbus-wt-paging/packages/gateway && bun test src/ipc/query-items-rpc.test.ts src/ipc/query-items-rpc.params.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** per the Files block. Keep `parseQueryItemsParams` ≤15 cognitive complexity: the new branches live in the two helpers.
- [ ] **Step 4: Run them**, plus:
  - `cd C:/gitrep/Nimbus-wt-paging/packages/gateway && bun test src/ipc/query-items-rpc.test.ts src/ipc/query-items-rpc.params.test.ts src/ipc/diagnostics-rpc.test.ts src/ipc/diagnostics-rpc.edges.test.ts src/ipc/diagnostics-rpc-at.test.ts src/ipc/people-rpc.test.ts src/ipc/lan-rpc.test.ts src/ipc/server/ src/index/ src/security-invariants/`;
  - `cd C:/gitrep/Nimbus-wt-paging/packages/gateway && bun test test/integration/index/point-in-time.acceptance.test.ts`;
  - `cd C:/gitrep/Nimbus-wt-paging/packages/gateway && bun test --coverage src/ipc/query-items-rpc.test.ts src/ipc/query-items-rpc.params.test.ts src/ipc/diagnostics-rpc.test.ts src/ipc/diagnostics-rpc.edges.test.ts src/ipc/diagnostics-rpc-at.test.ts src/index/item-list-query.test.ts src/index/item-list-paging.test.ts`: `query-items-rpc.ts`, `diagnostics-rpc-error.ts` and `item-list-query.ts` at ≥85% lines and ≥80% branches;
  - `cd C:/gitrep/Nimbus-wt-paging && bun run audit:file-size` (`query-items-rpc.ts` under 500; split a test file if one reaches 500);
  - `cd C:/gitrep/Nimbus-wt-paging && bun run typecheck && bun run typecheck:tests` (0 new errors);
  - `cd C:/gitrep/Nimbus-wt-paging && bun run preflight:fast`.

  Expected: PASS.
- [ ] **Step 5: Commit** `feat(gateway): index.queryItems takes a keyset cursor and returns hasMore and nextCursor`, with the trailer.

---

### Task 4: Docs, the two LAN corrections, and the full gate

**Spec:** Audience and reach. Docs to update. Stated bounds. Compatibility.

**Files:**

- Modify:
  - `.claude/commands/nimbus-ipc.md`:
    - the `index.*` section's opening sentence (line 185, "Read methods are available to LAN peers without `grant-write` and never mutate data."): the read methods never mutate data; the LAN allowlist admits them (I5), but they are not reachable from a paired peer, because the LAN server dispatches only federation methods. Keep the rest of the paragraph (`index.reembed*` CLI-only, I7, `FORBIDDEN_OVER_LAN`);
    - the `index.queryItems` row (line 189): its params (`services`, `types`, `sinceMs`, `untilMs`, `limit`, `notTouching`, `noDownstreamIncident`, `explain`, `at`, `cursor`), the order `modified_at DESC, id DESC`, and that the plain path returns `hasMore` and `nextCursor` (`{ modifiedAt, indexPrimaryKey }` or `null`); `cursor` is refused with `at` and the negations;
  - `docs/roadmap.md`:
    - Phase 8.5 "Smaller reads for the editor" row (line 1819): strike `a cursor on index.queryItems` and mark it `✅ 2026-12-04`, with a **shipped:** line (the cursor, the total order for every builder caller, `hasMore` / `nextCursor`, refused with `at` and the negations, no migration) and **Stated bounds:** (a pass is not a snapshot: a row moved past the cursor is missed, one moved earlier is returned twice, inserts above are missed and below are seen, deletions are silent; no reliable catch-up because `modified_at` is the connector's clock; the cursor is not bound to the filters and not checked against the index; tie order changes for every caller of the builder; `meta.total` is the page length; one service or one type alone sorts every matching row per page; an older gateway ignores `cursor`, so a client stops on a missing `nextCursor`; no cursor in the CLI, `GET /v1/items` or the MCP tools; the typed client method ships separately, in `nimbus-client`). The row stays `[ ]`, open for its other sub-items. Keep any sibling slice's tick already there;
    - the *Reviews you receive* row (line 1817): "readable by a paired LAN peer through the LAN-allowed `index.*` reads" becomes a statement that the LAN allowlist admits those `index.*` reads but a paired peer cannot call them, since the LAN server dispatches only federation methods;
    - the Phase 8.5 status in the phase table (line 162): add "the item cursor 2026-12-04" beside the egress feed;
  - `docs/CHANGELOG.md`: a new entry at the top of "Post-Phase-6 deliveries" (above the egress-feed entry, or above any sibling 2026-12-04 entry already merged), in the house shape:
    - `- **2026-12-04: Phase 8.5, Contextual Surfaces: a cursor on index.queryItems (no schema change, no new IPC method, no connector, credential or HITL type).**` (with `index.queryItems` in backticks);
    - `What you can do now:` a local client pages the plain `index.queryItems` read with `cursor: { modifiedAt, indexPrimaryKey }`, reading `hasMore` and `nextCursor` (`null` on the last page);
    - `How it works:` one bound row-value predicate `(modified_at, id) < (?, ?)` in the shared builder, served by `idx_item_modified_at` and V74's composite index; `limit + 1`; the handler moved to `ipc/query-items-rpc.ts`;
    - `What changed for existing callers:` the order among rows of equal `modified_at` is now `id DESC` for every caller of the builder (`index.queryItems`, `GET /v1/items`, untagged `clip.list`, the federated answer, the `nimbus ask` negation tools), so which tied rows a limit keeps can change; the plain result gains two keys; `explain` shows the tiebreak and `limit + 1`;
    - `Stated bounds:` as in the roadmap line, shortened;
  - `docs/architecture.md`:
    - a `### A cursor on index.queryItems (Phase 8.5, 2026-12-04)` section (with `index.queryItems` in backticks) directly above "Reviews you receive" (line 1163): the order and why `id` (not the rowid, not `external_id`), the row-value predicate and why not the `OR` form (with the measured numbers), `limit + 1`, why `at` and the negations are refused, the pass semantics (the stated bounds), the indexes and why no migration, the older-gateway compatibility note, and the rejected alternatives (offset, opaque cursor, rowid, `modified_at` alone, `synced_at`, a snapshot, tiebreak on paged calls only, paging `at` and the negations, refusing `limit` with a cursor, a new index);
    - "The three commands" paragraph (line 1346): `index.queryItems`'s `at` is also refused alongside `cursor`;
  - `packages/docs/src/content/docs/query-and-http.mdx` (line 21): `GET /v1/items` keeps the shared builder's order, now `modified_at DESC, id DESC`, and has no cursor.
- Not touched: `docs/SECURITY-INVARIANTS.md`, `docs/cli-reference.md`, `docs/schema-reference.md`, `CLAUDE.md` / `GEMINI.md` (their status summary stays true).

Steps:

- [ ] **Step 1: The LAN corrections.** Edit the two sentences (`nimbus-ipc.md` line 185, roadmap line 1817). `bunx markdownlint-cli2 .claude/commands/nimbus-ipc.md docs/roadmap.md`. Commit `docs: the LAN server dispatches only federation methods, so index reads are not LAN-reachable`, with the trailer.
- [ ] **Step 2: Write the rest of the docs.**
- [ ] **Step 3: Run the gate:**
  - `cd C:/gitrep/Nimbus-wt-paging && bun run typecheck && bun run typecheck:tests` (0 new errors);
  - `cd C:/gitrep/Nimbus-wt-paging && bun run lint` (the 3 pre-existing infos only);
  - `cd C:/gitrep/Nimbus-wt-paging && bunx markdownlint-cli2 docs/roadmap.md docs/CHANGELOG.md docs/architecture.md .claude/commands/nimbus-ipc.md packages/docs/src/content/docs/query-and-http.mdx` (0 errors; drop the `.mdx` path if the config does not cover it);
  - `cd C:/gitrep/Nimbus-wt-paging && bun run audit:status-drift && bun run audit:doc-refs && bun run audit:file-size`;
  - `cd C:/gitrep/Nimbus-wt-paging && git diff --stat origin/main` shows no change to `packages/gateway/src/ipc/lan-rpc.ts`, `packages/ui/src-tauri/`, `packages/gateway/src/ipc/server/server.ts`, `packages/gateway/src/ipc/http-server.ts`, `packages/gateway/src/ipc/http-server/data-reads.ts`, `packages/gateway/src/index/local-index.ts`, `packages/cli/`, `docs/SECURITY-INVARIANTS.md` or any migration;
  - `cd C:/gitrep/Nimbus-wt-paging && bun run preflight:fast`;
  - `cd C:/gitrep/Nimbus-wt-paging/packages/gateway && bun test src/security-invariants/`;
  - `cd C:/gitrep/Nimbus-wt-paging && bun run test`. Compare against the 10 known Windows failures (9 toolgen `ERR_TOOLGEN_SANDBOX_DEGRADED`, the `withServerListing` suite-order leak). Report any other failure.
- [ ] **Step 4: Commit** `docs(roadmap): Phase 8.5 item paging shipped`, with the trailer.
