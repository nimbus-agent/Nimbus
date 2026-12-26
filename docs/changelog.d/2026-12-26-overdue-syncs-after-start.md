- **2026-12-26: a sync that is overdue when the gateway starts runs within five minutes (no schema, invariant or IPC change).**
  What changed: `SyncScheduler.start()` moved every overdue sync a full interval ahead, so a daily
  sync (every cost source) never ran on a computer that is restarted every day, and nothing said so.
  It now waits its interval or five minutes, whichever is shorter. At most three syncs run at once, as
  before, and a sync that is not due keeps its time.
  Who must act: nobody. Cost data that stopped updating catches up after the next start.
