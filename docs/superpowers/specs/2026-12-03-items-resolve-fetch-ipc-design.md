# Phase 8.5, slice 1 — Item lookup and single-item fetch over IPC

**Status:** design, approved approach (owner, 2026-12-03). First of four Phase 8.5 slices, in
this order: (1) lookup + fetch over IPC — this doc; (2) the `editor` connection kind; (3) reviews
you receive; (4) the smaller reads. Each gets its own design.

## Intent

The VS Code extension's top roadmap item is "Your branch": show the current branch's pull request
and latest build. Today it can only guess, by searching the index. The gateway can already answer
exactly — `GET /v1/items/resolve` and `POST /v1/items/fetch` — but only over HTTP, behind the
browser extension's clip token. The editor talks IPC only (it is forbidden from raw HTTP), so this
slice puts the same two capabilities on IPC, and adds the one lookup the editor actually needs and
HTTP never had: **by branch** (and by number).

Roadmap row: `docs/roadmap.md` § Phase 8.5 — "Item lookup over IPC" and "Single-item fetch over
IPC". Acceptance criterion this slice satisfies: *"A typed client release can find an indexed pull
request from its URL, branch reference or number over IPC, and fetch one that is not indexed yet,
with the fetch recorded in the egress ledger."* (The client release itself ships in
`nimbus-client`, outside this repo.)

## Goals

- `items.resolve` IPC method: find an indexed item by **URL**, by **service + repo + branch**, or
  by **service + repo + number**.
- `items.fetch` IPC method: index one item on demand from its URL, exactly as `POST /v1/items/fetch`
  does, with the same egress-ledger rows.
- Branch and number lookup are index-backed (no full-table `json_extract` scan), because the editor
  calls this on every branch change.

## Non-goals

- No change to the HTTP routes' behavior, auth or response shapes.
- No `@nimbus-dev/client` change in this repo (that is `nimbus-client`'s release).
- No reviews, no `editor` kind, no cursor/time-window reads — later slices.
- No new lookup keys beyond URL / branch / number (e.g. commit SHA, title).

## Anti-goals (would be a failure even if it works)

- **Guessing.** An ambiguous URL must still answer `ambiguous` with candidates, never pick one.
- **A second fetch path.** The IPC fetch must run the *same* `targetedFetch` with the same host
  boundary, rate-limiter bucket, depth enforcement and egress appenders as HTTP — not a parallel
  implementation that can drift.
- **Unattributed egress.** Every IPC fetch row must name its caller, as HTTP rows name the token
  label.
- **Leaking past metadata.** `items.resolve` returns the same metadata-only shape as the HTTP
  route; no `body`, no full `metadata`.

## Constraints

- Security invariants: I9 (bound params). I13 (HTTP writes) is **not** the gate here — IPC is the
  owner's socket. `items.resolve` reads through the same `localIndex` (`ipc/server/options.ts:73`)
  that `index.queryItems` already reads through — no new handle. `items.fetch` writes only through
  `targetedFetch`'s own sync-context path (the scheduler's `SyncContext`); the IPC dispatcher opens
  no handle of its own. I29: one egress row before the outbound request; a failed append aborts —
  inherited unchanged from `targetedFetch`.
- I5 (LAN): the LAN gate is a **denylist** (`FORBIDDEN_OVER_LAN`, `ipc/lan-rpc.ts:10`, checked at
  `:328`), default-allow — a new method is reachable by any paired peer unless listed. I7 (Tauri):
  `ALLOWED_METHODS` in `ui/src-tauri/src/gateway_bridge.rs:87` is an allowlist — leave it alone.
- Triple rule: any invariant wiring + `docs/SECURITY-INVARIANTS.md` + enforcement test land in the
  same commit.
- Schema migration: next version is **V112** (`index/migrations/runner.ts`, last step 110→111).
- Platform equality: tests run on Ubuntu, macOS and Windows.

## Approaches considered

- **A. Two methods, index-backed branch/number lookup (chosen).** New resolver over
  `metadata.branch` / `metadata.number`, with expression indexes added in V112. Cost: a migration
  and the docs for a new IPC write path. Picked because the editor queries on every branch change
  and a large index makes a scan visible.
- **B. Same methods, no migration** — a bounded `json_extract` scan filtered by service and type
  (the shape `preflight/preflight.ts` already uses for CI runs by branch). Cheaper to ship; slower
  on a big index. Rejected for the hot path; it remains the fallback if the migration proves
  unsafe (see Risks).
