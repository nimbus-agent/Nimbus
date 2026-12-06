# Session titles and pins Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the owner name and pin chat sessions. A pin keeps its session out of a no-id clear and out of the TTL prune.

**Architecture:** A V115 `session_meta` table keyed by `session_id`. SQL helpers in a new `memory/session-meta.ts`, used by `SessionMemoryStore`. Two new `session.*` methods gated by `isOwnerReadKind`. `session.list`, `session.clear` and `pruneExpired` become pin-aware.

**Tech Stack:** Bun, bun:sqlite, TypeScript strict, bun:test.

**Spec:** `docs/superpowers/specs/2026-12-06-session-titles-pins-design.md`

## Global Constraints

- Schema V115: `session_meta(session_id TEXT PRIMARY KEY, title TEXT, pinned_at INTEGER, updated_at INTEGER NOT NULL)`.
- Title: a string, trimmed, 1 to 200 characters, no control characters (U+0000–U+001F, U+007F), or `null` to clear.
- Errors:
  - `-32602 ERR_SESSION_NOT_FOUND` for a session with no `session_memory` rows;
  - `-32602` for bad or unknown parameters;
  - `-32000 ERR_SESSION_FORBIDDEN_CLIENT` for a kind outside `cli`/`ui`/`editor`, checked before any parameter parsing or query.
- With `user_version < 115` the store behaves exactly as today.
- Writes go through `dbRun` (I14). New files stay under 500 lines.

## Review Focus

- Unpinning a session whose chunks are older than the TTL: the next prune deletes it. Test in Task 1 (prune after unpin).
- A title set, then the TTL prune deletes every chunk of the unpinned session: its `session_meta` row must go too, or a later session with the same id would inherit the old title. Test in Task 1.
- A `session.clear` with an id on a pinned session deletes both the chunks and the meta row. Test in Task 1.
- `pinned: "true"` (a string) or a missing `pinned` is refused with `-32602`, not treated as truthy. Test in Task 2.
- An undeclared connection (kind `unknown`) is refused. Test in Task 2.

---

### Task 1: V115 migration and the pin-aware store

**Files:**
- Create: `packages/gateway/src/index/session-meta-v115-sql.ts`, `packages/gateway/src/memory/session-meta.ts`, `packages/gateway/src/memory/session-meta.test.ts`, `packages/gateway/src/index/migrations/runner-v115.test.ts`
- Modify:
  - `packages/gateway/src/index/migrations/runner.ts` (add `simpleStep(114, 115, …)`)
  - `packages/gateway/src/index/local-index.ts:301` (`CURRENT_SCHEMA_VERSION = 115`)
  - `packages/gateway/src/index/migrations/runner.test.ts:825` (115)
  - `packages/gateway/src/memory/session-memory-store.ts` (`listSessions`, `deleteSession`, `pruneExpired`; new `setTitle`, `setPinned`, `clearUnpinned`)

**Interfaces (produces):**
- `SESSION_META_V115_SQL`, `SESSION_META_V115_DESCRIPTION`.
- `export type SessionListEntry = { sessionId: string; lastWriteAt: number; chunkCount: number; title: string | null; pinned: boolean; pinnedAt: number | null }`.
- On `SessionMemoryStore`:
  - `listSessions(): SessionListEntry[]`;
  - `setTitle(sessionId: string, title: string | null, nowMs: number): { found: boolean }`;
  - `setPinned(sessionId: string, pinned: boolean, nowMs: number): { found: boolean; pinnedAt: number | null }`;
  - `clearUnpinned(): { kept: number }`;
  - `deleteSession(sessionId)` also deletes the meta row;
  - `pruneExpired(ttlMs, nowMs)` skips pinned sessions and deletes orphaned unpinned meta rows.
- `setTitle` and `setPinned` return `found: false` (and write nothing) when the session has no chunks or `user_version < 115`.

