# I14 — All SQLite write paths route through `dbRun` / `dbExec` / `dbStmtRun`

Part of [Nimbus Security Invariants](../SECURITY-INVARIANTS.md).

**Defense:** `dbRun`, `dbExec`, and `dbStmtRun` in `packages/gateway/src/db/write.ts` are the only production paths that invoke `bun:sqlite`'s `Database.run` / `Database.exec` / `Statement.run`. The wrappers translate `SQLITE_FULL` (extended error code 13) into the typed `DiskFullError` and set the `_diskSpaceWarning` flag, so a full disk surfaces as a typed exception rather than a swallowed write.

**Wired at:** `packages/gateway/src/db/write.ts` (`dbRun`, `dbExec`, `dbStmtRun`). Enforced statically by D12 in `scripts/structure-audit/check-nimbus-invariants.ts` — exits 1 on a direct `.run(` / `.exec(` outside `DB_RUN_EXEC_ALLOW_LIST` (one entry: the wrapper file itself), in either shape: a receiver whose name ends in `db` / `Db` / `DB` (`db`, `this.db`, `ctx.db`, `rawDb`, `input.index.rawDb`), or the prepared-statement form `.query(sql).run(...)` / `.prepare(sql).run(...)`, which spans lines and so is matched over the whole file.

**Scope, stated because the rule is a text scan and the previous wording implied totality:** D12 keys on the `db` naming convention, so a `Database` handle bound to a name that does not end in `db` is invisible to it. That is not hypothetical — the rule pinned the receiver to the literal name `db` until 2026-08-16, which made every alias unreachable, and `commands/data-delete.ts` ran two unwrapped `DELETE`s through `input.index.rawDb.run(...)` on the production `data.delete` path with D12 exiting 0 the whole time. Name a `Database` `db`; the rule can only police the convention it can see.

**Anti-pattern:** a direct `db.run(` / `db.exec(` / `stmt.run(` / `db.query(sql).run(` in any production file under `packages/gateway/src/` outside `db/write.ts`.

**What the wrapper actually buys, corrected:** an unwrapped write is *not* swallowed — `handleWriteError` (`db/write.ts`) re-throws unconditionally, and a raw `.run()` throws on `SQLITE_FULL` just the same, so no write ends up half-applied either way. The delta is the error's *shape*: unwrapped, the caller gets a generic `SQLiteError` instead of the typed `DiskFullError`, and `setDiskSpaceWarning(true)` never fires. Worth keeping uniform, and worth being honest that as of 2026-08-16 `DiskFullError`, `isDiskSpaceWarning` and `onDiskFull` have **zero production consumers outside `write.ts`** — nothing in the gateway yet branches on a full disk, so today the invariant buys consistency and a future seam rather than a live behaviour difference.

**How to comply:** every new SQL write uses `dbRun(db, sql, params?)`, `dbExec(db, sql)`, or `dbStmtRun(stmt, ...params)`. `bun run audit:invariants` fails fast on regressions; the runtime test in `i14-sqlite-write-paths.test.ts` spot-checks three representative subsystems and the allow-list constant.

## Migrated rationale (2026-05-28)

The comments at `ipc/server/options.ts:78,84` document the two database handles opened by the IPC server: the first `SQLITE_OPEN_READONLY` handle for query-only paths, and the second writable handle (added for the HTTP write surface in T4 PR 3b) that flows only through `dispatchWriteRoute`. This is the precise description of the "at most one writable handle" sub-assertion in the I13/I14 enforcement test. The comment at `automation/extension-store.ts:40` notes that extension auto-update state writes go through `dbRun` (I14 compliance). The comment at `perf/surfaces/bench-sqlite-contention.ts:43` documents that the bench harness uses `dbRun` even for perf measurements to avoid bypassing the `SQLITE_FULL` detection path.