- **C. URL-only lookup over IPC.** Rejected: from a branch the editor does not know the PR number,
  so it has no URL to send — which is exactly its case.

## Design (decided)

### `items.resolve`

Params — exactly one of:

```ts
{ url: string }
{ service: string; repo: string; branch: string; type?: "pr" | "ci_run" }   // type defaults to "pr"
{ service: string; repo: string; number: number }                           // type is "pr"
```

- **URL:** delegates to `resolveItemByUrl(db, url, { fetchable })` unchanged, including the
  `ambiguous` answer with up to `RESOLVE_CANDIDATE_CAP` candidates. `fetchable` is derived fresh
  per call and degrades to absent on a Vault error, as `handleItemsResolve` does today (and,
  like it, the rejection reason is not logged). That "derive, catch, degrade" step is extracted
  into one shared helper both the HTTP route and the IPC method call, so it cannot drift.
- **Branch:** all items with that `service`, `type`, `metadata.repo` and `metadata.branch`.
  Matching is **exact and case-sensitive** on the stored values (git branch names are
  case-sensitive); the resolver strips one leading `refs/heads/` from the input as a convenience
  and does nothing else. `repo` is the form the connector stores (`owner/name` on GitHub and
  Bitbucket, `pathWithNamespace` on GitLab) — the client derives it from the git remote.
  Ordered: for `pr`, `metadata.state = 'open'` first (the state is already normalised to
  `open | closed | merged` for all three hosts by `connectors/pr-meta.ts`), then `modified_at`
  desc; for `ci_run`, `modified_at` desc. The index narrows the rows; the state ordering is a sort
  over that small set, not index-backed. Returns up to `RESOLVE_CANDIDATE_CAP` as `candidates`,
  plus `match` = the first. A branch legitimately has several PRs over time and many CI runs, so
  "more than one" is not ambiguity here — it is a ranked list.
  **Known gap:** Jenkins writes no `branch` or `repo` (`connectors/jenkins-sync.ts:128`), so a
  Jenkins build is never found by branch; GitHub Actions, CircleCI and GitLab pipelines are. The
  builder confirms each of those three writes `metadata.repo` in the same form as the code host's
  PR rows, and records any that does not as a further known gap rather than normalising it here.
- **Number:** the unique `pr` with that `service`, `metadata.repo`, `metadata.number`; zero or one.
  The index expression and the query both guard with `json_type(metadata,'$.number') = 'integer'`
  (as `resolve-by-url.ts` guards `branch`), so a text-stored number is never matched by accident;
  the builder checks each connector stores an integer (`numberField`) and adds a test per host.
