- **2026-12-26: a sync no longer fails with "database is locked" while Nimbus indexes text (gateway; no schema, invariant or IPC change).**
  What changed: a transaction that read before its first write was refused at once, without the
  8-second wait, when the embedding worker saved something in between. A OneDrive page with many
  deleted files failed this way almost every time, and after five failures the connector stopped.
  The transactions of a sync, the review passes after it and the work snapshots now take the write
  lock first and wait for it (`dbTransaction` in `db/write.ts`). A lock error that still happens
  no longer stops a connector: it keeps a next sync, further apart each time.
  Stated bounds: the other transactions (approvals, captures, memory, extensions, removal) still
  use the old form and move in a later change.
  Who must act: nobody. A connector that already stopped starts again when a manual
  `nimbus connector sync` succeeds, or at your next sign-in.
