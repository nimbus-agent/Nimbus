- **2026-12-30: Datadog's alerts are in the index, and a severe one opens an incident record (no schema change).**
  **What changed:** the Datadog connector stores one `datadog:alert` item for each time a monitor goes into the state
  Alert, with its severity (the `severity` tag, else the priority `P1` to `P5`), service, environment, start and
  whether a downtime mutes it. They follow the same rules as the alerts of Prometheus and Grafana: linked to services
  (`alert_services`), one incident record per outage, `## Also reported by`, watchers, `--at`. The severity `P1` now
  opens a record for all three tools, beside `critical` and `page`. The monitors are read in pages of 1,000, and an
  answer that is no list now fails the run. `nimbus incident investigate` no longer names Datadog as a gap. Every
  request waits at most 30 s and never follows a redirect to another address. **Stated bounds:** written from
  Datadog's API reference, not yet run against a real account; an alert that begins and ends between two looks (2
  minutes) is missed; downtimes are asked for at most 20 alerting monitors per run, of more the others in turn; an
  alert keeps what was last known about its muting, and counts as not muted when nothing is. **Who must act:** an
  application key limited to scopes needs `monitors_downtime`, or muted alerts count as not muted; an `alert_fired`
  watcher without a `service` filter now fires for Datadog too; owners with their own `[incident] severities` add
  `p1` and `critical` to it if they want records from Datadog.
