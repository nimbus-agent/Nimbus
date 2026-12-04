# A live egress feed — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Tell every local connection, within 250 ms, when egress-ledger rows have been committed, with a head tick `{ headId, rowCount }`, so the editor stops polling. Clients read the rows through the unchanged `egress.list`.

**Architecture:**

- **The feed.** A new, late-bound `egress/egress-feed.ts`. `appendEgressEntry` calls its hook after the insert; the hook only marks the feed dirty and arms a 250 ms timer. The timer reads the committed head and emits only when the head id changed.
- **The notification.** A `gateway.event` kind, `egress.appended`, broadcast by the existing IPC broadcast. No new method.
- **The binding.** At boot, beside `setGatewayEventBroadcast`, moved into a new `platform/assemble/gateway-event-binding.ts` so `assemble.ts` shrinks.
- **The CLI.** `nimbus tail` renders the kind under a new `egress` category.

**Tech Stack:** Bun, TypeScript (strict), bun:sqlite, `bun test`, Biome.

**Spec:** `docs/superpowers/specs/2026-12-04-egress-feed-design.md`. The spec is the authority. Every task reads the spec section it names before starting.

## Global Constraints

**The tick.**

- Envelope `gateway.event`, `kind: "egress.appended"`, payload exactly `{ headId: number, rowCount: number }`.
- `headId` is the newest row's integer `id` (0 for an empty ledger), never the hash. `rowCount` is `COUNT(*)` at the same read.
- No row field, ever: no destination, method, source type or id, summary, statuses or hash.

**Commit safety.**

- The hook `noteEgressAppended(db)` is the LAST statement of `appendEgressEntry`'s success path, after `dbRun`. It does no database work and never throws.
- Only the flush reads the database. It re-arms instead of reading when `db.inTransaction` is true, and emits only when `headId !== lastHeadId`.
- `lastHeadId` is read at bind, so a bound feed never ticks for rows that were there before it.
- An emit that throws is swallowed; it never reaches an appender.

**Coalescing.** `EGRESS_FEED_COALESCE_MS = 250`, a constant. One timer per window; the timer is unref'd.

**Layering.** `egress/egress-feed.ts` imports nothing from `ipc/`. The emit function is injected at bind.

**Audience.** The existing `broadcast`. No kind filter, no LAN change (`ipc/lan-rpc.ts`, `ipc/lan-server.ts` untouched), no Tauri `ALLOWED_METHODS` change, no new method.

**Triple rule.** The I29 paragraph in `docs/SECURITY-INVARIANTS.md`, its test `security-invariants/i29-egress-feed.test.ts` and the production wiring (the boot binding) land in the same commit (Task 2). The I29 statement itself does not change.

**File-size baselines** (`docs/structure-audit/file-size-baseline.json`) are never raised.

- A shrunk baselined file has its baseline lowered to its exact count.
- An unbaselined file fails at 500 lines.
- **No headroom:** `packages/gateway/src/platform/assemble.ts` (1944, at baseline), `packages/cli/src/commands/tail.test.ts` (977, at baseline) and `packages/gateway/src/security-invariants/i29-egress-ledger.test.ts` (1107, at baseline). New tests for those areas go in new sibling files; `assemble.ts` must shrink.
- Headroom: `egress/egress-ledger.ts` 119, `ipc/gateway-events.ts` 178, `ipc/gateway-events.test.ts` 142, `egress/egress-ledger.test.ts` 138, `cli/src/commands/tail.ts` 400 (all unbaselined, limit 500).

**Cross-platform.** LF line endings in every file. No path or newline assumptions; source pins normalise `\r\n`.

**Coverage.** Per-file floors on CI Linux: 85% lines and 80% branches for every new or touched source file, `egress-feed.ts` and `gateway-event-binding.ts` included. The `inTransaction` re-arm, the throwing emit, the unbound and foreign-database no-ops and unbind must each be exercised.

**Sonar.** Cognitive complexity ≤15 per function; no `.sort` inside an expression; no comparator-less `.sort`; no `NOSONAR`.

**CodeQL.** No host-literal substring or regex checks in tests.

**Gates**, run from the worktree root (`C:/gitrep/Nimbus-wt-egress`):

- the tests next to the files the task touches, `cd packages/gateway && bun test <paths>` (or `cd packages/cli && bun test <paths>`);
- `cd packages/gateway && bun test src/security-invariants/`, every task, because `preflight:fast` runs no bun test suites;
- `bun run typecheck`;
- `bun run preflight:fast` (expected output `preflight PASSED`);
- `bunx markdownlint-cli2` on every changed Markdown file.

**Never run whole-repo `bun test`.** The full suite is `bun run test`, in Task 4 only.

## Review Focus

