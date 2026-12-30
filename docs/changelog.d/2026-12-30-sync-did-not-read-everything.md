- **2026-12-30: Nimbus says when a sync did not read everything.** **What changed:** some connectors stop at a limit, or
  when a later page fails, and reported why (`SyncResult.truncated`), but nothing kept or showed it: the sync looked
  complete. `nimbus connector sync`, `connector list`, `connector status` and the connector's tile in the desktop app
  show the reason now, until a sync reads to the end. The message of `bun run record-casts` names the option that
  updates the recordings (`--update-snapshots`). **Stated bounds:** shown for the connectors that report it: Azure,
  Backstage, CloudWatch, Datadog, FireHydrant, Grafana, Prometheus, Statsig and Wiz. A sync that fails keeps the reason
  of the one before it. **Who must act:** nobody.
