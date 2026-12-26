- **2026-12-26: a sync whose main request failed is shown as failed, never as a successful sync (gateway; no schema, invariant or IPC change).**
  What changed: a refused request or an unreadable answer used to end as an empty successful run, so
  the connector stayed `healthy`, its error was cleared and its last sync time moved on. Such a run
  now fails with a short reason (`HTTP 503`, `AWS error AccessDeniedException`, `could not sign in`).
  It keeps its cursor and last sync time and is tried again at its usual interval for as long as it
  takes. `nimbus connector sync <id>` fails with the same reason. One notification is shown after
  five failures in a row.
  Stated bounds: a failure on a later page, or in a second pass after the main one, still ends as a
  success with what was read. A sync made only of parts fails when every part failed. A request that
  gets no answer at all is retried as before.
  Who must act: nobody. A connector that was failing quietly now shows `degraded` or `error`.
