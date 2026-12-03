# Item lookup and single-item fetch over IPC — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Two new owner-socket IPC methods — `items.resolve` (by URL, by repo+branch, by repo+number) and `items.fetch` (index one item on demand) — reusing the HTTP routes' resolver and fetch implementation, with index-backed branch/number lookup.

**Architecture:** A pure resolver module over two new V112 expression indexes; an `ipc/items-rpc.ts` module in the `prreview-rpc.ts` shape (`dispatchByMethod` + an `*RpcError`), wired through a `tryDispatchItemsRpc` in `ops-rpcs.ts` and the phase-4 router; the targeted-fetch closure and the `fetchable` predicate are lifted out of the HTTP sidecar boot into builders both transports receive.

**Tech Stack:** Bun, TypeScript strict, `bun:sqlite`, `bun test`.

**Spec:** `docs/superpowers/specs/2026-12-03-items-resolve-fetch-ipc-design.md`

## Global Constraints

- No `any`; `unknown` for external data. Bound SQL params only (I9).
- Triple rule: invariant wiring + `docs/SECURITY-INVARIANTS.md` + its enforcement test land in the same commit.
- Schema goes 111 → **112**; `CURRENT_SCHEMA_VERSION`, runner pins, and "schema V111" in `CLAUDE.md` and `GEMINI.md` move together.
- `items.resolve` issues SELECTs only (it runs on `localIndex.getDatabase()`, a writable handle).
- `items.fetch` is refused unless `isOwnerKind(caller.kind)` (`cli`, `ui`); no consent prompt.
- Egress `sourceId` for an IPC fetch is exactly `ipc:<clientKind>` — no client id.
- The whole `items` namespace is LAN-forbidden; neither method enters the Tauri `ALLOWED_METHODS`.
- `RESOLVE_CANDIDATE_CAP` (5) caps every branch answer. Param strings are capped at 2,048 chars (the `prreview-rpc.ts` `URL_MAX`).
- Tests run on Ubuntu, macOS and Windows; nothing path- or newline-specific.

Commands (from the worktree root unless stated): `cd packages/gateway && bun test <path>`; `bun run typecheck`; `bun run lint` (Biome).

## Review Focus

1. **An older open PR behind newer closed ones** — six closed PRs on the branch updated after the one open PR: the open one must still be `match`. Test in Task 2.
2. **A branch that exists in two repos, or in a PR and a CI run** — `feature/x` in `acme/web` and `acme/api`; a `pr` lookup in one repo never returns the other repo's PR or any `ci_run`. Test in Task 2.
3. **Dirty metadata at upgrade** — rows whose `metadata` is malformed JSON, `NULL`, a JSON array, or has `number` as the text `"7"`: the V112 upgrade succeeds and those rows are simply unfindable. Test in Task 1 and Task 2.
4. **`refs/heads/` alone, or whitespace** — invalid params, not a lookup of the empty branch. Test in Task 3.
5. **A fetch from a non-owner connection** — `mcp` and `unknown` are refused *before* any egress row or network call. Test in Task 3.

---

### Task 1: Schema V112 — the two lookup indexes

**Files:**
- Create: `packages/gateway/src/index/resolve-ref-v112-sql.ts`
- Modify: `packages/gateway/src/index/migrations/runner.ts` (add step after `:837`), `packages/gateway/src/index/local-index.ts:312`, `CLAUDE.md`, `GEMINI.md` ("schema V111" → "V112")
- Test: `packages/gateway/src/index/migrations/resolve-ref-v112.test.ts`; update the version pin in `packages/gateway/src/index/migrations/runner.test.ts` (~`:825`)

**Interfaces:**
- Produces: `RESOLVE_REF_V112_SQL: readonly string[]`; index names `idx_item_ref_branch`, `idx_item_ref_number`, which Task 2's plan test asserts.