1. **No tick before commit.** A tombstone appended inside `pruneEgress`'s transaction, with the transaction then thrown, must give no tick; a successful prune gives exactly one. Pinned in Tasks 1 and 2.
2. **The hook cannot fail an append.** A throwing emit, a closed database at flush time, an unbound feed: the appender returns normally in every case. Pinned in Task 1.
3. **Nothing from the row.** The payload's keys are exactly `headId` and `rowCount`. Pinned in Tasks 1 and 2.
4. **`assemble.ts` shrinks and its baseline is lowered exactly.** Pinned in Task 2 by `bun run audit:file-size`.
5. **A burst is one tick.** Many appends in one window give one tick carrying the final head. Pinned in Task 1.

---

### Task 1: The feed module and the append hook

**Spec:** Design → The feed module; The hook. Anti-goals.

**Files:**

- Create: `egress/egress-feed.ts` and `egress/egress-feed.test.ts`, both under `packages/gateway/src`.
- Modify: `packages/gateway/src/egress/egress-ledger.ts`, one import and one call, `noteEgressAppended(db)` after `dbRun` in `appendEgressEntry`.

**Interfaces:**

- Produces, in `egress-feed.ts`:
  - `EGRESS_FEED_COALESCE_MS = 250`;
  - `interface EgressHeadTick { readonly headId: number; readonly rowCount: number }`;
  - `readEgressHeadTick(db: Database): EgressHeadTick`, the two committed-state queries;
  - `bindEgressFeed(db, emit: (tick: EgressHeadTick) => void, opts?: { coalesceMs?: number; setTimer?; clearTimer? }): () => void`, reading the baseline at bind and returning an unbind that clears an armed timer. A second bind replaces the first;
  - `noteEgressAppended(db: Database): void`, no database work, never throws.
- The feed is inert until Task 2 binds it, so this task changes no runtime behaviour.

Steps:

- [ ] **Step 1: Write the failing tests** in `egress-feed.test.ts`, on a real in-memory database with the ledger schema (as `egress-ledger.test.ts` builds it) and an injected timer:
  - `"an unbound feed ignores appends and never arms a timer"`;
  - `"a feed bound to one database ignores appends to another"`;
  - `"appends inside one window give one tick with the final head and count"`;
  - `"appends in two windows give two ticks"`;
  - `"a feed bound to a non-empty ledger does not tick until a new row arrives"`;
  - `"a transaction that appended and rolled back gives no tick"`;
  - `"a pruneEgress whose transaction throws after its tombstone gives no tick; a successful prune gives one, with the lower count"`;
  - `"a failing append (malformed head hash) gives no tick"`;
  - `"a flush that finds the database in a transaction re-arms and does not read"`;
  - `"an emit that throws does not reach the appender, and the next window still ticks"`;
  - `"a flush on a closed database is swallowed"`;
  - `"unbind clears an armed timer, and a second bind replaces the first"`;
  - `"the tick's keys are exactly headId and rowCount"`;
  - `"the hook does no database work"`: a database spy shows no query from `noteEgressAppended`.
- [ ] **Step 2: Run them.** `cd packages/gateway && bun test src/egress/egress-feed.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** per the Interfaces block. Keep the flush a sequence of small named steps so no function passes complexity 15.
- [ ] **Step 4: Run them**, plus `cd packages/gateway && bun test src/egress/ src/security-invariants/`, `bun run typecheck` and `bun run preflight:fast`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(gateway): an egress-ledger head feed, coalesced and read from committed state`.

---

### Task 2: The `egress.appended` event, the boot binding, and I29

**Spec:** Design → The binding; Audience and reach; Invariants.

**Files:**

- Create:
  - `platform/assemble/gateway-event-binding.ts` (under `packages/gateway/src`): `bindGatewayEventStreams(ipc, db)`, which calls `setGatewayEventBroadcast` (moved from `assemble.ts`, with its comment) and `bindEgressFeed(db, (t) => emitGatewayEvent("egress.appended", { ...t }))`, and returns the feed's unbind;
  - its test, `gateway-event-binding.test.ts`;
  - `security-invariants/i29-egress-feed.test.ts` (under `packages/gateway/src`).
- Modify:
  - `packages/gateway/src/ipc/gateway-events.ts`: `"egress.appended"` in `GatewayEventKind`, and `EgressAppendedPayload` with its "head id and count ONLY" comment;
  - `packages/gateway/src/ipc/gateway-events.test.ts`: one `describe("egress.appended")` case;
  - `packages/gateway/src/platform/assemble.ts`: replace the `setGatewayEventBroadcast` line and its three comment lines with one `bindGatewayEventStreams(ipc, db)` call whose unbind joins the stop list, and drop `setGatewayEventBroadcast` from the import;
  - `docs/structure-audit/file-size-baseline.json`: lower `assemble.ts` to its exact new count;
  - `docs/SECURITY-INVARIANTS.md`: the I29 paragraph "The head tick (Phase 8.5)" (spec Invariants), statement unchanged;
  - `.claude/commands/nimbus-ipc.md`: `egress.appended` in the `gateway.event` kind list, and a line under `egress.*` (a `gateway.event` kind, `{ headId, rowCount }`, local broadcast, not over LAN, not a method);
  - `.claude/commands/nimbus-egress.md`: the IPC bullet.