- [ ] **Step 1: Write the failing tests.**
  - `runner-v115.test.ts`, mirroring `runner-v114.test.ts`:
    - the chain reaches 115;
    - a fresh DB at 115 has `session_meta` with exactly the four columns;
    - 114 → 115 upgrades;
    - a re-run is a no-op.
  - `session-meta.test.ts`, on a DB with `runIndexedSchemaMigrations(db, 115)`, inserting `session_memory` rows directly (no vec needed):
    - `listSessions` returns `title: null, pinned: false, pinnedAt: null` for unlabelled sessions;
    - the pinned one comes first, ahead of a session with a newer `lastWriteAt`;
    - two pins order newest pin first;
    - `setTitle` on an unknown id returns `found: false`, and the `session_meta` count stays 0;
    - `setTitle(id, null)` on a session with no pin deletes the meta row;
    - `setPinned(id, true)` twice keeps the first `pinnedAt`;
    - `clearUnpinned` keeps the pinned session's chunks and returns `kept: 1`;
    - `pruneExpired` deletes old chunks of the unpinned session but none of the pinned one;
    - after `setPinned(id, false)`, the next `pruneExpired` deletes its old chunks;
    - a titled, unpinned session whose chunks are all pruned leaves no `session_meta` row;
    - `deleteSession` on a pinned session removes its chunks and its meta row;
    - at `user_version` 114 (`runIndexedSchemaMigrations(db, 114)`), `listSessions` entries carry `title: null, pinned: false` and `pruneExpired` deletes old chunks as before.

- [ ] **Step 2: Run the tests and confirm they fail.**
  Run: `bun test packages/gateway/src/memory/session-meta.test.ts packages/gateway/src/index/migrations/runner-v115.test.ts`
  Expected: FAIL (the module is missing).

- [ ] **Step 3: Implement.**
  - **Migration:** a `simpleStep` with `CREATE TABLE IF NOT EXISTS session_meta …`.
  - **`session-meta.ts`:** holds the SQL helpers (`listSessionsWithMeta(db)`, `upsertTitle`, `upsertPin`, `deleteMeta`, `deleteOrphanMeta`, `sessionExists`).
  - **`listSessions`:**
    - order: `LEFT JOIN session_meta m USING (session_id)`, then `ORDER BY (m.pinned_at IS NULL), m.pinned_at DESC, lastWriteAt DESC LIMIT 500`;
    - group in a subquery first, so `COUNT(*)` counts chunks only.
  - **`pruneExpired`:** adds `AND session_id NOT IN (SELECT session_id FROM session_meta WHERE pinned_at IS NOT NULL)`, then deletes the orphaned unpinned meta rows. Both are guarded by `user_version >= 115`.
  - **Store:** keeps its existing `< 10` guards.

- [ ] **Step 4: Run the tests and confirm they pass.** Use the same command as Step 2, plus `bun test packages/gateway/src/memory packages/gateway/src/index/migrations`. Expected: PASS.

- [ ] **Step 5: Commit** with `feat(gateway): session_meta (V115) and a pin-aware session store`.

### Task 2: `session.setTitle` / `session.setPinned`, a pin-aware clear, the kind gate and the CLI

**Files:**
- Modify:
  - `packages/gateway/src/ipc/session-rpc.ts` and `session-rpc.test.ts`;
  - `packages/gateway/src/ipc/server/dispatchers/phase4-router.ts` (`tryDispatchSessionRpc` takes `clientId` and passes `kind: ctx.getClientKind(clientId)`, the way the items dispatcher gets its caller);
  - `packages/gateway/src/ipc/server/server.ts` (the call site);
  - `packages/gateway/src/ipc/lan-rpc.ts` (add `"session.setTitle"` and `"session.setPinned"` to `FORBIDDEN_OVER_LAN`);
  - `packages/cli/src/commands/session.ts` and `session.test.ts`.

**Interfaces:**
- Consumes the Task 1 store methods.
- `dispatchSessionRpc({ method, params, store, kind: ClientKind })`.

