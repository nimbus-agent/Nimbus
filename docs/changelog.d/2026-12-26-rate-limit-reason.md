- **2026-12-26: a rate-limited connector says why it waits and when it goes on (gateway, CLI, desktop; no schema, invariant or IPC change).**
  What changed: `nimbus connector list` and `connector status` show the retry time as the next sync, where the old time stayed, and the connector's own reason as the error.
  An older, unrelated error is no longer shown beside a rate limit, and the desktop tile shows the reason too.
  Asking for a sync during the wait names the reason in its refusal.
  A connector can now name the time of its next run (`SyncResult.nextSyncAt`), which wins over its interval and over an unfinished pass; no connector does yet.
  Stated bounds: a connector that gives no reason of its own shows only the state and the time.
  Who must act: nobody.
