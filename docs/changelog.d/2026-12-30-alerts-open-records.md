- **2026-12-30: a severe Prometheus alert opens an incident record, one per outage (schema V127).** **What changed:**
  an alert of the severity `critical` or `page` now gets a record like a page does. If PagerDuty or Jira Service
  Management paged about the same service within 30 minutes and that page has a record, the alert joins it instead,
  and so do later alerts of the same service. For a service linked to one of these two tools Nimbus waits for the page
  first: about 10 to 12 minutes with PagerDuty, up to about 16 with Jira, 30 at most when they cannot be read, longer
  only after the computer slept. Every record of a page or an alert lists what other tools said about the same outage
  under `## Also reported by`. `nimbus incident show <alert>` answers the record the alert joined, and `--own` gives
  it its own; over IPC that is `incident.assemble` with `own: true`, and `incident.get` answers `joinedFrom`. **Stated
  bounds:** service and time decide, so two different problems of one service within 30 minutes share a record until
  you split them; an alert that joins a page that is already closed leaves no open record, even while it still fires;
  muted alerts, warnings, alerts of another environment and those that were over or more than a day old when Nimbus
  first read Prometheus open none; no on-call push from these alerts unless `[oncall.push] sources` names
  `prometheus`. **Who must act:** owners with their own `[incident] severities` add `critical` to it if they want
  records from Prometheus.
