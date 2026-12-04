# A live egress feed — design

Phase 8.5 (Contextual Surfaces), slice 4. Roadmap row: **Smaller reads for the editor** (`docs/roadmap.md`, Phase 8.5), its first sub-item, "an egress subscription (a live feed)".

## Intent

The editor shows the egress ledger as it grows. Today it cannot know when a row was appended, so it polls `egress.head` and `egress.list` (`packages/gateway/src/ipc/egress-rpc.ts`) on a timer: either it polls often and wastes calls on an idle ledger, or it polls rarely and shows a stale one.

This slice adds a head tick. Whenever egress-ledger rows are committed, every local connection is told the new head, and a client that cares reads the new rows through the existing `egress.list`. The tick is a doorbell, not a second copy of the ledger.

## Owner rulings (binding, 2026-12-04)

- A subscriber receives only a **head tick** when egress-ledger rows are appended: a notification carrying `{ headId, rowCount }`, named consistently with the existing notifications.
- Clients fetch the rows through the existing `egress.list { since }`, unchanged. There is no new row-serving path.
- **Audience:** any local connection kind, the same local audience as `egress.list` today.
- The tick carries no payload, destination or other row field.

## What the code says

These findings shaped the design. None contradicts the rulings; two of them narrow what the tick can promise, and are recorded as stated bounds.

