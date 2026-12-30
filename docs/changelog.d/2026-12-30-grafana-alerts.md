- **2026-12-30: Grafana's own alerts are in the index, and a severe one opens an incident record (no schema change).**
  **What changed:** the Grafana connector asks every 2 minutes which alerts Grafana's alerting reports as firing and
  stores one `grafana:alert` item for each time an alert goes off, with its severity, service, environment, exact start
  and whether it is muted. They follow the same rules as the alerts of Prometheus: linked to services
  (`alert_services`), one incident record per outage, `## Also reported by`, watchers, `--at`. If Prometheus and Grafana
  report the same outage, there is one record. `nimbus incident investigate` no longer names Grafana as a gap. Both
  reads now wait at most 30 s and never follow a redirect to another address. **Stated bounds:** an alert that begins
  and ends between two looks is missed; a mute timing is not visible; only alerts of Grafana's own Alertmanager are
  read; checked against Grafana 13.4.1, not against Grafana Cloud. **Who must act:** owners whose Grafana token may not
  read alerts see the connection fail in `nimbus connector status` until the token has the role Viewer (the dashboards
  are still updated); an `alert_fired` watcher without a `service` filter now fires for Grafana too; owners with their
  own `[incident] severities` add `critical` to it if they want records from Grafana.