- Result shape reuses `ResolveResponse`'s candidate fields (`id, service, type, title, url,
  modified_at`, `branch` when present) — field by field, never a row spread. A not-found answer
  carries `fetchable` for URL input only (branch/number have no URL to fetch).
- Param validation: reject missing/empty fields, more than one input form, non-integer or
  non-positive `number`, and over-long strings, with the IPC layer's usual invalid-params error.

Metadata keys are already uniform across the three code hosts (`type: "pr"`, `metadata.repo`,
`metadata.number`, `metadata.branch` — `github-sync.ts`, `bitbucket-sync.ts`,
`_lib/gitlab/events.ts`); CI connectors write `metadata.branch` and `metadata.repo` on `ci_run`.

### `items.fetch`

Params `{ url: string }`. Calls the same `TargetedFetch` closure the HTTP sidecar uses and returns
`TargetedFetchOutcome` **as a plain result, all six variants** (`indexed` / `not_found` /
`unsupported_url` / `no_targeted_fetch` / `not_configured` / `rate_limited`) — the typed client
gets a fixed discriminated union, not a mix of results and status-shaped errors. Only invalid
params, and the fetch seam being unavailable, are JSON-RPC errors. A thrown failure inside the
fetch (e.g. an egress append that aborts it) surfaces as the IPC layer's usual internal error.
No extra timeout or concurrency cap beyond what `targetedFetch` and the shared rate-limiter bucket
already impose; the IPC socket already serves other long calls (`agent.invoke`).

- The closure is built today inside `bootTargetedFetchIntoHttpSidecar`
  (`platform/assemble/http-sidecar-boot.ts:278-317`) and assigned only to
  `httpSidecarOpts.fetchItem`. Lift it into a `buildTargetedFetchItem({db, vault, syncScheduler,
  logger})` that returns the closure; the sidecar boot assigns it, and the IPC server receives the
  same function. If the scheduler is built after the IPC server in `platform/assemble`, pass it as
  a late-bound getter (the `getAgentInvokeHandler` pattern) that answers "unavailable" until set;
  otherwise pass it at construction. Builder checks the assemble order and picks. The header
  comment's count of `recordSyncEgress` closures does not change: it is still one closure, now
  with two callers — the comment gains a sentence naming the IPC caller.
- `callerLabel`: `ipc:<clientKind>` from the connection's declared kind (`ServerCtx`'s
  `getClientKind`), nothing else — no client id in the ledger row, so the label is bounded and
  carries nothing sensitive. Until slice 2 adds the `editor` kind, VS Code fetches record as
  `ipc:unknown` (or whatever it declares today); that is accepted for this slice, and slice 2
  makes it `ipc:editor` with no change here. HTTP rows keep their token label, so an IPC fetch is
  already distinguishable from a browser-extension fetch by the `ipc:` prefix.
- **No consent prompt.** Over HTTP the owner-paired clip token is the authorization; over IPC the
  socket is owner-only. The fetch is an outbound *read* under the user's own credential, already
  rate-limited and recorded in the ledger. (Owner decision, 2026-12-03.)
- **LAN: the whole `items` namespace goes into `FORBIDDEN_OVER_LAN`** (my call: resolve reveals
  which URLs and branches are indexed, and fetch spends the owner's credential — neither is a
  paired peer's business; a peer that needs it later gets its own decision). Because forbidden,
  `items.fetch` needs no `WRITE_METHODS` entry; if the I5 test requires every write to be
  classified, add it there too. Tests: `i05-lan-method-allowlist.test.ts` asserts both methods are
  refused over LAN; `i07-tauri-allowlist.test.ts` asserts neither is in `ALLOWED_METHODS`.

### Schema V112

Two partial expression indexes on `item`, in a new `index/resolve-branch-v112-sql.ts`, added as
`simpleStep(111, 112, …)` in `index/migrations/runner.ts`, with every version-pinned assertion
(runner tests, the schema version in `CLAUDE.md` / `GEMINI.md` "schema V111") bumped in the same
commit:

- `(service, type, json_extract(metadata,'$.repo'), json_extract(metadata,'$.branch')) WHERE json_valid(metadata)`
- `(service, type, json_extract(metadata,'$.repo'), json_extract(metadata,'$.number')) WHERE json_valid(metadata) AND json_type(metadata,'$.number') = 'integer'`

`CREATE INDEX` runs once at upgrade; no batching (an index build over `item` is a single pass,
comparable to past index-adding steps).

The resolver's queries must repeat the exact expressions and the `json_valid(metadata)` predicate,
or SQLite will not use the partial index — a test asserts the plan (`EXPLAIN QUERY PLAN` names the
index).

### Docs and tests

- `docs/roadmap.md` Phase 8.5: tick the two rows with what shipped. `docs/CHANGELOG.md` entry.
- `docs/SECURITY-INVARIANTS.md`: note under I13/I29 that targeted fetch now has a second
  (IPC) entry point sharing the one implementation; update any closure/appender count it states.
- Tests: resolver unit tests per input form (incl. ordering, cap, not-found, ambiguous URL);
  migration test; query-plan test; IPC dispatcher tests (validation, read-only handle for resolve,
  fetch reaches the shared closure and passes `callerLabel`); LAN/renderer exclusion test.

## Calls made in this doc (not discussed with the owner — check these)

- The whole `items` namespace is forbidden over LAN.
- `callerLabel` is `ipc:<clientKind>` only; VS Code records as `ipc:unknown` until slice 2.
- All six fetch outcomes are plain results, not errors.
- Branch match is exact and case-sensitive, stripping only `refs/heads/`.
- Jenkins builds are not findable by branch (it stores no branch); recorded as a gap, not fixed.

## Left to the builder

- Exact method naming if the dispatcher's prefix conventions prefer `index.*` over `items.*`
  (follow what `index-rpcs.ts` / `platform-rpcs.ts` already do; `items.*` is the default).
- Which dispatcher file hosts the two methods.
- The string-length cap for params.

## Risks

- **Migration on malformed JSON.** A non-partial `json_extract` index fails to build if any row's
  `metadata` is invalid JSON; the partial `WHERE json_valid(metadata)` avoids that. If an index
  still proves unsafe on real data, fall back to approach B for that key.
- **Branch names are not unique across repos.** Always scoped by `service` + `repo`; the editor
  derives both from the git remote.
