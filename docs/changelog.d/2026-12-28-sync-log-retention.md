- **2026-12-28: the sync and connector health logs are cleaned daily (`packages/gateway/src/db/sync-log-retention.ts`; no schema, invariant or IPC change).**
  What changed: `sync_telemetry` and `connector_health_history` got a row for nearly every sync and were never cleaned, so they grew without limit. Rows older than 30 days are now deleted at start and once a day, in small batches.
  Stated bounds: the newest 500 rows of each connector are kept at any age (for sync runs, 500 successful and 500 failed), so a connector that has failed for months still shows its last successful sync. The database file does not shrink; the freed space is reused.
  Who must act: nobody. The first start after the update permanently deletes the older rows.
