- **2026-12-26: a Google "too fast" answer makes the connector wait instead of failing (gateway; no schema, invariant or IPC change).**
  What changed: Google answers a per-minute quota with 429 or with 403. Gmail, Drive, Meet and
  Calendar counted both as failures and tried again within seconds, so a large mailbox could stop
  the connector after five in a row. The connector is now shown as `rate_limited`, waits for the
  time Google names (one minute without one, an hour for a daily quota) and counts no failure.
  A 403 for a missing permission is a failure as before. The error text no longer carries Google's
  message, which names the owner's project number.
  Who must act: nobody.