- **Notifications are an implicit broadcast with no opt-in.** `ipc/server/server.ts`'s `broadcastNotification` writes to every connected local session; there is no `*.subscribe` RPC anywhere under `ipc/`, and no notification is filtered by connection kind. Unicast exists only for a reply to the asking session (`consent.request`, `agent.gasLimitReached`, the computer-use prompt).
- **Operational events ride one envelope.** `ipc/gateway-events.ts` defines `gateway.event { kind, ts, payload }` and states that its two method names (`gateway.event`, `connector.healthChanged`) "is meant to be final": `@nimbus-dev/client`'s `onNotification` has no wildcard, so every new event is a `GatewayEventKind`, not a method. `hitl.requested`, `incident.assembled` and `briefing.ready` all follow it, with ids and counts only.
- **The emitter is late-bound.** `setGatewayEventBroadcast` is called in `platform/assemble.ts` after `createIpcServer`; until then every emit is dropped, which is what keeps unit tests that never bind silent.
- **One append chokepoint.** Every ledger row, from every coverage class and every marker, goes through `egress/egress-ledger.ts`'s `appendEgressEntry` (static D22(b) confines the identifier to `egress/*`).
- **An append can run inside a transaction.** `egress/egress-prune.ts` appends its tombstone inside `db.transaction(...)`. A tick emitted synchronously from `appendEgressEntry` would therefore precede the commit, and announce a row that a rollback could remove. bun:sqlite transactions are synchronous, and no production code holds a `BEGIN` across an `await` (the only manual `BEGIN` is `perf/perf-fixture.ts`).
- **`egress.list`'s `since` is a timestamp, not an id.** `listEgress` filters `timestamp >= since` and orders by `id`. Rows carry the appender's `now()`, so ids and timestamps agree unless the wall clock steps back.
- **`egress.head` returns a hash.** It answers `{ head: <row_hash>, count }`. The ruling's `headId` is the newest row's integer `id` (AUTOINCREMENT, never reused, `index/egress-ledger-v44-sql.ts`), because that is what a client compares against the `id` of the rows `egress.list` returns. *(Builder's call.)*
- **LAN carries no notifications.** `ipc/lan-server.ts` answers each decrypted request with one reply (`answerRpc` → `writeV2Reply`); it keeps no session registry that `broadcast` reaches and has no frame for an unsolicited message. `ipc/lan-rpc.ts` is an allowlist of callable methods; a notification is not a call, so nothing there would admit or refuse one. The `egress` namespace is LAN-callable today, so a paired peer can poll `egress.list`, but it cannot receive the tick.

## Goals

- One `gateway.event` kind, **`egress.appended`**, with payload exactly `{ headId: number, rowCount: number }`:
  - `headId` is the `id` of the newest committed ledger row, or 0 when the ledger is empty;
  - `rowCount` is `COUNT(*)` of the ledger at the same read.
- It is broadcast to every local connection, of every declared kind and to undeclared ones, by the existing broadcast.
- It is emitted only after the rows it announces are committed, and never for an append that failed or was rolled back.
- Rapid appends are coalesced into at most one tick per 250 ms.
- `nimbus tail` renders it, under a new `egress` filter category.

## Non-goals

- A new IPC method, a subscribe call, or any change to `egress.list`, `egress.head` or their parameters.
- Delivery over LAN. A paired peer keeps polling `egress.list`.
- Any row field in the tick: no `destination`, `method`, `source_type`, `source_id`, `payload_summary`, `hitl_status`, `result_status` or hash.
- A backlog. A client that was not connected when a tick went out gets nothing for it; on connect it reads `egress.head` or `egress.list` as it does today.
- The desktop. Its bridge (`ui/src-tauri/src/gateway_bridge.rs`, `classify_notification`) ignores `gateway.event`, and the page keeps its own reads.
- The editor surface and the typed client method, which live in `nimbus-vscode` and `@nimbus-dev/client`.

## Anti-goals

This slice fails, even if it works, if any of the following happens:

- A tick is emitted before its row is committed, or for an append that failed or rolled back.
- A tick, or a failure to emit one, changes whether an append succeeds. I29's fail-closed property ("an append failure aborts the action") must not gain a new way to fail, and an observer must not be able to abort an append.
- The tick carries anything a row holds.
- A burst of appends (a sync wave, an embedding backfill) floods every connected session with one notification per row.
- The hot append path gains a database read per row.

## Approaches considered

1. **A `gateway.event` kind, broadcast, coalesced, read from committed state** (chosen). It follows the house envelope and needs no client-side method list.
2. **A new notification method `egress.appended`.** Rejected: `ipc/gateway-events.ts` fixes the method count at two, for the stated reason that the client's `onNotification` is named-only. The roadmap's suggested name is kept as the `kind`.
3. **An opt-in `egress.subscribe` call.** Rejected: there is no per-connection subscription anywhere in the gateway, and inventing one for a payload this small would add a registry, a lifecycle and a LAN question for nothing. Every other event is an implicit broadcast.
4. **Emit synchronously from `appendEgressEntry`.** Rejected: it fires inside `pruneEgress`'s transaction, before the commit.

Coalescing alternatives:

- **One tick per append.** Rejected: one notification and one `COUNT(*)` per row; a sync wave or an embedding backfill appends many rows in a second.
- **A microtask flush.** Rejected: it coalesces only within one synchronous stack, and appenders run across many turns of the event loop.
- **A 250 ms trailing window** (chosen). The first append in a quiet period arms a timer; appends during the window only mark it dirty; when it fires, one read and at most one tick. Latency is at most 250 ms, and at most four ticks a second go out however busy the ledger is. *(Builder's call: 250 ms, a constant, not a setting.)*

## Design

### The feed module: `egress/egress-feed.ts` (new)

A module-level, late-bound feed, in the same shape as `setGatewayEventBroadcast`. It imports nothing from `ipc/`: the emit function is handed in at bind time, so `egress/` stays free of IPC.

- **`bindEgressFeed(db, emit, opts?)`** binds the feed to the gateway's own database and returns an unbind function. At bind it reads the current head into `lastHeadId`, so the first tick after boot is for a genuinely new row. `opts` carries `coalesceMs` and a timer seam for tests. A second bind replaces the first, clearing its timer.
- **`noteEgressAppended(db)`** is the hook. It does no database work. If the feed is unbound, or `db` is not the bound database, it returns. Otherwise it sets `dirty` and, when no timer is armed, arms one for `coalesceMs` (unref'd, so it never holds the process open). It never throws: its body is wrapped, because it runs after a row is already written and a throw would surface as an append failure.
- **The flush** (the timer callback):
  - if `db.inTransaction` is true, it re-arms and returns. No production path can hit this, since transactions are synchronous, but a future one cannot then announce uncommitted rows;
  - it reads `{ headId, rowCount }` from committed state: `SELECT id FROM egress_ledger ORDER BY id DESC LIMIT 1` and `SELECT COUNT(*)`;
  - it emits only when `headId !== lastHeadId`, then records `lastHeadId`. A window whose appends all rolled back therefore reads the old head and emits nothing;
  - any error (a closed database at shutdown, an emit that throws) is swallowed. This is an observability stream, as `gateway-events.ts` already says of `safeBroadcast`.
- **`EGRESS_FEED_COALESCE_MS = 250`** is exported for tests and docs.

`headId` compares with `!==`, not `>`: ids never decrease, but a prune that empties the ledger and is then rolled back must still read as "no change".

### The hook

`appendEgressEntry` calls `noteEgressAppended(db)` as its last statement, after `dbRun` returns and before `return { rowHash }`. An append that throws (a malformed head hash, a failed insert) never reaches it. `makeEgressSink`, `pruneEgress` and every class appender reach the hook through `appendEgressEntry`, so no appender changes.

Every row ticks, markers included (boot, prune tombstone, degraded, outcome): the ruling is "whenever rows are appended", and a client that shows the ledger shows them too. The boot marker is appended before the feed is bound and is part of the baseline, so it raises no tick; no client could be connected yet anyway.

### The binding

`platform/assemble.ts` binds the feed beside `setGatewayEventBroadcast`, with `emit = (t) => emitGatewayEvent("egress.appended", { ...t })` and the same `db` that `makeEgressSink(db)` already receives. `assemble.ts` is at its file-size baseline (1944 lines) and may not grow, so the existing `setGatewayEventBroadcast` line and its comment move into a new `platform/assemble/gateway-event-binding.ts` (`bindGatewayEventStreams(ipc, db)`, which does both), and `assemble.ts` calls that one function. The file shrinks, and its baseline is lowered to the exact new count. The feed is unbound on the gateway's stop path, through the existing stop list.

`GatewayEventKind` gains `"egress.appended"`, and `gateway-events.ts` gains `EgressAppendedPayload { headId: number; rowCount: number }`, with a comment saying the payload is the head id and count ONLY, never a row field.

### How a client reads the rows

This is unchanged `egress.list`, and the spec records the protocol so the client release can follow it:

1. On connect, call `egress.head` (or `egress.list`) as today.
2. Keep the largest row `id` held and its `timestamp`.
3. On a tick whose `headId` is greater than the largest id held, call `egress.list { since: <that timestamp> }` and drop rows whose `id` is not greater than the largest held (`since` is inclusive, so the boundary row comes back).
4. If the page is full (the default `limit` is 1000), repeat from the new largest row.
5. If the ids above the previous maximum have a gap, or the largest id held is still below `headId` after the pages run out, a row was stamped earlier than its predecessor (see Stated bounds): re-read with an earlier `since`, or the whole ledger. Ids of committed rows are contiguous (AUTOINCREMENT; a rolled-back insert's sequence rolls back with it), except across a prune, which appends its own `source_type='prune'` tombstone row.

A `rowCount` lower than the count held means a prune ran; the client re-reads.

### `nimbus tail`

`packages/cli/src/commands/tail.ts` gains the category `egress` (in `TailCategory`, `ALL_CATEGORIES`, `categoryOf` for kinds starting `egress.`) and a renderer: `<at> [egress]    head <headId> (<rowCount> rows)`. A payload without two numbers falls back to the raw line, like the other renderers. *(Builder's call: render it rather than leave it as an `[unknown: egress.appended]` line, since every default `nimbus tail` now sees it.)*

### Audience and reach

- **Local:** every session `broadcastNotification` reaches: `cli`, `ui`, `editor`, `mcp`, undeclared, proven or not. That is the audience of `egress.list` and `egress.head`, which carry no kind check and are not I62 secret methods. A tick tells a session nothing a poll of `egress.head` would not.
- **LAN:** nothing. No change to `ipc/lan-rpc.ts` or `ipc/lan-server.ts`. Carrying the tick would need, in `lan-server.ts`, a registry of live Noise sessions, an unsolicited record type with no `id` that `lan-client.ts` can tell apart from a reply, and a fan-out from the IPC broadcast; and, in `lan-rpc.ts`, a decision about which event kinds a peer may receive (an allowlist of notifications, since the existing sets name callable methods). That is its own slice and needs its own ruling.
- **Renderer (I7):** no change. `ALLOWED_METHODS` lists methods the renderer may call; a notification is not one, and the bridge already receives every notification and ignores `gateway.event`.
- **HTTP:** no change. The local HTTP API has no push channel.

### Invariants

- **I29.** The statement does not change: the tick is downstream of the append and cannot affect it. `docs/SECURITY-INVARIANTS.md` § I29 gains one paragraph, "The head tick (Phase 8.5)": the tick is emitted only from committed state, after a coalescing window, and never for a failed or rolled-back append; the hook does no database work and cannot throw; the tick carries the head id and count only. A new test, `security-invariants/i29-egress-feed.test.ts`, pins those claims through the real `appendEgressEntry` and `pruneEgress`, in the same commit as the wiring and the paragraph (triple rule). It is a new file because `i29-egress-ledger.test.ts` is at its baseline.
- **I5.** No change. The LAN server carries no notifications, and `egress.*` stays LAN-callable as it is.
- **I7.** No change.
- **I62, I63.** No change: no method is added, and the tick is not owner-only.

No new invariant and no static rule: the slice adds no trust boundary and no write.

### Surfaces to update

- `packages/gateway/src/ipc/gateway-events.ts`: the kind and payload type.
- `.claude/commands/nimbus-ipc.md`: the `gateway.event` kind list, and an `egress.appended` line under `egress.*`.
- `.claude/commands/nimbus-egress.md`: the IPC bullet.
- `docs/architecture.md`: the egress line of the IPC catalogue.
- `docs/cli-reference.md`: `nimbus tail`'s `--filter` list.
- `docs/SECURITY-INVARIANTS.md`: the I29 paragraph.
- `docs/roadmap.md`: the sub-item of "Smaller reads for the editor", and the Phase 8.5 status line.
- `docs/CHANGELOG.md`: the entry.
- Not touched: Tauri `ALLOWED_METHODS`, `ipc/lan-rpc.ts`, the I13 route list. `audit:status-drift` derives from those, so it has nothing to re-derive.

## Stated bounds

- **Local connections only.** A paired LAN peer gets no tick and keeps polling.
- **No backlog.** A tick missed while disconnected is gone; on reconnect the catch-up is `egress.list` from an earlier `since`, or comparing `egress.head`'s hash with the last one stored (its count can stay the same across a prune).
- **Up to 250 ms late,** and several appends can share one tick.
- **Committed, not fsynced.** The ledger runs WAL with `synchronous = NORMAL`, so a power loss in the instant after a commit can lose a row that a tick already announced. The tick promises what the ledger promises.
- **`since` is a timestamp.** A row stamped earlier than its predecessor (a wall-clock step back) can fall outside a client's `since` window; the client detects it by a gap in the ids above its previous maximum, or its largest id staying below `headId` (ids of committed rows are contiguous except across a prune, which appends its own `source_type='prune'` tombstone row); it then re-reads with an earlier `since`, or a full `egress.list`. A row stamped earlier than the held maximum can be missed with the largest id equal to `headId` (held id 10 at ts 100, row 11 at ts 90, row 12 at ts 101: `since: 100` returns only row 12), so the largest id alone is not enough.
- **A tick per committed change of head, not per row.** A prune that deletes rows and appends its tombstone is one tick whose new `headId` is the tombstone; `rowCount` falls by the pruned count less one, so pruning one row leaves it unchanged.
- **Every local session sees every tick,** including clients that never asked, as for every other `gateway.event`. Each tick costs one indexed read and one `COUNT(*)` of the ledger, at most four times a second, and only while rows are being appended.
- The typed client handler ships separately, in `nimbus-client`.

## Tests the plan must carry

- The hook does no database work, is a no-op when unbound or for another database, and never throws.
- Appends inside one window give one tick with the final head and count; appends in two windows give two.
- A rolled-back transaction that appended (a `pruneEgress` whose transaction throws after its tombstone, or a test transaction) gives no tick.
- A failing append (a malformed head hash) gives no tick.
- A flush that finds `db.inTransaction` re-arms and does not read.
- An emit that throws does not reach the appender, and the next window still ticks.
- The payload has exactly the keys `headId` and `rowCount`, both numbers, and no value equal to any column of the appended row other than its `id`.
- The bind baseline: a feed bound to a non-empty ledger does not tick until a new row arrives.
- `gateway.event` carries `kind: "egress.appended"` to a bound broadcast.
- `nimbus tail` renders the kind, puts it under `--filter egress`, and falls back to the raw line for a malformed payload.

## Left to the builder

- The timer seam's exact shape, and whether unbind runs through `pushStops` or the existing stop list.
- Exact helper names inside the new files.
