- **2026-12-26: signing in again restarts a stopped connector (gateway and CLI; no schema, invariant or new IPC method).**
  What changed: a connector stops after five failed runs in a row, and a new sign-in stored the
  credential but left it stopped. `connector.auth`, `connector.adoptLocalAuth` and an approved
  `vault.set` of a connector's key now start again what was stopped, backing off, parked as
  unauthenticated or skipped as not configured. A run still going with the old credential cannot
  undo this. The reply of `connector.auth` names the services, and the CLI prints `Syncing again:`.
  `vault.set` also retires the connector processes that read the old value.
  Who must act: nobody. A connector that is stopped now starts again at your next sign-in.
