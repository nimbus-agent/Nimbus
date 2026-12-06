# Session titles and pins: design

Phase 8.5 (Contextual Surfaces), the last of the "Smaller reads for the editor" (`docs/roadmap.md`, Phase 8.5): "session titles and pins (`session.*` has append, list, recall and clear only)".

## Intent

nimbus-vscode's Sessions view shows each chat session as `Session 3f2a…` with a relative time and a message count (`src/sidebar/sessions.ts`). Its roadmap (Phase 3, "Sessions") says titles and pins wait on the gateway. The owner wants to name a session and to keep the ones that matter.

Today a session exists only as a `session_id` on `session_memory` rows (V10). There is no session record. Every row expires `[session] memory_ttl_hours` after it was written (24 by default, pruned hourly by `platform/assemble/index-boot.ts` → `SessionMemoryStore.pruneExpired`), and `session.clear` with no id deletes every session.

## Owner rulings (binding, 2026-12-06)

- A pin protects its session from `session.clear` with no id. Clearing it by id still deletes it.
- **A pin exempts its session from the TTL prune.** A pinned session is kept until it is unpinned or cleared by id, so pinned chat text has no time limit. The docs say so.

## Approaches

1. **A new `session_meta` table keyed by `session_id` (chosen).** Holds the title and the pin. It is one row per labelled session, joined into `session.list`. It keeps `session_memory`, which is a chunk table with vector triggers, unchanged.
2. Columns on `session_memory`. Rejected: a title is per session, not per chunk. It would have to be copied to every chunk, and a new chunk would arrive without it.
3. Keep titles and pins in the editor's own storage. Rejected: the CLI and the desktop would not see them, and a pin could not stop the gateway's prune.

## Design

- **Schema V115:** `session_meta(session_id TEXT PRIMARY KEY, title TEXT, pinned_at INTEGER, updated_at INTEGER NOT NULL)`. No backfill. A simple migration step.
- **`session.setTitle { sessionId, title }`:** `title` is a string, trimmed, 1 to 200 characters, with no control characters, or `null` to clear it. Returns `{ ok: true, sessionId, title }`.
- **`session.setPinned { sessionId, pinned }`:** `pinned` is a boolean. Pinning an already-pinned session keeps its original `pinnedAt`. Returns `{ ok: true, sessionId, pinned, pinnedAt }`.
- **Both methods:**
  - refuse a `sessionId` with no `session_memory` rows with `-32602 ERR_SESSION_NOT_FOUND`, so no label is ever created for a session that does not exist;
  - refuse unknown parameters with `-32602`;
  - delete the `session_meta` row when it ends up with no title and no pin.
- **Audience (builder's call, recorded under I63):** `cli`, `ui` and `editor` only, through a named I63 carve-out, `SESSION_LABEL_BY_KIND` (owner ruling 2026-12-06), never the read table. Any other kind, and an undeclared connection, gets `-32000 ERR_SESSION_FORBIDDEN_CLIENT` before any query. These are the owner's labels on the owner's own sessions, so the editor gets them even though it is refused owner writes. No released client calls them, so refusing undeclared connections breaks nothing. Both methods are added to `FORBIDDEN_OVER_LAN` and are not renderer-callable (no `session.*` method is).
- **`session.list`:**
  - each entry gains `title` (string or `null`), `pinned` (boolean) and `pinnedAt` (number or `null`);
  - the order is pinned first (newest pin first), then `lastWriteAt` descending;
  - it keeps its cap of 500, and pinned sessions sort ahead of the cap;
  - no audience change.
- **`session.clear`:**
  - with no id, it skips pinned sessions and returns `{ ok, cleared: "all", keptPinned }`;
  - with an id, it deletes the session and its `session_meta` row;
  - no audience change.
- **`pruneExpired`:** skips every chunk of a pinned session, and deletes `session_meta` rows that are unpinned and have no chunks left.
- **Unpinning:** an unpinned session is subject to the TTL again at the next hourly prune, which can delete it at once if its chunks are older than the TTL.
- **Pre-V115 store:** with `user_version < 115`, the store behaves exactly as it does today.
- **CLI:** `nimbus session title <sessionId> [title…]` (no title clears it), `nimbus session pin <sessionId>` and `nimbus session unpin <sessionId>`. The three new subcommands declare `cli` first; `list`, `clear` and `recall` are unchanged.

## Stated bounds

- A pinned session's chat text is kept with no time limit.
- A title is stored as plain text in the index, unencrypted, like the session chunks. It is never sent to a model and never indexed for search.
- The kind is declared, not proven.
- The typed `@nimbus-dev/client` methods ship separately, in `nimbus-client`.
- The 500 cap counts pinned sessions too.

## Non-goals

- Auto-generated titles.
- Gating `session.append`, `session.recall` or `session.clear` by kind.
- Pin ordering by hand.