- [ ] **Step 1: Write the failing tests** in `session-rpc.test.ts`, using the existing stub style extended with `setTitle`, `setPinned` and `clearUnpinned`.
  - Kind gate:
    - kinds `mcp`, `unknown` and `http` calling either method get `SessionRpcError` with `rpcCode -32000` and a message starting `ERR_SESSION_FORBIDDEN_CLIENT`;
    - the stub records no call, even with invalid params.
  - Parameters for `session.setTitle` (kind `editor`):
    - `{ sessionId: "s", title: "  Fix login  " }` stores `"Fix login"` and returns `{ ok: true, sessionId: "s", title: "Fix login" }`;
    - `title: null` clears it;
    - `""`, `"   "`, a 201-character title, a title with `"\n"` and `title: 5` are each `-32602`;
    - an extra key `x` is `-32602`.
  - Not found: a `found: false` store result gives `-32602` with a message starting `ERR_SESSION_NOT_FOUND`.
  - `session.setPinned`:
    - `pinned: "true"` and a missing `pinned` are `-32602`;
    - `{ sessionId: "s", pinned: true }` returns `{ ok: true, sessionId: "s", pinned: true, pinnedAt: <stub value> }`.
  - Clear and list:
    - `session.clear` with no id calls `clearUnpinned` and returns `{ ok: true, cleared: "all", keptPinned: <kept> }`;
    - `session.list` passes through the stub's entries unchanged;
    - `session.list`, `append`, `recall` and `clear` stay open to kind `mcp`.
  - CLI tests in `session.test.ts`, following its existing pattern:
    - `nimbus session title s1 Fix login` sends `session.setTitle { sessionId: "s1", title: "Fix login" }`;
    - `title s1` with no title sends `title: null`;
    - `pin s1` and `unpin s1` send `session.setPinned`;
    - the first call on the connection is `session.declareKind { kind: "cli" }` (through `lib/declare-client-kind.ts`).

- [ ] **Step 2: Run the tests and confirm they fail.**
  Run: `bun test packages/gateway/src/ipc/session-rpc.test.ts packages/cli/src/commands/session.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement.**
  - The gate is the first statement of each new handler, before `asRecord`.
  - Error copy: `ERR_SESSION_FORBIDDEN_CLIENT: <method> is served only to the owner's own surfaces (the CLI, the desktop and the editor), on a connection that declared its kind`.
  - Not-found copy: `ERR_SESSION_NOT_FOUND: no session <sessionId> is stored`.
  - The CLI usage line gains `title <sessionId> [title…]`, `pin <sessionId>` and `unpin <sessionId>`.

- [ ] **Step 4: Run the tests and confirm they pass.** Use the same command, plus `bun test packages/gateway/src/ipc/lan-rpc.test.ts packages/gateway/src/ipc/server`. Expected: PASS.

- [ ] **Step 5: Commit** with `feat(gateway): session.setTitle and session.setPinned; a pin survives clear-all and the TTL`.

### Task 3: Invariant record and documentation

**Files:**
- Modify:
  - `docs/SECURITY-INVARIANTS.md` (I63: the two methods are served to owner read kinds, and why);
  - the I63 enforcement test in `packages/gateway/src/security-invariants/` (add both methods to its refused-kind cases);
  - `docs/architecture.md` (the IPC catalogue `session.*`, the schema V115 line);
  - `docs/schema-reference.md` (`session_meta`);
  - `docs/roadmap.md` (the Phase 8.5 row: mark session titles and pins shipped with its stated bounds; status lines);
  - `docs/CHANGELOG.md`;
  - `docs/cli-reference.md` (`nimbus session title|pin|unpin`; that `clear` keeps pinned sessions; that pinned text has no time limit);
  - `docs/README.md` (if it carries the 8.5 status);
  - `CLAUDE.md` and `GEMINI.md` (`schema V115`).

- [ ] **Step 1: Make the edits.** Copy the stated bounds verbatim from the spec.
- [ ] **Step 2: Run** `bun run preflight:fast`. Expected: green, including `audit:status-drift` and `audit:doc-refs`.
- [ ] **Step 3: Run** `bun test packages/gateway/src/security-invariants`. Expected: PASS.
- [ ] **Step 4: Commit** with `docs: session titles and pins (Phase 8.5)`.