- [ ] **Step 1: Write the failing tests** — in `resolve-ref-v112.test.ts`:
  - `"V112 creates idx_item_ref_branch and idx_item_ref_number"`: migrate a fresh DB to 112; `SELECT name FROM sqlite_master WHERE type='index'` contains both.
  - `"V112 upgrades a v111 DB holding dirty metadata"`: build at 111, insert `item` rows with `metadata` = `'{not json'`, `NULL`, `'[1,2]'`, `'{"number":"7","repo":"a/b"}'`, `'{"branch":"main","repo":"a/b"}'`; run the 111→112 step; expect no throw and `PRAGMA user_version` (or the runner's version read) = 112.
  - In `runner.test.ts`, change the pinned current version to `112`.
- [ ] **Step 2: Run** `cd packages/gateway && bun test src/index/migrations/resolve-ref-v112.test.ts src/index/migrations/runner.test.ts` — expected FAIL (indexes missing / version 111).
- [ ] **Step 3: Implement.** `RESOLVE_REF_V112_SQL` holds exactly the spec's two statements:
  ```sql
  CREATE INDEX IF NOT EXISTS idx_item_ref_branch ON item (
    type, json_extract(metadata,'$.repo'), json_extract(metadata,'$.branch'), service
  ) WHERE json_valid(metadata)
  CREATE INDEX IF NOT EXISTS idx_item_ref_number ON item (
    service, type, json_extract(metadata,'$.repo'), json_extract(metadata,'$.number')
  ) WHERE json_valid(metadata) AND json_type(metadata,'$.number') = 'integer'
  ```
  Header comment in the file's V111 style (what, why, who reads it). Add `simpleStep(111, 112, "item ref lookup indexes (Phase 8.5)", RESOLVE_REF_V112_SQL)`; set `CURRENT_SCHEMA_VERSION = 112`; update the two context files.
  Note: `json_type(...)` on invalid JSON errors in SQLite, so the partial `WHERE` must list `json_valid(metadata)` **first** — and SQLite does not guarantee short-circuit order in an index predicate. If the dirty-metadata test throws, change the number index's predicate to `WHERE json_valid(metadata) AND CASE WHEN json_valid(metadata) THEN json_type(metadata,'$.number') END = 'integer'` and keep the Task 2 query byte-identical to it.
- [ ] **Step 4: Run** the same tests — expected PASS. Then `bun test src/index` — PASS.
- [ ] **Step 5: Commit** — `feat(index): V112 lookup indexes for item by branch and by number`.

---

### Task 2: The branch and number resolver

**Files:**
- Create: `packages/gateway/src/index/resolve-by-ref.ts`
- Test: `packages/gateway/src/index/resolve-by-ref.test.ts`

**Interfaces:**
- Consumes: Task 1's indexes (by name, in the plan test); `RESOLVE_CANDIDATE_CAP` from `index/resolve-by-url.ts`.
- Produces:
  ```ts
  export type RefCandidate = {
    readonly id: string; readonly service: string; readonly type: string;
    readonly title: string; readonly url: string | null; readonly modified_at: number;
    readonly branch?: string; readonly number?: number; readonly state?: string;
  };
  export type RefResolveResponse =
    | { readonly found: true; readonly match: RefCandidate; readonly candidates: readonly RefCandidate[] }
    | { readonly found: false };
  export function resolveItemsByBranch(db: Database, q: {
    type: "pr" | "ci_run"; repo: string; branch: string; service?: string;
  }): RefResolveResponse;   // service required by the caller for "pr" (Task 3 validates)
  export function resolveItemByNumber(db: Database, q: {
    service: string; repo: string; number: number;
  }): RefResolveResponse;   // candidates = [match] when found
  ```

- [ ] **Step 1: Write the failing tests** (seed an in-memory DB migrated to 112, insert `item` rows directly):
  - `"open PR ranks first even behind six newer closed PRs"`: 6 `pr` rows state `closed`/`merged`, `modified_at` 200–700; 1 `open` at 100 → `match.state === "open"`, `candidates.length === 5`, `candidates[0].id` is the open one.
  - `"unknown and missing state sort after open"`.
  - `"scoped to repo and type"`: `feature/x` in `acme/web` and `acme/api`, plus a `ci_run` on `acme/web` → `pr` lookup for `acme/web` returns exactly the one PR.
  - `"ci_run with no service searches every CI service"`: rows under `github_actions` and `circleci`, same repo+branch → both returned, newest first; with `service: "circleci"` only that one.
  - `"branch match is case-sensitive"`: `Feature/X` stored, `feature/x` asked → `found: false`.
  - `"text-stored number is never matched"`: `metadata.number = "7"` → `resolveItemByNumber(..., 7)` is `found: false`; integer 7 → found.
  - `"number tie-break is newest then id"`: two rows same repo+number → the higher `modified_at`.
  - `"dirty metadata rows are skipped, not thrown on"`: the four dirty shapes from Task 1 present → lookups still answer.
  - `"uses the V112 indexes"`: `EXPLAIN QUERY PLAN` of each query (export the SQL strings as `BRANCH_SQL`/`NUMBER_SQL` constants for the test) mentions `idx_item_ref_branch` / `idx_item_ref_number`.
  - `"read-only"`: `SELECT total_changes()` is unchanged across a batch of lookups.
  - `"candidate carries only the named fields"`: `Object.keys(match)` ⊆ the `RefCandidate` keys (no `body`, no `metadata`).
- [ ] **Step 2: Run** `cd packages/gateway && bun test src/index/resolve-by-ref.test.ts` — FAIL (module missing).
- [ ] **Step 3: Implement** `resolve-by-ref.ts`. Each query repeats Task 1's index expressions **byte for byte** and its partial predicate, then orders in SQL before `LIMIT ?` (bound to `RESOLVE_CANDIDATE_CAP`): `pr` → `CASE json_extract(metadata,'$.state') WHEN 'open' THEN 0 ELSE 1 END, modified_at DESC, id ASC`; `ci_run` → `modified_at DESC, id ASC`. `service` is bound when given, else omitted from the WHERE. Map rows field by field (never a spread); `branch`/`number`/`state` only when the JSON value has the right type.
- [ ] **Step 4: Run** the test — PASS.
- [ ] **Step 5: Commit** — `feat(index): resolve items by repo+branch and repo+number`.

---

### Task 3: `ipc/items-rpc.ts` — params, owner gate, both methods

**Files:**
- Create: `packages/gateway/src/ipc/items-rpc.ts`
- Test: `packages/gateway/src/ipc/items-rpc.test.ts`

**Interfaces:**
- Consumes: Task 2's functions; `resolveItemByUrl` (`index/resolve-by-url.ts`); `isOwnerKind` (`ipc/incident-rpc.ts:111`); `dispatchByMethod`, `RpcMissOrHit` (`ipc/_lib/dispatch-by-method.ts`); `TargetedFetchOutcome` (`sync/targeted-fetch.ts`).
- Produces:
  ```ts
  export class ItemsRpcError extends Error { constructor(readonly rpcCode: number, message: string) }
  export type ItemsRpcCtx = {
    readonly db: Database;
    /** Absent or rejecting ⇒ resolve answers without `fetchable`. */
    readonly resolveFetchable?: () => Promise<(host: string) => boolean>;
    /** Absent ⇒ items.fetch throws ItemsRpcError(-32001, "ERR_ITEMS_FETCH_UNAVAILABLE: …"). */
    readonly fetchItem?: (url: string, callerLabel?: string) => Promise<TargetedFetchOutcome>;
  };
  export type ItemsCaller = { readonly kind: ClientKind };
  export function dispatchItemsRpc(method: string, params: unknown, ctx: ItemsRpcCtx, caller: ItemsCaller): Promise<RpcMissOrHit>;
  export async function fetchableOrUndefined(
    resolveFetchable: (() => Promise<(host: string) => boolean>) | undefined,
  ): Promise<((host: string) => boolean) | undefined>;   // catches, never logs the reason
  ```

- [ ] **Step 1: Write the failing tests:**
  - Validation (`-32602`): non-object; unknown key; two input forms at once; `number` of `0`, `-1`, `1.5`, `"7"`; any string empty/whitespace or > 2,048 chars; `branch: "refs/heads/"`; `branch: "refs/heads/   "`; `pr` branch form without `service`.
  - `"refs/heads/ is stripped once"`: `refs/heads/main` resolves the row stored as `main`; `refs/heads/refs/heads/x` looks up `refs/heads/x`.
  - `"url form returns resolveItemByUrl unchanged"`: same object as calling it directly; with `resolveFetchable` rejecting → answered without `fetchable` and nothing logged.
  - `"resolve is open to every kind"`: `cli`, `ui`, `mcp`, `unknown` all succeed.
  - `"fetch is owner-only, refused before any call"`: `mcp` and `unknown` → `ItemsRpcError` code `-32000` message starting `ERR_ITEMS_FETCH_FORBIDDEN_CLIENT`, and the `fetchItem` spy was **not** called.
  - `"fetch passes ipc:<kind> and returns all six outcomes as results"`: spy returns each `TargetedFetchOutcome` variant in turn → returned unchanged; spy received `("https://…", "ipc:cli")`.
  - `"fetch without a wired closure is an unavailable error"`: `-32001`, `ERR_ITEMS_FETCH_UNAVAILABLE`.
  - `"other methods miss"`: `items.nope` → `{ kind: "miss" }`.
- [ ] **Step 2: Run** `cd packages/gateway && bun test src/ipc/items-rpc.test.ts` — FAIL.
- [ ] **Step 3: Implement** in the `prreview-rpc.ts` shape. Param parser rejects unknown keys; exactly one of `url` | `branch` | `number` present; `type` defaults to `"pr"`; for `type: "pr"` with `branch`, `service` is required. Owner check is the first statement of the `items.fetch` handler.
- [ ] **Step 4: Run** the test — PASS.
- [ ] **Step 5: Commit** — `feat(ipc): items.resolve and items.fetch handlers`.

---

### Task 4: Lift the fetch builders; wire the methods into the IPC server

**Files:**
- Modify: `packages/gateway/src/platform/assemble/http-sidecar-boot.ts:240-317` — add `buildTargetedFetchItem(deps: { db; vault; syncScheduler; logger }): (url: string, callerLabel?: string) => Promise<TargetedFetchOutcome>` and `buildResolveFetchable(vault): () => Promise<(host: string) => boolean>`; make `bootTargetedFetchIntoHttpSidecar` / `bootResolveFetchableIntoHttpSidecar` assign their results; correct the header comment's closure count and add a sentence naming the IPC caller.
- Modify: `packages/gateway/src/ipc/http-server/options.ts:62` — `fetchItem?: (url: string, callerLabel?: string) => Promise<TargetedFetchOutcome>`.
- Modify: `packages/gateway/src/ipc/http-server/resolve-reads.ts:52-56` — use `fetchableOrUndefined` from Task 3.
- Modify: `packages/gateway/src/ipc/server/options.ts` (beside `localIndex?` at `:73`) — add `fetchItem?` (same type) and `resolveFetchable?`.
- Modify: `packages/gateway/src/ipc/server/dispatchers/ops-rpcs.ts` — add `tryDispatchItemsRpc(ctx, method, params, clientId)` modelled on `tryDispatchPrereviewRpc` (`:435-457`): skip unless `method.startsWith("items.")` and `localIndex` is set; caller `{ kind: ctx.getClientKind(clientId) }`; map `ItemsRpcError` → `RpcMethodError`.
- Modify: `packages/gateway/src/ipc/server/dispatchers.ts` (export) and `dispatchers/phase4-router.ts` (import + list entry beside `tryDispatchPrereviewRpc`).
- Modify: `packages/gateway/src/platform/assemble.ts` — at the `bootTargetedFetchIntoHttpSidecar` call (`:990`), build each closure **once** and assign it to both `httpSidecarOpts` and `ipcOpts` (declared at `:850`, consumed at `:1833`).
- Test: `packages/gateway/src/ipc/server/dispatchers-items.test.ts`; extend `packages/gateway/src/platform/assemble/http-sidecar-fetch.test.ts`.

**Interfaces:**
- Consumes: Task 3's `dispatchItemsRpc`, `ItemsRpcError`, `fetchableOrUndefined`.
- Produces: `items.resolve` / `items.fetch` reachable on the IPC socket.

- [ ] **Step 1: Write the failing tests:**
  - `dispatchers-items.test.ts` (use the harness the neighbouring `dispatchers-*.test.ts` files use): a `cli` client calling `items.fetch` reaches the injected `fetchItem` with `"ipc:cli"`; a server built without `fetchItem` answers `-32001`; `items.resolve` with `{url}` answers; a non-`items.` method is not consumed.
  - `http-sidecar-fetch.test.ts`: `"the HTTP route and the IPC server receive the same fetch closure"` — `buildTargetedFetchItem` called once in assemble's wiring helper; and the HTTP route still threads its token label as `callerLabel`.
- [ ] **Step 2: Run** `cd packages/gateway && bun test src/ipc/server/dispatchers-items.test.ts src/platform/assemble/http-sidecar-fetch.test.ts` — FAIL.
- [ ] **Step 3: Implement** the file changes listed above.
- [ ] **Step 4: Run** those tests, then `bun test src/ipc src/platform` and `bun run typecheck` from the root — PASS.
- [ ] **Step 5: Commit** — `feat(ipc): serve items.resolve and items.fetch on the socket`.

---

### Task 5: Invariants — LAN, Tauri, demo, egress attribution, label prefix

**Files:**
- Modify: `packages/gateway/src/ipc/lan-rpc.ts` — `"items"` in `FORBIDDEN_OVER_LAN` with a one-line why (index-membership read + credentialed fetch). Add `"items.fetch"` to `WRITE_METHODS` too (defence in depth if the namespace entry is ever narrowed).
- Modify: `packages/gateway/src/ipc/server/demo-gate.ts:16` — `"items.fetch"` in `DEMO_REFUSED_METHODS`.
- Modify: `packages/gateway/src/clips/clip-token-store.ts:89` — `addApiToken` throws on a label starting with `ipc:` (keeps the egress `sourceId` prefix unambiguous).
- Modify: `packages/gateway/src/egress/sync-egress.ts:75-77` comment; `docs/SECURITY-INVARIANTS.md` I5, I29 (~`:1074`, `:1089`), I41 entries — name both targeted-fetch entry points.
- Test: `security-invariants/i05-lan-method-allowlist.test.ts`, `i07-tauri-allowlist.test.ts`, `i29-egress-ledger.test.ts` (`:500-520` region), `ipc/server/demo-gate.test.ts`, `clips/clip-token-store.test.ts`.

- [ ] **Step 1: Write the failing tests:**
  - I5: `"the items namespace is refused over LAN by a WHOLE-namespace entry"` — source matches `/^\s*"items",\s*$/m`; `checkLanMethodAllowed` throws `ERR_METHOD_NOT_ALLOWED` for `items.resolve` and `items.fetch` with `writeAllowed` true and false.
  - I7: neither `items.resolve` nor `items.fetch` appears in `gateway_bridge.rs`'s `ALLOWED_METHODS`.
  - I41: `demoRefusal("items.fetch")` refuses; `items.resolve` is not refused.
  - I29: an IPC `items.fetch` through the real `targetedFetch` with an in-memory ledger appends one `sync` row with `sourceId === "ipc:cli"` **before** the stub `fetchOne` runs; an appender that throws aborts the fetch and `fetchOne` never runs. Update the existing comment/assertions that name `POST /v1/items/fetch` as the sole entry point.
  - Label: `addApiToken(vault, "ipc:x", …)` rejects; `"browser"` still works.
- [ ] **Step 2: Run** `cd packages/gateway && bun test src/security-invariants/i05-lan-method-allowlist.test.ts src/security-invariants/i07-tauri-allowlist.test.ts src/security-invariants/i29-egress-ledger.test.ts src/ipc/server/demo-gate.test.ts src/clips/clip-token-store.test.ts` — FAIL.
- [ ] **Step 3: Implement** the listed changes and the `SECURITY-INVARIANTS.md` text, in this one commit (triple rule).
- [ ] **Step 4: Run** the same tests — PASS.
- [ ] **Step 5: Commit** — `feat(security): items.* LAN-forbidden, demo-refused fetch, IPC fetch attribution (I5, I29, I41)`.

---

### Task 6: Roadmap, changelog, full gate

**Files:**
- Modify: `docs/roadmap.md` § Phase 8.5 — tick "Item lookup over IPC" and "Single-item fetch over IPC" with what shipped and the recorded gaps (Jenkins; branch-less GitLab events / GitHub search rows; GitLab tag pipelines).
- Modify: `docs/CHANGELOG.md` — dated entry.

- [ ] **Step 1:** Write the two doc changes.
- [ ] **Step 2: Run the full gate** from the root: `bun run typecheck`, `bun run lint`, `cd packages/gateway && bun test` — all PASS. Then any `audit:*` script CI runs on doc/roadmap drift (check `.github/workflows` for the PR job's list) — PASS.
- [ ] **Step 3: Commit** — `docs(roadmap): Phase 8.5 lookup and fetch over IPC shipped`.

The `@nimbus-dev/client` methods are a separate release in `nimbus-client`, after this merges.