**Interfaces:**

- Consumes `bindEgressFeed` (Task 1).
- Produces `bindGatewayEventStreams(ipc: Pick<IPCServer, "broadcast">, db: Database): () => void`.

Steps:

- [ ] **Step 1: Write the failing tests.**
  - `gateway-events.test.ts`: `"egress.appended reaches a bound broadcast as gateway.event with exactly headId and rowCount"`.
  - `gateway-event-binding.test.ts`:
    - `"binding wires the gateway.event broadcast and the egress feed"`: an append on the bound database reaches a fake `broadcast` as `gateway.event` / `egress.appended`;
    - `"the returned unbind stops further ticks"`.
  - `i29-egress-feed.test.ts`, through the real `appendEgressEntry` and `pruneEgress`:
    - `"I29 feed: no tick before commit (a rolled-back prune tombstone gives none)"`;
    - `"I29 feed: a failed append gives no tick"`;
    - `"I29 feed: a throwing observer never fails an append"`;
    - `"I29 feed: the tick carries the head id and count only"`;
    - a source pin: `"I29 feed: noteEgressAppended is called once, after dbRun, in appendEgressEntry"` (normalise `\r\n` before matching).
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement**, and write the I29 paragraph and the two skill lines (triple rule: wiring, docs and test in this commit).
- [ ] **Step 4: Run them**, plus:
  - `cd packages/gateway && bun test src/ipc/gateway-events.test.ts src/platform/assemble/ src/egress/ src/security-invariants/`;
  - `bun run audit:file-size` (expected: pass, with `assemble.ts` below 1944);
  - `bun run audit:status-drift` and `bun run audit:doc-refs`;
  - `bun run typecheck` and `bun run preflight:fast`.

  Expected: PASS.
- [ ] **Step 5: Commit** `feat(gateway): egress.appended — a head tick to every local connection when ledger rows commit (I29)`.

---

### Task 3: `nimbus tail` renders the tick

**Spec:** Design → `nimbus tail`.

**Files:**

- Modify: `packages/cli/src/commands/tail.ts`: `"egress"` in `TailCategory` and `ALL_CATEGORIES`, `categoryOf` for kinds starting `egress.`, and a `renderEgressAppended` in `KIND_RENDERERS`.
- Create: `commands/tail.egress.test.ts` (under `packages/cli/src`) (`tail.test.ts` is at its baseline).

**Interfaces:**

- Renders `<at> [egress]    head <headId> (<rowCount> rows)`; `null` (the raw-line fallback) unless both are numbers.

Steps:

- [ ] **Step 1: Write the failing tests** in `tail.egress.test.ts`:
  - `"egress.appended renders head and row count"`;
  - `"a malformed egress.appended payload falls back to the raw line"`;
  - `"--filter egress keeps egress.appended and drops other kinds"`;
  - `"egress appears in the usage text's category list"`.
- [ ] **Step 2: Run them.** `cd packages/cli && bun test src/commands/tail.egress.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them**, plus `cd packages/cli && bun test src/commands/tail`, `cd packages/gateway && bun test src/security-invariants/`, `bun run typecheck` and `bun run preflight:fast`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(cli): nimbus tail shows egress.appended under --filter egress`.

---

### Task 4: Docs and the full gate

**Files:**

- Modify:
  - `docs/roadmap.md`: in Phase 8.5's "Smaller reads for the editor" row, mark the egress subscription sub-item shipped (✅ 2026-12-04) with the spec's stated bounds and "the typed client handler ships separately, in `nimbus-client`"; the row itself stays open for its other sub-items. Update the Phase 8.5 status line and the phase table row.
  - `docs/CHANGELOG.md`: a 2026-12-04 entry in the house shape (what changed, stated bounds, known gaps).
  - `docs/architecture.md`: the `egress.*` lines of the IPC catalogue gain `egress.appended`, a `gateway.event` kind.
  - `docs/cli-reference.md`: `nimbus tail`'s `--filter` list gains `egress`.

Steps:

- [ ] **Step 1: Write the docs.**
- [ ] **Step 2: Run the gate:**
  - `bun run typecheck`;
  - `bun run lint`. The only expected output is the 3 pre-existing infos in `service-config-catalog-ref.test.ts`, `auth-flexera.ts` and `codeowners.test.ts`;
  - `bunx markdownlint-cli2` on the changed docs;
  - `bun run preflight:fast`;
  - `cd packages/gateway && bun test src/security-invariants/`;
  - `bun run test`. Compare it against the 10 known Windows failures: 9 toolgen `ERR_TOOLGEN_SANDBOX_DEGRADED` failures, and the `withServerListing` suite-order leak. Report any other failure.
- [ ] **Step 3: Commit** `docs(roadmap): Phase 8.5 egress feed shipped`.
